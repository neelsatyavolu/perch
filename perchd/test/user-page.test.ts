import { afterAll, beforeAll, expect, test } from "bun:test";
import { attachBorrowed, newToolContext, runTool } from "../src/agent/tools";
import { setup } from "./helpers";

let env: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { env = await setup(); });
afterAll(async () => { await env.teardown(); });

const go = (url: string) => ({ id: "c", name: "navigate", args: { url } });

test("a chat is stopped once from replacing the page the user is on with another site", async () => {
  const user = await newToolContext(env.browser);
  const here = env.site.url("/lazy.html");
  await runTool(user, go(here));
  const ctx = await newToolContext(env.browser);
  ctx.tab = await attachBorrowed(ctx, user.tab!.id);
  ctx.userPage = ctx.tab.id;
  // The same server under its other name counts as another site.
  const there = here.replace("127.0.0.1", "localhost");
  expect(there).not.toBe(here);

  expect((await runTool(ctx, go(env.site.url("/lazy.html?page=2")))).isError).toBeFalsy();
  const stopped = await runTool(ctx, go(there));
  expect(stopped.isError).toBe(true);
  expect(stopped.content).toContain("Use open_tab");
  expect(await ctx.tab.url()).toContain("127.0.0.1");
  // The user asked for it: the second try goes through.
  expect((await runTool(ctx, go(there))).isError).toBeFalsy();
  expect(await ctx.tab.url()).toContain("localhost");
  await ctx.close();
  await user.close();
}, 30_000);
