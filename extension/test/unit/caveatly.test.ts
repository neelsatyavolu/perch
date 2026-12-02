import { expect, test } from "bun:test";
import { blockerState, CAVEATLY_ID, caveatlySiteOff, isCaveatlyAsking, syncCaveatly } from "../../src/background/caveatly";
import { DEFAULT_SETTINGS, withSiteProtection } from "../../src/shared/settings";

test("Caveatly gets Perch's blocker switch and the sites protections are off for", async () => {
  const settings = { ...DEFAULT_SETTINGS, blocker: true, sitesOff: ["example.com"] };
  const sent: unknown[][] = [];
  await syncCaveatly(settings, (async (...args: unknown[]) => void sent.push(args)) as never);
  expect(sent).toEqual([[CAVEATLY_ID, { type: "perch.blocker", on: true, sitesOff: ["example.com"] }]]);
  expect(blockerState({ ...settings, blocker: false })).toMatchObject({ on: false });
});

test("Caveatly not running is fine: it asks when it starts", async () => {
  await syncCaveatly(DEFAULT_SETTINGS, (async () => { throw new Error("Could not establish connection"); }) as never);
});

test("only Caveatly's own ready message is answered", () => {
  expect(isCaveatlyAsking({ type: "caveatly.ready" }, { id: CAVEATLY_ID })).toBe(true);
  expect(isCaveatlyAsking({ type: "caveatly.ready" }, { id: "someotherextensionidaaaaaaaaaaaa" })).toBe(false);
  expect(isCaveatlyAsking({ type: "other" }, { id: CAVEATLY_ID })).toBe(false);
});

test("Caveatly's popup pausing a site turns protections off for it in Perch's one list", () => {
  const ask = (msg: unknown, id = CAVEATLY_ID) => caveatlySiteOff(msg, { id });
  expect(ask({ type: "caveatly.setSiteOff", host: "www.Example.com", off: true })).toEqual({ host: "www.example.com", off: true });
  expect(ask({ type: "caveatly.setSiteOff", host: "example.com", off: true }, "someotherextensionidaaaaaaaaaaaa")).toBeNull();
  expect(ask({ type: "caveatly.setSiteOff", host: "example.com", off: "yes" })).toBeNull();
  expect(ask({ type: "caveatly.setSiteOff", host: "not a host!", off: true })).toBeNull();

  const paused = withSiteProtection(DEFAULT_SETTINGS, "example.com", false);
  expect(blockerState(paused).sitesOff).toEqual(["example.com"]);
  expect(withSiteProtection(paused, "news.example.com", true).sitesOff).toEqual([]);
});
