import { afterEach, expect, test } from "bun:test";
import { bundledModels } from "@neelsatyavolu/shared-ai-auth";
import { offeredModel } from "../src/app/app";
import { directChatModels, directModelSource } from "../src/app/direct-models";
import { sidebarModels } from "../src/app/sidebar-runner";
import { memoryKeychain } from "../src/config/keychain";
import { SettingsStore } from "../src/config/store";
import { describeModel } from "../src/models/catalog";
import { chatCompletionsModel } from "../src/models/chat-completions";
import { createModelRegistry } from "../src/models/registry";
import type { TurnRequest } from "../src/models/types";
import { fakeServer, json, PNG_1PX, sse, type FakeServer } from "./fixtures/fake-providers";
import { tempProfile } from "./helpers";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

/** An Ollama on this Mac with a model that takes tools, one that sees too, and one that does neither. */
function ollama(): FakeServer {
  const caps: Record<string, string[]> = { "qwen3:8b": ["completion", "tools"], "seer:4b": ["completion", "tools", "vision"], "plain:1b": ["completion"] };
  const s = fakeServer((req) => {
    if (req.path === "/v1/models") return json({ data: Object.keys(caps).map((id) => ({ id })) });
    if (req.path === "/api/version") return json({ version: "0.40.26" });
    if (req.path === "/api/show") return json({ capabilities: caps[req.body.model] });
    if (req.path === "/v1/chat/completions") return sse([{ choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] }]);
    return json({}, 404);
  });
  cleanups.push(s.stop);
  return s;
}

async function registryFor(urls = {}) {
  const { dir, cleanup } = tempProfile();
  cleanups.push(cleanup);
  const keychain = memoryKeychain();
  const registry = createModelRegistry({ store: await SettingsStore.open({ dir, keychain }), keychain, urls, catalog: async () => bundledModels, claudeCode: async () => ({ installed: false }), loopback: null });
  cleanups.push(registry.dispose);
  return registry;
}

const withImage = (): TurnRequest => ({ system: "s", messages: [{ role: "user", text: "look" }, { role: "assistant", text: "", toolCalls: [{ id: "1", name: "screenshot", args: {} }] }, { role: "tool", callId: "1", name: "screenshot", content: "screenshot 1×1", image: PNG_1PX }], tools: [] });
async function run(model: { turn: (r: TurnRequest, s: AbortSignal) => AsyncIterable<unknown> }, req = withImage()) {
  for await (const _ of model.turn(req, new AbortController().signal)) { /* drain */ }
}

test("a key's chat models: Perch's own pick first, no image models or dated copies, only efforts it takes", () => {
  const listed = ["gpt-6-luna", "gpt-image-2.5-sunburst", "gpt-6.1-sol-2026-08-07", "gpt-6.1-sol", "gpt-6-astra", "gpt-9-2027-01-01"].map((id) => describeModel("openai", id));
  const models = directChatModels("openai", listed);
  expect(models.map((m) => m.id)).toEqual(["openai:gpt-6-astra", "openai:gpt-6.1-sol", "openai:gpt-6-luna", "openai:gpt-9-2027-01-01"]);
  expect(models[0]).toEqual({ id: "openai:gpt-6-astra", label: "GPT-6 Astra", provider: "OpenAI API", efforts: ["low", "medium", "high", "max"] });
  expect(models.at(-1)!.efforts).toEqual([]);
});

test("a server on this Mac offers the models that take tools, and keeps them while it is off", async () => {
  const s = ollama();
  const registry = await registryFor();
  const source = directModelSource(async () => registry);
  expect(await source()).toEqual([]);
  await registry.connectEndpoint("custom", { baseUrl: `${s.url}/v1` });
  const on = await source();
  expect(on.map((m) => [m.id, m.provider])).toEqual([["custom:qwen3:8b", "On this Mac"], ["custom:seer:4b", "On this Mac"]]);
  const off = directModelSource(async () => ({ listProviders: registry.listProviders, listModels: () => Promise.reject(new Error("off")) }));
  expect(await off()).toEqual([]);
  let up = true;
  const flaky = directModelSource(async () => ({ listProviders: registry.listProviders, listModels: (id) => (up ? registry.listModels(id) : Promise.reject(new Error("off"))) }));
  await flaky();
  up = false;
  expect(await flaky()).toEqual(on);
  await registry.signOut("custom");
  expect(await flaky()).toEqual([]);
});

test("a model that can't see is told so instead of being sent an image; one that can gets it", async () => {
  const s = ollama();
  const registry = await registryFor();
  await registry.connectEndpoint("custom", { baseUrl: `${s.url}/v1` });
  for (const [model, sees] of [["qwen3:8b", false], ["seer:4b", true]] as const) {
    const handle = await registry.modelFor({ provider: "custom", model });
    if (handle.kind !== "model") throw new Error("not a model");
    await run(handle.model);
    const body = JSON.stringify(s.seen.at(-1)!.body);
    expect(body.includes(PNG_1PX)).toBe(sees);
    expect(body.includes("can't see images")).toBe(!sees);
  }
});

test("a chat on a server that is off says so, not that it isn't connected", async () => {
  const s = ollama();
  let now = 0;
  const { dir, cleanup } = tempProfile();
  cleanups.push(cleanup);
  const keychain = memoryKeychain();
  const registry = createModelRegistry({ store: await SettingsStore.open({ dir, keychain }), keychain, now: () => now, claudeCode: async () => ({ installed: false }), loopback: null, catalog: async () => bundledModels });
  cleanups.push(registry.dispose);
  await registry.connectEndpoint("custom", { baseUrl: `${s.url}/v1` });
  s.stop();
  now = 3_600_000;
  await expect(registry.modelFor({ provider: "custom", model: "qwen3:8b" })).rejects.toThrow("Check that it is running");
  await expect(registry.modelFor({ provider: "openai", model: "gpt-6-astra" })).rejects.toThrow("Connect OpenAI first.");
});

test("a request a local server cut short stops the task before any of its tool calls run", async () => {
  let input = 2050;
  let status = 200;
  let room = 4096;
  const s = fakeServer((req) => req.path === "/api/ps" ? json({ models: [{ name: "m", context_length: room }] }) : status === 200
    ? sse([{ choices: [{ delta: { tool_calls: [{ id: "1", function: { name: "click", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }, { choices: [], usage: { prompt_tokens: input, completion_tokens: 5 } }])
    : json({ error: { message: "The number of tokens to keep from the initial prompt is greater than the context length" } }, status));
  cleanups.push(s.stop);
  const make = (shortContext: boolean) => chatCompletionsModel({ provider: "custom", model: "m", baseUrl: s.url, apiKey: async () => null, shortContext });
  const req: TurnRequest = { system: "x".repeat(27_000), messages: [{ role: "user", text: "go" }], tools: [] };
  const got: unknown[] = [];
  const collect = async (m: ReturnType<typeof make>) => { got.length = 0; for await (const e of m.turn(req, new AbortController().signal)) got.push(e); };
  await expect(collect(make(true))).rejects.toThrow("enough room");
  expect(got).toEqual([]);
  // Unusually dense text, on a server with room to spare: not cut.
  room = 32_768;
  await collect(make(true));
  expect(got).toHaveLength(2);
  room = 4096;
  input = 6149;
  await collect(make(true));
  expect(got).toHaveLength(2);
  input = 2050;
  await collect(make(false));
  expect(got).toHaveLength(2);
  status = 400;
  await expect(collect(make(true))).rejects.toThrow("enough room");
});

test("a chat whose plan was signed out never moves to an API key by itself", () => {
  const key = directChatModels("anthropic", [describeModel("anthropic", "claude-opus-5-6")]);
  expect(offeredModel("claude:claude-opus-5-6", key)).toBe("claude:claude-opus-5-6");
  expect(offeredModel("claude-code:claude-opus-5-6", [...key, ...sidebarModels(bundledModels, ["claude"], () => false)])).toBe("claude:claude-opus-5-6");
  expect(offeredModel("anthropic:claude-opus-5-6", key)).toBe("anthropic:claude-opus-5-6");
});

test("a chat still on a server's old address stops rather than sending it the new server's key", async () => {
  const [a, b] = [ollama(), ollama()];
  const registry = await registryFor();
  await registry.connectEndpoint("custom", { baseUrl: `${a.url}/v1`, key: "first-key-0123456789abcdef" });
  const old = await registry.modelFor({ provider: "custom", model: "qwen3:8b" });
  if (old.kind !== "model") throw new Error("not a model");
  await run(old.model);
  await registry.connectEndpoint("custom", { baseUrl: `${b.url}/v1`, key: "second-key-0123456789abcdef" });
  const before = a.seen.length;
  await expect(run(old.model)).rejects.toThrow("another address");
  expect(a.seen.length).toBe(before);
  expect(JSON.stringify(a.seen)).not.toContain("second-key");
});
