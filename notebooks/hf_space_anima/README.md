---
title: Anima ZeroGPU
emoji: 🎨
colorFrom: indigo
colorTo: purple
sdk: gradio
sdk_version: 6.32.0
app_file: app.py
python_version: "3.12"
startup_duration_timeout: 1h
pinned: false
short_description: Anima text-to-image and reference image-to-image on ZeroGPU
---

# Anima on ZeroGPU

把 **Anima** 跑在 HuggingFace ZeroGPU 上，对外提供 OpenAI 兼容接口：文生图走
`POST /v1/images/generations`，图生图走 `POST /v1/images/edits`。
用的人不需要装环境、不需要显卡；RP-Studio 里填两个字段就能直接接上。

- **底模**：`circlestone-labs/Anima` 的 ComfyUI 单文件权重（2B DiT），用 DiffSynth-Studio 直接加载；
- **加速**：融合官方涡轮 LoRA，8 步出图；
- **图生图**：Anima Reference Adapter v2（183M），移植到 DiffSynth 的 DiT 上跑；
- **硬件**：ZeroGPU 的 RTX PRO 6000 Blackwell 半卡，模型常驻峰值不到 8GB；
- **入口**：两个图像接口 + `/diag` 看运行时状态，Web 界面也能直接点着玩。

## 两个档位

只有两个档位，都跑在 **cfg 1** 的涡轮口径上，画质靠步数换：

| `quality` | 步数 | 1024² 单张耗时 |
|---|---|---|
| `fast` | 8 | 约 3.5 秒 |
| `high` | 12 | 约 3.5 秒 |

两档耗时几乎一样，因为瓶颈不在采样：每次进 `@spaces.GPU` 函数都要把 4.2G 的 DiT 权重
重新 stream 进显存，这一步就占掉 3.3–3.5 秒；多跑 4 步在这张卡上是百毫秒级，量不出来。
所以日常用 `fast` 就够，`high` 只在发现细节不足时再上。

声明时长给的是 **3 秒**。ZeroGPU 客户端提交前会把声明值乘硬件系数 1.5 并取整，
3 秒对应调度器眼里 **4 秒**的预算，对 3.3–3.5 秒的单张耗时留了半秒余量。
1536² 或不挂涡轮 LoRA 时会自动升到 4–5 秒。

## 实现要点

**为什么用 DiffSynth 而不是 diffusers**：官方只发布 ComfyUI 单文件（`split_files/`），
社区微调更是只有单文件；diffusers 需要整目录的 `Anima-Base-v1.0-Diffusers`。
DiffSynth 的 `AnimaImagePipeline` 直接吃这几种文件，`cfg_scale` 也是真参数
（diffusers 的 modular pipeline 得改 `guider` 组件才动得了 CFG）。

**权重格式自动归一化**：DiffSynth 靠「key 名 + shape 的 md5」识别模型，而 md5 把**键名前缀**
也算进去了。官方文件用 `net.*`，Civitai 导出的用 `model.diffusion_model.*`——同架构同权重，
前缀不同就会被 `Cannot detect the model type` 拦下。启动时因此会先重写 safetensors 的 header：
`data_offsets` 是相对数据区起点的偏移，把新 header 补齐到与原 header 等长，数据区起点不变，
**4G 权重一个字节都不用挪**。

识别规则只有三条：`net.` 原样用；`model.diffusion_model.` / `diffusion_model.` 改写成 `net.`；
其它前缀不动，让加载抛原文。所以官方底模、自己的微调、Civitai 下载的单文件都能直接指过去，
不用转格式、不用推自己的仓库。

## 部署

硬件只能在创建 Space 时指定，README 里的 `hardware:` 会被静默忽略。ZeroGPU 的 flavor 标识是
`zero-a10g`（名字是历史遗留，实际跑的是 **NVIDIA RTX PRO 6000 Blackwell**）。
`@spaces.GPU` 不传 `size` 时是 `large` = 半张卡（48GB 显存，1× 额度）；`xlarge` 是整卡（96GB，2× 额度）。
本项目用默认的 `large`：瓶颈是权重 stream，跟卡大小无关，换整卡只会双倍烧额度。

```bash
pip install -U huggingface_hub
hf auth login                      # 打印 URL + 一次性码，浏览器里确认

hf repos create <你的用户名>/anima-zerogpu \
  --type space --space-sdk gradio --flavor zero-a10g --public

cd notebooks/hf_space_anima
hf upload <你的用户名>/anima-zerogpu . \
  --repo-type space --exclude "**/__pycache__/**"
```

`--repo-type space` 不能省：漏掉它不报错，只会静默建一个同名 **model** 仓库，Space 页面一直空白。

首次构建要下 4.18G 底模 + 1.19G 文本编码器 + 250M VAE + 148M 涡轮 LoRA + 183M 参考适配器，
再加两个 tokenizer。**建议在 Settings 里开持久化存储**，否则每次重启都要重下。

## 启动期的两条约束

### protobuf 必须 ≥ 7.36.1，且不要加上界

T5 的 `spiece.model` 靠 sentencepiece 解析，而 sentencepiece 0.2.3 的
`sentencepiece_model_pb2.py` 里烧死了 `ValidateProtobufRuntimeVersion(..., 7, 36, 1, ...)`。
运行时低于这个版本会直接抛 `Runtime version cannot be older than the linked gencode`，改不了，
只能让 protobuf 追上去：

```
protobuf>=7.36.1
```

这条链上的报错都会指向别处——`cannot import name 'runtime_version'` 是镜像预装的 4.25 没被升级，
`gencode 7.36.1 runtime 6.33.6` 是加了 `<7` 上界，`tiktoken is required` 是 sentencepiece 挂了之后的
回退路径（装 tiktoken 没用）。看到这些先查 protobuf。

### 7860 要和 gradio 的 SSR node 抢

gradio 的 SSR 会拉起一个 node 进程先占住 7860，uvicorn 随后 bind 就报 `[Errno 98]`，
而且报错出现在 `Application startup complete.` 之后，看着像外部占用，其实是自己抢自己。
gradio 6 里 `ssr_mode` 不在 `Blocks()` 上，在 `mount_gradio_app()`：

```python
os.environ["GRADIO_SSR_MODE"] = "false"   # 必须在 import gradio 之前，且不能用 setdefault
app = gr.mount_gradio_app(app, demo, path="/", ssr_mode=False)
```

另外 ZeroGPU 会把 `PORT` 设成 `7861` 给内部 worker，照着它 bind 一样会撞；公开端口恒为 7860，
`_resolve_port()` 会把 7861 换回去。

## 接口

### `POST /v1/images/generations`

```bash
curl -X POST "https://<user>-<space>.hf.space/v1/images/generations" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"1girl, solo, upper body","size":"1024x1024","quality":"fast","n":1}'
```

返回 OpenAI 形状的 `{"data":[{"b64_json":"..."}]}`，固定 b64，`response_format` 不用传；
附带 `timings` 段（`worker_ms` / `outside_ms` / `requested_duration`）方便看耗时。

| 字段 | 行为 |
|---|---|
| `prompt` | 必填，Danbooru 标签或自然语言 |
| `quality` | `fast`（8 步）或 `high`（12 步）；写别的回 400 并列出可用值 |
| `size` | `宽x高`，边长夹在 256–1536 并对齐 16 的倍数，默认 1024x1024 |
| `steps` / `cfg` | 单独传会覆盖档位；挂涡轮 LoRA 时 **cfg 必须留在 1**，调高会过饱和 |
| `negative_prompt` | 能传但不生效：cfg 1 时无条件分支不跑，负面词没有地方参与引导 |
| `n` | 最多 4，同一次 GPU 调用里串行跑，只摊薄权重搬运、不省推理时间 |

### `GET /diag`

看配额身份（`X-IP-Token`）、每个权重被认成什么、启动耗时、当前档位的声明秒数与调度预算、
图生图适配器装没装上。出图报错时先看这里。

## 图生图

### `POST /v1/images/edits`

multipart，参考图字段名 `image`（和商业网关一致），其余字段和 `/generations` 一样：

```bash
curl -X POST "https://<user>-<space>.hf.space/v1/images/edits" \
  -F "image=@face.png" \
  -F "prompt=1girl, sitting, cafe, looking at viewer, soft light" \
  -F "size=1024x1024" -F "quality=fast"
```

走的是 **Anima Reference Adapter v2**，不是像素级图生图：参考图只提供「画谁、怎么画」
（脸、发型、眼睛、服装、画风），**姿势、构图、场景仍然由 prompt 决定**。换装换动作也写进 prompt。

| 字段 | 默认 | 行为 |
|---|---|---|
| `image` | — | 必填，PNG / JPEG；长边超 2048 先缩，再按 `ref_megapixels` 缩到目标面积 |
| `ref_guidance` | 1.0（turbo）/ 4.5（base） | 往参考图推的力度。**1.0 = 参考参与但不额外跑模型**；调高更像，每步多一路分支、耗时翻倍。不传时按口径自动挑：`cfg ≤ 1.5 且步数 < 20` 算 turbo |
| `ref_end` | 1.0 | 引导停在第几步（比例）。0.6 省时间、画面几乎不变 |
| `ref_megapixels` | 1.0 | 参考图缩到的面积，显存紧就降到 0.5–0.7 |
| `strength` | 1.0 | 适配器 LoRA 强度 |
| `correction` | `apg` | 高引导时的颜色修正：`apg` / `rescale` / `none` |
| `quality` / `steps` / `cfg` / `size` / `seed` / `n` | 同文生图 | 同上 |

**为什么不是 DiffSynth 自带的 img2img**：`AnimaImagePipeline` 的 `input_image` +
`denoising_strength` 是像素级重绘，构图和姿势会跟着参考图走；上面这套才是「只保脸和画风」。
DiffSynth 没实现参考适配器，所以把它从 ComfyUI 节点移植了过来 —— 两边其实是同一份 DiT 代码，
模块名和内部方法完全一致，移植版在 `anima_ref.py`，参数口径和 notebook 一致。

垫在下面的三个事实：

- **参考只算一遍**。v2 是非对称注意力：参考 token 只看自己、跳过文本 cross-attn，所以它和
  采样步、提示词、目标图都无关，K/V 在每个 block 上算一次就能反复用（1MP 约 1GB 显存，出完图就释放）。
- **不保留构图**。参考帧挂在目标网格之外的 RoPE 坐标上，模型读它当外观而不是当底图 ——
  想把参考图「原样改一改」这条路走不通，那不是这个适配器的训练目标。
- **只支持 v2**。pilot（两帧）每一步都要重算参考，在 4 秒预算里塞不下，`ANIMA_REF_ADAPTER`
  指到 pilot 文件会直接报错。

## 在 RP-Studio 里怎么填

生图档案 → 新建：

| 字段 | 填什么 |
|---|---|
| 请求方式 | **文生图** → `/v1/images/generations`；**图生图** → `/v1/images/edits`（角色的那张面部大图会作为 `image` 上传） |
| Endpoint | `https://<user>-<space>.hf.space/v1/images/generations`（或 `…/v1/images/edits`） |
| API Key | Space 里设了 `API_KEY` 就填同一个值；没设就留空 |

参数 JSON 会被**整块当成请求体**发出去，应用只在末尾补一个 `prompt`，所以键名就是接口字段名：

```json
{
  "model": "anima-turbo",
  "size": "1024x1024",
  "quality": "fast",
  "n": 1
}
```

`model` 是 RP-Studio 端的必填项（用来显示名字），服务端完全不读，填什么都行，建议 `anima-turbo`
以免自己看混。想要更高画质就把 `quality` 改成 `high`。

## 涡轮 LoRA

官方 `circlestone-labs/Anima-Official-LoRAs` 里的 `anima-turbo-lora-v0.2` 默认融合，强度 1.0。
底层是 `GeneralLoRALoader.fuse_lora_to_base_model`：

- **在 CPU 上、`.to("cuda")` 之前融合**。冷 worker 本来就要重新 stream 权重，挂 adapter 会多一份搬运；
  融合后只有一份合并好的权重，出图零额外开销。
- **不可逆**：`clear_lora()` 清不掉，撤销只能重建 Space，或把 `ANIMA_TURBO_LORA` 设成 `none`。
- **键名是硬校验**：LoRA 的模块名要能命中底模，命中 0 个直接抛错，不会静默出一张没加速的糊图。
- 融合后**必须留在 cfg 1**：它是在 cfg 1 下蒸馏的，CFG 调到 4.5 会过饱和。

底模自带涡轮蒸馏时（`anima-turbo` 或基于它改的微调），改用 `ANIMA_TURBO_BUILTIN=1`：
保留 turbo 的步数与时长口径，但跳过 LoRA 融合，省掉 148M 下载和一次 CPU 融合，避免同一份蒸馏叠两遍。

## 换底模

官方仓库里的其它底模，只改 `ANIMA_DIFFUSION_FILE`：

| 文件 | 口径 |
|---|---|
| `anima-base-v1.0.safetensors` | 默认，没挂 LoRA 时 30 步 / cfg 4.5 |
| `anima-turbo-v1.0.safetensors` | 自带蒸馏，8–12 步 / cfg 1.0 → 配 `ANIMA_TURBO_BUILTIN=1` |
| `anima-aesthetic-v1.1.safetensors` | 画风更精致，base 口径 |

### 自带 turbo 的微调（One obsession V5 这类）

文件名里的 turbo 指的是**底座**。`unichan/one-obsession-anima` 的
`One obsession_animaV5turbo.safetensors` 是从官方 `anima-turbo-v1.0` 改出来的，
同仓库另外两个文件和 v1–v4 仍是 base 口径：

```
ANIMA_MODEL_ID       = unichan/one-obsession-anima
ANIMA_DIFFUSION_FILE = One obsession_animaV5turbo.safetensors   # 文件名带空格，照抄
ANIMA_TURBO_BUILTIN  = 1
```

显式设了 `ANIMA_TURBO_LORA` 也会被忽略（builtin 优先），`/diag` 的 `boot.turbo_builtin` 能确认。

### 自己的微调（Diving-Anima 这类）

只发布 DiT 一个文件、没有 TE/VAE，所以仓库分开指：

```
ANIMA_MODEL_ID       = Quiho/Diving-Anima_v8.0_checkpoint
ANIMA_DIFFUSION_FILE = divingAnima_v80.safetensors
ANIMA_BASE_REPO      = circlestone-labs/Anima      # 默认值，不用改
```

不用下载到别处、不用转 diffusers 目录、不用推自己仓库：启动时直接读原文件，先改 header 再用。
文档里没写推荐步数时，按融合的涡轮 LoRA 口径走 8 步 / cfg 1；
如果觉得强度过强（微调 + LoRA 的画风偏移），把 `ANIMA_LORA_SCALE` 调到 0.7–0.8 对比。
结构不同的模型这里帮不上，`boot.assets.diffusion.detected` 会是空列表。

## 配额

| 账号 | 每日额度 | 超额 |
|---|---|---|
| 未登录 | 2 分钟 | 硬停 |
| Free | 5 分钟 | 硬停 |
| PRO / Team | 40 分钟 | 自动扣预付费 credits，$1 / 10 分钟 |

- **计费看实际占用，准入看声明值**：`duration` 是预约不是账单，声明太长会让「剩余额度不足」提前触发。
- **窗口不是自然日**：从当天第一次用 GPU 起算 24 小时。
- **谁付费由 `X-IP-Token` 决定**：浏览器直连 `*.hf.space` 不带 HF 会话，基本落在未登录那档；
  `Authorization: Bearer hf_xxx` 不影响计费，`/diag` 的 `auth` 段能确认。
- **冷启动也计费**：权重搬运在 `@spaces.GPU` 执行期内。省钱靠一次调用多出几张（`n`），不是压步数。
- 按 3.5 秒一张算，Free 档 5 分钟约 85 张，未登录约 33 张（不含排队与冷启动开销）。

## 环境变量

界面上的底模名、涡轮方式、档位秒数和尺寸选项都从下面这些变量现算，没有写死的字符串，
换模型只改环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `ANIMA_MODEL_ID` | `circlestone-labs/Anima` | 底模（DiT）所在仓库 |
| `ANIMA_DIFFUSION_FILE` | `split_files/diffusion_models/anima-base-v1.0.safetensors` | 底模文件 |
| `ANIMA_BASE_REPO` | `circlestone-labs/Anima` | TE / VAE 所在仓库，换底模一般不用动 |
| `ANIMA_TEXT_ENCODER_FILE` | `split_files/text_encoders/qwen_3_06b_base.safetensors` | 文本编码器 |
| `ANIMA_VAE_FILE` | `split_files/vae/qwen_image_vae.safetensors` | VAE |
| `ANIMA_TURBO_LORA` | `anima-turbo-lora-v0.2.safetensors` | 融合的涡轮 LoRA；`none` = 不融合 |
| `ANIMA_TURBO_BUILTIN` | `0` | `1` = 底模自带蒸馏，保留 turbo 口径但跳过 LoRA 融合 |
| `ANIMA_LORA_REPO` | `circlestone-labs/Anima-Official-LoRAs` | LoRA 所在仓库 |
| `ANIMA_LORA_SCALE` | `1.0` | 融合强度 |
| `ANIMA_QWEN_TOKENIZER_ID` | `Qwen/Qwen3-0.6B` | 只下 tokenizer 文件 |
| `ANIMA_T5_TOKENIZER_ID` | `google/t5-v1_1-xxl` | 同上，依赖 `sentencepiece` + `protobuf>=7.36.1` |
| `ANIMA_REF_ADAPTER` | `anima_ref_adapter_v2_r64.safetensors` | 图生图适配器；`none` = 不下、`/edits` 回 501 |
| `ANIMA_REF_ADAPTER_REPO` | `ElectronGirl/anima-ref-adapter` | 适配器所在仓库 |
| `REF_GUIDANCE` | `1.0` | turbo 口径下请求没传时的参考引导强度 |
| `REF_GUIDANCE_BASE` | `4.5` | base 口径（cfg>1.5 或步数≥20）下的默认值 |
| `REF_END` / `REF_MEGAPIXELS` / `REF_STRENGTH` | `1.0` / `1.0` / `1.0` | 同上，都是图生图的默认值 |
| `GPU_DURATION` | `3`（挂 LoRA）/ `4` | 常规请求的声明秒数 |
| `DEFAULT_STEPS` / `DEFAULT_CFG` | `8` / `1.0`；不挂 LoRA 时 `30` / `4.5` | 请求里什么都没传时的口径 |
| `BASE_SEC` / `PER_MP_SEC` / `REF_SEC` | `3.4` / `0.04` / `0.2` | 时长模型的三个常数，见文件头 |
| `API_KEY` | 空 | 非空时校验 `Authorization: Bearer …` |

## 许可

Anima 本体与衍生模型是 CircleStone Labs 非商业许可（生成的图可以商用）。
