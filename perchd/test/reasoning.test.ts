/** Each provider gets back what its model wrote, unchanged, and a task survives a provider that will not take it. */

import { expect, test } from "bun:test";
import { anthropicModel } from "../src/models/anthropic";
import { chatCompletionsModel, joinReasoning } from "../src/models/chat-completions";
import { adapterEffort } from "../src/models/factory";
import { responsesModel } from "../src/models/responses";
import type { Message, Model, Reasoning, TurnEvent, TurnRequest } from "../src/models/types";

const REQ: TurnRequest = { system: "You are Perch.", messages: [{ role: "user", text: "Open mail" }], tools: [{ name: "click", description: "Click", parameters: { type: "object", properties: {} } }] };
const sse = (events: object[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");

function server(replies: { status?: number; body: string }[]) {
  const bodies: any[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    const reply = replies[Math.min(bodies.length, replies.length) - 1]!;
    return new Response(reply.body, { status: reply.status ?? 200 });
  }) as unknown as typeof fetch;
  return { bodies, fetchImpl };
}

/** Runs a turn, then the next one with its result, as the loop does. */
async function twoTurns(model: Model) {
  const events: TurnEvent[] = [];
  for await (const e of model.turn(REQ, new AbortController().signal)) events.push(e);
  const reasoning = events.find((e): e is { type: "reasoning"; reasoning: Reasoning } => e.type === "reasoning")?.reasoning;
  const calls = events.flatMap((e) => (e.type === "tool_call" ? [e.call] : []));
  const messages: Message[] = [...REQ.messages, { role: "assistant", text: "", toolCalls: calls, ...(reasoning ? { reasoning } : {}) }, { role: "tool", callId: calls[0]!.id, name: "click", content: "ok" }];
  for await (const _ of model.turn({ ...REQ, messages }, new AbortController().signal)) { /* drain */ }
  return { events, reasoning };
}

const CLAUDE = sse([
  { type: "message_start", message: { usage: { input_tokens: 3, cache_creation_input_tokens: 40, cache_read_input_tokens: 900 } } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-a" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "Found it; opening." } },
  { type: "content_block_delta", index: 1, delta: { type: "signature_delta", signature: "sig-b" } },
  { type: "content_block_stop", index: 1 },
  { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "t1", name: "click", input: {} } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"ref":"e1"}' } },
  { type: "content_block_stop", index: 2 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
  { type: "message_stop" },
]);

test("Claude: thinking goes back as written, its notes show as progress, cached tokens count", async () => {
  const { bodies, fetchImpl } = server([{ body: CLAUDE }]);
  const { events } = await twoTurns(anthropicModel({ model: "claude-sonnet-5-6", apiKey: async () => "k" }, fetchImpl));
  expect(events).toContainEqual({ type: "note", delta: "Found it; opening." });
  expect(events.at(-1)).toEqual({ type: "done", usage: { input: 943, output: 5, cached: 900 } });
  expect(bodies[1].messages[1]).toEqual({ role: "assistant", content: [
    { type: "thinking", thinking: "", signature: "sig-a" },
    { type: "thinking", thinking: "Found it; opening.", signature: "sig-b" },
    { type: "tool_use", id: "t1", name: "click", input: { ref: "e1" } },
  ] });
});

test("Claude: refused thinking is left out and the task goes on", async () => {
  const refusal = JSON.stringify({ error: { message: "messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation." } });
  const { bodies, fetchImpl } = server([{ body: CLAUDE }, { status: 400, body: refusal }, { body: CLAUDE }]);
  await twoTurns(anthropicModel({ model: "claude-opus-5-6", apiKey: async () => "k" }, fetchImpl));
  expect(bodies).toHaveLength(3);
  expect(bodies[2].messages[1].content).toEqual([{ type: "tool_use", id: "t1", name: "click", input: { ref: "e1" } }]);
  // Still asks for its notes: only the reasoning was refused.
  expect(bodies[2].thinking).toEqual({ type: "adaptive", display: "updates" });
});

test("Claude: a model that does not know the notes setting is asked again without it, and older ones never are", async () => {
  const { bodies, fetchImpl } = server([{ status: 400, body: JSON.stringify({ error: { message: "thinking.display: Input should be 'omitted' or 'summarized'" } }) }, { body: CLAUDE }]);
  await twoTurns(anthropicModel({ model: "claude-sonnet-5-6", apiKey: async () => "k" }, fetchImpl));
  expect(bodies.map((b) => Boolean(b.thinking))).toEqual([true, false, false]);
  const old = server([{ body: CLAUDE }]);
  await twoTurns(anthropicModel({ model: "claude-haiku-4-5", apiKey: async () => "k" }, old.fetchImpl));
  expect(old.bodies[0].thinking).toBeUndefined();
});

const items = [
  { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENC" },
  { type: "message", id: "msg_1", status: "completed", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Looking." }] },
  { type: "function_call", id: "fc_1", status: "completed", call_id: "c1", name: "click", arguments: "{}" },
];
const RESPONSES = sse([...items.map((item) => ({ type: "response.output_item.done", item })), { type: "response.completed", response: { usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 80 }, output_tokens: 4 } } }]);

test("ChatGPT and Grok: encrypted reasoning goes back in order, with one cache key throughout", async () => {
  for (const provider of ["codex", "openai", "grok"] as const) {
    const { bodies, fetchImpl } = server([{ body: RESPONSES }]);
    const { events } = await twoTurns(responsesModel({ provider, model: "m-1", getToken: async () => ({ accessToken: "t" }) }, fetchImpl));
    expect(events.at(-1)).toEqual({ type: "done", usage: { input: 100, output: 4, cached: 80 } });
    const back = bodies[1].input.slice(2, 5);
    expect(back.map((i: any) => i.type)).toEqual(["reasoning", "message", "function_call"]);
    expect(back[0].encrypted_content).toBe("ENC");
    expect(back[1].phase).toBe("commentary");
    expect("id" in back[0]).toBe(provider === "grok");
    expect(bodies[1].prompt_cache_key).toBe(bodies[0].prompt_cache_key);
    expect(bodies[1].input.slice(0, 2)).toEqual(bodies[0].input);
  }
});

test("ChatGPT: refused reasoning is left out and the task goes on", async () => {
  const { bodies, fetchImpl } = server([{ body: RESPONSES }, { status: 400, body: JSON.stringify({ error: { message: "The encrypted content could not be verified." } }) }, { body: RESPONSES }]);
  await twoTurns(responsesModel({ provider: "codex", model: "m-1", getToken: async () => ({ accessToken: "t" }) }, fetchImpl));
  expect(bodies[2].input.some((i: any) => i.type === "reasoning")).toBe(false);
  expect(bodies[2].input.some((i: any) => i.type === "function_call")).toBe(true);
});

test("OpenRouter: reasoning goes back whole, and Claude's cache is asked for", async () => {
  const chunk = (delta: object, finish?: string) => ({ choices: [{ delta, ...(finish ? { finish_reason: finish } : {}) }] });
  const body = sse([
    chunk({ reasoning_details: [{ type: "reasoning.text", text: "Let me ", index: 0, signature: null }] }),
    chunk({ reasoning_details: [{ type: "reasoning.text", text: "look.", index: 0, signature: "sg" }] }),
    chunk({ tool_calls: [{ index: 0, id: "c1", function: { name: "click", arguments: "{}" } }] }, "tool_calls"),
  ]);
  const { bodies, fetchImpl } = server([{ body }]);
  await twoTurns(chatCompletionsModel({ provider: "openrouter", baseUrl: "https://or.example/v1", model: "anthropic/claude-sonnet-5.6", apiKey: async () => "k" }, fetchImpl));
  expect(bodies[1].messages[2].reasoning_details).toEqual([{ type: "reasoning.text", text: "Let me look.", index: 0, signature: "sg" }]);
  expect(bodies[0].cache_control).toEqual({ type: "ephemeral" });
  expect(bodies[0].messages[0].content[0].cache_control).toEqual({ type: "ephemeral" });
  expect(bodies[1].session_id).toBe(bodies[0].session_id);
  const other = server([{ body }]);
  await twoTurns(chatCompletionsModel({ provider: "custom", baseUrl: "https://c.example/v1", model: "m", apiKey: async () => null }, other.fetchImpl));
  expect(other.bodies[1]).not.toHaveProperty("session_id");
  expect(JSON.stringify(other.bodies[1])).not.toContain("reasoning_details");
});

test("reasoning pieces of different kinds stay apart", () => {
  expect(joinReasoning([{ type: "reasoning.summary", summary: "a", index: 0 }, { type: "reasoning.encrypted", data: "x", index: 0 }, { type: "reasoning.encrypted", data: "y", index: 1 }])).toHaveLength(3);
});

test("Grok is told how hard to think: left alone it takes its highest level", () => {
  expect(adapterEffort("grok", undefined)).toBe("medium");
  expect(adapterEffort("xai", undefined)).toBe("medium");
  expect(adapterEffort("grok", "low")).toBe("low");
});

test("ChatGPT and Grok: a model that will not give its reasoning is not asked for it again", async () => {
  for (const provider of ["openai", "grok"] as const) {
    const refusal = JSON.stringify({ error: { message: "Unsupported value: 'reasoning.encrypted_content' in 'include'." } });
    const { bodies, fetchImpl } = server([{ status: 400, body: refusal }, { body: RESPONSES }]);
    await twoTurns(responsesModel({ provider, model: "m-1", getToken: async () => ({ accessToken: "t" }) }, fetchImpl));
    expect(bodies.map((b) => "include" in b)).toEqual([true, false, false]);
  }
});

test("OpenRouter and local models: the last turn may not call a tool", async () => {
  const body = sse([{ choices: [{ delta: { content: "Done." }, finish_reason: "stop" }] }]);
  const { bodies, fetchImpl } = server([{ body }]);
  const model = chatCompletionsModel({ provider: "openrouter", baseUrl: "https://or.example/v1", model: "m", apiKey: async () => "k" }, fetchImpl);
  for (const toolChoice of [undefined, "none"] as const) for await (const _ of model.turn({ ...REQ, ...(toolChoice ? { toolChoice } : {}) }, new AbortController().signal)) { /* drain */ }
  expect(bodies.map((b) => b.tool_choice)).toEqual(["auto", "none"]);
});
