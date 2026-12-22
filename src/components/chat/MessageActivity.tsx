import { memo, useEffect, useMemo, useState } from "react";
import {
  AgentActivity,
  agentActivityMessages,
  type AgentActivityItem,
} from "../agents/agent-activity";
import { ThinkingShimmer } from "../agents/loading-states/thinking-shimmer";
import type { Message } from "../../lib/types";

/** 运行期日志：工作流节点在执行时实时推给 store */
export interface RunLog {
  nodeTitle: string;
  message: string;
  level: string;
}

interface MessageActivityProps {
  message: Message;
  /** 这条消息正在写入 */
  running?: boolean;
  /** 本次运行的起始时间（毫秒时间戳），用来跑计时 */
  startedAt?: number | null;
  /** 流式期间的实时日志；不传时回落到 message.meta.logs */
  liveLogs?: RunLog[];
}

/**
 * 落库后的日志是 `[节点] 消息` 的字符串，运行期是结构化对象，
 * 这里把两种来源归一成同一条活动流。
 */
function parseLogs(logs?: string[]): RunLog[] {
  if (!logs?.length) return [];
  return logs.map((line) => {
    const matched = /^\[([^\]]+)\]\s*([\s\S]*)$/.exec(line);
    return matched
      ? { nodeTitle: matched[1], message: matched[2], level: "info" }
      : { nodeTitle: "", message: line, level: "info" };
  });
}

function formatElapsed(seconds: number) {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return rest === 0 ? `${minutes} 分` : `${minutes} 分 ${rest} 秒`;
}

/**
 * 消息顶部的活动流：运行期显示当前阶段 + 计时，结束后收成一行可展开的执行轨迹。
 *
 * 思维链就走这里：模型透出 reasoning_content 时（MessageMeta.reasoning），
 * 先以「正在思考」出现、把推理原文实时铺开；正文一开始流出就换成「正在回复」；
 * 结束后收成「思考 X 秒」，点开还能回看整段推理。
 * 不支持推理的模型没有这一段，计时直接挂在「正在回复」上（responding）。
 */
export const MessageActivity = memo(function MessageActivity({
  message,
  running = false,
  startedAt,
  liveLogs,
}: MessageActivityProps) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [running]);

  const logs = running ? (liveLogs ?? []) : parseLogs(message.meta.logs);
  const reasoning = message.meta.reasoning?.trim() ?? "";

  const items = useMemo<AgentActivityItem[]>(() => {
    const next: AgentActivityItem[] = [];
    if (reasoning) {
      next.push({
        id: "reasoning",
        type: "text",
        // 推理是模型的原话：保留换行与缩进，不要当 Markdown 再解析一遍
        content: <span className="block whitespace-pre-wrap break-words">{reasoning}</span>,
      });
    }
    logs.forEach((log, index) => {
      next.push({
        id: `${index}-${log.nodeTitle}`,
        type: "step",
        label: log.level === "error" ? `失败：${log.message}` : log.message,
        meta: log.nodeTitle || undefined,
        status: running && index === logs.length - 1 ? "active" : "complete",
      });
    });
    return next;
  }, [logs, reasoning, running]);

  // 已经落库、又没有轨迹可看的消息不占位置
  if (!running && items.length === 0) return null;

  // 只有推理、没有工作流日志时，摘要里的时长用真正的思考时长，而不是整轮请求耗时
  const soloThought = Boolean(reasoning) && logs.length === 0;
  const measuredMs = soloThought
    ? (message.meta.reasoningMs ?? message.meta.durationMs ?? 0)
    : (message.meta.durationMs ?? 0);
  const duration = running
    ? startedAt
      ? Math.max(0, (now - startedAt) / 1000)
      : 0
    : Math.max(0, measuredMs / 1000);

  const thinking = Boolean(reasoning) && !message.content;

  /**
   * 有工作流日志时的收尾摘要要自己拼：组件的默认算法会把那条推理文本也算成一个「步骤」，
   * 于是 3 条日志会显示成「完成 4 个步骤」。这里分开数，思考时长也只取 `reasoningMs`。
   */
  const summary =
    reasoning && logs.length
      ? `思考 ${formatElapsed((message.meta.reasoningMs ?? 0) / 1000)} · ${logs.length} 个步骤`
      : undefined;

  return (
    <AgentActivity
      items={items}
      status={running ? "working" : "complete"}
      duration={duration}
      summary={summary}
      activeLabel={thinking ? agentActivityMessages.thinking : agentActivityMessages.responding}
      renderWorkingStatus={({ label, duration: elapsed }) => (
        <ThinkingShimmer className="truncate">
          {label}
          <span className="ml-1.5 font-normal tabular-nums">{formatElapsed(elapsed)}</span>
        </ThinkingShimmer>
      )}
      maxHeight={200}
      className="mb-1"
    />
  );
});
