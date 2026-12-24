import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { useStore } from "../../lib/store";
import {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
} from "../../lib/settings";
import { cn } from "../../lib/utils";
import { LeftPanel } from "./LeftPanel";

/**
 * 桌面端常驻左侧边栏：不可收纳，和聊天区一起撑满整个窗口。
 * 窄屏不渲染它（App 里按断点二选一），那边仍然用遮罩式抽屉。
 * 右缘有可拖曳手柄调整宽度，松手后写回设置并跨刷新保留。
 */
export function Sidebar() {
  const drawer = useStore((s) => s.drawer);
  const openDrawer = useStore((s) => s.openDrawer);
  const savedWidth = useStore((s) => s.settings.sidebarWidth);
  const setSettings = useStore((s) => s.setSettings);

  const [width, setWidth] = useState(() => clampSidebarWidth(savedWidth));
  const [resizing, setResizing] = useState(false);
  const widthRef = useRef(width);
  const cleanupRef = useRef<(() => void) | null>(null);

  // 从窄屏拖宽时左抽屉可能还开着：它已经不该存在了，
  // 留着会让背景光斑一直停在 frozen 状态（Backdrop 认的是 drawer !== null）。
  useEffect(() => {
    if (drawer === "left") openDrawer(null);
  }, [drawer, openDrawer]);

  useEffect(() => {
    if (!resizing) setWidth(clampSidebarWidth(savedWidth));
  }, [savedWidth, resizing]);

  // 窗口缩窄时把侧边栏收进可用范围，保证聊天区始终留得下
  useEffect(() => {
    const onResize = () => setWidth((prev) => clampSidebarWidth(prev));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => () => cleanupRef.current?.(), []);

  const startResize = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const origin = widthRef.current;
    setResizing(true);

    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMove = (e: globalThis.PointerEvent) => {
      const next = clampSidebarWidth(origin + e.clientX - startX);
      widthRef.current = next;
      setWidth(next);
    };
    const onUp = () => {
      cleanupRef.current?.();
      const next = widthRef.current;
      if (next !== origin) void setSettings({ sidebarWidth: next }, { immediate: true });
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      cleanupRef.current = null;
      setResizing(false);
    };
    cleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const commitWidth = (next: number) => {
    const clamped = clampSidebarWidth(next);
    widthRef.current = clamped;
    setWidth(clamped);
    void setSettings({ sidebarWidth: clamped }, { immediate: true });
  };

  const onHandleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 48 : 16;
    let next: number | null = null;
    if (event.key === "ArrowLeft") next = width - step;
    else if (event.key === "ArrowRight") next = width + step;
    else if (event.key === "Home") next = MIN_SIDEBAR_WIDTH;
    else if (event.key === "End") next = MAX_SIDEBAR_WIDTH;
    else if (event.key === "Enter" || event.key === " ") next = DEFAULT_SIDEBAR_WIDTH;
    if (next === null) return;
    event.preventDefault();
    commitWidth(next);
  };

  return (
    <aside
      aria-label="空间、角色与会话"
      style={{ width }}
      className="relative z-10 hidden h-full shrink-0 flex-col border-r border-line bg-surface-2/60 backdrop-blur-xl backdrop-saturate-150 lg:flex"
    >
      <LeftPanel />

      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整侧边栏宽度"
        aria-valuemin={MIN_SIDEBAR_WIDTH}
        aria-valuemax={MAX_SIDEBAR_WIDTH}
        aria-valuenow={width}
        tabIndex={0}
        title="拖动调整宽度，双击恢复默认"
        onPointerDown={startResize}
        onDoubleClick={() => commitWidth(DEFAULT_SIDEBAR_WIDTH)}
        onKeyDown={onHandleKeyDown}
        className="group absolute -right-1.5 top-0 z-20 h-full w-3 cursor-col-resize touch-none select-none outline-none"
      >
        <span
          className={cn(
            "absolute inset-y-0 left-1/2 -translate-x-1/2 rounded-full transition-all duration-150",
            resizing ? "w-[3px] bg-primary" : "w-[2px] bg-transparent group-hover:bg-primary/60 group-focus-visible:bg-primary/60",
          )}
        />
        <span
          className={cn(
            "absolute left-1/2 top-1/2 h-8 w-[3px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary/50 transition-opacity duration-150",
            resizing ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100",
          )}
        />
      </div>
    </aside>
  );
}
