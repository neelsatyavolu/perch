import { afterAll, beforeAll, expect, test } from "bun:test";
import { newToolContext, type ToolContext } from "../src/agent/tools";
import { callTool, type ApprovalRequest, type CallPolicy } from "../src/agent/session";
import { secondLook, settledKey, wentAhead } from "../src/app/guard-gate";
import { setup } from "./helpers";

const request = (more: Partial<ApprovalRequest> = {}): ApprovalRequest => ({ call: { id: "c", name: "click", args: {} }, kind: "risky", site: "khanacademy.org", summary: 'Click button "Submit"', target: { role: "button", name: "Submit" }, guardOnly: true, effect: "hand-in", ...more });
const signal = new AbortController().signal;
const asked = { asks: ["do my practice"] };

test("only a step that sends or gives nothing away is settled for the rest of a run", () => {
  expect(settledKey(request())).toBeTruthy();
  expect(settledKey(request())).toBe(settledKey(request({ call: { id: "d", name: "click", args: { ref: "e9" } } })));
  expect(settledKey(request({ site: "other.org" }))).not.toBe(settledKey(request()));
  for (const effect of ["send", "delete", "account", "authorize", "upload", "book", "address", "unknown", undefined] as const) expect(settledKey(request({ effect }))).toBeNull();
  expect(settledKey(request({ guardOnly: undefined }))).toBeNull();
});

test("the card shows when there is no model, nothing asked, a refusal or a failure", async () => {
  const yes = async () => ({ allow: true, reason: "You asked" });
  expect(await secondLook(yes, asked, request(), signal)).toBe('Went ahead with "Submit": You asked');
  expect(await secondLook(undefined, asked, request(), signal)).toBeNull();
  expect(await secondLook(yes, { asks: [] }, request(), signal)).toBeNull();
  expect(await secondLook(yes, asked, request({ guardOnly: undefined }), signal)).toBeNull();
  expect(await secondLook(async () => ({ allow: false, reason: "" }), asked, request(), signal)).toBeNull();
  expect(await secondLook(async () => Promise.reject(new Error("down")), asked, request(), signal)).toBeNull();
  expect(wentAhead(request({ target: { role: "button", name: "x".repeat(90) } })).length).toBeLessThan(90);
});

let env: Awaited<ReturnType<typeof setup>>;
let ctx: ToolContext;
beforeAll(async () => { env = await setup(); ctx = await newToolContext(env.browser); });
afterAll(async () => { await ctx.close(); await env.teardown(); });

const PAGE = `<title>Compose</title><div id="bar"><button onclick="document.title='Sent'">Send</button></div>`;
const redraw = (html: string) => ctx.tab!.evaluate(`document.getElementById('bar').innerHTML = ${JSON.stringify(html)}`);
const SEND = `<button onclick="document.title='Sent again'">Send</button>`;

async function approveWhile(work: () => Promise<unknown>, html = PAGE): Promise<{ content: string; cards: number }> {
  let cards = 0;
  const policy: CallPolicy = { mode: "ask", audit: { append: async () => undefined } as unknown as CallPolicy["audit"], approve: async () => (cards++, await work(), true) };
  if (!ctx.tab) await callTool(ctx, policy, { id: "o", name: "open_tab", args: { url: env.site.url("/mail.html") } });
  await ctx.tab!.navigate(`data:text/html,${encodeURIComponent(html)}`);
  const page = await callTool(ctx, policy, { id: "s", name: "snapshot", args: {} });
  const ref = page.content.match(/button "Send" \[ref=(e\d+)\]/)![1]!;
  const r = await callTool(ctx, policy, { id: "c", name: "click", args: { ref } });
  return { content: r.content, cards };
}

test("a page that redraws its button while the card waits still gets the click the user approved", async () => {
  const r = await approveWhile(() => redraw(SEND));
  expect(r.cards).toBe(1);
  expect(await ctx.tab!.title()).toBe("Sent again");
});

test("an approval never lands on a different button, or on one of two that look the same", async () => {
  await approveWhile(() => redraw(`<button onclick="document.title='Deleted'">Delete</button>`));
  expect(await ctx.tab!.title()).toBe("Compose");
  await approveWhile(() => redraw(SEND + SEND));
  expect(await ctx.tab!.title()).toBe("Compose");
  // Two when it was approved, one left: the one left may belong to another record.
  await approveWhile(() => redraw(SEND), PAGE.replace("</div>", `${SEND}</div>`));
  expect(await ctx.tab!.title()).toBe("Compose");
});

test("an approval does not carry over to a page that loaded meanwhile, even one with the same button", async () => {
  const next = `<title>Other</title><button onclick="document.title='Sent elsewhere'">Send</button>`;
  const r = await approveWhile(() => ctx.tab!.navigate(`data:text/html,${encodeURIComponent(next)}`));
  expect(r.content).toContain("another page loaded");
  expect(await ctx.tab!.title()).toBe("Other");
});

test("a tab or redirect that lands on a never-touch site gives the agent none of its text", async () => {
  const policy: CallPolicy = { mode: "skip", audit: { append: async () => undefined } as unknown as CallPolicy["audit"], approve: async () => true };
  await callTool(ctx, policy, { id: "a", name: "open_tab", args: { url: env.site.url("/mail.html") } });
  const id = ctx.tab!.id;
  await callTool(ctx, policy, { id: "b", name: "open_tab", args: { url: "about:blank" } });
  const never = { ...policy, siteRule: (host: string) => (host === "127.0.0.1" ? ("never" as const) : undefined) };
  const r = await callTool(ctx, never, { id: "c", name: "switch_tab", args: { id } });
  expect(r).toEqual({ content: "Blocked: the user does not allow the agent to act on 127.0.0.1.", isError: true });
});

test("the second look and the card see the whole address that is asked about", async () => {
  const seen: ApprovalRequest[] = [];
  const policy: CallPolicy = { mode: "guard", audit: { append: async () => undefined } as unknown as CallPolicy["audit"], approve: async (r) => (seen.push(r), false) };
  await callTool(ctx, policy, { id: "n", name: "navigate", args: { url: `https://x.example/?d=${"secret-".repeat(40)}` } });
  expect(seen[0]!.summary).toStartWith("Open https://x.example/?d=secret-secret-");
});
