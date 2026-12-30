/**
 * An in-memory PerchApi with sample data. It behaves the way perchd must: it validates input,
 * keeps secret values write-only, never saves a memory draft before "Save to memory", and
 * reports jobs as progress events. State is replaced, never mutated.
 */

import type {
  AboutInfo, AgentSetup, Appearance, BuiltInExtension, ChatSummary, CommandBarResult, DetectedBrowser, DraftFact, FileChoice, FileKind, JobId, JobProgress, McpImportCandidate, OnePasswordSettings, OtherAdBlocker, McpServer,
  MemoryDoc, MemorySaverSettings, SyncStatus, TabMemory, MemorySettings, NtpLayout, Onboarding, PerchApi, PermissionMode, Permissions, PolicyProblem, PrivacySettings, Provider, Routine, RoutineInput,
  RoutineProposal, SecurityInfo, SiteData, SleepRule, Skill, SystemAccess, TaskModel, Composer } from "../api";
import { APP_ICON_NAMES } from "../api";
import { DEFAULT_APPEARANCE } from "../theme/apply";
import { ACCENT_NAMES, THEME_NAMES, isLightTheme } from "../theme/tokens";
import { IMPORT_KINDS, countOf, sleepRuleText } from "../lib/labels";
import { fitEffort } from "../lib/effort";
import { redactTarget } from "../lib/redact";
import {
  type Check, checkApiKey, checkCommand, checkDohUrl, checkEndpointUrl, checkMcpUrl, checkSecretName, checkSitePattern, checkSkillLocation,
  checkTime, checkTitle, checkTrigger,
} from "../lib/validate";
import * as seed from "./seed";

/** Stand-in profile pictures: a 1×1 PNG each. */
const FAKE_ICONS = [27, 28, 29, 30].map((index) => ({ index, url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=" }));

type State = {
  profile: { name: string; icon: number; picture: string | null };
  appearance: Appearance;
  layout: NtpLayout;
  chats: readonly ChatSummary[];
  setupDone: readonly string[];
  dismissed: readonly string[];
  providers: readonly Provider[];
  composer: Composer;
  taskModels: readonly TaskModel[];
  servers: readonly McpServer[];
  skills: readonly Skill[];
  permissions: Permissions;
  privacy: PrivacySettings;
  siteData: readonly SiteData[];
  builtIns: readonly BuiltInExtension[];
  otherAdBlockers: readonly OtherAdBlocker[];
  memorySaver: MemorySaverSettings;
  tabMemory: readonly TabMemory[];
  sync: SyncStatus;
  pairing: { readonly id: string; polls: number } | null;
  memorySettings: MemorySettings;
  docs: readonly MemoryDoc[];
  draft: readonly DraftFact[];
  routines: readonly Routine[];
  proposals: readonly RoutineProposal[];
  browsers: readonly DetectedBrowser[];
  onePassword: OnePasswordSettings;
  agentSetup: AgentSetup;
  onboarding: Onboarding;
  about: AboutInfo;
  isDefault: boolean;
  files: readonly (FileChoice & { readonly kind: FileKind })[];
  buildJob: JobId | null;
  security: SecurityInfo;
};

export type FakeOptions = {
  /** Delay between job steps; 0 in tests. */
  readonly stepMs?: number;
  readonly appearance?: Partial<Appearance>;
  readonly onboarding?: Onboarding;
  /** A first run: no model signed in yet. */
  readonly signedOut?: boolean;
  /** A Mac with none of the extras: no other browser, no 1Password, no coding agents. */
  readonly bareMac?: boolean;
  /** Records navigation calls (submitQuery, openPage, …) so tests and the dev build can show them. */
  readonly onNavigate?: (what: string, detail: unknown) => void;
  readonly permissions?: Partial<Permissions>;
  /** Overrides for Settings › About, such as an update already downloaded. */
  readonly about?: Partial<AboutInfo>;
  /** Whether this Mac already syncs; on by default, with two devices. */
  readonly sync?: "on" | "off";
  /** What revealRecoveryKey does: show the key (default), or refuse as a build without the key helper. */
  readonly recoveryKey?: "shown" | "unavailable";
  /** What getSecurity reports; by default the helper is there, keys are protected and nothing needs restoring. */
  readonly security?: Partial<SecurityInfo>;
  /** What the save panel for exportBackup does: save (default), get cancelled, or fail. */
  readonly exportBackup?: "saved" | "cancelled" | "failed";
  /** What the backup file picker in restoreFromRecoveryKey does: pick a good backup (default), get cancelled, or pick a damaged file. */
  readonly backupFile?: "picked" | "cancelled" | "bad" | "other-key";
  readonly access?: SystemAccess;
  /** Makes every job fail at its last step with this message. */
  readonly failJobs?: string;
  /** What the open panel returns; by default the person picks a file. */
  readonly pickFile?: (kind: FileKind) => string | null;
  /** Perch policies in force, as perchd reports them (spec 12.2); none by default. */
  readonly policy?: Readonly<Record<string, unknown>>;
  readonly policyErrors?: readonly PolicyProblem[];
};

/** MaxPermissionMode as perchd reports it in `Permissions.maxMode`. */
const policyMaxMode = (policy: FakeOptions["policy"]): Partial<Permissions> => {
  const max = policy?.MaxPermissionMode;
  return max === "ask" || max === "guard" || max === "skip" ? { maxMode: max } : {};
};

/** A refusal with a code, as the browser sends one. */
const coded = (message: string, code: string) => Object.assign(new Error(message), { code });
const normalizeKey = (key: string) => key.replace(/[\s-]/g, "").toUpperCase();

/** perchd's answer to a write a company policy locks. */
const MANAGED = "Managed by your organization";
/** As perchd writes CSV: a cell starting with = + - or @ gets a leading ' so it is never run as a formula. */
const csvCell = (raw: string): string => {
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

const must = <T>(check: Check<T>): T => {
  if (!check.ok) throw new Error(check.error);
  return check.value;
};

const SLEEP_RULE_ERROR = "Use a domain like example.com, *.example.com, or a full URL.";
/** A dotted host name: "localhost" and bare words are not sites. */
const SITE_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** As the browser reads a never-sleep rule: Lulltab's forms (spec 5.6). */
function parseSleepRule(input: string): SleepRule {
  const raw = input.trim();
  if (!raw || raw.length > 500 || /\s/.test(raw)) throw new Error(SLEEP_RULE_ERROR);
  if (/^https?:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error(SLEEP_RULE_ERROR);
    }
    if (!SITE_HOST.test(url.hostname)) throw new Error(SLEEP_RULE_ERROR);
    // As the browser (memory_saver/sleep_rules.cc): a bare site is a host rule, anything longer a prefix.
    if ((url.pathname === "/" || url.pathname === "") && !url.search) {
      return { kind: "host", pattern: url.hostname.toLowerCase().replace(/^www\./, "") };
    }
    return { kind: "prefix", pattern: `${url.origin}${url.pathname}${url.search}`.replace(/\/$/, "") };
  }
  const exact = raw.startsWith("=");
  const wild = raw.startsWith("*.");
  const rest = raw.slice(exact ? 1 : wild ? 2 : 0);
  const slash = rest.indexOf("/");
  const host = (slash === -1 ? rest : rest.slice(0, slash)).toLowerCase();
  if (!SITE_HOST.test(host) || (slash !== -1 && (exact || wild))) throw new Error(SLEEP_RULE_ERROR);
  if (slash !== -1) return { kind: "prefix", pattern: `${host}${rest.slice(slash)}` };
  return { kind: exact ? "host" : wild ? "wildcard" : "domain", pattern: host };
}

let counter = 0;
/** Every word of the query must appear in the title or URL; titles that start with the query come first. */
function matchCommandBar(items: readonly CommandBarResult[], text: string): readonly CommandBarResult[] {
  const q = text.trim().toLowerCase();
  const words = q.split(/\s+/);
  const hits = items.filter((r) => words.every((w) => `${r.title} ${r.url}`.toLowerCase().includes(w)));
  const score = (r: CommandBarResult) => (r.title.toLowerCase().startsWith(q) ? 0 : r.title.toLowerCase().includes(q) ? 1 : 2);
  return [...hits].sort((a, b) => score(a) - score(b)).slice(0, 8);
}

const newId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${(counter++).toString(36)}`;
const MODE_ORDER: readonly PermissionMode[] = ["ask", "guard", "skip"];
const DEFAULT_FILE_NAMES: Readonly<Record<FileKind, string>> = { "memory-export": "export.zip", "passwords-csv": "Passwords.csv", "safari-export": "Safari Export.zip" };

export function createFakeApi(options: FakeOptions = {}): PerchApi {
  const stepMs = options.stepMs ?? 400;
  const navigate = options.onNavigate ?? (() => undefined);
  let state: State = {
    profile: { name: "Your Perch", icon: 27, picture: null },
    appearance: { ...DEFAULT_APPEARANCE, ...options.appearance },
    layout: { railOpen: true, hidden: [], recentTab: "chats" },
    chats: seed.CHATS,
    setupDone: [],
    dismissed: [],
    providers: options.signedOut
      ? seed.PROVIDERS.map((p) => (p.state === "connected" ? { ...p, state: "signed-out" as const, account: undefined } : p))
      : seed.PROVIDERS,
    composer: seed.COMPOSER,
    taskModels: seed.TASK_MODELS,
    servers: seed.MCP_SERVERS,
    skills: seed.SKILLS,
    permissions: { ...seed.PERMISSIONS, ...policyMaxMode(options.policy), ...options.permissions },
    privacy: seed.PRIVACY,
    siteData: seed.SITE_DATA,
    otherAdBlockers: [{ id: "gighmmpiobklfepjocnamgkkbiglidom", name: "AdBlock" }],
    builtIns: (["perch", "backrow", "caveatly"] as const).map((name) => ({ name, enabled: true })),
    memorySaver: seed.MEMORY_SAVER,
    tabMemory: seed.TAB_MEMORY,
    sync: options.sync === "off" ? seed.SYNC_OFF : seed.SYNC_ON,
    pairing: null,
    memorySettings: seed.MEMORY_SETTINGS,
    docs: seed.MEMORY_DOCS,
    draft: [],
    routines: seed.ROUTINES,
    proposals: seed.PROPOSALS,
    browsers: options.bareMac ? [] : seed.BROWSERS,
    agentSetup: {
      agents: [
        { id: "claude", name: "Claude Code", found: true, installed: false, connected: false },
        { id: "claude-desktop", name: "Claude Desktop", found: true, installed: false, connected: false },
        { id: "codex", name: "Codex", found: true, installed: false, connected: false },
        { id: "grok", name: "Grok", found: false, installed: false, connected: false },
      ].map((a) => ({ ...a, found: a.found && !options.bareMac })) as AgentSetup["agents"],
      command: { installed: false, path: "/Users/you/.local/bin/perch" },
    },
    onePassword: options.bareMac ? { installed: false, accounts: [], chosen: [] } : {
      installed: true,
      accounts: [{ id: "FAKEUSER0000000000000001", email: "you@example.com", url: "my.1password.com" }, { id: "FAKEUSER0000000000000002", email: "you@work.example", url: "work.1password.com" }],
      chosen: [],
    },
    onboarding: options.onboarding ?? { finished: false, done: [] },
    about: { ...seed.ABOUT, ...options.about },
    isDefault: false,
    files: [],
    buildJob: null,
    security: { available: true, protected: true, needsRestore: false, ...options.security },
  };
  const memorySaverLocked = () => (options.policy?.BuiltInExtensions as { memorySaver?: unknown } | undefined)?.memorySaver !== undefined;
  const set = (patch: Partial<State>) => {
    state = { ...state, ...patch };
  };
  const jobs = new Map<JobId, JobProgress>();
  const listeners = new Map<JobId, Set<(p: JobProgress) => void>>();
  const emit = (p: JobProgress) => {
    jobs.set(p.jobId, p);
    for (const l of listeners.get(p.jobId) ?? []) l(p);
  };
  const markDone = (id: string) => {
    if (!state.setupDone.includes(id)) set({ setupDone: [...state.setupDone, id] });
  };

  function runJob(steps: readonly string[], onDone: () => readonly string[], onEnd: () => void = () => undefined): JobId {
    const jobId = newId("job");
    const total = steps.length;
    const end = () => {
      onEnd();
      if (options.failJobs) emit({ jobId, state: "failed", step: steps[total - 1] ?? "", done: total - 1, total, error: options.failJobs });
      else emit({ jobId, state: "done", step: "Done", done: total, total, summary: onDone() });
    };
    emit({ jobId, state: "running", step: steps[0] ?? "", done: 0, total });
    steps.forEach((step, i) => {
      setTimeout(() => {
        emit({ jobId, state: "running", step, done: i + 1, total });
        if (i === total - 1) setTimeout(end, stepMs);
      }, stepMs * (i + 1));
    });
    return jobId;
  }
  const checkMode = (mode: PermissionMode) => {
    const max = state.permissions.maxMode;
    if (!MODE_ORDER.includes(mode)) throw new Error("Unknown permission mode");
    if (max && MODE_ORDER.indexOf(mode) > MODE_ORDER.indexOf(max)) throw new Error(MANAGED);
  };
  const file = (id: string | undefined, kind: FileKind) => state.files.find((f) => f.id === id && f.kind === kind);
  /** Import candidates as perchd returns them: targets redacted, found tokens listed as Keychain names. */
  const candidates = () => {
    const names = new Set(state.servers.map((s) => `${s.source}:${s.name}`));
    return seed.MCP_CANDIDATES.map((c): McpImportCandidate => {
      const r = redactTarget(c.target);
      return {
        ...c, target: r.target, secretNames: [...c.secretNames, ...r.secrets.map((x) => x.name)],
        alreadyAdded: c.alreadyAdded || names.has(`${c.source}:${c.name}`),
      };
    });
  };

  const provider = (id: Provider["id"]) => {
    const p = state.providers.find((x) => x.id === id);
    if (!p) throw new Error(`Unknown provider ${id}`);
    return p;
  };
  const replaceProvider = (next: Provider) => {
    set({ providers: state.providers.map((p) => (p.id === next.id ? next : p)) });
    return next;
  };
  const server = (id: string) => {
    const s = state.servers.find((x) => x.id === id);
    if (!s) throw new Error("That server was removed");
    return s;
  };
  const routine = (id: string) => {
    const r = state.routines.find((x) => x.id === id);
    if (!r) throw new Error("That routine was deleted");
    return r;
  };
  const checkRoutine = (input: RoutineInput): RoutineInput => {
    const title = must(checkTitle(input.title));
    if (!input.prompt.trim()) throw new Error("Say what the routine should do");
    const s = input.schedule;
    if (s.kind === "daily") {
      must(checkTime(s.time));
      if (s.days.length === 0) throw new Error("Pick at least one day");
    }
    if (s.kind === "interval" && !(Number.isInteger(s.hours) && s.hours >= 1 && s.hours <= 168)) throw new Error("Pick between 1 and 168 hours");
    const schedule = s.kind === "trigger" ? must(checkTrigger(s.event, s.match)) : s;
    return { ...input, title, prompt: input.prompt.trim(), schedule };
  };

  return {
    async getAppearance() {
      return state.appearance;
    },
    async setAppearance(patch) {
      if (patch.theme && !THEME_NAMES.includes(patch.theme)) throw new Error("Unknown theme");
      if (patch.darkTheme && (!THEME_NAMES.includes(patch.darkTheme) || isLightTheme(patch.darkTheme))) throw new Error("Unknown theme");
      if (patch.accent && !ACCENT_NAMES.includes(patch.accent)) throw new Error("Unknown accent");
      if (patch.appIcon && !APP_ICON_NAMES.includes(patch.appIcon)) throw new Error("Unknown app icon");
      set({ appearance: { ...state.appearance, ...patch } });
      return state.appearance;
    },

    async getNtpLayout() {
      return state.layout;
    },
    async setNtpLayout(patch) {
      set({ layout: { ...state.layout, ...patch } });
      return state.layout;
    },
    async listChats(limit) {
      return state.chats.slice(0, limit);
    },
    async searchChats(text) {
      const q = text.trim().toLowerCase();
      return q ? state.chats.filter((c) => `${c.title} ${c.snippet}`.toLowerCase().includes(q)) : state.chats;
    },
    async listSuggestions() {
      const setup = seed.SETUP_SUGGESTIONS.filter((s) => !state.setupDone.includes(s.id) && !state.dismissed.includes(s.id));
      const tasks = state.setupDone.includes("setup-memory") ? seed.TASK_SUGGESTIONS.filter((s) => !state.dismissed.includes(s.id)) : [];
      return [...setup, ...tasks].slice(0, 3);
    },
    async dismissSuggestion(id) {
      set({ dismissed: [...state.dismissed, id] });
    },
    async autocompleteAddress(text) {
      const typed = text.trim().toLowerCase();
      if (!typed) return { matches: [] };
      // History first, as the address bar ranks sites you visit; then a search for the text.
      const sites = [...seed.HISTORY, ...seed.BOOKMARKS]
        .map((h) => h.url.replace(/^https?:\/\/(www\.)?/, ""))
        .filter((u, i, all) => u.toLowerCase().startsWith(typed) && all.indexOf(u) === i)
        .slice(0, 4)
        .map((u, i) => ({ contents: u, description: "", url: `https://${u}`, kind: "url" as const, inline: i === 0 ? u.slice(typed.length) : "", default: i === 0 }));
      const search = { contents: text.trim(), description: "Brave Search", url: `https://search.brave.com/search?q=${encodeURIComponent(text.trim())}`, kind: "search" as const, inline: "", default: sites.length === 0 };
      return { matches: [...sites, search] };
    },
    async openAddress(url) {
      if (!/^(https?:|chrome:|about:blank)/.test(url)) throw new Error("That address can't be opened here");
      navigate("open-address", url);
    },
    async submitQuery(query) {
      if (!query.text.trim()) throw new Error("Type something to search or ask");
      navigate("query", query);
      // Like perchd: asking starts a chat, which then shows as the newest one.
      if (query.mode === "ask") {
        const chat: ChatSummary = { id: `chat-${state.chats.length + 1}`, title: query.text.slice(0, 60), snippet: "", updatedAt: new Date().toISOString(), status: "running" };
        set({ chats: [chat, ...state.chats] });
        // The answer comes in shortly after.
        setTimeout(() => set({ chats: state.chats.map((c) => (c.id === chat.id ? { ...c, status: "idle", snippet: "Done.", updatedAt: new Date().toISOString() } : c)) }), 300);
      }
    },
    async openChat(id) {
      navigate("chat", id);
    },
    async newChat() {
      navigate("new-chat", null);
    },
    async openPage(page, section, newTab) {
      navigate("page", { page, section, ...(newTab ? { newTab } : {}) });
    },
    async chooseFile(kind) {
      const name = options.pickFile ? options.pickFile(kind) : DEFAULT_FILE_NAMES[kind];
      if (name === null) return null;
      const choice = { id: newId("file"), name };
      set({ files: [...state.files, { ...choice, kind }] });
      return choice;
    },

    async getComposer() {
      // As in perchd, chats run on a plan, Claude Code or Codex, never on an API key alone.
      const chats = !options.signedOut || !options.bareMac || state.providers.some((p) => p.kind === "subscription" && p.state === "connected");
      return chats ? state.composer : { ...state.composer, models: [], model: "" };
    },
    async setComposer(patch) {
      if (patch.model !== undefined && !state.composer.models.some((m) => m.id === patch.model)) throw new Error("That model isn't available");
      const next = { ...state.composer, ...patch };
      const efforts = next.models.find((m) => m.id === next.model)?.efforts ?? [];
      set({ composer: { ...next, effort: fitEffort(efforts, next.effort) } });
      return state.composer;
    },
    async listProviders() {
      return state.providers;
    },
    async signIn(id) {
      const p = provider(id);
      if (p.kind !== "subscription") throw new Error(`${p.name} connects with a key or an endpoint`);
      if (id === "claude") return { ...p, awaitingCode: true };
      return replaceProvider({ ...p, state: "connected", account: id === "claude-code" ? "Claude Code 2.4" : "neel@example.com", message: undefined });
    },
    async finishSignIn(id, code) {
      const p = provider(id);
      if (!code.includes("#")) throw new Error("Paste the whole code the Claude page shows, including the part after #.");
      return replaceProvider({ ...p, state: "connected", account: "Claude Max", message: undefined });
    },
    async signOut(id) {
      const { account: _account, ...rest } = provider(id);
      return replaceProvider({ ...rest, state: "signed-out" });
    },
    async connectProvider(input) {
      if (input.kind === "api-key") {
        const key = must(checkApiKey(input.key));
        return replaceProvider({ ...provider(input.provider), state: "connected", account: `Key ending ${key.slice(-4)}` });
      }
      const url = must(checkEndpointUrl(input.baseUrl));
      if (input.key) must(checkApiKey(input.key));
      must(checkTitle(input.name, 60));
      return replaceProvider({ ...provider("local"), state: "connected", account: new URL(url).host });
    },
    async listModels() {
      const connected = new Set(state.providers.filter((p) => p.state === "connected").map((p) => p.id));
      return seed.MODELS.filter((m) => connected.has(m.provider));
    },
    async getTaskModels() {
      return state.taskModels;
    },
    async setTaskModel(role, patch) {
      if (patch.modelId && !seed.MODELS.some((m) => m.id === patch.modelId)) throw new Error("That model isn't available");
      const next = { ...state.taskModels.find((t) => t.role === role)!, ...patch };
      set({ taskModels: state.taskModels.map((t) => (t.role === role ? next : t)) });
      return next;
    },

    async listMcpServers() {
      return state.servers;
    },
    async scanMcpImports() {
      return candidates();
    },
    async importMcpServers(keys) {
      const added = candidates().filter((c) => keys.includes(c.key) && !c.alreadyAdded).map((c): McpServer => ({
        id: newId("mcp"), name: c.name, transport: c.transport, target: c.target, source: c.source,
        tools: 0, readOnlyTools: 0, trusted: false, enabled: true, secretNames: c.secretNames,
      }));
      set({ servers: [...state.servers, ...added] });
      return added;
    },
    async addMcpServer(input) {
      const name = must(checkTitle(input.name, 60));
      const typed = input.transport === "stdio" ? must(checkCommand(input.target)) : must(checkMcpUrl(input.target));
      const { target, secrets: found } = redactTarget(typed);
      const secretNames = [...input.secrets.map((s) => {
        if (!s.value) throw new Error(`Enter a value for ${s.name}`);
        return must(checkSecretName(s.name));
      }), ...found.map((s) => s.name)];
      const created: McpServer = { id: newId("mcp"), name, transport: input.transport, target, source: "manual", tools: 0, readOnlyTools: 0, trusted: false, enabled: true, secretNames };
      set({ servers: [...state.servers, created] });
      return created;
    },
    async updateMcpServer(id, patch) {
      const next = { ...server(id), ...patch };
      set({ servers: state.servers.map((s) => (s.id === id ? next : s)) });
      return next;
    },
    async removeMcpServer(id) {
      set({ servers: state.servers.filter((s) => s.id !== id) });
    },
    async listSkills() {
      return state.skills;
    },
    async addSkill(input) {
      const location = must(checkSkillLocation(input.origin, input.location));
      const name = location.replace(/\.git$/, "").split(/[/:]/).filter(Boolean).at(-1) ?? "skill";
      const created: Skill = { id: newId("skill"), name, description: "Added from " + location, origin: input.origin, location, enabled: true };
      set({ skills: [...state.skills, created] });
      return created;
    },
    async setSkillEnabled(id, enabled) {
      const s = state.skills.find((x) => x.id === id);
      if (!s) throw new Error("That skill was removed");
      const next = { ...s, enabled };
      set({ skills: state.skills.map((x) => (x.id === id ? next : x)) });
      return next;
    },
    async removeSkill(id) {
      if (state.skills.find((s) => s.id === id)?.origin === "built-in") throw new Error("Built-in skills can be turned off, not removed");
      set({ skills: state.skills.filter((s) => s.id !== id) });
    },

    async getPermissions() {
      return state.permissions;
    },
    async setPermissionMode(mode) {
      checkMode(mode);
      set({ permissions: { ...state.permissions, mode } });
      return state.permissions;
    },
    async addSiteRule(input) {
      const pattern = must(checkSitePattern(input.pattern));
      const rules = state.permissions.siteRules;
      const siteRules = rules.some((r) => r.pattern === pattern)
        ? rules.map((r) => (r.pattern === pattern ? { ...r, rule: input.rule } : r))
        : [...rules, { id: newId("rule"), pattern, rule: input.rule }];
      set({ permissions: { ...state.permissions, siteRules } });
      return state.permissions;
    },
    async removeSiteRule(id) {
      set({ permissions: { ...state.permissions, siteRules: state.permissions.siteRules.filter((r) => r.id !== id) } });
      return state.permissions;
    },
    async setClientMode(id, mode) {
      checkMode(mode);
      set({ permissions: { ...state.permissions, clientRules: state.permissions.clientRules.map((c) => (c.id === id ? { ...c, mode } : c)) } });
      return state.permissions;
    },

    async getPrivacy() {
      return state.privacy;
    },
    async listAuditLog(query) {
      const older = query.before ? seed.AUDIT_LOG.filter((e) => e.at < query.before!) : seed.AUDIT_LOG;
      return older.slice(0, Math.max(0, Math.min(query.limit, 500)));
    },
    async exportAuditLog(format = "jsonl") {
      if (format !== "jsonl" && format !== "csv") throw new Error('"format" must be one of jsonl, csv');
      const entries = [...seed.AUDIT_LOG].reverse();
      const text = format === "csv"
        ? `${["at,client,tab,site,action,outcome", ...entries.map((e) => [e.at, e.client, e.tab, e.site, e.action, e.outcome].map(csvCell).join(","))].join("\r\n")}\r\n`
        : entries.map((e) => `${JSON.stringify(e)}\n`).join("");
      return { name: `perch-activity-2026-11-07.${format}`, type: format === "csv" ? "text/csv" : "application/x-ndjson", entries: entries.length, text };
    },
    async getPolicy() {
      const values = options.policy ?? {};
      return { managed: Object.keys(values).length > 0, values, errors: options.policyErrors ?? [] };
    },

    async setPrivacy(patch) {
      if (patch.dohCustomUrl) must(checkDohUrl(patch.dohCustomUrl));
      const next = { ...state.privacy, ...patch };
      if (next.dohProvider === "custom" && !checkDohUrl(next.dohCustomUrl).ok) throw new Error("Enter the resolver's https:// address first");
      set({ privacy: next });
      return state.privacy;
    },
    async setBackgroundConnection(id, enabled) {
      set({ privacy: { ...state.privacy, backgroundConnections: state.privacy.backgroundConnections.map((c) => (c.id === id ? { ...c, enabled } : c)) } });
      return state.privacy;
    },
    async removeBlockerException(host) {
      set({ privacy: { ...state.privacy, blockerExceptions: state.privacy.blockerExceptions.filter((h) => h !== host) } });
      return state.privacy;
    },
    async listSiteData() {
      return state.siteData;
    },
    async forgetSite(host) {
      set({ siteData: state.siteData.filter((s) => s.host !== host) });
    },
    async listBuiltInExtensions() {
      return state.builtIns;
    },
    async setBuiltInExtension(name, enabled) {
      if (!state.builtIns.some((b) => b.name === name)) throw new Error("Unknown built-in extension");
      set({ builtIns: state.builtIns.map((b) => (b.name === name ? { ...b, enabled } : b)) });
      return state.builtIns;
    },

    async getSync() {
      return state.sync;
    },
    async startSyncPairing() {
      if (state.sync.on) throw new Error("Sync is already on for this Mac.");
      const id = newId("pair");
      set({ pairing: { id, polls: 0 } });
      return { pairingId: id, qr: "perch://pair?code=K7QD2M9XHT4W", code: "K7QD-2M9X-HT4W", expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() };
    },
    async checkSyncPairing(pairingId) {
      const p = state.pairing;
      if (!p || p.id !== pairingId) throw new Error("This pairing has ended. Start again.");
      p.polls++;
      if (p.polls < 2) return null;
      set({ pairing: null, sync: { ...seed.SYNC_ON, lastSync: null } });
      return state.sync;
    },
    async syncNow() {
      if (!state.sync.on) throw new Error("Sync is off.");
      set({ sync: { ...state.sync, lastSync: new Date().toISOString(), lastError: null } });
      return state.sync;
    },
    async removeSyncDevice(id) {
      const device = state.sync.devices.find((d) => d.id === id);
      if (!device) throw new Error("That device is no longer on your account.");
      if (device.current) throw new Error("To stop syncing this Mac, turn sync off.");
      set({ sync: { ...state.sync, devices: state.sync.devices.filter((d) => d.id !== id) } });
      return state.sync;
    },
    async turnOffSync() {
      set({ sync: seed.SYNC_OFF });
      return state.sync;
    },
    async revealRecoveryKey() {
      if (options.recoveryKey === "unavailable") throw Object.assign(new Error("This build of Perch can't show the recovery key."), { code: "unavailable" });
      if (!state.sync.on) throw new Error("Sync is off.");
      return seed.RECOVERY_KEY;
    },

    async getSecurity() {
      return state.security;
    },
    async exportBackup() {
      if (!state.security.available) throw coded("This build of Perch has no key helper.", "unavailable");
      if (options.exportBackup === "cancelled") return { saved: false };
      if (options.exportBackup === "failed") throw coded("Perch couldn't write the backup.", "failed");
      return { saved: true, name: `Perch backup ${new Date().toISOString().slice(0, 10)}.perchbackup` };
    },
    async startFresh() {
      state.security = { ...state.security, needsRestore: false };
    },
    async restoreFromRecoveryKey({ recoveryKey, fromBackup, replaceData }) {
      if (!state.security.available) throw coded("This build of Perch has no key helper.", "unavailable");
      // As the browser: any case, spaces and dashes are fine; a key that doesn't decode or match is "wrong-key".
      if (normalizeKey(recoveryKey) !== normalizeKey(seed.RECOVERY_KEY)) throw coded("That recovery key doesn't match.", "wrong-key");
      if (fromBackup && options.backupFile === "cancelled") return { restored: false };
      if (fromBackup && options.backupFile === "bad") throw coded("That file isn't a Perch backup.", "bad-backup");
      if (fromBackup && options.backupFile === "other-key" && !replaceData) {
        throw coded("That backup replaces Perch data made with a different key.", "replaces-data");
      }
      set({ security: { ...state.security, needsRestore: false } });
      return { restored: true };
    },

    async getMemorySaver() {
      return state.memorySaver;
    },
    async setMemorySaver(patch) {
      if (memorySaverLocked()) throw new Error(MANAGED);
      const t = patch.timeoutMinutes;
      if (t !== undefined && !(Number.isInteger(t) && t >= 0 && t <= 1440)) throw new Error("Choose a time between 0 minutes and a day");
      const rules = patch.rules?.map((r) => parseSleepRule(sleepRuleText(r)));
      const sleepPinned = patch.sleepPinned ?? state.memorySaver.sleepPinned ?? false;
      set({ memorySaver: { timeoutMinutes: t ?? state.memorySaver.timeoutMinutes, rules: rules ?? state.memorySaver.rules, sleepPinned } });
      return state.memorySaver;
    },
    async addSleepRule(input) {
      if (memorySaverLocked()) throw new Error(MANAGED);
      const rule = parseSleepRule(input);
      const known = state.memorySaver.rules.some((r) => r.kind === rule.kind && r.pattern === rule.pattern);
      if (known) throw new Error("That site is already on the list.");
      set({ memorySaver: { ...state.memorySaver, rules: [...state.memorySaver.rules, rule] } });
      return state.memorySaver;
    },
    async listTabMemory() {
      return state.tabMemory;
    },
    async sleepTab(id) {
      if (!state.tabMemory.some((t) => t.id === id && !t.asleep)) throw new Error("That tab can't sleep right now");
      set({ tabMemory: state.tabMemory.map((t) => (t.id === id ? { ...t, bytes: 0, asleep: true, awake: undefined } : t)) });
      return state.tabMemory;
    },
    async listOtherAdBlockers() {
      return state.otherAdBlockers;
    },
    async turnOffAdBlocker(id) {
      if (!state.otherAdBlockers.some((b) => b.id === id)) throw new Error("That extension is already off");
      set({ otherAdBlockers: state.otherAdBlockers.filter((b) => b.id !== id) });
      return state.otherAdBlockers;
    },

    async queryCommandBar(text) {
      if (!text.trim()) return seed.OPEN_TABS.slice(0, 8);
      return [seed.OPEN_TABS, seed.HISTORY, seed.BOOKMARKS].flatMap((list) => matchCommandBar(list, text));
    },
    async runCommandBarItem(item) {
      if (item.kind === "tab" && !seed.OPEN_TABS.some((t) => t.tabId === item.tabId)) throw new Error("That tab is closed");
      if ((item.kind === "history" || item.kind === "bookmark") && !item.url) throw new Error("Nothing to open");
      if (item.kind === "command" && !item.id) throw new Error("Unknown command");
      navigate("command-bar", item);
    },
    async closeCommandBar() {
      navigate("close-command-bar", null);
    },
    async openCommandBar() {
      navigate("open-command-bar", null);
    },
    async getDefaultBrowser() {
      return { isDefault: state.isDefault };
    },
    async setDefaultBrowser() {
      navigate("default-browser", null);
      set({ isDefault: true });
    },
    async getPracticePage() {
      return { url: "http://127.0.0.1:4100/practice/checkout/review" };
    },
    async showAgentTab(url) {
      navigate("show-agent-tab", url);
    },
    async showThisTab() {
      navigate("show-this-tab", null);
    },
    async finishTour() {
      navigate("finish-tour", null);
    },
    async getProfile() {
      return { ...state.profile, icons: FAKE_ICONS };
    },
    async setProfilePicture(png) {
      set({ profile: { ...state.profile, picture: png === null ? null : `data:image/png;base64,${png}` } });
    },
    async setProfile(patch) {
      if (patch.name !== undefined && !patch.name.trim()) throw new Error("Give the profile a name of 1 to 50 characters");
      set({ profile: { ...state.profile, ...(patch.name !== undefined ? { name: patch.name.trim() } : {}), ...(patch.icon !== undefined ? { icon: patch.icon } : {}) } });
    },

    async startMemoryChat(_always) {
      const chat: ChatSummary = { id: `chat-${state.chats.length + 1}`, title: "Build my memory", snippet: "", updatedAt: new Date().toISOString(), status: "running" };
      set({ chats: [chat, ...state.chats] });
      navigate("background-tab", `chat:${chat.id}`);
      return { chatId: chat.id };
    },
    async getAgentSetup() {
      return state.agentSetup;
    },
    async connectAgents() {
      const s = state.agentSetup;
      set({
        agentSetup: {
          agents: s.agents.map((a) => (a.found ? { ...a, installed: true } : a)),
          command: { ...s.command, installed: true, shellFile: "/Users/you/.zprofile" },
        },
      });
      return state.agentSetup;
    },

    async getMemorySettings() {
      // As perchd: with memory off by policy, the switches show off whatever was chosen before.
      const off = options.policy?.MemoryEnabled === false;
      return off ? { ...state.memorySettings, extraction: false, historyExtraction: false, dreaming: false } : state.memorySettings;
    },
    async setMemorySettings(patch) {
      const off = options.policy?.MemoryEnabled === false || (patch.historyExtraction && options.policy?.HistoryExtractionEnabled === false);
      if (off && Object.values(patch).some((v) => v === true)) throw new Error(MANAGED);
      set({ memorySettings: { ...state.memorySettings, ...patch } });
      return state.memorySettings;
    },
    async listMemoryPages() {
      return state.docs.map((d) => ({
        path: d.path, title: d.title, updatedAt: d.updatedAt, bytes: new TextEncoder().encode(d.body).length,
        folder: (d.path.includes("/") ? d.path.split("/")[0] : "") as never,
      }));
    },
    async readMemoryPage(path) {
      const doc = state.docs.find((d) => d.path === path);
      if (!doc) throw new Error("That memory page was deleted");
      return doc;
    },
    async writeMemoryPage(path, body) {
      const doc = state.docs.find((d) => d.path === path);
      if (!doc) throw new Error("That memory page was deleted");
      const next = { ...doc, body, updatedAt: new Date().toISOString() };
      set({ docs: state.docs.map((d) => (d.path === path ? next : d)) });
      return next;
    },
    async deleteMemoryPage(path) {
      set({ docs: state.docs.filter((d) => d.path !== path) });
    },
    async wipeMemory() {
      set({ docs: [], draft: [] });
    },
    async listDreamLogs(limit) {
      return seed.DREAM_LOGS.slice(0, limit);
    },
    async listMemoryChanges(limit) {
      return state.docs.slice(0, limit).map((d, i) => ({ id: i.toString(16).padStart(16, "0"), at: d.updatedAt, action: "add" as const, path: d.path, detail: d.body.split("\n").find((l) => l.startsWith("- "))?.slice(2) ?? d.title, source: "chat" }));
    },
    async undoMemoryChange(id) {
      const doc = state.docs[Number.parseInt(id, 16)];
      if (!doc) throw new Error("That change can no longer be undone");
      set({ docs: state.docs.filter((d) => d !== doc) });
    },
    async searchMemory(query) {
      const q = query.trim().toLowerCase();
      if (!q) return [];
      return state.docs
        .filter((d) => `${d.title} ${d.body}`.toLowerCase().includes(q))
        .map((d) => ({ path: d.path, title: d.title, snippet: d.body.split("\n").find((l) => l.toLowerCase().includes(q))?.replace(/^- /, "") ?? "" }));
    },
    async listSetupSources() {
      return seed.SETUP_SOURCES;
    },
    async startProfileBuild(sourceIds, files = {}) {
      if (state.buildJob) throw new Error("A build is already running");
      if (sourceIds.length === 0) throw new Error("Turn on at least one source");
      const picked = seed.SETUP_SOURCES.filter((s) => sourceIds.includes(s.id));
      const blocked = picked.find((s) => !s.available);
      if (blocked) throw new Error(`${blocked.name} isn't available yet`);
      const missing = picked.find((s) => s.needs === "export-file" && !file(files[s.id], "memory-export"));
      if (missing) throw new Error(`Choose the export file for ${missing.name}, or turn it off`);
      const steps = [...picked.map((s) => `Reading ${s.name.charAt(0).toLowerCase()}${s.name.slice(1)}`), "Checking what is missing", "Draft ready"];
      const jobId = runJob(steps, () => {
        set({ draft: seed.DRAFT_FACTS });
        return [`${seed.DRAFT_FACTS.length} facts to review`];
      }, () => set({ buildJob: null }));
      set({ buildJob: jobId });
      return jobId;
    },
    async getProfileBuild() {
      return state.buildJob;
    },
    async getProfileDraft() {
      return state.draft;
    },
    async saveProfileDraft(facts) {
      const lines = facts.map((f) => `- ${f.text.trim()}`).filter((l) => l.length > 2);
      const user = state.docs.find((d) => d.path === "USER.md");
      const body = `${user?.body.trimEnd() ?? "# About you"}\n${lines.join("\n")}\n`;
      const nextUser: MemoryDoc = { path: "USER.md", title: "About you", body, updatedAt: new Date().toISOString() };
      set({ docs: [nextUser, ...state.docs.filter((d) => d.path !== "USER.md")], draft: [] });
      markDone("setup-memory");
      return { saved: lines.length };
    },
    async discardProfileDraft() {
      set({ draft: [] });
    },

    async listRoutines() {
      return state.routines;
    },
    async saveRoutine(input) {
      const clean = checkRoutine(input);
      if (clean.id) {
        const next = { ...routine(clean.id), title: clean.title, prompt: clean.prompt, schedule: clean.schedule };
        set({ routines: state.routines.map((r) => (r.id === clean.id ? next : r)) });
        return next;
      }
      const created: Routine = { id: newId("routine"), title: clean.title, prompt: clean.prompt, schedule: clean.schedule, enabled: true };
      set({ routines: [...state.routines, created] });
      markDone("setup-routines");
      return created;
    },
    async setRoutineEnabled(id, enabled) {
      const next = { ...routine(id), enabled };
      set({ routines: state.routines.map((r) => (r.id === id ? next : r)) });
      return next;
    },
    async deleteRoutine(id) {
      set({ routines: state.routines.filter((r) => r.id !== id) });
    },
    async runRoutine(id) {
      const next: Routine = { ...routine(id), lastRun: { at: new Date().toISOString(), outcome: "ok" } };
      set({ routines: state.routines.map((r) => (r.id === id ? next : r)) });
    },
    async findRoutineProposals() {
      return state.proposals;
    },
    async acceptProposal(id) {
      const p = state.proposals.find((x) => x.id === id);
      if (!p) throw new Error("That suggestion is gone");
      set({ proposals: state.proposals.filter((x) => x.id !== id) });
      const created: Routine = { id: newId("routine"), title: p.title, prompt: p.prompt, schedule: p.schedule, enabled: true };
      set({ routines: [...state.routines, created] });
      markDone("setup-routines");
      return created;
    },
    async dismissProposal(id) {
      set({ proposals: state.proposals.filter((x) => x.id !== id) });
    },

    async detectBrowsers() {
      return state.browsers;
    },
    async getSystemAccess() {
      return options.access ?? { fullDiskAccess: false };
    },
    async restartPerch() {
      navigate("restart", null);
    },
    async openFullDiskAccess() {
      navigate("system-settings", "full-disk-access");
    },
    async startImport(request) {
      if (request.kinds.length === 0) throw new Error("Pick at least one thing to import");
      const browser = state.browsers.find((b) => b.id === request.browser);
      const ids = request.profiles ?? [request.profile];
      if (!browser || ids.length === 0 || !ids.every((id) => browser.profiles.some((p) => p.id === id))) throw new Error("That browser profile wasn't found");
      const picked = browser.options.filter((o) => request.kinds.includes(o.kind) && o.available);
      if (picked.some((o) => o.needs === "csv-export") && !file(request.passwordsCsv, "passwords-csv")) {
        throw new Error("Choose the passwords file you exported, or untick Passwords");
      }
      if (request.safariExport !== undefined && !file(request.safariExport, "safari-export")) throw new Error("Choose the file Safari exported");
      if (picked.some((o) => o.kind === "passwords" && o.needs === "safari-export") && request.safariExport === undefined) {
        throw new Error("Safari's passwords come from its export file");
      }
      // Like perchd: each profile in turn, its lines named after it when there are several.
      const names = ids.map((id) => browser.profiles.find((p) => p.id === id)!.name);
      const steps = names.flatMap((name) => picked.map((o) => `Importing ${IMPORT_KINDS[o.kind].label.toLowerCase()}${ids.length > 1 ? ` from ${name}` : ""}`));
      return runJob(steps, () => {
        markDone("setup-import");
        return names.flatMap((name) =>
          picked.map((o) => {
            const noun = IMPORT_KINDS[o.kind].noun;
            const line = o.kind === "tabs" && o.count !== undefined ? `${countOf(o.count, noun)}, asleep until you open them` : o.count !== undefined ? countOf(o.count, noun) : IMPORT_KINDS[o.kind].label;
            return ids.length > 1 ? `${name}: ${line}` : line;
          }),
        );
      });
    },

    async getOnePassword() {
      return state.onePassword;
    },
    async setOnePassword(chosen) {
      for (const c of chosen) {
        if (!state.onePassword.accounts.some((a) => a.id === c.account)) throw new Error("That account isn't in the 1Password app");
        if (c.vaults && c.vaults.length === 0) throw new Error("Pick at least one vault, or turn the account off");
      }
      state.onePassword = { ...state.onePassword, chosen };
      return state.onePassword;
    },
    async listOnePasswordVaults(account) {
      if (!state.onePassword.accounts.some((a) => a.id === account)) throw new Error("That account isn't in the 1Password app");
      return [{ id: "privatevault00000000000000", name: "Private" }, { id: "workvault00000000000000000", name: "Work" }];
    },

    async getJob(id) {
      return jobs.get(id) ?? null;
    },
    watchJob(id, listener) {
      const set_ = listeners.get(id) ?? new Set();
      listeners.set(id, set_);
      set_.add(listener);
      const current = jobs.get(id);
      if (current) queueMicrotask(() => listener(current));
      return () => {
        set_.delete(listener);
      };
    },

    async getOnboarding() {
      return state.onboarding;
    },
    async completeOnboardingStep(step) {
      const done = state.onboarding.done.includes(step) ? state.onboarding.done : [...state.onboarding.done, step];
      set({ onboarding: { ...state.onboarding, done } });
      return state.onboarding;
    },
    async finishOnboarding() {
      set({ onboarding: { ...state.onboarding, finished: true } });
      return state.onboarding;
    },
    async getAbout() {
      return state.about;
    },
    async checkForUpdates() {
      set({ about: { ...state.about, lastChecked: new Date().toISOString() } });
      return { state: "up-to-date", version: state.about.version };
    },
    async installUpdate() {
      if (state.about.updateReady) {
        navigate("restart", state.about.updateReady);
        return { state: "ready", version: state.about.updateReady };
      }
      return { state: "up-to-date", version: state.about.version };
    },
    async setAutoUpdate(on) {
      set({ about: { ...state.about, autoUpdate: on } });
      return state.about;
    },
  };
}
