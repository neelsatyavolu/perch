import { afterAll, beforeAll, expect, test } from "bun:test";
import { CANT_TELL, checkCall, describeTarget, newToolContext, runTool, TOOL_SPECS, UNCHANGED } from "../src/agent/tools";
import { setup } from "./helpers";
import { callTool } from "../src/agent/session";
import { AuditLog } from "../src/agent/audit";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let env: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { env = await setup(); });
afterAll(async () => { await env.teardown(); });

const call = (name: string, args: Record<string, unknown> = {}) => ({ id: "c", name, args });

test("every tool spec is a strict JSON Schema object", () => {
  const names = TOOL_SPECS.map((s) => s.name);
  expect(names).toEqual(["navigate", "snapshot", "find", "click", "type", "select", "press", "scroll", "drag", "hover", "upload", "write_file", "read_document", "make_zip", "wait_for", "back", "screenshot", "click_at", "repl", "type_text", "save_pdf", "network", "downloads", "read_download", "batch", "script", "read_pages", "tabs", "open_tab", "switch_tab", "close_tab", "sub_profile", "done", "sign_in", "fill_card", "fill_code"]);
  for (const spec of TOOL_SPECS) {
    const p = spec.parameters as { type: string; properties: Record<string, unknown>; required?: string[]; additionalProperties: boolean };
    expect(p.type).toBe("object");
    expect(p.additionalProperties).toBe(false);
    for (const key of p.required ?? []) expect(Object.keys(p.properties)).toContain(key);
    expect(spec.description.length).toBeLessThan(240);
  }
});

test("repl and script's js() say they read a copy of the page, and where live state is", () => {
  const describe = (name: string) => TOOL_SPECS.find((s) => s.name === name)!;
  const repl = describe("repl").description;
  expect(repl).toStartWith("Run JavaScript on a read-only copy of the page");
  expect(repl).toContain("no page scripts, frames or canvas, and media reads as stopped: for live state use snapshot or screenshot");
  expect(JSON.stringify(describe("script").parameters)).toContain("js(code) (runs code on a read-only copy of the page");
  expect(JSON.stringify(TOOL_SPECS)).not.toContain("in the page and return");
});

test("bad calls come back as plain errors", async () => {
  const ctx = await newToolContext(env.browser);
  expect(await runTool(ctx, call("fly"))).toMatchObject({ isError: true, content: 'unknown tool "fly"' });
  expect(await runTool(ctx, call("js", { code: "1" }))).toMatchObject({ isError: true, content: 'unknown tool "js": js() works only inside script. To run code on the page by itself, use repl' });
  expect(await runTool(ctx, call("click"))).toMatchObject({ isError: true, content: 'missing argument "ref"; click takes ref, confirm' });
  expect(await runTool(ctx, call("scroll", { direction: "down" }))).toMatchObject({ isError: true, content: 'unexpected argument "direction"; scroll takes dy (pixels, negative is up), ref' });
  expect(await runTool(ctx, call("click", { ref: 12 }))).toMatchObject({ isError: true, content: 'argument "ref" must be a string' });
  expect(await runTool(ctx, call("click", { ref: "e1", color: "red" }))).toMatchObject({ isError: true, content: 'unexpected argument "color"; click takes ref, confirm' });
  expect(await runTool(ctx, call("click", { __unparsed: "{ref:" }))).toMatchObject({ isError: true, content: 'the arguments for "click" were not valid JSON' });
  expect(await runTool(ctx, call("click", { ref: "e1)(" }))).toMatchObject({ isError: true, content: 'ref "e1)(" is not a valid ref; refs look like e12' });
  for (const url of ["javascript:alert(document.cookie)", "data:text/html,<script>1</script>", "file:///etc/passwd", "chrome://settings", "JavaScript:void 0"]) {
    expect(await runTool(ctx, call("navigate", { url }))).toMatchObject({ isError: true });
    expect(await runTool(ctx, call("open_tab", { url }))).toMatchObject({ isError: true });
  }
  expect(checkCall(call("navigate", { url: "javascript:1" }))).toBe("Perch's agent only opens http and https pages");
  // A local file points the agent to +, where the user can attach it.
  expect(checkCall(call("open_tab", { url: "file:///Users/me/Colleges/" }))).toContain("with + in the chat");
  await ctx.close();
});

test("an agent piling up tabs is told to close some, also when a script opened them", async () => {
  const ctx = await newToolContext(env.browser);
  const policy = { mode: "skip", approve: async () => ({ approved: true }), audit: new AuditLog(join(mkdtempSync(join(tmpdir(), "perch-tabs-")), "audit.jsonl")), client: "test" } as never;
  const url = env.site.url("/mail.html");
  const script = (n: number) => callTool(ctx, policy, call("script", { code: `for (let i = 0; i < ${n}; i++) await open_tab(${JSON.stringify(url)}); log("done")` }));
  expect((await script(5)).content).not.toContain("tabs open");
  expect((await script(1)).content).toContain("You have 6 tabs open. Close the ones you are done with");
  expect((await runTool(ctx, call("open_tab", { url }))).content).toContain("You have 7 tabs open");
  expect((await callTool(ctx, policy, call("script", { code: `log(1)` }))).content).not.toContain("tabs open");
  await ctx.close();
}, 30_000);

test("describeTarget notes when the element opens a menu", () => {
  const tab = {};
  const ctx = { tab, lastSnapshot: new Map([[tab, '- button "Book" [ref=e10] expanded=false\n- link "Deals" [ref=e11]']]) } as never;
  expect(describeTarget(ctx, call("click", { ref: "e10" }))).toEqual({ role: "button", name: "Book", expanded: false });
  expect(describeTarget(ctx, call("click", { ref: "e11" }))).toEqual({ role: "link", name: "Deals" });
});

test("found elements are escaped as the snapshot escapes them, so names with backslashes read back whole", async () => {
  const { foundText } = await import("../src/page/find");
  const tab = {};
  const text = foundText([{ ref: "e4", role: "link", name: 'C:\\ drive "home"\\' }], { name: "drive" });
  const ctx = { tab, lastSnapshot: new Map([[tab, text]]) } as never;
  expect(describeTarget(ctx, call("click", { ref: "e4" }))).toEqual({ role: "link", name: 'C:\\ drive "home"\\' });
});

test("navigate adds https when needed and returns a snapshot; click returns the page after", async () => {
  const ctx = await newToolContext(env.browser);
  const opened = await runTool(ctx, call("navigate", { url: env.site.url("/mail.html") }));
  expect(opened.isError).toBeFalsy();
  expect(opened.content).toContain('button "Compose"');
  const ref = opened.content.match(/button "Compose" \[ref=(e\d+)\]/)![1]!;
  expect(describeTarget(ctx, call("click", { ref }))).toEqual({ role: "button", name: "Compose" });
  const clicked = await runTool(ctx, call("click", { ref }));
  expect(clicked.content).toContain('clicked button "Compose"');
  expect(clicked.content).toContain('textbox "To"');
  expect(await runTool(ctx, call("navigate", { url: "localhost:1" }))).toMatchObject({ isError: true });
  await ctx.close();
});

test("a ref that matches nothing says so, and typing into a button is refused", async () => {
  const ctx = await newToolContext(env.browser);
  const opened = await runTool(ctx, call("navigate", { url: env.site.url("/mail.html") }));
  const audit = new AuditLog(join(mkdtempSync(join(tmpdir(), "perch-refs-")), "audit.jsonl"));
  // No one to ask (approve always says no): a missing ref must not read as the user declining.
  const policy = { mode: "guard" as const, approve: async () => false, audit };
  expect(await callTool(ctx, policy, call("click", { ref: "e999" }))).toMatchObject({ isError: true, content: "No element e999 on this page. Take a new snapshot for the current refs." });
  const button = opened.content.match(/button "Compose" \[ref=(e\d+)\]/)![1]!;
  const typed = await runTool(ctx, call("type", { ref: button, text: "hello" }));
  expect(typed).toMatchObject({ isError: true });
  expect(typed.content).toContain("isn't a text field");
  await ctx.close();
});

test("repl, screenshot, wait_for and tabs", async () => {
  const ctx = await newToolContext(env.browser);
  await runTool(ctx, call("navigate", { url: env.site.url("/shop.html") }));
  expect((await runTool(ctx, call("repl", { code: "return document.title" }))).content).toBe('"Northwind Shop"');
  const shot = await runTool(ctx, call("screenshot"));
  expect(shot.image?.length).toBeGreaterThan(1000);
  expect((await runTool(ctx, call("wait_for", { text: "Travel adapter" }))).isError).toBeFalsy();
  const opened = await runTool(ctx, call("open_tab", { url: env.site.url("/mail.html") }));
  expect(opened.content).toContain("Mailroom");
  const interactiveNav = await runTool(ctx, call("navigate", { url: env.site.url("/article.html"), interactive: true }));
  expect(interactiveNav.isError).toBeFalsy();
  expect(interactiveNav.content).toContain('link "Pear"');
  expect(interactiveNav.content).not.toContain("The meeting moved to Room 12.");
  const interactiveOpen = await runTool(ctx, call("open_tab", { url: env.site.url("/article.html"), interactive: true }));
  expect(interactiveOpen.isError).toBeFalsy();
  expect(interactiveOpen.content).toContain('link "Pear"');
  expect(interactiveOpen.content).not.toContain("The meeting moved to Room 12.");
  await runTool(ctx, call("close_tab"));
  const listed = await runTool(ctx, call("tabs"));
  expect(listed.content).toMatch(/\* .*article\.html/);
  const shopId = listed.content.match(/(\S+) Northwind Shop/)![1]!;
  expect((await runTool(ctx, call("switch_tab", { id: shopId }))).content).toContain("Travel adapter");
  await ctx.close();
});

test("close_tab with all closes the agent's tabs except the ones it keeps", async () => {
  const user = await env.browser.newTab(env.site.url("/news.html"));
  const ctx = await newToolContext(env.browser);
  await runTool(ctx, call("open_tab", { url: env.site.url("/shop.html") }));
  await runTool(ctx, call("open_tab", { url: env.site.url("/mail.html") }));
  await runTool(ctx, call("open_tab", { url: env.site.url("/form.html") }));
  const [shop, mail, form] = ctx.owned.map((t) => t.id) as [string, string, string];

  // A mistyped id closes nothing: the page it meant to keep would be lost.
  expect(await runTool(ctx, call("close_tab", { all: true, keep: ["nope"] }))).toMatchObject({ isError: true });
  expect(await runTool(ctx, call("close_tab", { all: true, id: shop }))).toMatchObject({ isError: true });
  expect(await runTool(ctx, call("close_tab", { keep: [shop] }))).toMatchObject({ isError: true });
  expect(ctx.owned).toHaveLength(3);

  const closed = await runTool(ctx, call("close_tab", { all: true, keep: ["current", mail] }));
  expect(closed.content).toContain("closed 1 tab");
  expect(closed.content).toContain(form);
  // Chromium drops a closing tab from its list a moment later.
  const openIds = async () => (await env.browser.tabs()).map((t) => t.id);
  for (let i = 0; i < 100 && (await openIds()).includes(shop); i++) await Bun.sleep(50);
  const open = await openIds();
  expect(open).toEqual(expect.arrayContaining([user.id, mail, form]));
  expect(open).not.toContain(shop);

  // Later work opens a new tab rather than replacing a kept page, and clearing up again leaves it.
  await runTool(ctx, call("navigate", { url: env.site.url("/article.html") }));
  expect(ctx.owned).toHaveLength(3);
  await runTool(ctx, call("close_tab", { all: true }));
  expect(ctx.owned.map((t) => t.id)).toEqual([mail, form]);
  await runTool(ctx, call("close_tab", { id: mail }));
  expect(ctx.owned.map((t) => t.id)).toEqual([form]);
  await ctx.close();
  await user.close();
}, 30_000);

test("switch_tab takes a word from the tab when the model has no id", async () => {
  const ctx = await newToolContext(env.browser);
  await runTool(ctx, call("navigate", { url: env.site.url("/shop.html") }));
  await runTool(ctx, call("open_tab", { url: env.site.url("/mail.html") }));
  expect((await runTool(ctx, call("switch_tab", { id: "northwind" }))).content).toContain("Travel adapter");
  const missing = await runTool(ctx, call("switch_tab", { id: "reddit" }));
  expect(missing.isError).toBe(true);
  expect(missing.content).toContain('no tab has the id "reddit". Pass one of these ids:');
  expect(missing.content).toMatch(/Mailroom/);
  await ctx.close();
});

test("done returns the final answer", async () => {
  const ctx = await newToolContext(env.browser);
  expect(await runTool(ctx, call("done", { answer: "Sent the reply." }))).toEqual({ content: "Sent the reply.", done: true });
  await ctx.close();
});

test("write_file saves into the chat's own folder and nowhere else", async () => {
  const { existsSync, readFileSync } = await import("node:fs");
  const ctx = await newToolContext(env.browser);
  const made = await runTool(ctx, call("write_file", { name: "resume.txt", content: "Maya Chen, designer" }));
  const path = made.content.match(/saved (\S+)/)![1]!;
  expect(path.startsWith(ctx.workDir)).toBe(true);
  expect(readFileSync(path, "utf8")).toBe("Maya Chen, designer");
  const escaped = await runTool(ctx, call("write_file", { name: "../../etc/evil", content: "x" }));
  expect(escaped.content).toMatch(/saved (\S+)/);
  expect(escaped.content.match(/saved (\S+)/)![1]!.startsWith(ctx.workDir)).toBe(true);
  expect(existsSync("/etc/evil")).toBe(false);
  await ctx.close();
  expect(existsSync(ctx.workDir)).toBe(false);
});

test("wait_for can wait a few seconds and returns the page after", async () => {
  const ctx = await newToolContext(env.browser);
  await runTool(ctx, call("navigate", { url: env.site.url("/shop.html") }));
  const started = Date.now();
  const waited = await runTool(ctx, call("wait_for", { seconds: 1 }));
  expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  expect(waited.content).toContain("waited 1 s");
  expect(waited.content).toContain("Page: Northwind Shop");
  expect(await runTool(ctx, call("wait_for", {}))).toMatchObject({ isError: true, content: "give text to wait for, or seconds to wait" });
  await ctx.close();
});

test("wait_for for text returns the page, and can wait for a loading message to go", async () => {
  const ctx = await newToolContext(env.browser);
  await runTool(ctx, call("navigate", { url: env.site.url("/acting.html") }));
  const gone = await runTool(ctx, call("wait_for", { text: "Loading results", gone: true, timeout_s: 3 }));
  expect(gone.isError).toBeFalsy();
  expect(gone.content).toStartWith('"Loading results" is gone from the page\n\nPage: Booking');
  const missing = await runTool(ctx, call("wait_for", { text: "never there", timeout_s: 0.3 }));
  expect(missing).toMatchObject({ isError: true });
  expect(missing.content).toContain("Page: Booking");
  await ctx.close();
});

test("the REPL says plainly that it has no network", async () => {
  const ctx = await newToolContext(env.browser);
  await runTool(ctx, call("navigate", { url: env.site.url("/shop.html") }));
  for (const code of ["return await (await fetch('/w/api.php')).text()", "return await (await fetch('https://example.com/data.json')).json()"]) {
    const r = await runTool(ctx, call("repl", { code }));
    expect(r.isError).toBe(true);
    expect(r.content).toContain("the REPL has no network access");
    expect(r.content).toContain("navigate");
  }
  await ctx.close();
});

test("network lists the page's requests, filters them, and starts over on a new page", async () => {
  const ctx = await newToolContext(env.browser);
  await runTool(ctx, call("navigate", { url: env.site.url("/portal.html") }));
  await runTool(ctx, call("click", { ref: (await runTool(ctx, call("find", { role: "link", name: "Eastern Part of Cities" }))).content.match(/ref=(e\d+)/)![1] }));
  await runTool(ctx, call("wait_for", { text: "Brainstorm doc" }));
  const all = await runTool(ctx, call("network"));
  expect(all.isError).toBeFalsy();
  expect(all.content).toMatch(/^GET 200 Document text\/html .*\/portal\.html$/m);
  expect(all.content).toMatch(/^GET 200 Fetch application\/json .* \d+ ms .*\/api\/group\/1$/m);
  const api = await runTool(ctx, call("network", { filter: "/API/" }));
  expect(api.content).toStartWith("1 request matching (of ");
  expect(api.content).not.toContain("portal.html");
  expect((await runTool(ctx, call("network", { type: "fetch" }))).content).toContain("/api/group/1");
  expect((await runTool(ctx, call("network", { failed: true }))).content).toStartWith("No requests matching");
  await runTool(ctx, call("navigate", { url: env.site.url("/no-such-page.html") }));
  const missing = await runTool(ctx, call("network"));
  expect(missing.content).not.toContain("/api/group/1");
  expect((await runTool(ctx, call("network", { failed: true }))).content).toMatch(/^GET 404 Document .*\/no-such-page\.html$/m);
  expect(missing.content).toContain(", 1 failed");
  await ctx.close();
});

test("type_text types at the focus, save_pdf writes a PDF to Downloads, downloads lists it", async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "perch-dl-"));
  const before = process.env.PERCH_DOWNLOADS_DIR;
  process.env.PERCH_DOWNLOADS_DIR = dir;
  const ctx = await newToolContext(env.browser);
  try {
    await runTool(ctx, call("navigate", { url: env.site.url("/canvas-editor.html") }));
    expect((await runTool(ctx, call("type_text", { text: "=SUM(A1:A3)" }))).isError).toBeFalsy();
    expect(await ctx.tab!.evaluate<string>("document.getElementById('cell').textContent")).toBe("=SUM(A1:A3)");
    const saved = await runTool(ctx, call("save_pdf", { name: "Cast bios" }));
    expect(saved.content).toBe(`saved ${join(dir, "Cast bios.pdf")}`);
    expect(readFileSync(join(dir, "Cast bios.pdf")).subarray(0, 5).toString()).toBe("%PDF-");
    expect((await runTool(ctx, call("save_pdf", { name: "Cast bios" }))).content).toBe(`saved ${join(dir, "Cast bios 2.pdf")}`);
    const listed = (await runTool(ctx, call("downloads"))).content;
    expect(listed).toContain(join(dir, "Cast bios 2.pdf"));
    expect(listed.indexOf("Cast bios 2.pdf")).toBeLessThan(listed.indexOf("Cast bios.pdf"));
  } finally {
    await ctx.close();
    if (before === undefined) delete process.env.PERCH_DOWNLOADS_DIR;
    else process.env.PERCH_DOWNLOADS_DIR = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

const refIn = (text: string, label: string) => {
  const m = text.match(new RegExp(`${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\[ref=(e\\d+)\\]`));
  if (!m) throw new Error(`no ${label} in\n${text}`);
  return m[1]!;
};

test("hover at a point opens a hover menu, which stays open for a click on its item", async () => {
  const ctx = await newToolContext(env.browser);
  await runTool(ctx, call("navigate", { url: env.site.url("/canvas-editor.html") }));
  await ctx.tab!.evaluate(`document.body.insertAdjacentHTML('beforeend', '<style>#m .fly { display: none } #m:hover .fly { display: block }</style><div id="m" style="position:fixed;left:0;top:300px;width:200px;background:#eee">Playtime<div class="fly"><button onclick="document.title = \\'Over 10\\'">Over 10 hours</button></div></div>')`);
  expect(await runTool(ctx, call("hover", {}))).toMatchObject({ isError: true, content: "give ref (an element) or x and y (screenshot pixels)" });
  const hovered = await runTool(ctx, call("hover", { x: 50, y: 305 }));
  expect(hovered.content).toStartWith("pointed at 50, 305 in the screenshot");
  const clicked = await runTool(ctx, call("click", { ref: refIn(hovered.content, 'button "Over 10 hours"') }));
  expect(clicked.isError).toBeFalsy();
  expect(await ctx.tab!.evaluate<string>("document.title")).toBe("Over 10");
  await ctx.close();
});

test("a click on a canvas says Perch can't tell whether it changed anything, not that nothing did", async () => {
  const ctx = await newToolContext(env.browser);
  await runTool(ctx, call("navigate", { url: env.site.url("/canvas-editor.html") }));
  await ctx.tab!.evaluate(`(() => {
    const c = document.createElement('canvas');
    c.width = 200; c.height = 100; c.style.cssText = 'position:fixed;left:300px;top:200px';
    c.addEventListener('click', (e) => c.getContext('2d').fillRect(e.offsetX, e.offsetY, 10, 10));
    document.body.appendChild(c);
  })()`);
  const drawn = await runTool(ctx, call("click_at", { x: 400, y: 250 }));
  expect(drawn.content).toContain(CANT_TELL);
  expect(drawn.content).not.toContain(UNCHANGED);
  const text = await runTool(ctx, call("click_at", { x: 20, y: 20 }));
  expect(text.content).toContain(UNCHANGED);
  await ctx.close();
});

test("a math editor's hidden field is clicked through its editor and typing is not called ignored", async () => {
  const ctx = await newToolContext(env.browser);
  await runTool(ctx, call("navigate", { url: env.site.url("/math-editor.html") }));
  const snap = await runTool(ctx, call("snapshot"));
  const ref = snap.content.match(/textbox "Answer area:" \[ref=(e\d+)\]/)![1];
  const clicked = await runTool(ctx, call("click", { ref }));
  expect(clicked.content).not.toMatch(/not visible/);
  expect(await ctx.tab!.evaluate<string>("document.activeElement.id")).toBe("ta");
  const typed = await runTool(ctx, call("type", { ref, text: "(-2,0)" }));
  expect(typed.content).not.toContain("still empty");
  expect(await ctx.tab!.evaluate<string>("document.getElementById('shown').textContent")).toBe("(-2,0)");
  await ctx.close();
});

test("an editing key is pressed without the wait for a popup or a second look", async () => {
  const ctx = await newToolContext(env.browser);
  await runTool(ctx, call("navigate", { url: env.site.url("/math-editor.html") }));
  await runTool(ctx, call("snapshot"));
  const started = Date.now();
  const r = await runTool(ctx, call("press", { key: "Backspace" }));
  expect(r.content).not.toContain(UNCHANGED);
  expect(Date.now() - started).toBeLessThan(RECHECK_FLOOR_MS);
  expect((await runTool(ctx, call("press", { key: "Escape" }))).content).toContain(UNCHANGED);
  await ctx.close();
});
const RECHECK_FLOOR_MS = 500;
