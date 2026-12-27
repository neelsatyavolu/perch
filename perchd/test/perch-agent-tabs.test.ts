/**
 * Agent tabs in a real Perch build (agent/agent_tabs.h): they open in the hidden agent window,
 * load, take clicks, and stay out of the user's tab list. Runs when PERCH_EXECUTABLE points at
 * a built Perch (…/Perch.app/Contents/MacOS/Perch); skipped otherwise.
 */

import { expect, test } from "bun:test";
import { newToolContext, runTool } from "../src/agent/tools";
import { Browser } from "../src/browser/browser";
import { Tab } from "../src/browser/tab";
import { startFixtures } from "./fixtures/server";
import { tempProfile } from "./helpers";

const executable = process.env.PERCH_EXECUTABLE;
const call = (name: string, args: Record<string, unknown> = {}) => ({ id: "c", name, args });

test.skipIf(!executable)("agent tabs open in Perch's hidden window, take clicks and stay out of the user's tabs", async () => {
  const site = startFixtures();
  const profile = tempProfile();
  const launched = await Browser.launch({ userDataDir: profile.dir, executable, headless: true, args: ["--no-first-run", "--use-mock-keychain"] });
  try {
    const browser = await Browser.adopt(launched.conn);
    expect(browser.agentTabs).toBe(true);
    const ctx = await newToolContext(browser);
    const opened = await runTool(ctx, call("navigate", { url: site.url("/grades.html") }));
    expect(opened.content).toContain("Grade Editor");
    const found = await runTool(ctx, call("find", { role: "button", name: "Add comment for Student 3 on Thu" }));
    const ref = found.content.match(/ref=(e\d+)/)![1];
    expect((await runTool(ctx, call("click", { ref }))).isError).toBeFalsy();
    expect(await ctx.tab!.evaluate<boolean>("document.getElementById('dialog').hidden === false")).toBe(true);
    const { tabs } = await launched.conn.send<{ tabs: { url: string }[] }>("Perch.getTabs");
    expect(tabs.some((t) => t.url.includes("grades"))).toBe(false);
  } finally {
    await launched.close();
    site.stop();
    profile.cleanup();
  }
}, 90_000);

test.skipIf(!executable)("a page the agent opens from the user's tab moves into the agent tabs", async () => {
  const site = startFixtures();
  const profile = tempProfile();
  const launched = await Browser.launch({ userDataDir: profile.dir, executable, headless: true, args: ["--no-first-run", "--use-mock-keychain"] });
  try {
    const browser = await Browser.adopt(launched.conn);
    // The sidebar's agent works in the user's own tab, which has a link that opens a new tab.
    const { targetId } = await launched.conn.send<{ targetId: string }>("Target.createTarget", { url: site.url("/results.html") });
    const ctx = await newToolContext(browser);
    ctx.tab = await Tab.attach(launched.conn, targetId);
    await ctx.tab.settle();
    const found = await runTool(ctx, call("find", { role: "link", name: "Open profile" }));
    const ref = found.content.match(/ref=(e\d+)/)![1];
    const clicked = await runTool(ctx, call("click", { ref }));
    expect(clicked.content).toContain("This opened a new tab");
    expect(clicked.content).toContain("Mailroom");
    const { tabs } = await launched.conn.send<{ tabs: { url: string }[] }>("Perch.getTabs");
    expect(tabs.some((t) => t.url.includes("results"))).toBe(true);
    expect(tabs.some((t) => t.url.includes("mail"))).toBe(false);
  } finally {
    await launched.close();
    site.stop();
    profile.cleanup();
  }
}, 90_000);

test.skipIf(!executable)("an agent tab shown in the user's window goes back when the user switches away", async () => {
  const site = startFixtures();
  const profile = tempProfile();
  const launched = await Browser.launch({ userDataDir: profile.dir, executable, headless: true, args: ["--no-first-run", "--use-mock-keychain"] });
  const userTabs = async () => (await launched.conn.send<{ tabs: { url: string }[] }>("Perch.getTabs")).tabs.map((t) => t.url);
  try {
    const browser = await Browser.adopt(launched.conn);
    const { targetId: mine } = await launched.conn.send<{ targetId: string }>("Target.createTarget", { url: site.url("/results.html") });
    const ctx = await newToolContext(browser);
    await runTool(ctx, call("navigate", { url: site.url("/mail.html") }));
    const agent = ctx.tab!.id;
    expect((await userTabs()).some((u) => u.includes("mail"))).toBe(false);
    await launched.conn.send("Perch.showAgentTab", { targetId: agent, besideTargetId: mine });
    expect((await userTabs()).some((u) => u.includes("mail"))).toBe(true);
    await launched.conn.send("Target.activateTarget", { targetId: mine });
    for (let i = 0; i < 40 && (await userTabs()).some((u) => u.includes("mail")); i++) await Bun.sleep(50);
    expect((await userTabs()).some((u) => u.includes("mail"))).toBe(false);
    expect((await runTool(ctx, call("snapshot"))).content).toContain("Mailroom");
  } finally {
    await launched.close();
    site.stop();
    profile.cleanup();
  }
}, 90_000);

test.skipIf(!executable)("a popup an agent tab opens becomes another agent tab, never a window of its own", async () => {
  const site = startFixtures();
  const profile = tempProfile();
  const launched = await Browser.launch({ userDataDir: profile.dir, executable, headless: true, args: ["--no-first-run", "--use-mock-keychain"] });
  const userTabs = async () => (await launched.conn.send<{ tabs: { url: string }[] }>("Perch.getTabs")).tabs.map((t) => t.url);
  try {
    const browser = await Browser.adopt(launched.conn);
    const ctx = await newToolContext(browser);
    await runTool(ctx, call("navigate", { url: site.url("/results.html") }));
    await ctx.tab!.send("Runtime.evaluate", { expression: `window.open(${JSON.stringify(site.url("/mail.html"))}, "signin", "popup,width=400,height=500"); true`, userGesture: true });
    let pages = await browser.tabs();
    for (let i = 0; i < 40 && !pages.some((t) => t.url.includes("mail")); i++) await Bun.sleep(50), (pages = await browser.tabs());
    expect(pages.some((t) => t.url.includes("mail"))).toBe(true);
    expect((await userTabs()).some((u) => u.includes("mail"))).toBe(false);
    const { windowId } = await launched.conn.send<{ windowId: number }>("Browser.getWindowForTarget", { targetId: pages.find((t) => t.url.includes("mail"))!.id });
    const { windowId: agentWindow } = await launched.conn.send<{ windowId: number }>("Browser.getWindowForTarget", { targetId: ctx.tab!.id });
    expect(windowId).toBe(agentWindow);
  } finally {
    await launched.close();
    site.stop();
    profile.cleanup();
  }
}, 90_000);

test.skipIf(!executable)("perch focus moves an agent tab into the user's window rather than showing the hidden one", async () => {
  const site = startFixtures();
  const profile = tempProfile();
  const launched = await Browser.launch({ userDataDir: profile.dir, executable, headless: true, args: ["--no-first-run", "--use-mock-keychain"] });
  const userTabs = async () => (await launched.conn.send<{ tabs: { url: string }[] }>("Perch.getTabs")).tabs.map((t) => t.url);
  try {
    const browser = await Browser.adopt(launched.conn);
    await launched.conn.send("Target.createTarget", { url: site.url("/results.html") });
    const ctx = await newToolContext(browser);
    await runTool(ctx, call("navigate", { url: site.url("/mail.html") }));
    expect((await userTabs()).some((u) => u.includes("mail"))).toBe(false);
    // No besideTargetId: the tab goes into the user's most recent window.
    await launched.conn.send("Perch.showAgentTab", { targetId: ctx.tab!.id });
    expect((await userTabs()).some((u) => u.includes("mail"))).toBe(true);
  } finally {
    await launched.close();
    site.stop();
    profile.cleanup();
  }
}, 90_000);

test.skipIf(!executable)("closing a window an agent tab was shown in leaves Perch running", async () => {
  const site = startFixtures();
  const profile = tempProfile();
  const launched = await Browser.launch({ userDataDir: profile.dir, executable, headless: true, args: ["--no-first-run", "--use-mock-keychain"] });
  try {
    const { conn } = launched;
    const browser = await Browser.adopt(conn);
    const windowOf = async (targetId: string) => (await conn.send<{ windowId: number }>("Browser.getWindowForTarget", { targetId })).windowId;
    await conn.send("Target.createTarget", { url: site.url("/results.html") });
    const { targetId: mine } = await conn.send<{ targetId: string }>("Target.createTarget", { url: site.url("/results.html"), newWindow: true });
    const ctx = await newToolContext(browser);
    await runTool(ctx, call("navigate", { url: site.url("/mail.html") }));
    await conn.send("Perch.showAgentTab", { targetId: ctx.tab!.id, besideTargetId: mine });
    expect(await windowOf(ctx.tab!.id)).toBe(await windowOf(mine));
    for (const targetId of [mine, ctx.tab!.id]) await conn.send("Target.closeTarget", { targetId });
    // The crash came from a task that ran after the window was gone.
    await Bun.sleep(1_500);
    const alive = await Promise.race([conn.send("Browser.getVersion").then(() => true, () => false), Bun.sleep(5_000).then(() => false)]);
    expect(alive).toBe(true);
  } finally {
    await launched.close();
    site.stop();
    profile.cleanup();
  }
}, 90_000);
