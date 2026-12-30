/**
 * Runs: one agent task per chat at a time. A run streams its events to every open page, waits
 * for the user at approvals, stops on cancel, and keeps going when no page is watching (a side
 * chat's task continues while its tab is in the background, spec 5.3).
 */

import { basename } from "node:path";
import { FILE_MARKER, handedFile } from "./handed-files";
import { Scheduler } from "./scheduled";
import type { Mode } from "../agent/permissions";
import { provisionalTitle, takeTitleLine } from "./chat-title";
import type { StepEvent } from "../agent/loop";
import type { ApprovalRequest } from "../agent/session";
import { secondLook, settledKey, type Asked, type CheckAction } from "./guard-gate";
import { describeApproval } from "./approval-card";
import { parseArtifactBlocks, type ArtifactRecord, type ArtifactStore } from "./artifacts";
import type { ChatStore } from "./chats";
import type { AppEvent, ApprovalCard, ArtifactMeta, Chat, ChatMessage, ChatSettings, ChatStatus, ChatSummary, QueuedMessage, RunSnapshot, ScheduledMessage, Step, TabInfo } from "./protocol";
import { plainPreview } from "./preview";
import { buildTask } from "./transcript";
import { rememberEdit } from "../agent/edited-text";
import { rememberTypedLogin, type TypedLogin } from "../agent/typed-logins";
import { clipMiddle, type Transcript } from "../agent/debug-transcript";
import type { TranscriptWriter } from "./debug-transcripts";

export type RunnerInput = {
  task: string;
  /** The user's own message, without the history and instructions `task` adds: what memory is searched and taught with. */
  ask?: string;
  /** Files the user attached to this message, by name and path on this Mac. */
  files?: { name: string; path: string }[];
  /** Schedules a message for this chat (scheduled.ts); the agent's schedule_message tool. */
  schedule?: (at: Date, text: string, preapproved: boolean) => Promise<ScheduledMessage>;
  settings: ChatSettings;
  approve: (req: ApprovalRequest) => Promise<boolean>;
  signal: AbortSignal;
  /** The user's tab the task works in, for the "current tab" scope when the browser named its target. */
  tab?: TabInfo;
  /** The chat this run belongs to, so the browser can mark the tabs it works in (the perch dot). */
  chatId?: string;
  /** A private chat (spec 5.8): no memory in or out, and nothing in the audit log. */
  incognito?: boolean;
  /** The run's debug transcript, for a runner that sees model turns (Perch's own loop). */
  transcript?: Transcript;
};
export type Runner = (input: RunnerInput) => AsyncIterable<StepEvent>;

export type RunDeps = {
  chats: ChatStore;
  artifacts: ArtifactStore;
  runner: Runner;
  emit: (event: AppEvent) => void;
  artifactUrl: (id: string, version: number) => string;
  /** The tabs the browser reported, for the "all tabs" scope. */
  tabs: () => TabInfo[];
  /** Every status change of a chat, with its card while one waits: the browser's perch dot and notices. `outside`: an outside agent's work, which ends without the finish chime. */
  onStatus?: (chatId: string, status: ChatStatus, card: ApprovalCard | null, outside: boolean) => void;
  /** The readable text of the user's tab (page-text.ts), sent with the message; null when it can't be read. */
  pageText?: (targetId: string) => Promise<string | null>;
  /** Names a chat from its first message and reply (chat-title.ts); null or a throw keeps the first-message title. */
  nameChat?: (ask: string, reply: string) => Promise<string | null>;
  /** A file attached earlier in this launch, by id (attachments.ts), so later messages in its chat can still use it. */
  attachment?: (id: string) => { name: string; path: string } | undefined;
  /** Guard's second look with the fast model (guard-check.ts); without it, Guard's risky steps always ask. */
  checkAction?: CheckAction;
  /** Saves "always allow" for a site, picked on a card, as one of the user's site rules. */
  allowSite?: (site: string) => Promise<unknown>;
  /** A debug transcript for a run in this chat (debug-transcripts.ts); never asked for incognito chats. */
  transcripts?: (chatId: string) => TranscriptWriter;
};

/** What a message brings beyond its text: attached files (resolved to paths) and @ tabs. */
/** `mode` runs this message under another mode (a scheduled message the user pre-approved); `scheduled` marks it; `outside`: an outside client sent it (`perch exec`), not the user in Perch. */
export type SendExtras = { files?: { id: string; name: string; path: string }[]; mentions?: TabInfo[]; mode?: Mode; scheduled?: boolean; outside?: boolean; /** The user took the open page out of this message: no tab is named to the agent but those they point to. */ noPage?: boolean };

/** A message needs words or at least one attached file. */
function checkNotEmpty(text: string, extras: SendExtras): void {
  if (!text.trim() && !extras.files?.length) throw new AppError("The message is empty");
}

/** What the agent reads when the user sent files with no words. */
export const FILES_ONLY_ASK = "The user sent the attached files without a message. Read them, then say briefly what they are and what you can do with them; if the earlier conversation says what they are for, do that.";

export class AppError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

type Pending = { card: ApprovalCard; request?: ApprovalRequest; resolve: (approved: boolean) => void; done?: Promise<void> };
/** `holdBack`: the user asked for the work without the final submit or send ("complete it without submitting"). */
type Run = {
  runId: string; chatId: string; controller: AbortController; text: string; steps: Step[]; marks: number[]; pending: Pending | null; done: Promise<void>; startedAt: string; holdBack?: boolean;
  /** The user's own messages in the chat, the current one last, and the reply it answers: what Guard's second look reads. `settled` holds the steps already allowed (guard-gate.ts). */
  asks?: string[]; replyTo?: string; settled?: Set<string>;
  /** An outside agent's work, listed as it reports it (observeStep); `quiet` ends it after a pause, and `ended` settles `done`. `intro` is its first message. */
  observed?: true; quiet?: ReturnType<typeof setTimeout>; ended?: () => void; intro?: string;
  transcript?: TranscriptWriter;
  /** An outside client's task (`perch exec`): it ends without the finish chime, as observed work does. */
  outside?: boolean;
  /** Time spent waiting for the user at approval cards, left out of how long the task worked. */
  waitedMs?: number;
};

/** "without submitting", "don't send it", "do not turn it in": the user wants the last step left to them. */
const HOLD_BACK = /\b(without|don'?t|do not|never|not|no)\b[^.\n]{0,24}?\b(submit(ting)?|turn(ing)? (it |this |them )?in|hand(ing)? (it |this |them )?in|send(ing)?|post(ing)?|publish(ing)?)\b/i;
/** Adds a step, and where in the text it came. */
function addStep(run: Run, step: Step): void {
  run.steps = [...run.steps, step];
  run.marks = [...run.marks, run.text.length];
}

/** The final steps a held-back run leaves to the user. */
const FINAL_STEP = /\b(submit|turn in|hand in|send|post|publish|go live|push live|make live|deploy)\b/i;
/** How many of the user's messages, newest last, Guard's second look reads. */
const MAX_ASKS = 6;
/** How many files from earlier messages a run carries along. */
const MAX_EARLIER_FILES = 20;
const HOLD_BACK_NOTE =
  "The user wants this done without the final submit or send: do everything up to that point, leave the submit, send or publish step for them, and say it is ready.";

const MAX_MESSAGE = 50_000;
/** True for chats auto-created to log/approve an outside MCP or CLI agent (including legacy ones saved before `outside` existed). */
export function isOutsideChat(chat: Pick<Chat, "outside" | "title" | "messages">): boolean {
  if (chat.outside) return true;
  if (/^New agent · /.test(chat.title)) return true;
  return chat.messages.some(
    (m) =>
      (m.role === "user" && / is working in Perch$/.test(m.text)) ||
      (m.role === "assistant" && /^Finished \d+ steps? in Perch\.$/.test(m.text)),
  );
}

/** An outside agent's run ends this long after its last step. */
const OBSERVED_QUIET_MS = 2 * 60_000;
const MAX_OBSERVED_STEPS = 500;
/** Messages that can wait behind one chat's task. */
const MAX_QUEUED = 10;

/** A queued message with what it is sent with once its turn comes. */
type Waiting = QueuedMessage & { context?: TabInfo; extras: SendExtras };

export class RunManager {
  private readonly naming = new Set<Promise<void>>();
  private runs = new Map<string, Run>();
  /** Cards for work that runs outside a chat's own run: an outside agent's action, a new client. */
  private held = new Map<string, Pending>();
  /** Messages sent while a chat's task runs, sent in order once it ends. */
  private queues = new Map<string, readonly Waiting[]>();
  /** Chats whose run is being stopped to steer, so the queue waits for the steering message. */
  private steering = new Set<string>();

  readonly scheduler: Scheduler;

  constructor(private readonly deps: RunDeps) {
    this.scheduler = new Scheduler({
      chats: deps.chats,
      send: async (chatId, item) => {
        if (this.runs.has(chatId)) return false;
        await this.send(chatId, item.text, undefined, { scheduled: true, ...(item.preapproved ? { mode: "skip" as const } : {}) });
        return true;
      },
      missed: async (chatId, note) => {
        await this.deps.chats.update(chatId, (c) => ({ ...c, messages: [...c.messages, note] }));
        this.deps.emit({ type: "run.finished", chatId, runId: `missed-${note.id}`, message: note });
        this.announce(chatId);
      },
    });
  }

  status(chatId: string): ChatStatus {
    const run = this.runs.get(chatId);
    // A card held for an outside agent waits even while that agent's list of steps is open.
    if (run?.pending || this.held.has(chatId)) return "waiting";
    return run ? "running" : "idle";
  }

  snapshot(chatId: string): RunSnapshot | null {
    const run = this.runs.get(chatId);
    const queued = this.queued(chatId);
    // A card held for an outside agent shows alongside the steps it has listed (observeStep).
    if (run) return { runId: run.runId, chatId, text: run.text, steps: run.steps, marks: run.marks, approval: run.pending?.card ?? this.held.get(chatId)?.card ?? null, startedAt: run.startedAt, ...(queued.length ? { queued } : {}) };
    const held = this.held.get(chatId);
    return held ? { runId: held.card.runId, chatId, text: "", steps: [], approval: held.card } : null;
  }

  /**
   * Shows a card in a chat that has no run of its own going, and waits for the user's answer.
   * Outside agents without their own prompt (Codex) and new clients ask the user this way.
   * One card per chat at a time: a second waits for the first.
   */
  async hold(chatId: string, card: Omit<ApprovalCard, "id" | "chatId" | "runId">, signal?: AbortSignal): Promise<boolean> {
    if (!this.deps.chats.get(chatId)) throw new AppError(`no chat ${chatId}`, 404);
    while (this.held.has(chatId)) await this.held.get(chatId)!.done;
    if (signal?.aborted) return false;
    const full: ApprovalCard = { ...card, id: crypto.randomUUID(), chatId, runId: `held-${crypto.randomUUID()}` };
    let settle!: () => void;
    const done = new Promise<void>((r) => (settle = r));
    return new Promise<boolean>((resolve) => {
      const finish = (approved: boolean) => {
        if (this.held.get(chatId)?.card.id !== full.id) return;
        this.held.delete(chatId);
        signal?.removeEventListener("abort", onAbort);
        this.deps.emit({ type: "run.approval.resolved", chatId, runId: full.runId, approvalId: full.id, approved });
        this.announce(chatId);
        settle();
        resolve(approved);
      };
      const onAbort = () => finish(false);
      this.held.set(chatId, { card: full, resolve: finish, done });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.deps.emit({ type: "run.approval", chatId, runId: full.runId, card: full });
      this.announce(chatId);
    });
  }

  /**
   * An outside agent's work (Claude Code or Codex through `perch mcp`, the perch command) shows in
   * its chat as a run of its own: the first step starts it with a line saying who is working, each
   * step is listed as it happens, and it ends after a quiet spell, saved like any other run.
   * A new intro (the agent's user sent it a new prompt) ends the list and starts another.
   */
  observeStep(chatId: string, intro: string, step: Step): void {
    const chat = this.deps.chats.get(chatId);
    if (!chat) return;
    let run = this.runs.get(chatId);
    if (run && !run.observed) return; // A run of Perch's own is going here; it lists its own steps.
    if (run && run.intro !== intro) {
      // Its last message is queued before the new prompt's, so the chat keeps them in order.
      clearTimeout(run.quiet);
      void this.endObserved(run);
      this.runs.delete(chatId);
      run = undefined;
    }
    if (!run) {
      const message: ChatMessage = { id: crypto.randomUUID(), role: "user", text: intro, time: new Date().toISOString() };
      // `done` stays open until the list ends: waiting on a settled promise in a loop (idleFor) would spin forever.
      let ended!: () => void;
      const done = new Promise<void>((resolve) => (ended = resolve));
      const started: Run = { runId: crypto.randomUUID(), chatId, controller: new AbortController(), text: "", steps: [], marks: [], pending: null, done, startedAt: message.time, observed: true, ended, intro };
      run = started;
      this.runs.set(chatId, started);
      void this.deps.chats.update(chatId, (c) => ({ ...c, messages: [...c.messages, message] })).then((updated) => {
        this.deps.emit({ type: "run.started", chatId, runId: started.runId, message });
        this.deps.emit({ type: "chat.updated", chat: this.summary(updated) });
        this.deps.onStatus?.(chatId, "running", null, true);
      });
    }
    if (run.steps.length < MAX_OBSERVED_STEPS) {
      addStep(run, step);
      this.deps.emit({ type: "run.step", chatId, runId: run.runId, label: step.label, ...(step.detail ? { detail: step.detail } : {}) });
    }
    clearTimeout(run.quiet);
    const observed = run;
    run.quiet = setTimeout(() => void this.endObserved(observed), OBSERVED_QUIET_MS);
  }

  private async endObserved(run: Run): Promise<void> {
    if (this.runs.get(run.chatId) !== run) return;
    const n = run.steps.length;
    try {
      await this.finish(run, `Finished ${n} ${n === 1 ? "step" : "steps"} in Perch.`, undefined);
      await this.deps.chats.update(run.chatId, (c) => ({ ...c, readAt: new Date().toISOString() }), { touch: false }).catch(() => undefined);
    } finally {
      // A list started meanwhile for a new prompt stays.
      if (this.runs.get(run.chatId) === run) this.runs.delete(run.chatId);
      this.announce(run.chatId);
      run.ended?.();
    }
  }

  summary(chat: Chat): ChatSummary {
    const last = chat.messages.at(-1);
    const status = this.status(chat.id);
    const reply = last?.role === "assistant" ? last : undefined;
    const outside = isOutsideChat(chat);
    return {
      id: chat.id,
      title: chat.title,
      updatedAt: chat.updatedAt,
      tab: chat.tab,
      status,
      preview: plainPreview(last?.text ?? ""),
      ...(chat.pinned ? { pinned: true as const } : {}),
      ...(outside ? { outside: true as const } : {}),
      ...(!outside && reply && status === "idle" && (!chat.readAt || reply.time > chat.readAt) ? { unread: true as const } : {}),
      ...(reply?.error ? { failed: true as const } : {}),
    };
  }

  artifactMeta(record: ArtifactRecord): ArtifactMeta {
    const version = record.versions.length;
    return {
      id: record.id,
      chatId: record.chatId,
      title: record.title,
      kind: record.kind,
      ...(record.language ? { language: record.language } : {}),
      version,
      versions: version,
      updatedAt: record.versions[version - 1]!.time,
      url: this.deps.artifactUrl(record.id, version),
    };
  }

  async send(chatId: string, text: string, context?: TabInfo, extras: SendExtras = {}): Promise<{ runId: string; message: ChatMessage }> {
    const chat = this.deps.chats.get(chatId);
    if (!chat) throw new AppError(`no chat ${chatId}`, 404);
    checkNotEmpty(text, extras);
    if (text.length > MAX_MESSAGE) throw new AppError("The message is too long (50,000 characters at most)");
    if (this.runs.has(chatId)) throw new AppError("A task is still running in this chat. Wait for it or stop it first", 409);
    const files = [...(extras.files ?? []), ...this.earlierFiles(chat, extras.files ?? [])];
    const mentions = (extras.mentions ?? []).map(withoutTarget);
    const message: ChatMessage = {
      id: crypto.randomUUID(),
      role: "user",
      text,
      time: new Date().toISOString(),
      ...(context ? { context: withoutTarget(context) } : {}),
      ...(extras.files?.length ? { attachments: extras.files.map((f) => ({ id: f.id, name: f.name })) } : {}),
      ...(mentions.length ? { mentions } : {}),
      ...(extras.scheduled ? { scheduled: true as const } : {}),
    };
    const tab = context?.targetId ? context : undefined;
    const holdBack = HOLD_BACK.test(text);
    const replyTo = chat.messages.at(-1)?.role === "user" ? undefined : chat.messages.at(-1)?.text;
    const built = buildTask({ history: chat.messages, text: text.trim() ? text : FILES_ONLY_ASK, scope: extras.noPage ? "current" : chat.settings.scope, tab: context, tabs: this.deps.tabs(), incognito: chat.incognito === true, inTab: Boolean(tab), mentions, files });
    // The run is registered before anything is awaited, so a second message sent meanwhile is
    // queued behind it rather than started beside it. `done` stays open until the run ends:
    // waiting on a settled promise in a loop (idleFor) would spin forever.
    let started!: (done?: Promise<void>) => void;
    const run: Run = { runId: crypto.randomUUID(), chatId, controller: new AbortController(), text: "", steps: [], marks: [], pending: null, done: new Promise<void>((resolve) => (started = resolve)), startedAt: new Date().toISOString(), asks: [...chat.messages.filter((m) => m.role === "user").map((m) => m.text), text].slice(-MAX_ASKS), ...(replyTo ? { replyTo } : {}), ...(holdBack ? { holdBack } : {}), ...(extras.outside ? { outside: true } : {}) };
    this.runs.set(chatId, run);
    let task: string;
    try {
      const page = tab?.targetId && this.deps.pageText ? await this.deps.pageText(tab.targetId).catch(() => null) : null;
      const withPage = page ? `${page}\n\n${built}` : built;
      task = holdBack ? `${HOLD_BACK_NOTE}\n\n${withPage}` : withPage;
      const updated = await this.deps.chats.update(chatId, (c) => ({
        ...c,
        title: c.title === "New chat" && c.messages.length === 0 ? provisionalTitle(text) : c.title,
        draft: "",
        messages: [...c.messages, message],
      }));
      this.deps.emit({ type: "run.started", chatId, runId: run.runId, message });
      this.deps.emit({ type: "chat.updated", chat: this.summary(updated) });
      this.deps.onStatus?.(chatId, "running", null, Boolean(extras.outside));
    } catch (error) {
      this.runs.delete(chatId);
      started();
      throw error;
    }
    // Skip confirmation would let the submit through unasked, so a held-back run asks (and declines it).
    const chosen = extras.mode ? { ...chat.settings, mode: extras.mode } : chat.settings;
    const settings = holdBack && chosen.mode === "skip" ? { ...chosen, mode: "guard" as const } : chosen;
    started(this.drive(run, task, settings, tab, text, files.map((f) => ({ name: f.name, path: f.path }))));
    return { runId: run.runId, message };
  }

  /**
   * Files and folders attached to earlier messages in the chat, still readable: each message is a
   * new run, and without these the agent lost a folder after the message it came with.
   */
  private earlierFiles(chat: Chat, current: readonly { path: string }[]): { id: string; name: string; path: string }[] {
    if (!this.deps.attachment) return [];
    const seen = new Set(current.map((f) => f.path));
    const found: { id: string; name: string; path: string }[] = [];
    for (const m of [...chat.messages].reverse()) {
      for (const a of m.role === "user" ? (m.attachments ?? []) : []) {
        const entry = this.deps.attachment(a.id);
        if (!entry || seen.has(entry.path) || found.length >= MAX_EARLIER_FILES) continue;
        seen.add(entry.path);
        found.push({ id: a.id, name: entry.name, path: entry.path });
      }
    }
    return found;
  }

  /** The messages waiting behind this chat's task, oldest first. */
  queued(chatId: string): QueuedMessage[] {
    return (this.queues.get(chatId) ?? []).map(({ id, text, time }) => ({ id, text, time }));
  }

  /**
   * Queue: while the chat's task runs, the message waits and is sent as the next turn when the
   * task ends (after anything queued before it). With nothing running it is sent at once.
   */
  async enqueue(chatId: string, text: string, context?: TabInfo, extras: SendExtras = {}): Promise<{ runId: string; message: ChatMessage } | { queued: QueuedMessage }> {
    if (!this.runs.has(chatId) && !this.queues.get(chatId)?.length) return this.send(chatId, text, context, extras);
    if (!this.deps.chats.get(chatId)) throw new AppError(`no chat ${chatId}`, 404);
    checkNotEmpty(text, extras);
    if (text.length > MAX_MESSAGE) throw new AppError("The message is too long (50,000 characters at most)");
    const waiting = this.queues.get(chatId) ?? [];
    if (waiting.length >= MAX_QUEUED) throw new AppError(`At most ${MAX_QUEUED} messages can wait in one chat`, 409);
    const item: Waiting = { id: crypto.randomUUID(), text, time: new Date().toISOString(), ...(context ? { context } : {}), extras };
    this.setQueue(chatId, [...waiting, item]);
    // A run that ended while this was being queued would not pick it up on its own.
    if (!this.runs.has(chatId)) void this.drain(chatId);
    return { queued: { id: item.id, text, time: item.time } };
  }

  /**
   * Steer: stop the task where it is (its steps so far stay in the chat) and send this message
   * now, as the next turn. Queued messages still follow it.
   */
  async steer(chatId: string, text: string, context?: TabInfo, extras: SendExtras = {}): Promise<{ runId: string; message: ChatMessage }> {
    if (!this.deps.chats.get(chatId)) throw new AppError(`no chat ${chatId}`, 404);
    checkNotEmpty(text, extras);
    const run = this.runs.get(chatId);
    if (run) {
      this.steering.add(chatId);
      try {
        run.controller.abort();
        run.pending?.resolve(false);
        await this.idleFor(chatId);
      } finally {
        this.steering.delete(chatId);
      }
    }
    return this.send(chatId, text, context, extras);
  }

  /** Sends a queued message now, steering the task with it. */
  async steerQueued(chatId: string, queuedId: string): Promise<{ runId: string; message: ChatMessage }> {
    const item = this.takeQueued(chatId, queuedId);
    if (!item) throw new AppError("That message is no longer waiting", 404);
    return this.steer(chatId, item.text, item.context, item.extras);
  }

  /** Takes a message out of the queue; false when it was not waiting. */
  unqueue(chatId: string, queuedId: string): boolean {
    return this.takeQueued(chatId, queuedId) !== undefined;
  }

  private takeQueued(chatId: string, queuedId: string): Waiting | undefined {
    const waiting = this.queues.get(chatId) ?? [];
    const item = waiting.find((w) => w.id === queuedId);
    if (item) this.setQueue(chatId, waiting.filter((w) => w.id !== queuedId));
    return item;
  }

  private setQueue(chatId: string, waiting: readonly Waiting[]): void {
    if (waiting.length) this.queues.set(chatId, waiting);
    else this.queues.delete(chatId);
    this.deps.emit({ type: "run.queue", chatId, queued: this.queued(chatId) });
  }

  /** After a run ends: sends the next queued message, unless a steer is about to send its own. */
  private async drain(chatId: string): Promise<void> {
    if (this.runs.has(chatId) || this.steering.has(chatId)) return;
    const [next, ...rest] = this.queues.get(chatId) ?? [];
    if (!next) return;
    this.setQueue(chatId, rest);
    try {
      await this.send(chatId, next.text, next.context, next.extras);
    } catch {
      // The chat is gone, or a run started meanwhile: put it back if the chat still exists.
      if (this.deps.chats.get(chatId) && !this.runs.has(chatId)) return this.drain(chatId);
      if (this.deps.chats.get(chatId)) this.setQueue(chatId, [next, ...(this.queues.get(chatId) ?? [])]);
    }
  }

  /**
   * The user's answer to an approval card. False when the card is not waiting any more. `login` is
   * what they typed into a sign-in card that asked for one; `always` also allows the card's site
   * from now on, when the card offered that; `text` is the card's text as they changed it.
   */
  decide(approvalId: string, approved: boolean, login?: TypedLogin, always = false, text?: string): boolean {
    const held = [...this.held.values()].find((p) => p.card.id === approvalId);
    const run = held ? undefined : [...this.runs.values()].find((r) => r.pending?.card.id === approvalId);
    const card = held?.card ?? run?.pending?.card;
    if (!card) return false;
    // The login goes to the sign_in call that asked, before it is let go; never into the chat.
    if (approved && login && card.login) rememberTypedLogin(card.login.loginKey, login);
    if (approved && text !== undefined && card.editable && run?.pending?.request) rememberEdit(run.pending.request, text);
    // The rule is for later steps; this one is answered either way, so a failed save loses only the rule.
    if (approved && always && card.alwaysSite) void this.deps.allowSite?.(card.alwaysSite).catch(() => undefined);
    if (held) held.resolve(approved);
    else run!.pending!.resolve(approved);
    return true;
  }

  /**
   * Stop. Messages waiting behind the task are not sent; their text comes back in `unsent` so the
   * composer can offer it again.
   */
  cancel(chatId: string): boolean {
    return this.stop(chatId).stopped;
  }

  stop(chatId: string): { stopped: boolean; unsent: string[] } {
    const unsent = (this.queues.get(chatId) ?? []).map((w) => w.text);
    if (unsent.length) this.setQueue(chatId, []);
    return { stopped: this.abort(chatId) || unsent.length > 0, unsent };
  }

  private abort(chatId: string): boolean {
    // An outside agent's listed work: Stop closes the list now (the agent itself isn't Perch's to stop).
    const observed = this.runs.get(chatId);
    if (observed?.observed) {
      clearTimeout(observed.quiet);
      void this.endObserved(observed);
      return true;
    }
    // Stop on a chat that only holds a card declines the card.
    const held = this.held.get(chatId);
    if (held && !this.runs.has(chatId)) {
      held.resolve(false);
      return true;
    }
    const run = this.runs.get(chatId);
    if (!run || run.controller.signal.aborted) return false;
    run.controller.abort();
    run.pending?.resolve(false);
    return true;
  }

  /** Resolves when this chat's run, if one is going, has finished. Other chats' runs do not count. */
  async idleFor(chatId: string): Promise<void> {
    while (this.runs.has(chatId)) await this.runs.get(chatId)!.done;
  }

  /** Resolves when every run that is going now has finished. */
  async idle(): Promise<void> {
    while (this.runs.size) await Promise.all([...this.runs.values()].map((r) => r.done));
  }

  private approve(run: Run) {
    return async (request: ApprovalRequest): Promise<boolean> => {
      if (run.controller.signal.aborted) return false;
      // The user said not to submit: that step is left for them, without a card.
      if (run.holdBack && request.kind !== "read" && FINAL_STEP.test(`${request.target?.name ?? ""} ${request.summary}`)) {
        const label = `Left "${request.target?.name || "the final step"}" for you`;
        addStep(run, { label });
        this.deps.emit({ type: "run.step", chatId: run.chatId, runId: run.runId, label });
        return false;
      }
      const key = settledKey(request);
      if (key && run.settled?.has(key)) return true;
      const label = await secondLook(this.deps.checkAction, { asks: run.asks ?? [], ...(run.replyTo ? { replyTo: run.replyTo } : {}) }, request, run.controller.signal);
      if (run.controller.signal.aborted) return false;
      if (label) this.noteStep(run, label);
      const approved = label !== null || (await this.askUser(run, request));
      if (approved && key) run.settled = new Set(run.settled).add(key);
      return approved;
    };
  }

  /** Lists a step Guard let through without a card, and why. */
  private noteStep(run: Run, label: string): void {
    addStep(run, { label });
    run.transcript?.record({ kind: "approval", label, approved: true });
    this.deps.emit({ type: "run.step", chatId: run.chatId, runId: run.runId, label });
  }

  /** Guard's second look (guard-gate.ts) for work outside a chat's own run: the step line when it may go ahead, else null. */
  look(asked: Asked, request: ApprovalRequest, signal: AbortSignal): Promise<string | null> {
    return secondLook(this.deps.checkAction, asked, request, signal);
  }

  /** Shows the approval card and waits for the user's answer. */
  private askUser(run: Run, request: ApprovalRequest): Promise<boolean> {
    const card = describeApproval(request, { id: crypto.randomUUID(), chatId: run.chatId, runId: run.runId });
    const asked = Date.now();
    return new Promise<boolean>((resolve) => {
      run.pending = {
        card,
        request,
        resolve: (approved) => {
          if (run.pending?.card.id !== card.id) return;
          run.pending = null;
          run.waitedMs = (run.waitedMs ?? 0) + Date.now() - asked;
          run.transcript?.record({ kind: "approval", label: card.title, approved });
          this.deps.emit({ type: "run.approval.resolved", chatId: run.chatId, runId: run.runId, approvalId: card.id, approved });
          this.announce(run.chatId);
          resolve(approved);
        },
      };
      this.deps.emit({ type: "run.approval", chatId: run.chatId, runId: run.runId, card });
      this.announce(run.chatId);
    });
  }

  /** A transcript writer for the chat; none when the store is missing or refuses the id. */
  private openTranscript(chatId: string): TranscriptWriter | undefined {
    try {
      return this.deps.transcripts?.(chatId);
    } catch {
      return undefined;
    }
  }

  private async drive(run: Run, task: string, settings: ChatSettings, tab?: TabInfo, ask?: string, files: { name: string; path: string }[] = []): Promise<void> {
    let final: string | undefined;
    let error: string | undefined;
    const started = Date.now();
    try {
      const incognito = this.deps.chats.get(run.chatId)?.incognito === true;
      const transcript = incognito ? undefined : this.openTranscript(run.chatId);
      run.transcript = transcript;
      transcript?.record({ kind: "run", runId: run.runId, task: clipMiddle(task), model: settings.model, mode: settings.mode, effort: settings.effort });
      const schedule = (at: Date, text: string, preapproved: boolean) => this.scheduler.add(run.chatId, at, text, preapproved);
      const events = this.deps.runner({ task, ...(ask !== undefined ? { ask } : {}), ...(files.length ? { files } : {}), schedule, settings, approve: this.approve(run), signal: run.controller.signal, chatId: run.chatId, ...(tab ? { tab } : {}), ...(incognito ? { incognito } : {}), ...(transcript ? { transcript } : {}) });
      for await (const event of events) {
        if (event.type === "step") transcript?.record({ kind: "step", label: event.label, ...(event.detail ? { detail: event.detail } : {}) });
        else if (event.type === "step_output") transcript?.record({ kind: "output", output: event.output });
        if (event.type === "text") {
          run.text += event.delta;
          if (event.delta) this.deps.emit({ type: "run.text", chatId: run.chatId, runId: run.runId, delta: event.delta });
        } else if (event.type === "step") {
          const step: Step = { label: event.label, ...(event.detail ? { detail: event.detail } : {}) };
          addStep(run, step);
          this.deps.emit({ type: "run.step", chatId: run.chatId, runId: run.runId, label: step.label, ...(step.detail ? { detail: step.detail } : {}) });
        } else if (event.type === "step_output") {
          const last = run.steps.at(-1);
          if (last && event.output) {
            run.steps = [...run.steps.slice(0, -1), { ...last, output: event.output }];
            this.deps.emit({ type: "run.step.output", chatId: run.chatId, runId: run.runId, output: event.output });
          }
        } else if (event.type === "final") {
          final = event.text;
        } else if (event.type === "error") {
          error = event.message;
        }
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      // The stack is for the transcript only; the chat shows the message.
      run.transcript?.record({ kind: "output", output: clipMiddle(e instanceof Error ? (e.stack ?? e.message) : String(e)) });
    }
    const outcome = run.controller.signal.aborted ? "cancelled" : error !== undefined ? "error" : "final";
    run.transcript?.record({ kind: "end", outcome, text: clipMiddle(error ?? final ?? run.text), ms: Date.now() - started });
    try {
      await this.finish(run, final, error);
    } finally {
      this.runs.delete(run.chatId);
      this.announce(run.chatId);
      void this.drain(run.chatId);
    }
  }

  private async finish(run: Run, final: string | undefined, error: string | undefined): Promise<void> {
    const stopped = run.controller.signal.aborted;
    // A new chat's first reply starts with the agent's `Title:` line (transcript.ts TITLE_FORMAT).
    const firstReply = this.deps.chats.get(run.chatId)?.messages.length === 1;
    const titled = firstReply ? takeTitleLine(final ?? run.text.trim()) : { title: null, text: final ?? run.text.trim() };
    const parsed = parseArtifactBlocks(titled.text);
    const ids: string[] = [];
    let text = parsed.text;
    for (const [i, block] of parsed.blocks.entries()) {
      try {
        const record = await this.deps.artifacts.save({ chatId: run.chatId, ...block });
        ids.push(record.id);
        text = text.replace(`[[artifact:#${i}]]`, `[[artifact:${record.id}]]`);
        this.deps.emit({ type: "artifact.saved", chatId: run.chatId, artifact: this.artifactMeta(record) });
      } catch (e) {
        text = text.replace(`[[artifact:#${i}]]`, () => `(The artifact "${block.title}" could not be saved: ${(e as Error).message}.)`);
      }
    }
    for (const match of [...text.matchAll(FILE_MARKER)]) {
      const path = match[1]!;
      const file = handedFile(path);
      if ("error" in file) {
        // A function, so a "$&" in a name is kept as written rather than read as a pattern.
        text = text.replace(match[0], () => `(The file ${basename(path)} could not be attached: ${file.error}.)`);
        continue;
      }
      try {
        const record = await this.deps.artifacts.save({ chatId: run.chatId, kind: "file", ...file });
        ids.push(record.id);
        text = text.replace(match[0], `[[artifact:${record.id}]]`);
        this.deps.emit({ type: "artifact.saved", chatId: run.chatId, artifact: this.artifactMeta(record) });
      } catch (e) {
        text = text.replace(match[0], () => `(The file ${file.title} could not be attached: ${(e as Error).message}.)`);
      }
    }
    const message: ChatMessage = {
      id: crypto.randomUUID(),
      role: "assistant",
      text,
      time: new Date().toISOString(),
      ...(run.steps.length ? { steps: run.steps } : {}),
      // An outside agent's list ends after a quiet spell, so its length says nothing about the work.
      ...(run.observed ? {} : { seconds: Math.max(0, Math.round((Date.now() - Date.parse(run.startedAt) - (run.waitedMs ?? 0)) / 1000)) }),
      ...(ids.length ? { artifacts: ids } : {}),
      ...(stopped ? { stopped: true } : error ? { error } : {}),
    };
    const updated = await this.deps.chats.update(run.chatId, (c) => ({ ...c, messages: [...c.messages, message] }));
    this.deps.emit({ type: "run.finished", chatId: run.chatId, runId: run.runId, message });
    if (titled.title) await this.rename(updated, titled.title);
    else if (!stopped && !error && text.trim()) this.nameAfterFirstReply(updated, text);
  }

  /**
   * After the first reply, the fast model names the chat. The first-message title stays when the
   * user renamed the chat meanwhile, the chat is private, or the model can't help.
   */
  private nameAfterFirstReply(chat: Chat, reply: string): void {
    const ask = chat.messages[0];
    if (!this.deps.nameChat || chat.incognito || chat.messages.length !== 2 || ask?.role !== "user") return;
    const provisional = provisionalTitle(ask.text);
    if (chat.title !== provisional) return;
    const naming = this.deps
      .nameChat(ask.text, reply)
      .then(async (title) => {
        if (!title || title === provisional) return;
        const current = this.deps.chats.get(chat.id);
        if (!current || current.title !== provisional) return;
        await this.deps.chats.update(chat.id, (c) => (c.title === provisional ? { ...c, title } : c));
        this.announce(chat.id);
      })
      .catch(() => undefined);
    this.naming.add(naming);
    void naming.finally(() => this.naming.delete(naming));
  }

  /** Gives a chat the agent's title, unless the user renamed it from its first-message title meanwhile. */
  private async rename(chat: Chat, title: string): Promise<void> {
    const ask = chat.messages[0];
    if (!ask || ask.role !== "user") return;
    const provisional = provisionalTitle(ask.text);
    if (chat.title !== provisional || title === provisional) return;
    await this.deps.chats.update(chat.id, (c) => (c.title === provisional ? { ...c, title } : c));
    this.announce(chat.id);
  }

  /** Resolves once chats being named have their names, for tests and shutdown. */
  async named(): Promise<void> {
    await Promise.all([...this.naming]);
  }

  /** Tells every page an artifact changed (a new version or a new name), or is gone. */
  announceArtifact(record: ArtifactRecord): void {
    this.deps.emit({ type: "artifact.saved", chatId: record.chatId, artifact: this.artifactMeta(record) });
  }

  announceArtifactRemoved(chatId: string, artifactId: string): void {
    this.deps.emit({ type: "artifact.removed", chatId, artifactId });
  }

  /** Tells every page that a chat is gone. */
  announceRemoved(chatId: string): void {
    this.deps.emit({ type: "chat.removed", chatId });
  }

  /** Tells every page a chat's title, status or binding changed. */
  announce(chatId: string): void {
    const run = this.runs.get(chatId);
    const card = run?.pending?.card ?? this.held.get(chatId)?.card ?? null;
    // A card held with no run of the chat's own is always an outside agent's.
    const outside = run ? Boolean(run.observed || run.outside) : this.held.has(chatId);
    this.deps.onStatus?.(chatId, this.status(chatId), card, outside);
    const chat = this.deps.chats.get(chatId);
    if (chat) this.deps.emit({ type: "chat.updated", chat: this.summary(chat) });
  }
}

/** A tab as kept in chat history: the browser's target id is only good for this run. */
function withoutTarget(tab: TabInfo): TabInfo {
  const { targetId: _, ...rest } = tab;
  return rest;
}
