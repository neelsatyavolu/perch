/**
 * One tool call under Perch's rules: checked, classified, approved if needed, run and audited.
 * Shared by the task loop (sidebar chats) and the MCP server (outside agents).
 */

import { basename } from "node:path";
import { appTool } from "../apps/index";
import { READ_PAGES, readPages } from "./read-pages";
import { runScript, SCRIPT } from "./script";
import { toolWords } from "./steps";
import type { ToolCall } from "../models/types";
import type { AuditWriter } from "./audit";
import { FILL_TOOLS, fillKind, fillSummary, needsTypedLogin } from "./fill-tools";
import { enterField } from "./enter-field";
import { recentLayout } from "../page/layout";
import { linkedAddress, pageContext, uploadKind } from "./page-facts";
import { carriesData, isLocalHost, judge, needsApproval, OFF_PAGE, type Effect, type Judgement, type Kind, type Mode, type PageContext, type SiteRule, type Target } from "./permissions";
import { takeEdit } from "./edited-text";
import { pageTotal } from "./approval-facts";
import { approvalDetail, checkCall, describeTarget, focusedTarget, liveTarget, lookalikes, runTool, sameTarget, tabsReminder, type ToolContext, type ToolResult } from "./tools";

export type ApprovalRequest = {
  call: ToolCall; target?: Target; kind: Kind; site: string; summary: string;
  /** sign_in with nothing saved: the card asks the person for the login (typed-logins.ts). */
  askLogin?: true;
  /**
   * Set when only Guard's own judgment made this ask (a risky step, no site rule, not a payment
   * or login): the app may let it run when the user's messages already ask for it (guard-check.ts).
   */
  guardOnly?: true;
  /** What makes a risky step risky (guard-words.ts). */
  effect?: Effect;
  /** The card may offer to always allow this site: no rule covers it yet, and one would settle this. */
  siteChoice?: true;
  /** A payment's total as the page shows it, for the card only: never in the audit log or for the model. */
  total?: string;
};

export type CallPolicy = {
  mode: Mode;
  approve: (request: ApprovalRequest) => Promise<boolean>;
  audit: AuditWriter;
  client?: string;
  siteRule?: (host: string) => SiteRule | undefined;
};

export const BLOCKED = (site: string) => `Blocked: the user does not allow the agent to act on ${site}.`;
export const DECLINED = "The user declined this action. Do not try it again; ask or finish.";

/** The document a call was judged on. */
type PageStamp = { tab: ToolContext["tab"]; loads: number; /** The address, when the target was the only one of its name: only then may a redrawn one stand in for it. */ aloneAt?: string };
const stamp = (ctx: ToolContext): PageStamp => ({ tab: ctx.tab, loads: ctx.tab?.documentLoads ?? 0 });

export type Prepared =
  | { kind: "answer"; result: ToolResult }
  | { kind: "run"; call: ToolCall; target?: Target; site: string; decision: "run" | "ask"; request: ApprovalRequest; page: PageStamp; entry: Omit<import("./audit").AuditEntry, "approved" | "result"> };

/** Calls judged by what is on the page; the rest need nothing read from it. */
const JUDGED_BY_PAGE = new Set(["click", "click_at", "drag", "press", "type", "type_text"]);
const ADDRESSES = new Set(["navigate", "open_tab", "read_document"]);
/** An address on a card, and for the second look: what it carries is the reason it is asked about. */
const MAX_SHOWN_URL = 1_200;

/** Checks and classifies a call. Calls that cannot run, or are blocked, are answered here. */
export async function prepareCall(ctx: ToolContext, opts: CallPolicy, call: ToolCall): Promise<Prepared> {
  // A call that cannot run is answered at once: no approval prompt for something that would fail.
  const problem = checkCall(call);
  if (problem) return { kind: "answer", result: { content: problem, isError: true } };

  ctx.blocked = (host) => opts.siteRule?.(host) === "never";
  const judgedOn = stamp(ctx);
  const target = call.name === "press" ? await focusedTarget(ctx) : describeTarget(ctx, call) ?? (await liveTarget(ctx, call));
  // A ref that matches nothing on the page is a stale or mistyped ref: say so, rather than treat an
  // unknown target as risky and ask about (or, with no one to ask, decline) something that can't run.
  const ref = typeof call.args.ref === "string" ? call.args.ref : undefined;
  if (ref && !target && ctx.tab && call.name !== "press" && call.name !== "type_text") {
    return { kind: "answer", result: { content: `No element ${ref} on this page. Take a new snapshot for the current refs.`, isError: true } };
  }
  const app = appTool(call.name);
  const fill = FILL_TOOLS.has(call.name);
  const destination = ADDRESSES.has(call.name) ? String(call.args.url) : undefined;
  const [field, drop, site] = await Promise.all([
    enterField(ctx, call),
    dropTarget(ctx, call),
    app ? Promise.resolve(app.site) : destination ? Promise.resolve(hostOf(destination)) : currentHost(ctx),
  ]);
  const page = await factsFor(ctx, call, field, target);
  const judged: Judgement = fill ? { kind: fillKind(call.name, site, ctx) } : judge(call, target, page, drop);
  const kind = judged.kind === "risky" && isLocalHost(site) ? "change" : judged.kind;
  const siteRule = OFF_PAGE.has(call.name) ? undefined : opts.siteRule?.(site);
  const ruled = needsApproval(opts.mode, kind, siteRule);
  // With no saved login and no password manager, sign_in can only go ahead with a login the person
  // types into its card, so it asks whatever the mode.
  const askLogin = call.name === "sign_in" && ruled !== "block" && (await needsTypedLogin(ctx));
  const mustAsk = askLogin || Boolean(app?.alwaysAsks(call.args));
  const decision = mustAsk && ruled === "run" ? "ask" : ruled;
  // The last snapshot can be out of date: a card for something no longer there wastes the user's time.
  if (decision === "ask" && ref && ctx.tab && !(await liveTarget(ctx, call))) {
    return { kind: "answer", result: { content: `${ref} is no longer on this page. Take a new snapshot for the current refs.`, isError: true } };
  }
  const alone = decision === "ask" && ref && target?.name && ctx.tab ? (await lookalikes(ctx, target, { cached: true })).length === 1 : false;
  const seenOn: PageStamp = alone ? { ...judgedOn, aloneAt: await ctx.tab!.url().catch(() => undefined) } : judgedOn;
  const what = [target ? `${target.role} "${target.name}"` : summarizeArgs(call), drop ? `onto ${drop.role} "${drop.name}"` : ""].filter(Boolean).join(" ");
  // Only evaluate form/field approval details when an approval card will actually be shown.
  const detail = decision === "ask" && kind !== "read" ? [what, await approvalDetail(ctx, call)].filter(Boolean).join(" ") : what;
  // The audit log holds what was typed or filled only when an approval card showed it to the
  // person; an action that ran without asking is logged by its target alone (Review Focus 4).
  const shown = decision === "ask" ? detail : what;
  const entry = { time: new Date().toISOString(), tab: ctx.tab?.id ?? "", site, url: destination, action: call.name, detail: shown, client: opts.client ?? "sidebar" };

  if (decision === "block") {
    await opts.audit.append({ ...entry, approved: null, result: "blocked" });
    return { kind: "answer", result: { content: BLOCKED(site), isError: true } };
  }
  // A fill's card names the login or card (masked); it goes to the user only, never into the audit detail or the model.
  const summary = fill ? (decision === "ask" ? await fillSummary(ctx, call.name, site) : "") : destination ? `Open ${destination.slice(0, MAX_SHOWN_URL)}` : `${verb(call)} ${detail} on ${site}`;
  const byMode = decision === "ask" && !siteRule && !mustAsk && !fill;
  const total = decision === "ask" && kind === "payment" && !fill && !page.passwordChange ? await pageTotal(ctx) : undefined;
  const request: ApprovalRequest = {
    call, target, kind, site, summary,
    ...(total ? { total } : {}),
    ...(askLogin ? { askLogin: true as const } : {}),
    ...(byMode && opts.mode === "guard" && kind === "risky" ? { guardOnly: true as const } : {}),
    ...(judged.effect ? { effect: judged.effect } : {}),
    ...(byMode && !app && kind !== "payment" && judged.effect !== "address" && site.includes(".") ? { siteChoice: true as const } : {}),
  };
  return { kind: "run", call, target, site, decision, request, page: seenOn, entry };
}

/** Roles whose click is always a benign change regardless of page context (mirrors permissions.ts). */
const ALWAYS_CHANGE_ROLES = new Set(["radio", "checkbox", "menuitemradio", "menuitemcheckbox", "option", "tab", "textbox", "searchbox", "combobox", "spinbutton", "input"]);

/** The facts of the page and the call that judge() needs, and no more: each costs a read of the page. */
async function factsFor(ctx: ToolContext, call: ToolCall, field: PageContext["field"], target: Target | undefined): Promise<PageContext> {
  const url = String(call.args.url ?? "");
  if (ADDRESSES.has(call.name)) return carriesData(url) ? { linked: await linkedAddress(ctx, url) } : {};
  if (call.name === "upload") {
    const file = uploadKind((call.args.paths as string[] | undefined) ?? [], ctx.workDir);
    return file === "secret" ? { file } : { ...(await pageContext(ctx)), file };
  }
  if (!JUDGED_BY_PAGE.has(call.name)) return {};
  // Calls whose judgement never consults pageContext skip the DOM scan completely.
  if (call.name === "type" && !call.args.submit) return {};
  if (call.name === "type_text" && !/\n/.test(String(call.args.text ?? ""))) return {};
  if (call.name === "press") {
    const key = String(call.args.key ?? "");
    const enter = /(^|\+)enter$/i.test(key);
    const spaceAction = /(^|\+)(space| )$/i.test(key) && Boolean(target && (target.role === "button" || target.role === "menuitem"));
    if (!enter && !spaceAction) return {};
  }
  if (call.name === "click" && !call.args.confirm && target?.name.trim() && ALWAYS_CHANGE_ROLES.has(target.role)) return {};
  return {
    ...(await pageContext(ctx)),
    ...(field ? { field } : {}),
    ...(call.name === "click" && call.args.confirm ? { confirm: ctx.tab?.lastCancelled ?? null } : {}),
  };
}

/** Runs a prepared call after the approval decision (null when none was needed) and audits it. */
export async function finishCall(ctx: ToolContext, opts: CallPolicy, prepared: Extract<Prepared, { kind: "run" }>, approved: boolean | null): Promise<ToolResult> {
  if (approved === false) {
    await opts.audit.append({ ...prepared.entry, approved: false, result: "declined" });
    return { content: DECLINED, isError: true };
  }
  const now = stamp(ctx);
  if (approved && (JUDGED_BY_PAGE.has(prepared.call.name) || prepared.call.name === "upload") && (now.tab !== prepared.page.tab || now.loads !== prepared.page.loads)) {
    await opts.audit.append({ ...prepared.entry, approved, result: "error" });
    return { content: "Not done: another page loaded while the user was deciding, so what they approved is no longer there. Take a new snapshot.", isError: true };
  }
  // While a card waited, the page may have redrawn itself: the approved element, not its old ref, is what counts.
  // With two of them (a Pay button per invoice), or on another address, the one left may be a different record's.
  const same = approved && prepared.page.aloneAt !== undefined && prepared.page.aloneAt === (await ctx.tab?.url().catch(() => undefined));
  const aimed = same ? await sameTarget(ctx, prepared.call, prepared.target) : prepared.call;
  // The person may have changed the text on the card: theirs goes out, and the agent is told what it was.
  const edit = approved ? takeEdit(prepared.request) : undefined;
  const call = edit === undefined ? aimed : { ...aimed, args: { ...aimed.args, text: edit } };
  const result = await withheld(ctx, opts, call, await runTool(ctx, call));
  const entry = edit === undefined ? prepared.entry : { ...prepared.entry, detail: `${prepared.entry.detail ?? ""} · changed by the user to: ${edit}` };
  await opts.audit.append({ ...entry, approved, result: result.isError ? "error" : "ok" });
  return edit === undefined || result.isError ? result : { ...result, content: `The user changed the text before approving. What was typed: ${JSON.stringify(edit)}\n${result.content}` };
}

/** What a call returned, unless it ended on a site the user keeps the agent off: a switched tab, a redirect, a link. */
async function withheld(ctx: ToolContext, opts: CallPolicy, call: ToolCall, result: ToolResult): Promise<ToolResult> {
  if (!opts.siteRule || result.done || (OFF_PAGE.has(call.name) && call.name !== "switch_tab")) return result;
  const site = await currentHost(ctx);
  return opts.siteRule(site) === "never" ? { content: BLOCKED(site), isError: true } : result;
}

/** prepareCall, the approval if needed, and finishCall in one step: for clients without a UI loop. */
export async function callTool(ctx: ToolContext, opts: CallPolicy, call: ToolCall): Promise<ToolResult> {
  if (call.name === BATCH) return callBatch(ctx, opts, call);
  if (call.name === READ_PAGES) return readPages(ctx, opts, call);
  if (call.name === SCRIPT) {
    const problem = checkCall(call);
    if (problem) return { content: problem, isError: true };
    // A script's typing and editing keys skip reading the page back (tools.ts, edited).
    const outer = ctx.quiet;
    ctx.quiet = true;
    let opened = false;
    try {
      const result = await runScript(String(call.args.code), (step) => {
        opened ||= step.name === "open_tab";
        return callTool(ctx, opts, step);
      }, call.id);
      // The script sees what open_tab returns; the agent sees only what the script logs.
      const reminder = opened ? tabsReminder(ctx) : "";
      return reminder ? { ...result, content: `${result.content}\n\n${reminder}` } : result;
    } finally {
      ctx.quiet = outer;
    }
  }
  const prepared = await prepareCall(ctx, opts, call);
  if (prepared.kind === "answer") return prepared.result;
  const approved = prepared.decision === "ask" ? await opts.approve(prepared.request) : null;
  return finishCall(ctx, opts, prepared, approved);
}

export const BATCH = "batch";
const BATCHABLE = new Set(["click", "click_at", "type", "select", "press", "scroll", "hover", "drag", "type_text", "wait_for", "navigate", "back", "open_tab", "switch_tab", "close_tab", "find", "snapshot"]);
/** Actions whose answer is the point: a batch gives it back wherever in the list they stand. */
const BATCH_READS = new Set(["find", "snapshot"]);
const MAX_BATCH = 25;

/**
 * Several actions in one call, to save a model turn each. Every action goes through callTool, so
 * each is checked, approved (or declined) and audited exactly as on its own. The batch stops at
 * the first error or decline and returns what that action returned, with what ran before it.
 */
async function callBatch(ctx: ToolContext, opts: CallPolicy, call: ToolCall): Promise<ToolResult> {
  const list = call.args.actions;
  if (!Array.isArray(list) || list.length === 0) return { content: "actions must be a list of { name, args }", isError: true };
  if (list.length > MAX_BATCH) return { content: `batch takes at most ${MAX_BATCH} actions`, isError: true };
  for (const [i, a] of list.entries()) {
    const name = (a as { name?: unknown })?.name;
    if (typeof name !== "string" || !BATCHABLE.has(name)) return { content: `action ${i + 1}: batch can run ${[...BATCHABLE].join(", ")}`, isError: true };
  }
  const done: string[] = [];
  const read: string[] = [];
  let last: ToolResult = { content: "" };
  for (const [i, a] of list.entries()) {
    const { name, args } = a as { name: string; args?: unknown };
    const step: ToolCall = { id: `${call.id}.${i + 1}`, name, args: args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {} };
    const intermediate = i < list.length - 1 && !BATCH_READS.has(name);
    const prevBatching = ctx.batching;
    if (intermediate) ctx.batching = true;
    try {
      last = await callTool(ctx, opts, step);
    } finally {
      ctx.batching = prevBatching;
    }
    if (last.isError) {
      const before = done.length ? `Ran ${done.join(", ")}; then ` : "";
      return { ...last, content: [...read, `${before}action ${i + 1} (${name}) stopped the batch:\n${last.content}`].join("\n\n") };
    }
    done.push(name);
    if (BATCH_READS.has(name) && i < list.length - 1) read.push(`Action ${i + 1} (${name}):\n${last.content}`);
  }
  return { ...last, content: [`Ran ${done.length} actions (${done.join(", ")}).`, ...read, last.content].join("\n\n") };
}

/** For a drag onto an element: that element, from the last snapshot or read live. */
async function dropTarget(ctx: ToolContext, call: ToolCall): Promise<Target | undefined> {
  if (call.name !== "drag" || typeof call.args.to !== "string") return undefined;
  const onto = { ...call, args: { ref: call.args.to } };
  return describeTarget(ctx, onto) ?? (await liveTarget(ctx, onto));
}

function hostOf(url: string): string {
  try {
    return new URL(/^[a-z]+:/i.test(url) ? url : `https://${url}`).hostname;
  } catch {
    return url;
  }
}

export async function currentHost(ctx: ToolContext): Promise<string> {
  const cached = ctx.tab ? recentLayout(ctx.tab)?.url : undefined;
  const url = cached || (ctx.tab ? await ctx.tab.url().catch(() => "") : "");
  try {
    return new URL(url).hostname || "a new tab";
  } catch {
    return "a new tab";
  }
}

function verb(call: ToolCall): string {
  return ({ click: "Click", type: "Type into", select: "Choose in", press: `Press ${call.args.key} in`, upload: "Upload to", drag: "Drag", click_at: "Click", repl: "Run a script" } as Record<string, string>)[call.name] ?? call.name;
}

function summarizeArgs(call: ToolCall): string {
  if (call.name === "click_at") return `the point ${call.args.x}, ${call.args.y}`;
  if (call.name === "repl") return `(${String(call.args.code ?? "").length} characters of code)`;
  if (appTool(call.name)) return [call.args.command, ...((call.args.args as string[] | undefined) ?? [])].join(" ");
  if (call.name === "sign_in") return "a saved login";
  if (call.name === "fill_card") return "a saved card";
  if (call.name === "fill_code") return "an authenticator code";
  return "";
}

export function label(call: ToolCall, target: Target | undefined, site: string): string {
  const what = target ? `${target.role} "${target.name}"` : "";
  switch (call.name) {
    case "navigate":
    case "open_tab":
      try {
        return `Opened ${new URL(/^[a-z]+:\/\//i.test(String(call.args.url)) ? String(call.args.url) : `https://${call.args.url}`).hostname}`;
      } catch {
        return `Opened ${call.args.url}`;
      }
    case "click": return `Clicked ${what}`;
    case "type": return `Typed into ${what}`;
    case "select": return `Chose "${call.args.value}" in ${what}`;
    case "press": return `Pressed ${call.args.key}`;
    case "scroll": return "Scrolled";
    case "hover": return target || call.args.ref !== undefined ? `Pointed at ${what}` : `Pointed at ${call.args.x}, ${call.args.y}`;
    case "drag": return `Dragged ${what}`;
    case "upload": return `Attached ${(call.args.paths as string[]).length} file(s)`;
    case "back": return "Went back";
    case "snapshot": return `Read ${site}`;
    case "screenshot": return `Looked at ${site}`;
    case "click_at": return `Clicked at ${call.args.x}, ${call.args.y}`;
    case "type_text": return "Typed text";
    case "save_pdf": return `Saved ${site} as a PDF`;
    case "downloads": return "Checked downloads";
    case "network": return `Checked ${site}'s requests`;
    case "read_download": return `Read ${basename(String(call.args.path))}`;
    case "repl": return `Ran a script on ${site}`;
    case "wait_for": return `Waited for "${call.args.text}"${call.args.gone ? " to go" : ""}`;
    case "tabs": return "Listed tabs";
    case "switch_tab": return "Switched tabs";
    case "sign_in": return `Signed in to ${site}`;
    case "fill_card": return `Filled a saved card on ${site}`;
    case "fill_code": return `Filled a code on ${site}`;
    case "read_document": return documentLabel(String(call.args.url ?? ""));
    case "write_file": return `Saved ${basename(String(call.args.name ?? "a file"))}`;
    case "make_zip": return `Made ${String(call.args.name ?? "a zip").replace(/(\.zip)?$/i, ".zip")}`;
    case "find": return call.args.role || call.args.name ? `Looked for ${[call.args.role, call.args.name ? `"${call.args.name}"` : ""].filter(Boolean).join(" ")}` : "Looked through the page";
    default: return toolWords(call.name);
  }
}

/** "Read Admissions Guide.pdf" from a document's link, or the site when the link names no file. */
function documentLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const file = decodeURIComponent(basename(parsed.pathname));
    return file && /\.\w{2,5}$/.test(file) ? `Read ${file}` : `Read a document on ${parsed.hostname}`;
  } catch {
    return "Read a document";
  }
}

