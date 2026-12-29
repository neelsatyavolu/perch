/**
 * Runs a task through an outside agent that drives Perch over MCP: Claude Code headless, which is
 * how Claude subscribers use Perch (spec 7.3). Used by `perch exec` and the benchmark runner.
 * Output events use the Aside CLI's log format, so Aside's published runners work unchanged.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { systemPrompt } from "./agent/prompt";

export type AsideEvent =
  | { type: "tool_execution_start"; toolName: string; args: unknown }
  | { type: "message_end"; message: { role: "assistant" | "toolResult"; content: { type: "text"; text: string }[] } };

export type ExternalUsage = {
  input: number;
  output: number;
  cached?: number;
  cacheCreation?: number;
  costUsd?: number;
};

export type ExternalResult = {
  answer: string;
  events: AsideEvent[];
  exitCode: number | null;
  timedOut: boolean;
  stderr: string;
  usage?: ExternalUsage;
};

/** Tool output kept in the event log; graders and people reading a run need the evidence. */
const TOOL_RESULT_LIMIT = 20_000;
const BLOCKED_TOOLS = [
  "Bash", "BashOutput", "KillShell", "Edit", "MultiEdit", "Write", "Read", "Glob", "Grep", "LS", "NotebookEdit",
  "Task", "Agent", "TodoWrite", "Skill", "SlashCommand", "ExitPlanMode",
  // WebFetch reads any address outside Perch's approvals; read_document and the browser go through them.
  "WebFetch",
];

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((c) => c?.type === "text").map((c) => String(c.text)).join("\n");
}

/** One Claude Code stream-json line to zero or more Aside-format events. */
export function claudeLineToEvents(line: any): AsideEvent[] {
  if (line?.type === "assistant") {
    const events: AsideEvent[] = [];
    for (const block of line.message?.content ?? []) {
      if (block.type === "text" && block.text?.trim()) events.push({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: block.text }] } });
      if (block.type === "tool_use") events.push({ type: "tool_execution_start", toolName: String(block.name).replace(/^mcp__perch__/, ""), args: block.input ?? {} });
    }
    return events;
  }
  if (line?.type === "user") {
    return (line.message?.content ?? [])
      .filter((b: any) => b.type === "tool_result")
      .map((b: any) => ({ type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: text(b.content).slice(0, TOOL_RESULT_LIMIT) }] } }));
  }
  if (line?.type === "result" && typeof line.result === "string") {
    return [{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: line.result }] } }];
  }
  return [];
}

/** The task itself goes in on stdin (runClaudeCode), not in the arguments, which any process on the Mac can list. */
export function claudeArgs(opts: { model: string; mcpConfig: string; systemPrompt: string; effort?: string }): string[] {
  if (opts.effort !== undefined && !EFFORT.test(opts.effort)) throw new Error(`unknown reasoning effort "${opts.effort}"`);
  return [
    "-p",
    // No transcript under ~/.claude/projects: a chat's pages and answers stay out of Claude Code's files.
    "--no-session-persistence",
    "--model", opts.model,
    ...(opts.effort ? ["--effort", opts.effort] : []),
    "--output-format", "stream-json",
    "--verbose",
    "--mcp-config", opts.mcpConfig,
    "--strict-mcp-config",
    "--system-prompt", opts.systemPrompt,
    // Only web search of its own tools, and none of the user's coding setup: their skills, agents,
    // plugins and connectors put 55,000 tokens in front of every task.
    "--tools", "WebSearch",
    "--disable-slash-commands",
    "--setting-sources", "",
    // The user's own hooks (stop hooks, audits) are for their coding sessions, not browser tasks.
    "--settings", JSON.stringify({ disableAllHooks: true }),
    // Web search answers quick lookups without opening a tab, as in Aside.
    "--allowedTools", "mcp__perch__*,WebSearch",
    "--disallowedTools", BLOCKED_TOOLS.join(","),
  ];
}

/** The installed Claude Code CLI itself, not a wrapper that adds its own MCP servers. */
export function claudeBinary(): string {
  const candidates = [process.env.PERCH_CLAUDE_BIN, join(homedir(), ".local", "bin", "claude"), "/opt/homebrew/bin/claude"];
  const found = candidates.find((c): c is string => Boolean(c && existsSync(c)));
  if (!found) throw new Error("Claude Code is not installed; install it or set PERCH_CLAUDE_BIN");
  return found;
}

const MCP_ENTRY = join(import.meta.dir, "mcp.ts");
/** In the compiled perch binary, src/mcp.ts lives inside the binary, not on disk. */
const COMPILED = import.meta.dir.includes("$bunfs") || !/\/bun$/.test(process.execPath);

export type RunOptions = {
  task: string;
  model?: string;
  /** Reasoning effort ("low", "medium", "high"), for Codex and Claude Code alike. */
  effort?: string;
  /** Codex only: OpenAI's fast service tier (Codex's `service_tier = "fast"`). */
  fast?: boolean;
  timeoutMs: number;
  auditPath: string;
  /** Permission mode for the MCP server; delegated whole tasks use "skip" (payments still ask). */
  mode?: "ask" | "guard" | "skip";
  userAgent?: string;
  /** A browser to drive instead of Chrome for Testing, such as a Perch build, with a visible window. */
  executable?: string;
  onEvent?: (event: AsideEvent) => void;
  /**
   * The MCP server to give the agent instead of a private browser: Perch's sidebar passes
   * `perch mcp` on the browser the user is looking at, with a one-off session in its env.
   */
  mcp?: McpServer;
  /** Stops the agent when the user cancels. */
  signal?: AbortSignal;
};

export type McpServer = { command: string; args: string[]; env: Record<string, string> };

/**
 * The environment for Claude Code or Codex without the API-key variables that would make them bill
 * API credits instead of the plan the user signed in with (Claude Pro or Max, ChatGPT).
 */
const API_KEY_VARS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "OPENAI_API_KEY", "CODEX_API_KEY"];
export function subscriptionEnv(env: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  const clean = { ...env };
  for (const name of API_KEY_VARS) delete clean[name];
  return clean;
}

/** The MCP server for a task: the one passed in, or Perch's own server on a private browser. */
function mcpServer(opts: RunOptions, client: string, work: string): McpServer {
  if (opts.mcp) return opts.mcp;
  const mode = opts.mode ?? "guard";
  const entry = COMPILED ? ["mcp-private"] : ["run", MCP_ENTRY];
  const args = [...entry, "--mode", mode, "--client", client, "--audit", opts.auditPath, "--profile", join(work, "profile")];
  return { command: process.execPath, args: [...args, ...serverArgs(opts)], env: {} };
}

/** Ends the agent on cancel or timeout: SIGTERM, then SIGKILL if it lingers. */
function stopper(child: { kill(signal?: number | NodeJS.Signals): void }, opts: RunOptions) {
  let timedOut = false;
  const stop = () => {
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, opts.timeoutMs);
  const onAbort = () => stop();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  // Stopped before the agent started (while memory or skills loaded): an abort event will not come again.
  if (opts.signal?.aborted) stop();
  return {
    get timedOut() {
      return timedOut;
    },
    done() {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    },
  };
}

/** Time kept back from the client's limit for writing the answer after the last tool call. */
const ANSWER_MARGIN_MS = 60_000;

/** The time budget an outside agent is told about: its limit less the time to write the answer. */
export function toolBudgetMs(timeoutMs: number): number {
  return Math.max(timeoutMs / 2, timeoutMs - ANSWER_MARGIN_MS);
}

/** MCP server arguments shared by every outside agent: the browser, and the time budget it reports. */
export function serverArgs(opts: RunOptions): string[] {
  const budgetS = Math.floor(toolBudgetMs(opts.timeoutMs) / 1000);
  return ["--time-budget-s", String(budgetS), ...browserArgs(opts)];
}

function browserArgs(opts: RunOptions): string[] {
  if (opts.executable) return ["--executable", opts.executable, "--show", "--mock-keychain"];
  return opts.userAgent ? ["--user-agent", opts.userAgent] : [];
}

export async function runClaudeCode(opts: RunOptions): Promise<ExternalResult> {
  // A scratch folder outside the home folder, so no project instructions are picked up.
  const work = mkdtempSync(join(tmpdir(), "perch-exec-"));
  const mcpConfig = join(work, "mcp.json");
  const mode = opts.mode ?? "guard";
  const server = mcpServer(opts, "claude-code", work);
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { perch: server } }), { mode: 0o600 });
  const prompt = `${systemPrompt({ mode, now: new Date(), finish: "reply", webSearch: true })}\n\nYour tools are Perch's browser tools (mcp__perch__*), plus WebSearch for quick public lookups. Use the browser for the user's own sites, signed-in pages and anything you act on. When you finish, reply with the answer or the result in your final message, including the specific facts the task asks for.`;
  const child = Bun.spawn([claudeBinary(), ...claudeArgs({ model: opts.model ?? "claude-sonnet-5-6", mcpConfig, systemPrompt: prompt, effort: opts.effort })], {
    cwd: work,
    stdout: "pipe",
    stderr: "pipe",
    stdin: Buffer.from(opts.task),
    // ENABLE_TOOL_SEARCH=false: Perch's tools are loaded up front, not found by a search turn first.
    env: { ...subscriptionEnv(), CLAUDE_CODE_ENTRYPOINT: "perch-exec", ENABLE_TOOL_SEARCH: "false" },
  });
  const stop = stopper(child, opts);
  // Read alongside stdout: an agent blocked writing to a full stderr pipe would never finish.
  const stderrText = new Response(child.stderr).text();
  const events: AsideEvent[] = [];
  let answer = "";
  let usage: ExternalUsage | undefined;
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const raw = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!raw) continue;
      let line: any;
      try {
        line = JSON.parse(raw);
      } catch {
        continue;
      }
      if (process.env.PERCH_DEBUG_CODEX) process.stderr.write(`${Date.now()} ${raw.slice(0, 400)}\n`);
      if (line.type === "result") {
        if (typeof line.result === "string") answer = line.result;
        if (line.usage && typeof line.usage === "object") {
          const u = line.usage;
          usage = {
            input: Number(u.input_tokens ?? 0) + Number(u.cache_read_input_tokens ?? 0) + Number(u.cache_creation_input_tokens ?? 0),
            output: Number(u.output_tokens ?? 0),
            ...(typeof u.cache_read_input_tokens === "number" ? { cached: u.cache_read_input_tokens } : {}),
            ...(typeof u.cache_creation_input_tokens === "number" ? { cacheCreation: u.cache_creation_input_tokens } : {}),
            ...(typeof line.total_cost_usd === "number" ? { costUsd: line.total_cost_usd } : {}),
          };
        }
        // The answer is in; do not wait on the CLI's own shutdown (hooks, MCP teardown).
        setTimeout(() => child.kill("SIGTERM"), 3000).unref();
      }
      for (const event of claudeLineToEvents(line)) {
        events.push(event);
        opts.onEvent?.(event);
      }
    }
  }
  const exitCode = await child.exited;
  stop.done();
  const stderr = await stderrText;
  rmSync(work, { recursive: true, force: true });
  return { answer, events, exitCode, timedOut: stop.timedOut, stderr, ...(usage ? { usage } : {}) };
}

function codexArgs_(item: any): unknown {
  const args: unknown = item.arguments ?? item.args ?? {};
  if (typeof args !== "string") return args;
  try {
    return JSON.parse(args);
  } catch {
    return args; // keep the string
  }
}

/**
 * One `codex exec --json` line to zero or more Aside-format events. With `started`, a tool call is
 * reported when Codex starts it (so a chat shows the step while it runs) and only its result when
 * it completes; without it, both come at completion.
 */
export function codexLineToEvents(line: any, started?: Set<string>): AsideEvent[] {
  if (!line?.item) return [];
  const isTool = typeof line.item.type === "string" && line.item.type.includes("mcp");
  if (line.type === "item.started" && started && isTool && typeof line.item.id === "string") {
    started.add(line.item.id);
    return [{ type: "tool_execution_start", toolName: String(line.item.tool ?? line.item.name ?? "unknown").replace(/^mcp__perch__/, ""), args: codexArgs_(line.item) }];
  }
  if (line.type !== "item.completed") return [];
  const item = line.item;
  if (item.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
    return [{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: item.text }] } }];
  }
  if (typeof item.type === "string" && item.type.includes("mcp")) {
    const name = String(item.tool ?? item.name ?? "unknown").replace(/^mcp__perch__/, "");
    const result = text(item.result?.content ?? item.result ?? item.output ?? item.error ?? "");
    const done: AsideEvent = { type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: result.slice(0, TOOL_RESULT_LIMIT) }] } };
    return started?.delete(item.id) ? [done] : [{ type: "tool_execution_start", toolName: name, args: codexArgs_(item) }, done];
  }
  return [];
}

/** The installed Codex CLI itself, not a wrapper. */
export function codexBinary(): string {
  const candidates = [process.env.PERCH_CODEX_BIN, "/opt/homebrew/bin/codex", join(homedir(), ".local", "bin", "codex")];
  const found = candidates.find((c): c is string => Boolean(c && existsSync(c)));
  if (!found) throw new Error("Codex CLI is not installed; install it or set PERCH_CODEX_BIN");
  return found;
}

/** MCP servers in the user's Codex config, to switch off for a browser task. */
export function otherCodexServers(config = join(homedir(), ".codex", "config.toml")): string[] {
  if (!existsSync(config)) return [];
  const names = [...readFileSync(config, "utf8").matchAll(/^\[mcp_servers\.([A-Za-z0-9_-]+)\]/gm)].map((m: RegExpMatchArray) => m[1]!);
  return [...new Set(names)].filter((n) => n !== "perch");
}

/**
 * Codex features a browser task has no use for. The user's coding plugins and hooks alone added
 * 13,000 tokens to every request and kept Codex running about 4 s after it had answered.
 */
const CODEX_EXTRAS = ["plugins", "hooks", "apps", "multi_agent", "image_generation", "goals", "tool_suggest", "skill_mcp_dependency_install", "view_image"];

const featuresByBinary = new Map<string, string[]>();

/** Which of CODEX_EXTRAS this Codex has: it refuses to start when told to turn off one it does not know. */
export function codexExtras(binary = codexBinary()): string[] {
  const known = featuresByBinary.get(binary);
  if (known) return known;
  const listed = Bun.spawnSync([binary, "features", "list"], { stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: 3000, env: subscriptionEnv() });
  const names = new Set(listed.success ? listed.stdout.toString().split("\n").map((line) => line.split(/\s/)[0]) : []);
  const found = CODEX_EXTRAS.filter((name) => names.has(name));
  // A failed listing is not kept, so the next run asks again.
  if (listed.success) featuresByBinary.set(binary, found);
  return found;
}

/** Reasoning effort names Codex accepts; anything else is refused before it reaches a -c override. */
const EFFORT = /^[a-z]+$/;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The `codex exec` arguments for one task: only Perch's tools, the model, and its reasoning effort.
 * The prompt goes in on stdin (runCodex), and the MCP server's environment (its session token) is
 * passed through by name from Codex's own environment: arguments are visible to any process on the Mac.
 *
 * Codex cannot be fully kept from running commands: with its shell tools off it still has a code
 * runner and any plugin servers the user installed. So it runs read-only, and is not offered for
 * private chats (sidebar-runner.ts).
 */
export function codexArgs(opts: { mcpArgs: string[]; model?: string; effort?: string; fast?: boolean; otherServers: string[]; extras?: readonly string[]; command?: string; envNames?: string[] }): string[] {
  if (opts.effort !== undefined && !EFFORT.test(opts.effort)) throw new Error(`unknown reasoning effort "${opts.effort}"`);
  const envNames = opts.envNames ?? [];
  for (const name of envNames) if (!ENV_NAME.test(name)) throw new Error(`bad environment name "${name}"`);
  return [
    "exec", "--json", "--skip-git-repo-check", "-s", "read-only",
    // No session files under ~/.codex/sessions for a browser task.
    "--ephemeral",
    "--disable", "shell_tool", "--disable", "unified_exec",
    ...(opts.extras ?? []).flatMap((name) => ["--disable", name]),
    // The user's AGENTS.md and skill list are about coding, and with no shell it could not read a skill anyway.
    "-c", "project_doc_max_bytes=0",
    "-c", "skills.include_instructions=false",
    "-c", 'approval_policy="never"',
    "-c", `mcp_servers.perch.command=${JSON.stringify(opts.command ?? process.execPath)}`,
    "-c", `mcp_servers.perch.args=${JSON.stringify(opts.mcpArgs)}`,
    ...(envNames.length ? ["-c", `mcp_servers.perch.env_vars=${JSON.stringify(envNames)}`] : []),
    // The token is for Perch's server only, never for a command Codex runs.
    "-c", 'shell_environment_policy.exclude=["PERCH_*"]',
    "-c", "mcp_servers.perch.tool_timeout_sec=120",
    // Perch applies its own approval rules to every call; Codex's prompt would only block them.
    "-c", 'mcp_servers.perch.default_tools_approval_mode="approve"',
    // Only Perch's tools and Codex's own web search: the user's other MCP servers are off for the task.
    ...opts.otherServers.flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`]),
    "-c", 'web_search="live"',
    ...(opts.model ? ["-m", opts.model] : []),
    ...(opts.effort ? ["-c", `model_reasoning_effort="${opts.effort}"`] : []),
    // Codex's name for OpenAI's fast tier; it sends it to ChatGPT as service_tier "priority".
    ...(opts.fast ? ["-c", 'service_tier="fast"'] : []),
  ];
}

/** Runs a task with Codex CLI headless (the user's own ChatGPT sign-in) and Perch's MCP tools. */
export async function runCodex(opts: RunOptions): Promise<ExternalResult> {
  const work = mkdtempSync(join(tmpdir(), "perch-exec-"));
  const mode = opts.mode ?? "guard";
  const server = mcpServer(opts, "codex", work);
  const prompt = `${systemPrompt({ mode, now: new Date(), finish: "reply", webSearch: true })}\n\nYour tools for this task are Perch's browser tools from the "perch" MCP server. Do not run shell commands or read files. Use web search for quick public lookups and the browser for the user's own sites, signed-in pages and anything you act on, then reply with the answer, including the specific facts the task asks for.\n\nTask:\n${opts.task}`;
  const args = codexArgs({ mcpArgs: server.args, command: server.command, envNames: Object.keys(server.env), model: opts.model, effort: opts.effort, fast: opts.fast, otherServers: otherCodexServers(), extras: codexExtras() });
  const child = Bun.spawn([codexBinary(), ...args], { cwd: work, stdout: "pipe", stderr: "pipe", stdin: Buffer.from(prompt), env: { ...subscriptionEnv(), ...server.env } });
  const stop = stopper(child, opts);
  // Read alongside stdout: an agent blocked writing to a full stderr pipe would never finish.
  const stderrText = new Response(child.stderr).text();
  const events: AsideEvent[] = [];
  let answer = "";
  let usage: ExternalUsage | undefined;
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  const started = new Set<string>();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const raw = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      let line: any;
      try {
        line = JSON.parse(raw);
      } catch {
        continue;
      }
      if (process.env.PERCH_DEBUG_CODEX) process.stderr.write(`${Date.now()} ${raw.slice(0, 400)}\n`);
      for (const event of codexLineToEvents(line, started)) {
        if (event.type === "message_end" && event.message.role === "assistant") answer = event.message.content[0]?.text ?? answer;
        events.push(event);
        opts.onEvent?.(event);
      }
      // The answer is in. Codex would stay a few seconds more to tidy up, with the user waiting.
      if (line.type === "turn.completed") {
        if (line.usage && typeof line.usage === "object") {
          const u = line.usage;
          usage = {
            input: (usage?.input ?? 0) + Number(u.input_tokens ?? 0),
            output: (usage?.output ?? 0) + Number(u.output_tokens ?? 0),
            cached: (usage?.cached ?? 0) + Number(u.cached_input_tokens ?? 0),
          };
        }
        child.kill("SIGTERM");
      }
    }
  }
  const exitCode = await child.exited;
  stop.done();
  const stderr = await stderrText;
  rmSync(work, { recursive: true, force: true });
  return { answer, events, exitCode, timedOut: stop.timedOut, stderr, ...(usage ? { usage } : {}) };
}
