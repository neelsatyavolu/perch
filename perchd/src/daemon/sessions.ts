/**
 * Agent sessions for outside clients. Each session works in its own tabs, grouped as
 * "<agent> · <title>" so the user sees which agent owns which tabs. A tab belongs to one
 * session at a time; a user's tab a session switches to is borrowed until the session ends.
 */

import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { callTool, type CallPolicy } from "../agent/session";
import { attachBorrowed, closeOwned, newToolContext, releaseBorrowed, type ToolContext, type ToolResult } from "../agent/tools";
import type { Browser } from "../browser/browser";
import type { ToolCall } from "../models/types";
import { groupLabel, type OnEnd } from "./protocol";

export type SessionInfo = { client: string; session: string; agent: string; title: string; persistent: boolean; onEnd: OnEnd };
export type SessionSummary = { client: string; session: string; agent: string; title: string; label: string; tabs: number; asleep: boolean; lastUsed: string };

/** Draws a tab group in the browser. Perch's patches add `Perch.setTabGroup` (plan 3b). */
export type TabGroups = { apply(targetIds: string[], label: string): Promise<void> };

export class AgentSession {
  ctx: ToolContext | null = null;
  borrowed = new Set<string>();
  asleep = false;
  /** Put to sleep by the user or client rather than for being idle: its tabs wait for them. */
  parked = false;
  /** Calls running now, which may wait a long time for an approval. */
  running = 0;
  /** Perch's own agent loop has the tabs (lend) until giveBack. */
  lent = false;
  /** Tabs closed for being left idle, until the agent is told. */
  closedIdle = 0;
  /** Open connections working in this session. */
  connections = 0;
  lastUsed = Date.now();
  endTimer: ReturnType<typeof setTimeout> | null = null;
  queue: Promise<unknown> = Promise.resolve();

  constructor(readonly info: SessionInfo) {}

  get key(): string {
    return `${this.info.client}/${this.info.session}`;
  }

  get label(): string {
    return groupLabel(this.info.agent, this.info.title);
  }

  /** Open tabs this session made, then tabs it borrowed. */
  tabIds(): string[] {
    const own = (this.ctx?.owned ?? []).filter((t) => !t.closed).map((t) => t.id);
    return [...new Set([...own, ...this.borrowed])];
  }
}

export type ManagerOptions = {
  browser: () => Promise<Browser>;
  sessionsFile: string;
  groups?: TabGroups;
  /** Sessions kept between CLI commands sleep after this long unused. */
  idleSleepMs?: number;
  /** Tabs an agent left open close after this long without a call in their session. */
  closeIdleMs?: number;
};

const CLOSE_IDLE_MS = 30 * 60_000;

const NOT_YOURS = (label: string) => `That tab belongs to "${label}". Open your own with open_tab.`;

export class SessionManager {
  private sessions = new Map<string, AgentSession>();
  private readonly idleTimer: ReturnType<typeof setInterval>;
  private lastWrittenSessionsJson: string | null = null;

  constructor(private readonly opts: ManagerOptions) {
    const idle = opts.idleSleepMs ?? 2 * 60_000;
    const closeIdle = opts.closeIdleMs ?? CLOSE_IDLE_MS;
    // A tab that fails to freeze or close must not take perchd down with an unhandled rejection.
    this.idleTimer = setInterval(() => {
      void this.sleepIdle(idle).catch(() => undefined);
      this.closeIdle(closeIdle);
    }, Math.min(idle, closeIdle, 30_000));
    this.idleTimer.unref?.();
    // A file left by a perchd that crashed lists sessions that are gone; start from none.
    this.writeFile(true);
  }

  /** Gets or starts a session; reopening one cancels a pending end and keeps its tabs. */
  open(info: SessionInfo): AgentSession {
    const key = `${info.client}/${info.session}`;
    const existing = this.sessions.get(key);
    if (existing) {
      if (existing.endTimer) clearTimeout(existing.endTimer);
      existing.endTimer = null;
      return existing;
    }
    const session = new AgentSession(info);
    this.sessions = new Map(this.sessions).set(key, session);
    this.writeFile();
    return session;
  }

  get(client: string, session: string): AgentSession | undefined {
    return this.sessions.get(`${client}/${session}`);
  }

  /** Sessions worth showing: persistent ones, and terminal sessions that have tabs. */
  list(): SessionSummary[] {
    return [...this.sessions.values()].filter((s) => s.info.persistent || s.tabIds().length > 0).map((s) => ({
      client: s.info.client,
      session: s.info.session,
      agent: s.info.agent,
      title: s.info.title,
      label: s.label,
      tabs: s.tabIds().length,
      asleep: s.asleep,
      lastUsed: new Date(s.lastUsed).toISOString(),
    }));
  }

  /** The session that owns or borrowed a tab. */
  owner(tabId: string): AgentSession | undefined {
    return [...this.sessions.values()].find((s) => s.tabIds().includes(tabId));
  }

  /** Runs one tool call in a session, one at a time per session, under the client's policy. */
  call(session: AgentSession, call: ToolCall, policy: CallPolicy): Promise<ToolResult> {
    const run = session.queue.then(() => this.run(session, call, policy));
    session.queue = run.catch(() => undefined);
    return run;
  }

  private async run(session: AgentSession, call: ToolCall, policy: CallPolicy): Promise<ToolResult> {
    session.running++;
    try {
      const result = await this.runCall(session, call, policy);
      const closed = session.closedIdle;
      if (!closed) return result;
      session.closedIdle = 0;
      return { ...result, content: `Perch closed ${closed} tab${closed === 1 ? "" : "s"} you had left idle. Open the pages you need again.\n\n${result.content}` };
    } finally {
      session.running--;
      session.lastUsed = Date.now();
    }
  }

  private async runCall(session: AgentSession, call: ToolCall, policy: CallPolicy): Promise<ToolResult> {
    session.lastUsed = Date.now();
    const ctx = await this.context(session);
    if (session.asleep) await this.wake(session);
    if (call.name === "switch_tab" && typeof call.args.id === "string") {
      const owner = this.owner(call.args.id);
      if (owner && owner !== session) return { content: NOT_YOURS(owner.label), isError: true };
    }
    const before = new Set(session.tabIds());
    const result = await callTool(ctx, policy, call);
    const added = session.tabIds().filter((id) => !before.has(id));
    if (added.length) await this.group(session, added);
    this.writeFile();
    return result;
  }

  /**
   * Starts a session in the user's own tab, as a sidebar task on the tab the user is looking at:
   * the session borrows the tab until it ends, and acts on it without opening a copy. Fails when
   * another session has the tab.
   */
  async borrow(session: AgentSession, targetId: string): Promise<void> {
    const owner = this.owner(targetId);
    if (owner && owner !== session) throw new Error(NOT_YOURS(owner.label));
    // Reserved before any await, so a second session sees the tab as taken.
    if (!owner) session.borrowed.add(targetId);
    try {
      const ctx = await this.context(session);
      const known = ctx.owned.find((t) => t.id === targetId && !t.closed);
      ctx.tab = known ?? (await attachBorrowed(ctx, targetId));
      await ctx.browser.claim(targetId);
    } catch (error) {
      session.borrowed.delete(targetId);
      throw error;
    }
    this.writeFile();
  }

  /** Every open tab, marked with the session that owns it. */
  async tabs(session?: AgentSession): Promise<string> {
    const browser = await this.opts.browser();
    const current = session?.ctx?.tab?.id;
    const lines = (await browser.tabs()).map((t) => {
      const owner = this.owner(t.id);
      const whose = !owner ? "the user's" : owner === session ? "yours" : `${owner.label}, not yours`;
      return `${t.id === current ? "* " : "  "}${t.id} ${t.title || "(untitled)"} · ${t.url} (${whose})`;
    });
    return lines.join("\n");
  }

  /** Brings a session's current tab forward. Returns the tab id. */
  async focus(session: AgentSession): Promise<string> {
    const browser = await this.opts.browser();
    const ids = session.tabIds();
    const id = session.ctx?.tab && !session.ctx.tab.closed ? session.ctx.tab.id : ids[ids.length - 1];
    if (!id) throw new Error(`"${session.label}" has no open tabs`);
    if (session.asleep) await this.wake(session);
    // An agent tab lives in Perch's hidden window, which never shows: it moves into the user's
    // window first (as picking it from the Agent Tabs button does), then comes forward there.
    if (browser.agentTabs) await browser.conn.send("Perch.showAgentTab", { targetId: id }).catch(() => undefined);
    await browser.conn.send("Target.activateTarget", { targetId: id });
    return id;
  }

  /**
   * Ends a session after `ms` unless it is opened again first (an MCP client restarting). With
   * `keepTabs` (a chat between turns), tabs left for the user stay, and the session ends once
   * they are gone.
   */
  scheduleEnd(session: AgentSession, ms: number, opts: { keepTabs?: boolean } = {}): void {
    if (session.endTimer) clearTimeout(session.endTimer);
    const finish = async () => {
      if (opts.keepTabs) {
        const timer = session.endTimer;
        // Opened again, or ended, meanwhile: its tabs are in use, or gone.
        await this.closeLeftovers(session, () => session.endTimer === timer);
        if (session.endTimer !== timer) return;
        if (session.tabIds().length) return this.scheduleEnd(session, ms, opts);
      }
      await this.end(session, session.info.onEnd);
    };
    session.endTimer = setTimeout(() => void finish().catch(() => undefined), ms);
  }

  /** Close: the session's own tabs close and it is forgotten. Sleep: its tabs freeze and stay listed. */
  async end(session: AgentSession, how: OnEnd = session.info.onEnd): Promise<void> {
    if (session.endTimer) clearTimeout(session.endTimer);
    session.endTimer = null;
    await this.giveBack(session);
    if (how === "sleep") {
      session.parked = true;
      await this.sleep(session);
    } else {
      await session.ctx?.close().catch(() => undefined);
      const next = new Map(this.sessions);
      next.delete(session.key);
      this.sessions = next;
    }
    this.writeFile();
  }

  /** Hands the user's borrowed tabs back while the session keeps its own (a chat between turns). */
  async giveBack(session: AgentSession): Promise<void> {
    const released = [...session.borrowed];
    session.borrowed = new Set();
    if (session.lent) session.lastUsed = Date.now();
    session.lent = false;
    // A released borrowed tab is the user's again: the session stops acting on it and listening
    // to it, and the browser stops holding it drawing.
    const ctx = session.ctx;
    if (ctx) {
      await releaseBorrowed(ctx, released);
      await Promise.all(released.map((id) => ctx.browser.release(id)));
      if (ctx.tab && !ctx.owned.includes(ctx.tab)) ctx.tab = ctx.owned.filter((t) => !t.closed && !ctx.kept.has(t.id)).at(-1) ?? null;
    }
  }

  /** Closes every session of a client, as after a revoke. */
  async endClient(client: string): Promise<void> {
    await Promise.all([...this.sessions.values()].filter((s) => s.info.client === client).map((s) => this.end(s, "close")));
  }

  async closeAll(): Promise<void> {
    clearInterval(this.idleTimer);
    await Promise.all([...this.sessions.values()].map((s) => this.end(s, "close")));
  }

  /** Drops every session without touching tabs, after the browser went away. */
  forgetAll(): void {
    for (const s of this.sessions.values()) if (s.endTimer) clearTimeout(s.endTimer);
    this.sessions = new Map();
    this.writeFile();
  }

  /**
   * Lends a session's tabs to Perch's own agent loop (a chat on a model it calls directly): the
   * context to work in, and `sync`, which groups tabs it opened and records them.
   */
  async lend(session: AgentSession): Promise<{ ctx: ToolContext; sync: () => Promise<void> }> {
    session.lent = true;
    const ctx = await this.context(session);
    if (session.asleep) await this.wake(session);
    const grouped = new Set(session.tabIds());
    return {
      ctx,
      sync: async () => {
        session.lastUsed = Date.now();
        const added = session.tabIds().filter((id) => !grouped.has(id));
        if (!added.length) return;
        added.forEach((id) => grouped.add(id));
        await this.group(session, added);
        this.writeFile();
      },
    };
  }

  /** Contexts being made, so two calls at once (a borrow and a lend) share one rather than leak one. */
  private readonly making = new WeakMap<AgentSession, Promise<ToolContext>>();

  private async context(session: AgentSession): Promise<ToolContext> {
    if (session.ctx) return session.ctx;
    let making = this.making.get(session);
    if (!making) {
      making = this.opts
        .browser()
        .then(newToolContext)
        .then((ctx) => {
          // Format tab lists with ownership in one CDP call (no second `browser.tabs()` pass).
          ctx.listTabs = () => this.tabs(session);
          // Enforce tab ownership and track borrowed tabs even when `switch_tab` runs inside `batch` or `script`.
          ctx.claimTab = async (id: string) => {
            const owner = this.owner(id);
            if (owner && owner !== session) return { error: NOT_YOURS(owner.label) };
            if (owner === session || ctx.owned.some((t) => t.id === id && !t.closed)) return null;
            // Reserved before any await so another session sees it as taken.
            session.borrowed.add(id);
            return {
              commit: () => ctx.browser.claim(id),
              rollback: () => void session.borrowed.delete(id),
            };
          };
          return ctx;
        })
        .finally(() => this.making.delete(session));
      this.making.set(session, making);
    }
    session.ctx ??= await making;
    return session.ctx;
  }

  private async group(session: AgentSession, ids: string[]): Promise<void> {
    await this.opts.groups?.apply(ids, session.label).catch(() => undefined);
  }

  private async wake(session: AgentSession): Promise<void> {
    await this.freeze(session, false);
    session.asleep = false;
    session.parked = false;
    this.writeFile();
  }

  private async sleep(session: AgentSession): Promise<void> {
    await this.freeze(session, true);
    session.asleep = true;
  }

  private async freeze(session: AgentSession, frozen: boolean): Promise<void> {
    const tabs = (session.ctx?.owned ?? []).filter((t) => !t.closed);
    const browser = session.ctx?.browser;
    await Promise.all(
      tabs.map(async (t) => {
        if (frozen) {
          await browser?.setRendering(t.id, false).catch(() => undefined);
          await t.send("Page.setWebLifecycleState", { state: "frozen" }).catch(() => undefined);
        } else {
          await t.send("Page.setWebLifecycleState", { state: "active" }).catch(() => undefined);
          await browser?.setRendering(t.id, true).catch(() => undefined);
        }
      }),
    );
  }

  private async sleepIdle(idleMs: number): Promise<void> {
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (!s.info.persistent && !s.asleep && !s.running && !s.lent && now - s.lastUsed > idleMs && s.tabIds().length) {
        await this.giveBack(s);
        await this.sleep(s);
        this.writeFile();
      }
    }
  }

  /** Closes the tabs of sessions with no call for `ms`: agents forget, and their tabs would pile up. */
  private closeIdle(ms: number): void {
    const idle = (s: AgentSession) => !s.running && !s.lent && !s.parked && Date.now() - s.lastUsed > ms;
    for (const s of this.sessions.values()) {
      if (!idle(s) || !s.ctx?.owned.some((t) => !t.closed)) continue;
      // In the session's queue, so no call works in a tab while it closes.
      s.queue = s.queue.then(() => this.closeLeftovers(s, () => idle(s))).catch(() => undefined);
    }
  }

  /** Closes a session's own tabs, except those left for the user or in the user's own window. */
  private async closeLeftovers(session: AgentSession, still: () => boolean = () => true): Promise<void> {
    const ctx = session.ctx;
    if (!ctx) return;
    const shown = await ctx.browser.tabsInUserWindows();
    const leaves = ctx.owned.some((t) => !t.closed && !ctx.kept.has(t.id) && !shown.has(t.id));
    if (!leaves || !still()) return;
    const { closed } = await closeOwned(ctx, shown);
    session.closedIdle += closed;
    this.writeFile();
  }

  /**
   * What agterm and agmux read for their browser marks: counts only, no pages. `pid` is this
   * perchd, so a reader can ignore a file whose perchd is no longer running.
   */
  private writeFile(force = false): void {
    const file = this.opts.sessionsFile;
    try {
      const sessions = this.list().map(({ lastUsed: _, ...s }) => s);
      const encoded = JSON.stringify(sessions);
      if (!force && encoded === this.lastWrittenSessionsJson) return;
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp-${process.pid}`;
      writeFileSync(tmp, `${JSON.stringify({ version: 1, pid: process.pid, updated: new Date().toISOString(), sessions }, null, 2)}\n`, { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
      this.lastWrittenSessionsJson = encoded;
    } catch {
      // The indicator file is a convenience; a failed write never fails a tool call.
    }
  }
}

/** Tab groups through Perch's CDP domain; in a browser without it, labels stay in perchd. */
export function cdpTabGroups(browser: () => Promise<Browser>): TabGroups {
  let supported = true;
  return {
    async apply(targetIds, label) {
      if (!supported) return;
      const b = await browser();
      // Agent tabs live in Perch's hidden agent window, listed under Agent Tabs: no groups.
      if (b.agentTabs) return;
      await b.conn.send("Perch.setTabGroup", { targetIds, title: label }).catch(() => {
        supported = false;
      });
    },
  };
}
