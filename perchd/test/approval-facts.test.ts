import { afterAll, beforeAll, expect, test } from "bun:test";
import { totalIn } from "../src/agent/approval-facts";
import type { ApprovalRequest } from "../src/agent/session";
import { callTool } from "../src/agent/session";
import { newToolContext } from "../src/agent/tools";
import { describeApproval } from "../src/app/approval-card";
import { setup } from "./helpers";

let env: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { env = await setup(); });
afterAll(async () => { await env.teardown(); });

/** The card for clicking `button` on a page made of `html`. */
async function cardFor(html: string, button: string) {
  const ctx = await newToolContext(env.browser);
  const seen: ApprovalRequest[] = [];
  const logged: unknown[] = [];
  const policy = { mode: "guard" as const, audit: { append: async (e: unknown) => void logged.push(e) } as never, approve: async (r: ApprovalRequest) => (seen.push(r), false) };
  await callTool(ctx, policy, { id: "n", name: "navigate", args: { url: env.site.url("/shop.html") } });
  await ctx.tab!.evaluate(`void (document.body.innerHTML = ${JSON.stringify(html)})`);
  const page = await callTool(ctx, policy, { id: "s", name: "snapshot", args: {} });
  const ref = page.content.match(new RegExp(`button "${button}"[^\\n]*?\\[ref=(e\\d+)\\]`))![1]!;
  await callTool(ctx, policy, { id: "c", name: "click", args: { ref } });
  await ctx.close();
  return { card: describeApproval(seen[0]!, { id: "a", chatId: "c", runId: "r" }), logged: JSON.stringify(logged) };
}

test("a purchase card gives the total and only what its own form sends", async () => {
  const { card, logged } = await cardFor(
    `<form><input name=q aria-label="Search trains" value="Kyoto"></form>
     <h2>Kodama 723</h2><p>Class: Green · Total ¥2,640 · Visa ending 4242</p>
     <form><label>Seat <select name=seat><option value=1>Window<option value=2 selected>Aisle</select></label>
     <label><input type=checkbox name=agree checked> I agree to the terms</label>
     <label><input type=checkbox name=insurance> Add insurance</label>
     <label><input type=radio name=meal value=a> Bento</label><label><input type=radio name=meal value=b checked> None</label>
     <button>Purchase</button></form>`,
    "Purchase",
  );
  expect(card).toMatchObject({ title: "Pay ¥2,640", confirm: "Purchase", kind: "payment" });
  expect(card.fields).toEqual([
    { label: "Seat", value: "Aisle" },
    { label: "I agree to the terms", value: "Yes" },
    { label: "meal", value: "None" },
  ]);
  expect(logged).not.toContain("2,640");
}, 30_000);

test("changing a password is not called a payment of the page's total", async () => {
  const { card } = await cardFor(`<p>Order total $42.18</p><form><label>New password <input type=password name=p autocomplete=new-password value=hunter22></label><label>Confirm new password <input type=password name=p2 autocomplete=new-password value=hunter22></label><button>Change password</button></form>`, "Change password");
  expect(card.kind).toBe("payment");
  expect(card.title).toBe('Click button "Change password"');
  expect(JSON.stringify(card)).not.toContain("hunter22");
}, 30_000);

test("a page's total is used only when there is one", () => {
  expect(totalIn("Subtotal $40.00\nShipping $2.18\nTotal\n$42.18")).toBe("$42.18");
  expect(totalIn("Total: 1.234,50 €")).toBe("1.234,50 €");
  expect(totalIn("Total (tax included) US$1,204.00.")).toBe("US$1,204.00");
  expect(totalIn("Item total $10 Item total $32 Order total $42")).toBe("$42");
  expect(totalIn("Total $10 … Total $32")).toBeUndefined();
  expect(totalIn("Sub-total $10")).toBeUndefined();
  expect(totalIn("Total nights 3, from $90")).toBeUndefined();
  expect(totalIn("Change your password")).toBeUndefined();
});
