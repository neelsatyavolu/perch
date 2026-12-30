/** The OpenAI Responses API: Codex (ChatGPT sign-in), Grok (xAI sign-in or key) and the OpenAI API (key). */

import { openStream, redactSecrets, sseJson, upstreamMessage, type Attempt } from "./http";
import { imageMediaType, ModelError, parseArgs, type Effort, type Message, type Model, type ToolSpec, type TurnEvent, type TurnRequest } from "./types";

export const CODEX_URL = "https://chatgpt.com/backend-api/codex/responses";
export const GROK_URL = "https://api.x.ai/v1/responses";
export const OPENAI_URL = "https://api.openai.com/v1/responses";

export type ResponsesTokens = { accessToken: string; accountId?: string };
export type ResponsesProvider = "codex" | "grok" | "openai";
export type ResponsesOptions = {
  provider: ResponsesProvider;
  model: string;
  getToken: () => Promise<ResponsesTokens>;
  /** Overrides the provider's endpoint (tests, or a gateway). */
  url?: string;
  /** Names the provider in key errors, such as "xAI" for a Grok API key. */
  label?: string;
  /** OpenAI API priority tier for faster turn latency. */
  fast?: boolean;
  /** Per-session prompt cache key so concurrent chats don't contend on one shared key. */
  cacheKey?: string;
};

/** `from`: whose turns go back as they were written. */
function inputItems(provider: ResponsesProvider, messages: Message[], from?: string): object[] {
  const text = (role: "user" | "assistant", value: string) =>
    provider === "grok" ? value : [{ type: role === "user" ? "input_text" : "output_text", text: value }];
  const items: object[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      items.push({
        role: "user",
        content: m.image
          ? [{ type: "input_text", text: m.text }, { type: "input_image", image_url: `data:${imageMediaType(m.image)};base64,${m.image}`, detail: "high" }]
          : text("user", m.text),
      });
    } else if (m.role === "assistant" && from && m.reasoning?.from === from) {
      items.push(...m.reasoning.items);
    } else if (m.role === "assistant") {
      if (m.text) items.push({ role: "assistant", content: text("assistant", m.text) });
      for (const c of m.toolCalls) items.push({ type: "function_call", call_id: c.id, name: c.name, arguments: JSON.stringify(c.args) });
    } else {
      items.push({ type: "function_call_output", call_id: m.callId, output: m.content });
      if (m.image) {
        items.push({
          role: "user",
          content: [{ type: "input_text", text: "Screenshot from the last step:" }, { type: "input_image", image_url: `data:${imageMediaType(m.image)};base64,${m.image}`, detail: "high" }],
        });
      }
    }
  }
  return items;
}

const CODEX_INSTRUCTIONS = "You are Perch, an agent that uses a web browser for the user. Follow the developer message.";

/** An item the model wrote, as it goes back. Codex keeps nothing, so an id would point at nothing there. */
function returned(provider: ResponsesProvider, item: Record<string, unknown>): Record<string, unknown> {
  if (provider === "grok") return item;
  const { id: _id, status: _status, ...rest } = item;
  return rest;
}

function tools(specs: ToolSpec[]): object[] {
  return specs.map((s) => ({ type: "function", name: s.name, description: s.description, parameters: s.parameters, strict: false }));
}

const CODEX_TURN_STATE_HEADER = "x-codex-turn-state";

function build(
  opts: ResponsesOptions,
  cacheKey: string,
  tokens: ResponsesTokens,
  req: TurnRequest,
  effort: Effort | undefined,
  fast: boolean,
  lowVerbosity: boolean,
  cacheRetention: boolean,
  turnState: string | undefined,
  from?: string,
): Attempt {
  // "none" is the final turn of a task: an answer in text, no more tool calls.
  const base = {
    model: opts.model,
    store: false,
    stream: true,
    tools: tools(req.tools),
    tool_choice: req.toolChoice === "none" ? "none" : "auto",
    parallel_tool_calls: Boolean(req.parallelTools),
    prompt_cache_key: cacheKey,
    ...(from ? { include: ["reasoning.encrypted_content"] } : {}),
  };
  const headers: Record<string, string> = {
    Authorization: `Bearer ${tokens.accessToken}`,
    "Content-Type": "application/json",
    Accept: "text/event-stream",
  };
  if (opts.provider !== "grok") {
    if (opts.provider === "codex") {
      headers.originator = "codex_cli_rs";
      headers["OpenAI-Beta"] = "responses=v1";
      if (tokens.accountId) headers["chatgpt-account-id"] = tokens.accountId;
      if (turnState) headers[CODEX_TURN_STATE_HEADER] = turnState;
    }
    const openaiEffort = effort === "max" ? "xhigh" : effort;
    // From GPT-6.2 on, `instructions` is read after the input and never cached, so Perch's go first in
    // the input. The Codex backend still wants the field.
    const input = [{ role: "developer", content: [{ type: "input_text", text: req.system }] }, ...inputItems(opts.provider, req.messages, from)];
    const body = {
      ...base,
      ...(opts.provider === "codex" ? { instructions: CODEX_INSTRUCTIONS } : {}),
      ...(opts.provider === "codex" && turnState ? { client_metadata: { [CODEX_TURN_STATE_HEADER]: turnState } } : {}),
      ...(fast && opts.provider === "openai" ? { service_tier: "priority" } : {}),
      ...(cacheRetention && opts.provider === "openai" ? { prompt_cache_retention: "24h" } : {}),
      ...(lowVerbosity ? { text: { verbosity: "low" } } : {}),
      input,
      ...(openaiEffort ? { reasoning: { effort: openaiEffort } } : {}),
    };
    return { url: opts.url ?? (opts.provider === "codex" ? CODEX_URL : OPENAI_URL), init: { method: "POST", headers, body: JSON.stringify(body) } };
  }
  headers["User-Agent"] = "grok-cli/1.0";
  const input = [{ role: "system", content: req.system }, ...inputItems("grok", req.messages, from)];
  // xAI takes low, medium or high.
  const grokEffort = effort === "xhigh" || effort === "max" ? "high" : effort === "none" ? undefined : effort;
  const body = { ...base, input, ...(grokEffort && /^grok-[4-9]/.test(opts.model) ? { reasoning: { effort: grokEffort } } : {}) };
  return { url: opts.url ?? GROK_URL, init: { method: "POST", headers, body: JSON.stringify(body) } };
}

export function responsesModel(opts: ResponsesOptions, fetchImpl: typeof fetch = fetch): Model {
  const signIn =
    opts.provider === "openai" || opts.label
      ? `Check the ${opts.label ?? "OpenAI"} key in Perch's settings.`
      : opts.provider === "codex"
        ? "Sign in to ChatGPT again in Perch's settings."
        : "Sign in to Grok again in Perch's settings.";
  // Once the provider rejects an optional parameter for this model, stop sending it.
  let effortRejected = false;
  let reasoningRejected = false;
  let fastRejected = false;
  let verbosityRejected = false;
  let retentionRejected = false;
  // Sticky routing token returned by the Codex backend so follow-up turns hit the same warm KV cache replica.
  let turnState: string | undefined;
  // Shared per-(provider, model) prefix key lets Turn 1 of fresh chats hit the cached static system+tools prefix.
  const cacheKey = opts.cacheKey ?? `perch-${opts.provider}-${opts.model}`.slice(0, 64);
  const id = `${opts.provider}:${opts.model}`;
  return {
    id,
    async *turn(req: TurnRequest, signal: AbortSignal): AsyncIterable<TurnEvent> {
      const tokens = await opts.getToken();
      let effort = effortRejected ? undefined : req.effort;
      let fast = Boolean(opts.fast) && !fastRejected;
      let lowVerbosity = !verbosityRejected;
      let cacheRetention = opts.provider === "openai" && !retentionRejected;
      const body = await openStream(
        () => build(opts, cacheKey, tokens, req, effort, fast, lowVerbosity, cacheRetention, turnState, reasoningRejected ? undefined : id),
        {
          fetch: fetchImpl,
          signal,
          describe: (status, text) => upstreamMessage(status, text, signIn),
          onResponse: (headers) => {
            const state = headers.get(CODEX_TURN_STATE_HEADER);
            if (state && !turnState) turnState = state;
          },
          adjust: (text) => {
            if (lowVerbosity && /verbosity|\btext\b/i.test(text)) {
              lowVerbosity = false;
              verbosityRejected = true;
              return true;
            }
            if (cacheRetention && /prompt_cache_retention/i.test(text)) {
              cacheRetention = false;
              retentionRejected = true;
              return true;
            }
            if (fast && /service_tier|priority/i.test(text)) {
              fast = false;
              fastRejected = true;
              return true;
            }
            // Reasoning it will not give or take back: the task goes on without it.
            if (!reasoningRejected && /encrypted|\binclude\b|reasoning'? item|item .*not found/i.test(text)) {
              reasoningRejected = true;
              return true;
            }
            if (!effort || !/effort|reasoning/i.test(text)) return false;
            effort = undefined;
            effortRejected = true;
            return true;
          },
        },
      );
      const items: Record<string, unknown>[] = [];
      for await (const event of sseJson(body, signal)) {
        switch (event.type) {
          case "response.output_text.delta":
            if (event.delta) yield { type: "text", delta: event.delta };
            break;
          case "response.output_item.done":
            if (event.item) items.push(returned(opts.provider, event.item));
            if (event.item?.type === "function_call") {
              yield { type: "tool_call", call: { id: event.item.call_id, name: event.item.name, args: parseArgs(event.item.arguments ?? "") } };
            }
            break;
          case "response.completed":
          case "response.incomplete": {
            const usage = event.response?.usage;
            const cached = usage?.input_tokens_details?.cached_tokens;
            // Only encrypted reasoning can go back; the rest is rebuilt from the text and calls.
            if (items.some((i) => i.type === "reasoning" && i.encrypted_content)) yield { type: "reasoning", reasoning: { from: id, items } };
            yield { type: "done", usage: usage ? { input: usage.input_tokens ?? 0, output: usage.output_tokens ?? 0, ...(cached ? { cached } : {}) } : undefined };
            return;
          }
          case "response.failed":
          case "error":
            throw new ModelError(redactSecrets(String(event.response?.error?.message ?? event.error?.message ?? event.message ?? "The model failed.")).split(tokens.accessToken).join("[redacted]"));
        }
      }
      throw new ModelError("The model stopped before finishing. Try again.");
    },
  };
}
