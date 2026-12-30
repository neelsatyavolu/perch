/** The agent loop: model turn, tool calls with permission checks, results back, until done. */

import { clip, OUTPUT_LIMIT, stepDetail } from "./steps";
import { agentToolSpecs } from "../apps/index";
import type { Browser } from "../browser/browser";
import { actExtra, type ExtraTools } from "../mcp-client/extra-tools";
import { memoryCall, type MemoryAccess } from "../memory/agent";
import type { Effort, Message, Model, Reasoning, ToolCall, TurnRequest, Usage } from "../models/types";
import { AGENT_OFF, agentAllowed, capMode, siteRuleFor, type PolicyView } from "../policy/policy";
import type { AuditWriter } from "./audit";
import type { Mode, SiteRule } from "./permissions";
import { finalTurn } from "./finish";
import { History } from "./history";
import { Progress } from "./progress";
import { systemPrompt } from "./prompt";
import { BATCH, callTool, finishCall, label, prepareCall, type ApprovalRequest } from "./session";
import { READ_PAGES } from "./read-pages";
import { SCRIPT } from "./script";
import { clipMiddle, imageBytes, type Transcript } from "./debug-transcript";
import { newToolContext, TOOL_SPECS, type ToolContext } from "./tools";

export type { ApprovalRequest } from "./session";

export type StepEvent =
  | { type: "step"; label: string; detail?: string }
  /** What the latest step returned. */
  | { type: "step_output"; output: string }
  | { type: "approval"; request: ApprovalRequest }
  | { type: "text"; delta: string }
  | { type: "final"; text: string }
  | { type: "error"; message: string };

export type TaskOptions = {
  model: Model;
  browser: Browser;
  task: string;
  mode: Mode;
  approve: (request: ApprovalRequest) => Promise<boolean>;
  audit: AuditWriter;
  maxSteps?: number;
  /** Wall-clock budget; when it runs out the model gives its best answer. */
  maxMs?: number;
  client?: string;
  effort?: Effort;
  siteRule?: (host: string) => SiteRule | undefined;
  signal?: AbortSignal;
  /** MCP server tools and skills, run under the same permission mode and audit log. */
  extraTools?: ExtraTools;
  /** The chat's memory (src/memory/agent.ts). Left out for incognito chats. */
  memory?: MemoryAccess;
  /** Company policy (spec 12.2), read again before every action so a change applies mid-chat. */
  policy?: PolicyView;
  /**
   * Work in these tabs (a chat's session, which keeps them between turns) instead of a fresh set
   * the task closes at the end. `afterCall` runs after each browser action, to group new tabs.
   */
  tabs?: { ctx: ToolContext; afterCall?: () => Promise<void> };
  /** The run's debug transcript (agent/debug-transcript.ts): each model turn and tool call in full. */
  transcript?: Transcript;
};

/**
 * Long enough for real work (20 questions with a screenshot each, a long form, many pages); the cap
 * only stops a runaway. Progress (progress.ts) ends loops that are stuck well before it.
 */
const DEFAULT_MAX_STEPS = 250;
const DEFAULT_MAX_MS = 30 * 60_000;
const TIME_UP = "Not run: the time for this task is up.";

/** Calls made of several actions, and what a step says for one with no title of its own. */
const MANY = new Map([[BATCH, "Run several actions"], [SCRIPT, "Run a script"], [READ_PAGES, "Read several pages"]]);

/** Browser calls after which an answer may get a verification pass when the run hit errors, cuts, or was long. */
const CHECK_AFTER = 3;
const CHECK_ALWAYS_AFTER = 8;
/** Read-only independent tools that are safe to run concurrently when a model emits multiple in one turn. */
const PARALLEL_SAFE = new Set(["load_skill", "memory_search", "browsing_history", "bookmarks", "downloads", "read_document", "read_download", "tabs", "network", "find", "read_pages"]);

/** Sent once, in place of the first done after the agent has used the browser. */
export const CHECK_BEFORE_DONE = [
  "Before you finish, check your answer against the task, one requirement at a time:",
  "- Did a page you opened in this task show each fact? Anything guessed or from memory is not done yet: open the page that has it now.",
  "- Did you apply every filter, collect every item, and finish every step the task asks for?",
  "- Does your answer reply to each question the user asked, directly and with the specifics, rather than describe what you did?",
  "If something is missing, keep working. If everything is backed by pages, call done again with your answer (corrected if needed).",
].join("\n");

export async function* runTask(opts: TaskOptions): AsyncIterable<StepEvent> {
  if (opts.policy && !agentAllowed(opts.policy.current())) {
    yield { type: "error", message: AGENT_OFF };
    return;
  }
  const ctx = opts.tabs?.ctx ?? (await newToolContext(opts.browser));
  const first: Message = { role: "user", text: opts.task };
  const history = new History([first], { short: Boolean(opts.model.shortContext) });
  /** The chat for memory to learn from: none of the pages, which it never reads and which add up. */
  const chat: Message[] = opts.memory ? [first] : [];
  const push = (message: Message) => {
    if (opts.memory) chat.push(forMemory(message, opts.memory));
    history.add(message);
  };
  const signal = opts.signal ?? new AbortController().signal;
  const extraPrompt = opts.extraTools?.prompt() ?? "";
  const remembered = opts.memory ? await opts.memory.context(opts.task).catch(() => "") : "";
  const system = [systemPrompt({ mode: opts.mode, now: new Date() }), extraPrompt, opts.memory ? MEMORY_GUIDE : "", remembered].filter(Boolean).join("\n\n");
  // Memory's tools can come both on their own and among the extras; each name goes once (the
  // Claude API refuses a request that repeats one).
  const tools = uniqueByName([...agentToolSpecs(TOOL_SPECS), ...(opts.extraTools?.specs() ?? []), ...(opts.memory?.specs ?? [])]);
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const progress = new Progress({ maxSteps, maxMs: opts.maxMs ?? DEFAULT_MAX_MS });
  let used = 0;
  let checked = false;
  let hadIssue = false;
  /** The answer of a done that was sent back for checking: kept in case no better one comes. */
  let draft: string | undefined;
  try {
    for (let step = 0; step < maxSteps && !progress.timeUp(); step++) {
      let text = "";
      let notes = "";
      const calls: ToolCall[] = [];
      let usage: Usage | undefined;
      let reasoning: Reasoning | undefined;
      const turnStart = Date.now();
      try {
        const req: TurnRequest = { system, messages: history.messages(), tools, effort: opts.effort, parallelTools: true };
        for await (const event of opts.model.turn(req, signal)) {
          if (event.type === "text") {
            if (notes && !text) yield { type: "text", delta: "\n\n" };
            text += event.delta;
            yield event;
          } else if (event.type === "note") {
            notes += event.delta;
            yield { type: "text", delta: event.delta };
          } else if (event.type === "tool_call") calls.push(event.call);
          else if (event.type === "reasoning") reasoning = event.reasoning;
          else if (event.type === "done") usage = event.usage;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        opts.transcript?.record({ kind: "turn", ms: Date.now() - turnStart, text: [notes, text].filter(Boolean).join("\n\n"), calls: calls.map(callRecord), error: message });
        yield { type: "error", message };
        return;
      }
      opts.transcript?.record({ kind: "turn", ms: Date.now() - turnStart, text: [notes, text].filter(Boolean).join("\n\n"), calls: calls.map(callRecord), ...(usage ? { usage } : {}) });
      push({ role: "assistant", text, toolCalls: calls, ...(reasoning ? { reasoning } : {}) });
      if (calls.length === 0) {
        yield { type: "final", text: text.trim() || notes.trim() };
        return;
      }
      const runParallel =
        calls.length > 1 &&
        !progress.timeUp() &&
        (!opts.policy || agentAllowed(opts.policy.current())) &&
        calls.every((c) => PARALLEL_SAFE.has(c.name) && (c.name === "load_skill" || !opts.extraTools?.handles(c.name)));

      if (runParallel) {
        const startedAt = Date.now();
        const outcomes = await Promise.all(
          calls.map(async (call) => {
            const gen = act(ctx, opts, call, progress);
            const emitted: StepEvent[] = [];
            for (;;) {
              const stepRes = await gen.next();
              if (stepRes.done) return { call, outcome: stepRes.value, emitted };
              emitted.push(stepRes.value);
            }
          }),
        );
        for (const { call, outcome, emitted } of outcomes) {
          for (const ev of emitted) yield ev;
          opts.transcript?.record({
            kind: "tool",
            id: call.id,
            name: call.name,
            ms: Date.now() - startedAt,
            approved: outcome.approved ?? null,
            error: Boolean(outcome.failed),
            content: clipMiddle(outcome.message.content),
            ...(outcome.message.image ? { imageBytes: imageBytes(outcome.message.image) } : {}),
          });
          if (outcome.failed) hadIssue = true;
          if (!opts.memory?.handles(call.name)) used++;
          const notes = progress.after(call, outcome.message.content, outcome.failed);
          if (notes.length) hadIssue = true;
          push(notes.length ? { ...outcome.message, content: `${notes.join("\n")}\n\n${outcome.message.content}` } : outcome.message);
        }
        await opts.tabs?.afterCall?.().catch(() => undefined);
        continue;
      }

      for (const call of calls) {
        if (signal.aborted) {
          yield { type: "error", message: "Cancelled." };
          return;
        }
        // A done still counts once time is up: it is the answer the final turn would ask for.
        if (progress.timeUp() && call.name !== "done") {
          // Every call needs a result; the final turn follows.
          push({ role: "tool", callId: call.id, name: call.name, content: TIME_UP });
          continue;
        }
        if (opts.policy && !agentAllowed(opts.policy.current())) {
          yield { type: "error", message: AGENT_OFF };
          return;
        }
        const callStart = Date.now();
        const outcome = yield* act(ctx, opts, call, progress);
        opts.transcript?.record({
          kind: "tool",
          id: call.id,
          name: call.name,
          ms: Date.now() - callStart,
          approved: outcome.approved ?? null,
          error: Boolean(outcome.failed),
          content: clipMiddle(outcome.message.content),
          ...(outcome.message.image ? { imageBytes: imageBytes(outcome.message.image) } : {}),
        });
        await opts.tabs?.afterCall?.().catch(() => undefined);
        if (signal.aborted) {
          yield { type: "error", message: "Cancelled." };
          return;
        }
        const needsCheck = used >= CHECK_ALWAYS_AFTER || (used >= CHECK_AFTER && hadIssue);
        if (outcome.final !== undefined && needsCheck && !checked && step < maxSteps - 1 && !progress.timeUp()) {
          checked = true;
          draft = outcome.final;
          push({ ...outcome.message, content: CHECK_BEFORE_DONE });
          continue;
        }
        if (outcome.final !== undefined) {
          yield { type: "final", text: outcome.final };
          return;
        }
        if (outcome.failed || outcome.message.content.includes("more lines cut at ") || outcome.message.content.includes("left out: even the full snapshot")) hadIssue = true;
        if (!opts.memory?.handles(call.name)) used++;
        const notes = progress.after(call, outcome.message.content, outcome.failed);
        if (notes.length) hadIssue = true;
        push(notes.length ? { ...outcome.message, content: `${notes.join("\n")}\n\n${outcome.message.content}` } : outcome.message);
      }
    }
    if (signal.aborted) {
      yield { type: "error", message: "Cancelled." };
      return;
    }
    const why = progress.timeUp() ? "time" : "steps";
    const answer = yield* finalTurn({ model: opts.model, system, messages: history.messages(), tools, why, effort: opts.effort, signal });
    if (answer || draft) {
      yield { type: "final", text: answer || draft! };
      return;
    }
    const limit = why === "time" ? "the time limit" : `${maxSteps} steps`;
    yield { type: "error", message: `Stopped after ${limit} without finishing. Ask again with more detail, or raise the limit.` };
  } finally {
    if (!opts.tabs) await ctx.close();
    opts.memory?.chatEnded(chat);
  }
}

/** A message as memory keeps it: tool results count only for its own tools, and reasoning not at all. */
function forMemory(m: Message, memory: NonNullable<TaskOptions["memory"]>): Message {
  if (m.role === "tool") return { role: m.role, callId: m.callId, name: m.name, content: memory.handles(m.name) ? m.content : "" };
  return m.role === "assistant" ? { role: m.role, text: m.text, toolCalls: m.toolCalls } : m;
}

/** `failed`: the call came back with an error, which Progress counts toward being stuck. */
type Outcome = { final?: string; failed?: boolean; approved?: boolean | null; message: Extract<Message, { role: "tool" }> };

/**
 * The task's rules for its next action under the current company policy: the mode lowered to the
 * cap, and the company's site rules over the person's.
 */
export function governed(opts: TaskOptions): TaskOptions {
  if (!opts.policy) return opts;
  const policy = opts.policy.current();
  const own = opts.siteRule;
  return { ...opts, mode: capMode(opts.mode, policy), siteRule: (host) => siteRuleFor(host, own?.(host), policy) };
}

async function* act(ctx: ToolContext, task: TaskOptions, call: ToolCall, progress: Progress): AsyncGenerator<StepEvent, Outcome> {
  const opts = governed(task);
  const reply = (content: string, image?: string, failed?: boolean): Outcome => ({ ...(failed ? { failed } : {}), message: { role: "tool", callId: call.id, name: call.name, content, image } });
  if (opts.extraTools?.handles(call.name)) {
    const result = yield* actExtra(opts, opts.extraTools, call, opts.signal ?? new AbortController().signal);
    return reply(result.content, result.image);
  }
  if (opts.memory?.handles(call.name)) return reply((yield* memoryCall(opts.memory, opts, call)).content);
  // Batches, scripts and read_pages run each action through callTool, which asks for approval as it goes.
  if (MANY.has(call.name)) {
    const result = await callTool(ctx, opts, call);
    if (!result.isError) {
      const title = typeof call.args.title === "string" && call.args.title.trim() ? call.args.title.trim().slice(0, 60) : null;
      yield { type: "step", label: title ?? MANY.get(call.name)!, ...withDetail(call) };
      yield* stepOutput(result.content);
    }
    return reply(result.content, result.image, result.isError);
  }
  const prepared = await prepareCall(ctx, opts, call);
  if (prepared.kind === "answer") return reply(prepared.result.content, undefined, prepared.result.isError);
  let approved: boolean | null = null;
  if (prepared.decision === "ask") {
    yield { type: "approval", request: prepared.request };
    // The user's thinking time is not the agent's: the time budget waits with them.
    approved = await progress.whilePaused(() => opts.approve(prepared.request));
  }
  const result = await finishCall(ctx, opts, prepared, approved);
  if (result.done) return { final: result.content, approved, message: reply(result.content).message };
  if (!result.isError && approved !== false) {
    const title = call.name === "repl" && typeof call.args.title === "string" && call.args.title.trim() ? call.args.title.trim().slice(0, 60) : null;
    yield { type: "step", label: title ?? label(call, prepared.target, prepared.site), ...withDetail(call) };
    yield* stepOutput(result.content);
  }
  return { ...reply(result.content, result.image, result.isError), approved };
}

/** A tool call as the transcript keeps it: its arguments in full, long text values clipped. */
function callRecord(call: ToolCall): { id: string; name: string; args: unknown } {
  const args = Object.fromEntries(Object.entries(call.args).map(([k, v]) => [k, typeof v === "string" ? clipMiddle(v) : v]));
  return { id: call.id, name: call.name, args };
}

function withDetail(call: ToolCall): { detail?: string } {
  const detail = stepDetail(call.name, call.args);
  return detail ? { detail } : {};
}

function* stepOutput(content: string): Generator<StepEvent> {
  const output = content.trim();
  if (output) yield { type: "step_output", output: clip(output, OUTPUT_LIMIT) };
}

/** How to use memory, as Aside's agent does: look before asking, save as you learn. */
export const MEMORY_GUIDE = [
  "Memory: Perch keeps what it knows about the user (people, places, accounts, sites, preferences, how they write).",
  "- Before you ask the user anything, or fill in a form, write a message or buy something for them, search memory (memory_search) for what you need: their details, the person, the site's quirks.",
  "- Whenever you learn something lasting about the user, someone they know, an account or a site (a detail they mention, an address on an order page, how a site behaves), save it with memory_save right away, one short fact at a time. Saving never needs their approval.",
  "- Don't save passwords, full card numbers, one-time codes or anything only true for this task.",
].join("\n");

function uniqueByName<T extends { readonly name: string }>(specs: readonly T[]): T[] {
  const seen = new Set<string>();
  return specs.filter((s) => !seen.has(s.name) && Boolean(seen.add(s.name)));
}
