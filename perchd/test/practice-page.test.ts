import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ApprovalRequest } from "../src/agent/session";
import { callTool } from "../src/agent/session";
import { newToolContext } from "../src/agent/tools";
import { describeApproval } from "../src/app/approval-card";
import { startArtifactServer } from "../src/app/artifact-server";
import { setup } from "./helpers";

let env: Awaited<ReturnType<typeof setup>>;
const server = startArtifactServer({ store: {} as never, frameAncestors: [], browserScheme: true });
beforeAll(async () => { env = await setup(); });
afterAll(async () => {
  server.stop();
  await env.teardown();
});

/** Fills in the practice order in `mode` and presses Place order; `answer` is what the person says. */
async function order(mode: "guard" | "skip", answer: boolean) {
  const ctx = await newToolContext(env.browser);
  const asked: ApprovalRequest[] = [];
  const policy = { mode, audit: { append: async () => undefined } as never, approve: async (r: ApprovalRequest) => (asked.push(r), answer) };
  const run = (name: string, args: Record<string, unknown>) => callTool(ctx, policy, { id: name, name, args });
  await run("navigate", { url: server.practiceUrl });
  const page = await run("snapshot", {});
  const ref = (what: string) => page.content.match(new RegExp(`${what}[^\\n]*?\\[ref=(e\\d+)\\]`))![1]!;
  await run("type", { ref: ref('textbox "Name"'), text: "Sam" });
  await run("click", { ref: ref('checkbox "Mushrooms"') });
  const beforeOrder = asked.length;
  await run("click", { ref: ref('button "Place order"') });
  const receipt = await ctx.tab!.evaluate<boolean>(`!document.getElementById("receipt").hidden`);
  await ctx.close();
  return { beforeOrder, asked, receipt };
}

for (const mode of ["guard", "skip"] as const) {
  test(`in ${mode}, filling in the practice order runs and placing it asks, with the real total`, async () => {
    const { beforeOrder, asked, receipt } = await order(mode, true);
    expect(beforeOrder).toBe(0);
    expect(asked).toHaveLength(1);
    expect(describeApproval(asked[0]!, { id: "a", chatId: "c", runId: "r" })).toMatchObject({ kind: "payment", title: "Pay $17.00", confirm: "Place order" });
    expect(receipt).toBe(true);
  }, 30_000);
}

test("saying no leaves the practice order unplaced", async () => {
  expect((await order("guard", false)).receipt).toBe(false);
}, 30_000);
