/**
 * `perch repl`: a persistent JavaScript session over the browser, in the shape of Aside's REPL.
 * It keeps a QuickJS context per agent session (script.ts), so top-level `const`s, `let`s,
 * functions and classes stay from one run to the next, and adds a Playwright-style `page` with
 * `openTab`, `listBrowserTabs`, `attachBrowserTab` and `snapshot(page)` returning `{ tree, diff }`.
 * Every action is one of Perch's tools, checked, approved and audited as usual.
 */

import { LIMITS, ScriptVm, type ScriptLimits } from "./script";
import type { ToolCall } from "../models/types";
import type { ToolResult } from "./tools";

/** The REPL's own globals, written in the sandbox on top of the script functions. */
const REPL_PRELUDE = String.raw`
let __current = null;
const __pages = new Map();
const __snaps = new Map();
globalThis.page = undefined;

const __json = (text) => { try { return JSON.parse(text); } catch { return text; } };

/** Parses the tabs tool's lines: "* <id> <title> · <url> (yours)". */
async function listBrowserTabs() {
  const text = await __tool("tabs", {});
  return text.split("\n").map((line) => /^(\*)?\s*([0-9A-Fa-f]{16,})\s+(.*) · (\S+)(?:\s+\(([^)]*)\))?\s*$/.exec(line.trim()))
    .filter(Boolean)
    .map((m) => ({ targetId: m[2], title: m[3], url: m[4], owner: m[5] ?? "", current: m[1] === "*" }));
}

function __page(id) {
  if (__pages.has(id)) return __pages.get(id);
  const focus = async () => {
    if (__current !== id) {
      await __tool("switch_tab", { id });
      __current = id;
    }
  };
  const act = (name, args) => async () => (await focus(), __tool(name, args));
  const locator = (ref) => {
    if (!/^(?:f\d+)?e\d+$/.test(String(ref))) throw new Error("locator() takes a ref from snapshot(), like e12");
    return {
      click: () => act("click", { ref })(),
      fill: (text) => act("type", { ref, text: String(text) })(),
      type: (text) => act("type", { ref, text: String(text) })(),
      press: async (key) => (await act("click", { ref })(), __tool("press", { key })),
      selectOption: (value) => act("select", { ref, value: String(value) })(),
      hover: () => act("hover", { ref })(),
      scrollIntoViewIfNeeded: () => act("scroll", { ref })(),
      check: () => act("click", { ref })(),
    };
  };
  const p = {
    targetId: id,
    goto: async (url) => (await focus(), __tool("navigate", { url: String(url) }), null),
    goBack: async () => (await focus(), __tool("back", {}), null),
    reload: async () => (await focus(), __tool("navigate", { url: await p.url() }), null),
    url: async () => (await focus(), __json(await __tool("repl", { code: "return location.href" }))),
    title: async () => (await focus(), __json(await __tool("repl", { code: "return document.title" }))),
    content: async () => (await focus(), __json(await __tool("repl", { code: "return document.documentElement.outerHTML" }))),
    evaluate: async (fn, arg) => {
      await focus();
      const code = typeof fn === "function" ? "return (" + fn.toString() + ")(" + JSON.stringify(arg ?? null) + ")" : /\breturn\b/.test(String(fn)) ? String(fn) : "return (" + String(fn) + ")";
      return __json(await __tool("repl", { code }));
    },
    locator,
    keyboard: {
      press: async (key) => (await focus(), __tool("press", { key: String(key) })),
      type: async (text) => (await focus(), __tool("type_text", { text: String(text) })),
    },
    mouse: { wheel: async (_dx, dy) => (await focus(), __tool("scroll", { dy: Number(dy) || 0 })) },
    waitForTimeout: (ms) => sleep((Number(ms) || 0) / 1000),
    waitForText: async (text, seconds) => (await focus(), __tool("wait_for", { text: String(text), ...(seconds ? { timeout_s: seconds } : {}) })),
    screenshot: async (opts = {}) => (await focus(), __tool("screenshot", { ...(opts.annotated ? { annotated: true } : {}) })),
    pdf: async (opts = {}) => (await focus(), __tool("save_pdf", { ...(opts.name ? { name: String(opts.name) } : {}) })),
    close: async () => closeTab(p),
  };
  __pages.set(id, p);
  return p;
}

/** Reads the page as text; supports { interactive, full, selector, ref } and returns { tree, diff }. */
globalThis.snapshot = async function snapshot(p = globalThis.page, options = {}) {
  if (!p || !p.targetId) throw new Error("No page yet: openTab(url) or attachBrowserTab(id) first");
  if (__current !== p.targetId) {
    await __tool("switch_tab", { id: p.targetId });
    __current = p.targetId;
  }
  const snapArgs = {
    ...(options.full ? { full: true } : {}),
    ...(options.interactive ? { interactive: true } : {}),
    ...(options.selector ? { selector: String(options.selector) } : {}),
    ...(options.ref ? { ref: String(options.ref) } : {}),
  };
  const tree = await __tool("snapshot", snapArgs);
  const before = __snaps.get(p.targetId);
  if (!options.interactive && !options.selector && !options.ref) __snaps.set(p.targetId, tree);
  let diff = "";
  if (before === undefined) diff = "(first snapshot of this tab)";
  else if (before === tree) diff = "(no change)";
  else {
    const old = new Set(before.split("\n"));
    const now = new Set(tree.split("\n"));
    diff = [...tree.split("\n").filter((l) => !old.has(l)).map((l) => "+ " + l), ...before.split("\n").filter((l) => !now.has(l)).map((l) => "- " + l)].join("\n");
  }
  return { tree, diff, toString: () => tree };
};

globalThis.annotatedScreenshot = async function annotatedScreenshot(p = globalThis.page) {
  if (!p || !p.targetId) throw new Error("No page yet: openTab(url) or attachBrowserTab(id) first");
  return p.screenshot({ annotated: true });
};

/** Inspects horizontal overflow, overflowing containers, and empty SVGs on the page (Aside Dec 18 parity). */
globalThis.checkLayout = async function checkLayout(p = globalThis.page) {
  if (!p || !p.targetId) throw new Error("No page yet: openTab(url) or attachBrowserTab(id) first");
  return p.evaluate(() => {
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const horizontalOverflow = document.documentElement.scrollWidth > vw + 1;
    const overflowing = [];
    for (const el of document.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.right > vw + 2 && overflowing.length < 10) {
        overflowing.push({ tag: el.tagName.toLowerCase(), id: el.id || undefined, class: (el.className || "").toString().slice(0, 60), right: Math.round(r.right), vw });
      }
    }
    const emptySvgs = [...document.querySelectorAll("svg")].filter((s) => { const r = s.getBoundingClientRect(); return (r.width === 0 || r.height === 0) && s.children.length === 0; }).length;
    return { viewportWidth: vw, scrollWidth: document.documentElement.scrollWidth, horizontalOverflow, overflowing, emptySvgs };
  });
};

globalThis.subProfiles = {
  create: async (name, note) => __json(await __tool("sub_profile", { op: "create", name: String(name), ...(note ? { note: String(note) } : {}) })),
  list: async () => __json(await __tool("sub_profile", { op: "list" })),
  note: async (name, text) => __json(await __tool("sub_profile", { op: "note", name: String(name), note: String(text) })),
  close: async (name) => __tool("sub_profile", { op: "close", name: String(name) }),
};

globalThis.tabs = [];

async function openTab(url, options = {}) {
  await __tool("open_tab", { url: String(url), ...(options.subProfile ? { sub_profile: String(options.subProfile) } : {}) });
  const current = (await listBrowserTabs()).find((t) => t.current);
  if (!current) throw new Error("The new tab did not open");
  __current = current.targetId;
  const p = __page(current.targetId);
  if (!globalThis.tabs.includes(p)) globalThis.tabs = [...globalThis.tabs, p];
  globalThis.page = p;
  return p;
}

async function attachBrowserTab(targetId) {
  await __tool("switch_tab", { id: String(targetId) });
  __current = String(targetId);
  const p = __page(String(targetId));
  if (!globalThis.tabs.includes(p)) globalThis.tabs = [...globalThis.tabs, p];
  globalThis.page = p;
  return p;
}

async function attachActiveBrowserTab() {
  const open = await listBrowserTabs();
  const active = open.find((t) => t.current) ?? open[0];
  if (!active) throw new Error("No open browser tab to attach");
  return attachBrowserTab(active.targetId);
}

/** Reuses an open tab with the exact URL, or opens a new background tab (Aside Dec 18 parity). */
async function openOrAttachTab(url, options = {}) {
  const target = String(url);
  const open = await listBrowserTabs();
  const match = open.find((t) => t.url === target);
  if (match) return attachBrowserTab(match.targetId);
  return openTab(target, options);
}

async function focusTab(tab = globalThis.page) {
  if (!tab || !tab.targetId) throw new Error("No tab to focus");
  await __tool("switch_tab", { id: tab.targetId });
  __current = tab.targetId;
  globalThis.page = tab;
  return tab;
}

const getTabByTargetId = (id) => __pages.get(String(id));

async function closeTab(tab = globalThis.page) {
  if (!tab || !tab.targetId) throw new Error("No tab to close");
  await __tool("close_tab", { id: tab.targetId });
  __pages.delete(tab.targetId);
  __snaps.delete(tab.targetId);
  globalThis.tabs = globalThis.tabs.filter((t) => t.targetId !== tab.targetId);
  if (globalThis.page?.targetId === tab.targetId) globalThis.page = globalThis.tabs.at(-1);
  if (__current === tab.targetId) __current = globalThis.page?.targetId ?? null;
}
`;

/** How long an unused REPL keeps its variables. */
const IDLE_MS = 30 * 60_000;
/** A REPL run may do more than one script tool call. */
export const REPL_LIMITS: ScriptLimits = { ...LIMITS, calls: 100, memory: 64 * 1024 * 1024 };

type Entry = { vm: Promise<ScriptVm>; timer: ReturnType<typeof setTimeout>; runs: Promise<unknown> };

/** One REPL per agent session, freed after half an hour unused or when the session ends. */
export class ReplSessions {
  private readonly repls = new Map<string, Entry>();
  private n = 0;

  constructor(private readonly idleMs = IDLE_MS) {}

  /** Runs `code` in the session's REPL; runs of one session wait for each other. */
  run(key: string, code: string, call: (c: ToolCall) => Promise<ToolResult>): Promise<ToolResult> {
    const entry = this.repls.get(key) ?? this.open(key);
    clearTimeout(entry.timer);
    entry.timer = this.expire(key);
    const id = `repl.${++this.n}`;
    const result = entry.runs.then(async () => (await entry.vm).run(code, call, id, true));
    entry.runs = result.catch(() => undefined);
    return result;
  }

  reset(key: string): boolean {
    const entry = this.repls.get(key);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.repls.delete(key);
    void entry.vm.then((vm) => vm.dispose(), () => undefined);
    return true;
  }

  close(): void {
    for (const key of [...this.repls.keys()]) this.reset(key);
  }

  private open(key: string): Entry {
    const entry: Entry = { vm: ScriptVm.create(REPL_LIMITS, REPL_PRELUDE), timer: this.expire(key), runs: Promise.resolve() };
    this.repls.set(key, entry);
    return entry;
  }

  private expire(key: string): ReturnType<typeof setTimeout> {
    const t = setTimeout(() => this.reset(key), this.idleMs);
    t.unref?.();
    return t;
  }
}
