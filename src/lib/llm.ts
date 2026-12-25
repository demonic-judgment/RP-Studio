import type { ChatMessage, ModelConfig, ReasoningPassback } from "./types";
import { normalizeEndpoint, reasoningPassbackOf } from "./settings";
import { safeJsonParse } from "./utils";

export interface ChatRequest {
  config: ModelConfig;
  messages: ChatMessage[];
  signal?: AbortSignal;
  onDelta?: (delta: string, full: string) => void;
  /** 模型透出推理文本（思维链）时逐段回调；不支持推理的模型不会调用 */
  onReasoning?: (delta: string, full: string) => void;
}

export interface ChatResponse {
  content: string;
  /** 模型返回的推理原文（思维链）；没有就是空串 */
  reasoning: string;
  aborted: boolean;
  model?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

/** 各网关的推理字段名不同：DeepSeek / 多数兼容网关用 reasoning_content，OpenRouter 用 reasoning */
interface ReasoningCarrier {
  reasoning_content?: string | null;
  reasoning?: string | null;
}

function reasoningOf(source?: ReasoningCarrier | null): string {
  return source?.reasoning_content || source?.reasoning || "";
}

interface CompletionChunk {
  choices?: {
    delta?: ReasoningCarrier & { content?: string | null };
    message?: ReasoningCarrier & { content?: string | null };
  }[];
  usage?: ChatResponse["usage"];
  error?: { message?: string };
}

export type BuiltBody =
  | { ok: true; body: Record<string, unknown>; model: string; stream: boolean }
  | { ok: false; error: string };

/**
 * 内部消息 → 发给上游的 message 对象。
 *
 * `reasoning` 是应用自己的字段（历史里的思维链，来自 `meta.reasoning`），不能原样进请求体：
 * 只有模型档案打开了回传，才把它按选定的字段名（reasoning_content / reasoning）挂在
 * assistant 消息上；其余情况一律剥掉，保证发出去的是标准 `{ role, content }`。
 */
function wireMessage(message: ChatMessage, passback: ReasoningPassback): Record<string, unknown> {
  const wire: Record<string, unknown> = { role: message.role, content: message.content };
  const reasoning = typeof message.reasoning === "string" ? message.reasoning : "";
  if (passback !== "off" && message.role === "assistant" && reasoning.trim()) {
    wire[passback] = reasoning;
  }
  return wire;
}

/**
 * 参数 JSON 整体就是请求体：model / stream / temperature / top_p 等原样透传，
 * 应用只注入 messages（并把内部字段 reasoning 按档案换成回传字段 / 剥掉），
 * 并给 stream 补上缺省 true（渲染侧恒为流式）。
 */
export function buildBody(config: ModelConfig, messages: ChatMessage[]): BuiltBody {
  const parsed = safeJsonParse<Record<string, unknown>>(config.params || "{}");
  if (!parsed.ok) return { ok: false, error: `额外参数不是合法 JSON：${parsed.error}` };
  const extra = parsed.value && typeof parsed.value === "object" ? parsed.value : {};
  const model = typeof extra.model === "string" ? extra.model.trim() : "";
  if (!model) return { ok: false, error: "额外参数里缺少 model，无法发起请求" };
  const stream = extra.stream !== false;
  const passback = reasoningPassbackOf(config);
  return {
    ok: true,
    body: { ...extra, stream, messages: messages.map((m) => wireMessage(m, passback)) },
    model,
    stream,
  };
}

export async function chatCompletion({
  config,
  messages,
  signal,
  onDelta,
  onReasoning,
}: ChatRequest): Promise<ChatResponse> {
  const endpoint = normalizeEndpoint(config.endpoint);
  if (!endpoint) throw new Error("尚未配置 endpoint");

  const built = buildBody(config, messages);
  if (!built.ok) throw new Error(built.error);

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
    },
    body: JSON.stringify(built.body),
    signal,
  });

  if (!res.ok) {
    let detail = "";
    try {
      const text = await res.text();
      try {
        const json = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
        detail = typeof json.error === "string" ? json.error : json.error?.message || json.message || text;
      } catch {
        detail = text;
      }
    } catch {
      /* ignore */
    }
    throw new Error(`请求失败 ${res.status}${detail ? ` · ${detail.slice(0, 300)}` : ""}`);
  }

  const contentType = res.headers.get("content-type") || "";
  // 参数里关掉了 stream，或部分网关即使 stream=true 也返回整包 JSON
  if (!built.stream || !res.body || !contentType.includes("event-stream")) {
    const json = (await res.json()) as CompletionChunk;
    if (json.error?.message) throw new Error(json.error.message);
    const message = json.choices?.[0]?.message;
    const content = message?.content ?? "";
    const reasoning = reasoningOf(message);
    if (reasoning) onReasoning?.(reasoning, reasoning);
    if (content) onDelta?.(content, content);
    return { content, reasoning, aborted: false, model: built.model, usage: json.usage };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";
  let fullReasoning = "";
  let usage: ChatResponse["usage"];
  let aborted = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? "";
      for (const part of parts) {
        for (const line of part.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          let chunk: CompletionChunk;
          try {
            chunk = JSON.parse(payload) as CompletionChunk;
          } catch {
            continue;
          }
          if (chunk.error?.message) throw new Error(chunk.error.message);
          if (chunk.usage) usage = chunk.usage;
          const choice = chunk.choices?.[0];
          const reasoningDelta = reasoningOf(choice?.delta);
          if (reasoningDelta) {
            fullReasoning += reasoningDelta;
            onReasoning?.(reasoningDelta, fullReasoning);
          }
          const delta = choice?.delta?.content ?? "";
          if (delta) {
            full += delta;
            onDelta?.(delta, full);
          }
        }
      }
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      aborted = true;
    } else if (err instanceof Error && /abort/i.test(err.message)) {
      aborted = true;
    } else {
      throw err;
    }
  } finally {
    reader.releaseLock();
  }

  return { content: full, reasoning: fullReasoning, aborted, model: built.model, usage };
}
