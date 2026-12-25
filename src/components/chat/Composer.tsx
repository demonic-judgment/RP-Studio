import { type KeyboardEvent, useDeferredValue, useEffect, useMemo, useRef } from "react";
import { Sparkles } from "lucide-react";
import { useStore } from "../../lib/store";
import { reasoningPassbackEnabled, resolveModelConfig } from "../../lib/settings";
import type { Character, Space } from "../../lib/types";
import { estimateTokens } from "../../lib/utils";
import { assembleContext } from "../../lib/context";
import { PromptInput, type PromptInputMessages, type PromptModel } from "../agents/prompt-input";

/**
 * token 估算单独拆出来：它是输入层里唯一依赖整份历史消息的部分。
 * 输入框为空时不挂载，流式生成期间的每个 chunk 就不会把整个 Composer 带着重渲染。
 */
function TokenEstimate({
  space,
  character,
  input,
  userName,
  imageEnabled,
}: {
  space: Space;
  character: Character;
  input: string;
  userName: string;
  imageEnabled: boolean;
}) {
  const messages = useStore((s) => s.messages);
  // 打开了思维链回传时，历史里 assistant 的推理原文也会进请求，估算要把它算上
  const echoReasoning = useStore((s) => reasoningPassbackEnabled(resolveModelConfig(s.settings)));
  const tokens = useMemo(() => {
    try {
      return assembleContext({
        space,
        character,
        history: messages,
        input,
        userName,
        imageEnabled,
        echoReasoning,
      }).tokens;
    } catch {
      return estimateTokens(input);
    }
  }, [space, character, messages, input, userName, imageEnabled, echoReasoning]);

  if (tokens <= 0) return null;
  return (
    <span className="shrink-0 whitespace-nowrap pr-0.5 text-[10.5px] tabular-nums text-fg-subtle">
      上下文 ≈ {tokens} tokens
    </span>
  );
}

/** 快捷语插入后要靠它把焦点还给输入框；textarea 由组件内部持有，只能用 id 拿 */
const INPUT_ID = "composer-input";

const PROMPT_LABELS: Partial<PromptInputMessages> = {
  label: "消息输入",
  addToPrompt: "加入提示词",
  chooseModel: "选择模型",
  send: "发送",
  stop: "停止生成",
};

export function Composer({
  space,
  character,
  value,
  onChange,
  onSend,
  streaming,
  onStop,
  onHeightChange,
}: {
  space: Space;
  character: Character;
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  streaming: boolean;
  onStop: () => void;
  /** 悬浮输入层的实际高度（含底部留白），消息列表据此预留空间 */
  onHeightChange?: (height: number) => void;
}) {
  // 按字段订阅，别订整份 settings：调无关设置时输入层不该跟着重渲染。
  const modelProfiles = useStore((s) => s.settings.models);
  const activeModelId = useStore((s) => s.settings.activeModelId);
  const enterToSend = useStore((s) => s.settings.enterToSend);
  const showTokenEstimate = useStore((s) => s.settings.showTokenEstimate);
  const userName = useStore((s) => s.settings.userName);
  const imageEnabled = useStore((s) => s.settings.imageEnabled);
  const setActiveModel = useStore((s) => s.setActiveModel);
  const shellRef = useRef<HTMLDivElement>(null);

  // 输入框会随内容长高、快捷语行也可能出现／消失：把真实高度报给消息列表，
  // 让它的底部内边距始终等于输入层高度，最后几行消息永远不会被浮层压住。
  useEffect(() => {
    const el = shellRef.current;
    if (!el || !onHeightChange) return;
    const report = () => onHeightChange(el.offsetHeight);
    report();
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => observer.disconnect();
  }, [onHeightChange]);

  const models = useMemo<PromptModel[]>(
    () => modelProfiles.map((profile) => ({ value: profile.id, label: profile.name })),
    [modelProfiles],
  );

  // 上下文装配要扫一遍全部历史，打完一个字就重算会让长会话里的输入发涩。
  // 用降级值兜住：正文照常即时上屏，token 估算晚一帧跟上。
  const deferredValue = useDeferredValue(value);
  const estimateTokensNow = showTokenEstimate && deferredValue.trim().length > 0;
  const showQuickRow = space.quickPhrases.length > 0 || estimateTokensNow;

  const insertPhrase = (content: string) => {
    onChange(value.trim() ? `${value.trim()}\n${content}` : content);
    requestAnimationFrame(() => {
      const el = document.getElementById(INPUT_ID) as HTMLTextAreaElement | null;
      if (!el) return;
      el.focus();
      const end = el.value.length;
      el.setSelectionRange(end, end);
    });
  };

  // 组件默认「Enter 提交 / Shift+Enter 换行」，这里接管关掉 enterToSend 的情形：
  // Enter 退化成换行，⌘/Ctrl+Enter 照旧提交（组件本身也会处理带修饰键的回车）。
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      enterToSend ||
      event.key !== "Enter" ||
      event.shiftKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.nativeEvent.isComposing
    ) {
      return;
    }
    event.preventDefault();
    const el = event.currentTarget;
    const start = el.selectionStart ?? value.length;
    const end = el.selectionEnd ?? start;
    onChange(`${value.slice(0, start)}\n${value.slice(end)}`);
    requestAnimationFrame(() => {
      el.selectionStart = start + 1;
      el.selectionEnd = start + 1;
    });
  };

  const sendHint = enterToSend
    ? "Enter 发送 · Shift+Enter 换行"
    : "⌘/Ctrl+Enter 发送";

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20">
      {/* 这里不再铺不透明渐变色带：消息列表改用 mask 自身淡出，
          输入框左右两侧保持与页面一致的半透明底色（能透出背景）。 */}
      <div
        ref={shellRef}
        className="pointer-events-auto mx-auto w-full max-w-[820px] px-3 pb-4 sm:px-5 sm:pb-5"
      >
        <div className="rounded-[26px] bg-surface/90 p-2.5 shadow-float-soft backdrop-blur-xl transition-shadow focus-within:shadow-focus-soft dark:bg-surface-2/95">
          {showQuickRow && (
            <div className="flex items-center gap-2 px-1 pb-1.5">
              <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto no-scrollbar">
                {space.quickPhrases.length > 0 && (
                  <span className="flex shrink-0 items-center gap-1 pl-1 pr-0.5 text-[10.5px] font-medium uppercase tracking-[0.1em] text-fg-subtle">
                    <Sparkles size={11} />
                    快捷语
                  </span>
                )}
                {space.quickPhrases.map((phrase) => (
                  <button
                    key={phrase.id}
                    type="button"
                    onClick={() => insertPhrase(phrase.content)}
                    className="shrink-0 rounded-full bg-surface-2 px-inset-pill py-1.5 text-[11.5px] text-fg-muted transition-colors hover:bg-surface-3 hover:text-fg"
                    title={phrase.content}
                  >
                    {phrase.label}
                  </button>
                ))}
              </div>
              {estimateTokensNow && (
                <TokenEstimate
                  space={space}
                  character={character}
                  input={deferredValue}
                  userName={userName}
                  imageEnabled={imageEnabled}
                />
              )}
            </div>
          )}

          {/* 卡片外观由外层提供，组件只负责 textarea + 底部工具条（模型切换 / 发送） */}
          <PromptInput
            id={INPUT_ID}
            value={value}
            onValueChange={onChange}
            models={models}
            model={activeModelId}
            onModelChange={(id) => void setActiveModel(id)}
            onSubmit={() => onSend()}
            loading={streaming}
            onStop={onStop}
            minRows={1}
            maxRows={9}
            placeholder={sendHint}
            labels={PROMPT_LABELS}
            onKeyDown={handleKeyDown}
            className="rounded-[20px] border-0 bg-transparent p-0"
          />
        </div>
      </div>
    </div>
  );
}
