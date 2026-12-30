import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StepEvent } from "../src/agent/loop";
import type { ApprovalRequest } from "../src/agent/session";
import { ArtifactStore } from "../src/app/artifacts";
import { ChatStore } from "../src/app/chats";
import { memoryKeychain } from "../src/app/keychain";
import type { AppEvent } from "../src/app/protocol";
import { RunManager, type Runner, type RunnerInput } from "../src/app/runs";
import { Vault } from "../src/app/vault";

let dir: string;
let chats: ChatStore;
let artifacts: ArtifactStore;
let events: AppEvent[];
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "perch-runs-"));
  const vault = await Vault.open(memoryKeychain(), "Default");
  chats = await ChatStore.load(join(dir, "chats"), vault);
  artifacts = await ArtifactStore.load(join(dir, "artifacts"), vault);
  events = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const sendReq: ApprovalRequest = { call: { id: "c", name: "click", args: { ref: "e3" } }, target: { role: "button", name: "Send" }, kind: "risky", site: "mail.example", summary: 'Click button "Send" on mail.example' };

function manager(runner: Runner) {
  return new RunManager({ chats, artifacts, runner, emit: (e) => events.push(e), artifactUrl: (id, v) => `http://art/${id}/${v}`, tabs: () => [] });
}

const of = <T extends AppEvent["type"]>(type: T) => events.filter((e): e is Extract<AppEvent, { type: T }> => e.type === type);
async function waitFor<T>(check: () => T | undefined, ms = 2000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

test("a page opened mid-task learns where each step came in the text", async () => {
  let go!: () => void;
  const wait = new Promise<void>((r) => (go = r));
  const runs = manager(async function* (): AsyncIterable<StepEvent> {
    yield { type: "text", delta: "First." };
    yield { type: "step", label: "Open one" };
    yield { type: "text", delta: " Then." };
    yield { type: "step", label: "Open two" };
    await wait;
    yield { type: "final", text: "Done." };
  });
  const chat = await chats.create({});
  await runs.send(chat.id, "Go");
  const run = await waitFor(() => (runs.snapshot(chat.id)?.steps.length === 2 ? runs.snapshot(chat.id)! : undefined));
  expect(run.marks!.map((at, i) => run.text.slice(run.marks![i - 1] ?? 0, at))).toEqual(["First.", " Then."]);
  go();
  await runs.idle();
});

test("text streams, steps collect and the reply is saved", async () => {
  let seen: RunnerInput | undefined;
  const runs = manager(async function* (input): AsyncIterable<StepEvent> {
    seen = input;
    yield { type: "text", delta: "Looking " };
    yield { type: "step", label: "Opened mail.example" };
    yield { type: "text", delta: "now." };
    yield { type: "final", text: "You have 3 unread emails." };
  });
  const chat = await chats.create({ settings: { mode: "ask", model: "fake", effort: "high" } });
  const { runId, message } = await runs.send(chat.id, "How many unread emails?");
  expect(message.role).toBe("user");
  await runs.idle();
  expect(seen!.settings).toMatchObject({ mode: "ask", model: "fake", effort: "high" });
  expect(seen!.task.trimEnd().endsWith("How many unread emails?")).toBe(true);
  expect(of("run.text").map((e) => e.delta).join("")).toBe("Looking now.");
  expect(of("run.step").map((e) => e.label)).toEqual(["Opened mail.example"]);
  const finished = of("run.finished")[0]!;
  expect(finished.runId).toBe(runId);
  expect(finished.message).toMatchObject({ role: "assistant", text: "You have 3 unread emails.", steps: [{ label: "Opened mail.example" }] });
  const saved = chats.get(chat.id)!;
  expect(saved.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  expect(saved.title).toBe("How many unread emails?");
  expect(runs.status(chat.id)).toBe("idle");
});

test("an approval waits for the user and the card names the action", async () => {
  let answer: boolean | undefined;
  const runs = manager(async function* (input) {
    yield { type: "approval", request: sendReq };
    answer = await input.approve(sendReq);
    yield { type: "final", text: answer ? "Sent." : "Not sent." };
  });
  const chat = await chats.create({});
  await runs.send(chat.id, "Reply to Maya");
  const ask = await waitFor(() => of("run.approval")[0]);
  expect(ask.card).toMatchObject({ confirm: "Send", site: "mail.example", chatId: chat.id });
  expect(runs.status(chat.id)).toBe("waiting");
  expect(runs.snapshot(chat.id)?.approval?.id).toBe(ask.card.id);
  expect(runs.decide("not-an-id", true)).toBe(false);
  expect(runs.decide(ask.card.id, true)).toBe(true);
  await runs.idle();
  expect(answer).toBe(true);
  expect(of("run.approval.resolved")[0]).toMatchObject({ approvalId: ask.card.id, approved: true });
  expect(chats.get(chat.id)!.messages.at(-1)!.text).toBe("Sent.");
});

test("a page the user took out isn't named to the agent, even in a chat that shares all open tabs", async () => {
  const tasks: string[] = [];
  const runs = new RunManager({
    chats, artifacts, emit: (e) => events.push(e), artifactUrl: () => "",
    tabs: () => [{ id: "t1", windowId: "w1", title: "Payslip", url: "https://pay.example/slip" }],
    runner: async function* (input) { tasks.push(input.task); yield { type: "final", text: "4" }; },
  } as ConstructorParameters<typeof RunManager>[0]);
  const chat = await chats.create({ settings: { scope: "all" } });
  await runs.send(chat.id, "What is 2 + 2?");
  await runs.idle();
  await runs.send(chat.id, "And 3 + 3?", undefined, { noPage: true });
  await runs.idle();
  expect(tasks[0]).toContain("pay.example");
  expect(tasks[1]).not.toContain("pay.example");
});

test("text changed on the card goes back to the step that asked, and time at the card is not counted as work", async () => {
  const { takeEdit } = await import("../src/agent/edited-text");
  const typeReq: ApprovalRequest = { call: { id: "c", name: "type", args: { ref: "e2", text: "3 works", submit: true } }, target: { role: "textbox", name: "Message" }, kind: "risky", site: "mail.example", summary: "" };
  let typed: string | undefined;
  const runs = manager(async function* (input) {
    if (await input.approve(typeReq)) typed = takeEdit(typeReq);
    yield { type: "final", text: "Sent." };
  });
  const chat = await chats.create({});
  await runs.send(chat.id, "Reply to Maya");
  const { card } = await waitFor(() => of("run.approval")[0]);
  expect(card).toMatchObject({ body: "3 works", editable: true });
  await Bun.sleep(1100);
  runs.decide(card.id, true, undefined, false, "4 works");
  await runs.idle();
  expect(typed).toBe("4 works");
  expect(chats.get(chat.id)!.messages.at(-1)!.seconds).toBe(0);
});

test("cancel stops the run, declines a waiting approval and marks the reply stopped", async () => {
  let answer: boolean | undefined;
  const runs = manager(async function* (input) {
    yield { type: "text", delta: "Working" };
    answer = await input.approve(sendReq);
    if (input.signal.aborted) {
      yield { type: "error", message: "Cancelled." };
      return;
    }
    yield { type: "final", text: "should not happen" };
  });
  const chat = await chats.create({});
  await runs.send(chat.id, "Go");
  await waitFor(() => of("run.approval")[0]);
  expect(runs.cancel(chat.id)).toBe(true);
  await runs.idle();
  expect(answer).toBe(false);
  const reply = chats.get(chat.id)!.messages.at(-1)!;
  expect(reply).toMatchObject({ role: "assistant", stopped: true, text: "Working" });
  expect(reply.error).toBeUndefined();
  expect(runs.cancel(chat.id)).toBe(false);
});

test("a second message is refused while the first run is going, and accepted after", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const runs = manager(async function* () {
    await gate;
    yield { type: "final", text: "done" };
  });
  const chat = await chats.create({});
  await runs.send(chat.id, "first");
  await expect(runs.send(chat.id, "second")).rejects.toThrow(/still running/);
  release();
  await runs.idle();
  await runs.send(chat.id, "second");
  await runs.idle();
  expect(chats.get(chat.id)!.messages.map((m) => m.text)).toEqual(["first", "done", "second", "done"]);
});

test("earlier turns reach the next task", async () => {
  const tasks: string[] = [];
  const runs = manager(async function* (input) {
    tasks.push(input.task);
    yield { type: "final", text: `answer ${tasks.length}` };
  });
  const chat = await chats.create({});
  await runs.send(chat.id, "question one");
  await runs.idle();
  await runs.send(chat.id, "question two");
  await runs.idle();
  expect(tasks[1]).toContain("User: question one");
  expect(tasks[1]).toContain("Perch: answer 1");
});

test("artifact blocks in the reply are saved and replaced by markers", async () => {
  const runs = manager(async function* () {
    yield { type: "final", text: 'Here it is.\n```artifact markdown "Packing list"\n- passport\n```\nAnything else?' };
  });
  const chat = await chats.create({});
  await runs.send(chat.id, "Make a packing list");
  await runs.idle();
  const saved = of("artifact.saved");
  expect(saved).toHaveLength(1);
  expect(saved[0]!.artifact).toMatchObject({ title: "Packing list", kind: "markdown", version: 1, versions: 1 });
  expect(saved[0]!.artifact.url).toBe(`http://art/${saved[0]!.artifact.id}/1`);
  const reply = chats.get(chat.id)!.messages.at(-1)!;
  expect(reply.text).toBe(`Here it is.\n[[artifact:${saved[0]!.artifact.id}]]\nAnything else?`);
  expect(reply.artifacts).toEqual([saved[0]!.artifact.id]);
});

test("a runner that throws ends the run with a plain error", async () => {
  const runs = manager(async function* () {
    yield { type: "text", delta: "" };
    throw new Error("Model sign-in expired. Sign in again in Settings → Models.");
  });
  const chat = await chats.create({});
  await runs.send(chat.id, "Hi");
  await runs.idle();
  expect(chats.get(chat.id)!.messages.at(-1)).toMatchObject({ error: "Model sign-in expired. Sign in again in Settings → Models." });
  expect(runs.status(chat.id)).toBe("idle");
});

test("empty or oversized messages and unknown chats are refused", async () => {
  const runs = manager(async function* () {
    yield { type: "final", text: "x" };
  });
  const chat = await chats.create({});
  await expect(runs.send(chat.id, "   ")).rejects.toThrow(/empty/);
  await expect(runs.send(chat.id, "x".repeat(50_001))).rejects.toThrow(/too long/);
  await expect(runs.send("nope", "hi")).rejects.toThrow(/no chat/);
});

test("summaries carry the run status for the perch dot", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const runs = manager(async function* () {
    await gate;
    yield { type: "final", text: "ok" };
  });
  const chat = await chats.create({});
  await runs.send(chat.id, "Wait for it");
  expect(runs.summary(chats.get(chat.id)!)).toMatchObject({ status: "running", preview: "Wait for it" });
  release();
  await runs.idle();
  expect(runs.summary(chats.get(chat.id)!)).toMatchObject({ status: "idle", preview: "ok" });
});

test("idleFor waits for one chat's run and not for another chat that is waiting at an approval", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const runs = manager(async function* (input) {
    if (input.task.includes("approve")) {
      await input.approve(sendReq);
      yield { type: "final", text: "sent" };
      return;
    }
    await gate;
    yield { type: "final", text: "done" };
  });
  const waiting = await chats.create({});
  const quick = await chats.create({});
  await runs.send(waiting.id, "approve this");
  await waitFor(() => of("run.approval")[0]);
  await runs.send(quick.id, "first");
  release();
  const outcome = await Promise.race([runs.idleFor(quick.id).then(() => "idle"), Bun.sleep(1000).then(() => "hung")]);
  expect(outcome).toBe("idle");
  expect(runs.status(quick.id)).toBe("idle");
  expect(runs.status(waiting.id)).toBe("waiting");
  runs.cancel(waiting.id);
  await runs.idle();
});

test("after the first reply the fast model names the chat, and pages hear the new name", async () => {
  const asked: string[][] = [];
  const runs = new RunManager({
    chats,
    artifacts,
    runner: async function* (): AsyncIterable<StepEvent> {
      yield { type: "final", text: "The Uniqlo pair is $39.90." };
    },
    emit: (e) => events.push(e),
    artifactUrl: (id, v) => `http://art/${id}/${v}`,
    tabs: () => [],
    nameChat: async (ask, reply) => {
      asked.push([ask, reply]);
      return "Find cheap chinos";
    },
  });
  const chat = await chats.create({ settings: { mode: "ask", model: "fake", effort: "high" } });
  await runs.send(chat.id, "find me a good pair of cheap chino pants");
  await runs.idle();
  await runs.named();
  expect(asked).toEqual([["find me a good pair of cheap chino pants", "The Uniqlo pair is $39.90."]]);
  expect(chats.get(chat.id)!.title).toBe("Find cheap chinos");
  expect(of("chat.updated").at(-1)!.chat.title).toBe("Find cheap chinos");
  // The second reply doesn't rename it.
  await runs.send(chat.id, "and in navy?");
  await runs.idle();
  await runs.named();
  expect(asked.length).toBe(1);
});

test("a chat keeps its first-message title when naming fails or the user renamed it first", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const runs = new RunManager({
    chats,
    artifacts,
    runner: async function* (): AsyncIterable<StepEvent> {
      yield { type: "final", text: "Done." };
    },
    emit: (e) => events.push(e),
    artifactUrl: (id, v) => `http://art/${id}/${v}`,
    tabs: () => [],
    nameChat: async () => {
      await gate;
      return "Model title";
    },
  });
  const renamed = await chats.create({ settings: { mode: "ask", model: "fake", effort: "high" } });
  await runs.send(renamed.id, "book a table");
  await runs.idle();
  await chats.update(renamed.id, (c) => ({ ...c, title: "Dinner plans" }));
  release();
  await runs.named();
  expect(chats.get(renamed.id)!.title).toBe("Dinner plans");

  const failing = new RunManager({
    chats,
    artifacts,
    runner: async function* (): AsyncIterable<StepEvent> {
      yield { type: "final", text: "Done." };
    },
    emit: () => {},
    artifactUrl: (id, v) => `http://art/${id}/${v}`,
    tabs: () => [],
    nameChat: async () => {
      throw new Error("no fast model signed in");
    },
  });
  const plain = await chats.create({ settings: { mode: "ask", model: "fake", effort: "high" } });
  await failing.send(plain.id, "what is on this page");
  await failing.idle();
  await failing.named();
  expect(chats.get(plain.id)!.title).toBe("what is on this page");
});

test("a first reply's Title line names the chat and is kept out of the saved reply", async () => {
  let task = "";
  const runs = manager(async function* (input): AsyncIterable<StepEvent> {
    task = input.task;
    yield { type: "final", text: "Title: Find dark chinos\n\nThe Gap pair is $29." };
  });
  const chat = await chats.create({ settings: { mode: "ask", model: "fake", effort: "high" } });
  await runs.send(chat.id, "find me dark chinos");
  await runs.idle();
  expect(task).toContain("Start your final reply with one line `Title:");
  expect(chats.get(chat.id)!.title).toBe("Find dark chinos");
  expect(chats.get(chat.id)!.messages.at(-1)!.text).toBe("The Gap pair is $29.");
  // Later messages aren't asked for a title, and a Title line there stays as written.
  await runs.send(chat.id, "and navy?");
  await runs.idle();
  expect(task).not.toContain("`Title:");
});

test("\"without submitting\" leaves the submit to the user: declined without a card, even in Skip mode", async () => {
  let seen: RunnerInput | undefined;
  let decided: boolean | undefined;
  const runs = manager(async function* (input): AsyncIterable<StepEvent> {
    seen = input;
    decided = await input.approve({ call: { id: "c", name: "click", args: { ref: "e9" } }, target: { role: "button", name: "Submit" }, kind: "risky", site: "apclassroom.example", summary: 'Click button "Submit"' });
    yield { type: "final", text: "All answers are filled in and ready for you to submit." };
  });
  const chat = await chats.create({ settings: { mode: "skip", model: "fake", effort: "high" } });
  await runs.send(chat.id, "complete the 3.2 practice without submitting it");
  await runs.idle();
  expect(decided).toBe(false);
  expect(seen!.settings.mode).toBe("guard");
  expect(seen!.task).toContain("without the final submit or send");
  expect(of("run.approval")).toEqual([]);
  expect(of("run.step").map((e) => e.label)).toEqual(['Left "Submit" for you']);
});

test("a normal task still asks before submitting", async () => {
  const runs = manager(async function* (input): AsyncIterable<StepEvent> {
    const ok = await input.approve({ call: { id: "c", name: "click", args: { ref: "e9" } }, target: { role: "button", name: "Submit" }, kind: "risky", site: "apclassroom.example", summary: 'Click button "Submit"' });
    yield { type: "final", text: ok ? "Submitted." : "Not submitted." };
  });
  const chat = await chats.create({ settings: { mode: "guard", model: "fake", effort: "high" } });
  await runs.send(chat.id, "submit the 3.2 practice");
  const card = await waitFor(() => of("run.approval")[0]);
  expect(card.card).toBeDefined();
  runs.cancel(chat.id);
  await runs.idle();
});

test("the runner gets the user's own message for memory, apart from the assembled task", async () => {
  let seen: RunnerInput | undefined;
  const runs = manager(async function* (input): AsyncIterable<StepEvent> {
    seen = input;
    yield { type: "final", text: "Title: Chinos\n\nDone." };
  });
  const chat = await chats.create({ settings: { mode: "ask", model: "fake", effort: "high" } });
  await runs.send(chat.id, "find chinos in my size");
  await runs.idle();
  expect(seen!.ask).toBe("find chinos in my size");
  expect(seen!.task.length).toBeGreaterThan(seen!.ask!.length);
});

test("a message about the tab in view carries that page's text", async () => {
  let task = "";
  const runs = new RunManager({
    chats, artifacts, emit: () => {}, artifactUrl: (id, v) => `http://art/${id}/${v}`, tabs: () => [],
    runner: async function* (input): AsyncIterable<StepEvent> {
      task = input.task;
      yield { type: "final", text: "It says hello." };
    },
    pageText: async (targetId) => (targetId === "T1" ? 'The text of the page the user is looking at:\n"""\nhello world\n"""' : null),
  });
  const chat = await chats.create({ settings: { mode: "ask", model: "fake", effort: "high" } });
  await runs.send(chat.id, "what does this say", { id: "t1", windowId: "w1", title: "Hi", url: "https://hi.example", targetId: "T1" });
  await runs.idle();
  expect(task).toContain("hello world");
  expect(task.indexOf("hello world")).toBeLessThan(task.indexOf("what does this say"));
});

test("stopping an outside agent's listed work lets idleFor return (deleting its chat never hangs)", async () => {
  const runs = manager(async function* () {});
  const chat = await chats.create({});
  runs.observeStep(chat.id, "Claude Code is working in Perch", { label: "Clicked" });
  expect(runs.status(chat.id)).toBe("running");
  runs.cancel(chat.id);
  await runs.idleFor(chat.id);
  expect(runs.status(chat.id)).toBe("idle");
  expect(chats.get(chat.id)!.messages.at(-1)).toMatchObject({ role: "assistant", text: "Finished 1 step in Perch." });
});

test("a second message sent while the first reads the page waits in the queue, not in a run of its own", async () => {
  let readPage!: () => void;
  const reading = new Promise<void>((r) => (readPage = r));
  const tasks: string[] = [];
  const runs = new RunManager({
    chats, artifacts, emit: () => {}, artifactUrl: (id, v) => `http://art/${id}/${v}`, tabs: () => [],
    runner: async function* (input): AsyncIterable<StepEvent> {
      tasks.push(input.task);
      yield { type: "final", text: "ok" };
    },
    pageText: async () => {
      await reading;
      return "page text";
    },
  });
  const chat = await chats.create({});
  const tab = { id: "t1", windowId: "w1", title: "Hi", url: "https://hi.example", targetId: "T1" };
  const first = runs.enqueue(chat.id, "first", tab);
  const second = await runs.enqueue(chat.id, "second", tab);
  expect(second).toHaveProperty("queued");
  await expect(runs.send(chat.id, "third")).rejects.toThrow(/still running/);
  readPage();
  await first;
  await waitFor(() => (tasks.length === 2 && runs.status(chat.id) === "idle" ? true : undefined));
  expect(chats.get(chat.id)!.messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual(["first", "second"]);
});

test("a file the reply can't hand over is named as written, even with $ in its name", async () => {
  const runs = manager(async function* () {
    yield { type: "final", text: "Here it is:\n[[file:/etc/a$&b.txt]]" };
  });
  const chat = await chats.create({});
  await runs.send(chat.id, "make a file");
  await runs.idle();
  expect(chats.get(chat.id)!.messages.at(-1)!.text).toContain("(The file a$&b.txt could not be attached");
});

const submitReq: ApprovalRequest = { call: { id: "s", name: "click", args: { ref: "e9" } }, target: { role: "button", name: "Submit" }, kind: "risky", site: "khanacademy.org", summary: 'Click button "Submit" on khanacademy.org', guardOnly: true, effect: "hand-in" };

test("Guard's second look lets a step the user asked for run, once per run, and lists why", async () => {
  const seen: string[][] = [];
  const answers: boolean[] = [];
  const runs = new RunManager({
    chats, artifacts, emit: (e) => events.push(e), artifactUrl: (id, v) => `http://art/${id}/${v}`, tabs: () => [],
    checkAction: async (input) => (seen.push([...input.asks]), { allow: true, reason: "You asked it to do the practice" }),
    runner: async function* (input) {
      answers.push(await input.approve(submitReq), await input.approve(submitReq));
      yield { type: "final", text: "Done." };
    },
  });
  const chat = await chats.create({ settings: { mode: "guard", model: "fake", effort: "high" } });
  await runs.send(chat.id, "do my derivatives practice and submit the answers");
  await runs.idle();
  expect(answers).toEqual([true, true]);
  expect(seen).toEqual([["do my derivatives practice and submit the answers"]]);
  expect(of("run.approval")).toHaveLength(0);
  expect(of("run.step").map((e) => e.label)).toEqual(['Went ahead with "Submit": You asked it to do the practice']);
});

test("Always allow on a card saves the site once the user approves, and only when the card offered it", async () => {
  const saved: string[] = [];
  const answers: [boolean, boolean][] = [[true, true], [true, false], [false, true], [true, true]];
  const reqs = [{ ...sendReq, siteChoice: true as const }, { ...sendReq, siteChoice: true as const }, { ...sendReq, siteChoice: true as const }, sendReq];
  const runs = new RunManager({
    chats, artifacts, emit: (e) => events.push(e), artifactUrl: (id, v) => `http://art/${id}/${v}`, tabs: () => [],
    allowSite: async (site) => saved.push(site),
    runner: async function* (input) {
      for (const [i, req] of reqs.entries()) {
        const answer = input.approve(req);
        const { card } = await waitFor(() => of("run.approval")[i]);
        expect(card.alwaysSite).toBe(req === sendReq ? undefined : "mail.example");
        runs.decide(card.id, answers[i]![0], undefined, answers[i]![1]);
        await answer;
      }
      yield { type: "final", text: "ok" };
    },
  });
  const chat = await chats.create({ settings: { mode: "guard", model: "fake", effort: "high" } });
  await runs.send(chat.id, "reply to Maya");
  await runs.idle();
  expect(saved).toEqual(["mail.example"]);
});

test("a send gets its own look each time; a refusal, a failure or a non-Guard ask shows the card", async () => {
  let looks = 0;
  const verdicts = [true, true, false];
  const send = { ...sendReq, guardOnly: true as const };
  const runs = new RunManager({
    chats, artifacts, emit: (e) => events.push(e), artifactUrl: (id, v) => `http://art/${id}/${v}`, tabs: () => [],
    checkAction: async () => {
      const allow = verdicts[looks++];
      if (allow === undefined) throw new Error("model down");
      return { allow, reason: "" };
    },
    runner: async function* (input) {
      await input.approve(send);
      await input.approve(send);
      for (const [i, req] of [send, { ...send, guardOnly: undefined }, send].entries()) {
        const answer = input.approve(req);
        const card = await waitFor(() => of("run.approval")[i]);
        runs.decide(card.card.id, false);
        await answer;
      }
      yield { type: "final", text: "ok" };
    },
  });
  const chat = await chats.create({ settings: { mode: "guard", model: "fake", effort: "high" } });
  await runs.send(chat.id, "reply to Maya saying yes");
  await runs.idle();
  expect(looks).toBe(4);
  expect(of("run.approval")).toHaveLength(3);
});

test("a folder attached to an earlier message is still there on the next one", async () => {
  const inputs: RunnerInput[] = [];
  const known = new Map([["f1", { name: "Package", path: "/Users/me/Package" }]]);
  const runs = new RunManager({ chats, artifacts, emit: (e) => events.push(e), artifactUrl: (id, v) => `http://art/${id}/${v}`, tabs: () => [], attachment: (id) => known.get(id), runner: async function* (input) { inputs.push(input); yield { type: "final", text: "ok" }; } });
  const chat = await chats.create({});
  await runs.send(chat.id, "use the colors in this folder", undefined, { files: [{ id: "f1", name: "Package", path: "/Users/me/Package" }] });
  await runs.idle();
  const second = await runs.send(chat.id, "continue");
  await runs.idle();
  expect(inputs[1]!.files).toEqual([{ name: "Package", path: "/Users/me/Package" }]);
  expect(inputs[1]!.task).toContain("/Users/me/Package");
  expect(second.message.attachments).toBeUndefined();
});
