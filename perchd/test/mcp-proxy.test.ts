import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Browser } from "../src/browser/browser";
import { clientFromInfo, McpProxy, runMcp } from "../src/cli/mcp-proxy";
import { startDaemon, type Daemon } from "../src/daemon/daemon";
import { MemoryKeychain } from "../src/daemon/keychain";
import { perchPaths } from "../src/daemon/paths";
import { startFixtures } from "./fixtures/server";
import { tempProfile } from "./helpers";

const home = tempProfile();
const profile = tempProfile();
const site = startFixtures();
const keychain = new MemoryKeychain();
const paths = perchPaths({ PERCH_HOME: home.dir });
let daemon: Daemon;

beforeAll(async () => {
  daemon = await startDaemon({ paths, keychain, launch: () => Browser.launch({ userDataDir: profile.dir }), graceMs: 50, confirm: async () => false });
});
afterAll(async () => {
  await daemon.stop();
  site.stop();
  home.cleanup();
  profile.cleanup();
});

/** An MCP client on the other end of `perch mcp`, in this process. */
function mcpClient(argv: string[], answer: (request: any) => object | null = () => null, extraEnv: Record<string, string> = {}) {
  const queue: string[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  const waiting = new Map<number, (msg: any) => void>();
  let nextId = 1;
  const push = (msg: object) => {
    queue.push(JSON.stringify(msg));
    wake?.();
  };
  async function* lines() {
    for (;;) {
      while (queue.length) yield queue.shift()!;
      if (ended) return;
      await new Promise<void>((r) => (wake = r));
    }
  }
  const done = runMcp(argv, { env: { PERCH_HOME: home.dir, ...extraEnv }, cwd: "/work/perch", keychain, stdout: () => {}, stderr: () => {}, autostart: false }, {
    lines: lines(),
    write: (line) => {
      const msg = JSON.parse(line);
      if (msg.method) {
        const reply = answer(msg);
        if (reply) push({ jsonrpc: "2.0", id: msg.id, result: reply });
        return;
      }
      waiting.get(msg.id)?.(msg);
    },
  });
  return {
    rpc(method: string, params: object = {}): Promise<any> {
      const id = nextId++;
      push({ jsonrpc: "2.0", id, method, params });
      return new Promise((resolve) => waiting.set(id, resolve));
    },
    async end() {
      ended = true;
      wake?.();
      await done;
    },
  };
}

test("client names come from the MCP client's own name", () => {
  expect(clientFromInfo("claude-code")).toBe("claude-code");
  expect(clientFromInfo("codex-mcp-client")).toBe("codex");
  expect(clientFromInfo("Grok CLI")).toBe("grok-cli");
  expect(clientFromInfo(undefined)).toBe("mcp");
});

test("Claude Code gets its own labelled session, and approvals arrive as elicitation", async () => {
  const asked: string[] = [];
  const c = mcpClient(["--session", "tab-1"], (req) => (req.method === "elicitation/create" ? (asked.push(req.params.message), { action: "accept" }) : null));
  const init = await c.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: { elicitation: {} }, clientInfo: { name: "claude-code", version: "3" } });
  expect(init.result.serverInfo.name).toBe("perch");
  const list = await c.rpc("tools/list");
  expect(list.result.tools.map((t: { name: string }) => t.name)).toContain("click");

  const page = await c.rpc("tools/call", { name: "navigate", arguments: { url: site.url("/mail.html") } });
  const compose = page.result.content[0].text.match(/button "Compose" \[ref=(e\d+)\]/)[1];
  const opened = await c.rpc("tools/call", { name: "click", arguments: { ref: compose } });
  const send = opened.result.content[0].text.match(/button "Send" \[ref=(e\d+)\]/)[1];
  const sent = await c.rpc("tools/call", { name: "click", arguments: { ref: send } });
  expect(sent.result.isError).toBe(false);
  expect(asked).toEqual([expect.stringContaining('Click button "Send"')]);

  const file = JSON.parse(readFileSync(paths.sessionsFile, "utf8"));
  expect(file.sessions).toContainEqual(expect.objectContaining({ client: "claude-code", session: "tab-1", label: "Claude Code · perch", tabs: 1 }));

  await c.end();
  await Bun.sleep(300);
  expect(daemon.manager.get("claude-code", "tab-1")).toBeUndefined();
}, 60_000);

test("a client that cannot show approvals has risky actions declined", async () => {
  const c = mcpClient(["--client", "agterm", "--session", "T2", "--agent", "codex", "--title", "Docs"]);
  await c.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "codex-mcp-client", version: "1" } });
  const page = await c.rpc("tools/call", { name: "navigate", arguments: { url: site.url("/mail.html") } });
  const compose = page.result.content[0].text.match(/button "Compose" \[ref=(e\d+)\]/)[1];
  const opened = await c.rpc("tools/call", { name: "click", arguments: { ref: compose } });
  const send = opened.result.content[0].text.match(/button "Send" \[ref=(e\d+)\]/)[1];
  const sent = await c.rpc("tools/call", { name: "click", arguments: { ref: send } });
  expect(sent.result.content[0].text).toBe("The user declined this action. Do not try it again; ask or finish.");
  expect(daemon.manager.get("agterm", "T2")?.label).toBe("Codex · Docs");
  const unknown = await c.rpc("resources/list");
  expect(unknown.error.code).toBe(-32601);
  await c.end();
}, 60_000);

test("an agent started by agterm or agmux works in that tab's session, even through a perch skill install entry", async () => {
  const c = mcpClient(["--client", "claude-code"], () => null, { PERCH_CLIENT: "agterm", PERCH_SESSION: "TAB-5" });
  await c.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "3" } });
  await c.rpc("tools/call", { name: "navigate", arguments: { url: site.url("/mail.html") } });
  expect(daemon.manager.get("agterm", "TAB-5")?.label).toBe("Claude Code · perch");
  expect(daemon.manager.get("claude-code", "TAB-5")).toBeUndefined();
  await c.end();
}, 60_000);

test("an error with a system code (ENOENT) still answers with a numeric JSON-RPC code", async () => {
  const other = tempProfile();
  const otherPaths = perchPaths({ PERCH_HOME: other.dir });
  mkdirSync(otherPaths.runDir, { recursive: true });
  writeFileSync(otherPaths.socket, "");
  const failing = { get: async () => Promise.reject(Object.assign(new Error("no such file"), { code: "ENOENT" })), set: async () => undefined, delete: async () => undefined };
  const io = { env: { PERCH_HOME: other.dir }, cwd: "/work/perch", keychain: failing, stdout: () => {}, stderr: () => {}, autostart: false };
  const proxy = new McpProxy(io, { client: "claude-code", session: "s1", title: "perch", onEnd: "close" }, () => {});
  const reply = await proxy.message({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  expect(reply?.error).toEqual({ code: -32603, message: "no such file" });
  proxy.close();
  other.cleanup();
});

test("perch mcp --memory exposes and runs memory tools while refusing browser tools", async () => {
  const memHome = tempProfile();
  const memPaths = perchPaths({ PERCH_HOME: memHome.dir });
  const memKeychain = new MemoryKeychain();
  const pages = [
    { id: "user", path: "USER.md", title: "About the user", facts: 2, updated: "2026-12-01T00:00:00.000Z", category: "user" },
  ];
  const fakeMemory = {
    listPages: async () => ({ ok: true as const, data: pages }),
    search: async ({ query }: { query: string }) => ({
      ok: true as const,
      data: query.toLowerCase().includes("seat")
        ? [{ path: "USER.md", title: "About the user", snippet: "Prefers window seats on flights", score: 0.95 }]
        : [],
    }),
    getPage: async ({ id }: { id: string }) => ({
      ok: true as const,
      data: { id, path: "USER.md", title: "About the user", current: [{ text: "Prefers window seats on flights" }], history: [] },
    }),
  };
  const memDaemon = await startDaemon({
    paths: memPaths,
    keychain: memKeychain,
    launch: () => Promise.reject(new Error("browser should not launch in --memory mode")),
    outside: () => ({ memory: async () => fakeMemory as never, skills: async () => ({ list: () => [], read: () => null }) as never, tasks: {} as never }),
  });
  try {
    const queue: string[] = [];
    let wake: (() => void) | null = null;
    let ended = false;
    const waiting = new Map<number, (msg: any) => void>();
    let nextId = 1;
    const push = (msg: object) => {
      queue.push(JSON.stringify(msg));
      wake?.();
    };
    async function* lines() {
      for (;;) {
        while (queue.length) yield queue.shift()!;
        if (ended) return;
        await new Promise<void>((r) => (wake = r));
      }
    }
    const done = runMcp(["--memory", "--session", "mem-1"], { env: { PERCH_HOME: memHome.dir }, cwd: "/work/perch", keychain: memKeychain, stdout: () => {}, stderr: () => {}, autostart: false }, {
      lines: lines(),
      write: (line) => {
        const msg = JSON.parse(line);
        waiting.get(msg.id)?.(msg);
      },
    });
    const rpc = (method: string, params: object = {}): Promise<any> => {
      const id = nextId++;
      push({ jsonrpc: "2.0", id, method, params });
      return new Promise((resolve) => waiting.set(id, resolve));
    };
    const stop = async () => {
      ended = true;
      wake?.();
      await done;
    };
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "3" } });
    const list = await rpc("tools/list");
    const names = list.result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(["memory_search", "memory_list", "memory_show"]);
    // Cached tools/list returns identical tools on subsequent calls.
    const listAgain = await rpc("tools/list");
    expect(listAgain.result.tools.map((t: { name: string }) => t.name)).toEqual(["memory_search", "memory_list", "memory_show"]);

    const listed = await rpc("tools/call", { name: "memory_list", arguments: {} });
    expect(listed.result.isError).toBe(false);
    expect(listed.result.content[0].text).toContain("USER.md  About the user (2 facts)");

    const found = await rpc("tools/call", { name: "memory_search", arguments: { query: "window seat" } });
    expect(found.result.isError).toBe(false);
    expect(found.result.content[0].text).toContain("Prefers window seats on flights");

    const shown = await rpc("tools/call", { name: "memory_show", arguments: { path: "USER.md" } });
    expect(shown.result.isError).toBe(false);
    expect(shown.result.content[0].text).toContain("# About the user");

    const blocked = await rpc("tools/call", { name: "navigate", arguments: { url: "https://example.com" } });
    expect(blocked.result.isError).toBe(true);
    expect(blocked.result.content[0].text).toContain("disabled in --memory read-only mode");

    await stop();
  } finally {
    await memDaemon.stop();
    memHome.cleanup();
  }
});

test("McpProxy only prefixes 'Perch is not available:' on transport errors, not daemon RPC errors", async () => {
  // Transport error (no daemon running at this PERCH_HOME): gets the unavailable prefix.
  const empty = tempProfile();
  const downProxy = new McpProxy(
    { env: { PERCH_HOME: empty.dir }, cwd: "/work/perch", keychain, stdout: () => {}, stderr: () => {}, autostart: false },
    { client: "claude-code", session: "down-1", title: "perch", onEnd: "close" },
    () => {},
  );
  const downRes = await downProxy.message({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tabs", arguments: {} } });
  expect(downRes?.result?.isError).toBe(true);
  expect(downRes?.result?.content?.[0]?.text).toStartWith("Perch is not available: ");
  downProxy.close();
  empty.cleanup();

  // Daemon RPC error (invalid non-object arguments): surfaced verbatim without the unavailable prefix.
  const liveProxy = new McpProxy(
    { env: { PERCH_HOME: home.dir }, cwd: "/work/perch", keychain, stdout: () => {}, stderr: () => {}, autostart: false },
    { client: "claude-code", session: "rpc-err-1", title: "perch", onEnd: "close" },
    () => {},
  );
  const rpcRes = await liveProxy.message({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "tabs", arguments: "not-an-object" } });
  expect(rpcRes?.result?.isError).toBe(true);
  expect(rpcRes?.result?.content?.[0]?.text).toBe("args must be an object.");
  liveProxy.close();
});
