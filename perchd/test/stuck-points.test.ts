import { afterAll, beforeAll, expect, test } from "bun:test";
import { newToolContext, focusedTarget, runTool, type ToolContext } from "../src/agent/tools";
import { setup } from "./helpers";

// Places where recent chats lost turns: each one failed, and the agent had to find a way round it.
let env: Awaited<ReturnType<typeof setup>>;
let ctx: ToolContext;
let page = "";
const call = (name: string, args: Record<string, unknown> = {}) => ({ id: "c", name, args });
const ref = (line: string) => page.slice(page.indexOf(line)).match(/\[ref=(e\d+)\]/)![1]!;
const status = () => ctx.tab!.evaluate<string>("document.getElementById('log').textContent");

beforeAll(async () => {
  env = await setup();
  ctx = await newToolContext(env.browser);
  await runTool(ctx, call("navigate", { url: env.site.url("/stuck-points.html") }));
  page = (await runTool(ctx, call("snapshot", { full: true }))).content;
});
afterAll(async () => { await ctx.close(); await env.teardown(); });

test("a dropdown's options are in the snapshot, so choosing one takes no extra turn", () => {
  const line = page.split("\n").find((l) => l.includes('combobox "Sign of f'))!;
  expect(line).toContain('options="positive | negative | zero (disabled)"');
  const long = page.split("\n").find((l) => l.includes('combobox "State'))!;
  expect(long).toContain("State number 1 | State number 2");
  expect(long).toContain("more");
  expect(long.length).toBeLessThan(500);
});

test("a wide button half under a chat widget is clicked where it shows", async () => {
  const r = await runTool(ctx, call("click", { ref: ref('button "Save choices"') }));
  expect(r.isError).toBeUndefined();
  expect(await status()).toBe("saved");
});

test("a button wholly under a floating chat widget is still pressed", async () => {
  const r = await runTool(ctx, call("click", { ref: ref('button "Continue to next question"') }));
  expect(r.isError).toBeUndefined();
  expect(await status()).toBe("continued");
});

test("a date cell drawn over its own button is clicked", async () => {
  const r = await runTool(ctx, call("click", { ref: ref('checkbox "December 24, 2026"') }));
  expect(r.isError).toBeUndefined();
  expect(await status()).toBe("picked 24");
});

test("typing into a read-only picker field opens its picker and shows the choices", async () => {
  const r = await runTool(ctx, call("type", { ref: ref('textbox "Passengers"'), text: "2" }));
  // An error, so a batch stops here instead of sending the form without the value.
  expect(r.isError).toBe(true);
  expect(r.content).toContain("read-only");
  expect(r.content).toContain('button "2 adults"');
});

test("an address that is a file is read instead of failing", async () => {
  const r = await runTool(ctx, call("navigate", { url: env.site.url("/export.csv") }));
  expect(r.content).toContain("read_document");
  expect(r.content).not.toContain("ERR_ABORTED");
});

test("with its middle covered, a row is not clicked on the Delete button it holds", async () => {
  await ctx.tab!.navigate(`data:text/html,${encodeURIComponent(`<title>Row</title><style>#row{position:relative;width:400px;height:60px}#row button{position:absolute;right:0;top:0;width:110px;height:60px}#top{position:absolute;left:0;top:0;width:290px;height:60px;background:#ddd;z-index:2}</style><div id=wrap style="position:relative"><div id=row role=button tabindex=0 aria-label="Open mail" onclick="document.title='Opened'"><button onclick="event.stopPropagation();document.title='Deleted'">Delete</button></div><div id=top role=dialog>Notice</div></div>`)}`);
  page = (await runTool(ctx, call("snapshot", { full: true }))).content;
  await runTool(ctx, call("click", { ref: ref('button "Open mail"') }));
  expect(await ctx.tab!.title()).not.toBe("Deleted");
});

test("a price drawn over its cell takes the click; another control laid there never does", async () => {
  const cell = (over: string) => `<title>Cell</title><div style="position:relative;width:120px;height:60px"><button style="width:120px;height:60px" onclick="document.title='Cell clicked'">Pick day</button>${over}</div>`;
  const cover = (attributes: string, text: string) => `<span ${attributes} onclick="document.title='Cover clicked'" style="position:absolute;inset:0">${text}</span>`;
  for (const [over, title] of [
    [cover("", "$40"), "Cover clicked"],
    [cover("", "Pay"), "Cell clicked"],
    [cover("role=link tabindex=0", "$40"), "Cell clicked"],
  ] as const) {
    await ctx.tab!.navigate(`data:text/html,${encodeURIComponent(cell(over))}`);
    page = (await runTool(ctx, call("snapshot", { full: true }))).content;
    await runTool(ctx, call("click", { ref: ref('button "Pick day"') }));
    expect(await ctx.tab!.title()).toBe(title);
  }
});

test("the focused element is named as what pressing it does", async () => {
  await ctx.tab!.navigate(`data:text/html,${encodeURIComponent(`<a id=a href="#x">Pay now</a><input id=b type=button value="Pay now">`)}`);
  for (const [id, role] of [["a", "link"], ["b", "button"]] as const) {
    await ctx.tab!.evaluate(`document.getElementById('${id}').focus()`);
    expect(await focusedTarget(ctx)).toEqual({ role, name: "Pay now", editable: id === "b" });
  }
});
