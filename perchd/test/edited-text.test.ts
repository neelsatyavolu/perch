import { afterAll, beforeAll, expect, test } from "bun:test";
import { rememberEdit, takeEdit } from "../src/agent/edited-text";
import { callTool, type ApprovalRequest } from "../src/agent/session";
import { newToolContext } from "../src/agent/tools";
import { describeApproval } from "../src/app/approval-card";
import { setup } from "./helpers";

let env: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { env = await setup(); });
afterAll(async () => { await env.teardown(); });

const request = (name: string, kind: ApprovalRequest["kind"] = "risky", field = "Message"): ApprovalRequest => ({ target: { role: "textbox", name: field }, call: { id: "1", name, args: { ref: "e1", text: "Hi Maya" } }, kind, site: "mail.example", summary: "" });

test("only text Perch types itself can be changed on its card, never a password or card field", () => {
  const ids = { id: "a", chatId: "c", runId: "r" };
  expect(describeApproval(request("type"), ids).editable).toBe(true);
  expect(describeApproval(request("type", "payment"), ids).editable).toBeUndefined();
  expect(describeApproval(request("click"), ids).editable).toBeUndefined();
  // Typing without Enter is a plain change even in a password box, so the field's own name decides.
  for (const name of ["Password", "Card number", "Security code", "", "Search", "Note: card number"]) expect(describeApproval(request("type", "change", name), ids).editable).toBeUndefined();
  for (const name of ["Message Body", "Write a reply…", "Add a comment", "Subject"]) expect(describeApproval(request("type", "change", name), ids).editable).toBe(true);
});

test("an edit belongs to its own request, even when two share a call id, and is used once", () => {
  const [a, b] = [request("type"), request("type")];
  rememberEdit(a, "Hi Maya, 3 works");
  expect(takeEdit(b)).toBeUndefined();
  expect(takeEdit(a)).toBe("Hi Maya, 3 works");
  expect(takeEdit(a)).toBeUndefined();
  rememberEdit(a, "Hi Maya");
  expect(takeEdit(a)).toBeUndefined();
});

test("the user's text is what gets typed, and the agent and the audit log are told", async () => {
  const ctx = await newToolContext(env.browser);
  const log: { detail?: string; approved: boolean | null }[] = [];
  const audit = { append: async (e: { detail?: string; approved: boolean | null }) => void log.push(e) } as never;
  await callTool(ctx, { mode: "skip", audit, approve: async () => true }, { id: "n", name: "navigate", args: { url: env.site.url("/shop.html") } });
  await ctx.tab!.evaluate(`document.body.innerHTML = '<label>Note <input id="n"></label>'`);
  const page = await callTool(ctx, { mode: "skip", audit, approve: async () => true }, { id: "s", name: "snapshot", args: {} });
  const ref = page.content.match(/textbox "Note"[^\n]*?\b(e\d+)\b/)?.[1] ?? page.content.match(/\b(e\d+)\b[^\n]*textbox "Note"/)?.[1];
  expect(ref).toBeTruthy();
  const typed = await callTool(ctx, { mode: "ask", audit, approve: async (r) => (rememberEdit(r, "see you at 4"), true) }, { id: "t", name: "type", args: { ref: ref!, text: "see you at 3" } });
  expect(typed.isError).toBeFalsy();
  expect(await ctx.tab!.evaluate<string>("document.getElementById('n').value")).toBe("see you at 4");
  expect(typed.content).toContain('What was typed: "see you at 4"');
  expect(log.at(-1)!.detail).toContain("see you at 4");
  await ctx.close();
});
