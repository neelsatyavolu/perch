/**
 * `perch mcp`: Perch's browser tools for an agent client over stdio, served by perchd in the
 * client's own session. Approvals become MCP elicitation requests when the client supports
 * them (Claude Code shows them as a prompt); otherwise risky actions are declined.
 */

import { basename } from "node:path";
import { PERCH_VERSION as VERSION } from "../version";
import type { ApproveAsk, OnEnd } from "../daemon/protocol";
import { agentPrompt } from "./agent-prompt";
import { parseArgs, UsageError } from "./args";
import { DaemonNotRunning, type DaemonClient } from "./client";
import { openDaemon, type CliIO } from "./io";
import { CLIENT_NAME } from "../daemon/keychain";
import { SESSION_ID } from "../daemon/protocol";

const PROTOCOL = "2025-06-18";
const INSTRUCTIONS = "Perch is the user's own browser. You work in your own tab group. Read pages with snapshot and act by ref. What the user asked for runs without stopping. Perch asks them before payments and password changes, and before sends, deletes or uploads they did not ask for; do not retry a declined action. When you are done with the browser, before your final answer, close the tabs you opened with close_tab and all: true; list in keep only pages the user still needs, such as a draft to review. Run `perch guide` for more.";

type Rpc = { jsonrpc: "2.0"; id?: number | string | null; method?: string; params?: any; result?: any; error?: any };
export type Transport = { lines: AsyncIterable<string>; write(line: string): void };
type ToolResult = { content: string; image?: string; imageType?: string; isError?: boolean };

/** An MCP client's name ("claude-code", "codex-mcp-client") as a Perch client name. */
export function clientFromInfo(name: unknown): string {
  const raw = typeof name === "string" ? name.toLowerCase() : "";
  if (raw.startsWith("codex")) return "codex";
  if (raw.startsWith("claude")) return "claude-code";
  const clean = raw.replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return clean || "mcp";
}

export type ProxyOptions = { client?: string; session: string; agent?: string; title: string; onEnd: OnEnd; memoryOnly?: boolean };

const MEMORY_ONLY_TOOLS = new Set(["memory_search", "memory_list", "memory_show", "browsing_history", "bookmarks"]);

function isUnavailableError(error: unknown): boolean {
  if (error instanceof DaemonNotRunning) return true;
  if (!(error instanceof Error)) return false;
  if (error.message === "perchd closed the connection") return true;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === "string" && /^(ENOENT|ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|ENOTCONN|ESHUTDOWN)$/.test(code);
}

export class McpProxy {
  private daemon: Promise<DaemonClient> | null = null;
  private cachedTools: Promise<{ name: string }[]> | null = null;
  private clientName = "";
  private elicitation = false;
  private nextAsk = 1;
  private readonly asks = new Map<string, (approved: boolean) => void>();
  private cachedPrompt: { value: string | undefined; at: number } | null = null;

  constructor(private readonly io: CliIO, private readonly opts: ProxyOptions, private readonly write: (msg: Rpc) => void) {}

  /** Handles one message from the client; returns the reply, or null for notifications. */
  async message(msg: Rpc): Promise<Rpc | null> {
    if (msg.method === undefined) {
      if (msg.id !== undefined && msg.id !== null) this.asks.get(String(msg.id))?.(msg.result?.action === "accept");
      return null;
    }
    if (msg.id === undefined || msg.id === null) return null;
    try {
      return { jsonrpc: "2.0", id: msg.id, result: await this.handle(msg) };
    } catch (error) {
      const e = error as Error & { code?: unknown };
      // JSON-RPC codes are numbers; a system error's code ("ENOENT") is not one.
      return { jsonrpc: "2.0", id: msg.id, error: { code: typeof e.code === "number" ? e.code : -32603, message: e.message } };
    }
  }

  private async handle(msg: Rpc): Promise<object> {
    switch (msg.method) {
      case "initialize":
        this.clientName = msg.params?.clientInfo?.name ?? "";
        this.elicitation = Boolean(msg.params?.capabilities?.elicitation);
        // Pre-warm the daemon socket connection in parallel with the client's first turn.
        void this.connect().catch(() => undefined);
        return { protocolVersion: msg.params?.protocolVersion ?? PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "perch", version: VERSION }, instructions: INSTRUCTIONS };
      case "ping":
        return {};
      case "tools/list": {
        return { tools: await this.listTools() };
      }
      case "tools/call": {
        const name = String(msg.params?.name ?? "");
        if (this.opts.memoryOnly && !MEMORY_ONLY_TOOLS.has(name)) {
          return { content: [{ type: "text", text: `Tool "${name}" is disabled in --memory read-only mode.` }], isError: true };
        }
        let result: ToolResult;
        const prompt = this.prompt();
        const call = { name, args: msg.params?.arguments ?? {}, ...(prompt ? { prompt } : {}) };
        try {
          result = await this.request<ToolResult>("call", call);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          result = { content: isUnavailableError(error) ? `Perch is not available: ${message}` : message, isError: true };
        }
        const content: object[] = [{ type: "text", text: result.content }];
        if (result.image) content.push({ type: "image", data: result.image, mimeType: result.imageType ?? "image/jpeg" });
        return { content, isError: Boolean(result.isError) };
      }
      default:
        throw Object.assign(new Error(`method not found: ${msg.method}`), { code: -32601 });
    }
  }

  /** What the agent's user last asked it, cached for 5s so rapid MCP tool calls skip 2 MB transcript rescans. */
  private prompt(): string | undefined {
    const now = Date.now();
    if (this.cachedPrompt && now - this.cachedPrompt.at < 5_000) return this.cachedPrompt.value;
    const env = this.io.env;
    const value = agentPrompt({ env, cwd: this.io.cwd, parent: process.ppid, agent: `${this.opts.client ?? ""} ${this.opts.agent ?? ""} ${this.clientName}` });
    this.cachedPrompt = { value, at: now };
    return value;
  }

  /** Caches the daemon's tool list for the connection lifetime; invalidated on reconnect. */
  private listTools(): Promise<{ name: string }[]> {
    this.cachedTools ??= this.request<{ name: string }[]>("tools", this.opts.memoryOnly ? { memoryOnly: true } : {}).then(
      (list) => (this.opts.memoryOnly ? list.filter((t) => MEMORY_ONLY_TOOLS.has(t.name)) : list),
      (error) => {
        this.cachedTools = null;
        throw error;
      },
    );
    return this.cachedTools;
  }

  /** One request; if perchd restarted since the last one, reconnects once and tries again. */
  private async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    try {
      return await (await this.connect()).request<T>(method, params);
    } catch (error) {
      if ((error as Error).message !== "perchd closed the connection") throw error;
      this.daemon = null;
      this.cachedTools = null;
      return (await this.connect()).request<T>(method, params);
    }
  }

  private connect(): Promise<DaemonClient> {
    this.daemon ??= openDaemon(this.io, {
      client: this.opts.client ?? clientFromInfo(this.clientName),
      session: this.opts.session,
      agent: this.opts.agent ?? (this.clientName || undefined),
      title: this.opts.title,
      persistent: true,
      onEnd: this.opts.onEnd,
      onApprove: this.elicitation ? (ask) => this.approve(ask) : undefined,
    }).then(
      (c) => c,
      (error) => {
        this.daemon = null;
        this.cachedTools = null;
        throw error;
      },
    );
    return this.daemon;
  }

  /** Asks the user through the client (MCP elicitation), or declines when the client cannot ask. */
  approve(ask: ApproveAsk): Promise<boolean> {
    if (!this.elicitation) return Promise.resolve(false);
    const id = `perch-approve-${this.nextAsk++}`;
    return new Promise((resolve) => {
      this.asks.set(id, (approved) => {
        this.asks.delete(id);
        resolve(approved);
      });
      this.write({ jsonrpc: "2.0", id, method: "elicitation/create", params: { message: `Perch: allow this? ${ask.summary}`, requestedSchema: { type: "object", properties: {} } } });
    });
  }

  close(): void {
    this.cachedTools = null;
    for (const resolve of this.asks.values()) resolve(false);
    void this.daemon?.then((c) => c.close()).catch(() => undefined);
  }
}

async function* stdinLines(): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const reader = Bun.stdin.stream().getReader();
  for (;;) {
    const { value: chunk, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      yield buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
    }
  }
}

export async function runMcp(argv: string[], io: CliIO, transport: Transport = { lines: stdinLines(), write: (l) => void process.stdout.write(l) }): Promise<number> {
  const a = parseArgs(argv, { options: ["--client", "--session", "--agent", "--title", "--on-end"], flags: ["--memory"] });
  const onEnd = a.options.get("--on-end") ?? "close";
  if (onEnd !== "close" && onEnd !== "sleep") throw new UsageError("--on-end is close or sleep");
  const send = (msg: Rpc) => transport.write(`${JSON.stringify(msg)}\n`);
  // An app that launched the agent (agterm, agmux) names its session in PERCH_CLIENT and
  // PERCH_SESSION. They win over the flags of a `perch skill install` entry, so the agent's tabs
  // belong to the tab or thread it runs in.
  const envClient = io.env.PERCH_CLIENT && CLIENT_NAME.test(io.env.PERCH_CLIENT) ? io.env.PERCH_CLIENT : undefined;
  const envSession = io.env.PERCH_SESSION && SESSION_ID.test(io.env.PERCH_SESSION) ? io.env.PERCH_SESSION : undefined;
  const proxy = new McpProxy(
    // Approvals go through the client; there is no terminal on an MCP connection.
    { ...io, ask: undefined },
    {
      client: envClient ?? a.options.get("--client"),
      session: envSession ?? a.options.get("--session") ?? `mcp-${process.pid}`,
      agent: a.options.get("--agent"),
      title: a.options.get("--title") ?? basename(io.cwd),
      onEnd,
      memoryOnly: a.flags.has("--memory"),
    },
    send,
  );
  for await (const raw of transport.lines) {
    const line = raw.trim();
    if (!line) continue;
    let msg: Rpc;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      continue;
    }
    void proxy.message(msg).then((reply) => reply && send(reply));
  }
  proxy.close();
  return 0;
}
