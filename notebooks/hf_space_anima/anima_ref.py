"""Anima Reference Adapter（v2 · asym）—— 从 ComfyUI 节点搬到 DiffSynth 的 AnimaDiT。

**为什么自己搬**：DiffSynth 的 `AnimaImagePipeline` 只有常规 img2img（`input_image` +
`denoising_strength`），那是**像素级**图生图 —— 参考图的构图和姿势会被一起带进来。
RP-Studio 要的是「只保脸和画风，姿势场景交给提示词」，对应的是参考适配器这条路，
DiffSynth 没有现成实现，`/v1/images/edits` 就只能自己补。

**凭什么敢搬**：DiffSynth 的 `AnimaDiT` 本身就是 `comfy/ldm/cosmos/predict2.py` 的移植，
两边模块名（`blocks.N.self_attn.q_proj`、`t_embedder`、`pos_embedder`、`final_layer`）
和内部方法（`prepare_embedded_sequence`、`pad_to_patch_size`、`unpatchify`）完全一致，
所以下面这些函数是从 ArcAnima/ComfyUI-Anima-Ref-Adapter 的 `__init__.py` 逐行搬过来的，
只动了三处：

  1. `comfy.ldm.common_dit.pad_to_patch_size(x, patch)` → `dit.pad_to_patch_size(x, patch)`
     （同名方法，同一份实现）；
  2. 参考图的 latent 归一化：ComfyUI 走 `process_latent_in`，这里由 `WanVideoVAE.encode`
     内部做（同一套 mean/std，见 wan_video_vae.py 的 `self.scale`）；
  3. 引导：ComfyUI 挂在 KSampler 的 post-CFG 上，这里由调用方在采样循环里算
     （见 app.py 的 `_run_edit`），`correct_guidance` 就是那个 post-CFG 的等价物。

**只支持 v2（metadata `arch: asym`）**。pilot 的做法是把参考帧当第二帧拼进去、每一步重算，
在 ZeroGPU 上等于把每次调用最贵的那段翻倍；asym 的参考 K/V 与采样步、提示词、目标图都无关，
一次算完反复用，这才是能在 4 秒预算里塞下的版本。
"""

from __future__ import annotations

import json
from typing import Any

import torch
import torch.nn.functional as F
from PIL import Image
from safetensors import safe_open
from safetensors.torch import load_file

# metadata 里没有 slots 时（单参考适配器）用的默认摆放：参考帧排在 t=1，
# 高度方向往下挪一整个目标高度 —— 训练时就是这么摆的。改成 0 就退化成“像素对齐复制”，
# 模型会把参考图的构图也抄过来。
SINGLE_SLOTS = {"character": {"t": 1, "offset_h": 1.0, "offset_w": 0}}
HOOKS_ATTR = "_anima_ref_hooks"


class RefAdapter:
    """适配器权重（纯 LoRA）+ 越过采样步的参考 K/V 缓存。

    权重用 forward hook 挂到 DiT 上、`enabled` 为真时才叠加增量，而不是 fuse 进底模：
    参考只有在带参考图的那几次 forward 里才该生效，fuse 进去就撤不回来了。
    （涡轮 LoRA 反过来 —— 它每次调用都生效，所以那边是 fuse。）
    """

    def __init__(self, path: str, strength: float = 1.0):
        self.path = path
        self.strength = float(strength)
        self.enabled = False
        self._kv: tuple[tuple, list] | None = None
        self._on_device: dict[str, tuple[torch.Tensor, torch.Tensor]] = {}

        tensors = load_file(path)
        self.weights: dict[str, list] = {}
        for key, down in tensors.items():
            if not key.endswith(".lora_down.weight"):
                continue
            name = key
            for prefix in ("diffusion_model.", "net."):
                if name.startswith(prefix):
                    name = name[len(prefix) :]
                    break
            name = name[: -len(".lora_down.weight")]
            up = tensors.get(key.replace("lora_down", "lora_up"))
            if up is None:
                continue
            alpha_key = key.replace(".lora_down.weight", ".alpha")
            alpha = float(tensors[alpha_key]) if alpha_key in tensors else float(down.shape[0])
            # 存 alpha/r 而不是 alpha/r*strength：强度是请求级参数，改它不该重算 183M 的映射
            self.weights[name] = [down, up, alpha / down.shape[0]]
        del tensors
        if not self.weights:
            raise ValueError(f"{path} 里没有 lora_down/lora_up 权重，是不是拿错了文件")

        meta = self._metadata(path)
        self.slots: dict = meta.get("slots") or SINGLE_SLOTS
        self.asym = meta.get("arch") == "asym"
        self.ref_lora = bool(meta.get("ref_lora", True))
        self.handles: list[Any] = []

    @staticmethod
    def _metadata(path: str) -> dict:
        try:
            with safe_open(path, "pt") as handle:
                return json.loads((handle.metadata() or {}).get("anima_ref_adapter", "{}"))
        except Exception:  # 不是 safetensors，或没有 metadata：当单参考适配器处理
            return {}

    def delta(self, name: str, x: torch.Tensor) -> torch.Tensor:
        cached = self._on_device.get(name)
        if cached is None or cached[0].device != x.device or cached[0].dtype != x.dtype:
            down, up, _ = self.weights[name]
            cached = (down.to(device=x.device, dtype=x.dtype), up.to(device=x.device, dtype=x.dtype))
            self._on_device[name] = cached
        return F.linear(F.linear(x, cached[0]), cached[1]) * (self.strength * self.weights[name][2])

    def install(self, dit: torch.nn.Module) -> dict[str, Any]:
        """把 hook 挂到 DiT 上。返回匹配情况，`/diag` 里摊开看。"""
        if not self.asym:
            raise ValueError(
                "这个适配器不是 asym 架构（v2 之前的 pilot），ZeroGPU 上跑不动："
                "pilot 每一步都要重算参考帧，等于把最贵的部分翻倍"
            )
        modules = dict(dit.named_modules())
        matched: list[str] = []
        missing: list[str] = []
        for name in self.weights:
            module = modules.get(name)
            if module is None:
                missing.append(name)
                continue
            self._attach(module, name)
            matched.append(name)
        if not matched:
            raise ValueError(
                f"适配器和底模一个模块都对不上（{list(self.weights)[:3]}）："
                f"底模例 {sorted(modules)[:3]}"
            )
        return {
            "file": self.path.rsplit("/", 1)[-1].rsplit("\\", 1)[-1],
            "targets": len(self.weights),
            "matched": len(matched),
            "missing": missing[:5],
            "slots": self.slots,
            "ref_lora": self.ref_lora,
            "strength": self.strength,
        }

    def _attach(self, module: torch.nn.Module, name: str) -> None:
        installed = getattr(module, HOOKS_ATTR, None)
        if installed is None:
            installed = set()
            setattr(module, HOOKS_ATTR, installed)
        if name in installed:  # 重复 install（重跑启动代码）时不叠第二个 hook
            return
        installed.add(name)

        def hook(_module, inputs, output, name=name):
            if not self.enabled:
                return output
            return output + self.delta(name, inputs[0])

        self.handles.append(module.register_forward_hook(hook))

    def release(self) -> None:
        """出完图清掉参考 K/V 和权重在显存里的副本（约 1GB / 1MP，谁也没在管这块）。"""
        self._kv = None
        self._on_device.clear()


# ---------------------------------------------------------------- 参考图 → latent


def reference_latent(pipe, image: Image.Image, megapixels: float = 1.0) -> torch.Tensor:
    """把参考图缩到 `megapixels` 面积（保持比例）再编码成 latent，形状 [1, 16, 1, h/8, w/8]。

    asym 适配器对参考尺寸不挑剔（它的 token 不参与目标网格的对齐），但**面积决定显存和耗时**：
    1MP 的参考在 28 个 block 上约 1GB K/V。边长取 16 的倍数，和底模的 patch 对齐。
    """
    scale = (max(0.25, float(megapixels)) * 1024 * 1024 / (image.width * image.height)) ** 0.5
    width = max(16, round(image.width * scale / 16) * 16)
    height = max(16, round(image.height * scale / 16) * 16)
    image = image.convert("RGB").resize((width, height), Image.LANCZOS)
    pixels = pipe.preprocess_image(image)  # [1, 3, H, W]，[-1, 1]
    return pipe.vae.encode(pixels.unsqueeze(2), device=pipe.device)


def encode_reference(
    adapter: RefAdapter,
    dit: torch.nn.Module,
    ref_latent: torch.Tensor,
    target_height: int,
    offset_ratio: float = 1.0,
) -> list[tuple[torch.Tensor, torch.Tensor]]:
    """参考帧过一遍模型，缓存每个 block 的 K/V。

    `target_height` 是目标 latent 的高度：参考帧的 RoPE 纵向坐标要按目标高度往下挪，
    所以同一张参考图换尺寸就得重算（缓存 key 里带着它）。
    """
    ref = dit.pad_to_patch_size(
        ref_latent, (dit.patch_temporal, dit.patch_spatial, dit.patch_spatial)
    )
    slot = adapter.slots.get("character") or SINGLE_SLOTS["character"]
    hp = -(-target_height // dit.patch_spatial)  # ceil，patch 之后的 token 行数
    offset = (
        round(float(slot.get("offset_h", 1.0)) * offset_ratio * hp),
        int(slot.get("offset_w", 0)),
    )
    # 缓存 key 里带目标高度：RoPE 偏移跟着它变，换尺寸就得重算。
    # 用「形状 + 内容哈希 + 精度 + 设备」判断是不是同一张参考图，同一次调用的 n 张图复用同一份。
    fingerprint = (
        tuple(ref.shape),
        offset,
        str(ref.dtype),
        str(ref.device),
        float(ref.sum()),
        float(ref.flatten()[::997].sum()),
    )
    if adapter._kv is not None and adapter._kv[0] == fingerprint:
        return adapter._kv[1]

    previous = adapter.enabled
    adapter.enabled = adapter.ref_lora  # 参考流也要过 LoRA（除非适配器声明不用）
    try:
        kv = _encode_ref_asym(dit, ref, offset)
    finally:
        adapter.enabled = previous
    adapter._kv = (fingerprint, kv)
    return kv


# ---------------------------------------------------------------- asym 前向
# 下面四个函数是 comfy 节点的逐行移植，命名保持一致，方便对着原实现看。


def _frame_positions(t_index, height, width, h0, w0, device):
    hh, ww = torch.meshgrid(
        torch.arange(height, device=device) + h0,
        torch.arange(width, device=device) + w0,
        indexing="ij",
    )
    return torch.full_like(hh, t_index).flatten(), hh.flatten(), ww.flatten()


def _rope_from_positions(pe, t, h, w):
    """VideoRopePosition3DEmb.generate_embeddings，但按 token 给显式 (t, h, w)。"""
    device = t.device
    h_freqs = 1.0 / ((10000.0 * pe.h_ntk_factor) ** pe.dim_spatial_range.to(device))
    w_freqs = 1.0 / ((10000.0 * pe.w_ntk_factor) ** pe.dim_spatial_range.to(device))
    t_freqs = 1.0 / ((10000.0 * pe.t_ntk_factor) ** pe.dim_temporal_range.to(device))

    def rotations(pos, freqs):
        angle = torch.outer(pos.float(), freqs)
        return torch.stack([angle.cos(), -angle.sin(), angle.sin(), angle.cos()], dim=-1)

    emb = torch.cat([rotations(t, t_freqs), rotations(h, h_freqs), rotations(w, w_freqs)], dim=-2)
    return emb.reshape(*emb.shape[:-1], 2, 2).float()


def _frame_embed(dit, latent, t_index, h0, w0, sigma):
    """单帧的 patch embedding + RoPE + timestep embedding。"""
    x_emb, _, _ = dit.prepare_embedded_sequence(latent, fps=None, padding_mask=None)
    _, _, hp, wp, _ = x_emb.shape
    rope = _rope_from_positions(dit.pos_embedder, *_frame_positions(t_index, hp, wp, h0, w0, latent.device))
    # timestep embedding 决定计算精度，趁残差流还没转 fp32 先取
    emb, adaln = dit.t_embedder[1](dit.t_embedder[0](sigma.reshape(-1, 1).float()).to(x_emb.dtype))
    if x_emb.dtype == torch.float16:
        x_emb = x_emb.float()  # fp16 下残差流走 fp32，和 MiniTrainDIT.forward 一致
    return x_emb, rope.unsqueeze(1).unsqueeze(0), dit.t_embedding_norm(emb), adaln


def _block_mods(block, emb, adaln):
    """self-attn / cross-attn / MLP 的 (shift, scale, gate)，各 [B, T, 1, 1, D]。"""
    out = []
    for modulation in (
        block.adaln_modulation_self_attn,
        block.adaln_modulation_cross_attn,
        block.adaln_modulation_mlp,
    ):
        m = modulation(emb) + adaln if block.use_adaln_lora else modulation(emb)
        out.append(tuple(t[:, :, None, None, :] for t in m.chunk(3, dim=-1)))
    return out


def _norm(x, layer_norm, scale, shift):
    return layer_norm(x) * (1 + scale) + shift


def _asym_block(block, xt, xr, emb_t, emb_r, adaln_t, adaln_r, context, rope_t, rope_r, ref_kv=None):
    """非对称注意力的一个 block：参考 token 只看自己（跳过文本 cross-attn），目标 token 两边都看。

    返回 (xt, xr, (k_r, v_r))。只算参考流时 xt 传 None，只算目标流时 xr 传 None。
    """
    attn = block.self_attn
    k_r = v_r = None
    if xr is not None:
        sa, _, mlp = _block_mods(block, emb_r, adaln_r)
        residual_dtype, compute_dtype = xr.dtype, emb_r.dtype
        b, t, h, w, _ = xr.shape
        n = _norm(xr, block.layer_norm_self_attn, sa[1], sa[0]).to(compute_dtype).flatten(1, 3)
        q_r, k_r, v_r = attn.compute_qkv(n, None, rope_emb=rope_r)
        out = attn.compute_attention(q_r, k_r, v_r).reshape(b, t, h, w, -1)
        xr = torch.addcmul(xr, sa[2].to(residual_dtype), out.to(residual_dtype))
        n = _norm(xr, block.layer_norm_mlp, mlp[1], mlp[0]).to(compute_dtype)
        xr = torch.addcmul(xr, mlp[2].to(residual_dtype), block.mlp(n).to(residual_dtype))
    elif ref_kv is not None:
        k_r, v_r = ref_kv
    if xt is not None:
        sa, ca, mlp = _block_mods(block, emb_t, adaln_t)
        residual_dtype, compute_dtype = xt.dtype, emb_t.dtype
        b, t, h, w, _ = xt.shape
        n = _norm(xt, block.layer_norm_self_attn, sa[1], sa[0]).to(compute_dtype).flatten(1, 3)
        q_t, k_t, v_t = attn.compute_qkv(n, None, rope_emb=rope_t)
        if k_r is not None:  # 目标 token 的 K/V 后面接上缓存的参考 K/V
            k_t, v_t = torch.cat([k_t, k_r.to(k_t)], dim=1), torch.cat([v_t, v_r.to(v_t)], dim=1)
        out = attn.compute_attention(q_t, k_t, v_t).reshape(b, t, h, w, -1)
        xt = torch.addcmul(xt, sa[2].to(residual_dtype), out.to(residual_dtype))
        n = _norm(xt, block.layer_norm_cross_attn, ca[1], ca[0]).to(compute_dtype).flatten(1, 3)
        out = block.cross_attn(n, context, rope_emb=None).reshape(b, t, h, w, -1)
        xt = torch.addcmul(xt, ca[2].to(residual_dtype), out.to(residual_dtype))
        n = _norm(xt, block.layer_norm_mlp, mlp[1], mlp[0]).to(compute_dtype)
        xt = torch.addcmul(xt, mlp[2].to(residual_dtype), block.mlp(n).to(residual_dtype))
    return xt, xr, (k_r, v_r)


def _encode_ref_asym(dit, ref, ref_offset):
    """参考流的每个 block K/V：只算一遍，之后每个采样步、每个 CFG 分支都复用。"""
    xr, rope_r, emb_r, adaln_r = _frame_embed(
        dit, ref, 1, *ref_offset, torch.zeros(ref.shape[0], device=ref.device)
    )
    cache = []
    for block in dit.blocks:
        _, xr, kv = _asym_block(block, None, xr, None, emb_r, None, adaln_r, None, None, rope_r)
        cache.append(kv)
    return cache


def forward_asym(
    dit,
    x: torch.Tensor,
    timesteps: torch.Tensor,
    context: torch.Tensor,
    ref_kv: list[tuple[torch.Tensor, torch.Tensor]],
    t5xxl_ids: torch.Tensor | None = None,
) -> torch.Tensor:
    """带参考的目标流前向。入参出参都跟 `AnimaDiT.forward` 一样，只是多一份缓存好的参考 K/V。"""
    if t5xxl_ids is not None:
        context = dit.preprocess_text_embeds(context, t5xxl_ids)
    orig_shape = list(x.shape)
    x = dit.pad_to_patch_size(x, (dit.patch_temporal, dit.patch_spatial, dit.patch_spatial))
    sigma = timesteps.reshape(x.shape[0], -1)[:, 0]
    xt, rope_t, emb_t, adaln_t = _frame_embed(dit, x[:, :, :1], 0, 0, 0, sigma)
    batch = xt.shape[0]
    for index, block in enumerate(dit.blocks):
        k, v = ref_kv[index]
        kv = (
            (k.expand(batch, *k.shape[1:]), v.expand(batch, *v.shape[1:]))
            if k.shape[0] != batch
            else (k, v)
        )
        xt, _, _ = _asym_block(block, xt, None, emb_t, None, adaln_t, None, context, rope_t, None, kv)
    out = dit.unpatchify(dit.final_layer(xt.to(context.dtype), emb_t, adaln_lora_B_T_3D=adaln_t))[:, :, :1]
    return out[:, :, : orig_shape[-3], : orig_shape[-2], : orig_shape[-1]]


# ---------------------------------------------------------------- 引导合成


def combine_guidance(
    pos: torch.Tensor,
    neg: torch.Tensor,
    base: torch.Tensor | None,
    cfg: float,
    ref_guidance: float,
    correction: str,
) -> torch.Tensor:
    """把三路前向合成一步的噪声预测，等价于 ComfyUI 那个 post-CFG 补丁。

    pos / neg 是**带着参考**的正面 / 负面分支，base 是**不带参考**的负面分支
    （cfg 1 时没有负面分支，就拿正面顶替，和原实现一致）。
    参考的影响 = 带参考 - 不带参考，再乘 (ref_guidance - 1)：取 1.0 时这一项为零，
    也就是「参考在两个分支里都参与、但不多跑一遍模型」—— 涡轮档的默认口径。
    """
    guided = pos if cfg == 1.0 else neg + cfg * (pos - neg)
    if base is not None and ref_guidance != 1.0:
        guided = guided + (ref_guidance - 1.0) * (neg - base)
    return correct_guidance(guided, pos, correction)


def correct_guidance(guided: torch.Tensor, pos: torch.Tensor, correction: str) -> torch.Tensor:
    """APG / CFG-rescale：高 `ref_guidance` 时把颜色和饱和度拉回来。

    原实现用在 x0 空间；这里在速度空间做。两者只差一个仿射变换 `x0 = x - sigma · v`，
    所以**线性**的引导合成完全等价，只有这里的投影方向略有差异 —— `ref_guidance` 取 1.0
    （涡轮档的默认值）时 guided == pos，三种修正都是恒等，碰不到这段。
    """
    dims = tuple(range(1, pos.ndim))
    if correction == "apg":
        update = (guided - pos).double()
        unit = F.normalize(pos.double().flatten(1), dim=1).view_as(pos)
        parallel = (update * unit).sum(dim=dims, keepdim=True) * unit
        return pos + (update - parallel).to(pos.dtype)
    if correction == "rescale":
        ratio = pos.std(dim=dims, keepdim=True) / guided.std(dim=dims, keepdim=True).clamp_min(1e-6)
        return 0.5 * guided * ratio + 0.5 * guided
    return guided
