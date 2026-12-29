import { expect, test } from "bun:test";
import { geminiModel, toGeminiContents } from "../src/models/gemini";
import type { Model, TurnEvent, TurnRequest } from "../src/models/types";

const REQ: TurnRequest = {
  system: "You are Perch.",
  messages: [
    { role: "user", text: "Open mail" },
    { role: "assistant", text: "", toolCalls: [{ id: "call_1", name: "navigate", args: { url: "https://mailroom.app" } }] },
    { role: "tool", callId: "call_1", name: "navigate", content: "opened mailroom.app", image: "AAAA" },
  ],
  tools: [{ name: "navigate", description: "Open a URL", parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false } }],
  effort: "high",
};

const sse = (chunks: object[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("");

function fakeFetch(responses: { status: number; body: string }[], seen: { url: string; init: RequestInit }[] = []): typeof fetch {
  let i = 0;
  return (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    const r = responses[Math.min(i++, responses.length - 1)]!;
    const bytes = new TextEncoder().encode(r.body);
    const stream = new ReadableStream({
      start(controller) {
        for (let k = 0; k < bytes.length; k += 23) controller.enqueue(bytes.subarray(k, k + 23));
        controller.close();
      },
    });
    return new Response(stream, { status: r.status });
  }) as unknown as typeof fetch;
}

async function collect(model: Model, req: TurnRequest = REQ): Promise<TurnEvent[]> {
  const out: TurnEvent[] = [];
  for await (const e of model.turn(req, new AbortController().signal)) out.push(e);
  return out;
}

test("Gemini native adapter streams text, tool calls, thoughtSignature, and cached token usage", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const stream = sse([
    { candidates: [{ content: { parts: [{ thought: true, text: "planning" }, { text: "Checking " }] } }] },
    {
      candidates: [
        {
          content: {
            parts: [
              { text: "mail." },
              { functionCall: { id: "g_1", name: "snapshot", args: {} }, thoughtSignature: "sig_abc" },
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 20, thoughtsTokenCount: 15, cachedContentTokenCount: 180 },
    },
  ]);

  const model = geminiModel({ model: "gemini-3.1-pro-preview", apiKey: async () => "AIza-SECRET-KEY" }, fakeFetch([{ status: 200, body: stream }], seen));
  const events = await collect(model);

  expect(seen[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse");
  expect((seen[0]!.init.headers as Record<string, string>)["x-goog-api-key"]).toBe("AIza-SECRET-KEY");
  const body = JSON.parse(String(seen[0]!.init.body));
  expect(body.systemInstruction).toEqual({ parts: [{ text: "You are Perch." }] });
  expect(body.generationConfig).toEqual({ thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true } });
  expect(body.tools[0].functionDeclarations[0].parameters.additionalProperties).toBeUndefined();
  expect(events.filter((e) => e.type === "text")).toEqual([
    { type: "text", delta: "Checking " },
    { type: "text", delta: "mail." },
  ]);
  expect(events.find((e) => e.type === "tool_call")).toEqual({
    type: "tool_call",
    call: { id: "g_1", name: "snapshot", args: {}, meta: { thoughtSignature: "sig_abc" } },
  });
  expect(events.find((e) => e.type === "reasoning")).toMatchObject({
    type: "reasoning",
    reasoning: { from: "gemini:gemini-3.1-pro-preview" },
  });
  expect(events.at(-1)).toEqual({ type: "done", usage: { input: 300, output: 35, cached: 180 } });
});

test("Gemini retries once without thinkingConfig on 400 and supports toolChoice=none", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const stream = sse([{ candidates: [{ content: { parts: [{ text: "Done." }] } }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 3 } }]);
  const model = geminiModel(
    { model: "gemini-2.0-flash", apiKey: async () => "AIza-SECRET-KEY" },
    fakeFetch([{ status: 400, body: '{"error":{"message":"Unknown name thinkingConfig"}}' }, { status: 200, body: stream }], seen),
  );
  const events = await collect(model, { ...REQ, toolChoice: "none" });
  expect(seen).toHaveLength(2);
  const retryBody = JSON.parse(String(seen[1]!.init.body));
  expect(retryBody.generationConfig).toBeUndefined();
  expect(retryBody.toolConfig).toEqual({ functionCallingConfig: { mode: "NONE" } });
  expect(events[0]).toEqual({ type: "text", delta: "Done." });
});

test("toGeminiContents keeps multimodal tool outputs native without synthetic user text", () => {
  const contents = toGeminiContents(REQ.messages);
  expect(contents).toHaveLength(3);
  expect(contents[2]).toEqual({
    role: "user",
    parts: [
      { functionResponse: { id: "call_1", name: "navigate", response: { output: "opened mailroom.app" } } },
      { inlineData: { mimeType: "image/jpeg", data: "AAAA" } },
    ],
  });
});
