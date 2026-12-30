import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { AuditLog } from "../src/agent/audit";
import type { CallPolicy } from "../src/agent/session";
import type { Browser } from "../src/browser/browser";
import { SessionManager, type SessionInfo } from "../src/daemon/sessions";
import { setup, tempProfile } from "./helpers";

let env: Awaited<ReturnType<typeof setup>>;
const scratch = tempProfile();
const sessionsFile = join(scratch.dir, "run", "sessions.json");
const groups: { ids: string[]; label: string }[] = [];
let manager: SessionManager;

beforeAll(async () => {
  env = await setup();
  manager = new SessionManager({
    browser: async () => env.browser as Browser,
    sessionsFile,
    groups: { apply: async (ids, label) => void groups.push({ ids, label }) },
  });
});
afterAll(async () => {
  await manager.closeAll();
  await env.teardown();
  scratch.cleanup();
});

const policy = (client: string): CallPolicy => ({ mode: "guard", audit: new AuditLog(join(scratch.dir, "audit.jsonl")), client, approve: async () => false });
const info = (client: string, session: string, agent: string, title: string): SessionInfo => ({ client, session, agent, title, persistent: true, onEnd: "close" });

test("each session works in its own tabs, labelled by agent and title", async () => {
  const claude = manager.open(info("claude-code", "s1", "Claude Code", "Fix login"));
  const codex = manager.open(info("codex", "s2", "Codex", "Docs"));
  expect(claude.label).toBe("Claude Code · Fix login");

  const a = await manager.call(claude, { id: "1", name: "navigate", args: { url: env.site.url("/mail.html") } }, policy("claude-code/s1"));
  expect(a.isError).toBeFalsy();
  const b = await manager.call(codex, { id: "2", name: "open_tab", args: { url: env.site.url("/form.html") } }, policy("codex/s2"));
  expect(b.isError).toBeFalsy();
  expect(groups.map((g) => g.label)).toEqual(expect.arrayContaining(["Claude Code · Fix login", "Codex · Docs"]));

  const listing = (await manager.call(claude, { id: "3", name: "tabs", args: {} }, policy("claude-code/s1"))).content;
  expect(listing).toMatch(/^\* [A-F0-9]{32} .*mail\.html/m);
  expect(listing).toContain("Codex · Docs");

  const codexTab = manager.get("codex", "s2")!.tabIds()[0]!;
  const refused = await manager.call(claude, { id: "4", name: "switch_tab", args: { id: codexTab } }, policy("claude-code/s1"));
  expect(refused).toEqual({ content: `That tab belongs to "Codex · Docs". Open your own with open_tab.`, isError: true });

  const file = JSON.parse(readFileSync(sessionsFile, "utf8"));
  expect(file.sessions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ client: "claude-code", session: "s1", label: "Claude Code · Fix login", tabs: 1, asleep: false }),
      expect.objectContaining({ client: "codex", session: "s2", tabs: 1 }),
    ]),
  );
  expect(JSON.stringify(file)).not.toContain("mail.html");
  expect(statSync(sessionsFile).mode & 0o777).toBe(0o600);

  // Unchanged tool calls (like snapshot or tabs) do not rewrite sessions.json.
  const beforeRaw = readFileSync(sessionsFile, "utf8");
  await Bun.sleep(15);
  await manager.call(claude, { id: "4b", name: "snapshot", args: {} }, policy("claude-code/s1"));
  expect(readFileSync(sessionsFile, "utf8")).toBe(beforeRaw);
}, 30_000);

test("a user's tab is borrowed by one session at a time and released at the end", async () => {
  const user = await env.browser.newTab(env.site.url("/news.html"));
  const claude = manager.get("claude-code", "s1")!;
  const codex = manager.get("codex", "s2")!;
  const taken = await manager.call(codex, { id: "5", name: "switch_tab", args: { id: user.id } }, policy("codex/s2"));
  expect(taken.isError).toBeFalsy();
  const blocked = await manager.call(claude, { id: "6", name: "switch_tab", args: { id: user.id } }, policy("claude-code/s1"));
  expect(blocked.content).toBe(`That tab belongs to "Codex · Docs". Open your own with open_tab.`);

  const codexOwn = codex.tabIds().filter((id) => id !== user.id);
  await manager.end(codex, "close");
  expect(manager.get("codex", "s2")).toBeUndefined();
  const open = (await env.browser.tabs()).map((t) => t.id);
  expect(open).toContain(user.id);
  for (const id of codexOwn) expect(open).not.toContain(id);
  const now = await manager.call(claude, { id: "7", name: "switch_tab", args: { id: user.id } }, policy("claude-code/s1"));
  expect(now.isError).toBeFalsy();
}, 30_000);

test("a session that ends asleep keeps its tabs and wakes on the next call", async () => {
  const claude = manager.get("claude-code", "s1")!;
  const own = claude.tabIds();
  await manager.end(claude, "sleep");
  expect(manager.list().find((s) => s.session === "s1")).toMatchObject({ asleep: true });
  const open = (await env.browser.tabs()).map((t) => t.id);
  for (const id of own) expect(open).toContain(id);

  const again = manager.open(info("claude-code", "s1", "Claude Code", "Fix login"));
  const r = await manager.call(again, { id: "8", name: "navigate", args: { url: env.site.url("/form.html") } }, policy("claude-code/s1"));
  expect(r.isError).toBeFalsy();
  expect(manager.list().find((s) => s.session === "s1")).toMatchObject({ asleep: false });
}, 30_000);

test("an ended persistent session is closed after its grace period unless it comes back", async () => {
  const s = manager.open({ ...info("grok", "g1", "Grok", "x"), onEnd: "close" });
  await manager.call(s, { id: "9", name: "open_tab", args: { url: env.site.url("/mail.html") } }, policy("grok/g1"));
  const tab = s.tabIds()[0]!;
  manager.scheduleEnd(s, 50);
  manager.open(info("grok", "g1", "Grok", "x"));
  await Bun.sleep(120);
  expect(manager.get("grok", "g1")).toBeDefined();
  manager.scheduleEnd(s, 50);
  await Bun.sleep(400);
  expect(manager.get("grok", "g1")).toBeUndefined();
  expect((await env.browser.tabs()).map((t) => t.id)).not.toContain(tab);
}, 30_000);

test("two calls that start a session's context at once share one", async () => {
  const s = manager.open(info("claude-code", "race", "Claude Code", "Race"));
  const [a, b] = await Promise.all([manager.lend(s), manager.lend(s)]);
  expect(a.ctx).toBe(b.ctx);
  expect(s.ctx).toBe(a.ctx);
  await manager.end(s, "close");
});

/** A manager whose sessions count as left idle after `closeIdleMs`. */
const idleManager = (closeIdleMs: number, idleSleepMs = 60_000) =>
  new SessionManager({ browser: async () => env.browser as Browser, sessionsFile: join(scratch.dir, "idle", "sessions.json"), closeIdleMs, idleSleepMs });
const openIds = async () => (await env.browser.tabs()).map((t) => t.id);
const until = async (done: () => Promise<boolean>) => {
  for (let i = 0; i < 100 && !(await done()); i++) await Bun.sleep(50);
  expect(await done()).toBe(true);
};

test("tabs an agent forgot close after a while idle, and it is told so when it comes back", async () => {
  const m = idleManager(500);
  try {
    const s = m.open(info("claude-code", "idle", "Claude Code", "Idle"));
    await m.call(s, { id: "1", name: "open_tab", args: { url: env.site.url("/mail.html") } }, policy("claude-code/idle"));
    const [forgotten] = s.tabIds();
    await until(async () => !(await openIds()).includes(forgotten!));
    expect(m.get("claude-code", "idle")).toBe(s);
    const back = await m.call(s, { id: "2", name: "tabs", args: {} }, policy("claude-code/idle"));
    expect(back.content).toContain("closed 1 tab");
    expect((await m.call(s, { id: "3", name: "tabs", args: {} }, policy("claude-code/idle"))).content).not.toContain("closed 1 tab");
  } finally {
    await m.closeAll();
  }
}, 30_000);

test("kept, shown and borrowed tabs, and a session put to sleep on purpose, outlast the idle limit", async () => {
  const user = await env.browser.newTab(env.site.url("/news.html"));
  const m = idleManager(1500);
  const realShown = env.browser.tabsInUserWindows;
  try {
    const s = m.open(info("codex", "keep", "Codex", "Keep"));
    const p = policy("codex/keep");
    for (const page of ["/mail.html", "/form.html", "/shop.html"]) await m.call(s, { id: page, name: "open_tab", args: { url: env.site.url(page) } }, p);
    const [forgotten, kept, shown] = s.tabIds() as [string, string, string];
    s.ctx!.kept.add(kept);
    env.browser.tabsInUserWindows = async () => new Set([shown]);
    await m.call(s, { id: "b", name: "switch_tab", args: { id: user.id } }, p);
    const slept = m.open(info("grok", "sleep", "Grok", "Sleep"));
    await m.call(slept, { id: "s", name: "open_tab", args: { url: env.site.url("/mail.html") } }, policy("grok/sleep"));
    const [sleeping] = slept.tabIds() as [string];
    await m.end(slept, "sleep");
    // Handing the user's tab back never makes the kept page current, where the next page would replace it.
    await m.giveBack(s);
    expect(s.ctx!.tab?.id).not.toBe(kept);
    await until(async () => !(await openIds()).includes(forgotten));
    await Bun.sleep(1600);
    expect(await openIds()).toEqual(expect.arrayContaining([kept, shown, user.id, sleeping]));
  } finally {
    env.browser.tabsInUserWindows = realShown;
    await m.closeAll();
    await user.close();
  }
}, 30_000);

test("tabs stay open while a call or a chat's run is still working", async () => {
  const m = idleManager(300);
  try {
    const s = m.open(info("codex", "busy", "Codex", "Busy"));
    await m.call(s, { id: "1", name: "open_tab", args: { url: env.site.url("/mail.html") } }, policy("codex/busy"));
    const [tab] = s.tabIds() as [string];
    await m.call(s, { id: "2", name: "wait_for", args: { seconds: 2 } }, policy("codex/busy"));
    expect(await openIds()).toContain(tab);
    await m.lend(s);
    await Bun.sleep(1000);
    expect(await openIds()).toContain(tab);
    await m.giveBack(s);
    await until(async () => !(await openIds()).includes(tab));
  } finally {
    await m.closeAll();
  }
}, 30_000);

test("a terminal session's sleeping tabs close too", async () => {
  const m = idleManager(900, 200);
  try {
    const s = m.open({ ...info("cli", "term", "Terminal", "Term"), persistent: false });
    await m.call(s, { id: "1", name: "open_tab", args: { url: env.site.url("/mail.html") } }, policy("cli/term"));
    const [tab] = s.tabIds() as [string];
    await until(async () => s.asleep);
    await until(async () => !(await openIds()).includes(tab));
  } finally {
    await m.closeAll();
  }
}, 30_000);

test("a chat that ends leaves the tabs it kept for the user, then ends when they are gone", async () => {
  const s = manager.open(info("perch-sidebar", "chat-1", "Perch", "Sidebar"));
  for (const page of ["/mail.html", "/form.html"]) await manager.call(s, { id: page, name: "open_tab", args: { url: env.site.url(page) } }, policy("sidebar"));
  const [forgotten, kept] = s.tabIds() as [string, string];
  s.ctx!.kept.add(kept);
  manager.scheduleEnd(s, 100, { keepTabs: true });
  await until(async () => !(await openIds()).includes(forgotten));
  expect(await openIds()).toContain(kept);
  expect(manager.get("perch-sidebar", "chat-1")).toBe(s);
  await env.browser.conn.send("Target.closeTarget", { targetId: kept });
  await until(async () => manager.get("perch-sidebar", "chat-1") === undefined);
}, 30_000);
