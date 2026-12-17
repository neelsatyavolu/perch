import { expect, test } from "bun:test";
import { perchAppOf, serveThroughApp, type AppServeDeps } from "../src/cli/serve-app";

const SOCKET = "/tmp/perch-test/run/perchd.sock";

function fakeDeps(opts: { answersAfter?: number; opens?: boolean } = {}) {
  let clock = 0;
  let checks = 0;
  const opened: string[] = [];
  const deps: AppServeDeps = {
    open: async (app) => {
      opened.push(app);
      return opts.opens ?? true;
    },
    answering: async () => ++checks > (opts.answersAfter ?? Infinity),
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
  return { deps, opened };
}

function io() {
  const err: string[] = [];
  return { err, io: { stderr: (t: string) => err.push(t) } };
}

test("perchAppOf finds the Perch.app a browser executable belongs to", () => {
  expect(perchAppOf("/Applications/Perch.app/Contents/MacOS/Perch")).toBe("/Applications/Perch.app");
  expect(perchAppOf("/Users/me/out/Dev/Perch.app/Contents/MacOS/Perch")).toBe("/Users/me/out/Dev/Perch.app");
  expect(perchAppOf("/Users/me/.cache/chrome/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing")).toBeNull();
  expect(perchAppOf(undefined)).toBeNull();
});

test("serve opens Perch in the background and returns once Perch's own perchd answers", async () => {
  const { deps, opened } = fakeDeps({ answersAfter: 3 });
  const { io: out } = io();
  expect(await serveThroughApp("/Applications/Perch.app", SOCKET, out, deps)).toBe(0);
  expect(opened).toEqual(["/Applications/Perch.app"]);
});

test("serve gives up with a clear message when Perch's perchd never takes the socket", async () => {
  const { deps } = fakeDeps();
  const { io: out, err } = io();
  expect(await serveThroughApp("/Applications/Perch.app", SOCKET, out, deps, 5_000)).toBe(1);
  expect(err.join("")).toContain("quit and reopen Perch");
});

test("serve reports when Perch could not be opened", async () => {
  const { deps } = fakeDeps({ opens: false });
  const { io: out, err } = io();
  expect(await serveThroughApp("/Applications/Perch.app", SOCKET, out, deps)).toBe(1);
  expect(err.join("")).toContain("could not open");
});
