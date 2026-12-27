import { afterAll, beforeAll, expect, test } from "bun:test";
import type { AuditEntry } from "../src/agent/audit";
import { callTool, type CallPolicy } from "../src/agent/session";
import { newToolContext, type ToolContext } from "../src/agent/tools";
import { setup } from "./helpers";

let env: Awaited<ReturnType<typeof setup>>;
let ctx: ToolContext;
const log: AuditEntry[] = [];
const policy = (more: Partial<CallPolicy> = {}): CallPolicy => ({ mode: "guard", approve: async () => false, audit: { append: async (e: AuditEntry) => void log.push(e) } as CallPolicy["audit"], ...more });
const read = (urls: unknown, more?: Partial<CallPolicy>) => callTool(ctx, policy(more), { id: "r", name: "read_pages", args: { urls } });

beforeAll(async () => { env = await setup(); ctx = await newToolContext(env.browser); });
afterAll(async () => { await ctx.close(); await env.teardown(); });

test("several pages load side by side and come back in order; their tabs close and the current one stays", async () => {
  await callTool(ctx, policy(), { id: "n", name: "navigate", args: { url: env.site.url("/mail.html") } });
  const [current, open] = [ctx.tab, (await env.browser.tabs()).length];
  log.length = 0;
  const started = Date.now();
  const slow = ["a", "b", "c", "d"].map((q) => env.site.url(`/slow-page?${q}`));
  const r = await read([...slow, env.site.url("/export.csv")]);
  // Each takes 0.8 s to answer, so one after another they would take over 3.2 s.
  expect(Date.now() - started).toBeLessThan(2800);
  expect(r.isError).toBeUndefined();
  expect([...(r.content.match(/^=== Page \d of 5: .*$/gm) ?? [])]).toEqual([...slow, env.site.url("/export.csv")].map((u, i) => `=== Page ${i + 1} of 5: ${u}`));
  expect(ctx.tab).toBe(current);
  expect((await env.browser.tabs()).length).toBe(open);
  expect(ctx.owned.length).toBe(1);
  // Every address is in the log. The file is on this Mac, which read_document never reads.
  expect(log.map((e) => `${e.action} ${e.result}`).sort()).toEqual(["open_tab error", ...Array(4).fill("open_tab ok")]);
});

test("each address follows the site rules, before it opens and where it lands; one refusal leaves the rest", async () => {
  const never = { siteRule: (host: string) => (host === "blocked.example" ? "never" as const : undefined) };
  const r = await read(["https://blocked.example/x", env.site.url("/shop.html")], never);
  expect(r.content).toContain("does not allow the agent to act on blocked.example");
  expect(r.content).toContain("=== Page 2 of 2");
  expect(r.isError).toBeUndefined();
  let asked = 0;
  const landed = await read([env.site.url("/redirect")], { siteRule: () => (asked++ ? "never" : undefined) });
  expect(landed).toMatchObject({ isError: true });
  expect(landed.content).toContain("Blocked");
});

test("an address carrying data asks first, and a bad list says what fits", async () => {
  const asked: string[] = [];
  const r = await read([`https://x.example/?d=${"a".repeat(300)}`], { approve: async (q) => (asked.push(q.site), false) });
  expect(asked).toEqual(["x.example"]);
  expect(r.content).toContain("declined");
  expect((await read([])).content).toContain("1 to 8");
  expect((await read(Array.from({ length: 9 }, (_, i) => `https://x.example/${i}`))).content).toContain("1 to 8");
  expect((await read("https://x.example")).isError).toBe(true);
});

test("a script can read pages too", async () => {
  const r = await callTool(ctx, policy(), { id: "s", name: "script", args: { code: `log((await read_pages(${JSON.stringify([env.site.url("/shop.html"), env.site.url("/mail.html")])})).match(/=== Page/g).length)` } });
  expect(r.content).toContain("\n2");
});
