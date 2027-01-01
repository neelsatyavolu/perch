/** Runs the model's tool calls against the browser. Errors come back as text; nothing throws. */

import { withoutPasskeys } from "../browser/no-passkeys";
import { cachedDocument, cacheDocument, documentText, fetchDocument, forgetDocuments, freeName, makeZip, part } from "./documents";
import { pdfPages, pdfSection } from "../page/pdf";
import { FILL_TOOLS, runFillTool, type FillSites, type PasswordManager } from "./fill-tools";
import { pageOf, readLocalDocument } from "./local-document";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Browser } from "../browser/browser";
import { SubProfileManager } from "../browser/subprofiles";
import { PageTimeoutError, STOPPED_RESPONDING, Tab } from "../browser/tab";
import { formValues } from "./approval-facts";
import { botBlockAdvisory, detectBotBlock } from "./bot-detect";
import { discoverWebMcp, formatWebMcpNote, type WebMcpTool } from "../page/webmcp";
import { redactSecrets } from "../models/http";
import { appTool } from "../apps/index";
import type { ToolCall } from "../models/types";
import { find, foundText } from "../page/find";
import { foldRepeats } from "../page/repeats";
import { back, click, describeRef, drag, hover, press, scroll, select, type, upload, waitFor, type ActionResult } from "../page/actions";
import { openPage } from "../page/navigation";
import { refsFor } from "../page/refs";
import { repl } from "../page/repl";
import { formatNetwork } from "./network";
import { clickAt, hoverAt, screenshot } from "../page/screenshot";
import { recentLayout } from "../page/layout";
import { snapshot } from "../page/snapshot";
import { FOCUS_IS_RICH, insertText } from "../page/typing";
import type { Target } from "./permissions";
import { SECRET_FILE } from "./page-facts";
import { changeNotes, snapshotDiff } from "./changes";
import { TOOL_SPECS, validate } from "./tool-specs";

export { TOOL_SPECS };

/** `image` is base64; `imageType` its media type when not JPEG (an attached PNG screenshot). */
export type ToolResult = { content: string; image?: string; imageType?: string; isError?: boolean; done?: boolean };
export type ToolContext = {
  browser: Browser;
  tab: Tab | null;
  owned: Tab[];
  /** Ids of owned tabs left open for the user (close_tab's keep): only closing one by id, or the session ending, closes it. */
  kept: Set<string>;
  /** The user's tabs this context attached to. They are detached, never closed, when let go. */
  borrowedTabs: Tab[];
  /**
   * The tab the user is looking at while their chat runs, until the agent has once been stopped from
   * leaving it for another site: smaller models miss the instruction to look things up in a tab of their own.
   */
  userPage?: string;
  lastSnapshot: WeakMap<Tab, string>;
  shotScale: number;
  /** The chat's own folder: write_file saves here, and it is removed when the chat ends. */
  workDir: string;
  /** Sites where the user let the agent sign in (fill-tools.ts); a shared default when unset. */
  fillSites?: FillSites;
  /** Where sign_in and fill_code look when Perch has nothing saved (1Password); the app's choice when unset. */
  passwordManager?: () => Promise<PasswordManager | null>;
  /** Set while a script runs: its typing and editing keys answer without reading the page back (edited). */
  quiet?: boolean;
  /** Set on intermediate actions inside a batch: runs settleLight() and skips throwing away intermediate snapshots. */
  batching?: boolean;
  /** Sites the user keeps the agent off, for reads that follow redirects outside a tab. */
  blocked?: (host: string) => boolean;
  /** Isolated multi-account cookie jars (Aside 2.0 sub-profiles). */
  subProfiles?: SubProfileManager;
  /** Optional session-aware tab lister (avoids duplicate `browser.tabs()` CDP calls in SessionManager). */
  listTabs?: () => Promise<string>;
  /** Optional session ownership check/borrow hook for `switch_tab` (enforced even inside `batch`/`script`). */
  claimTab?: (id: string) => Promise<{ error: string } | { commit(): Promise<void>; rollback(): void } | null>;
  close(): Promise<void>;
};

const SCREENSHOT_WIDTH = 1440;
const REPL_LIMIT = 20_000;
const MAX_WAIT_S = 60;

export async function newToolContext(browser: Browser): Promise<ToolContext> {
  const subProfiles = new SubProfileManager(browser);
  const ctx: ToolContext = {
    browser,
    tab: null,
    owned: [],
    kept: new Set(),
    borrowedTabs: [],
    lastSnapshot: new WeakMap(),
    shotScale: 1,
    workDir: mkdtempSync(join(tmpdir(), "perch-chat-")),
    subProfiles,
    close: async () => {
      await Promise.all([...ctx.owned.map((t) => t.close()), ...ctx.borrowedTabs.map((t) => t.detach()), subProfiles.closeAll()]);
      rmSync(ctx.workDir, { recursive: true, force: true });
      forgetDocuments(ctx.workDir);
    },
  };
  return ctx;
}

async function currentTab(ctx: ToolContext): Promise<Tab> {
  if (ctx.tab && !ctx.tab.closed) return ctx.tab;
  ctx.tab = await ctx.browser.newTab();
  ctx.owned.push(ctx.tab);
  return ctx.tab;
}

/**
 * Closes the tabs the agent opened, except ones kept for the user and ones in `shown` (the user
 * has them in their own window). Returns how many closed and which stay. The agent is left on no
 * tab of its own, so its next page never replaces a kept one.
 */
export async function closeOwned(ctx: ToolContext, shown: ReadonlySet<string>): Promise<{ closed: number; left: Tab[] }> {
  const open = ctx.owned.filter((t) => !t.closed);
  const left = open.filter((t) => ctx.kept.has(t.id) || shown.has(t.id));
  const closing = open.filter((t) => !left.includes(t));
  ctx.owned = left;
  if (ctx.tab && !ctx.borrowedTabs.includes(ctx.tab)) ctx.tab = null;
  await Promise.all(closing.map((t) => t.close()));
  return { closed: closing.length, left };
}

/** From this many open tabs of its own, the agent is told to clear up. */
const MANY_TABS = 6;

/** A reminder for an agent piling up tabs, after a call that opened one; "" while it has few. */
export function tabsReminder(ctx: ToolContext): string {
  const open = ctx.owned.filter((t) => !t.closed && !ctx.kept.has(t.id)).length;
  return open < MANY_TABS ? "" : `You have ${open} tabs open. Close the ones you are done with (close_tab with an id), and look at the next page with navigate in a tab you already have.`;
}

/** close_tab with all: the agent is done, and keeps only the pages the user still needs. */
async function closeAllTabs(ctx: ToolContext, keep: string[]): Promise<ToolResult> {
  const ids = keep.map((id) => (id === "current" ? (ctx.tab?.id ?? id) : id));
  const known = new Set([...ctx.owned, ...ctx.borrowedTabs].filter((t) => !t.closed).map((t) => t.id));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length) return { content: `Nothing was closed: no tab of yours has the id ${unknown.join(", ")}. The tabs tool lists the ids.`, isError: true };
  const shown = await ctx.browser.tabsInUserWindows();
  ids.forEach((id) => ctx.kept.add(id));
  const { closed, left } = await closeOwned(ctx, shown);
  const count = `closed ${closed} tab${closed === 1 ? "" : "s"}`;
  return { content: left.length ? `${count}; left open for the user: ${left.map((t) => t.id).join(", ")}. To work in one again, use switch_tab.` : count };
}

/** Adds https:// to bare hosts; anything with another scheme is left for checkCall to refuse. */
function normalizeUrl(url: string): string {
  const trimmed = url.trim();
  return /^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^(localhost|[a-z0-9-]+(\.[a-z0-9-]+)+):\d+(\/|$)/i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

const WEB_URL = /^https?:\/\//i;
const REF = /^e\d{1,7}$/;

/**
 * Problems with a call that mean it must not run: schema errors, malformed refs, and URLs that
 * are not web pages. javascript: and data: run script with no approval, and file: reads local
 * files into the model's context, so the agent only opens http and https (and about:blank).
 */
export function checkCall(call: ToolCall): string | null {
  const problem = validate(call.name, call.args);
  if (problem) return problem;
  const app = appTool(call.name);
  if (app) return app.check(call.args);
  const ref = call.args.ref;
  if (typeof ref === "string" && !REF.test(ref)) return `ref "${ref}" is not a valid ref; refs look like e12`;
  if (call.name === "drag") {
    const { to, dx, dy } = call.args;
    if (typeof to === "string" && !REF.test(to)) return `ref "${to}" is not a valid ref; refs look like e12`;
    if (to === undefined && dx === undefined && dy === undefined) return "give to (a ref to drop on) or dx and dy (pixels to move)";
  }
  if (call.name === "hover" && ref === undefined && (call.args.x === undefined || call.args.y === undefined)) return "give ref (an element) or x and y (screenshot pixels)";
  if (call.name === "navigate" || call.name === "open_tab") {
    const url = normalizeUrl(String(call.args.url));
    if (/^file:/i.test(url)) return `Perch's agent only opens http and https pages. Files on this Mac can't be opened by address: ask the user to attach the file, or its folder, with + in the chat, then read it with read_attachment`;
    if (url !== "about:blank" && !WEB_URL.test(url)) return "Perch's agent only opens http and https pages";
  }
  return null;
}

async function page(ctx: ToolContext, tab: Tab, opts: boolean | { full?: boolean; interactive?: boolean; selector?: string; ref?: string; diff?: boolean } = false): Promise<string> {
  const o = typeof opts === "boolean" ? { full: opts } : opts;
  const full = Boolean(o.full);
  const scoped = Boolean(o.interactive || o.selector || o.ref);
  const snap = await snapshot(tab, { full, interactive: o.interactive, selector: o.selector, ref: o.ref });
  const previous = ctx.lastSnapshot.get(tab);
  if (!scoped) ctx.lastSnapshot.set(tab, snap.text);
  const [title, url] =
    snap.url !== undefined && snap.title !== undefined
      ? [snap.title, snap.url]
      : await Promise.all([tab.title().catch(() => ""), tab.url().catch(() => "")]);
  if (url) shownUrl.set(tab, url);
  if (o.diff && previous !== undefined) {
    return `Page: ${title} (${url})\n${snapshotDiff(previous, snap.text)}`;
  }
  // A PDF's viewer shows only its toolbar to the snapshot: add the document's own text.
  const pdf = !scoped && /^https?:|^file:/.test(url) ? await pdfPages(tab, url).catch(() => null) : null;
  // A full or scoped snapshot shows everything; otherwise menus repeated from the last one take one line.
  return `Page: ${title} (${url})\n${full || scoped ? snap.text : foldRepeats(snap.text, previous)}${pdf ? pdfSection(pdf, full) : ""}`;
}

/** Actions after which an unchanged page is worth pointing out: the click or choice did nothing visible. */
const EXPECT_CHANGE = new Set(["click", "select", "press", "click_at", "drag", "submit"]);
/** Actions that can send a form, so a refused form is worth explaining. */
const SENDS = new Set(["click", "press", "click_at", "submit"]);
/** Lightweight probe window for delayed navigations/mutations (e.g. click handlers using setTimeout). */
const RECHECK_PROBE_MS = 200;
/**
 * Editing keys (Backspace, arrows, Tab, a letter, Meta+A): they change a field, not the page, and
 * open nothing, so there is no popup to look for and no second look at an unchanged page.
 */
const EDIT_KEY = /^((Shift|Control|Alt|Meta)\+)*(Backspace|Delete|Arrow(Left|Right|Up|Down)|Home|End|Tab|[A-Za-z0-9])$/;
export const UNCHANGED =
  "The page looks the same as before this action. If you expected a change (a filter, a menu, a new page), it did not take effect: check, or try another way.";
/** For a click on something the page text cannot show, where "looks the same" would be a guess. */
export const CANT_TELL =
  "Perch can't tell whether this changed anything: it landed on a canvas, video or embedded frame, which the page text does not show. Take a screenshot to check.";

/** Whether a point is on a canvas, video or plugin, or in a frame the page cannot look into. */
const OPAQUE_AT_JS = (x: number, y: number) => `(() => {
  let doc = document, px = ${x}, py = ${y};
  for (let depth = 0; depth < 10; depth++) {
    const el = doc.elementFromPoint(px, py);
    if (!el) return false;
    if (/^(CANVAS|VIDEO|EMBED|OBJECT)$/.test(el.tagName)) return true;
    if (el.tagName !== 'IFRAME') return false;
    let inner = null;
    try { inner = el.contentDocument; } catch {}
    if (!inner) return true;
    const r = el.getBoundingClientRect(); px -= r.left + el.clientLeft; py -= r.top + el.clientTop; doc = inner;
  }
  return false;
})()`;

/**
 * Fields the browser refused to send, after a Submit that did nothing. Chromium focuses the first
 * invalid field and shows its message in a bubble, which is not part of the page or its snapshot.
 */
const INVALID_FIELDS_JS = `(() => {
  let a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  if (!a || !a.form || !a.validity || a.validity.valid) return [];
  const name = (el) => ((el.labels && el.labels[0] && el.labels[0].innerText) || el.getAttribute('aria-label') || el.placeholder || el.name || el.type || '').trim().slice(0, 60);
  return [...a.form.elements].filter((el) => el.willValidate && el.validity && !el.validity.valid).slice(0, 5).map((el) => name(el) + ': ' + el.validationMessage);
})()`;

/** `unseen`: the action hit something the snapshot cannot show (OPAQUE_AT_JS), so no change proves nothing. */
async function withPage(ctx: ToolContext, tab: Tab, result: ActionResult, action = "", unseen = false): Promise<ToolResult> {
  if (!result.ok) {
    if (result.error === STOPPED_RESPONDING && tab === ctx.tab) {
      const recovered = await replaceIfFrozen(ctx, tab);
      if (recovered) return recovered;
    }
    const notes = [result.error, ...tab.takeDialogNotes()].join("\n");
    // A gone ref means the page changed under the model: show it the page now, saving a step.
    // A dropdown that opened something other than a list also shows what it opened.
    if (/^ref e\d+ is gone|^opened | to open its picker: /.test(result.error)) return { content: `${notes}. The page now:\n\n${await page(ctx, tab)}`, isError: true };
    return { content: notes, isError: true };
  }
  // Intermediate actions inside a batch skip full settle + snapshot (the final action snapshots once).
  if (ctx.batching) {
    await tab.settleLight();
    if (SENDS.has(action)) {
      const popup = await followPopup(ctx, tab);
      if (popup) return { content: `${[result.note, ...tab.takeDialogNotes()].join("\n")}\n${popup}` };
    }
    return { content: [result.note, ...tab.takeDialogNotes()].filter(Boolean).join("\n") || "done" };
  }
  // Scroll and hover use settleLight(); clicks already waited for any file picker.
  if (action === "scroll" || action === "hover") await tab.settleLight();
  else await tab.settle(action === "click");
  const popup = SENDS.has(action) ? await followPopup(ctx, tab) : null;
  if (popup) return { content: `${[result.note, ...tab.takeDialogNotes()].join("\n")}\n${popup}` };
  const before = ctx.lastSnapshot.get(tab);
  const beforeUrl = shownUrl.get(tab);
  const watch = EXPECT_CHANGE.has(action) && before !== undefined && !focusClicks.has(tab);
  let view = await page(ctx, tab);
  const snapLoads = tab.documentLoads;
  let sameUrl = shownUrl.get(tab) === beforeUrl;
  let reloaded = tab.documentLoads > (loadsAtStart.get(tab) ?? tab.documentLoads);
  const compare = () => {
    sameUrl = shownUrl.get(tab) === beforeUrl;
    reloaded = tab.documentLoads > (loadsAtStart.get(tab) ?? tab.documentLoads);
    return changeNotes({ before: before ?? "", after: ctx.lastSnapshot.get(tab) ?? "", sameUrl, reloaded });
  };
  let change = watch ? compare() : { unchanged: false, text: "" };
  // In a script (ctx.quiet) the second look is skipped: a cell committed with Enter changes little
  // and would wait every time, and the script checks the page itself when it matters.
  if (change.unchanged && !unseen && !ctx.quiet) {
    // Watch briefly for delayed navigations, fetches, or DOM mutations; only re-settle & re-snapshot when activity occurs.
    const active = await tab.waitForLateActivity(RECHECK_PROBE_MS, snapLoads, actionStarted.get(tab) ?? Date.now());
    if (active) {
      await tab.settle(true);
      view = await page(ctx, tab);
      change = compare();
    }
  }
  const notes = [result.note, ...(change.unchanged ? [unseen ? CANT_TELL : UNCHANGED] : change.text ? [change.text] : [])];
  if (change.small) {
    const invalid = SENDS.has(action) ? await tab.evaluate<string[]>(INVALID_FIELDS_JS).catch(() => []) : [];
    if (invalid.length) notes.push(`The browser did not send the form: these fields are not valid (its message bubble is not in the snapshot): ${invalid.join("; ")}`);
    const errors = tab.takePageErrors();
    if (errors.length) notes.push(`The page's own script failed during this action: ${errors.join("; ")}. The site may be broken here: try another way (another button, Enter in a field, or another page).`);
  }
  notes.push(...tab.takeDialogNotes());
  const after = ctx.lastSnapshot.get(tab) ?? "";
  if (!sameUrl) {
    const cached = recentLayout(tab);
    const [landedTitle, landedUrl] = cached ? [cached.title, cached.url] : await Promise.all([tab.title().catch(() => ""), tab.url().catch(() => "")]);
    const docReq = tab.requestLog().findLast((r) => r.type === "Document");
    const block = detectBotBlock({ url: landedUrl, title: landedTitle, snapshot: after, status: docReq?.status });
    if (block) notes.push(botBlockAdvisory(block));
  }
  // On medium/large same-URL pages where an in-page action changed a small fraction, send a compact diff
  // instead of repeating thousands of unchanged tokens (unchanged refs remain valid).
  if (before && before.length >= 2_500 && sameUrl && !reloaded && !change.unchanged && action !== "scroll") {
    const diff = snapshotDiff(before, after);
    if (diff !== "(no change)" && diff.length < after.length * 0.35) {
      const header = view.split("\n", 1)[0] ?? "";
      view = `${header}\n[diff since last snapshot — unchanged refs still valid; call snapshot() for full page]\n${diff}`;
    }
  }
  return { content: `${notes.join("\n")}\n\n${view}` };
}

/**
 * Typing or an editing key changes a field, not the page. Inside a script or intermediate batch
 * action, it answers with its note at once instead of waiting for full settle and snapshotting.
 */
async function edited(ctx: ToolContext, tab: Tab, result: ActionResult, action: string): Promise<ToolResult> {
  if (!result.ok || (!ctx.quiet && !ctx.batching)) return withPage(ctx, tab, result, action);
  if (ctx.batching && !ctx.quiet) await tab.settleLight();
  return { content: [result.note, ...tab.takeDialogNotes()].filter(Boolean).join("\n") || "done" };
}

/** Chromium's answers to an address that is a download, or an error with no page. */
const NOT_A_PAGE = /net::ERR_(ABORTED|HTTP_RESPONSE_CODE_FAILURE|INVALID_RESPONSE)/;

/**
 * Opens a page and returns openPage's note. An address that turns out to be a file (an export, a
 * JSON feed) can't be shown as a page, so its text comes back instead, as read_document gives it.
 */
export async function openOrRead(ctx: ToolContext, tab: Tab, url: string): Promise<string | ToolResult> {
  try {
    return await openPage(tab, normalizeUrl(url));
  } catch (error) {
    if (!(error instanceof Error) || !NOT_A_PAGE.test(error.message)) throw error;
    const read = await readDocument(ctx, normalizeUrl(url), 0).catch((e: Error) => e);
    if (!(read instanceof Error)) return { ...read, content: `This address is a file, not a page, so nothing opened. Read with read_document instead: ${read.content}` };
    return { content: `${url} did not open as a page: it is a download, or the site answered with an error. read_document could not read it either: ${read.message}. If it is a download, the downloads tool lists it.`, isError: true };
  }
}

async function readDocument(ctx: ToolContext, url: string, from: number, page?: number): Promise<ToolResult> {
  let doc = cachedDocument(ctx.workDir, url);
  if (!doc || !existsSync(doc.path)) {
    const tab = await currentTab(ctx);
    const cookies = async (u: string) =>
      (await tab.send<{ cookies: { name: string; value: string }[] }>("Network.getCookies", { urls: [u] })).cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const { userAgent } = await ctx.browser.conn.send<{ userAgent: string }>("Browser.getVersion");
    const fetched = await fetchDocument(url, cookies, userAgent, { blocked: ctx.blocked });
    const path = freeName(ctx.workDir, fetched.name);
    writeFileSync(path, fetched.bytes);
    const text = await documentText(fetched.bytes, fetched.name, fetched.type).catch((e: Error) => e);
    doc = { path, text };
    cacheDocument(ctx.workDir, url, doc);
  }
  if (page !== undefined) return pageOf(doc.path, page);
  if (doc.text instanceof Error) return { content: `Saved the file as ${doc.path}, but couldn't read its text: ${doc.text.message}.` };
  return { content: `${basename(doc.path)}, saved as ${doc.path}:\n\n${part(doc.text, from)}` };
}

/** When each tab's current action started, to tell its own new tabs from older ones. */
const actionStarted = new WeakMap<Tab, number>();
/** Tabs whose current action is a click into a text field, which needn't change the page. */
const focusClicks = new WeakSet<Tab>();
/** How many documents each tab had loaded when its current action started, to tell a reload. */
const loadsAtStart = new WeakMap<Tab, number>();

/** A tab the action opened (a link with target=_blank, window.open) becomes the current tab. */
async function followPopup(ctx: ToolContext, tab: Tab): Promise<string | null> {
  const since = actionStarted.get(tab) ?? Date.now();
  const id = ctx.browser.openedBy(tab.id, since).at(-1) ?? (await ctx.browser.internalOpenedSince(since));
  if (!id) return null;
  const popup = await Tab.attach(ctx.browser.conn, id).catch(() => null);
  if (!popup) return null;
  await withoutPasskeys(popup);
  ctx.owned = [...ctx.owned, popup];
  ctx.tab = popup;
  for (let i = 0; i < 60 && (await popup.url().catch(() => "about:blank")) === "about:blank"; i++) await Bun.sleep(50);
  // The new page joins the agent's tabs: it opens beside the tab it came from, which may be the
  // user's, so it moves to the agent window, and keeps drawing there.
  await ctx.browser.adopt(id);
  await popup.settle();
  return `This opened a new tab, and Perch switched to it. The previous page is still open (switch_tab ${tab.id}).\n\n${await page(ctx, popup)}`;
}

/** Role and name of the element a ref-based call targets, from the last snapshot of the tab. */
export function describeTarget(ctx: ToolContext, call: ToolCall): Target | undefined {
  const ref = call.args.ref;
  const text = ctx.tab ? ctx.lastSnapshot.get(ctx.tab) : undefined;
  if (typeof ref !== "string" || !text) return undefined;
  if (!REF.test(ref)) return undefined;
  const match = text.match(new RegExp(`- (\\S+) "((?:[^"\\\\]|\\\\.)*)" \\[ref=${ref}\\]([^\\n]*)`));
  if (!match) return undefined;
  const target: Target = { role: match[1]!, name: match[2]!.replace(/\\(.)/g, "$1") };
  const expanded = match[3]!.match(/\bexpanded=(true|false)\b/);
  return expanded ? { ...target, expanded: expanded[1] === "true" } : target;
}

/** The target of a ref the last snapshot did not show, read live from the page. */
export async function liveTarget(ctx: ToolContext, call: ToolCall): Promise<Target | undefined> {
  if (call.name === "click_at") return pointTarget(ctx, Number(call.args.x), Number(call.args.y));
  const ref = call.args.ref;
  if (!ctx.tab || typeof ref !== "string" || !REF.test(ref)) return undefined;
  return describeRef(ctx.tab, refsFor(ctx.tab), ref);
}

/**
 * The call again on the same element, when its ref went stale while the user was reading a card:
 * the one element of the page now with that role and name. Unchanged when the ref still works, or
 * when there is no such element or more than one.
 */
export async function sameTarget(ctx: ToolContext, call: ToolCall, target: Target | undefined): Promise<ToolCall> {
  if (!ctx.tab || !target?.name || typeof call.args.ref !== "string" || (await liveTarget(ctx, call))) return call;
  const same = await lookalikes(ctx, target);
  return same.length === 1 ? { ...call, args: { ...call.args, ref: same[0]! } } : call;
}

function matchingRefs(text: string, target: Target): string[] {
  return [...text.matchAll(/- (\S+) "((?:[^"\\]|\\.)*)" \[ref=(e\d+)\]/g)]
    .filter((m) => m[1] === target.role && m[2]!.replace(/\\(.)/g, "$1") === target.name)
    .map((m) => m[3]!);
}

/** The refs of every element on the page with this role and name. With `cached`, checks the last snapshot first to avoid a redundant full snapshot on approval cards. */
export async function lookalikes(ctx: ToolContext, target: Target, opts: { cached?: boolean } = {}): Promise<string[]> {
  if (!ctx.tab) return [];
  if (opts.cached) {
    const prev = ctx.lastSnapshot.get(ctx.tab);
    if (prev && !prev.includes(" more above") && !prev.includes(" more below") && !prev.includes("… (page cut")) {
      const hits = matchingRefs(prev, target);
      if (hits.length > 0) return hits;
    }
  }
  const { text } = await snapshot(ctx.tab, { full: true }).catch(() => ({ text: "" }));
  return matchingRefs(text, target);
}

/**
 * The control under a point of the page, as role and name; null over a canvas or nothing nameable.
 * Same-process iframes are entered here; a cross-site one comes back as {frame: true} to be looked
 * into through its own session.
 */
const POINT_TARGET_JS = (x: number, y: number) => `(() => {
  let doc = document, x = ${x}, y = ${y}, hit = doc.elementFromPoint(x, y);
  while (hit && hit.tagName === 'IFRAME') {
    let inner = null;
    try { inner = hit.contentDocument; } catch {}
    if (!inner) return { frame: true };
    const r = hit.getBoundingClientRect();
    x -= r.left + hit.clientLeft; y -= r.top + hit.clientTop;
    doc = inner; hit = doc.elementFromPoint(x, y);
  }
  if (!hit || hit.tagName === 'CANVAS') return null;
  const el = hit.closest('a[href], button, input, textarea, select, summary, [role], [contenteditable=""], [contenteditable=true]') || hit;
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute('type') || '').toLowerCase();
  const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' || (tag === 'input' && /^(button|submit|reset)$/.test(type)) ? 'button'
    : tag === 'textarea' || el.isContentEditable || (tag === 'input' && /^(|text|email|search|url|tel|number)$/.test(type)) ? 'textbox'
    : tag === 'input' && type === 'checkbox' ? 'checkbox' : tag === 'input' && type === 'radio' ? 'radio' : tag === 'select' ? 'combobox' : 'generic');
  const label = el.labels && el.labels[0] ? el.labels[0].innerText : '';
  const name = (el.getAttribute('aria-label') || label || (role === 'textbox' ? el.placeholder : el.innerText || el.value) || el.title || '').replace(/\\s+/g, ' ').trim().slice(0, 100);
  return name ? { role, name } : null;
})()`;

/**
 * What a click at a screenshot point lands on, so it is judged and shown like a click on that
 * element. Unknown (canvas, iframe, nothing named) stays unknown, and such a click asks first.
 */
async function pointTarget(ctx: ToolContext, x: number, y: number): Promise<Target | undefined> {
  if (!ctx.tab || !Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  const scale = ctx.shotScale || 1;
  const point = { x: x / scale, y: y / scale };
  const found = await ctx.tab.evaluate<Target | { frame: true } | null>(POINT_TARGET_JS(point.x, point.y)).catch(() => null);
  if (found && "frame" in found) return crossSiteTarget(ctx.tab, point);
  return found ?? undefined;
}

/** What is under a point inside a cross-site iframe (a quiz or form embedded from another site). */
async function crossSiteTarget(tab: Tab, point: { x: number; y: number }): Promise<Target | undefined> {
  for (const [frameId, session] of tab.frameSessions) {
    const box = await frameBox(tab, frameId);
    if (!box || point.x < box.left || point.y < box.top || point.x >= box.right || point.y >= box.bottom) continue;
    const { result } = await tab
      .sendIn<{ result: { value?: Target | { frame: true } | null } }>(session, "Runtime.evaluate", { expression: POINT_TARGET_JS(point.x - box.left, point.y - box.top), returnByValue: true })
      .catch(() => ({ result: {} as { value?: null } }));
    const value = result.value;
    return value && !("frame" in value) ? value : undefined;
  }
  return undefined;
}

/** A cross-site iframe's content box in the page's viewport. */
async function frameBox(tab: Tab, frameId: string): Promise<{ left: number; top: number; right: number; bottom: number } | null> {
  try {
    const { backendNodeId } = await tab.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId });
    const { quads } = await tab.send<{ quads: number[][] }>("DOM.getContentQuads", { backendNodeId });
    const q = quads[0];
    if (!q) return null;
    const xs = [q[0]!, q[2]!, q[4]!, q[6]!];
    const ys = [q[1]!, q[3]!, q[5]!, q[7]!];
    return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
  } catch {
    return null;
  }
}

/** What an approval card shows besides the target: the text, files or form values that go out. */
export async function approvalDetail(ctx: ToolContext, call: ToolCall): Promise<string> {
  const a = call.args;
  if (call.name === "type") return `"${String(a.text)}"${a.submit ? " and press Enter" : ""}`;
  if (call.name === "upload") return (a.paths as string[]).join(", ");
  if (call.name === "select") return `"${String(a.value)}"`;
  if (call.name !== "click" || !ctx.tab || typeof a.ref !== "string" || !REF.test(a.ref)) return "";
  const question = ctx.tab.lastCancelled;
  const ok = a.confirm ? `and press OK on ${question ? `"${question.length > 200 ? `${question.slice(0, 199)}…` : question}"` : "the dialog it opens"}` : "";
  const fields = await formValues(ctx, call);
  return [fields ? `with ${fields}` : "", ok].filter(Boolean).join(" ");
}

/** For a key press: the focused element, which is what the key acts on. An editor's own text is not its name. */
export async function focusedTarget(ctx: ToolContext): Promise<Target | undefined> {
  if (!ctx.tab) return undefined;
  return ctx.tab
    .evaluate<Target | null>(`(() => {
      const el = document.activeElement;
      if (!el || el === document.body || el === document.documentElement) return { role: 'document', name: '', editable: false };
      const t = (el.getAttribute('type') || '').toLowerCase();
      const editable = el.tagName === 'IFRAME' ? undefined : el.isContentEditable || /INPUT|TEXTAREA|SELECT/.test(el.tagName) || el.getAttribute('role') === 'textbox';
      const press = el.tagName === 'INPUT' && /^(submit|button|reset|image)$/.test(t);
      const role = el.getAttribute('role') || (press ? 'button' : el.tagName === 'A' && el.href ? 'link' : el.tagName === 'SELECT' ? 'combobox' : t === 'search' ? 'searchbox' : /INPUT|TEXTAREA/.test(el.tagName) ? 'textbox' : el.tagName === 'BUTTON' ? 'button' : el.tagName.toLowerCase());
      const name = el.getAttribute('aria-label') || (el.labels && el.labels[0] && el.labels[0].innerText) || (press && (el.value || el.alt)) || el.getAttribute('placeholder') || el.getAttribute('name') || (el.isContentEditable ? '' : el.innerText) || '';
      return { role, name: name.trim().slice(0, 80), editable };
    })()`)
    .then((t) => t ?? undefined)
    .catch(() => undefined);
}

export async function runTool(ctx: ToolContext, call: ToolCall): Promise<ToolResult> {
  const problem = checkCall(call);
  if (problem) return { content: problem, isError: true };
  const tab = ctx.tab;
  try {
    return await dispatch(ctx, call);
  } catch (error) {
    if (error instanceof PageTimeoutError && tab && tab === ctx.tab) {
      // A browser that can't open the fresh tab either leaves the timeout as the answer.
      const recovered = await replaceIfFrozen(ctx, tab, call.name === "navigate" ? normalizeUrl(String(call.args.url)) : undefined).catch(() => null);
      if (recovered) return recovered;
    }
    return { content: error instanceof Error ? error.message : String(error), isError: true };
  }
}

/** The last address each tab showed the model, to reopen it if the tab locks up. */
const shownUrl = new WeakMap<Tab, string>();
const PROBE_MS = 2000;

/**
 * After a command timed out: if the page no longer answers at all (its script is stuck in a loop
 * or the renderer froze), every later call on the tab would time out too, so the tab is closed
 * and the same page opened in a fresh one. A page that still answers is left alone.
 */
async function replaceIfFrozen(ctx: ToolContext, frozen: Tab, wanted?: string): Promise<ToolResult | null> {
  const probe = frozen.evaluate("1").then(() => true, () => false);
  const answered = await Promise.race([probe, Bun.sleep(PROBE_MS).then(() => false)]);
  if (answered || frozen.closed) return null;
  const url = wanted ?? shownUrl.get(frozen) ?? "about:blank";
  const fresh = await ctx.browser.newTab();
  ctx.owned = [...ctx.owned.filter((t) => t !== frozen), fresh];
  ctx.tab = fresh;
  void frozen.close();
  const note = `The tab stopped responding (the page's script froze), so Perch closed it and opened ${url} again in a new tab. Your last action may not have happened: check the page before you go on.`;
  try {
    const loading = await openPage(fresh, url);
    return { content: `${note}${loading ? `\n${loading}` : ""}\n\n${await page(ctx, fresh)}`, isError: true };
  } catch (error) {
    return { content: `${note}\nThe page did not load again: ${error instanceof Error ? error.message : String(error)}`, isError: true };
  }
}

async function dispatch(ctx: ToolContext, call: ToolCall): Promise<ToolResult> {
  const a = call.args as Record<string, any>;
  if (call.name === "done") return { content: String(a.answer), done: true };
  const app = appTool(call.name);
  if (app) return app.run(call.args);
  if (FILL_TOOLS.has(call.name)) return runFillTool(ctx, call.name, call.id);
  if (call.name === "tabs") return { content: ctx.listTabs ? await ctx.listTabs() : await listTabs(ctx) };
  if (call.name === "write_file") {
    // Only a plain file name: no folders, so nothing can be written outside the chat's folder.
    const name = basename(String(a.name)).replace(/[^\w.-]/g, "_").replace(/^\.+/, "") || "file.txt";
    const path = join(ctx.workDir, name);
    writeFileSync(path, String(a.content));
    return { content: `saved ${path} (${String(a.content).length} characters)` };
  }
  if (call.name === "read_document") return readDocument(ctx, normalizeUrl(String(a.url)), Number(a.from ?? 0) || 0, pageArg(a.page));
  if (call.name === "read_download") {
    const path = recentDownload(String(a.path));
    if (!path) return { content: "path must be a file the downloads tool lists (in Downloads, changed in the last hour).", isError: true };
    return readLocalDocument(path, { from: Number(a.from ?? 0) || 0, page: pageArg(a.page), tool: "read_download" });
  }
  if (call.name === "make_zip") {
    const files = Array.isArray(a.files) ? a.files.map(String) : [];
    const zip = makeZip(ctx.workDir, String(a.name), files, readdirSync(ctx.workDir));
    return { content: `saved ${zip.path} (${zip.count} file${zip.count === 1 ? "" : "s"}). To give it to the user, put [[file:${zip.path}]] on its own line in your final reply.` };
  }
  if (call.name === "downloads") return { content: recentDownloads() };
  if (call.name === "switch_tab") return switchTab(ctx, String(a.id));
  if (call.name === "close_tab") {
    if (a.all && a.id) return { content: "Give id to close one tab, or all to close every tab you opened, not both.", isError: true };
    if (a.keep && !a.all) return { content: "keep goes with all: true.", isError: true };
    if (a.all) return closeAllTabs(ctx, (a.keep ?? []).map(String));
    const id = a.id ? String(a.id) : ctx.tab?.id;
    const target = ctx.owned.find((t) => t.id === id);
    if (!target) return { content: id ? `Cannot close tab ${id}: Perch only closes tabs it opened.` : "No agent tab is open to close.", isError: true };
    ctx.owned = ctx.owned.filter((t) => t !== target);
    if (ctx.tab === target) ctx.tab = ctx.owned.filter((t) => !ctx.kept.has(t.id)).at(-1) ?? ctx.borrowedTabs.at(-1) ?? null;
    await target.close();
    return { content: `closed tab ${target.id}` };
  }
  if (call.name === "sub_profile") {
    const mgr = (ctx.subProfiles ??= new SubProfileManager(ctx.browser));
    const op = String(a.op ?? "list");
    if (op === "create") {
      const created = await mgr.create(String(a.name ?? ""), a.note ? String(a.note) : undefined);
      return { content: JSON.stringify(created) };
    }
    if (op === "note") return { content: JSON.stringify(mgr.note(String(a.name ?? ""), String(a.note ?? ""))) };
    if (op === "close") return { content: (await mgr.close(String(a.name ?? ""))) ? `closed sub-profile "${a.name}"` : `sub-profile "${a.name}" not found` };
    return { content: JSON.stringify(mgr.list()) };
  }
  if (call.name === "open_tab") {
    const sp = a.sub_profile ? String(a.sub_profile) : undefined;
    const browserContextId = sp ? (ctx.subProfiles ??= new SubProfileManager(ctx.browser)).contextId(sp) : undefined;
    ctx.tab = await ctx.browser.newTab(undefined, browserContextId ? { browserContextId } : {});
    ctx.owned.push(ctx.tab);
    const wanted = normalizeUrl(String(a.url));
    const opened = await openOrRead(ctx, ctx.tab, wanted);
    if (typeof opened !== "string") return opened;
    const interactive = Boolean(a.interactive);
    const [view, webMcp] = await Promise.all([page(ctx, ctx.tab, interactive ? { interactive: true } : false), discoverWebMcp(ctx.tab).catch(() => [] as WebMcpTool[])]);
    const extras = await navigationExtras(ctx, ctx.tab, wanted, webMcp, view);
    return { content: [`opened ${a.url} in a new tab${sp ? ` (sub-profile: ${sp})` : ""}`, tabsReminder(ctx), opened, ...extras, view].filter(Boolean).join("\n\n") };
  }
  const tab = await currentTab(ctx);
  const refs = refsFor(tab);
  // Script errors and new tabs are reported for the action that caused them, not for earlier ones.
  tab.takePageErrors();
  actionStarted.set(tab, Date.now());
  loadsAtStart.set(tab, tab.documentLoads);
  focusClicks.delete(tab);
  switch (call.name) {
    case "navigate": {
      const wanted = normalizeUrl(String(a.url));
      if (tab.id === ctx.userPage && leavesSite(await tab.url(), wanted)) {
        ctx.userPage = undefined;
        return { content: `Not opened: this tab is the page the user is looking at, and navigate would replace it. Use open_tab with ${wanted} instead. Only if the user asked to go there in this tab, call navigate again.`, isError: true };
      }
      const note = await openOrRead(ctx, tab, wanted);
      if (typeof note !== "string") return note;
      const interactive = Boolean(a.interactive);
      const [view, webMcp] = await Promise.all([page(ctx, tab, interactive ? { interactive: true } : false), discoverWebMcp(tab).catch(() => [] as WebMcpTool[])]);
      const extras = await navigationExtras(ctx, tab, wanted, webMcp, view);
      return { content: [note, ...extras, view].filter(Boolean).join("\n\n") };
    }
    case "snapshot":
      return {
        content: await page(ctx, tab, {
          full: Boolean(a.full),
          interactive: Boolean(a.interactive),
          selector: a.selector !== undefined ? String(a.selector) : undefined,
          ref: a.ref !== undefined ? String(a.ref) : undefined,
          diff: Boolean(a.diff),
        }),
      };
    case "find": {
      const opts = { role: a.role === undefined ? undefined : String(a.role), name: String(a.name), contains: Boolean(a.contains) };
      return { content: foundText(await find(tab, opts), opts) };
    }
    case "click": {
      // Clicking a text field only puts the cursor in it: the click takes its usual path, but an
      // unchanged page is not reported as a click that did nothing.
      if (/^(textbox|searchbox)$/.test(describeTarget(ctx, call)?.role ?? "")) focusClicks.add(tab);
      if (!a.confirm) return withPage(ctx, tab, await click(tab, refs, a.ref), "click");
      // OK goes only to the dialog the approval named: the one Perch cancelled last, or any when none was seen.
      tab.expectConfirm(tab.lastCancelled);
      try {
        return withPage(ctx, tab, await click(tab, refs, a.ref), "click");
      } finally {
        tab.expectConfirm(undefined);
      }
    }
    case "type": {
      const r = await type(tab, refs, a.ref, a.text, { submit: Boolean(a.submit), skipSuggestions: Boolean(ctx.batching) });
      return a.submit ? withPage(ctx, tab, r, "submit") : edited(ctx, tab, r, "type");
    }
    case "select":
      return withPage(ctx, tab, await select(tab, refs, a.ref, a.value), "select");
    case "press":
      return EDIT_KEY.test(String(a.key)) ? edited(ctx, tab, await press(tab, a.key), "") : withPage(ctx, tab, await press(tab, a.key), "press");
    case "scroll":
      return withPage(ctx, tab, await scroll(tab, { refs, ref: a.ref, dy: a.dy }), "scroll");
    case "hover": {
      if (a.ref !== undefined) return withPage(ctx, tab, await hover(tab, refs, a.ref), "hover");
      const r = await hoverAt(tab, a.x / ctx.shotScale, a.y / ctx.shotScale);
      return withPage(ctx, tab, r.ok ? { ok: true, note: `pointed at ${a.x}, ${a.y} in the screenshot` } : r, "hover");
    }
    case "drag":
      return withPage(ctx, tab, await drag(tab, refs, a.ref, a.to !== undefined ? { ref: a.to } : { dx: Number(a.dx ?? 0), dy: Number(a.dy ?? 0) }), "drag");
    case "upload":
      return withPage(ctx, tab, await upload(tab, refs, a.ref, a.paths));
    case "back":
      return withPage(ctx, tab, await back(tab));
    case "wait_for": {
      if (a.text === undefined) {
        if (a.seconds === undefined) return { content: "give text to wait for, or seconds to wait", isError: true };
        const seconds = Math.max(0, Math.min(MAX_WAIT_S, Number(a.seconds)));
        if (seconds > 1) {
          const waitedMs = await tab.waitQuiet(seconds * 1000);
          return { content: `waited ${(waitedMs / 1000).toFixed(1)} s (page settled)\n\n${await page(ctx, tab)}` };
        }
        await Bun.sleep(seconds * 1000);
        return { content: `waited ${seconds} s\n\n${await page(ctx, tab)}` };
      }
      const r = await waitFor(tab, { text: a.text, gone: Boolean(a.gone), timeoutMs: Math.min(MAX_WAIT_S, Number(a.timeout_s ?? a.seconds ?? 10)) * 1000 });
      // The page comes back either way: what changed while waiting, or what is there instead.
      const view = await page(ctx, tab);
      return r.ok ? { content: `${r.note}\n\n${view}` } : { content: `${r.error}\n\n${view}`, isError: true };
    }
    case "screenshot": {
      const selector = a.selector !== undefined ? String(a.selector) : undefined;
      const shot = await screenshot(tab, { maxWidth: SCREENSHOT_WIDTH, annotated: Boolean(a.annotated), selector });
      if (!selector && shot.viewportWidth > 0) ctx.shotScale = shot.width / shot.viewportWidth;
      return { content: `${a.annotated ? "annotated " : ""}screenshot ${shot.width}×${shot.height}`, image: shot.jpegBase64 };
    }
    case "click_at": {
      const [x, y] = [a.x / ctx.shotScale, a.y / ctx.shotScale];
      const unseen = await tab.evaluate<boolean>(OPAQUE_AT_JS(x, y)).catch(() => false);
      const r = await clickAt(tab, x, y);
      return withPage(ctx, tab, r.ok ? { ok: true, note: `clicked at ${a.x}, ${a.y} in the screenshot` } : r, "click_at", unseen);
    }
    case "type_text": {
      const rich = await tab.evaluate<boolean>(FOCUS_IS_RICH).catch(() => false);
      await insertText(tab, String(a.text), { rich });
      return edited(ctx, tab, { ok: true, note: `typed ${String(a.text).length} characters at the focus` }, "type_text");
    }
    case "save_pdf": {
      const { data } = await tab.send<{ data: string }>("Page.printToPDF", { printBackground: true, preferCSSPageSize: true });
      const title = String(a.name ?? "") || (await tab.evaluate<string>("document.title").catch(() => "")) || "page";
      const path = freePath(downloadsDir(), `${title.replace(/[\/:*?"<>|\u0000-\u001f]+/g, " ").trim().slice(0, 80) || "page"}.pdf`);
      writeFileSync(path, Buffer.from(data, "base64"));
      return { content: `saved ${path}` };
    }
    case "network": {
      if (a.console) {
        const logs = tab.consoleLog();
        return { content: logs.length ? logs.map((l) => `[${l.level}] ${l.text}`).join("\n") : "No console messages on this page since it loaded." };
      }
      if (typeof a.body_url === "string" && a.body_url.trim()) {
        return peekSameOriginBody(tab, a.body_url.trim());
      }
      return { content: formatNetwork(tab.requestLog(), { filter: a.filter, type: a.type, failed: a.failed }) };
    }
    case "repl": {
      const r = await repl(tab, a.code);
      if (r.error) return { content: r.error, isError: true };
      const json = JSON.stringify(r.result) ?? "undefined";
      return { content: json.length > REPL_LIMIT ? `${json.slice(0, REPL_LIMIT)}… (${json.length.toLocaleString("en-US")} characters, cut)` : json };
    }
  }
  return { content: `unknown tool "${call.name}"`, isError: true };
}

/** The user's Downloads folder (PERCH_DOWNLOADS_DIR in tests). */
export const downloadsDir = () => process.env.PERCH_DOWNLOADS_DIR || join(homedir(), "Downloads");
const RECENT_MS = 3_600_000;

/** A whole page number from the model, or undefined. */
const pageArg = (value: unknown): number | undefined => (value === undefined || value === null ? undefined : Math.max(1, Math.floor(Number(value)) || 1));

/** `path` when it is a file directly in Downloads changed in the last hour, else null. Nothing else on the Mac is reachable. */
export function recentDownload(path: string, dir = downloadsDir(), now = Date.now()): string | null {
  const full = resolve(path.replace(/^file:\/\//, ""));
  if (dirname(full) !== resolve(dir) || SECRET_FILE.test(basename(full))) return null;
  try {
    const st = statSync(full);
    return st.isFile() && now - st.mtimeMs < RECENT_MS && !full.endsWith(".crdownload") ? full : null;
  } catch {
    return null;
  }
}

/** A path in `dir` for `name` that doesn't overwrite anything: "Report.pdf", then "Report 2.pdf". */
export function freePath(dir: string, name: string): string {
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 1; ; n++) {
    const path = join(dir, n === 1 ? name : `${stem} ${n}${ext}`);
    if (!existsSync(path)) return path;
  }
}

/** Files in Downloads changed in the last hour, newest first; partial downloads are marked. */
export function recentDownloads(dir = downloadsDir(), now = Date.now()): string {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return "The Downloads folder can't be read.";
  }
  const recent = names
    .filter((n) => !n.startsWith("."))
    .map((n) => {
      try {
        const st = statSync(join(dir, n));
        return st.isFile() ? { n, at: st.mtimeMs, size: st.size } : null;
      } catch {
        return null;
      }
    })
    .filter((f): f is { n: string; at: number; size: number } => f !== null && now - f.at < RECENT_MS)
    .sort((a, b) => b.at - a.at)
    .slice(0, 20);
  if (!recent.length) return "Nothing was downloaded in the last hour.";
  return recent
    .map((f) => `- ${join(dir, f.n)} (${f.size < 1024 ? `${f.size} B` : `${Math.round(f.size / 1024)} KB`}, ${Math.round((now - f.at) / 60_000)} min ago)${f.n.endsWith(".crdownload") ? " still downloading" : ""}`)
    .join("\n");
}

/** Whether going to `to` leaves the page's site; an empty new tab has nothing to lose. */
function leavesSite(from: string, to: string): boolean {
  if (!URL.canParse(from) || !URL.canParse(to) || /^(about:|(perch|chrome):\/\/new-?tab)/.test(from)) return false;
  return new URL(from).host !== new URL(to).host;
}

async function listTabs(ctx: ToolContext): Promise<string> {
  const tabs = await ctx.browser.tabs();
  return tabs.map((t) => `${t.id === ctx.tab?.id ? "* " : "  "}${t.id} ${t.title || "(untitled)"} · ${t.url}`).join("\n");
}

/** Attaches to a tab the context does not own, once; later switches reuse the attachment. */
export async function attachBorrowed(ctx: ToolContext, id: string): Promise<Tab> {
  const attached = ctx.borrowedTabs.find((t) => t.id === id && !t.closed);
  if (attached) return attached;
  const tab = await Tab.attach(ctx.browser.conn, id);
  ctx.borrowedTabs = [...ctx.borrowedTabs.filter((t) => !t.closed), tab];
  return tab;
}

/** Lets go of borrowed tabs: detached, never closed. The current tab moves to an owned one. */
export async function releaseBorrowed(ctx: ToolContext, ids: string[]): Promise<void> {
  const release = ctx.borrowedTabs.filter((t) => ids.includes(t.id));
  ctx.borrowedTabs = ctx.borrowedTabs.filter((t) => !ids.includes(t.id));
  if (ctx.tab && release.includes(ctx.tab)) ctx.tab = ctx.owned.filter((t) => !t.closed && !ctx.kept.has(t.id)).at(-1) ?? null;
  await Promise.all(release.map((t) => t.detach()));
}

/**
 * Switches by id. Models sometimes pass a word from the tab instead ("reddit"): a single tab whose
 * title or address contains it is taken; otherwise the open tabs are listed so the next call can
 * use a real id without a separate tabs call.
 */
async function switchTab(ctx: ToolContext, wanted: string): Promise<ToolResult> {
  const tabs = await ctx.browser.tabs();
  let id = wanted;
  if (!ctx.owned.some((t) => t.id === id && !t.closed) && !tabs.some((t) => t.id === id)) {
    const word = wanted.trim().toLowerCase();
    const matches = word ? tabs.filter((t) => `${t.title} ${t.url}`.toLowerCase().includes(word)) : [];
    const list = (shown: typeof tabs) => shown.map((t) => `${t.id} ${t.title} (${t.url})`).join("\n");
    if (matches.length !== 1) {
      const why = matches.length ? `${matches.length} tabs match "${wanted}"` : `no tab has the id "${wanted}"`;
      return { content: `${why}. Pass one of these ids:\n${list(matches.length ? matches : tabs) || "(no tabs are open)"}`, isError: true };
    }
    id = matches[0]!.id;
  }
  const known = ctx.owned.find((t) => t.id === id && !t.closed);
  if (known) {
    ctx.tab = known;
  } else {
    const claim = ctx.claimTab ? await ctx.claimTab(id) : null;
    if (claim && "error" in claim) return { content: claim.error, isError: true };
    try {
      ctx.tab = await attachBorrowed(ctx, id);
      await claim?.commit();
    } catch (error) {
      claim?.rollback();
      throw error;
    }
  }
  return { content: `switched tabs\n\n${await page(ctx, ctx.tab)}` };
}

const BODY_PEEK_LIMIT = 12_000;

/**
 * Computes post-navigation intelligence notes: redirect notice (if landed on another host/path),
 * anti-bot / WAF block advisory, and any WebMCP tools exposed by the page.
 */
async function navigationExtras(ctx: ToolContext, tab: Tab, requestedUrl: string, prefetchedWebMcp?: WebMcpTool[], fallbackSnapshot?: string): Promise<string[]> {
  const out: string[] = [];
  const cached = recentLayout(tab);
  const [title, landedUrl, webMcp] = await Promise.all([
    cached ? Promise.resolve(cached.title) : tab.title().catch(() => ""),
    cached ? Promise.resolve(cached.url) : tab.url().catch(() => ""),
    prefetchedWebMcp !== undefined ? Promise.resolve(prefetchedWebMcp) : discoverWebMcp(tab).catch(() => []),
  ]);
  if (landedUrl && requestedUrl !== "about:blank") {
    try {
      const a = new URL(requestedUrl);
      const b = new URL(landedUrl);
      if (a.host !== b.host || (a.pathname !== b.pathname && b.pathname !== `${a.pathname}/`)) {
        out.push(`[Redirected from ${requestedUrl} → ${landedUrl}]`);
      }
    } catch {
      /* ignore non-standard URLs */
    }
  }
  const snap = ctx.lastSnapshot.get(tab) ?? fallbackSnapshot ?? "";
  const docReq = tab.requestLog().findLast((r) => r.type === "Document");
  const block = detectBotBlock({ url: landedUrl, title, snapshot: snap, status: docReq?.status });
  if (block) out.push(botBlockAdvisory(block));
  const mcpNote = formatWebMcpNote(webMcp);
  if (mcpNote) out.push(mcpNote);
  return out;
}

/**
 * Peeks at a same-origin GET JSON/text endpoint observed on the current page, using same-origin
 * cookies only, with auth tokens redacted and response capped at 12k chars.
 */
async function peekSameOriginBody(tab: Tab, rawUrl: string): Promise<ToolResult> {
  const pageUrl = await tab.url().catch(() => "");
  let target: URL;
  let origin: string;
  try {
    origin = new URL(pageUrl).origin;
    target = new URL(rawUrl, pageUrl);
  } catch {
    return { content: `Invalid URL "${rawUrl}".`, isError: true };
  }
  if (target.origin !== origin || !/^https?:$/.test(target.protocol)) {
    return { content: `body_url only reads same-origin http/https GET endpoints (current origin: ${origin}).`, isError: true };
  }
  const res = await tab
    .evaluate<{ ok: boolean; status: number; type: string; body: string }>(
      `(async () => {
        const r = await fetch(${JSON.stringify(target.href)}, { method: 'GET', credentials: 'same-origin' });
        const type = r.headers.get('content-type') || '';
        const body = await r.text();
        return { ok: r.ok, status: r.status, type, body: body.slice(0, ${BODY_PEEK_LIMIT + 200}) };
      })()`,
    )
    .catch((e: unknown) => ({ ok: false, status: 0, type: "", body: e instanceof Error ? e.message : String(e) }));
  if (!res.status) return { content: `Could not read ${target.href}: ${res.body}`, isError: true };
  const cleaned = redactSecrets(res.body);
  const clipped = cleaned.length > BODY_PEEK_LIMIT ? `${cleaned.slice(0, BODY_PEEK_LIMIT)}\n… (truncated at ${BODY_PEEK_LIMIT} chars)` : cleaned;
  return { content: `GET ${res.status} ${res.type} ${target.href}\n\n${clipped}` };
}
