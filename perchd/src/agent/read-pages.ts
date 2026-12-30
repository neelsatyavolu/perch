/**
 * read_pages: several pages opened side by side, each in a tab of its own that closes again, and
 * their text returned together. Opening them one after another costs a page load each, and often a
 * model turn each. Every address is checked, approved and audited as open_tab checks one.
 */

import type { ToolCall } from "../models/types";
import type { Tab } from "../browser/tab";
import { BLOCKED, DECLINED, prepareCall, type CallPolicy, type Prepared } from "./session";
import { checkCall, openOrRead, type ToolContext, type ToolResult } from "./tools";

export const READ_PAGES = "read_pages";
const MAX_PAGES = 8;
/** Cap simultaneous tabs so 8-URL reads reuse 4 lightweight tabs instead of spiking 8 renderers/windows. */
const MAX_CONCURRENT = 4;
/** Text for all the pages together, shared evenly. */
const TOTAL_CHARS = 48_000;

/** A page's own text: its main part when that holds most of it, plus ISO dates from <relative-time>/<time> elements whose shadow text innerText drops. */
const PAGE_TEXT = `(() => {
  const body = document.body?.innerText ?? '';
  const mainEls = [...document.querySelectorAll('main, [role=main], article')].map((el) => ({ el, text: el.innerText })).sort((a, b) => b.text.length - a.text.length);
  const chosen = mainEls[0] && mainEls[0].text.length > body.length * 0.4 ? mainEls[0] : { el: document.body, text: body };
  let text = chosen.text.replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
  const root = chosen.el || document;
  const times = [...root.querySelectorAll('relative-time[datetime], time[datetime]')].slice(0, 20).map((t) => {
    const dt = (t.getAttribute('datetime') || '').trim();
    if (!dt) return '';
    const box = t.closest('section, article, li, tr, [class*="release"], [class*="Box"], div');
    const heading = box?.querySelector('h1, h2, h3, a[href*="/tag/"], a[href*="/releases/"]')?.textContent?.replace(/\\s+/g, ' ').trim()?.slice(0, 60) || '';
    const shown = (t.textContent || t.getAttribute('title') || '').replace(/\\s+/g, ' ').trim();
    return heading ? heading + ': ' + dt + (shown && shown !== dt ? ' (' + shown + ')' : '') : dt;
  }).filter(Boolean);
  if (times.length) {
    const unique = [...new Set(times)];
    text = '[Page timestamps]\\n' + unique.join('\\n') + '\\n\\n' + text;
  }
  return { title: document.title, url: location.href, host: location.hostname, text };
})()`;

type PageText = { title: string; url: string; host: string; text: string };

export async function readPages(ctx: ToolContext, opts: CallPolicy, call: ToolCall): Promise<ToolResult> {
  const problem = checkCall(call);
  if (problem) return { content: problem, isError: true };
  const urls = [...new Set((call.args.urls as string[]).map((u) => u.trim()).filter(Boolean))];
  if (!urls.length || urls.length > MAX_PAGES) return { content: `read_pages takes 1 to ${MAX_PAGES} addresses`, isError: true };
  const room = Math.floor(TOTAL_CHARS / urls.length);
  type Work =
    | { kind: "immediate"; result: ToolResult }
    | { kind: "fetch"; url: string; approved: boolean | null; entry: Extract<Prepared, { kind: "run" }>["entry"] };
  // Checked one at a time, so two approval cards never wait at once; read together in a bounded tab pool.
  const jobs: Work[] = [];
  for (const [i, url] of urls.entries()) {
    const step: ToolCall = { id: `${call.id}.${i + 1}`, name: "open_tab", args: { url } };
    const prepared = await prepareCall(ctx, opts, step);
    if (prepared.kind === "answer") {
      jobs.push({ kind: "immediate", result: prepared.result });
      continue;
    }
    const approved = prepared.decision === "ask" ? await opts.approve(prepared.request) : null;
    if (approved === false) {
      await opts.audit.append({ ...prepared.entry, approved, result: "declined" });
      jobs.push({ kind: "immediate", result: { content: DECLINED, isError: true } });
      continue;
    }
    jobs.push({ kind: "fetch", url, approved, entry: prepared.entry });
  }

  const results: ToolResult[] = new Array(urls.length);
  const queue: number[] = [];
  for (const [i, job] of jobs.entries()) {
    if (job.kind === "immediate") results[i] = job.result;
    else queue.push(i);
  }

  const workers = Math.min(MAX_CONCURRENT, queue.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      const tab = await ctx.browser.newTab(undefined, { lightweight: true });
      ctx.owned = [...ctx.owned, tab];
      try {
        while (cursor < queue.length) {
          const idx = queue[cursor++]!;
          const job = jobs[idx] as Extract<Work, { kind: "fetch" }>;
          const result = await textOf(ctx, opts, tab, job.url, room).catch(
            (e: unknown): ToolResult => ({ content: e instanceof Error ? e.message : String(e), isError: true }),
          );
          await opts.audit.append({ ...job.entry, approved: job.approved, result: result.isError ? "error" : "ok" });
          results[idx] = result;
        }
      } finally {
        ctx.owned = ctx.owned.filter((t) => t !== tab);
        await tab.close();
      }
    }),
  );

  return {
    content: results.map((r, i) => `=== Page ${i + 1} of ${urls.length}: ${urls[i]}\n${r.content}`).join("\n\n"),
    ...(results.every((r) => r.isError) ? { isError: true } : {}),
  };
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
