/**
 * The Anthropic Messages API, for a Claude API key (spec 7.3) or a Claude Pro or Max sign-in. A
 * sign-in's requests are shaped by shared-ai-auth's claudeRequest, which the subscription backend
 * requires.
 */

import { CLAUDE_CODE_VERSION, claudeRequest, claudeRequiredVersion } from "@neelsatyavolu/shared-ai-auth";
import { openStream, redactSecrets, sseJson, upstreamMessage } from "./http";
import { imageMediaType, ModelError, parseArgs, type Message, type Model, type Reasoning, type TurnEvent, type TurnRequest } from "./types";

export const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
/** Room for adaptive thinking before the answer or tool call; streaming keeps a large value safe. */
const MAX_TOKENS = 32_000;
/** Fast mode (research preview; Claude Opus 5.5, Opus 5 and Opus 4.8 on the Claude API, at a higher price). */
const FAST_BETA = "fast-mode-2026-02-01";

/**
 * These models return the notes they write between tool calls ("AA3236 is on time; checking the gate
 * next") as thinking blocks, empty unless asked for this way, and the chat would go quiet.
 */
const UPDATES_BETA = "thinking-display-updates-2026-08-18";
const WRITES_UPDATES = /^claude-(?:(?:opus|sonnet)-5-[5-9]|fable-5)/;

type Block = Record<string, unknown>;

const imageBlock = (data: string): Block => ({ type: "image", source: { type: "base64", media_type: imageMediaType(data), data } });

/** Tool results go back in a user message; consecutive results share one. `from`: whose turns go back as they were written. */
export function toAnthropicMessages(messages: Message[], from?: string): { role: "user" | "assistant"; content: Block[] }[] {
  const out: { role: "user" | "assistant"; content: Block[] }[] = [];
  for (const m of messages) {
    if (m.role === "assistant" && from && m.reasoning?.from === from) {
      out.push({ role: "assistant", content: m.reasoning.items });
      continue;
    }
    if (m.role === "assistant") {
      const content: Block[] = m.text ? [{ type: "text", text: m.text }] : [];
      for (const c of m.toolCalls) content.push({ type: "tool_use", id: c.id, name: c.name, input: c.args });
      out.push({ role: "assistant", content });
      continue;
    }
    const block: Block =
      m.role === "user"
        ? { type: "text", text: m.text }
        : { type: "tool_result", tool_use_id: m.callId, content: [{ type: "text", text: m.content }, ...(m.image ? [imageBlock(m.image)] : [])] };
    const extra = m.role === "user" && m.image ? [imageBlock(m.image)] : [];
    const last = out.at(-1);
    if (last?.role === "user" && m.role === "tool") last.content.push(block);
    else out.push({ role: "user", content: [block, ...extra] });
  }
  return out;
}

/** `oauth` (a Claude sign-in's access token) takes the place of `apiKey`. */
export function anthropicModel(
  opts: { model: string; apiKey?: () => Promise<string>; oauth?: () => Promise<string>; url?: string; fast?: boolean },
  fetchImpl: typeof fetch = fetch,
): Model {
  // Once the API rejects the effort or fast setting for this model (older models have none), stop sending it.
  let effortRejected = false;
  let fastRejected = false;
  // The Claude Code version a sign-in's requests advertise; raised once when a model needs a newer one.
  let version = CLAUDE_CODE_VERSION;
  const signedIn = Boolean(opts.oauth);
  let updates = WRITES_UPDATES.test(opts.model);
  let reasoningRejected = false;
  const id = `${signedIn ? "claude" : "anthropic"}:${opts.model}`;
  return {
    id,
    async *turn(req: TurnRequest, signal: AbortSignal): AsyncIterable<TurnEvent> {
      const key = await (opts.oauth ?? opts.apiKey ?? (() => Promise.reject(new ModelError("No Claude key or sign-in."))))();
      // The Claude API takes low through max; "none" (a Responses API value) has no Claude equivalent.
      let effort = effortRejected || req.effort === "none" ? undefined : req.effort;
      let fast = Boolean(opts.fast) && !fastRejected;
      const body = () => ({
        model: opts.model,
        max_tokens: MAX_TOKENS,
        // Its own cache point: the tools and instructions stay cached when old pages leave the history.
        system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
        messages: toAnthropicMessages(req.messages, reasoningRejected ? undefined : id),
        tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
        ...toolChoice(req),
        ...(effort ? { output_config: { effort } } : {}),
        ...(fast ? { speed: "fast" } : {}),
        ...(updates ? { thinking: { type: "adaptive", display: "updates" } } : {}),
        // Caches the conversation up to the newest block, so each step re-reads the prefix cheaply.
        cache_control: { type: "ephemeral" },
        stream: true,
      });
      const betas = () => [...(fast ? [FAST_BETA] : []), ...(updates ? [UPDATES_BETA] : [])];
      const request = () => {
        if (signedIn) {
          const shaped = claudeRequest(body(), { accessToken: key, version, betas: betas(), url: opts.url ?? ANTHROPIC_URL, entrypoint: "perch" });
          return { url: shaped.url, init: { method: "POST", headers: { ...shaped.headers, accept: "text/event-stream" }, body: JSON.stringify(shaped.body) } };
        }
        return {
          url: opts.url ?? ANTHROPIC_URL,
          init: {
            method: "POST",
            headers: {
              "x-api-key": key,
              "anthropic-version": "2023-06-01",
              "content-type": "application/json",
              accept: "text/event-stream",
              ...(betas().length ? { "anthropic-beta": betas().join(",") } : {}),
            },
            body: JSON.stringify(body()),
          },
        };
      };
      const stream = await openStream(
        request,
        {
          fetch: fetchImpl,
          signal,
          describe: (status, text) => upstreamMessage(status, text, signedIn ? "Sign in to Claude again in Settings → Models." : "Check the Claude API key in Perch's settings."),
          adjust: (text) => {
            // The subscription backend gates new models on the advertised Claude Code version.
            const needed = signedIn ? claudeRequiredVersion(text) : null;
            if (needed && needed !== version) {
              version = needed;
              return true;
            }
            if (fast && /speed|fast/i.test(text)) {
              fast = false;
              fastRejected = true;
              return true;
            }
            // Reasoning it will not take back: the task goes on without it.
            if (!reasoningRejected && /signature|thinking`? block/i.test(text)) {
              reasoningRejected = true;
              return true;
            }
            if (updates && /thinking|display|beta/i.test(text)) {
              updates = false;
              return true;
            }
            if (!effort || !/effort|output_config/i.test(text)) return false;
            effort = undefined;
            effortRejected = true;
            return true;
          },
        },
      );
      yield* readStream(stream, signal, key, id);
    },
  };
}

/** Allows parallel tool calls when the caller opts in (loop.ts runs read-only calls concurrently). */
function toolChoice(req: TurnRequest): object {
  if (!req.tools.length) return {};
  if (req.toolChoice === "none") return { tool_choice: { type: "none" } };
  return req.parallelTools ? { tool_choice: { type: "auto" } } : { tool_choice: { type: "auto", disable_parallel_tool_use: true } };
}

/** A block with one more piece of it. */
function grown(block: Block | undefined, delta: any): Block {
  if (delta?.type === "text_delta") return { ...block, text: `${block?.text ?? ""}${delta.text}` };
  if (delta?.type === "thinking_delta") return { ...block, thinking: `${block?.thinking ?? ""}${delta.thinking}` };
  if (delta?.type === "signature_delta") return { ...block, signature: `${block?.signature ?? ""}${delta.signature}` };
  return { ...block };
}

/** The turn as Claude wrote it, when it holds reasoning to send back. The API refuses empty text blocks. */
function* thought(blocks: Map<number, Block>, from: string): Iterable<{ type: "reasoning"; reasoning: Reasoning }> {
  const items = [...blocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => block).filter((b) => b.type !== "text" || b.text);
  if (items.some((b) => b.type === "thinking" || b.type === "redacted_thinking")) yield { type: "reasoning", reasoning: { from, items } };
}

async function* readStream(stream: ReadableStream<Uint8Array>, signal: AbortSignal, key: string, id: string): AsyncIterable<TurnEvent> {
  const tools = new Map<number, { id: string; name: string; json: string }>();
  const blocks = new Map<number, Block>();
  let input = 0;
  let cached = 0;
  let output = 0;
  /** The block the last note came from. */
  let noted: number | undefined;
  for await (const event of sseJson(stream, signal)) {
    switch (event.type) {
      case "message_start":
        // input_tokens is only what came after the last cache point.
        cached = event.message?.usage?.cache_read_input_tokens ?? 0;
        input = (event.message?.usage?.input_tokens ?? 0) + (event.message?.usage?.cache_creation_input_tokens ?? 0) + cached;
        break;
      case "content_block_start":
        if (event.content_block) blocks.set(event.index, event.content_block);
        if (event.content_block?.type === "tool_use") tools.set(event.index, { id: event.content_block.id, name: event.content_block.name, json: "" });
        break;
      case "content_block_delta":
        blocks.set(event.index, grown(blocks.get(event.index), event.delta));
        if (event.delta?.type === "text_delta" && event.delta.text) yield { type: "text", delta: event.delta.text };
        // The notes it writes between tool calls; its reasoning itself comes back empty.
        if (event.delta?.type === "thinking_delta" && event.delta.thinking) {
          yield { type: "note", delta: `${noted !== undefined && noted !== event.index ? "\n\n" : ""}${event.delta.thinking}` };
          noted = event.index;
        }
        if (event.delta?.type === "input_json_delta") {
          const tool = tools.get(event.index);
          if (tool) tool.json += event.delta.partial_json ?? "";
        }
        break;
      case "content_block_stop": {
        const tool = tools.get(event.index);
        if (tool) {
          const args = parseArgs(tool.json);
          blocks.set(event.index, { type: "tool_use", id: tool.id, name: tool.name, input: args });
          yield { type: "tool_call", call: { id: tool.id, name: tool.name, args } };
        }
        break;
      }
      case "message_delta":
        output = event.usage?.output_tokens ?? output;
        if (event.delta?.stop_reason === "refusal") throw new ModelError("Claude declined to continue this task. Try rewording it, or use another model.");
        break;
      case "message_stop":
        yield* thought(blocks, id);
        yield { type: "done", usage: { input, output, ...(cached ? { cached } : {}) } };
        return;
      case "error":
        throw new ModelError(redactSecrets(String(event.error?.message ?? "The model failed.")).split(key).join("[redacted]"));
    }
  }
  throw new ModelError("The model stopped before finishing. Try again.");
}
