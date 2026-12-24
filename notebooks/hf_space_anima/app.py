"""Anima on HuggingFace ZeroGPU。

ComfyUI 那套（常驻服务 + 节点图）在 ZeroGPU 上跑不了：GPU 只在被 @spaces.GPU 包住的
函数执行期间挂到进程上。这里换成 DiffSynth 直接加载，权重仍是 ComfyUI 单文件，
和本地 notebook 用的是同一份文件，不需要转换成 diffusers 目录。

   POST /v1/images/generations   OpenAI 形状，文生图，RP-Studio 直接能用
   POST /v1/images/edits         OpenAI 形状的 multipart，图生图（参考图字段名 image）
   POST /probe                   只挂载 GPU、不加载模型，用来单测"进 GPU 要多久"
   GET  /diag                    看配额身份（X-IP-Token）、每个权重被认成什么、boot 耗时

三段时间必须分开看，否则调不动：
  worker_ms   进到 GPU 之后真正干活的时间（对应 T4 那 18 秒里的推理段）
  outside_ms  请求总耗时减 worker_ms，含排队 + 权重 stream + 传图
  queue       这一段才是 ZeroGPU 的固定成本，压不下来

图生图走的是 Anima Reference Adapter（在 ComfyUI 那边是一个自定义节点），
DiffSynth 没有这个能力，移植版在 anima_ref.py，参数口径和 notebook 保持一致。

环境变量：
  ANIMA_MODEL_ID        底模（DiT）所在仓库，默认 circlestone-labs/Anima
  ANIMA_DIFFUSION_FILE  仓库里的 DiT 文件名，默认 anima-base-v1.0.safetensors
  ANIMA_BASE_REPO       TE / VAE 所在仓库，默认同上（换底模时不用动，除非它自带这几件）
  ANIMA_TURBO_LORA      要融合的涡轮 LoRA，默认官方 v0.2；设成 none 就不融合
  ANIMA_TURBO_BUILTIN   底模自带涡轮蒸馏时设 1：保留 turbo 的步数/时长口径，但跳过 LoRA 融合
  ANIMA_REF_ADAPTER     图生图的参考适配器，默认 v2 r64；设成 none 就不下，/edits 回 501
  LOAD_MODEL            "0" 时跳过加载（只测挂载），默认 "1"
  GPU_DURATION          声明秒数（默认 3）。调度预算 = round(3 × 1.5) = 4 秒
  DURATION_FACTOR       客户端提交前会把声明值乘这个数（Blackwell 半卡 = 1.5），这里先除掉；
                        声明值只能是整数（小数会被 `.seconds` 截断），所以预算只有 2/3/4/6/8 几档
  PER_MP_SEC            「每步每百万像素」的算力增量，只在超出 1024² / 12 步时才起作用
  REF_SEC               参考图编码（VAE + 28 个 block 一遍）的固定增量，只在图生图时加

接口约定：`quality` 是档位别名，只有两个值 —— fast（8 步）、high（12 步），
都跑在 cfg 1，声明值都是 3 秒（调度预算是 4 秒）。`steps` / `cfg` 可覆盖档位。
"""

import os

# 这两个必须早于 diffsynth：它默认从 ModelScope 拉模型，这里全部走本地文件。
os.environ.setdefault("DIFFSYNTH_DOWNLOAD_SOURCE", "huggingface")
os.environ.setdefault("DIFFSYNTH_SKIP_DOWNLOAD", "True")
os.environ.setdefault("HF_HUB_ENABLE_HF_TRANSFER", "1")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
# 1024² 的瞬时分配峰值容易撞 CUDACachingAllocator 的断言。
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
# 必须**强制**关掉 gradio 的 SSR，不能用 setdefault：Space 镜像会把它设成 true，
# 而 SSR 会拉起一个 node 进程（gradio/templates/node/build）先占住 7860，
# 我们自己的 uvicorn 再去 bind 就是 [Errno 98]，且报错在 startup complete 之后。
os.environ["GRADIO_SSR_MODE"] = "false"

# 必须早于 torch：CUDA 先初始化过再 import spaces 会直接 RuntimeError（bad fork）。
import spaces  # noqa: E402

import base64  # noqa: E402
import io  # noqa: E402
import json  # noqa: E402
import math  # noqa: E402
import secrets  # noqa: E402
import struct  # noqa: E402
import time  # noqa: E402
import traceback  # noqa: E402
from pathlib import Path  # noqa: E402
from typing import Any  # noqa: E402

import gradio as gr  # noqa: E402
import torch  # noqa: E402
from fastapi import FastAPI, Request  # noqa: E402
from fastapi.middleware.cors import CORSMiddleware  # noqa: E402
from fastapi.responses import JSONResponse  # noqa: E402
from huggingface_hub import hf_hub_download, snapshot_download  # noqa: E402
from PIL import Image, ImageOps  # noqa: E402

from diffsynth.pipelines.anima_image import AnimaImagePipeline, ModelConfig  # noqa: E402

import anima_ref  # noqa: E402  同目录的移植版参考适配器，见文件头的说明


# ---------------------------------------------------------------- 环境与路径


def _writable_dir(env_name: str, candidates: list[str]) -> str:
    """挑一个能写的目录：Space 里只有 /data（开了持久化）和 /tmp 可写。"""
    existing = os.environ.get(env_name)
    if existing:
        candidates = [existing] + [c for c in candidates if c != existing]
    for candidate in candidates:
        try:
            path = Path(candidate)
            path.mkdir(parents=True, exist_ok=True)
            probe = path / ".write_test"
            probe.write_text("ok")
            probe.unlink()
            return str(path)
        except Exception:
            continue
    fallback = Path("/tmp") / env_name.lower()
    fallback.mkdir(parents=True, exist_ok=True)
    return str(fallback)


HF_HOME = _writable_dir("HF_HOME", ["/data/.cache/huggingface", "/tmp/.cache/huggingface"])
MODEL_DIR = _writable_dir("ANIMA_LOCAL_MODEL_DIR", ["/data/models/anima", "/tmp/models/anima"])
os.environ["HF_HOME"] = HF_HOME
os.environ.setdefault("HF_HUB_CACHE", str(Path(HF_HOME) / "hub"))
os.environ.setdefault("DIFFSYNTH_MODEL_BASE_PATH", str(Path(MODEL_DIR) / "diffsynth"))


MODEL_ID = os.environ.get("ANIMA_MODEL_ID", "circlestone-labs/Anima")
BASE_REPO = os.environ.get("ANIMA_BASE_REPO", "circlestone-labs/Anima")
DIFFUSION_FILE = os.environ.get(
    "ANIMA_DIFFUSION_FILE", "split_files/diffusion_models/anima-base-v1.0.safetensors"
)
TEXT_ENCODER_FILE = os.environ.get(
    "ANIMA_TEXT_ENCODER_FILE", "split_files/text_encoders/qwen_3_06b_base.safetensors"
)
VAE_FILE = os.environ.get("ANIMA_VAE_FILE", "split_files/vae/qwen_image_vae.safetensors")
QWEN_TOKENIZER_ID = os.environ.get("ANIMA_QWEN_TOKENIZER_ID", "Qwen/Qwen3-0.6B")
T5_TOKENIZER_ID = os.environ.get("ANIMA_T5_TOKENIZER_ID", "google/t5-v1_1-xxl")

# 涡轮 LoRA：把 30 步 / cfg 4.5 压到 8 步 / cfg 1，是省配额最有效的一刀。
# 融合（fuse）进底模，不是运行时挂 adapter —— ZeroGPU 每次挂载都要重新把权重搬进显存，
# 多一个 adapter 就多一份搬运成本，而 fuse 之后只有一份合并好的权重。
LORA_REPO = os.environ.get("ANIMA_LORA_REPO", "circlestone-labs/Anima-Official-LoRAs")
LORA_FILE = os.environ.get("ANIMA_TURBO_LORA", "anima-turbo-lora-v0.2.safetensors").strip()
# 底模自带蒸馏的情况：官方 anima-turbo-v1.x，以及「基于 turbo 改」的微调（One obsession V5 这类）。
# 这种底模**不能再并一次 turbo LoRA** —— 同一份蒸馏叠两遍会过曝、纹理发硬，而且白多一次融合。
# 它要的是「口径还是 turbo（8/12 步、cfg 1），但跳过融合」。
TURBO_BUILTIN = os.environ.get("ANIMA_TURBO_BUILTIN", "0").strip().lower() not in (
    "", "0", "false", "no", "off", "none",
)
LORA_OFF = LORA_FILE.lower() in ("", "0", "none", "off", "false")
# TURBO_ACTIVE 只是「档位口径是不是 turbo」，不等于「要融 LoRA」。
TURBO_ACTIVE = TURBO_BUILTIN or not LORA_OFF
FUSE_LORA = TURBO_ACTIVE and not TURBO_BUILTIN and not LORA_OFF
LORA_SCALE = float(os.environ.get("ANIMA_LORA_SCALE", "1.0"))

# 图生图的参考适配器：183M 的纯 LoRA + 一段「参考帧怎么进 attention」的推理补丁。
# 和涡轮 LoRA 相反，它**不能** fuse 进底模：只有带参考图的那几次 forward 才该生效，
# fuse 进去就撤不回来（见 anima_ref.RefAdapter）。
REF_ADAPTER_FILE = os.environ.get("ANIMA_REF_ADAPTER", "anima_ref_adapter_v2_r64.safetensors").strip()
REF_ADAPTER_REPO = os.environ.get("ANIMA_REF_ADAPTER_REPO", "ElectronGirl/anima-ref-adapter")
REF_OFF = REF_ADAPTER_FILE.lower() in ("", "0", "none", "off", "false")
REF_MEGAPIXELS = float(os.environ.get("REF_MEGAPIXELS", "1.0"))
# 涡轮档（低步数 + cfg 1）用 1.0：参考在两个分支里都参与，但不多跑一遍模型。
# base 档（cfg 4.5）要 4.5 才推得住角色 —— 和 notebook 的 REF_GUIDANCE_TURBO / _BASE 同一套判据，
# 都是「cfg ≤ 1.5 且步数 < 20 算 turbo」。
REF_GUIDANCE = float(os.environ.get("REF_GUIDANCE", "1.0"))
REF_GUIDANCE_BASE = float(os.environ.get("REF_GUIDANCE_BASE", "4.5"))
REF_END = float(os.environ.get("REF_END", "1.0"))
REF_STRENGTH = float(os.environ.get("REF_STRENGTH", "1.0"))


def _default_ref_guidance(steps: int, cfg: float) -> float:
    """请求没传 `ref_guidance` 时按口径挑：turbo 档 1.0（不多跑模型），base 档 4.5。"""
    return REF_GUIDANCE if (cfg <= 1.5 and steps < 20) else REF_GUIDANCE_BASE

LOAD_MODEL = os.environ.get("LOAD_MODEL", "1") != "0"
# 挂了涡轮 LoRA 就必须用 8 步 / cfg 1：它在 cfg=1 下蒸馏，用 4.5 会过饱和。
# 4 秒是实测出来的常数（不是「估出来的 3.6 加余量」）：见下面 BASE_SEC 那段。
# 这里是**声明值**，不是真实耗时：客户端会再乘 DURATION_FACTOR（1.5）交给调度器。
GPU_DURATION = int(os.environ.get("GPU_DURATION", "3" if TURBO_ACTIVE else "4"))
PROBE_DURATION = int(os.environ.get("PROBE_DURATION", "5"))
DEFAULT_STEPS = int(os.environ.get("DEFAULT_STEPS", "8" if TURBO_ACTIVE else "30"))
DEFAULT_CFG = float(os.environ.get("DEFAULT_CFG", "1.0" if TURBO_ACTIVE else "4.5"))
MAX_SIDE = int(os.environ.get("MAX_SIDE", "1536"))
MAX_BATCH = 4
API_KEY = os.environ.get("API_KEY", "").strip()

# 两个档位，就是 steps + cfg 的别名。挂了涡轮 LoRA 时都留在 cfg=1（它是在 cfg=1
# 下蒸馏的，调高只会过饱和），只靠步数换质量。两个档位声明时长都是 4 秒 ——
# 8 步和 12 步实测差不出 0.2 秒（见下面 BASE_SEC），按步数分档只会白占额度准入。
# 没挂 LoRA 的那组只做排障用，正常不会走到，它才是真的算力受限。
QUALITY_PRESETS = (
    {
        "fast": {"steps": 8, "cfg": 1.0},
        "high": {"steps": 12, "cfg": 1.0},
    }
    if TURBO_ACTIVE
    else {
        "fast": {"steps": 30, "cfg": 4.5},
        "high": {"steps": 40, "cfg": 4.5},
    }
)

# 时长模型：**带宽主导**，不是算力主导。
#
# 实测（ZeroGPU / RTX 6000 级，1024²，cfg 1，含冷 worker 的第一次调用）：
#   8 步  worker_ms = 3549
#   12 步 worker_ms ≈ 3300–3500（和 8 步差不出 0.2 秒）
# 这 4 步的差别落在噪声里，说明这段时间基本花在**把 4.2G DiT 权重搬进显存**上：
# ZeroGPU 每次进函数都把权重重新 stream 一遍，而这张卡跑 2B DiT 的采样本身在
# 百毫秒级（T4 那套「冷启动 18 秒」的经验在这里完全不适用）。
#
# 所以：
#   BASE_SEC   = 3.4  「搬权重 + 文本编码 + VAE 解码」的固定成本，取实测区间 3.3–3.5 的中点
#   PER_MP_SEC = 0.04 每步每百万像素的**增量**。这不是测出来的斜率（测不出来，太小），
#                     而是取一个上界：刚好让 12 步也落在 4 秒内，面积翻倍时才往外涨。
# Δ 只在两种情况才显形：尺寸超过 1024²、或者没挂 turbo（cfg>1 双分支 + 30 步以上）。
#
# 上面算出来的是**真实耗时**（秒）。真正交给调度器的还得先除掉 DURATION_FACTOR：
PER_MP_SEC = float(os.environ.get("PER_MP_SEC", "0.04"))
BASE_SEC = float(os.environ.get("BASE_SEC", "3.4"))
# 参考图编码：VAE 编一张 1MP 的图 + 它过一次 28 个 block（只为拿 K/V）。
# 实测口径见 README 的「图生图」一节，比一步采样略贵，按 0.2 秒算。
REF_SEC = float(os.environ.get("REF_SEC", "0.2"))

# 声明值到调度器还要过三道手，三道都改变数值（spaces/zero/）：
#   1. wrappers/_wrappers.py: process_duration -> timedelta(seconds=duration)
#      —— 声明值可以是小数，但下一步只取 `.seconds`，**小数部分直接丢掉**（2.5 -> 2）
#   2. client.py get_duration_seconds: `duration.seconds`，`large` 再乘硬件系数
#      configs.json 里这张卡（RTX PRO 6000 Blackwell）是 1.5（H200 是 1.0；`xlarge` 不乘）
#   3. client.py schedule: `duration_seconds=round(duration_seconds)`
#
# 所以实际能拿到的预算只有这几档（声明 -> 预算）：
#   1 -> 2   2 -> 3   3 -> 4(4.5 被 banker's rounding 取到 4)   4 -> 6   5 -> 8   6 -> 9
# 想要「3.75 秒」这种值是不存在的：小数被截断，整数又只能落在 3 / 4 两档上。
# 声明 3 秒 = 预算 4 秒，对实测 3.3–3.5 秒是 0.5–0.7 秒头寸 —— 这就是最贴的一档；
# 再往下声明 2 秒 = 预算 3 秒，低于实测下沿，每次都会触发 `ZeroGPU duration` 警告。
#
# 系数要是变了（换硬件 / HF 改策略），设 DURATION_FACTOR=1 就回到「声明 = 真实耗时」的老口径，
# 不用改代码。判据：日志里频繁 `ZeroGPU duration` 警告或请求中途被杀，说明声明还是太高；
# 一路 `illegal duration` 则说明这个值已经低于调度器下限，往上调。
DURATION_FACTOR = float(os.environ.get("DURATION_FACTOR", "1.5"))

# 声明时长是预约值，只影响准入（额度够不够排进来），不影响账单（账单看实际占用）。
# 1.1 的用处不在 1024² 那两档（3.74/3.90 除以 1.5 是 2.49/2.60，乘不乘都 ceil 成 3），
# 而是在没实测的地方：1536² 从 2.77 顶到 3.05 → 声明 4（预算 6 秒），不会卡在 4 秒预算的边上。
DURATION_MARGIN = float(os.environ.get("DURATION_MARGIN", "1.1"))
MIN_DURATION = int(os.environ.get("MIN_DURATION", "3"))

# 只下 tokenizer 相关的小文件，别把 Qwen3-0.6B 的 1.2G 权重再拉一遍（TE 我们自己给了）。
TOKENIZER_FILES = [
    "tokenizer.json",
    "tokenizer_config.json",
    "special_tokens_map.json",
    "added_tokens.json",
    "vocab.json",
    "merges.txt",
    "config.json",
    "*.model",
    "*.tiktoken",
    "*.jinja",
]

_BOOT: dict[str, Any] = {"started": time.time(), "load_s": None}

pipe: AnimaImagePipeline | None = None
ref_adapter: anima_ref.RefAdapter | None = None
_ASSETS: dict[str, str] = {}


# ---------------------------------------------------------------- 下载与加载


def _repo_dir(repo_id: str, suffix: str = "") -> Path:
    safe = repo_id.replace("/", "--") + (f"--{suffix}" if suffix else "")
    path = Path(MODEL_DIR) / safe
    path.mkdir(parents=True, exist_ok=True)
    return path


def _has_tokenizer(path: Path) -> bool:
    if not path.is_dir():
        return False
    markers = ("tokenizer.json", "tokenizer.model", "spiece.model", "vocab.json", "merges.txt")
    return any((path / m).exists() for m in markers)


def _fetch_tokenizer(repo_id: str, suffix: str) -> str:
    local = _repo_dir(repo_id, suffix)
    root = Path(snapshot_download(repo_id=repo_id, allow_patterns=TOKENIZER_FILES, local_dir=str(local)))
    if _has_tokenizer(root):
        return str(root)
    raise RuntimeError(f"{repo_id} 里没找到可用的 tokenizer 文件，看 {root}")


def _download_assets() -> dict[str, str]:
    t0 = time.perf_counter()
    # DiT 和 TE/VAE 分两个目录：换底模只影响 DiT，TE/VAE 不必跟着重下。
    dit_dir = _repo_dir(MODEL_ID, "dit")
    base_dir = _repo_dir(BASE_REPO)
    assets = {
        "diffusion": hf_hub_download(MODEL_ID, DIFFUSION_FILE, local_dir=str(dit_dir)),
        "text_encoder": hf_hub_download(BASE_REPO, TEXT_ENCODER_FILE, local_dir=str(base_dir)),
        "vae": hf_hub_download(BASE_REPO, VAE_FILE, local_dir=str(base_dir)),
        "qwen_tokenizer": _fetch_tokenizer(QWEN_TOKENIZER_ID, "qwen-tokenizer"),
        "t5_tokenizer": _fetch_tokenizer(T5_TOKENIZER_ID, "t5-tokenizer"),
    }
    if FUSE_LORA:
        lora_dir = _repo_dir(LORA_REPO, "lora")
        assets["lora"] = hf_hub_download(LORA_REPO, LORA_FILE, local_dir=str(lora_dir))
    if not REF_OFF:
        # 适配器单独一个目录：换底模、换涡轮都不必重下它。
        # 下载失败只让图生图下线（/edits 回 501），别把整个 Space 拖死。
        try:
            ref_dir = _repo_dir(REF_ADAPTER_REPO, "ref")
            assets["ref_adapter"] = hf_hub_download(
                REF_ADAPTER_REPO, REF_ADAPTER_FILE, local_dir=str(ref_dir)
            )
        except Exception as exc:
            print(f"[boot] 参考适配器没下下来，图生图不可用：{type(exc).__name__}: {exc}", flush=True)
    _BOOT["download_s"] = round(time.perf_counter() - t0, 1)
    print(f"[boot] 权重就绪，用时 {_BOOT['download_s']}s", flush=True)
    return assets


def _read_st_header(path: str) -> tuple[int, dict]:
    """只读 safetensors 的 header（8 字节长度 + JSON），不碰几 G 的权重本体。"""
    with open(path, "rb") as fh:
        raw_len = fh.read(8)
        if len(raw_len) != 8:
            raise ValueError(f"{Path(path).name} 不是 safetensors：读不到 8 字节头长度")
        header_len = struct.unpack("<Q", raw_len)[0]
        raw = fh.read(header_len)
        if len(raw) != header_len:
            raise ValueError(f"{Path(path).name} 头部被截断：{len(raw)} != {header_len}")
        return header_len, json.loads(raw.decode("utf-8"))


# Civitai 导出的单文件常见前缀；官方 split_files 用的是 net.
_DIT_PREFIXES = ("model.diffusion_model.", "diffusion_model.")


def _normalize_dit_prefix(path: str) -> dict[str, Any]:
    """把 ComfyUI checkpoint 的键名前缀改写成 net.，**只动 header，不搬数据**。

    DiffSynth 认模型只认「key 名 + shape 的 md5」（core/loader/file.py:hash_model_file），
    AnimaDiTStateDictConverter 又只 strip `net.`。所以从 Civitai 导出的底模
    （Diving-Anima 这类）前缀是 model.diffusion_model.，哈希对不上，会直接
    `Cannot detect the model type` —— 哪怕张量本身一个不差。

    实测确认过：Diving-Anima v8.0 与官方 base 去掉前缀后，685 个 key 和 shape 完全相同。
    所以只需要重写 header：safetensors 的 data_offsets 是相对「数据区起点」的偏移，
    只要新 header 补齐到和原来等长，数据区起点不变，4.2G 一个字节都不用挪。
    """
    header_len, header = _read_st_header(path)
    keys = [k for k in header if k != "__metadata__"]
    info: dict[str, Any] = {"file": Path(path).name, "tensors": len(keys)}

    if not keys:
        info["prefix"] = "empty"
        return info

    if all(k.startswith("net.") for k in keys):
        info["prefix"] = "net."
        info["rewritten"] = False
        return info

    prefix = next((p for p in _DIT_PREFIXES if all(k.startswith(p) for k in keys)), None)
    if prefix is None:
        # 认不出的前缀就不动它，让 from_pretrained 自己报原话，别把文件改坏。
        info["prefix"] = "unknown"
        info["rewritten"] = False
        info["sample"] = keys[:3]
        return info

    renamed = {
        (key if key == "__metadata__" else "net." + key[len(prefix) :]): value
        for key, value in header.items()
    }
    raw = json.dumps(renamed, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(raw) > header_len:
        raise RuntimeError(
            f"{Path(path).name} 改名后的 header 反而变长（{len(raw)} > {header_len}），不能原地改写"
        )
    padded = raw + b" " * (header_len - len(raw))

    # local_dir 模式下 Hub 可能给个软链，先摊平成独立文件再改，别动到共享的 blob。
    if os.path.islink(path):
        import shutil

        staging = f"{path}.normalizing"
        shutil.copyfile(os.path.realpath(path), staging)
        os.replace(staging, path)

    try:
        os.chmod(path, 0o644)  # Hub 下下来的偶尔是只读
    except OSError:
        pass
    with open(path, "r+b") as fh:
        fh.seek(8)
        fh.write(padded)

    # 自检：长度、张量数、每个张量的 shape / data_offsets 都必须原样。
    check_len, check = _read_st_header(path)
    check_keys = [k for k in check if k != "__metadata__"]
    if check_len != header_len or len(check_keys) != len(keys):
        raise RuntimeError(f"{Path(path).name} header 改写后长度/张量数对不上")
    for old, new in zip(keys, check_keys):
        if not new.startswith("net.") or check[new]["data_offsets"] != header[old]["data_offsets"]:
            raise RuntimeError(f"{Path(path).name} header 改写自检失败：{old} -> {new}")

    info.update(
        {
            "prefix": prefix,
            "rewritten": True,
            "renamed": f"{prefix} -> net.",
            "header_bytes": header_len,
            "header_shrunk": header_len - len(raw),
        }
    )
    print(f"[boot] {Path(path).name} 键名前缀已改写：{prefix} -> net.", flush=True)
    return info


def _fuse_turbo_lora(pipe: AnimaImagePipeline, path: str, scale: float) -> dict[str, Any]:
    """把涡轮 LoRA 直接并进底模权重（CPU 上做，早于 .to("cuda")）。

    不挂 PyTorch 的 adapter 是刻意的：ZeroGPU 每次 GPU worker 冷启动都要把权重重新
    stream 进显存，多一个 adapter 就多一份搬运。fuse 之后权重是合并好的一份，
    出图时没有额外开销。代价是不可逆（`pipe.clear_lora()` 清不掉），要靠重建 Space 撤销。
    """
    from diffsynth.utils.lora.general import GeneralLoRALoader
    from safetensors.torch import load_file

    t0 = time.perf_counter()
    state = load_file(path)
    loader = GeneralLoRALoader(device="cpu", torch_dtype=torch.float32)

    targets = set(loader.get_name_dict(state))
    modules = {name for name, _ in pipe.dit.named_modules()}
    hit = targets & modules
    if not hit:
        raise RuntimeError(
            f"LoRA 和底模一个模块都对不上（{Path(path).name}）："
            f"LoRA 例 {sorted(targets)[:3]}，底模例 {sorted(modules)[:3]}"
        )

    ranks = sorted(
        {
            int(value.shape[0])
            for key, value in state.items()
            if key.endswith((".lora_A.weight", ".lora_down.weight"))
        }
    )

    loader.fuse_lora_to_base_model(pipe.dit, state, alpha=scale)
    del state

    info = {
        "file": Path(path).name,
        "scale": scale,
        "targets": len(targets),
        "matched": len(hit),
        "unmatched": sorted(targets - modules)[:5],
        "ranks": ranks,
        "sec": round(time.perf_counter() - t0, 1),
    }
    print(f"[boot] LoRA 融合完成：{len(hit)}/{len(targets)} 个模块，用时 {info['sec']}s", flush=True)
    return info


def _identify(assets: dict[str, str]) -> dict[str, Any]:
    """DiffSynth 靠「key 名 + shape 的 md5」认模型，不看权重数值。

    注意这**不是**「同架构就一定认得出」：md5 把键名前缀也算进去了，所以 Civitai 导出的
    `model.diffusion_model.*` 和官方 `net.*` 哈希不同。`_normalize_dit_prefix` 会把前缀
    统一成 net.，这里打印的是归一化之后的识别结果，认不出来会直接
    `Cannot detect the model type`，先把每个文件的结果摊开，省得翻一长串日志。
    """
    try:
        from diffsynth.configs.model_configs import MODEL_CONFIGS
        from diffsynth.core.loader.file import hash_model_file
    except Exception as exc:  # 内部 API，版本一变就跳过，不影响主流程
        return {"error": f"{type(exc).__name__}: {exc}"}

    out: dict[str, Any] = {}
    for key in ("diffusion", "text_encoder", "vae"):
        path = assets.get(key)
        if not path:
            continue
        try:
            digest = hash_model_file(path)
            names = [c["model_name"] for c in MODEL_CONFIGS if c["model_hash"] == digest]
            out[key] = {"file": Path(path).name, "hash": digest, "detected": names}
        except Exception as exc:
            out[key] = {"file": Path(path).name, "error": f"{type(exc).__name__}: {exc}"}
    return out


def _install_ref_adapter(path: str) -> dict[str, Any]:
    """把参考适配器的 hook 挂到 DiT 上（权重留在 CPU，用到时才按设备/精度转）。

    只挂 hook、不 fuse：参考只在带参考图的那几次 forward 里生效，走完就 `release()`。
    匹配不上的模块数不为零会照实记下来 —— 换底模后结构变了，`/diag` 一眼能看出来。

    装不上不算致命：图生图下线，文生图照跑。适配器是后来才有的能力，不该有能力
    把一个已经能出图的 Space 变成启动失败。
    """
    t0 = time.perf_counter()
    global ref_adapter
    ref_adapter = None
    try:
        if pipe is None:
            raise RuntimeError("DiT 没加载出来，适配器挂不上去")
        adapter = anima_ref.RefAdapter(path, REF_STRENGTH)
        info = adapter.install(pipe.dit)
        ref_adapter = adapter
    except Exception as exc:
        _BOOT["ref_adapter_error"] = f"{type(exc).__name__}: {exc}"
        traceback.print_exc()
        print("[boot] 参考适配器没装上，图生图不可用，文生图不受影响", flush=True)
        return {"error": _BOOT["ref_adapter_error"]}

    info["sec"] = round(time.perf_counter() - t0, 1)
    print(
        f"[boot] 参考适配器就绪：{info['matched']}/{info['targets']} 个模块，"
        f"slots={list(info['slots'])}，用时 {info['sec']}s",
        flush=True,
    )
    return info


if LOAD_MODEL:
    _t = time.perf_counter()
    try:
        _ASSETS = _download_assets()
        # 换底模的第一道关：前缀不是 net. 就先改写 header，否则 hash 对不上，加载必失败。
        _BOOT["dit_prefix"] = _normalize_dit_prefix(_ASSETS["diffusion"])
        _BOOT["assets"] = _identify(_ASSETS)

        # 先落 CPU 再 .to("cuda")：启动时进程里没有真 GPU，直接往 cuda 上建模块会让
        # 之后每次 GPU 调用都失败。.to("cuda") 这一步才是被 ZeroGPU 劫持的那次。
        pipe = AnimaImagePipeline.from_pretrained(
            torch_dtype=torch.bfloat16,
            device="cpu",
            model_configs=[
                ModelConfig(path=_ASSETS["diffusion"]),
                ModelConfig(path=_ASSETS["text_encoder"]),
                ModelConfig(path=_ASSETS["vae"]),
            ],
            tokenizer_config=ModelConfig(path=_ASSETS["qwen_tokenizer"]),
            tokenizer_t5xxl_config=ModelConfig(path=_ASSETS["t5_tokenizer"]),
        )
        missing = [
            name
            for name in ("dit", "text_encoder", "vae", "tokenizer", "tokenizer_t5xxl")
            if getattr(pipe, name, None) is None
        ]
        if missing:
            raise RuntimeError(f"这些组件没加载出来：{missing}，看 /diag 的 boot.assets")

        # 合并 LoRA 也放在 .to("cuda") 之前：这时 dit 还在 CPU 上，融合完只有一份权重，
        # ZeroGPU 打包/搬运的量和不挂 LoRA 时一样。
        if FUSE_LORA and _ASSETS.get("lora"):
            _BOOT["lora"] = _fuse_turbo_lora(pipe, _ASSETS["lora"], LORA_SCALE)

        # 参考适配器只挂 forward hook，权重留在 CPU，.to("cuda") 之后按需转一份，
        # 不影响冷启动要搬的那 4.2G（适配器 183M，只在图生图请求里才动）。
        if not REF_OFF and _ASSETS.get("ref_adapter"):
            _BOOT["ref_adapter"] = _install_ref_adapter(_ASSETS["ref_adapter"])

        pipe.to("cuda")
        _BOOT["load_s"] = round(time.perf_counter() - _t, 1)
        _BOOT["dtype"] = str(pipe.dit.dtype)
        print(f"[boot] {MODEL_ID} 加载完成，用时 {_BOOT['load_s']}s dtype={_BOOT['dtype']}", flush=True)
    except Exception as exc:
        # 不裸抛：构建阶段也会 import 这个模块，硬挂会让整个 Space 卡在构建失败，
        # 连 /diag 都进不去。记下来，/diag 能看到，出图接口也报同一句话。
        pipe = None
        _BOOT["load_s"] = round(time.perf_counter() - _t, 1)
        _BOOT["load_error"] = f"{type(exc).__name__}: {exc}"
        traceback.print_exc()
        print("[boot] 模型没加载成功，看 /diag 的 boot.load_error", flush=True)
else:
    print("[boot] LOAD_MODEL=0，只测 GPU 挂载，不加载权重", flush=True)


# ---------------------------------------------------------------- 参数规整


def _snap(value: Any) -> int:
    """AnimaImagePipeline 的 height_division_factor 是 16，尺寸必须取 16 的倍数。"""
    value = max(256, min(MAX_SIDE, int(value)))
    return value // 16 * 16


def _parse_size(raw: Any) -> tuple[int, int]:
    if isinstance(raw, str) and "x" in raw.lower():
        try:
            w, h = (int(v) for v in raw.lower().split("x")[:2])
            return _snap(w), _snap(h)
        except ValueError:
            pass
    if isinstance(raw, (list, tuple)) and len(raw) == 2:
        try:
            return _snap(raw[0]), _snap(raw[1])
        except (TypeError, ValueError):
            pass
    return 1024, 1024


def _estimate_duration(*args: Any, **kwargs: Any) -> int:
    """传给 @spaces.GPU(duration=...)：常规请求恒为 4 秒，只有超规格才往上走。

    式子：真实耗时 = BASE_SEC + 步数 × PER_MP_SEC × 百万像素 × 分支，
          声明值   = ceil(真实耗时 / DURATION_FACTOR × DURATION_MARGIN)，下限 MIN_DURATION。

    除以 DURATION_FACTOR 是关键：客户端提交前会把声明值乘回 1.5 交给调度器，不除掉的话
    等于每次多申请 50% 的预算。BASE_SEC=3.4 是「搬 4.2G 权重 + 编码 + 解码」的实测成本，
    PER_MP_SEC 只剩 0.04，所以 8 步和 12 步都落在同一个声明值上 —— 这就是「不管多少步
    都 3.3–3.5 秒」的量化版。尺寸超过 1024² 或没挂 turbo 时，第二项才会把它顶上去。

    必须吞掉多余参数：Gradio 会位置传 progress，签名写死会报
    "takes N positional arguments but N+1 were given"。
    位置索引跟 generate 的参数顺序绑死（prompt, negative, steps, cfg, size, ...）。
    """
    # 显式覆盖不改写：`_duration` 就是「这次交给调度器的声明值」，不再除掉因子。
    forced = kwargs.get("_duration")
    if forced:
        return max(1, int(forced))

    def pick(name: str, index: int) -> Any:
        if kwargs.get(name) is not None:
            return kwargs[name]
        return args[index] if len(args) > index else None

    # 没传就按**真正会跑的那组默认值**算：声明值和实际不符，只会在额度紧张时白白
    # 把自己挡在门外。步数上限也跟 generate 用同一个 clamp。
    try:
        steps = max(1, min(60, int(pick("steps", 2) or DEFAULT_STEPS)))
        cfg = float(pick("cfg", 3) or DEFAULT_CFG)
    except (TypeError, ValueError):
        return GPU_DURATION

    width, height = _parse_size(pick("size", 4))
    mega = (width * height) / 1_000_000
    # cfg>1 时每个 timestep 要跑正负两个分支，forward 次数直接翻倍 —— 现在写成显式的
    # 分支数，不再用 0.55 这种魔法系数，改 cfg 时估出来的数才对得上。
    branches = 2 if cfg > 1.0 else 1

    # 图生图：参考图先要编一次（VAE + 28 个 block 一遍）；ref_guidance 不是 1 时，
    # 每一步还要多跑一路「不带参考」的分支 —— 这也是为什么涡轮档默认让它留在 1.0。
    extra = 0.0
    ref_image = pick("ref_image", 7)
    if ref_image is not None:
        try:
            raw = kwargs.get("ref_guidance")
            ref_guidance = _default_ref_guidance(steps, cfg) if raw in (None, "") else float(raw)
            ref_end = float(kwargs.get("ref_end") or REF_END)
        except (TypeError, ValueError):
            ref_guidance, ref_end = _default_ref_guidance(steps, cfg), REF_END
        if ref_guidance != 1.0 and ref_end > 0:
            branches += 1
        extra = REF_SEC

    real_seconds = BASE_SEC + steps * PER_MP_SEC * mega * branches + extra
    declared = real_seconds / max(0.1, DURATION_FACTOR) * DURATION_MARGIN
    return max(MIN_DURATION, int(math.ceil(declared)))


def _budget_seconds(declared: int) -> int:
    """声明值 → 调度器真正拿到的预算秒数。

    跟 spaces/zero/client.py 走同一条路，别自己乘出个 4.5 来：
    `timedelta(seconds=声明).seconds`（小数截断）→ `× DURATION_FACTOR` → `round()`。
    声明 3 秒拿到的是 **4 秒**（round(4.5) 是 4，Python 的 banker's rounding），
    声明 2 秒才是 3 秒 —— 这也是 2.5 这种值根本落不到实处的原因。
    """
    return round(max(0, int(declared)) * DURATION_FACTOR)


def _encode(image: Image.Image) -> str:
    buf = io.BytesIO()
    image.save(buf, format="PNG", compress_level=1)
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _noop_progress(iterable):
    return iterable


# 显式挑随机种子，**不能**把 seed=None 交给 pipeline 用全局 RNG：
# ZeroGPU 每次调用都从同一份 fork 快照起 worker，torch 的全局 CPU RNG 状态会被复原，
# 于是 seed=None 每次抽到同一串噪声 —— 接口就被投诉「每次出同一张图」。
# 这里走 secrets（系统熵），再显式传 int 给 pipeline，跨进程/跨调用都不会重复。
SEED_SPACE = 2**31 - 1


def _random_seed() -> int:
    return secrets.randbelow(SEED_SPACE)


# ---------------------------------------------------------------- 图生图
# 走参考适配器，不是像素级 img2img：参考图不进 latent 初始化，只作为额外的 K/V 进 attention，
# 所以构图和姿势仍然跟着提示词走，脸、发型、服装、画风从参考图里来。


def _dit_step(latents, timestep, branch: dict[str, Any], kv) -> Any:
    """一次 DiT 前向。kv 为 None 时就是普通文生图那一次（和 model_fn_anima 等价）。"""
    x = latents.unsqueeze(2)
    ts = timestep / 1000
    t5 = branch.get("t5xxl_ids")
    if kv is not None:
        out = anima_ref.forward_asym(pipe.dit, x, ts, branch["prompt_emb"], kv, t5)
    else:
        out = pipe.dit(x=x, timesteps=ts, context=branch["prompt_emb"], t5xxl_ids=t5)
    return out.squeeze(2)


def _run_edit(
    prompt: str,
    negative: str,
    steps: int,
    cfg: float,
    width: int,
    height: int,
    seed: int | None,
    ref_latent: Any,
    ref_guidance: float,
    ref_end: float,
    correction: str,
    sigma_shift: float | None,
) -> Any:
    """出一张图生图结果。

    采样循环是 `AnimaImagePipeline.__call__` 的复刻，唯一的差别是**每步多算一路**：
    带参考的正面、带参考的负面、不带参考的负面，三路按 anima_ref.combine_guidance 合成。
    DiffSynth 的 `cfg_guided_model_fn` 只会跑正负两路，塞不进参考引导，所以这里自己转循环。
    各单元（形状检查、噪声初始化、提示词编码）仍然复用 pipeline 的，不重复实现。
    """
    pipe.scheduler.set_timesteps(steps, denoising_strength=1.0, shift=sigma_shift)
    shared: dict[str, Any] = {
        "cfg_scale": cfg,
        "input_image": None,  # 参考图不做 latent 初始化，它只走 attention
        "denoising_strength": 1.0,
        "height": height,
        "width": width,
        "seed": seed,
        "rand_device": "cpu",
        "num_inference_steps": steps,
    }
    posi: dict[str, Any] = {"prompt": prompt}
    nega: dict[str, Any] = {"negative_prompt": negative}
    for unit in pipe.units:
        shared, posi, nega = pipe.unit_runner(unit, pipe, shared, posi, nega)

    adapter = ref_adapter
    kv = None
    if adapter is not None:
        # 目标 latent 的高度决定参考帧的 RoPE 偏移，所以每张图按实际尺寸算一次（同尺寸会命中缓存）。
        kv = anima_ref.encode_reference(
            adapter, pipe.dit, ref_latent, target_height=shared["latents"].shape[-2]
        )

    # ref_end 是「引导停在第几步」的进度比例；1.0 表示全程，0.6 少跑 40% 的额外分支。
    window = max(0, min(steps, round(ref_end * steps)))

    pipe.load_models_to_device(["dit"])
    try:
        for progress_id, timestep in enumerate(pipe.scheduler.timesteps):
            ts = timestep.unsqueeze(0).to(dtype=pipe.torch_dtype, device=pipe.device)
            if adapter is not None:
                adapter.enabled = True
            pos = _dit_step(shared["latents"], ts, posi, kv)
            neg = _dit_step(shared["latents"], ts, nega, kv) if cfg != 1.0 else pos
            base = None
            if kv is not None and ref_guidance != 1.0 and progress_id < window:
                # 「不带参考」的那一路：参考帧和适配器一起撤掉，差值才是参考本身的影响。
                adapter.enabled = False
                base = _dit_step(shared["latents"], ts, nega if cfg != 1.0 else posi, None)
            noise_pred = anima_ref.combine_guidance(pos, neg, base, cfg, ref_guidance, correction)
            shared["latents"] = pipe.step(
                pipe.scheduler, progress_id=progress_id, noise_pred=noise_pred, **shared
            )
    finally:
        if adapter is not None:
            adapter.enabled = False

    pipe.load_models_to_device(["vae"])
    latents = shared["latents"].unsqueeze(2)
    return pipe.vae_output_to_image(pipe.vae.decode(latents, device=pipe.device).squeeze(2))


# ---------------------------------------------------------------- 两条 GPU 入口
# 装饰器必须贴在 Gradio 事件绑定的那个函数上，套一层 wrapper 会让启动扫描找不到，
# 直接 RuntimeError: No @spaces.GPU function detected during startup。


@spaces.GPU(duration=PROBE_DURATION)
def probe() -> dict[str, Any]:
    """最小 GPU 任务：只量"从调度到进 worker"这段，不碰模型。

    它测的是调度 + CUDA context 初始化 + worker 启动，**不含权重 stream**（没加载模型就没得搬）。
    权重 stream 的成本只能拿"加载了模型的第 1 次 generate"和"第 2 次"的 outside_ms 相减得到。
    """
    t0 = time.perf_counter()
    x = torch.zeros(1, device="cuda")
    torch.cuda.synchronize()
    props = torch.cuda.get_device_properties(0)
    return {
        "worker_ms": round((time.perf_counter() - t0) * 1000, 1),
        "device": torch.cuda.get_device_name(0),
        "vram_total_gb": round(props.total_memory / 1024**3, 1),
        "add": float((x + 1).item()),
    }


@spaces.GPU(duration=_estimate_duration)
def generate(
    prompt: str,
    negative_prompt: str = "",
    steps: int = DEFAULT_STEPS,
    cfg: float = DEFAULT_CFG,
    size: str = "1024x1024",
    seed: float = -1,
    n: int = 1,
    ref_image: Any = None,
    progress: gr.Progress = gr.Progress(track_tqdm=False),
    ref_guidance: float | None = None,
    ref_end: float = REF_END,
    ref_megapixels: float = REF_MEGAPIXELS,
    ref_strength: float = REF_STRENGTH,
    correction: str = "apg",
    **kwargs: Any,
) -> tuple[list, str]:
    """按提示词出图，返回 (PIL 图片列表, 计时 JSON)。

    Args:
        prompt: 正面提示词。图生图时只写姿势、场景、构图 —— 脸和服装来自参考图。
        negative_prompt: 负面词，cfg=1 时会被忽略（无条件分支不跑）。
        steps: 采样步数。挂了涡轮 LoRA 时 8 步就够；没挂要 30 上下，8 步会糊。
        cfg: CFG，1.0 表示关掉无分类器引导。涡轮 LoRA 是在 cfg=1 下蒸馏的，别调高。
        size: 宽x高，如 "1024x1024"。
        seed: 随机种子，负数表示随机。
        n: 一次出几张，同一次 GPU 调用内串行，用来摊薄固定成本。
        seed: 随机种子，负数表示随机。
        n: 一次出几张，同一次 GPU 调用内串行，用来摊薄固定成本。
        ref_image: 参考图（PIL）。给了就走图生图，没给就是文生图。
        ref_guidance: 参考引导强度。1.0 = 参考参与但不额外跑模型；调高更像，每步多一路分支。
            不传则按口径挑：turbo 档（cfg≤1.5 且步数<20）1.0，base 档 4.5。
        ref_end: 引导停在第几步（比例），0.6 能省时间、画面几乎不变。
        ref_megapixels: 参考图缩到的面积，显存紧就降到 0.5–0.7。
        ref_strength: 适配器 LoRA 强度。
        correction: 高引导时的颜色修正，apg / rescale / none。
    """
    t_in = time.perf_counter()
    if pipe is None:
        raise RuntimeError(f"模型没加载：{_BOOT.get('load_error') or 'LOAD_MODEL=0'}")

    prompt = str(prompt or "").strip()
    if not prompt:
        raise ValueError("prompt 不能为空")

    steps = max(1, min(60, int(steps or DEFAULT_STEPS)))
    cfg_value = max(1.0, min(10.0, float(cfg or DEFAULT_CFG)))
    count = max(1, min(MAX_BATCH, int(n or 1)))
    width, height = _parse_size(size)
    negative = str(negative_prompt or "").strip()
    sigma_shift = kwargs.get("sigma_shift")
    sigma_shift = float(sigma_shift) if sigma_shift else None

    seed_val: int
    try:
        if seed is not None and int(seed) >= 0:
            seed_val = int(seed)
        else:
            seed_val = _random_seed()
    except (TypeError, ValueError):
        seed_val = _random_seed()

    if ref_image is not None:
        guidance = _default_ref_guidance(steps, cfg_value) if ref_guidance is None else float(ref_guidance)
        return _generate_edit(
            prompt=prompt,
            negative=negative,
            steps=steps,
            cfg=cfg_value,
            width=width,
            height=height,
            seed_val=seed_val,
            count=count,
            ref_image=ref_image,
            ref_guidance=max(0.0, guidance),
            ref_end=max(0.0, min(1.0, float(ref_end))),
            ref_megapixels=max(0.25, min(2.0, float(ref_megapixels))),
            ref_strength=max(0.0, float(ref_strength)),
            correction=str(correction or "apg").strip().lower(),
            sigma_shift=sigma_shift,
            started=t_in,
        )

    images: list[Image.Image] = []
    per_image: list[float] = []
    for i in range(count):
        t_one = time.perf_counter()
        image = pipe(
            prompt=prompt,
            negative_prompt=negative,
            cfg_scale=cfg_value,
            height=height,
            width=width,
            # 每张自己挑种子，n>1 时不会出同一张图；seed_val 一定已经显式随机过。
            seed=seed_val + i,
            num_inference_steps=steps,
            sigma_shift=sigma_shift,
            progress_bar_cmd=_noop_progress,
        )
        images.append(image)
        per_image.append(round((time.perf_counter() - t_one) * 1000, 1))

    timings = {
        "mode": "generate",
        "worker_ms": round((time.perf_counter() - t_in) * 1000, 1),
        "per_image_ms": per_image,
        "steps": steps,
        "cfg": cfg_value,
        "size": f"{width}x{height}",
        "n": count,
        "seed": seed_val,
        "diffusion": Path(_ASSETS["diffusion"]).name if _ASSETS.get("diffusion") else None,
        "lora": _BOOT.get("lora", {}).get("file") if FUSE_LORA else None,
    }
    # 返回 PIL 对象（pickle 友好）；b64 编码放在主进程做，不占 GPU 时间。
    return images, json.dumps(timings, ensure_ascii=False)


def _generate_edit(
    prompt: str,
    negative: str,
    steps: int,
    cfg: float,
    width: int,
    height: int,
    seed_val: int,
    count: int,
    ref_image: Any,
    ref_guidance: float,
    ref_end: float,
    ref_megapixels: float,
    ref_strength: float,
    correction: str,
    sigma_shift: float | None,
    started: float,
) -> tuple[list, str]:
    """图生图的那一半：换掉适配器强度 → 编参考图 → 逐张采样。"""
    if ref_adapter is None:
        raise ValueError(
            "图生图没开：ANIMA_REF_ADAPTER 设成了 none，或者适配器加载失败，先看 /diag 的 boot.ref_adapter"
        )
    if correction not in ("apg", "rescale", "none"):
        raise ValueError(f"correction 只支持 apg / rescale / none，收到 {correction!r}")

    # LoRA 强度是请求级参数：只改缩放系数，权重矩阵不动，把上次的显存副本清掉即可。
    ref_adapter.strength = ref_strength
    ref_adapter.release()

    if not isinstance(ref_image, Image.Image):
        raise ValueError("参考图要是 PIL.Image")
    ref_latent = anima_ref.reference_latent(pipe, ref_image, ref_megapixels)

    images: list[Image.Image] = []
    per_image: list[float] = []
    try:
        for i in range(count):
            t_one = time.perf_counter()
            image = _run_edit(
                prompt=prompt,
                negative=negative,
                steps=steps,
                cfg=cfg,
                width=width,
                height=height,
                seed=seed_val + i,
                ref_latent=ref_latent,
                ref_guidance=ref_guidance,
                ref_end=ref_end,
                correction=correction,
                sigma_shift=sigma_shift,
            )
            images.append(image)
            per_image.append(round((time.perf_counter() - t_one) * 1000, 1))
    finally:
        # 参考 K/V 约 1GB / 1MP，出完就放，别占着显存等下次（下次还会重算）。
        ref_adapter.release()

    timings = {
        "mode": "edit",
        "worker_ms": round((time.perf_counter() - started) * 1000, 1),
        "per_image_ms": per_image,
        "steps": steps,
        "cfg": cfg,
        "size": f"{width}x{height}",
        "n": count,
        "seed": seed_val,
        "ref_guidance": ref_guidance,
        "ref_end": ref_end,
        "ref_megapixels": ref_megapixels,
        "ref_strength": ref_strength,
        "correction": correction,
        "ref_adapter": _BOOT.get("ref_adapter", {}).get("file") if not REF_OFF else None,
        "diffusion": Path(_ASSETS["diffusion"]).name if _ASSETS.get("diffusion") else None,
        "lora": _BOOT.get("lora", {}).get("file") if FUSE_LORA else None,
    }
    return images, json.dumps(timings, ensure_ascii=False)


# ---------------------------------------------------------------- HTTP


app = FastAPI(title=f"{Path(DIFFUSION_FILE).stem} · ZeroGPU")
# RP-Studio 是浏览器跨域直连 *.hf.space，application/json 会先发预检，必须放开 CORS。
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


def _error(message: str, status: int = 500, **extra: Any) -> JSONResponse:
    # 前端认 {"error": {"message"}}，不认 FastAPI 默认的 detail。
    return JSONResponse({"error": {"message": message, **extra}}, status_code=status)


def _check_key(request: Request) -> JSONResponse | None:
    if API_KEY and request.headers.get("authorization") != f"Bearer {API_KEY}":
        return _error("API Key 不对", status=401)
    return None


@app.get("/diag")
def diag(request: Request) -> dict[str, Any]:
    token = request.headers.get("x-ip-token")
    payload: dict[str, Any] = {}
    if token:
        try:
            part = token.split(".")[1]
            part += "=" * (-len(part) % 4)
            payload = json.loads(base64.urlsafe_b64decode(part))
        except Exception:
            payload = {"decode_error": True}
    return {
        "model_id": MODEL_ID,
        "base_repo": BASE_REPO,
        "diffusion_file": DIFFUSION_FILE,
        "turbo_builtin": TURBO_BUILTIN,
        "turbo_lora": LORA_FILE if FUSE_LORA else None,
        "lora_scale": LORA_SCALE if FUSE_LORA else None,
        "defaults": {
            "steps": DEFAULT_STEPS,
            "cfg": DEFAULT_CFG,
            "duration": GPU_DURATION,
            # 声明值 → 预算：截断小数、乘这个系数、再 round。排障时先看它对不对
            "duration_factor": DURATION_FACTOR,
            "budget": _budget_seconds(GPU_DURATION),
            # 档位真正会申请的秒数 + 换算出来的预算，和界面同一套算法（改标尺这里跟着变）
            "quality_duration": {
                name: _estimate_duration(steps=preset["steps"], cfg=preset["cfg"], size="1024x1024")
                for name, preset in QUALITY_PRESETS.items()
            },
            # 同名档位实际拿到的预算秒数（截断 → × 系数 → round）
            "quality_budget": {
                name: _budget_seconds(
                    _estimate_duration(steps=preset["steps"], cfg=preset["cfg"], size="1024x1024")
                )
                for name, preset in QUALITY_PRESETS.items()
            },
            # 图生图档位：多一次参考编码，多出来的那份预算看这里
            "edit_quality_duration": {
                name: _estimate_duration(
                    steps=preset["steps"], cfg=preset["cfg"], size="1024x1024", ref_image=True
                )
                for name, preset in QUALITY_PRESETS.items()
            },
        },
        "image_to_image": {
            "enabled": not REF_OFF and ref_adapter is not None,
            "file": REF_ADAPTER_FILE if not REF_OFF else None,
            "repo": REF_ADAPTER_REPO if not REF_OFF else None,
            "strength": ref_adapter.strength if ref_adapter is not None else None,
            # 请求没传 ref_guidance 时按口径挑的那两个值：turbo 1.0 / base 4.5
            "guidance": {"turbo": REF_GUIDANCE, "base": REF_GUIDANCE_BASE},
            "end": REF_END,
            "megapixels": REF_MEGAPIXELS,
            "installed": _BOOT.get("ref_adapter"),
        },
        "load_model": LOAD_MODEL,
        "boot": _BOOT,
        "auth": {
            # 配额归属只认这个头：JWT 里的 auth 决定走 2 分钟 / 5 分钟 / 40 分钟那档。
            # 浏览器直连 *.hf.space 通常没有它，就落到未登录额度。
            "has_ip_token": token is not None,
            "ip_token_payload": payload,
            "authorization_header": bool(request.headers.get("authorization")),
            "x_gradio_user": request.headers.get("x-gradio-user"),
        },
        "pipeline_ready": pipe is not None,
    }


@app.post("/probe")
def probe_route() -> JSONResponse:
    t0 = time.perf_counter()
    try:
        result = probe()
    except Exception as exc:  # ZeroGPU 的配额 / 时长异常带 detail，原样透出才有诊断价值
        detail = getattr(exc, "detail", None)
        message = detail.get("message") if isinstance(detail, dict) else None
        return _error(message or f"{type(exc).__name__}: {exc}", status=429, stage="schedule_or_worker")
    result["outside_ms"] = round((time.perf_counter() - t0) * 1000 - result["worker_ms"], 1)
    result["requested_duration"] = PROBE_DURATION
    return JSONResponse(result)


@app.post("/v1/images/generations")
async def images_generations(request: Request) -> JSONResponse:
    t0 = time.perf_counter()
    denied = _check_key(request)
    if denied is not None:
        return denied

    try:
        body = await request.json()
    except Exception:
        return _error("请求体不是合法 JSON", status=400)
    if not isinstance(body, dict):
        return _error("请求体必须是 JSON 对象", status=400)
    if not str(body.get("prompt") or "").strip():
        return _error("prompt 不能为空", status=400)

    # quality 只是 steps + cfg 的别名，写在这层，免得 generate 里再判一次"用户到底传没传"。
    # 认不出来的档位直接拒：静默按默认值出图，前端只会看到"参数没生效"。
    quality = str(body.pop("quality", "") or "").strip().lower()
    if quality:
        preset = QUALITY_PRESETS.get(quality)
        if preset is None:
            return _error(
                f"quality 只支持 {' / '.join(QUALITY_PRESETS)}，收到 {quality!r}",
                status=400,
            )
        body.setdefault("steps", preset["steps"])
        body.setdefault("cfg", preset["cfg"])

    try:
        requested = _estimate_duration(**body)
    except Exception:
        requested = GPU_DURATION

    try:
        images, timings_json = generate(**body)
    except Exception as exc:
        detail = getattr(exc, "detail", None)
        message = detail.get("message") if isinstance(detail, dict) else None
        traceback.print_exc()
        return _error(
            message or f"{type(exc).__name__}: {exc}",
            status=429 if detail else 500,
            requested_duration=requested,
            stage="schedule_or_worker",
        )

    timings = json.loads(timings_json)
    timings["outside_ms"] = round((time.perf_counter() - t0) * 1000 - timings["worker_ms"], 1)
    timings["requested_duration"] = requested
    return JSONResponse(
        {
            "created": int(time.time()),
            "model": MODEL_ID,
            "data": [{"b64_json": _encode(img)} for img in images],
            "timings": timings,
        }
    )


def _form_text(form: Any, key: str) -> str | None:
    """multipart 的字段都是字符串；没传返回 None（和「传了空串」区分开）。"""
    if key not in form:
        return None
    value = form.get(key)
    if getattr(value, "filename", None):  # 文件字段
        return None
    text = str(value).strip()
    return text or None


def _form_number(form: Any, key: str, cast: Any) -> Any:
    text = _form_text(form, key)
    if text is None:
        return None
    try:
        return cast(text)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{key} 要是数字，收到 {text!r}") from exc


def _edit_size(form: Any) -> str | None:
    size = _form_text(form, "size")
    if size:
        return size
    width, height = _form_text(form, "width"), _form_text(form, "height")
    return f"{width}x{height}" if width and height else None


@app.post("/v1/images/edits")
async def images_edits(request: Request) -> JSONResponse:
    """图生图：multipart，`image` 是参考图，其余字段和 /v1/images/generations 一样。

    参考图给「画谁、怎么画」（脸 / 发型 / 服装 / 画风），prompt 只管姿势、场景、构图。
    它不是像素级图生图：参考图的构图和姿势不会被保留，换装换动作要靠 prompt 写。
    """
    t0 = time.perf_counter()
    denied = _check_key(request)
    if denied is not None:
        return denied
    if REF_OFF or ref_adapter is None:
        return _error(
            "图生图没开：这个 Space 没加载参考适配器（ANIMA_REF_ADAPTER=none 或加载失败），"
            "先看 /diag 的 boot.ref_adapter",
            status=501,
        )

    try:
        form = await request.form()
    except Exception:
        return _error("请求体不是 multipart/form-data", status=400)

    upload = form.get("image")
    if upload is None or not getattr(upload, "filename", None):
        return _error("图生图要 multipart，参考图字段名 image", status=400)
    try:
        image = Image.open(io.BytesIO(await upload.read()))
        image = ImageOps.exif_transpose(image).convert("RGB")
        # 参考图只用来提特征，长边 2048 足够；再大只是上传和编码更慢
        image.thumbnail((2048, 2048))
    except Exception:
        return _error("参考图读不出来，换一张 PNG / JPEG", status=400)

    prompt = _form_text(form, "prompt") or ""
    if not prompt:
        return _error("prompt 不能为空", status=400)

    body: dict[str, Any] = {"prompt": prompt, "ref_image": image}
    # 可选字段：没传就交给 generate 的默认值，传了就原样覆盖（和文生图接口同一套口径）。
    optional = _form_text(form, "negative_prompt")
    if optional:
        body["negative_prompt"] = optional
    size = _edit_size(form)
    if size:
        body["size"] = size
    try:
        for key, cast, target in (
            ("steps", int, "steps"),
            ("cfg", float, "cfg"),
            ("seed", int, "seed"),
            ("n", int, "n"),
            ("ref_guidance", float, "ref_guidance"),
            ("ref_end", float, "ref_end"),
            ("ref_megapixels", float, "ref_megapixels"),
            ("strength", float, "ref_strength"),
        ):
            value = _form_number(form, key, cast)
            if value is not None:
                body[target] = value
    except ValueError as exc:
        return _error(str(exc), status=400)
    correction = _form_text(form, "correction")
    if correction:
        body["correction"] = correction

    quality = (_form_text(form, "quality") or "").lower()
    if quality:
        preset = QUALITY_PRESETS.get(quality)
        if preset is None:
            return _error(
                f"quality 只支持 {' / '.join(QUALITY_PRESETS)}，收到 {quality!r}",
                status=400,
            )
        body.setdefault("steps", preset["steps"])
        body.setdefault("cfg", preset["cfg"])

    try:
        requested = _estimate_duration(**body)
    except Exception:
        requested = GPU_DURATION

    try:
        images, timings_json = generate(**body)
    except Exception as exc:
        detail = getattr(exc, "detail", None)
        message = detail.get("message") if isinstance(detail, dict) else None
        traceback.print_exc()
        return _error(
            message or f"{type(exc).__name__}: {exc}",
            status=429 if detail else 500,
            requested_duration=requested,
            stage="schedule_or_worker",
        )

    timings = json.loads(timings_json)
    timings["outside_ms"] = round((time.perf_counter() - t0) * 1000 - timings["worker_ms"], 1)
    timings["requested_duration"] = requested
    return JSONResponse(
        {
            "created": int(time.time()),
            "model": MODEL_ID,
            "ref_guidance": timings.get("ref_guidance"),
            "data": [{"b64_json": _encode(img)} for img in images],
            "timings": timings,
        }
    )


@app.get("/health")
def health() -> dict[str, Any]:
    return {
        "ok": True,
        "pipeline_ready": pipe is not None,
        "diffusion_file": DIFFUSION_FILE,
        "turbo_builtin": TURBO_BUILTIN,
        "turbo_lora": LORA_FILE if FUSE_LORA else None,
        "modes": ["generate", "edit"] if (not REF_OFF and ref_adapter is not None) else ["generate"],
        "ref_adapter": {
            "enabled": not REF_OFF,
            "ready": ref_adapter is not None,
            "file": REF_ADAPTER_FILE if not REF_OFF else None,
        },
        "load_error": _BOOT.get("load_error"),
    }


# ---------------------------------------------------------------- Gradio 页面
# ZeroGPU 启动时会扫 Gradio 注册的事件处理器找 @spaces.GPU 函数，一个都找不到直接
# RuntimeError。所以 generate 本身必须就是绑到按钮上的那个函数，不能再套一层。
#
# 这里的模型信息（底模、涡轮方式、档位、尺寸上限）全部从模块变量现算，不写死字符串：
# 换底模 / 换 LoRA / 调 MAX_SIDE 都只改环境变量，界面跟着变，不会出现「界面写 A、实际跑 B」。


def _ui_model_name() -> str:
    return Path(DIFFUSION_FILE).stem


def _ui_turbo_line() -> str:
    if FUSE_LORA:
        return f"融合 `{LORA_FILE}`（scale {LORA_SCALE}）"
    if TURBO_BUILTIN:
        return "底模自带蒸馏，未再融合 LoRA"
    return "未融合 LoRA"


def _ui_tier_line() -> str:
    """档位的秒数也现算：改 PER_MP_SEC / BASE_SEC / DURATION_FACTOR 之后这里跟着变。

    括号里是「预算」——客户端会截断小数、乘 DURATION_FACTOR、再 round，
    真实耗时要跟这个数比，不是跟声明值比。
    """
    parts = []
    for name, preset in QUALITY_PRESETS.items():
        seconds = _estimate_duration(steps=preset["steps"], cfg=preset["cfg"], size="1024x1024")
        effective = _budget_seconds(seconds)
        parts.append(f"`{name}` {preset['steps']} 步 / 声明 {seconds} 秒（预算 {effective} 秒）")
    return " · ".join(parts)


def _ui_sizes() -> list[str]:
    """常用尺寸，超过 MAX_SIDE 的直接不出现在下拉里。"""
    seen: set[str] = set()
    choices: list[str] = []
    for raw in ("512x512", "768x768", "832x1216", "1024x1024", "1216x832", f"{MAX_SIDE}x{MAX_SIDE}"):
        try:
            raw_w, raw_h = (int(v) for v in raw.lower().split("x"))
        except ValueError:
            continue
        if max(raw_w, raw_h) > MAX_SIDE:
            continue
        width, height = _parse_size(raw)
        label = f"{width}x{height}"
        if label in seen:
            continue
        seen.add(label)
        choices.append(label)
    return choices


def _ui_header() -> str:
    ref_line = (
        f"**图生图** 参考适配器 `{REF_ADAPTER_FILE}`（`ref_guidance` 默认 {REF_GUIDANCE}，base 档 {REF_GUIDANCE_BASE}）"
        if not REF_OFF
        else "**图生图** 未启用（`ANIMA_REF_ADAPTER=none`）"
    )
    return (
        f"### {_ui_model_name()}\n"
        f"**底模** `{MODEL_ID}` → `{DIFFUSION_FILE}`\n\n"
        f"**涡轮** {_ui_turbo_line()}　**默认** {DEFAULT_STEPS} 步 / cfg {DEFAULT_CFG}\n\n"
        f"**档位** {_ui_tier_line()}（接口里用 `quality` 指定）\n\n"
        f"**尺寸** 256–{MAX_SIDE}，对齐 16 的倍数　**单次最多** {MAX_BATCH} 张\n\n"
        f"{ref_line}\n\n"
        "同一套权重，`/v1/images/generations` 与 `/v1/images/edits` 给 RP-Studio 用，"
        "这个界面只做手动验证。\n\n"
        "**参考图**那边传一张就会被走图生图：它只提供「画谁、怎么画」，"
        "姿势和构图仍由提示词决定。\n\n"
        "`计时` 里的 **worker_ms** 是进 GPU 之后真正干活的时间；"
        "请求总耗时减去它，剩下的就是排队 + 权重搬进显存的固定成本。"
    )


with gr.Blocks(title=f"{_ui_model_name()} · ZeroGPU") as demo:
    gr.Markdown(_ui_header())
    with gr.Row():
        with gr.Column(scale=3):
            prompt_in = gr.Textbox(
                label="提示词",
                lines=4,
                value="1girl, solo, upper body, looking at viewer, soft light, masterpiece, best quality",
            )
            negative_in = gr.Textbox(
                label=f"负面词（cfg {DEFAULT_CFG} 时{'生效' if DEFAULT_CFG > 1.0 else '不生效'}）",
                lines=2,
                value="lowres, worst quality, bad anatomy, extra fingers, watermark",
            )
            with gr.Row():
                steps_in = gr.Slider(1, 60, value=DEFAULT_STEPS, step=1, label="步数")
                cfg_in = gr.Slider(1.0, 10.0, value=DEFAULT_CFG, step=0.5, label="CFG")
            with gr.Row():
                size_in = gr.Dropdown(
                    _ui_sizes(),
                    value="1024x1024",
                    label="尺寸",
                )
                seed_in = gr.Number(value=-1, precision=0, label="种子（-1 随机）")
                count_in = gr.Slider(1, MAX_BATCH, value=1, step=1, label="张数")
            ref_in = gr.Image(
                label="参考图（留着就是文生图）",
                type="pil",
                height=220,
                visible=not REF_OFF,
            )
            run_btn = gr.Button("生成", variant="primary")
        with gr.Column(scale=4):
            gallery = gr.Gallery(label="结果", columns=2, height=460)
            timing_box = gr.Code(label="计时", language="json")

    run_btn.click(
        generate,
        inputs=[prompt_in, negative_in, steps_in, cfg_in, size_in, seed_in, count_in, ref_in],
        outputs=[gallery, timing_box],
        api_name="generate",
    )

def _mount(app: FastAPI, blocks: gr.Blocks) -> FastAPI:
    """把 Gradio 挂到 FastAPI 上，并显式关掉 SSR。

    gradio 6 的 `ssr_mode` 不在 `Blocks()` 上（那里传会 TypeError），而在
    `mount_gradio_app(..., ssr_mode=None)`：None 时读 `GRADIO_SSR_MODE` 环境变量。
    这里既在模块顶部强制设了环境变量，又显式传 False —— 双保险，因为 SSR 一起来
    就会拉 node 进程占住 7860，uvicorn 直接 bind 失败。
    """
    try:
        mounted = gr.mount_gradio_app(app, blocks, path="/", ssr_mode=False)
    except TypeError:  # 老签名没有这个参数，靠环境变量兜底
        print("[boot] mount_gradio_app 不接受 ssr_mode，改用 GRADIO_SSR_MODE", flush=True)
        mounted = gr.mount_gradio_app(app, blocks, path="/")
    if os.environ.get("GRADIO_SSR_MODE", "").lower() != "false":
        print("[boot] 注意：GRADIO_SSR_MODE 不是 false，SSR 可能又占了端口", flush=True)
    return mounted


app = _mount(app, demo)


def _resolve_port() -> int:
    """公开端口固定 7860。

    ZeroGPU 会把 PORT 设成 7861 给内部的 worker/proxy 用，谁照着 PORT 去 bind 谁
    就撞车（[Errno 98]）。HF 对外转发的永远是 7860，所以 7861 一律换回 7860。
    """
    raw = os.environ.get("PORT", "7860")
    try:
        port = int(raw)
    except ValueError:
        return 7860
    if port == 7861:
        print(f"[boot] PORT={raw} 是 ZeroGPU 的内部端口，改绑公开端口 7860", flush=True)
        return 7860
    return port


def _port_owners(port: int) -> list[str]:
    """/proc 版 lsof：bind 失败时用来确认到底是谁占着端口。

    不引 psutil 是不想为一次性诊断多装一个包；读不到（非 Linux / 权限不足）
    就返回空，不影响主流程。
    """
    inodes: set[str] = set()
    for table in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            lines = Path(table).read_text().splitlines()[1:]
        except OSError:
            continue
        for line in lines:
            cols = line.split()
            if len(cols) < 10 or cols[3] != "0A":  # 0A = LISTEN
                continue
            try:
                local_port = int(cols[1].rsplit(":", 1)[1], 16)
            except (IndexError, ValueError):
                continue
            if local_port == port:
                inodes.add(cols[9])

    owners: list[str] = []
    if not inodes:
        return owners
    for fd_dir in Path("/proc").glob("[0-9]*/fd"):
        pid = fd_dir.parent.name
        try:
            for fd in fd_dir.iterdir():
                link = os.readlink(fd)
                if link.startswith("socket:[") and link[8:-1] in inodes:
                    cmd = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
                    owners.append(f"pid={pid} cmd={' '.join(c.decode() for c in cmd if c)}")
                    break
        except OSError:
            continue
    return owners


if __name__ == "__main__":
    import uvicorn

    # 走 uvicorn 而不是 demo.launch()：mount 后的 app 上挂着 ZeroGPUMiddleware，
    # lifespan startup 里会跑 zerogpu_startup()（pack 权重 + 上报），不用手动调。
    _port = _resolve_port()
    try:
        uvicorn.run(app, host="0.0.0.0", port=_port, log_level="info")
    except (OSError, SystemExit) as exc:
        # uvicorn 的 Config.bind_socket() 自己 try/except 了 OSError，打完那句
        # "error while attempting to bind on address" 就 sys.exit(1)，所以这里必须
        # 连 SystemExit 一起接，光 catch OSError 是接不到的。
        print(f"[boot] 绑定 {_port} 失败：{exc!r}", flush=True)
        print(f"[boot] 正在监听 {_port} 的进程：{_port_owners(_port) or '（读不到，非 Linux 或无权限）'}", flush=True)
        raise
