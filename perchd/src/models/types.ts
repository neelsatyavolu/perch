/** Shapes shared by the agent loop and the model adapters. Every model sees the same tools. */

/** `meta` carries provider data that must go back with the call, such as Gemini's thought signatures. */
export type ToolCall = { id: string; name: string; args: Record<string, unknown>; meta?: Record<string, unknown> };
export type ToolSpec = { name: string; description: string; parameters: object };
/** Reasoning effort as an API takes it: "none" is the Responses API's lowest, "max" the Claude API's highest. */
export type Effort = "none" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * What a model wrote in one turn as its provider returned it, reasoning included, to be sent back
 * unchanged: without it a model works its plan out again after every step. `from` is the id of the
 * model it came from; no other model is sent it.
 */
export type Reasoning = { from: string; items: Record<string, unknown>[] };

export type Message =
  | { role: "user"; text: string; image?: string }
  | { role: "assistant"; text: string; toolCalls: ToolCall[]; reasoning?: Reasoning }
  | { role: "tool"; callId: string; name: string; content: string; image?: string };

/** toolChoice "none" asks for an answer in text only, as in the final turn of a task. */
export type TurnRequest = {
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  effort?: Effort;
  toolChoice?: "auto" | "none";
  /** Allows the model to emit multiple independent read-only tool calls in one turn. */
  parallelTools?: boolean;
};

export type TurnEvent =
  | { type: "text"; delta: string }
  /** A line on what it is doing, apart from its answer: shown as progress, never part of the text. */
  | { type: "note"; delta: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "reasoning"; reasoning: Reasoning }
  | { type: "done"; usage?: Usage };

/** Tokens: `input` is everything the model read, `cached` the part of it that came from the provider's cache. */
export type Usage = { input: number; output: number; cached?: number };

export interface Model {
  id: string;
  /** It has little room for history (a model on the user's own computer), so old pages go at every step. */
  shortContext?: boolean;
  turn(req: TurnRequest, signal: AbortSignal): AsyncIterable<TurnEvent>;
}

export class ModelError extends Error {
  constructor(message: string, readonly status: number | null = null) {
    super(message);
    this.name = "ModelError";
  }
}

/** Parses tool-call arguments; bad JSON is kept so the tool layer can report it to the model. */
export function parseArgs(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { __unparsed: raw };
  } catch {
    return { __unparsed: raw };
  }
}

/**
 * An image's media type from its bytes (base64). Providers reject an image whose stated type is
 * not what it is, and a file's extension (a PNG saved as .jpg) or a tool's guess can be wrong.
 */
export function imageMediaType(data: string): "image/png" | "image/jpeg" | "image/gif" | "image/webp" {
  if (data.startsWith("iVBORw0KGgo")) return "image/png";
  if (data.startsWith("R0lGOD")) return "image/gif";
  if (data.startsWith("UklGR") && Buffer.from(data.slice(0, 16), "base64").subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return "image/jpeg";
}
