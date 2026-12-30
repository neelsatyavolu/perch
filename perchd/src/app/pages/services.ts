/**
 * Everything the pages API and sidebar chats use inside Perch, opened for one profile under its
 * "Perch Agent" folder: the model registry, memory and routines with their scheduler, the MCP
 * manager and skills. Nothing slow blocks startup: memory and routines open and the MCP servers
 * connect in the background, and the model registry opens on first use.
 */

import { SkillCatalog } from "../../skills/catalog";
import { titleChat } from "../chat-title";
import { checkAction, type GuardCheckInput, type GuardVerdict } from "../../agent/guard-check";
import { homedir } from "node:os";
import { join } from "node:path";
import { AuditLog, type AuditSink } from "../../agent/audit";
import { vaultAuditSealer } from "../../agent/audit-seal";
import type { PerchPaths } from "../../daemon/paths";
import type { SiteRule } from "../../agent/permissions";
import { sitePattern } from "../validate";
import { allowsModel, MODEL_NOT_ALLOWED, ownSiteRule, type PolicyError } from "../../policy/policy";
import type { PolicyWatcher } from "../../policy/watch";
import { providerAllowed } from "./models";
import type { Browser } from "../../browser/browser";
import { PerchDomain } from "../../browser/perch-domain";
import type { CdpConnection } from "../../cdp/connection";
import { systemKeychain } from "../../config/keychain";
import { SettingsStore } from "../../config/store";
import type { ClientRegistry } from "../../daemon/clients";
import { macConfirm } from "../../daemon/confirm";
import { macKeychain as importKeychain, type Keychain as ImportKeychain } from "../../import/keychain";
import type { KeyStore } from "../../memory/keychain";
import { readChromiumBookmarks, readChromiumHistory } from "../../memory/sources";
import { findImports } from "../../mcp-client/importers/sources";
import { describeLaunch } from "../../mcp-client/launch";
import { McpManager } from "../../mcp-client/manager";
import { RegistryStore } from "../../mcp-client/registry";
import { directModelSource } from "../direct-models";
import type { ModelInfo } from "../protocol";
import { isProviderId } from "../../models/ids";
import { createModelRegistry, type ModelHandle, type ModelRegistry } from "../../models/registry";
import type { Model } from "../../models/types";
import { openPerchData, type PerchData } from "../../routines/service";
import type { MemoryApi } from "../../memory/api";
import { MacKeychain, type SecretStore } from "../../secure/keychain";
import { findOp, OnePasswordAccounts, opRunner } from "../../secure/onepassword";
import { chosenOf } from "./onepassword";
import { setPasswordManager } from "../../agent/fill-tools";
import { SkillStore } from "../../skills/store";
import { startBrowserSync } from "../../sync/browser-sync";
import type { PagesCore, Windows } from "../app";
import type { ChatStore } from "../chats";
import { createPagesApi, type PagesApi } from "../pages-api";
import { wakeChat } from "../heartbeat";
import { AppError, type RunManager } from "../runs";
import type { Vault } from "../vault";
import { Jobs } from "./jobs";
import { PagesState } from "./state";

export type PageServicesOptions = {
  /** The browser's user data folder; Perch's own files go in its "Perch Agent" folder. */
  userDataDir: string;
  profile: string;
  vault: Vault;
  browser: Browser;
  conn: CdpConnection;
  clients: ClientRegistry;
  /** The profile's one audit log: the daemon, the sidebar and routines all write it. */
  audit: AuditLog;
  env: Record<string, string | undefined>;
  /** Company policy (spec 12.2) and problems to report beside it, such as an unwritable AuditLogPath. */
  policy?: PolicyWatcher;
  policyProblems?: () => readonly PolicyError[];
  /** The profile's sealed secrets (plan 3b, task 3); without them, the older Keychain stores. */
  secrets?: ServiceSecrets;
  /** Brings the chat models up to date after a sign-in, a key or a server changes. */
  onModelsChange?: () => Promise<void>;
};

export type ServiceSecrets = {
  settings: ReturnType<typeof systemKeychain>;
  mcp: SecretStore;
  memory: KeyStore;
  importer: ImportKeychain;
};

/**
 * The profile's audit log, with every older log merged in on first use (spec 7.4). With the
 * profile's vault, each record is sealed on its own (spec 11.1).
 */
export function profileAuditLog(userDataDir: string, home: PerchPaths, mirror?: AuditSink, vault?: Vault): AuditLog {
  const base = join(userDataDir, "Perch Agent");
  return new AuditLog(join(base, "audit.jsonl"), {
    legacy: [join(base, "sidebar-audit.jsonl"), home.auditFile, ...home.legacyAuditFiles],
    ...(mirror ? { mirror } : {}),
    ...(vault ? { sealer: vaultAuditSealer(vault) } : {}),
  });
}

export type PageServices = {
  /** For `startApp({ pages })`. */
  pages: (core: PagesCore) => PagesApi;
  /** The audit log file the sidebar's outside agents write. */
  sidebarAudit: string;
  /** Memory for a sidebar chat. */
  chatMemory: () => Promise<Awaited<ReturnType<PerchData["chatMemory"]>>>;
  /** The memory API for outside clients' read-only commands; undefined while memory is off. */
  memoryApi: () => Promise<MemoryApi | undefined>;
  /** The profile's skills (built-in and the user's own), read fresh for each sidebar run. */
  skills: () => Promise<SkillCatalog>;
  /** The subscriptions Perch can call itself that are signed in now, and Claude Code while it is connected. */
  signedIn: () => Promise<("claude" | "grok" | "claude-code")[]>;
  /** The chat models of the connected API keys and local servers (direct-models.ts). */
  directModels: () => Promise<ModelInfo[]>;
  /** A chat model Perch calls directly (`claude:claude-opus-5-6`), or why it can't be used now. */
  chatModel: (provider: string, model: string) => Promise<Model | string>;
  /** Names a chat after its first reply with the profile's fast model (`startApp({ nameChat })`). */
  nameChat: (ask: string, reply: string) => Promise<string | null>;
  /** Guard's second look with the profile's fast model (agent/guard-check.ts). */
  checkAction: (input: GuardCheckInput, signal: AbortSignal) => Promise<GuardVerdict>;
  /** The person's own rule for a site (Settings → Permissions). Until the rules are read, every site asks. */
  siteRule: (host: string) => SiteRule | undefined;
  /** Adds "always allow" for a site, picked on an approval card. */
  allowSite: (site: string) => Promise<unknown>;
  /** Hands over the app's chats and windows, for building the memory profile. */
  attach(app: { chats: ChatStore; windows: Windows; runs?: RunManager }): void;
  stop(): Promise<void>;
};

function modelOf(handle: ModelHandle): Model {
  if (handle.kind === "model") return handle.model;
  throw new Error("Claude Code can't do this task from Perch yet. Pick another model for it in Settings → Models.");
}

export function openPageServices(opts: PageServicesOptions): PageServices {
  const base = join(opts.userDataDir, "Perch Agent");
  const profileDir = join(opts.userDataDir, opts.profile);
  const openUrl = async (url: string) => {
    await opts.conn.send("Target.createTarget", { url });
  };
  const openAndWatch = async (url: string, done: (address: string) => boolean, timeoutMs: number): Promise<string | null> => {
    // A window of its own, so the page that asked (the welcome screen) keeps its place.
    const { targetId } = await opts.conn.send<{ targetId: string }>("Target.createTarget", { url, newWindow: true });
    return new Promise<string | null>((resolve) => {
      const finish = (address: string | null) => {
        clearTimeout(timer);
        offChanged();
        offDestroyed();
        if (address) void opts.conn.send("Target.closeTarget", { targetId }).catch(() => undefined);
        resolve(address);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      const offChanged = opts.conn.on("Target.targetInfoChanged", (p: { targetInfo?: { targetId?: string; url?: string } }) => {
        if (p.targetInfo?.targetId === targetId && p.targetInfo.url && done(p.targetInfo.url)) finish(p.targetInfo.url);
      });
      const offDestroyed = opts.conn.on("Target.targetDestroyed", (p: { targetId?: string }) => {
        if (p.targetId === targetId) finish(null);
      });
    });
  };
  const settingsKeychain = opts.secrets?.settings ?? systemKeychain();
  let registry: Promise<ModelRegistry> | null = null;
  const models = () => (registry ??= SettingsStore.open({ dir: base, keychain: settingsKeychain }).then((store) => createModelRegistry({ store, keychain: settingsKeychain })));

  /** A resolved model, unless the company's policy rules it out. */
  const allowedModel = (handle: ModelHandle): Model => {
    const policy = opts.policy?.current() ?? {};
    if (!providerAllowed(handle.provider, policy) || !allowsModel(handle.provider, handle.info.id, policy)) throw new Error(MODEL_NOT_ALLOWED);
    return modelOf(handle);
  };
  /** The Fast role's model, for Perch's own small jobs: names, Guard's second look, memory. */
  const fastModel = async (): Promise<Model> => allowedModel(await (await models()).modelFor("fast"));

  let app: { chats: ChatStore; windows: Windows; runs?: RunManager } | null = null;
  const data = openPerchData({
    dataDir: base,
    profile: opts.profile,
    ...(opts.secrets ? { keys: opts.secrets.memory } : {}),
    models: {
      fast: () => fastModel(),
      forRoutine: async (routine) => {
        const [provider, ...rest] = (routine.model ?? "").split(":");
        const r = await models();
        return allowedModel(await r.modelFor(isProviderId(provider) && rest.length ? { provider, model: rest.join(":") } : "default"));
      },
    },
    browser: async () => opts.browser,
    audit: opts.audit,
    wakeChat: async (chatId, task, signal) =>
      app?.runs ? wakeChat({ chats: app.chats, runs: app.runs }, chatId, task, signal) : { status: "error", answer: "Perch's chats aren't open yet." },
    ...(opts.policy ? { policy: opts.policy } : {}),
    siteRule: (host) => siteRule(host),
    setupInputs: () => ({
      history: () => readChromiumHistory(profileDir, { now: new Date() }),
      bookmarks: () => readChromiumBookmarks(profileDir),
      tabs: async () => (app?.windows.tabs() ?? []).map((t) => ({ id: t.id, title: t.title, url: t.url })),
      chats: async () =>
        (app?.chats.list() ?? []).slice(0, 40).map((c) => ({ title: c.title, firstMessage: c.messages.find((m) => m.role === "user")?.text ?? "", date: c.createdAt })),
    }),
  }).then((d) => (d.start(), d));
  // A failure shows on the pages that need memory; the rest of Perch keeps working.
  data.catch((error: Error) => process.stderr.write(`perchd: memory and routines did not open: ${error.message}\n`));

  const secrets = opts.secrets?.mcp ?? new MacKeychain();
  const confirm = macConfirm();
  const mcpStore = new RegistryStore(join(base, "mcp-servers.enc"), secrets);
  const manager = new McpManager({ store: mcpStore, keychain: secrets, env: opts.env, openUrl, approveLaunch: (r) => confirm(describeLaunch(r)) });
  void manager.start().catch((error: Error) => process.stderr.write(`perchd: MCP servers did not start: ${error.message}\n`));
  const home = opts.env.HOME || homedir();
  const domain = new PerchDomain(opts.conn);
  // Bookmarks, history and open tabs sync every 15 minutes while sync is on (plan 3b task 14).
  const browserSync = startBrowserSync({ domain, dataDir: base, ...(opts.policy ? { policy: opts.policy } : {}) });
  const pagesState = new PagesState(base, opts.vault);
  void pagesState.get();
  const siteRule = (host: string): SiteRule | undefined => {
    const settings = pagesState.peek();
    return settings ? ownSiteRule(settings.siteRules, host) : "ask";
  };
  // Looked up on each use, so installing 1Password's CLI works without restarting Perch.
  const opRun = () => {
    const path = findOp(opts.env);
    return path ? opRunner(path, opts.env) : null;
  };
  // sign_in and fill_code in every chat use the 1Password account picked in Settings, if any.
  setPasswordManager(async () => {
    const chosen = chosenOf(await pagesState.get());
    const run = chosen.length ? opRun() : null;
    if (!run) return null;
    const op = new OnePasswordAccounts(run, chosen);
    return { name: "1Password", logins: (url) => op.logins(url), credentials: (id) => op.credentials(id), otp: (id) => op.otp(id) };
  });

  return {
    sidebarAudit: opts.audit.path,
    chatMemory: async () => (await data).chatMemory(),
    memoryApi: async () => ((await (await data).chatMemory()) ? (await data).memoryApi : undefined),
    skills: () => SkillCatalog.load({ store: new SkillStore(join(base, "skills"), secrets) }),
    signedIn: async () => {
      const list = await (await models()).listProviders();
      return list.filter((p) => p.connected && (p.id === "claude" || p.id === "grok" || p.id === "claude-code")).map((p) => p.id as "claude" | "grok" | "claude-code");
    },
    directModels: directModelSource(models),
    chatModel: async (provider, model) => {
      if (!isProviderId(provider)) return `Perch has no model provider "${provider}".`;
      const policy = opts.policy?.current() ?? {};
      if (!providerAllowed(provider, policy) || !allowsModel(provider, model, policy)) return MODEL_NOT_ALLOWED;
      try {
        const handle = await (await models()).modelFor({ provider, model });
        return handle.kind === "model" ? handle.model : "This model runs as its own agent; pick it from the Claude Code or ChatGPT list.";
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
    checkAction: async (input, signal) => checkAction(await fastModel(), input, signal),
    siteRule,
    allowSite: async (site) => {
      const pattern = sitePattern(site);
      return pagesState.update((s) => (s.siteRules.some((r) => r.pattern === pattern) ? s : { ...s, siteRules: [...s.siteRules, { id: `rule-${crypto.randomUUID()}`, pattern, rule: "allow" as const }] }));
    },
    nameChat: async (ask, reply) => titleChat(await fastModel(), ask, reply, AbortSignal.timeout(20_000)),
    attach(a) {
      app = a;
    },
    pages: (core) =>
      createPagesApi({
        chats: core.chats,
        runs: core.runs,
        setDefaults: core.setDefaults,
        practiceUrl: core.practiceUrl,
        chatInfo: core.info,
        jobs: new Jobs(core.emit),
        openBackgroundTab: async (url) => void (await opts.conn.send("Target.createTarget", { url, background: true })),
        state: pagesState,
        models: { registry: models, keychain: settingsKeychain, openUrl, openAndWatch, ...(opts.onModelsChange ? { changed: opts.onModelsChange } : {}) },
        mcp: { store: mcpStore, keychain: secrets, manager, findImports: () => findImports({ home, env: opts.env }) },
        skills: { store: new SkillStore(join(base, "skills"), secrets), home },
        clients: opts.clients,
        audit: opts.audit,
        ...(opts.policy ? { policy: opts.policy } : {}),
        ...(opts.policyProblems ? { policyProblems: opts.policyProblems } : {}),
        data: () => data.catch((error: Error) => Promise.reject(new AppError(`Perch couldn't open memory and routines: ${error.message}`, 503))),
        importer: { files: core.files, home, target: { userDataDir: opts.userDataDir }, keychain: opts.secrets?.importer ?? importKeychain(), running: opts.conn, browser: domain },
        sync: browserSync.sync,
        onePassword: {
          get run() {
            return opRun();
          },
        },
      }),
    async stop() {
      browserSync.stop();
      await manager.close();
      (await data.catch(() => null))?.stop();
      if (registry) (await registry.catch(() => null))?.dispose();
    },
  };
}
