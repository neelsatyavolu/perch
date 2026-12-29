import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../src/agent/audit";
import { runTask, type ApprovalRequest, type StepEvent } from "../src/agent/loop";
import type { Mode } from "../src/agent/permissions";
import { fakeModel } from "../src/models/fake";
import type { Message, TurnEvent, TurnRequest } from "../src/models/types";
import { setup } from "./helpers";

let env: Awaited<ReturnType<typeof setup>>;
let dir: string;
beforeAll(async () => { env = await setup(); dir = mkdtempSync(join(tmpdir(), "perch-loop-")); });
afterAll(async () => { await env.teardown(); rmSync(dir, { recursive: true, force: true }); });

let n = 0;
const tool = (name: string, args: Record<string, unknown> = {}): TurnEvent[] => [{ type: "tool_call", call: { id: `call_${++n}`, name, args } }, { type: "done" }];
const say = (text: string): TurnEvent[] => [{ type: "text", delta: text }, { type: "done" }];
const lastTool = (req: TurnRequest) => [...req.messages].reverse().find((m): m is Extract<Message, { role: "tool" }> => m.role === "tool")!;
const refIn = (req: TurnRequest, label: string) => {
  const text = lastTool(req).content;
  const match = text.match(new RegExp(`${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\[ref=(e\\d+)\\]`));
  if (!match) throw new Error(`no ${label} in\n${text}`);
  return match[1]!;
};

async function run(
  script: Parameters<typeof fakeModel>[0],
  opts: { approve?: boolean | ((req: ApprovalRequest) => boolean); maxSteps?: number; maxMs?: number; mode?: Mode; signal?: AbortSignal; short?: boolean } = {},
) {
  const model = Object.assign(fakeModel(script), opts.short ? { shortContext: true } : {});
  const audit = new AuditLog(join(dir, `audit-${++n}.jsonl`));
  const events: StepEvent[] = [];
  const approve = async (req: ApprovalRequest) => (typeof opts.approve === "function" ? opts.approve(req) : opts.approve ?? false);
  for await (const event of runTask({ model, browser: env.browser, task: "Email Maya", mode: opts.mode ?? "guard", approve, audit, maxSteps: opts.maxSteps, maxMs: opts.maxMs, signal: opts.signal })) {
    events.push(event);
  }
  return { events, model, audit };
}

const auditLines = (audit: AuditLog) => readFileSync(audit.path, "utf8").trim().split("\n").map((l) => JSON.parse(l));

const sendScript = (afterSend: (req: TurnRequest) => TurnEvent[]) => [
  () => tool("navigate", { url: env.site.url("/mail.html") }),
  (req: TurnRequest) => tool("click", { ref: refIn(req, 'button "Compose"') }),
  (req: TurnRequest) => tool("type", { ref: refIn(req, 'textbox "To"'), text: "maya@chenstudio.co" }),
  (req: TurnRequest) => tool("click", { ref: refIn(req, 'button "Send"') }),
  afterSend,
];

test("Guard mode asks before Send; declining tells the model and nothing is sent", async () => {
  const { events, model, audit } = await run(sendScript((req) => say(lastTool(req).content.includes("declined") ? "Okay, I did not send it." : "Sent.")));
  const approval = events.find((e) => e.type === "approval");
  expect(approval).toMatchObject({ type: "approval", request: { kind: "risky", target: { role: "button", name: "Send" }, site: "127.0.0.1" } });
  expect(events.filter((e) => e.type === "step").map((e) => (e as { label: string }).label)).toEqual([
    "Opened 127.0.0.1",
    'Clicked button "Compose"',
    'Typed into textbox "To"',
  ]);
  expect(lastTool(model.requests.at(-1)!).content).toBe("The user declined this action. Do not try it again; ask or finish.");
  expect(events.at(-1)).toEqual({ type: "final", text: "Okay, I did not send it." });
  const log = readFileSync(audit.path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(log.at(-1)).toMatchObject({ action: "click", detail: 'button "Send"', approved: false, result: "declined", client: "sidebar" });
});

test("approving runs the action", async () => {
  const { events, audit } = await run(sendScript((req) => say(lastTool(req).content.includes("Message sent to maya@chenstudio.co") ? "Sent." : "Something went wrong.")), { approve: true });
  expect(events.at(-1)).toEqual({ type: "final", text: "Sent." });
  const log = readFileSync(audit.path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(log.at(-1)).toMatchObject({ action: "click", approved: true, result: "ok" });
});

test("a bad tool call is reported back and the loop goes on", async () => {
  const { events, model } = await run([() => tool("click", {}), (req) => say(lastTool(req).content)]);
  expect(model.requests).toHaveLength(2);
  expect(events.at(-1)).toEqual({ type: "final", text: 'missing argument "ref"; click takes ref, confirm' });
});

test("a long task is not cut off at a few dozen steps", async () => {
  // Answering 20 questions with a screenshot each takes well over the old limit of 40 turns.
  const { events } = await run((_req, turn) => (turn < 60 ? tool("tabs") : tool("done", { answer: "All 60 done." })));
  expect(events.at(-1)).toEqual({ type: "final", text: "All 60 done." });
}, 60_000);

test("the loop stops at maxSteps with a clear message", async () => {
  const { events } = await run(() => tool("snapshot"), { maxSteps: 3 });
  expect(events.at(-1)).toEqual({ type: "error", message: "Stopped after 3 steps without finishing. Ask again with more detail, or raise the limit." });
});

test("a model with little room sees older snapshots collapsed at every step", async () => {
  const { model } = await run([
    () => tool("navigate", { url: env.site.url("/mail.html") }),
    () => tool("snapshot"),
    () => tool("snapshot"),
    () => say("done"),
  ], { short: true });
  const seen = model.requests.at(-1)!.messages.filter((m) => m.role === "tool") as Extract<Message, { role: "tool" }>[];
  expect(seen).toHaveLength(3);
  expect(seen[0]!.content).toMatch(/^\[older page snapshot of http:\/\/127\.0\.0\.1:\d+\/mail\.html, \d+ lines\]$/);
  expect(seen[1]!.content).toMatch(/^\[older page snapshot/);
  expect(seen[2]!.content).toContain('button "Compose"');
});

test("what a model has been sent stays as it was, so providers can read it from their cache", async () => {
  const thought = { from: "fake", items: [{ type: "thinking", thinking: "", signature: "s1" }] };
  const { model } = await run([
    () => [{ type: "reasoning", reasoning: thought }, ...tool("navigate", { url: env.site.url("/mail.html") })],
    () => tool("snapshot"),
    () => tool("snapshot"),
    () => say("done"),
  ]);
  const sent = model.requests.map((r) => r.messages);
  for (let i = 1; i < sent.length; i++) expect(sent[i]!.slice(0, sent[i - 1]!.length)).toEqual(sent[i - 1]!);
  expect(sent.at(-1)![1]).toMatchObject({ role: "assistant", reasoning: thought });
  for (const r of model.requests) expect({ system: r.system, tools: r.tools }).toEqual({ system: model.requests[0]!.system, tools: model.requests[0]!.tools });
});

test("the last turn of a task that ran out of steps keeps the same tools and history", async () => {
  const { model } = await run((req) => (req.toolChoice === "none" ? say("Best answer.") : tool("tabs")), { maxSteps: 2 });
  const [last, before] = [model.requests.at(-1)!, model.requests.at(-2)!];
  expect(last.toolChoice).toBe("none");
  expect(last.tools).toEqual(before.tools);
  expect(last.messages.slice(0, before.messages.length)).toEqual(before.messages);
});

test("done ends the task with its answer", async () => {
  const { events } = await run([() => tool("done", { answer: "Nothing to do." })]);
  expect(events).toEqual([{ type: "final", text: "Nothing to do." }]);
});

test("the first done after work with an error gets one check turn, the second finishes", async () => {
  let review = "";
  const { events } = await run([
    () => tool("tabs"),
    () => tool("click", { ref: "e99999" }),
    () => tool("tabs"),
    () => tool("done", { answer: "Draft answer" }),
    (req) => { review = lastTool(req).content; return tool("done", { answer: "Checked answer" }); },
  ]);
  expect(review).toMatch(/from memory/);
  expect(events.at(-1)).toEqual({ type: "final", text: "Checked answer" });
  expect(events.filter((e) => e.type === "final")).toHaveLength(1);
});

test("a clean short task finishes on the first done without an extra check turn", async () => {
  const { events } = await run([
    () => tool("tabs"),
    () => tool("tabs"),
    () => tool("tabs"),
    () => tool("done", { answer: "Clean answer." }),
  ]);
  expect(events.at(-1)).toEqual({ type: "final", text: "Clean answer." });
});

test("a model error ends the task with that message", async () => {
  const { events } = await run([]);
  expect(events.at(-1)).toEqual({ type: "error", message: "the fake model's script ran out" });
});

test("the dev CLI refuses models it cannot sign in to yet", async () => {
  const { main } = await import("../src/cli");
  expect(await main(["run", "--model", "codex", "check mail"])).toBe(2);
  expect(await main(["nope"])).toBe(64);
});

test("the dev CLI runs a task with the fake model", async () => {
  const { main } = await import("../src/cli");
  expect(await main(["run", "--model", "fake", "say hi"])).toBe(0);
});


test("a ref that is not in the latest snapshot is looked up live and still asks", async () => {
  const { events } = await run([
    () => tool("navigate", { url: env.site.url("/far.html") }),
    () => tool("snapshot", { full: true }),
    (req) => { const ref = refIn(req, 'button "Send"'); refs.send = ref; return tool("snapshot"); },
    () => tool("click", { ref: refs.send! }),
    () => say("stopped"),
  ]);
  expect(events.find((e) => e.type === "approval")).toMatchObject({ request: { kind: "risky", target: { role: "button", name: "Send" } } });
});
const refs: { send?: string } = {};

test("a malformed call returns its error without asking for approval", async () => {
  let asked = false;
  const { events, model } = await run([() => tool("click", { ref: "e1)(" }), (req) => say(lastTool(req).content)], { approve: () => (asked = true) });
  expect(asked).toBe(false);
  expect(events.at(-1)).toEqual({ type: "final", text: 'ref "e1)(" is not a valid ref; refs look like e12' });
  expect(model.requests).toHaveLength(2);
});

test("the approval request says exactly what will be sent", async () => {
  const { events } = await run([
    () => tool("navigate", { url: env.site.url("/far.html") }),
    (req) => tool("type", { ref: refIn(req, 'textbox "Message"'), text: "Running ten minutes late", submit: true }),
    () => say("ok"),
  ]);
  const approval = events.find((e) => e.type === "approval") as Extract<StepEvent, { type: "approval" }>;
  expect(approval.request.summary).toContain("Running ten minutes late");
});

test("on a payment page, Continue asks even in Skip mode", async () => {
  const { events } = await run([
    () => tool("navigate", { url: env.site.url("/shop.html") }),
    (req) => tool("click", { ref: refIn(req, 'button "Continue"') }),
    () => say("ok"),
  ], { mode: "skip" });
  expect(events.find((e) => e.type === "approval")).toMatchObject({ request: { kind: "payment" } });
});

test("the audit log records where navigate went", async () => {
  const { audit } = await run([() => tool("navigate", { url: env.site.url("/shop.html") }), () => say("ok")]);
  expect(auditLines(audit)[0]).toMatchObject({ action: "navigate", site: "127.0.0.1", url: env.site.url("/shop.html") });
});

test("cancelling stops the rest of the turn's tool calls", async () => {
  const controller = new AbortController();
  const twoCalls = (req: TurnRequest): TurnEvent[] => [
    { type: "tool_call", call: { id: "a", name: "click", args: { ref: refIn(req, 'button "Send"') } } },
    { type: "tool_call", call: { id: "b", name: "navigate", args: { url: env.site.url("/shop.html") } } },
    { type: "done" },
  ];
  const { events, audit } = await run([
    () => tool("navigate", { url: env.site.url("/far.html") }),
    () => tool("snapshot", { full: true }),
    twoCalls,
  ], { approve: () => { controller.abort(); return false; }, signal: controller.signal });
  expect(events.at(-1)).toEqual({ type: "error", message: "Cancelled." });
  expect(auditLines(audit).some((e) => e.action === "navigate" && e.url?.endsWith("/shop.html"))).toBe(false);
});
test("the system prompt tells every model to browse, handle dialogs and finish the task", async () => {
  const { systemPrompt } = await import("../src/agent/prompt");
  const prompt = systemPrompt({ mode: "skip", now: new Date("2026-11-05T09:00:00Z") });
  for (const phrase of ["never fill gaps from your own general knowledge", "Never try to solve a CAPTCHA", "cookie", "search.brave.com", "YYYY-MM-DD", "every part of the task", "list what the task requires", "detail pages", "Never tell the user to open them to check", "the site the task names", "write_file", "duckduckgo", "pick the matching suggestion", "every filter the task asks for"]) expect(prompt).toContain(phrase);
});

test("three failed actions in a row tell the model to change approach", async () => {
  const { FAILING } = await import("../src/agent/progress");
  const { model } = await run([
    () => tool("navigate", { url: env.site.url("/mail.html") }),
    () => tool("click", { ref: "e997" }),
    () => tool("click", { ref: "e998" }),
    () => tool("click", { ref: "e999" }),
    (req) => say(lastTool(req).content.startsWith(FAILING) ? "Changed approach." : "No note."),
  ]);
  expect(lastTool(model.requests.at(-1)!).content).toStartWith(FAILING);
});

test("the system prompt has the agent read before operating, judge forecasts and answer every question", async () => {
  const { systemPrompt } = await import("../src/agent/prompt");
  for (const finish of [undefined, "reply"] as const) {
    const prompt = systemPrompt({ mode: "guard", now: new Date("2026-11-05T09:00:00Z"), finish });
    for (const phrase of ["Read before you operate", "every question to answer", "how sure you are", "change approach rather than retrying", "what you are finding out for them", "Never end your turn on such a line", "Answer each question the user asked first and directly"]) expect(prompt).toContain(phrase);
  }
});

test("the system prompt has the agent look up the user's own orders and account on the site before saying it lacks them", async () => {
  const { systemPrompt } = await import("../src/agent/prompt");
  for (const finish of [undefined, "reply"] as const) {
    const prompt = systemPrompt({ mode: "guard", now: new Date("2026-11-05T09:00:00Z"), finish });
    expect(prompt).toContain("open the page that lists them (My Orders, Purchase history, Account)");
    expect(prompt).toContain("Never say you don't have those details, or ask the user for them, before you have looked.");
  }
});

test("the system prompt has the agent tick a consent box the user told it to, and only then", async () => {
  const { systemPrompt } = await import("../src/agent/prompt");
  for (const finish of [undefined, "reply"] as const) {
    const prompt = systemPrompt({ mode: "guard", now: new Date("2026-11-05T09:00:00Z"), finish });
    expect(prompt).toContain("When the user tells you to tick a consent, agreement or certification box");
    expect(prompt).toContain("Never tick one the user has not told you to.");
  }
});

test("the check before done and the out-of-budget turn ask for a direct answer to each question", async () => {
  const { CHECK_BEFORE_DONE } = await import("../src/agent/loop");
  const { outOfBudget } = await import("../src/agent/finish");
  expect(CHECK_BEFORE_DONE).toContain("each question the user asked");
  expect(outOfBudget("steps")).toContain("each question the user asked");
});

test("the system prompt has the agent assume ordinary missing details and ask only about sensitive ones", async () => {
  const { systemPrompt } = await import("../src/agent/prompt");
  const prompt = systemPrompt({ mode: "skip", now: new Date("2026-11-05T09:00:00Z") });
  expect(prompt).toContain("When the task leaves out a detail a site needs that is not sensitive (a ZIP code, a city, a date, a size, a name for a form), use the site's default or a sensible choice, say in your answer which you used");
  expect(prompt).toContain("Ask only when the detail involves money, sending or posting, an account, or the user's personal information.");
});

test("outside agents are told to reply, since they have no done tool", async () => {
  const { systemPrompt } = await import("../src/agent/prompt");
  const native = systemPrompt({ mode: "guard", now: new Date("2026-11-05T09:00:00Z") });
  const outside = systemPrompt({ mode: "guard", now: new Date("2026-11-05T09:00:00Z"), finish: "reply" });
  expect(native).toContain("call done");
  expect(outside).not.toContain("done");
  expect(outside).toContain("reply with");
  for (const phrase of ["no network access", "result count", "Load more", "numbers behind the chart", "running low"]) expect(native).toContain(phrase);
});

test("out of steps, the model gets one turn without tools and its answer is the result", async () => {
  const { events, model } = await run((req, turn) => (req.toolChoice === "none" ? say("Partial: found 2 of 3 prices.") : tool("snapshot")), { maxSteps: 3 });
  expect(events.at(-1)).toEqual({ type: "final", text: "Partial: found 2 of 3 prices." });
  const last = model.requests.at(-1)!;
  expect(last.toolChoice).toBe("none");
  expect(last.messages.at(-1)).toMatchObject({ role: "user", text: expect.stringContaining("run out of steps") });
});

test("when time runs out the loop stops calling tools and asks for the best answer", async () => {
  const { events, model } = await run((req) => (req.toolChoice === "none" ? say("Here is what I found so far.") : tool("wait_for", { seconds: 0.4 })), { maxMs: 300 });
  expect(events.at(-1)).toEqual({ type: "final", text: "Here is what I found so far." });
  expect(model.requests.at(-1)!.messages.at(-1)).toMatchObject({ role: "user", text: expect.stringContaining("run out of time") });
  expect(model.requests).toHaveLength(2);
});

test("calls left in a turn when time runs out are not run, but each still gets a result", async () => {
  const two: TurnEvent[] = [
    { type: "tool_call", call: { id: "slow_1", name: "wait_for", args: { seconds: 0.4 } } },
    { type: "tool_call", call: { id: "slow_2", name: "wait_for", args: { seconds: 0.4 } } },
    { type: "done" },
  ];
  const started = Date.now();
  const { events, model } = await run((req) => (req.toolChoice === "none" ? say("Best answer so far.") : two), { maxMs: 300 });
  expect(Date.now() - started).toBeLessThan(800);
  expect(events.at(-1)).toEqual({ type: "final", text: "Best answer so far." });
  const results = model.requests.at(-1)!.messages.filter((m) => m.role === "tool");
  expect(results.map((m) => m.role === "tool" && m.callId)).toEqual(["slow_1", "slow_2"]);
  expect(results[1]).toMatchObject({ content: "Not run: the time for this task is up." });
});

test("time the user spends deciding on an approval does not use up the task's time", async () => {
  const slowApprove = async () => { await Bun.sleep(4_500); return false; };
  const model = fakeModel(sendScript((req) => say(lastTool(req).content.includes("declined") ? "Okay, I did not send it." : "Other")));
  const audit = new AuditLog(join(dir, `audit-${++n}.jsonl`));
  const events: StepEvent[] = [];
  for await (const event of runTask({ model, browser: env.browser, task: "Email Maya", mode: "guard", approve: slowApprove, audit, maxMs: 4_000 })) events.push(event);
  expect(events.at(-1)).toEqual({ type: "final", text: "Okay, I did not send it." });
  expect(model.requests.every((r) => r.toolChoice !== "none")).toBe(true);
  expect(model.requests.flatMap((r) => r.messages).some((m) => m.role === "tool" && /Budget:|time for this task is up/.test(m.content))).toBe(false);
}, 15_000);

test("a done that arrives once time is up is the answer, not thrown away", async () => {
  const late: TurnEvent[] = [
    { type: "tool_call", call: { id: "slow", name: "wait_for", args: { seconds: 0.4 } } },
    { type: "tool_call", call: { id: "fin", name: "done", args: { answer: "The answer is 42." } } },
    { type: "done" },
  ];
  const { events, model } = await run([() => tool("tabs"), () => late], { maxMs: 300 });
  expect(events.at(-1)).toEqual({ type: "final", text: "The answer is 42." });
  expect(model.requests).toHaveLength(2);
});

test("if the final turn after the time limit fails, the checked draft answer is kept", async () => {
  const { events } = await run([
    () => tool("tabs"),
    () => tool("done", { answer: "Draft: 3 flights under $300." }),
    () => tool("wait_for", { seconds: 0.4 }),
    // No fourth step: the fake model throws on the final turn, as an overloaded API would.
  ], { maxMs: 300 });
  expect(events.at(-1)).toEqual({ type: "final", text: "Draft: 3 flights under $300." });
});

test("budget and repeated-call notes reach the model in tool results", async () => {
  let seen = "";
  const { model } = await run([
    () => tool("navigate", { url: env.site.url("/lazy.html") }),
    (req) => tool("click", { ref: refIn(req, 'button "Apply"') }),
    (req) => tool("click", lastCallArgs(req)),
    (req) => tool("click", lastCallArgs(req)),
    (req) => { seen = lastTool(req).content; return say("stopped"); },
  ], { maxSteps: 5 });
  expect(seen).toContain("same call with the same result");
  expect(seen).toContain("Budget: 1 of 5 steps left");
}, 15_000);
const lastCallArgs = (req: TurnRequest) => (([...req.messages].reverse().find((m) => m.role === "assistant") as { toolCalls: { args: Record<string, unknown> }[] }).toolCalls[0]!.args);

test("a model's notes show as progress, never in the answer, and memory gets the chat without its pages", async () => {
  let chat: readonly Message[] = [];
  const memory = { specs: [], handles: () => false, context: async () => "", chatEnded: (c: readonly Message[]) => void (chat = c) } as unknown as NonNullable<Parameters<typeof runTask>[0]["memory"]>;
  const model = fakeModel([
    () => [{ type: "note", delta: "Checking mail." }, { type: "reasoning", reasoning: { from: "fake", items: [{ type: "thinking" }] } }, ...tool("navigate", { url: env.site.url("/mail.html") })],
    () => [{ type: "note", delta: "All read." }, ...say("You have one message.")],
  ]);
  const events: StepEvent[] = [];
  for await (const event of runTask({ model, browser: env.browser, task: "Any mail?", mode: "guard", approve: async () => false, audit: new AuditLog(join(dir, `audit-${++n}.jsonl`)), memory })) events.push(event);
  expect(events.filter((e) => e.type === "text").map((e) => (e as { delta: string }).delta)).toEqual(["Checking mail.", "All read.", "\n\n", "You have one message."]);
  expect(events.at(-1)).toEqual({ type: "final", text: "You have one message." });
  expect(chat.map((m) => (m.role === "tool" ? m.content : m.text))).toEqual(["Any mail?", "", "", "You have one message."]);
  expect(JSON.stringify(chat)).not.toContain("thinking");
});
