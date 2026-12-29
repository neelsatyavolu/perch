/**
 * Native Google Gemini GenerateContent streaming API (`:streamGenerateContent?alt=sse`).
 * Supports native systemInstruction, functionDeclarations, multimodal functionResponse parts,
 * thinkingConfig + thoughtSignature round-tripping, and cached token usage reporting.
 */

import { openStream, redactSecrets, sseJson, upstreamMessage, type Attempt } from "./http";
import { imageMediaType, ModelError, type Effort, type Message, type Model, type Reasoning, type ToolCall, type ToolSpec, type TurnEvent, type TurnRequest, type Usage } from "./types";

export const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta";

export type GeminiOptions = {
  model: string;
  apiKey: () => Promise<string>;
  baseUrl?: string;
};

type GeminiPart = Record<string, unknown>;
type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };

/** Recursively removes JSON Schema keywords Gemini's functionDeclarations schema rejects. */
function cleanSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(cleanSchema);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "additionalProperties" || k === "$schema") continue;
    out[k] = cleanSchema(v);
  }
  return out;
}

function functionDeclarations(tools: readonly ToolSpec[]): Record<string, unknown>[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: cleanSchema(t.parameters),
  }));
}

function thinkingLevel(effort: Effort | undefined): "LOW" | "MEDIUM" | "HIGH" | undefined {
  if (!effort || effort === "none") return undefined;
  if (effort === "low") return "LOW";
  if (effort === "medium") return "MEDIUM";
  return "HIGH";
}

/** Maps Perch messages into Gemini native `contents`, preserving thought parts and multimodal tool responses. */
export function toGeminiContents(messages: readonly Message[], from?: string): GeminiContent[] {
  const out: GeminiContent[] = [];
  const push = (role: "user" | "model", parts: GeminiPart[]) => {
    if (!parts.length) return;
    const last = out.at(-1);
    if (last?.role === role) last.parts.push(...parts);
    else out.push({ role, parts: [...parts] });
  };

  for (const m of messages) {
    if (m.role === "user") {
      const parts: GeminiPart[] = [{ text: m.text }];
      if (m.image) parts.push({ inlineData: { mimeType: imageMediaType(m.image), data: m.image } });
      push("user", parts);
    } else if (m.role === "assistant" && from && m.reasoning?.from === from) {
      push("model", m.reasoning.items as GeminiPart[]);
    } else if (m.role === "assistant") {
      const parts: GeminiPart[] = [];
      if (m.text) parts.push({ text: m.text });
      for (const c of m.toolCalls) {
        const sig = typeof c.meta?.thoughtSignature === "string" ? { thoughtSignature: c.meta.thoughtSignature } : {};
        parts.push({ functionCall: { id: c.id, name: c.name, args: c.args }, ...sig });
      }
      push("model", parts);
    } else {
      const parts: GeminiPart[] = [
        {
          functionResponse: {
            id: m.callId,
            name: m.name,
            response: { output: m.content },
          },
        },
      ];
      if (m.image) parts.push({ inlineData: { mimeType: imageMediaType(m.image), data: m.image } });
      push("user", parts);
    }
  }
  return out;
}

export function geminiModel(opts: GeminiOptions, fetchImpl: typeof fetch = fetch): Model {
  let effortRejected = false;
  let reasoningRejected = false;
  const id = `gemini:${opts.model}`;
  const base = (opts.baseUrl ?? GEMINI_URL).replace(/\/+$/, "");

  return {
    id,
    async *turn(req: TurnRequest, signal: AbortSignal): AsyncIterable<TurnEvent> {
      const key = await opts.apiKey();
      let level = effortRejected ? undefined : thinkingLevel(req.effort);
      let callCounter = 0;

      const build = (): Attempt => {
        const generationConfig: Record<string, unknown> = {};
        if (level) generationConfig.thinkingConfig = { thinkingLevel: level, includeThoughts: true };
        const body: Record<string, unknown> = {
          systemInstruction: { parts: [{ text: req.system }] },
          contents: toGeminiContents(req.messages, reasoningRejected ? undefined : id),
          ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
          ...(req.tools.length
            ? {
                tools: [{ functionDeclarations: functionDeclarations(req.tools) }],
                toolConfig: { functionCallingConfig: { mode: req.toolChoice === "none" ? "NONE" : "AUTO" } },
              }
            : {}),
        };
        return {
          url: `${base}/models/${encodeURIComponent(opts.model)}:streamGenerateContent?alt=sse`,
          init: {
            method: "POST",
            headers: { "content-type": "application/json", accept: "text/event-stream", "x-goog-api-key": key },
            body: JSON.stringify(body),
          },
        };
      };

      const stream = await openStream(build, {
        fetch: fetchImpl,
        signal,
        describe: (status, text) => upstreamMessage(status, text, "Check the Google Gemini API key in Perch's settings."),
        adjust: (text) => {
          if (!reasoningRejected && /thought_signature|thoughtSignature|thought/i.test(text) && !/thinkingConfig|thinkingLevel/i.test(text)) {
            reasoningRejected = true;
            return true;
          }
          if (level && /thinkingConfig|thinkingLevel|includeThoughts|thinking/i.test(text)) {
            level = undefined;
            effortRejected = true;
            return true;
          }
          return false;
        },
      });

      const modelParts: GeminiPart[] = [];
      let usage: Usage | undefined;
      let hasThought = false;
      const clean = (msg: string) => redactSecrets(msg).split(key).join("[redacted]");

      for await (const chunk of sseJson(stream, signal)) {
        if (chunk?.error) throw new ModelError(clean(String(chunk.error.message ?? "Gemini request failed.")));
        const u = chunk?.usageMetadata;
        if (u && typeof u === "object") {
          usage = {
            input: Number(u.promptTokenCount ?? 0),
            output: Number(u.candidatesTokenCount ?? 0) + Number(u.thoughtsTokenCount ?? 0),
            ...(typeof u.cachedContentTokenCount === "number" && u.cachedContentTokenCount > 0 ? { cached: u.cachedContentTokenCount } : {}),
          };
        }
        const cand = chunk?.candidates?.[0];
        const parts: unknown[] = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
        for (const rawPart of parts) {
          if (!rawPart || typeof rawPart !== "object") continue;
          const part = rawPart as Record<string, unknown>;
          if (part.thought === true && typeof part.text === "string") {
            hasThought = true;
            modelParts.push(part);
            continue;
          }
          if (typeof part.text === "string" && part.text) {
            const last = modelParts.at(-1);
            if (last && typeof last.text === "string" && !last.thought && !part.thoughtSignature) {
              last.text = `${last.text}${part.text}`;
            } else {
              modelParts.push({ ...part });
            }
            yield { type: "text", delta: part.text };
          }
          if (part.functionCall && typeof part.functionCall === "object") {
            const fc = part.functionCall as Record<string, unknown>;
            const callId = typeof fc.id === "string" && fc.id ? fc.id : `gemini_call_${++callCounter}`;
            const name = String(fc.name ?? "");
            const args = fc.args && typeof fc.args === "object" && !Array.isArray(fc.args) ? (fc.args as Record<string, unknown>) : {};
            const meta = typeof part.thoughtSignature === "string" ? { thoughtSignature: part.thoughtSignature } : undefined;
            if (meta) hasThought = true;
            modelParts.push({ ...part, functionCall: { id: callId, name, args } });
            const call: ToolCall = { id: callId, name, args, ...(meta ? { meta } : {}) };
            yield { type: "tool_call", call };
          }
        }
      }

      if (hasThought && modelParts.length) {
        const reasoning: Reasoning = { from: id, items: modelParts };
        yield { type: "reasoning", reasoning };
      }
      yield { type: "done", usage };
    },
  };
}
