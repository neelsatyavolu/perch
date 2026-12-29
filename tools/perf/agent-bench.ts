/**
 * Repeatable microbenchmark for Perch's browser agent primitives:
 * snapshot latency & token size, click/type/batch latency, read_pages speed & peak processes/RAM,
 * repl latency, script QuickJS latency, and history token footprint.
 *
 *   bun run tools/perf/agent-bench.ts
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { History } from "../../perchd/src/agent/history";
import { callTool, type CallPolicy } from "../../perchd/src/agent/session";
import { newToolContext } from "../../perchd/src/agent/tools";
import { Browser } from "../../perchd/src/browser/browser";
import type { Message } from "../../perchd/src/models/types";
import { snapshot } from "../../perchd/src/page/snapshot";

const FORM_PAGE = `<!doctype html><meta charset=utf-8><title>Bench Form</title>
<nav aria-label="Main">
  ${Array.from({ length: 20 }, (_, i) => `<a href="#nav${i}">Nav Item ${i}</a>`).join("")}
</nav>
<main>
  <h1>Registration Form</h1>
  <form id="f">
    <label>First name <input id="fn" type="text"></label>
    <label>Last name <input id="ln" type="text"></label>
    <label>Email <input id="em" type="email"></label>
    <label>City <input id="ct" type="text"></label>
    <label>Notes <textarea id="nt"></textarea></label>
    <label><input id="cb" type="checkbox"> Agree</label>
    <button id="btn" type="button" onclick="document.getElementById('out').textContent='Saved '+document.getElementById('fn').value">Save</button>
  </form>
  <p id="out"></p>
  <section id="items">
    ${Array.from({ length: 80 }, (_, i) => `<article><h3>Product ${i}</h3><p>Description for product ${i} with specs and pricing $${(i + 1) * 10}.00</p><button type="button" onclick="this.textContent='Added'">Add ${i}</button></article>`).join("")}
  </section>
</main>`;

const ARTICLE_PAGE = (id: string) => `<!doctype html><meta charset=utf-8><title>Article ${id}</title>
<header><nav><a href="/">Home</a><a href="/news">News</a></nav></header>
<main><article><h1>Article ${id}: Benchmark Report</h1>
${Array.from({ length: 25 }, (_, i) => `<p>Paragraph ${i} of article ${id}: The quick brown fox jumps over the lazy dog with metric ${(i + 1) * 3.14}.</p>`).join("")}
</article></main>`;

function footprintMb(profile: string): { mb: number; processes: number } {
  const ps = spawnSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 64 << 20 }).stdout.split("\n");
  const rows = ps
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m![1]), ppid: Number(m![2]), cmd: m![3]! }));
  const mine = new Set(rows.filter((r) => r.cmd.includes(profile)).map((r) => r.pid));
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of rows) {
      if (!mine.has(r.pid) && mine.has(r.ppid)) {
        mine.add(r.pid);
        grew = true;
      }
    }
  }
  let kb = 0;
  for (const pid of mine) {
    const out = spawnSync("footprint", ["-p", String(pid), "--noCategories"], { encoding: "utf8" }).stdout;
    const m = out.match(/Footprint:\s+([\d.]+)\s+(KB|MB|GB)/);
    if (m) kb += Number(m[1]) * (m[2] === "GB" ? 1 << 20 : m[2] === "MB" ? 1024 : 1);
  }
  return { mb: Math.round(kb / 1024), processes: mine.size };
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/form") return new Response(FORM_PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
    if (pathname.startsWith("/article/")) return new Response(ARTICLE_PAGE(pathname.slice(9)), { headers: { "content-type": "text/html; charset=utf-8" } });
    return new Response("not found", { status: 404 });
  },
});
const url = (p: string) => `http://127.0.0.1:${server.port}${p}`;

const profile = mkdtempSync(join(tmpdir(), "perch-agent-bench-"));
const noAudit = { append: async () => {} } as never;
const policy: CallPolicy = { mode: "skip", approve: async () => true, audit: noAudit };

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const ms = (start: number) => Math.round(performance.now() - start);

async function run() {
  const browser = await Browser.launch({ userDataDir: profile });
  const ctx = await newToolContext(browser);
  try {
    // 1. Navigate + initial snapshot
    const tNav = performance.now();
    const navRes = await callTool(ctx, policy, { id: "1", name: "navigate", args: { url: url("/form") } });
    const navMs = ms(tNav);

    // 2. Repeated snapshot speed & char size
    const snapTimes: number[] = [];
    let snapChars = 0;
    for (let i = 0; i < 5; i++) {
      const t = performance.now();
      const s = await snapshot(ctx.tab!);
      snapTimes.push(ms(t));
      snapChars = s.text.length;
    }

    // Find refs from nav snapshot
    const refFor = (pattern: RegExp) => navRes.content.match(pattern)?.[1]!;
    const fnRef = refFor(/textbox "First name" \[ref=(e\d+)\]/);
    const lnRef = refFor(/textbox "Last name" \[ref=(e\d+)\]/);
    const emRef = refFor(/textbox "Email" \[ref=(e\d+)\]/);
    const ctRef = refFor(/textbox "City" \[ref=(e\d+)\]/);
    const cbRef = refFor(/checkbox "Agree" \[ref=(e\d+)\]/);
    const btnRef = refFor(/button "Save" \[ref=(e\d+)\]/);

    // 3. Single click latency (checkbox + button)
    const tClick1 = performance.now();
    const clickRes = await callTool(ctx, policy, { id: "c1", name: "click", args: { ref: cbRef } });
    const clickCheckboxMs = ms(tClick1);

    const tClick2 = performance.now();
    const saveRes = await callTool(ctx, policy, { id: "c2", name: "click", args: { ref: btnRef } });
    const clickButtonMs = ms(tClick2);

    // 4. Single type latency
    const tType = performance.now();
    await callTool(ctx, policy, { id: "t1", name: "type", args: { ref: fnRef, text: "Ada" } });
    const singleTypeMs = ms(tType);

    // 5. Batch 6 actions (4 types + checkbox + click)
    const tBatch = performance.now();
    const batchRes = await callTool(ctx, policy, {
      id: "b1",
      name: "batch",
      args: {
        actions: [
          { name: "type", args: { ref: fnRef, text: "Grace" } },
          { name: "type", args: { ref: lnRef, text: "Hopper" } },
          { name: "type", args: { ref: emRef, text: "grace@navy.mil" } },
          { name: "type", args: { ref: ctRef, text: "Arlington" } },
          { name: "click", args: { ref: cbRef } },
          { name: "click", args: { ref: btnRef } },
        ],
      },
    });
    const batch6Ms = ms(tBatch);

    // 6. REPL x5 latency + RAM impact
    const replTimes: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t = performance.now();
      await callTool(ctx, policy, { id: `r${i}`, name: "repl", args: { code: "return document.querySelectorAll('article').length" } });
      replTimes.push(ms(t));
    }
    const afterReplMem = footprintMb(profile);

    // 7. Script x5 latency
    const scriptTimes: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t = performance.now();
      await callTool(ctx, policy, { id: `s${i}`, name: "script", args: { code: "log(await js('document.title'))" } });
      scriptTimes.push(ms(t));
    }

    // 8. read_pages 6 pages latency + peak RAM/processes (no event-loop-blocking sampler during timing)
    const urls = Array.from({ length: 6 }, (_, i) => url(`/article/${i + 1}`));
    const tReadPages = performance.now();
    const rpRes = await callTool(ctx, policy, { id: "rp", name: "read_pages", args: { urls } });
    const readPages6Ms = ms(tReadPages);
    const endMem = footprintMb(profile);

    // 9. History token pressure over 20 steps of 10k-char pages
    const h = new History([{ role: "user", text: "Find the best option" }], { short: false });
    let totalSentChars = 0;
    for (let step = 0; step < 20; step++) {
      const m: Message = { role: "tool", callId: `c${step}`, name: "click", content: `clicked button\n\nPage: Bench (${url("/form")})\n${"a".repeat(10_000)}` };
      h.add({ role: "assistant", text: "", toolCalls: [{ id: `c${step}`, name: "click", args: { ref: "e1" } }] });
      h.add(m);
      totalSentChars += h.messages().reduce((s, msg) => s + ("content" in msg ? msg.content.length : msg.role === "user" ? msg.text.length : msg.text.length), 0);
    }

    console.log(
      JSON.stringify(
        {
          navMs,
          snapshotMedianMs: median(snapTimes),
          snapshotChars: snapChars,
          clickCheckboxMs,
          clickCheckboxResultChars: clickRes.content.length,
          clickButtonMs,
          clickButtonResultChars: saveRes.content.length,
          singleTypeMs,
          batch6Ms,
          batch6Ok: !batchRes.isError && batchRes.content.includes("Saved Grace"),
          replMedianMs: median(replTimes),
          afterReplMem,
          scriptMedianMs: median(scriptTimes),
          readPages6Ms,
          readPages6Ok: !rpRes.isError && rpRes.content.includes("Article 6"),
          endMem,
          history20StepTotalChars: totalSentChars,
          perchdRssMb: Math.round(process.memoryUsage.rss() / 1024 / 1024),
        },
        null,
        2,
      ),
    );
  } finally {
    await ctx.close();
    await browser.close();
    server.stop(true);
    rmSync(profile, { recursive: true, force: true });
  }
}

await run();
process.exit(0);
