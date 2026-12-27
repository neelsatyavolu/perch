/**
 * read_pages: several pages opened side by side, each in a tab of its own that closes again, and
 * their text returned together. Opening them one after another costs a page load each, and often a
 * model turn each. Every address is checked, approved and audited as open_tab checks one.
 */

import type { ToolCall } from "../models/types";
import type { Tab } from "../browser/tab";
import { BLOCKED, DECLINED, prepareCall, type CallPolicy } from "./session";
import { checkCall, openOrRead, type ToolContext, type ToolResult } from "./tools";

export const READ_PAGES = "read_pages";
const MAX_PAGES = 8;
/** Text for all the pages together, shared evenly. */
const TOTAL_CHARS = 40_000;

/** A page's own text: its main part when that holds most of it, so menus and footers don't use up the room. */
const PAGE_TEXT = `(() => {
  const body = document.body?.innerText ?? '';
  const mains = [...document.querySelectorAll('main, [role=main], article')].map((el) => el.innerText).sort((a, b) => b.length - a.length);
  const text = mains[0] && mains[0].length > body.length * 0.4 ? mains[0] : body;
  return { title: document.title, url: location.href, host: location.hostname, text: text.replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim() };
})()`;

type PageText = { title: string; url: string; host: string; text: string };

export async function readPages(ctx: ToolContext, opts: CallPolicy, call: ToolCall): Promise<ToolResult> {
  const problem = checkCall(call);
  if (problem) return { content: problem, isError: true };
  const urls = [...new Set((call.args.urls as string[]).map((u) => u.trim()).filter(Boolean))];
  if (!urls.length || urls.length > MAX_PAGES) return { content: `read_pages takes 1 to ${MAX_PAGES} addresses`, isError: true };
  const room = Math.floor(TOTAL_CHARS / urls.length);
  // Checked one at a time, so two approval cards never wait at once; read together.
  const reads: (() => Promise<ToolResult>)[] = [];
  for (const [i, url] of urls.entries()) reads.push(await checked(ctx, opts, { id: `${call.id}.${i + 1}`, name: "open_tab", args: { url } }, room));
  const results = await Promise.all(reads.map((read) => read()));
  return {
    content: results.map((r, i) => `=== Page ${i + 1} of ${urls.length}: ${urls[i]}\n${r.content}`).join("\n\n"),
    ...(results.every((r) => r.isError) ? { isError: true } : {}),
  };
}

/** One address under the session's rules, as a read to start later. */
async function checked(ctx: ToolContext, opts: CallPolicy, call: ToolCall, room: number): Promise<() => Promise<ToolResult>> {
  const prepared = await prepareCall(ctx, opts, call);
  if (prepared.kind === "answer") return async () => prepared.result;
  const approved = prepared.decision === "ask" ? await opts.approve(prepared.request) : null;
  if (approved === false) {
    await opts.audit.append({ ...prepared.entry, approved, result: "declined" });
    return async () => ({ content: DECLINED, isError: true });
  }
  return async () => {
    const result = await readOne(ctx, opts, String(call.args.url), room).catch((e: unknown): ToolResult => ({ content: e instanceof Error ? e.message : String(e), isError: true }));
    await opts.audit.append({ ...prepared.entry, approved, result: result.isError ? "error" : "ok" });
    return result;
  };
}

async function readOne(ctx: ToolContext, opts: CallPolicy, url: string, room: number): Promise<ToolResult> {
  const tab = await ctx.browser.newTab();
  // Owned while it is open, so a session that ends meanwhile closes it.
  ctx.owned = [...ctx.owned, tab];
  try {
    return await textOf(ctx, opts, tab, url, room);
  } finally {
    ctx.owned = ctx.owned.filter((t) => t !== tab);
    await tab.close();
  }
}

async function textOf(ctx: ToolContext, opts: CallPolicy, tab: Tab, url: string, room: number): Promise<ToolResult> {
  const opened = await openOrRead(ctx, tab, url);
  if (typeof opened !== "string") return opened.content.length > room ? { ...opened, content: cut(opened.content, room) } : opened;
  // The address may have led to a site the user keeps the agent off, at once or by script.
  const off = (host: string) => opts.siteRule?.(host) === "never";
  const landed = await tab.evaluate<string>("location.hostname");
  if (off(landed)) return { content: BLOCKED(landed), isError: true };
  await tab.settle();
  const page = await tab.evaluate<PageText>(PAGE_TEXT);
  if (off(page.host)) return { content: BLOCKED(page.host), isError: true };
  const head = `${page.title} (${page.url})${opened ? `\n${opened}` : ""}`;
  return { content: `${head}\n\n${page.text ? cut(page.text, room) : "(no text; open the page to look at it)"}` };
}

function cut(text: string, room: number): string {
  return text.length <= room ? text : `${text.slice(0, room)}\n… ${(text.length - room).toLocaleString("en-US")} more characters; open the page, or read fewer at once, for the rest`;
}
