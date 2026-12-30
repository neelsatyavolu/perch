/**
 * The app API in one piece: stores, runs, the artifact origin, what each window shows, and the
 * HTTP server. Perch's pages talk to this; the browser reports tabs and windows to it.
 */

import { join } from "node:path";
import { startArtifactServer, type ArtifactServer } from "./artifact-server";
import { FileRegistry } from "./attachments";
import { ArtifactStore } from "./artifacts";
import { ChatStore, DEFAULT_SETTINGS } from "./chats";
import type { PagesApi } from "./pages-api";
import type { AppEvent, AppInfo, Chat, ChatSettings, ModelInfo, TabInfo, WindowState } from "./protocol";
import { isDirect } from "./direct-models";
import { fitEffort } from "./effort";
import { RunManager, type RunDeps, type Runner } from "./runs";
import { startServer, type Listen, type Server } from "./server";
import type { Vault } from "./vault";
import { TranscriptStore } from "./debug-transcripts";

export type AppOptions = {
  dataDir: string;
  vault: Vault;
  runner: Runner;
  /** The chat models; a function when the list changes while Perch runs (a sign-in, a catalog refresh). */
  models: ModelInfo[] | (() => ModelInfo[]);
  defaults?: Partial<ChatSettings>;
  /** Origins of Perch's pages, such as chrome://perch-chat. */
  allowedOrigins: string[];
  listen?: Listen;
  /** A folder of built pages served at /ui/, for development without the browser. */
  uiDir?: string;
  /** The API token; Perch's browser picks it and hands it to its pages. Random when left out. */
  token?: string;
  /** The browser's own token for reporting tabs, inside Perch (server.ts). */
  browserToken?: string;
  /** Perch's own pages (ui-pages) through `POST /api/pages/<method>`; left out, those routes are not found. */
  pages?: (core: PagesCore) => PagesApi;
  /** Every chat status change (RunDeps.onStatus): the browser's perch dot. */
  onStatus?: RunDeps["onStatus"];
  /** Names a chat after its first reply (RunDeps.nameChat). */
  nameChat?: RunDeps["nameChat"];
  /** Guard's second look with the fast model (RunDeps.checkAction). */
  checkAction?: RunDeps["checkAction"];
  /** Saves a site the user always allows (a card's answer) as a site rule. */
  allowSite?: (site: string) => Promise<unknown>;
  /** False keeps scheduled messages from being sent (tests). */
  scheduler?: boolean;
  /** The user's tab text for a message (RunDeps.pageText). */
  pageText?: RunDeps["pageText"];
  /** Artifacts on `perch-artifact://`, when the browser that runs perchd serves that scheme. */
  artifactScheme?: boolean;
  /** The chat whose agent opened the tab with this target id, if one did. */
  agentChatFor?: (targetId: string) => string | undefined;
  /** Brings the tab a chat's agent works in to the front; false when there is none. */
  watch?: (chatId: string) => Promise<boolean>;
};

/** What the pages API gets from the app: its chats, runs, an event to the pages, and the new-chat defaults. */
export type PagesCore = {
  chats: ChatStore;
  runs: RunManager;
  emit: (event: string, data: unknown) => void;
  setDefaults: (patch: Partial<ChatSettings>) => void;
  /** The chat models and the settings a new chat starts with. */
  info: () => AppInfo;
  /** Files the person picked in the browser's open panel, by the id the page holds. */
  files: FileRegistry;
  practiceUrl: string;
};

export type App = {
  chats: ChatStore;
  artifacts: ArtifactStore;
  runs: RunManager;
  /** Debug transcripts of each chat's runs, for `perch transcript`. */
  transcripts: TranscriptStore;
  artifactServer: ArtifactServer;
  server: Server;
  token: string;
  info(): AppInfo;
  windows: Windows;
  pages: PagesApi | null;
  stop(): Promise<void>;
};

/**
 * What each window's sidebar shows: the active tab and that tab's side chat. Every change to a
 * window's active tab, or to that tab's title or address, reaches the pages as `window.active`.
 */
export class Windows {
  private active = new Map<string, TabInfo | null>();
  private known = new Map<string, TabInfo>();

  constructor(
    private readonly chats: ChatStore,
    private readonly emit: (event: AppEvent) => void = () => {},
    /** The chat whose agent opened the tab with this target id, if one did. */
    private readonly agentChatFor: (targetId: string) => string | undefined = () => undefined,
  ) {}

  /**
   * The chat a tab's sidebar shows: its own side chat, or for an agent's tab the user brought into
   * view, the chat whose agent works in it (as in Aside).
   */
  chatFor(tabId: string): Chat | undefined {
    const own = this.chats.forTab(tabId);
    if (own) return own;
    const targetId = this.known.get(tabId)?.targetId;
    const agentChat = targetId ? this.agentChatFor(targetId) : undefined;
    return agentChat ? this.chats.get(agentChat) : undefined;
  }

  state(windowId: string): WindowState {
    const tab = this.active.get(windowId) ?? null;
    return { windowId, tab, chatId: tab ? this.chatFor(tab.id)?.id ?? null : null };
  }

  /** The browser switched tabs in a window. A tab that arrives from another window brings its side chat. */
  async activate(windowId: string, tab: TabInfo | null): Promise<WindowState> {
    if (tab) {
      this.known.set(tab.id, tab);
      const chat = this.chats.forTab(tab.id);
      if (chat && chat.tab?.windowId !== windowId) await this.chats.moveTab(tab.id, windowId);
    }
    this.active.set(windowId, tab);
    return this.announce(windowId);
  }

  /** A tab's title or address changed. The window showing it hears about it. */
  update(tab: TabInfo): WindowState | null {
    this.known.set(tab.id, tab);
    if (this.active.get(tab.windowId)?.id !== tab.id) return null;
    this.active.set(tab.windowId, tab);
    return this.announce(tab.windowId);
  }

  /** Every tab the browser has open now, in every window. A window whose active tab is gone shows none. */
  replace(tabs: TabInfo[]): void {
    const ids = new Set(tabs.map((t) => t.id));
    this.known = new Map(tabs.map((t) => [t.id, t]));
    for (const [w, t] of this.active) {
      if (t && !ids.has(t.id)) {
        this.active.set(w, null);
        this.announce(w);
      }
    }
  }

  forget(tabId: string): void {
    this.known.delete(tabId);
    for (const [w, t] of this.active) {
      if (t?.id !== tabId) continue;
      this.active.set(w, null);
      this.announce(w);
    }
  }

  tab(tabId: string): TabInfo | undefined {
    return this.known.get(tabId);
  }

  tabs(): TabInfo[] {
    return [...this.known.values()];
  }

  private announce(windowId: string): WindowState {
    const state = this.state(windowId);
    this.emit({ type: "window.active", state });
    return state;
  }
}

/**
 * Whose artifacts never touch the disk: private chats, and any chat id the store does not know
 * (a private chat already closed, say), so a mistake keeps a file off the disk rather than on it.
 */
export function keptInMemory(chats: Pick<ChatStore, "get">): (chatId: string) => boolean {
  return (chatId) => {
    const chat = chats.get(chatId);
    return !chat || chat.incognito === true;
  };
}

/** "codex:default" (Codex's own default model, no longer offered) runs on the first ChatGPT model. */
export function currentModel(id: string, models: readonly ModelInfo[]): string {
  if (id !== "codex:default") return id;
  return models.find((m) => m.id.startsWith("codex:"))?.id ?? id;
}

/**
 * The model a run actually uses: the chat's own while it is offered, else the same model from
 * another plan (a chat left on Claude Code after it was signed out runs on the Claude sign-in),
 * never on an API key, which is billed per use.
 * Otherwise the chat's own is kept, so the run says why it can't be used.
 */
export function offeredModel(id: string, models: readonly ModelInfo[]): string {
  const current = currentModel(id, models);
  if (models.some((m) => m.id === current)) return current;
  const name = current.slice(current.indexOf(":") + 1);
  return models.find((m) => !isDirect(m.id) && m.id.slice(m.id.indexOf(":") + 1) === name)?.id ?? current;
}

export async function startApp(opts: AppOptions): Promise<App> {
  const chats = await ChatStore.load(join(opts.dataDir, "chats"), opts.vault);
  const artifacts = await ArtifactStore.load(join(opts.dataDir, "artifacts"), opts.vault, keptInMemory(chats));
  const transcripts = await TranscriptStore.open(join(opts.dataDir, "transcripts"), opts.vault, { isLive: (id) => chats.get(id) !== undefined });
  void transcripts.prune();
  let publish: (event: AppEvent) => void = () => {};
  const windows = new Windows(chats, (event) => publish(event), opts.agentChatFor);
  let ownOrigin: string | null = null;
  // Perch's pages may frame artifacts; so may the development pages this server itself serves.
  const artifactServer = startArtifactServer({ store: artifacts, frameAncestors: () => [...opts.allowedOrigins, ...(opts.uiDir && ownOrigin ? [ownOrigin] : [])], browserScheme: opts.artifactScheme === true });
  const files = new FileRegistry();
  const runs = new RunManager({
    chats,
    attachment: (id) => files.lookup(id),
    artifacts,
    // A chat keeps its effort when it changes model; each run gets the nearest one the model takes.
    runner: (input) => {
      const model = offeredModel(input.settings.model, models());
      return opts.runner({ ...input, settings: { ...input.settings, model, effort: fitEffort(models().find((m) => m.id === model)?.efforts, input.settings.effort) } });
    },
    emit: (event) => publish(event),
    transcripts: (chatId) => transcripts.writer(chatId),
    artifactUrl: artifactServer.urlFor,
    tabs: () => windows.tabs(),
    ...(opts.onStatus ? { onStatus: opts.onStatus } : {}),
    ...(opts.nameChat ? { nameChat: opts.nameChat } : {}),
    ...(opts.checkAction ? { checkAction: opts.checkAction } : {}),
    ...(opts.allowSite ? { allowSite: opts.allowSite } : {}),
    ...(opts.pageText ? { pageText: opts.pageText } : {}),
  });
  // Scheduled messages (scheduled.ts) are only sent by the app the browser runs, not by test apps.
  if (opts.scheduler !== false) runs.scheduler.start();
  const models = typeof opts.models === "function" ? opts.models : () => opts.models as ModelInfo[];
  let defaults: ChatSettings = { ...DEFAULT_SETTINGS, model: models()[0]?.id ?? "", ...opts.defaults };
  defaults = { ...defaults, model: currentModel(defaults.model, models()) };
  // Chats saved on a model no longer offered move to its replacement.
  for (const chat of chats.list()) {
    const model = currentModel(chat.settings.model, models());
    if (model !== chat.settings.model) await chats.update(chat.id, (c) => ({ ...c, settings: { ...c.settings, model } }), { touch: false });
  }
  // Perch can start before any model is signed in: new chats take the
  // first there is then, and stay on it, so one plan signing out never moves them to a billed key.
  const currentDefaults = (): ChatSettings => {
    if (!defaults.model) defaults = { ...defaults, model: models()[0]?.id ?? "" };
    return defaults;
  };
  const info = (): AppInfo => ({ models: models(), defaults: currentDefaults(), artifactOrigin: artifactServer.origin });
  const applyDefaults = (patch: Partial<ChatSettings>) => {
    defaults = { ...defaults, ...patch };
    publish({ type: "defaults", defaults: currentDefaults() });
  };
  const pages = opts.pages?.({
    chats,
    runs,
    emit: (event, data) => publish({ type: "pages.event", event, data }),
    setDefaults: applyDefaults,
    info: () => info(),
    files,
    practiceUrl: artifactServer.practiceUrl,
  }) ?? null;
  const token = opts.token ?? Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const server = startServer({
    token,
    ...(opts.browserToken ? { browserToken: opts.browserToken } : {}),
    allowedOrigins: opts.allowedOrigins,
    listen: opts.listen ?? { port: 0 },
    uiDir: opts.uiDir,
    ctx: {
      chats, artifacts, runs, windows, info, artifactServer, pages, files, transcripts,
      ...(opts.watch ? { watch: opts.watch } : {}),
      get models() {
        return models().map((m) => m.id);
      },
      get defaults() {
        return currentDefaults();
      },
      // The pages keep the pick with the new tab page's, so it outlasts a restart.
      setDefaults: async (patch) => {
        if (pages) await pages.call("setComposer", [patch]);
        else applyDefaults(patch);
        return currentDefaults();
      },
    },
  });
  publish = server.publish;
  ownOrigin = server.origin;
  return {
    chats,
    artifacts,
    runs,
    transcripts,
    artifactServer,
    server,
    token,
    info,
    windows,
    pages,
    async stop() {
      runs.scheduler.stop();
      for (const chat of chats.list()) runs.cancel(chat.id);
      await runs.idle();
      server.stop();
      artifactServer.stop();
    },
  };
}
