import { afterAll, beforeAll, expect, test } from "bun:test";
import { newToolContext, runTool, UNCHANGED } from "../src/agent/tools";
import { RELOADED } from "../src/agent/changes";
import { wheelScroll } from "../src/page/scrolling";
import { setup } from "./helpers";

let env: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { env = await setup(); });
afterAll(async () => { await env.teardown(); });

const call = (name: string, args: Record<string, unknown> = {}) => ({ id: "c", name, args });
const refIn = (text: string, label: string) => {
  const m = text.match(new RegExp(`${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\[ref=(e\\d+)\\]`));
  if (!m) throw new Error(`no ${label} in\n${text}`);
  return m[1]!;
};

test("scrolling a lazy list says when more loaded and when the end is reached", async () => {
  const ctx = await newToolContext(env.browser);
  await runTool(ctx, call("navigate", { url: env.site.url("/lazy.html") }));
  const first = await runTool(ctx, call("scroll", { dy: 100_000 }));
  expect(first.content).toMatch(/^scrolled the page to \d+ of \d+ px; more content loaded at the end/);
  let last = first.content;
  // The end shows either way: the scroll that reached it says so, or, when the page settled into it
  // after the last load, the next scroll does not move.
  const end = /this is the end of the page|the page did not move: it is at the end/;
  for (let i = 0; i < 8 && !end.test(last); i++) last = (await runTool(ctx, call("scroll", { dy: 100_000 }))).content;
  expect(last).toMatch(end);
  expect(last).toContain("End of results");
  const again = await runTool(ctx, call("scroll", { dy: 500 }));
  expect(again.content).toStartWith("the page did not move: it is at the end");
  await ctx.close();
}, 30_000);

test("the end of a page is quick to call when nothing is loading, and waits for a list that is slow to load", async () => {
  const rows = (n: number) => `<div style="height:3000px">rows ${n}</div>`;
  const slow = Bun.serve({
    port: 0,
    fetch: async (req) => {
      if (new URL(req.url).pathname === "/more") {
        await Bun.sleep(2200);
        return new Response(rows(2));
      }
      const load = `let asked = false; addEventListener("scroll", () => { if (asked) return; asked = true; fetch("/more").then((r) => r.text()).then((t) => document.body.insertAdjacentHTML("beforeend", t)); });`;
      return new Response(`<!doctype html>${rows(1)}<script>${load}</script>`, { headers: { "content-type": "text/html" } });
    },
  });
  const tab = await env.browser.newTab(`http://127.0.0.1:${slow.port}/`);
  try {
    expect(await wheelScroll(tab, 100_000)).toContain("more content loaded at the end");
    const started = performance.now();
    expect(await wheelScroll(tab, 100_000)).toContain("this is the end of the page");
    expect(performance.now() - started).toBeLessThan(1400);
  } finally {
    await tab.close();
    slow.stop(true);
  }
}, 15_000);

test("a click that changes nothing is pointed out; one that does is not", async () => {
  const ctx = await newToolContext(env.browser);
  const opened = await runTool(ctx, call("navigate", { url: env.site.url("/lazy.html") }));
  const dead = await runTool(ctx, call("click", { ref: refIn(opened.content, 'button "Apply"') }));
  expect(dead.content).toContain(UNCHANGED);
  const live = await runTool(ctx, call("click", { ref: refIn(opened.content, 'checkbox "Rating 4 and up"') }));
  expect(live.content).not.toContain(UNCHANGED);
  await ctx.close();
});

test("a gone ref comes back with the page as it is now", async () => {
  const ctx = await newToolContext(env.browser);
  const opened = await runTool(ctx, call("navigate", { url: env.site.url("/mail.html") }));
  const maya = refIn(opened.content, 'link "Maya Chen · Design review Thursday?"');
  await runTool(ctx, call("click", { ref: refIn(opened.content, 'button "Refresh"') }));
  const gone = await runTool(ctx, call("click", { ref: maya }));
  expect(gone.isError).toBe(true);
  expect(gone.content).toStartWith(`ref ${maya} is gone`);
  expect(gone.content).toContain("Page: ");
  expect(gone.content).toContain('button "Compose"');
  await ctx.close();
});

test("a wheel scroll the page never acknowledges falls back to scrolling by script", async () => {
  const ctx = await newToolContext(env.browser);
  await runTool(ctx, call("navigate", { url: env.site.url("/long.html") }));
  const tab = ctx.tab!;
  const send = tab.send.bind(tab);
  // A covered window that draws no frames never answers wheel input.
  tab.send = ((method: string, params?: { type?: string }) =>
    method === "Input.dispatchMouseEvent" && params?.type === "mouseWheel" ? new Promise(() => undefined) : send(method, params)) as typeof tab.send;
  const started = Date.now();
  const result = await runTool(ctx, call("scroll", { dy: 600 }));
  expect(result.isError).toBeFalsy();
  expect(result.content).toMatch(/^scrolled the page to [1-9]\d* of \d+ px/);
  expect(Date.now() - started).toBeLessThan(10_000);
  tab.send = send;
  await ctx.close();
}, 30_000);

test("a filter click that only toggles its own button says the results did not update", async () => {
  const ctx = await newToolContext(env.browser);
  const opened = await runTool(ctx, call("navigate", { url: env.site.url("/results.html") }));
  const toggled = await runTool(ctx, call("click", { ref: refIn(opened.content, 'button "Virtual Visits"') }));
  expect(toggled.content).toContain('button "Virtual Visits"');
  expect(toggled.content).toContain("pressed=true");
  expect(toggled.content).toMatch(/Only 1 line of the page changed[^\n]*did not update/);
  const filtered = await runTool(ctx, call("click", { ref: refIn(opened.content, 'button "Telehealth only"') }));
  expect(filtered.content).not.toContain("did not update");
  expect(filtered.content).not.toContain(UNCHANGED);
  await ctx.close();
}, 30_000);

test("a Submit the browser refuses names the fields and its message, which the snapshot cannot show", async () => {
  const ctx = await newToolContext(env.browser);
  const opened = await runTool(ctx, call("navigate", { url: env.site.url("/results.html") }));
  const sent = await runTool(ctx, call("click", { ref: refIn(opened.content, 'button "Join the list"') }));
  expect(sent.content).toContain("did not send the form");
  expect(sent.content).toMatch(/Email: Please fill (out|in) this field/);
  await ctx.close();
}, 30_000);

test("a click whose handler throws reports the page's script error", async () => {
  const ctx = await newToolContext(env.browser);
  const opened = await runTool(ctx, call("navigate", { url: env.site.url("/results.html") }));
  const broken = await runTool(ctx, call("click", { ref: refIn(opened.content, 'button "Broken"') }));
  expect(broken.content).toContain("The page's own script failed");
  expect(broken.content).toContain("TypeError");
  await ctx.close();
}, 30_000);

test("a link that opens a new tab is followed into that tab", async () => {
  const ctx = await newToolContext(env.browser);
  const opened = await runTool(ctx, call("navigate", { url: env.site.url("/results.html") }));
  const first = ctx.tab!;
  const result = await runTool(ctx, call("click", { ref: refIn(opened.content, 'link "Open profile"') }));
  expect(result.content).toContain("opened a new tab");
  expect(result.content).toContain('button "Compose"');
  expect(ctx.tab).not.toBe(first);
  expect(ctx.owned).toContain(ctx.tab!);
  expect(result.content).not.toContain(UNCHANGED);
  await ctx.close();
}, 30_000);

test("a click in a text field, or a save that reloads the same page, is not called unchanged", async () => {
  const ctx = await newToolContext(env.browser);
  const opened = await runTool(ctx, call("navigate", { url: env.site.url("/reload.html") }));
  const field = await runTool(ctx, call("click", { ref: refIn(opened.content, 'textbox "Custom CSS"') }));
  expect(field.content).not.toContain(UNCHANGED);
  const saved = await runTool(ctx, call("click", { ref: refIn(opened.content, 'button "Save all"') }));
  expect(saved.content).not.toContain(UNCHANGED);
  expect(saved.content).toContain(RELOADED);
  const now = await runTool(ctx, call("snapshot"));
  const dead = await runTool(ctx, call("click", { ref: refIn(now.content, 'button "Does nothing"') }));
  expect(dead.content).toContain(UNCHANGED);
  await ctx.close();
}, 30_000);
