/**
 * The OpenAI-compatible Chat Completions API: OpenRouter, Google Gemini (its OpenAI-compatible
 * endpoint), LM Studio, Ollama and any custom endpoint (spec 7.3, "more providers").
 */

import { openStream, redactSecrets, sseJson, upstreamMessage } from "./http";
import type { ProviderId } from "./ids";
import { PROVIDERS } from "./providers";
import { imageMediaType, ModelError, parseArgs, type Message, type Model, type ToolCall, type TurnEvent, type TurnRequest, type Usage } from "./types";

export type ChatCompletionsOptions = {
  provider: ProviderId;
  /** The API root, ending before `/chat/completions`. */
  baseUrl: string;
  model: string;
  /** Null when the endpoint needs no key (local servers). */
  apiKey: () => Promise<string | null>;
  /** How this provider takes reasoning effort; omitted when it does not. */
  effortParam?: "reasoning_effort" | "reasoning";
  headers?: Record<string, string>;
  /** See Model.shortContext: local servers, and endpoints whose room for history is unknown. */
  shortContext?: boolean;
};

/** Claude & Gemini on OpenRouter cache explicitly marked blocks. */
const CACHE_POINT = { cache_control: { type: "ephemeral" } };

/**
 * Ollama drops the start of a request that doesn't fit, Perch's instructions first, and answers
 * anyway. Few texts run to this many characters a token, so a count that low is worth asking about.
 */
const MAX_CHARS_PER_TOKEN = 8;
const NO_ROOM = "This model doesn't have enough room for Perch's instructions and the page. Give it a context length of 32,000 or more in Ollama's or LM Studio's settings, then try again.";
const TOO_LONG = /context (length|size|window)|n_ctx|exceeds? .*context/i;

/** Whether Ollama runs the model with so little room that it must have cut the request (it keeps half the room's worth). */
async function ranOutOfRoom(baseUrl: string, model: string, read: number, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${baseUrl.replace(/\/v1\/?$/, "")}/api/ps`, { signal: AbortSignal.timeout(3_000) });
    const { models } = (await res.json()) as { models?: { name?: string; context_length?: number }[] };
    const room = models?.find((m) => m.name === model || m.name === `${model}:latest`)?.context_length;
    return typeof room === "number" && room < read * 3;
  } catch {
    return false;
  }
}

/** The text of a request, without its images. */
const textLength = (req: TurnRequest): number =>
  req.system.length + JSON.stringify(req.tools).length + req.messages.reduce((n, m) => n + (m.role === "tool" ? m.content.length : m.text.length), 0);

type Part = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
type ChatMessage = Record<string, unknown>;

const imagePart = (data: string): Part => ({ type: "image_url", image_url: { url: `data:${imageMediaType(data)};base64,${data}` } });

function toolCallOut(call: ToolCall): Record<string, unknown> {
  return { id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) }, ...(call.meta ?? {}) };
}

/** Tool results must follow their assistant message directly, so screenshots go in one user message after them. */
export function toChatMessages(system: string, messages: Message[], from?: string): ChatMessage[] {
  const out: ChatMessage[] = [{ role: "system", content: system }];
  let pending: string[] = [];
  const flush = () => {
    if (!pending.length) return;
    out.push({ role: "user", content: [{ type: "text", text: pending.length > 1 ? "Screenshots from the last steps:" : "Screenshot from the last step:" }, ...pending.map(imagePart)] });
    pending = [];
  };
  for (const m of messages) {
    if (m.role === "tool") {
      out.push({ role: "tool", tool_call_id: m.callId, content: m.content });
      if (m.image) pending = [...pending, m.image];
      continue;
    }
    flush();
    if (m.role === "user") out.push({ role: "user", content: m.image ? [{ type: "text", text: m.text }, imagePart(m.image)] : m.text });
    else out.push({ role: "assistant", content: m.text || null, ...(m.toolCalls.length ? { tool_calls: m.toolCalls.map(toolCallOut) } : {}), ...(from && m.reasoning?.from === from ? { reasoning_details: m.reasoning.items } : {}) });
  }
  flush();
  return out;
}

type PendingCall = { id: string; name: string; json: string; meta?: Record<string, unknown> };

/** Servers that omit `index` start a call with an id and continue it without one. */
function mergeToolDelta(calls: Map<number, PendingCall>, delta: any): Map<number, PendingCall> {
  const last = Math.max(-1, ...calls.keys());
  const index = typeof delta?.index === "number" ? delta.index : (delta?.id || last < 0) ? last + 1 : last;
  const prev = calls.get(index) ?? { id: "", name: "", json: "" };
  const next: PendingCall = {
    id: delta?.id || prev.id,
    name: delta?.function?.name || prev.name,
    json: prev.json + (typeof delta?.function?.arguments === "string" ? delta.function.arguments : ""),
    ...(delta?.extra_content || prev.meta ? { meta: delta?.extra_content ? { extra_content: delta.extra_content } : prev.meta } : {}),
  };
  return new Map(calls).set(index, next);
}

/** The pieces of OpenRouter's reasoning_details put together: a piece carries on the last one of its type and index. */
export function joinReasoning(pieces: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return pieces.reduce<Record<string, unknown>[]>((out, piece) => {
    const last = out.at(-1);
    if (!last || last.type !== piece.type || last.index !== piece.index) return [...out, piece];
    const grown = ["text", "summary", "data"].filter((k) => typeof piece[k] === "string").map((k) => [k, `${last[k] ?? ""}${piece[k]}`]);
    const known = Object.entries(piece).filter(([, v]) => v !== null && v !== undefined);
    return [...out.slice(0, -1), { ...last, ...Object.fromEntries(known), ...Object.fromEntries(grown) }];
  }, []);
}

export function chatCompletionsModel(opts: ChatCompletionsOptions, fetchImpl: typeof fetch = fetch): Model {
  const label = PROVIDERS[opts.provider].label;
  let effortRejected = false;
  let reasoningRejected = false;
  const id = `${opts.provider}:${opts.model}`;
  const sessionId = `perch-${crypto.randomUUID()}`;
  const router = opts.provider === "openrouter";
  const explicitCache = router && /^~?(anthropic|google)\//.test(opts.model);
  return {
    id,
    ...(opts.shortContext ? { shortContext: true } : {}),
    async *turn(req: TurnRequest, signal: AbortSignal): AsyncIterable<TurnEvent> {
      const key = await opts.apiKey();
      let effort = effortRejected || !opts.effortParam ? undefined : req.effort;
      const build = () => {
        const effortField = !effort ? {} : opts.effortParam === "reasoning" ? { reasoning: { effort } } : { reasoning_effort: effort };
        const body = {
          model: opts.model,
          stream: true,
          stream_options: { include_usage: true },
          messages: toChatMessages(req.system, req.messages, router && !reasoningRejected ? id : undefined).map((m) =>
            explicitCache && m.role === "system" ? { ...m, content: [{ type: "text", text: m.content, ...CACHE_POINT }] } : m),
          ...(router ? { session_id: sessionId } : {}),
          ...(explicitCache ? CACHE_POINT : {}),
          ...(req.tools.length
            ? {
                tools: req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })),
                tool_choice: req.toolChoice === "none" ? "none" : "auto",
                ...(req.parallelTools !== undefined ? { parallel_tool_calls: req.parallelTools } : {}),
              }
            : {}),
          ...effortField,
        };
        const headers: Record<string, string> = { "content-type": "application/json", accept: "text/event-stream", ...(opts.headers ?? {}) };
        if (key) headers.authorization = `Bearer ${key}`;
        return { url: `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`, init: { method: "POST", headers, body: JSON.stringify(body) } };
      };
      const hint = key ? `Check the ${label} key in Perch's settings.` : `${label} refused the request. Check its settings.`;
      const stream = await openStream(build, {
        fetch: fetchImpl,
        signal,
        describe: (status, text) => (opts.shortContext && status >= 400 && TOO_LONG.test(text) ? NO_ROOM : upstreamMessage(status, text, hint)),
        adjust: (text) => {
          // Reasoning it will not take back: the task goes on without it.
          if (router && !reasoningRejected && /reasoning_details|signature|thinking/i.test(text)) {
            reasoningRejected = true;
            return true;
          }
          if (!effort || !/effort|reasoning/i.test(text)) return false;
          effort = undefined;
          effortRejected = true;
          return true;
        },
      });
      let calls = new Map<number, PendingCall>();
      let usage: Usage | undefined;
      const pieces: Record<string, unknown>[] = [];
      let finished = false;
      const clean = (message: string) => (key ? redactSecrets(message).split(key).join("[redacted]") : redactSecrets(message));
      for await (const chunk of sseJson(stream, signal)) {
        if (chunk?.error) throw new ModelError(clean(String(chunk.error.message ?? chunk.error ?? "The model failed.")));
        if (chunk?.usage) usage = { input: chunk.usage.prompt_tokens ?? 0, output: chunk.usage.completion_tokens ?? 0, ...(chunk.usage.prompt_tokens_details?.cached_tokens ? { cached: chunk.usage.prompt_tokens_details.cached_tokens } : {}) };
        const choice = chunk?.choices?.[0];
        if (choice?.finish_reason) finished = true;
        const delta = choice?.delta;
        if (typeof delta?.content === "string" && delta.content) yield { type: "text", delta: delta.content };
        if (router && Array.isArray(delta?.reasoning_details)) pieces.push(...delta.reasoning_details);
        if (Array.isArray(delta?.tool_calls)) {
          for (const d of delta.tool_calls) calls = mergeToolDelta(calls, d);
        }
      }
      // A stream cut off before its finish reason may hold half a tool call: never run it.
      if (!finished) throw new ModelError("The model stopped before finishing. Try again.");
      // Before any tool call is handed over: it was made without all of the instructions.
      if (opts.shortContext && usage?.input && usage.input * MAX_CHARS_PER_TOKEN < textLength(req) && (await ranOutOfRoom(opts.baseUrl, opts.model, usage.input, fetchImpl))) throw new ModelError(NO_ROOM);
      const ordered = [...calls.entries()].sort(([a], [b]) => a - b);
      for (const [index, c] of ordered) {
        if (!c.name) continue;
        yield { type: "tool_call", call: { id: c.id || `call_${index}`, name: c.name, args: parseArgs(c.json), ...(c.meta ? { meta: c.meta } : {}) } };
      }
      if (pieces.length) yield { type: "reasoning", reasoning: { from: id, items: joinReasoning(pieces) } };
      yield usage ? { type: "done", usage } : { type: "done" };
    },
  };
}
