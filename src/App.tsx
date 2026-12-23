import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { useStore } from "./lib/store";
import { useWideLayout } from "./lib/hooks/use-wide-layout";
import { applyTheme, watchSystemTheme } from "./lib/theme";
import { cn } from "./lib/utils";
import { Backdrop } from "./components/home/Backdrop";
import { ChatView } from "./components/chat/ChatView";
import { Sidebar } from "./components/drawers/Sidebar";
import { Toasts } from "./components/ui/Toasts";
import { Button } from "./components/ui/Button";

// 首屏只带聊天区。抽屉、角色编辑器和悬浮画面都用不到就永远不下载，
// 拆成独立 chunk 也让 dev 冷启动少编译几千行组件。
const loadImageStage = () => import("./components/image/ImageStage");
const loadLeftDrawer = () => import("./components/drawers/LeftDrawer");
const loadSettingsDrawer = () => import("./components/drawers/SettingsDrawer");
const loadSpaceDrawer = () => import("./components/drawers/SpaceDrawer");
const loadCharacterEditor = () => import("./components/character/CharacterEditor");

const ImageStageLazy = lazy(() => loadImageStage().then((m) => ({ default: m.ImageStage })));
const LeftDrawerLazy = lazy(() => loadLeftDrawer().then((m) => ({ default: m.LeftDrawer })));
const SettingsDrawerLazy = lazy(() => loadSettingsDrawer().then((m) => ({ default: m.SettingsDrawer })));
const SpaceDrawerLazy = lazy(() => loadSpaceDrawer().then((m) => ({ default: m.SpaceDrawer })));
const CharacterEditorLazy = lazy(() => loadCharacterEditor().then((m) => ({ default: m.CharacterEditor })));

/**
 * 抽屉首次打开时才挂载、之后保持挂载：关闭时组件还在，Drawer
 * 自己的退出动画才能播完；打开按钮在静态壳里，一点就触发按需加载。
 */
function DeferredDrawer({
  which,
  children,
}: {
  which: "left" | "settings" | "space" | "character";
  children: ReactNode;
}) {
  const open = useStore((s) => s.drawer === which);
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);
  if (!mounted) return null;
  return <Suspense fallback={null}>{children}</Suspense>;
}

function DeferredImageStage() {
  const enabled = useStore((s) => s.settings.imageEnabled);
  if (!enabled) return null;
  return (
    <Suspense fallback={null}>
      <ImageStageLazy />
    </Suspense>
  );
}

export default function App() {
  const wide = useWideLayout();
  const ready = useStore((s) => s.ready);
  const initError = useStore((s) => s.initError);
  const init = useStore((s) => s.init);
  const theme = useStore((s) => s.settings.theme);
  const accent = useStore((s) => s.settings.accent);
  /** 设了背景图时，内容列变成高斯模糊遮罩，让底图化成一团柔光透上来 */
  const hasBackground = useStore((s) => Boolean(s.settings.background?.url));

  useEffect(() => {
    void init();
  }, [init]);

  // index.html 里的启动页会一直盖在最上层，直到界面可显示（或报错）再淡出移除。
  // 放在 React 里而不是入口脚本里：ready / initError 的状态这里最清楚。
  useEffect(() => {
    if (!ready && !initError) return;
    const splash = document.getElementById("boot-splash");
    if (!splash) return;
    splash.classList.add("is-out");
    const timer = window.setTimeout(() => splash.remove(), 240);
    return () => window.clearTimeout(timer);
  }, [ready, initError]);

  useEffect(() => {
    applyTheme(theme, accent);
    return watchSystemTheme(theme, accent, () => {
      // 系统主题变化时重新应用 CSS 变量
      applyTheme(theme, accent);
    });
  }, [theme, accent]);

  // 启动完成后趁浏览器空闲把按需组件预取回来，首次点开抽屉不用等 chunk。
  useEffect(() => {
    if (!ready) return;
    const warm = () => {
      void Promise.allSettled([
        loadImageStage(),
        loadLeftDrawer(),
        loadSettingsDrawer(),
        loadSpaceDrawer(),
        loadCharacterEditor(),
      ]);
    };
    const idle = (
      window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      }
    );
    if (typeof idle.requestIdleCallback === "function") {
      const id = idle.requestIdleCallback(warm, { timeout: 2500 });
      return () => idle.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(warm, 1200);
    return () => window.clearTimeout(timer);
  }, [ready]);

  if (!ready) {
    // 正常情况下 index.html 的内联 #boot-splash 已经盖满整屏，React 这里不必再画一遍
    //（少挂一个 Backdrop 和一堆模糊光斑）。仅当它已被移除而 store 又回到未就绪时兜底。
    if (document.getElementById("boot-splash")) return null;
    return (
      <div className="relative flex h-full items-center justify-center">
        <div className="flex flex-col items-center gap-4">
          <div className="relative">
            <div className="absolute inset-0 scale-150 rounded-full bg-primary/25 blur-2xl" />
            <div className="relative flex h-14 w-14 items-center justify-center rounded-2xl bg-primary text-[15px] font-bold text-on-primary shadow-float">
              RP
            </div>
          </div>
          <div className="text-center">
            <p className="text-[13px] font-medium text-fg">正在启动本地数据库</p>
            <p className="mt-1 text-[11.5px] text-fg-subtle">PGlite · WASM Postgres 首次加载稍慢</p>
          </div>
          <div className="h-1 w-40 overflow-hidden rounded-full bg-surface-3">
            <div className="h-full w-1/2 shimmer rounded-full" />
          </div>
        </div>
      </div>
    );
  }

  if (initError) {
    return (
      <div className="relative flex h-full items-center justify-center px-6">
        <Backdrop />
        <div className="max-w-[420px] rounded-3xl bg-surface p-inset-lg text-center shadow-card">
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-xl bg-danger/10 text-lg">
            ⚠️
          </div>
          <h1 className="text-[16px] font-semibold text-fg">数据库启动失败</h1>
          <p className="mt-2 break-words text-[12.5px] leading-relaxed text-fg-muted">{initError}</p>
          <p className="mt-1 text-[11.5px] leading-relaxed text-fg-subtle">
            可能是浏览器禁用了 IndexedDB，或处于无痕模式。
          </p>
          <Button variant="primary" className="mt-4 w-full" onClick={() => window.location.reload()}>
            重新加载
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex h-full w-full overflow-hidden">
      <Backdrop />

      {/* 两个容器并排撑满整页：桌面端左栏常驻，窄屏左栏让位给抽屉 */}
      {wide ? <Sidebar /> : null}

      <div
        className={cn(
          "relative flex h-full min-w-0 flex-1 flex-col overflow-hidden",
          hasBackground
            ? "bg-surface/45 backdrop-blur-xl backdrop-saturate-150"
            : "bg-surface/55 backdrop-blur-[2px]",
        )}
      >
        <ChatView />
      </div>

      {/* 悬浮画面：开关打开时才出现，可拖拽 / 缩放，压在抽屉之下 */}
      <DeferredImageStage />

      {wide ? null : (
        <DeferredDrawer which="left">
          <LeftDrawerLazy />
        </DeferredDrawer>
      )}
      <DeferredDrawer which="settings">
        <SettingsDrawerLazy />
      </DeferredDrawer>
      <DeferredDrawer which="space">
        <SpaceDrawerLazy />
      </DeferredDrawer>
      <DeferredDrawer which="character">
        <CharacterEditorLazy />
      </DeferredDrawer>
      <Toasts />
    </div>
  );
}
