import { useState } from "react";
import { Eye, EyeOff, ImageIcon, Plus, Trash2, X } from "lucide-react";
import { useStore } from "../../lib/store";
import {
  DEFAULT_IMAGE_PARAMS,
  activeImageProfile,
  createImageProfile,
  defaultImagePromptBlocks,
  endpointHost,
  imageEndpointFor,
  imageModeLabel,
  normalizeEndpoint,
  paramModel,
} from "../../lib/settings";
import { cn, safeJsonParse } from "../../lib/utils";
import type { ImageModelMode, ImageProfile } from "../../lib/types";
import { Button, IconButton } from "../ui/Button";
import { Field, Input, Switch, Textarea } from "../ui/Form";
import { Modal } from "../ui/Modal";
import { Pill, Segmented } from "../ui/Tabs";
import { ImagePromptEditor } from "../image/ImagePromptEditor";

/** 生图档案：一条 = 一个 endpoint + Key + 参数，默认文生图（JSON） */
export function ImageSettings() {
  const settings = useStore((s) => s.settings);
  const characters = useStore((s) => s.characters);
  const activeCharacterId = useStore((s) => s.activeCharacterId);
  const setSettings = useStore((s) => s.setSettings);
  const setImageEnabled = useStore((s) => s.setImageEnabled);
  const saveImageModel = useStore((s) => s.saveImageModel);
  const removeImageModel = useStore((s) => s.removeImageModel);
  const setActiveImageModel = useStore((s) => s.setActiveImageModel);
  const toast = useStore((s) => s.toast);

  const [draft, setDraft] = useState<ImageProfile | null>(null);
  const [baseline, setBaseline] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);

  const character = characters.find((c) => c.id === activeCharacterId) ?? null;
  const active = activeImageProfile(settings);
  const isNew = !!draft && !settings.imageModels.some((m) => m.id === draft.id);
  const dirty = !!draft && JSON.stringify(draft) !== baseline;

  const paramsCheck = safeJsonParse<Record<string, unknown>>(draft?.params ?? "{}");
  const paramsError = paramsCheck.ok ? undefined : `JSON 无效：${paramsCheck.error}`;

  const openEditor = (profile: ImageProfile) => {
    setDraft({ ...profile });
    setBaseline(JSON.stringify(profile));
    setShowKey(false);
    setRemovingId(null);
  };

  const closeEditor = () => {
    if (dirty && !window.confirm("这条生图档案有未保存的修改，确定放弃？")) return;
    setDraft(null);
  };

  const changeMode = (mode: ImageModelMode) => {
    if (!draft) return;
    // 地址已经落在 /images/edits 或 /images/generations 上时，跟着换掉这段尾巴，
    // 保住主机与版本号；自定义路径（认不出后缀）原样留着，由用户自己决定
    const tail = mode === "generate" ? "/images/generations" : "/images/edits";
    const current = normalizeEndpoint(draft.endpoint);
    const endpoint = /\/images\/(edits|generations)$/i.test(current)
      ? current.replace(/\/images\/(edits|generations)$/i, tail)
      : draft.endpoint;
    setDraft({ ...draft, mode, endpoint });
  };

  const handleSave = async () => {
    if (!draft) return;
    const model = paramModel(draft.params);
    await saveImageModel({
      ...draft,
      endpoint: normalizeEndpoint(draft.endpoint),
      name: draft.name.trim() || model || "未命名生图模型",
    });
    toast({ title: isNew ? "生图档案已添加" : "生图档案已保存", variant: "success" });
    setDraft(null);
  };

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-3 rounded-2xl bg-surface-2 p-inset-sm">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-[12.5px] font-medium text-fg">
            <ImageIcon size={14} className="text-primary" />
            实时绘制场景
          </p>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-fg-subtle">
            开启后角色每条回复都顺带画一张。优先走文生图：项目里的 Anima 笔记本跑起来就是一个自备模型，不用买闭源商业接口；图生图还在实验阶段，只建议拿一张角色面部大图当底图，用来让脸和画风稳定下来。
            关掉后不生成图片，也不显示悬浮画面。想换画风或构图，改下面的编排；想改「让角色返回 JSON」的约定，去空间设置的「上下文」。
          </p>
        </div>
        <Switch
          label="实时绘制场景"
          checked={settings.imageEnabled}
          onChange={(imageEnabled) => void setImageEnabled(imageEnabled)}
        />
      </div>

      <div className="space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-[12.5px] font-medium text-fg">生图模型</p>
            <p className="mt-0.5 text-[11.5px] leading-relaxed text-fg-subtle">
              共 {settings.imageModels.length} 条 · 当前使用「{active.name}」
            </p>
            <p className="mt-1 text-[11.5px] leading-relaxed text-fg-subtle">
              建议优先用项目内置的 Anima 笔记本自建后端（notebooks/anima_comfyui_api.ipynb）：文生图更稳，也不依赖闭源商业接口。图生图是实验性功能，建议只拿角色面部大图当底图。
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            leading={<Plus size={13} />}
            onClick={() => openEditor(createImageProfile({ name: `生图 ${settings.imageModels.length + 1}` }))}
          >
            新增
          </Button>
        </div>

        <div className="space-y-2">
          {settings.imageModels.map((profile) => {
            const isActive = profile.id === settings.activeImageModelId;
            const model = paramModel(profile.params);

            if (removingId === profile.id) {
              return (
                <div
                  key={profile.id}
                  className="flex items-center justify-between gap-2 rounded-2xl bg-danger/[0.08] p-inset-sm"
                >
                  <p className="min-w-0 text-[11.5px] leading-relaxed text-fg">
                    删除「{profile.name}」？<span className="text-fg-subtle"> 无法撤销</span>
                  </p>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      variant="danger"
                      size="sm"
                      leading={<Trash2 size={13} />}
                      onClick={async () => {
                        await removeImageModel(profile.id);
                        setRemovingId(null);
                      }}
                    >
                      删除
                    </Button>
                    <IconButton label="取消删除" onClick={() => setRemovingId(null)}>
                      <X size={14} />
                    </IconButton>
                  </div>
                </div>
              );
            }

            return (
              <div
                key={profile.id}
                className={cn(
                  "flex items-center gap-1 rounded-2xl p-1 transition-colors",
                  isActive ? "bg-primary-container" : "bg-surface-2 hover:bg-surface-3",
                )}
              >
                <button
                  type="button"
                  onClick={() => openEditor(profile)}
                  aria-label={`编辑生图档案 ${profile.name}`}
                  className="flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-inset-sm py-2 text-left"
                >
                  <span
                    className={cn(
                      "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[13px] font-semibold uppercase",
                      isActive ? "bg-[var(--bg)]/55 text-on-primary-container" : "bg-surface text-fg-muted",
                    )}
                  >
                    {(profile.name.trim() || model || "?").slice(0, 1)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium text-fg">{profile.name}</span>
                      <span
                        className={cn(
                          "shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium",
                          isActive ? "bg-[var(--bg)]/55 text-fg-muted" : "bg-surface text-fg-subtle",
                        )}
                      >
                        {imageModeLabel(profile)}
                      </span>
                      {!profile.apiKey.trim() && (
                        <span className="shrink-0 rounded-full bg-surface px-1.5 py-0.5 text-[10px] text-fg-subtle">
                          无 Key
                        </span>
                      )}
                    </span>
                    <span className="mt-0.5 block truncate text-[11px] text-fg-subtle">
                      {model ? `${model} · ` : ""}
                      {endpointHost(profile)}
                    </span>
                  </span>
                </button>

                <div className="flex shrink-0 items-center gap-1 pr-0.5">
                  {isActive ? (
                    <span className="px-inset-tight">
                      <Pill tone="default" className="bg-[var(--bg)]/55 text-fg-muted">
                        使用中
                      </Pill>
                    </span>
                  ) : (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 text-[11.5px]"
                      onClick={() => void setActiveImageModel(profile.id)}
                    >
                      使用
                    </Button>
                  )}
                  <IconButton
                    label={
                      settings.imageModels.length <= 1 ? "至少保留一条生图档案" : `删除生图档案 ${profile.name}`
                    }
                    disabled={settings.imageModels.length <= 1}
                    className="hover:text-danger disabled:opacity-30 disabled:hover:text-fg-subtle"
                    onClick={() => setRemovingId(profile.id)}
                  >
                    <Trash2 size={14} />
                  </IconButton>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="rounded-2xl bg-surface-2 p-inset-sm">
        <div className="mb-3 flex items-center justify-between gap-2">
          <p className="text-[12.5px] font-medium text-fg">生图提示词编排</p>
          <button
            type="button"
            onClick={() => void setSettings({ imagePromptBlocks: defaultImagePromptBlocks() })}
            className="text-[11px] text-fg-subtle transition-colors hover:text-primary"
          >
            恢复默认
          </button>
        </div>
        <ImagePromptEditor
          blocks={settings.imagePromptBlocks}
          onChange={(imagePromptBlocks) => void setSettings({ imagePromptBlocks })}
          characterName={character?.name}
          userName={settings.userName}
        />
      </div>

      <p className="text-[11.5px] leading-relaxed text-fg-subtle">
        画面固定按 1:1 方图出。图生图没有底图时会直接报错 —— 先在空间设置里上传一张角色面部大图，再到角色里选一张。
      </p>

      <Modal
        open={!!draft}
        onClose={closeEditor}
        title={isNew ? "新增生图档案" : "编辑生图档案"}
        subtitle={isNew ? "保存后才会出现在列表里" : "改完记得保存"}
        footer={
          draft ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setDraft({ ...draft, endpoint: imageEndpointFor(draft.mode) })}
              >
                用默认地址
              </Button>
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" onClick={closeEditor}>
                  取消
                </Button>
                <Button
                  variant={dirty ? "primary" : "ghost"}
                  size="sm"
                  disabled={!dirty || !!paramsError || !draft.endpoint.trim()}
                  onClick={handleSave}
                >
                  保存
                </Button>
              </div>
            </>
          ) : null
        }
      >
        {draft && (
          <div className="space-y-4 pb-1">
            <Field
              label="请求方式"
              hint={
                draft.mode === "edit"
                  ? "实验性：靠底图保住脸和画风，姿势与构图仍由提示词决定。建议只拿角色面部大图，效果最稳。"
                  : "推荐：画面完全由提示词决定。项目里的 notebooks/anima_comfyui_api.ipynb 跑起来就是一个自建后端，不依赖闭源商业接口。"
              }
            >
              <Segmented<ImageModelMode>
                value={draft.mode}
                onChange={changeMode}
                options={[
                  { id: "generate", label: "文生图" },
                  { id: "edit", label: "图生图" },
                ]}
              />
            </Field>

            <Field label="名称" hint="仅用于界面区分">
              <Input
                data-autofocus
                value={draft.name}
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                placeholder="Anima 自建"
              />
            </Field>

            <Field
              label="Endpoint"
              hint={
                draft.mode === "edit"
                  ? "原样请求，别漏 /v1；图生图一般以 /images/edits 结尾"
                  : "文生图以 /images/generations 结尾；本机服务填 127.0.0.1，跨机器填公网 https 地址（http 会被浏览器拦）"
              }
            >
              <Input
                value={draft.endpoint}
                onChange={(event) => setDraft({ ...draft, endpoint: event.target.value })}
                placeholder={imageEndpointFor(draft.mode)}
                spellCheck={false}
              />
            </Field>

            <Field label="API Key" hint="只存在本机；中转不校验鉴权时可以留空">
              <div className="relative">
                <Input
                  type={showKey ? "text" : "password"}
                  value={draft.apiKey}
                  onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })}
                  placeholder="sk-…"
                  className="pr-10"
                  spellCheck={false}
                />
                <IconButton
                  label={showKey ? "隐藏" : "显示"}
                  className="absolute right-1 top-1"
                  onClick={() => setShowKey((v) => !v)}
                >
                  {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                </IconButton>
              </div>
            </Field>

            <Field
              label="参数（JSON）"
              error={paramsError}
              hint={
                draft.mode === "edit"
                  ? "model 可以留空；自建后端认底模文件名，商业接口要求时再填。size 固定 1:1"
                  : "model 可以留空：自建后端留空就用默认底模。size 固定 1:1，其余按后端文档加"
              }
              action={
                <button
                  type="button"
                  onClick={() => setDraft({ ...draft, params: DEFAULT_IMAGE_PARAMS })}
                  className="text-[11px] text-fg-subtle transition-colors hover:text-primary"
                >
                  恢复默认
                </button>
              }
            >
              <Textarea
                value={draft.params}
                onChange={(event) => setDraft({ ...draft, params: event.target.value })}
                spellCheck={false}
                className="min-h-[140px] font-mono text-[12px] leading-relaxed"
              />
            </Field>
          </div>
        )}
      </Modal>
    </div>
  );
}
