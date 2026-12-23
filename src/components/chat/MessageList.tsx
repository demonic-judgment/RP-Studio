import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ArrowDown, ChevronRight } from "lucide-react";
import { useStore } from "../../lib/store";
import type { Character, Message, Space } from "../../lib/types";
import { interpolate } from "../../lib/context";
import { countRounds, pickProfile, profileText } from "../../lib/profile";
import { CharacterAvatar, characterSeed } from "../character/CharacterAvatar";
import { MessageItem } from "./MessageItem";

/** 一次挂载多少条消息：长会话只渲染最近一页，向上滚再按页加载（带滚动位置补偿） */
const PAGE_SIZE = 40;

export const MessageList = memo(function MessageList({
  space,
  character,
  onQuickPhrase,
  bottomInset = 140,
}: {
  space: Space;
  character: Character;
  onQuickPhrase: (text: string) => void;
  /** 悬浮输入层高度，消息列表据此在底部预留空间，避免遮挡最后几行 */
  bottomInset?: number;
}) {
  const messages = useStore((s) => s.messages);
  // 只订阅布尔：整份 stream 每个 chunk 都换引用，订它等于让整个列表按 chunk 重渲染
  const streaming = useStore((s) => s.stream.running && s.stream.sessionId === s.activeSessionId);
  const activeSessionId = useStore((s) => s.activeSessionId);
  const editMessage = useStore((s) => s.editMessage);
  const regenerate = useStore((s) => s.regenerate);
  const removeMessage = useStore((s) => s.removeMessage);
  const switchVariant = useStore((s) => s.switchVariant);
  const branchConversation = useStore((s) => s.branchConversation);

  // 头像用的那张底图：角色自己选的，没选就退回空间底图库第一张
  const seed = characterSeed(character, space);

  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const atBottomRef = useRef(true);
  // 消息窗口：默认只挂最近一页，向上滚再按页把更早的消息放进 DOM
  const [startIndex, setStartIndex] = useState(() => Math.max(0, messages.length - PAGE_SIZE));
  const maxStart = Math.max(0, messages.length - PAGE_SIZE);
  const start = Math.min(startIndex, maxStart);
  const startRef = useRef(start);
  startRef.current = start;
  const visibleMessages = start > 0 ? messages.slice(start) : messages;
  const pendingPrependHeight = useRef<number | null>(null);
  const scrollRaf = useRef(0);

  useEffect(() => {
    atBottomRef.current = atBottom;
  }, [atBottom]);

  useEffect(
    () => () => {
      if (scrollRaf.current) cancelAnimationFrame(scrollRaf.current);
    },
    [],
  );

  // 用 mask 让消息在悬浮输入层上缘自然淡出（不再叠一层不透明色带），
  // 因此底部只需预留 淡出高度 + 呼吸间距。淡出带收窄到 32px，
  // 只够把最后一行溶进输入层，不会在它上方吃掉一整段可读区域。
  const fade = 32;
  const reserved = bottomInset + fade + 8;
  const maskImage = `linear-gradient(to bottom, #000 calc(100% - ${bottomInset + fade}px), transparent calc(100% - ${bottomInset}px))`;

  const scrollToBottom = (behavior: ScrollBehavior = "smooth") => {
    const el = scrollRef.current;
    if (!el) return;
    // 浏览器会把 1e9 夹到最大滚动位置：不用读 scrollHeight，少一次强制布局
    el.scrollTo({ top: 1e9, behavior });
  };

  const loadEarlier = useCallback(() => {
    const current = startRef.current;
    if (current <= 0 || pendingPrependHeight.current !== null) return;
    const el = scrollRef.current;
    pendingPrependHeight.current = el ? el.scrollHeight : 0;
    setStartIndex(Math.max(0, current - PAGE_SIZE));
  }, []);

  // 往上展开一页后把 scrollTop 垫回原位置，视图不会因为上方插入内容而跳走
  useLayoutEffect(() => {
    const before = pendingPrependHeight.current;
    if (before === null) return;
    pendingPrependHeight.current = null;
    const el = scrollRef.current;
    if (!el) return;
    const delta = el.scrollHeight - before;
    if (delta > 0) el.scrollTop += delta;
  }, [start]);

  useEffect(() => {
    if (atBottom) {
      const el = scrollRef.current;
      if (el) el.scrollTop = 1e9;
    }
    // 不再依赖流式正文：正文是逐帧长高的，React 侧的 chunk 更新滞后于实际高度，
    // 贴底交给下面的 ResizeObserver 更准，也少一次每 chunk 的强制布局。
  }, [messages.length, atBottom, streaming, reserved]);

  // 打字机是逐帧长高的，store 里的 buffer 却按 chunk 更新；
  // 直接盯内容高度，停在底部时才跟，避免每帧滚动都要等一次 React 重渲染。
  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!atBottomRef.current) return;
      const el = scrollRef.current;
      if (el) el.scrollTop = 1e9;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    scrollToBottom("auto");
    // 切换会话时直接落到底部
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSessionId]);

  const onScroll = () => {
    if (scrollRaf.current) return;
    scrollRaf.current = requestAnimationFrame(() => {
      scrollRaf.current = 0;
      const el = scrollRef.current;
      if (!el) return;
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
      if (nearBottom !== atBottomRef.current) {
        atBottomRef.current = nearBottom;
        setAtBottom(nearBottom);
      }
      // 滚到顶部附近且不在跟随底部时，自动往前展开一页
      if (!nearBottom && el.scrollTop < 240 && startRef.current > 0) loadEarlier();
    });
  };

  // 往上滚的瞬间就交还控制权：否则逐帧贴底的那一次滚动会把用户拽回来
  const onWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (event.deltaY >= 0) return;
    if (!atBottomRef.current) return;
    atBottomRef.current = false;
    setAtBottom(false);
  };

  return (
    <div className="relative min-h-0 flex-1">
      {/* 遮罩放在滚动容器外的包裹层：遮罩框不随滚动位移，也避开 iOS 上「遮罩 + overflow」的历史问题 */}
      <div className="h-full" style={{ maskImage, WebkitMaskImage: maskImage }}>
        <div
          ref={scrollRef}
          onScroll={onScroll}
          onWheel={onWheel}
          style={{ paddingBottom: reserved }}
          className="h-full overflow-y-auto overscroll-contain px-4 pt-6 [overflow-anchor:none] sm:px-6"
        >
          <div
            ref={contentRef}
            data-chat-thread
            className="mx-auto flex w-full max-w-[760px] flex-col gap-5"
          >
            {messages.length === 0 && !streaming ? (
              <CharacterIntro
                space={space}
                character={character}
                onQuickPhrase={onQuickPhrase}
              />
            ) : (
              <>
                {start > 0 ? (
                  <button
                    type="button"
                    onClick={loadEarlier}
                    className="mx-auto my-1 rounded-full bg-surface-2/70 px-3 py-1.5 text-[11px] text-fg-subtle transition-colors hover:bg-surface-3 hover:text-fg"
                  >
                    显示更早的 {Math.min(start, PAGE_SIZE)} 条消息
                  </button>
                ) : (
                  <CharacterBrief key={character.id} character={character} seed={seed} />
                )}
                {visibleMessages.map((message) => (
                  <MessageItem
                    key={message.id}
                    message={message}
                    name={message.role === "user" ? "你" : character.name}
                    avatarEmoji={message.role === "user" ? "🫧" : character.avatar}
                    avatarSeed={message.role === "user" ? "" : seed}
                    onEdit={editMessage}
                    onRegenerate={regenerate}
                    onDelete={removeMessage}
                    onSwitchVariant={switchVariant}
                    onBranch={branchConversation}
                    disabled={streaming}
                  />
                ))}
              </>
            )}

            {streaming && <StreamingBubble character={character} seed={seed} />}

            <div ref={bottomRef} className="h-2" />
          </div>
        </div>
      </div>

      <AnimatePresence>
        {!atBottom && (
          <motion.button
            initial={{ opacity: 0, y: 8, scale: 0.9 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.9 }}
            onClick={() => {
              atBottomRef.current = true;
              setAtBottom(true);
              scrollToBottom();
            }}
            aria-label="回到最新消息"
            style={{ bottom: bottomInset + 76 }}
            className="absolute left-1/2 z-10 flex h-8 w-8 -translate-x-1/2 items-center justify-center rounded-full bg-surface/90 text-fg-muted shadow-card backdrop-blur dark:bg-surface-2/95"
          >
            <ArrowDown size={15} />
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  );
});

const noop = () => {};

/**
 * 正在写入的那一条。store 里的 buffer 每个 chunk 都会换引用，
 * 把它单独关在这里订阅，外面的列表、顶栏、输入层就不用跟着每个 chunk 重渲染。
 */
function StreamingBubble({ character, seed }: { character: Character; seed: string }) {
  const buffer = useStore((s) => s.stream.buffer);
  // 推理文本单独订阅：活动流里的「正在思考」就是这段实时文本
  const reasoning = useStore((s) => s.stream.reasoning);
  const logs = useStore((s) => s.stream.logs);
  const startedAt = useStore((s) => s.stream.startedAt);
  const mode = useStore((s) => s.stream.mode);
  const sessionId = useStore((s) => s.activeSessionId);
  // 时间戳只取一次：每条 chunk 都 new Date() 会让 message 对象白白换引用
  const createdAtRef = useRef(new Date().toISOString());

  const message = useMemo<Message>(
    () => ({
      id: "streaming-virtual",
      sessionId: sessionId ?? "",
      role: "assistant",
      content: buffer,
      status: "streaming",
      meta: { viaWorkflow: mode === "workflow", reasoning },
      createdAt: createdAtRef.current,
    }),
    [buffer, reasoning, mode, sessionId],
  );

  const live = useMemo(() => ({ startedAt, logs }), [startedAt, logs]);

  return (
    <MessageItem
      message={message}
      name={character.name}
      avatarEmoji={character.avatar}
      avatarSeed={seed}
      streaming
      live={live}
      onEdit={noop}
      onRegenerate={noop}
      onDelete={noop}
      onSwitchVariant={noop}
      onBranch={noop}
    />
  );
}

/**
 * 角色档案（已经有消息时的形态）：压在消息列表顶部，不因为聊起来就消失。
 * 内容跟着会话走：整理过的用那一版，没整理过就是角色设定原文。
 * 默认展开；太长时卡片内部自己滚，用户可以收起，收起后再点展开。
 */
function CharacterBrief({ character, seed }: { character: Character; seed: string }) {
  const userName = useStore((s) => s.settings.userName);
  const profiles = useStore((s) => s.profiles);
  // 只订轮数这个数字：消息数组在流式/保存时会换引用，订整份会跟着白重渲染
  const rounds = useStore((s) => countRounds(s.messages));
  const [open, setOpen] = useState(true);
  const snapshot = useMemo(() => pickProfile(profiles, rounds), [profiles, rounds]);
  const setting = useMemo(
    () => interpolate(profileText(character, snapshot), { char: character.name, user: userName }).trim(),
    [character, snapshot, userName],
  );

  if (!setting) return null;

  return (
    <div className="rounded-2xl bg-surface-2/55 px-inset-lg py-3">
      <div className="flex items-center gap-2">
        <CharacterAvatar seed={seed} emoji={character.avatar} className="w-[13px]" emojiSize={9} />
        <span className="text-[10.5px] font-medium uppercase tracking-[0.12em] text-fg-subtle">
          角色档案
        </span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-fg-subtle/80">
          {character.name}
          <span className="ml-1.5 text-fg-subtle/60">
            {snapshot ? `第 ${snapshot.round} 轮版` : "角色设定"}
          </span>
        </span>
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          className="shrink-0 rounded-full px-1.5 py-0.5 text-[11px] text-fg-subtle transition-colors hover:bg-surface-3 hover:text-fg"
        >
          {open ? "收起" : "展开"}
        </button>
      </div>
      {open && (
        <p className="mt-2 max-h-[200px] overflow-y-auto whitespace-pre-wrap break-words text-[12px] leading-relaxed text-fg-muted">
          {setting}
        </p>
      )}
    </div>
  );
}

function CharacterIntro({
  space,
  character,
  onQuickPhrase,
}: {
  space: Space;
  character: Character;
  onQuickPhrase: (text: string) => void;
}) {
  const userName = useStore((s) => s.settings.userName);
  // 设定原文里可能有 {{char}} / {{user}}：展示插值后的版本，和真正送进模型的一致
  const setting = useMemo(
    () => interpolate(character.systemPrompt, { char: character.name, user: userName }).trim(),
    [character.systemPrompt, character.name, userName],
  );

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, ease: [0.16, 1, 0.3, 1] }}
      className="mx-auto mt-6 w-full max-w-[560px] sm:mt-12"
    >
      <div className="flex flex-col items-center text-center">
        <div className="relative">
          <div className="absolute inset-0 -z-10 scale-125 rounded-full bg-primary/18 blur-2xl" />
          <CharacterAvatar
            seed={characterSeed(character, space)}
            emoji={character.avatar}
            alt={character.name}
            className="w-[100px] shadow-card"
            rounded="rounded-[18px]"
            emojiSize={34}
          />
        </div>
        <h2 className="mt-4 text-[22px] font-semibold tracking-[-0.02em] text-fg">{character.name}</h2>
        {setting ? (
          <div className="mt-5 w-full max-w-[520px] rounded-2xl bg-surface-2/70 px-inset-lg py-4 text-left">
            <p className="mb-2 text-[10.5px] font-medium uppercase tracking-[0.12em] text-fg-subtle">
              角色档案
            </p>
            <p className="max-h-[260px] overflow-y-auto whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-fg-muted">
              {setting}
            </p>
          </div>
        ) : (
          <p className="mt-3 max-w-[440px] text-[12.5px] leading-relaxed text-fg-subtle">
            这个角色还没写设定。点左栏底部的「角色编辑」补一段，它会显示在这里，也会进入每次对话的上下文。
          </p>
        )}
        <p className="mt-3 text-[11.5px] text-fg-subtle">来自空间「{space.name}」</p>
      </div>

      {space.quickPhrases.length > 0 && (
        <div className="mt-8">
          <p className="mb-2.5 text-center text-[11px] font-medium uppercase tracking-[0.12em] text-fg-subtle">
            试试这样开场
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            {space.quickPhrases.slice(0, 4).map((phrase) => (
              <button
                key={phrase.id}
                onClick={() => onQuickPhrase(phrase.content)}
                className="group flex items-start gap-2 rounded-2xl bg-surface-2 px-inset-sm py-3 text-left text-[13px] leading-relaxed text-fg-muted transition-all hover:-translate-y-0.5 hover:bg-surface-3 hover:text-fg hover:shadow-card"
              >
                <ChevronRight size={14} className="mt-0.5 shrink-0 text-fg-subtle group-hover:text-primary" />
                <span className="line-clamp-2">{phrase.content}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="mt-8 flex flex-wrap items-center justify-center gap-2 text-[11px] text-fg-subtle">
        <Capability>共享设定</Capability>
        <Capability>专属提示</Capability>
        <Capability>画面同步</Capability>
        <Capability>数据只存本地</Capability>
      </div>
    </motion.div>
  );
}

function Capability({ children }: { children: React.ReactNode }) {
  return (
    <span className="rounded-full bg-surface-2 px-inset-pill py-1.5">{children}</span>
  );
}
