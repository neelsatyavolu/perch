/** One page target, reached through a flattened CDP session. */

import type { CdpConnection } from "../cdp/connection";

export type WaitUntil = "load" | "networkidle";
const LIFECYCLE: Record<WaitUntil, string> = { load: "load", networkidle: "networkIdle" };
const NAV_TIMEOUT_MS = 30_000;
const COMMAND_TIMEOUT_MS = 30_000;
const SETTLE_LIMIT_MS = 10_000;
/** Lifecycle events kept per tab: a navigation sends about ten per frame. */
const MAX_LIFECYCLE = 100;
/** After load, how long a mutating page must go without new content before it counts as drawn. */
const QUIET_MS = 150;
/** How long an already-idle page waits with zero mutations before it counts as drawn. */
const IDLE_QUIET_MS = 55;
/** How long an action's navigation may take to be requested. */
const START_MS = 25;
/** The most an action waits for a loaded page's own data requests and redrawing. */
const BUSY_LIMIT_MS = 3_000;
/** Requests open longer than this are long polls or streams, not data the page waits for. */
const LONG_REQUEST_MS = 4_000;
/** Request types a page draws from: documents and its own data fetches. */
const DATA_REQUESTS = new Set(["Document", "Fetch", "XHR"]);
/** Requests kept per tab for the network tool; older ones are dropped. */
const MAX_LOGGED = 150;
/** Console messages kept per tab; cleared on main-frame document load. */
const MAX_CONSOLE = 50;

export type ConsoleEntry = { level: string; text: string };

/** One request the page made, as the network tool shows it. No headers or bodies are kept. */
export type LoggedRequest = {
  id: string;
  loaderId: string;
  method: string;
  url: string;
  type: string;
  started: number;
  status?: number;
  mimeType?: string;
  fromCache?: boolean;
  bytes?: number;
  ms?: number;
  failed?: string;
};

/**
 * Resolves once nothing has changed in the page for `idleQuiet` ms (when already quiet) or
 * `activeQuiet` ms after the last DOM mutation, capped at `limit` ms.
 */
/**
 * Ignores animation/spinner churn on the same node (>3 mutations within 200ms on one target)
 * and no-op attribute rewrites so pages like Google Flights settle promptly instead of hitting the cap.
 */
const DOM_QUIET = (idleQuiet: number, activeQuiet: number, limit: number) => `new Promise((done) => {
  let timer;
  const seen = new WeakMap();
  const end = () => { observer.disconnect(); clearTimeout(timer); clearTimeout(cap); done(true); };
  const observer = new MutationObserver((records) => {
    const now = performance.now();
    let meaningful = false;
    for (const r of records) {
      if (r.type === 'attributes' && r.target instanceof Element) {
        if (r.oldValue === r.target.getAttributeNS(r.attributeNamespace, r.attributeName)) continue;
        const prev = seen.get(r.target);
        if (prev && now - prev.t < 200) {
          prev.n++;
          if (prev.n > 3) continue;
        } else {
          seen.set(r.target, { t: now, n: 1 });
        }
      }
      meaningful = true;
      break;
    }
    if (meaningful) { clearTimeout(timer); timer = setTimeout(end, ${activeQuiet}); }
  });
  observer.observe(document, { subtree: true, childList: true, characterData: true });
  timer = setTimeout(end, ${idleQuiet});
  const cap = setTimeout(end, ${limit});
})`;

/** Lightweight probe for delayed DOM/URL changes after an apparently unchanged action. */
const LATE_MUTATION_JS = (windowMs: number) => `new Promise((done) => {
  const startUrl = location.href;
  let settled = false;
  const finish = (changed) => {
    if (settled) return;
    settled = true;
    observer.disconnect();
    clearTimeout(timer);
    done(changed);
  };
  const observer = new MutationObserver((records) => {
    if (records.length > 0) finish(true);
  });
  observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  const timer = setTimeout(() => finish(location.href !== startUrl), ${windowMs});
})`;

export class TabClosedError extends Error {
  constructor() {
    super("tab closed");
  }
}

export const STOPPED_RESPONDING = "the page stopped responding";

export class PageTimeoutError extends Error {
  constructor() {
    super(STOPPED_RESPONDING);
  }
}

export class Tab {
  /** Perch's own scratch tabs (the REPL sandbox), left out of tab lists. */
  static readonly hidden = new Set<string>();
  /** How long one CDP command may take before the page counts as frozen. */
  timeoutMs = COMMAND_TIMEOUT_MS;
  private closedReject: ((error: Error) => void)[] = [];
  private isClosed = false;
  private readonly lifecycle: { loaderId: string; name: string }[] = [];
  private readonly lifecycleWaiters = new Set<{ loaderId: string; name: string; resolve: () => void }>();
  private readonly loadWaiters = new Set<() => void>();
  private dialogNotes: string[] = [];
  /** The confirm dialog a click with `confirm` may say OK to: its text, null for any, undefined for none. */
  private okConfirm: string | null | undefined = undefined;
  /** The text of the last confirm dialog Perch cancelled here, which a click with `confirm` is judged by (permissions.ts). */
  lastCancelled: string | null = null;
  private pageErrors: string[] = [];
  private readonly consoleEntries: ConsoleEntry[] = [];
  private mainFrameId = "";
  private navigationPending = false;
  private readonly unsubscribe: (() => void)[] = [];
  private loading = false;
  private documentReady = false;
  /** How many documents the main frame has committed, to tell a reload from a page that stayed (a download or a 204 commits none). */
  documentLoads = 0;
  /** The page's data requests still open: request id → when it started, and for a frame's document, the frame. */
  private readonly requests = new Map<string, { at: number; frameId?: string }>();
  /** The current page's requests, oldest first, for the network tool. */
  private readonly log: LoggedRequest[] = [];
  /** Cross-site iframes run in their own process and session: frame id → session id. */
  readonly frameSessions = new Map<string, string>();

  /** Lets the next confirm dialog with this text (null: any text) be answered OK; undefined turns it off. */
  expectConfirm(text: string | null | undefined): void {
    this.okConfirm = text;
  }

  private constructor(readonly conn: CdpConnection, readonly id: string, readonly session: string) {
    const listen = (event: string, listener: Parameters<CdpConnection["on"]>[1]) => this.unsubscribe.push(conn.on(event, listener));
    listen("Page.lifecycleEvent", (p: { loaderId: string; name: string; frameId: string }, sid) => {
      if (sid !== session) return;
      this.lifecycle.push({ loaderId: p.loaderId, name: p.name });
      // Only recent loads are waited for; a long-lived tab would otherwise keep every event.
      if (this.lifecycle.length > MAX_LIFECYCLE) this.lifecycle.splice(0, this.lifecycle.length - MAX_LIFECYCLE);
      for (const waiter of this.lifecycleWaiters) {
        if (waiter.loaderId === p.loaderId && waiter.name === p.name) {
          this.lifecycleWaiters.delete(waiter);
          waiter.resolve();
        }
      }
    });
    // Dialogs block the page until answered, so answer at once and tell the model what happened.
    listen("Page.javascriptDialogOpening", (p: { type: string; message: string }, sid) => {
      if (sid !== session) return;
      // A confirm is answered OK only for a click made with `confirm`, and only when it asks what was approved.
      const ok = p.type === "confirm" && this.okConfirm !== undefined && (this.okConfirm === null || this.okConfirm === p.message);
      const accept = p.type === "alert" || p.type === "beforeunload" || ok;
      const kind = p.type === "alert" ? "an alert" : p.type === "beforeunload" ? "a leave-page prompt" : `a ${p.type} dialog`;
      if (p.type === "confirm") {
        this.okConfirm = undefined;
        if (!ok) this.lastCancelled = p.message;
      }
      const again = p.type === "confirm" && !ok ? " To go ahead, click the same element again with confirm: true." : "";
      this.dialogNotes.push(`The page showed ${kind}: "${p.message}". Perch ${ok ? "pressed OK on" : accept ? "closed" : "dismissed"} it.${again}`);
      void conn.send("Page.handleJavaScriptDialog", { accept }, session).catch(() => undefined);
    });
    // Uncaught errors in the page's own script: a button whose handler throws does nothing visible.
    listen("Runtime.exceptionThrown", (p: { exceptionDetails: { text: string; exception?: { description?: string } } }, sid) => {
      if (sid !== session || this.pageErrors.length >= 3) return;
      const d = p.exceptionDetails;
      this.pageErrors.push((d.exception?.description ?? d.text).split("\n")[0]!.slice(0, 200));
    });
    // Capture page console.log/warn/error entries for debugging broken sites and inspecting JS state.
    listen("Runtime.consoleAPICalled", (p: { type?: string; args?: { value?: unknown; description?: string }[] }, sid) => {
      if (sid !== session) return;
      const level = p.type ?? "log";
      const text = (p.args ?? [])
        .map((a) => (a.value !== undefined ? (typeof a.value === "string" ? a.value : JSON.stringify(a.value)) : a.description ?? ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 300);
      if (!text) return;
      this.consoleEntries.push({ level, text });
      if (this.consoleEntries.length > MAX_CONSOLE) this.consoleEntries.shift();
    });
    listen("Target.attachedToTarget", (p: { sessionId: string; targetInfo: { targetId: string; type: string } }, sid) => {
      if (sid !== session || p.targetInfo.type !== "iframe") return;
      this.frameSessions.set(p.targetInfo.targetId, p.sessionId);
      // Only what is open now: a later navigation of the frame is a request of its own.
      const open = this.frameRequests(p.targetInfo.targetId);
      void this.frameLoaded(p.sessionId).then(() => open.forEach((id) => this.requests.delete(id)));
    });
    listen("Target.detachedFromTarget", (p: { sessionId: string; targetId?: string }, sid) => {
      if (sid !== session) return;
      for (const [frameId, child] of this.frameSessions) {
        if (child !== p.sessionId) continue;
        this.frameSessions.delete(frameId);
      }
    });
    listen("Page.frameDetached", (p: { frameId: string; reason?: string }, sid) => {
      if (sid === session && p.reason !== "swap") this.frameRequests(p.frameId).forEach((id) => this.requests.delete(id));
    });
    const main = (frameId: string) => frameId === this.mainFrameId;
    listen("Page.frameRequestedNavigation", (p: { frameId: string }, sid) => {
      if (sid === session && main(p.frameId)) {
        this.navigationPending = true;
        this.documentReady = false;
      }
    });
    listen("Page.frameStartedLoading", (p: { frameId: string }, sid) => {
      if (sid === session && main(p.frameId)) {
        this.loading = true;
        this.navigationPending = false;
        this.documentReady = false;
      }
    });
    listen("Page.frameNavigated", (p: { frame: { id: string; parentId?: string } }, sid) => {
      if (sid === session && !p.frame.parentId && main(p.frame.id)) {
        this.documentLoads++;
        this.documentReady = false;
        this.consoleEntries.length = 0;
      }
    });
    listen("Page.frameStoppedLoading", (p: { frameId: string }, sid) => {
      if (sid === session && main(p.frameId)) {
        this.loading = false;
        this.navigationPending = false;
        this.documentReady = true;
        for (const wake of this.loadWaiters) wake();
        this.loadWaiters.clear();
      }
    });
    // Single-page apps fetch and draw after a click without loading a new document; settle waits for that.
    listen("Network.requestWillBeSent", (p: { requestId: string; type?: string; frameId?: string }, sid) => {
      if (sid === session && DATA_REQUESTS.has(p.type ?? "")) this.requests.set(p.requestId, { at: Date.now(), ...(p.type === "Document" ? { frameId: p.frameId } : {}) });
    });
    listen("Network.loadingFinished", (p: { requestId: string }, sid) => void (sid === session && this.requests.delete(p.requestId)));
    listen("Network.loadingFailed", (p: { requestId: string }, sid) => void (sid === session && this.requests.delete(p.requestId)));
    this.listenForLog(listen, session);
    const markClosed = () => {
      if (this.isClosed) return;
      this.isClosed = true;
      for (const wake of this.loadWaiters) wake();
      this.loadWaiters.clear();
      this.lifecycleWaiters.clear();
      for (const reject of this.closedReject) reject(new TabClosedError());
      // A closed tab hears nothing more; its listeners would otherwise keep it, and run, for good.
      for (const off of this.unsubscribe.splice(0)) off();
    };
    listen("Target.detachedFromTarget", (p: { sessionId: string }) => p.sessionId === session && markClosed());
    listen("Target.targetDestroyed", (p: { targetId: string }) => p.targetId === id && markClosed());
  }

  /** Keeps a short log of the main frame session's requests, cleared when a new document commits. */
  private listenForLog(listen: (event: string, listener: Parameters<CdpConnection["on"]>[1]) => void, session: string): void {
    const find = (id: string) => this.log.findLast((r) => r.id === id);
    listen("Network.requestWillBeSent", (p: { requestId: string; loaderId: string; type?: string; timestamp: number; request: { method: string; url: string }; redirectResponse?: { status: number } }, sid) => {
      if (sid !== session || p.request.url.startsWith("data:")) return;
      // A redirect reuses the request id: the hop before it ends here, and the new address is a row of its own.
      const hop = p.redirectResponse ? find(p.requestId) : undefined;
      if (hop) Object.assign(hop, { status: p.redirectResponse!.status, ms: Math.round((p.timestamp - hop.started) * 1000) });
      this.log.push({ id: p.requestId, loaderId: p.loaderId, method: p.request.method, url: p.request.url, type: p.type ?? "Other", started: p.timestamp });
      if (this.log.length > MAX_LOGGED) this.log.splice(0, this.log.length - MAX_LOGGED);
    });
    listen("Network.responseReceived", (p: { requestId: string; response: { status: number; mimeType: string; fromDiskCache?: boolean; fromServiceWorker?: boolean } }, sid) => {
      const r = sid === session ? find(p.requestId) : undefined;
      if (!r) return;
      Object.assign(r, { status: p.response.status, mimeType: p.response.mimeType, fromCache: Boolean(p.response.fromDiskCache || p.response.fromServiceWorker) });
    });
    listen("Network.loadingFinished", (p: { requestId: string; timestamp: number; encodedDataLength: number }, sid) => {
      const r = sid === session ? find(p.requestId) : undefined;
      if (r) Object.assign(r, { bytes: p.encodedDataLength, ms: Math.round((p.timestamp - r.started) * 1000) });
    });
    listen("Network.loadingFailed", (p: { requestId: string; timestamp: number; errorText: string; canceled?: boolean }, sid) => {
      const r = sid === session ? find(p.requestId) : undefined;
      if (r) Object.assign(r, { failed: p.canceled ? "canceled" : p.errorText, ms: Math.round((p.timestamp - r.started) * 1000) });
    });
    // A new page starts a new log; its own document request (whose loader it is) stays in it.
    listen("Page.frameNavigated", (p: { frame: { id: string; parentId?: string; loaderId: string } }, sid) => {
      if (sid !== session || p.frame.parentId || p.frame.id !== this.mainFrameId) return;
      const kept = this.log.filter((r) => r.loaderId === p.frame.loaderId);
      this.log.splice(0, this.log.length, ...kept);
    });
  }

  /** The current page's requests, oldest first: copies, so callers can't change the log. */
  requestLog(): LoggedRequest[] {
    return this.log.map((r) => ({ ...r }));
  }

  /** Recent console messages (log/warn/error) on the current document. */
  consoleLog(): ConsoleEntry[] {
    return this.consoleEntries.map((e) => ({ ...e }));
  }

  static async attach(conn: CdpConnection, targetId: string): Promise<Tab> {
    const { sessionId } = await conn.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const tab = new Tab(conn, targetId, sessionId);
    try {
      await Promise.all([
        tab.send("Page.enable"),
        tab.send("Runtime.enable"),
        tab.send("Page.setLifecycleEventsEnabled", { enabled: true }),
        // Request events only, for settle: no response bodies are kept.
        tab.send("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }).catch(() => undefined),
      ]);
      const { frameTree } = await tab.send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree");
      tab.mainFrameId = frameTree.frame.id;
      // Cross-site iframes get their own sessions, so their content can be read and acted on.
      await tab.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    } catch (error) {
      // A tab that could not be set up is let go, so its listeners do not stay behind. detach drops
      // them at once; its CDP call isn't awaited, since a page too stuck to set up may never answer.
      void tab.detach();
      throw error;
    }
    return tab;
  }

  get closed(): boolean {
    return this.isClosed;
  }

  /**
   * Sends a CDP command on this tab's session. Fails with "tab closed" once the tab is gone, and
   * with "the page stopped responding" when it takes longer than timeoutMs.
   */
  async send<T = any>(method: string, params: object = {}): Promise<T> {
    return this.sendIn<T>(undefined, method, params);
  }

  /** Like send, on a cross-site iframe's session when one is given. */
  async sendIn<T = any>(frameSession: string | undefined, method: string, params: object = {}): Promise<T> {
    if (this.isClosed) throw new TabClosedError();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PageTimeoutError()), this.timeoutMs);
    });
    try {
      return await Promise.race([this.whileOpen(this.conn.send<T>(method, params, frameSession ?? this.session)), timeout]);
    } catch (error) {
      if (error instanceof PageTimeoutError) throw error;
      if (this.isClosed || /session|target closed|No target/i.test(String(error))) throw new TabClosedError();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Notes about dialogs the page showed since the last call; each note is returned once. */
  takeDialogNotes(): string[] {
    const notes = this.dialogNotes;
    this.dialogNotes = [];
    return notes;
  }

  /** Uncaught script errors the page raised since the last call; each is returned once. */
  takePageErrors(): string[] {
    const errors = this.pageErrors;
    this.pageErrors = [];
    return errors;
  }

  /**
   * After an action: waits for any navigation it started to finish loading, up to 10 s, then up to
   * 3 s more for the page's own data requests and redrawing, so the snapshot shows the new content
   * rather than a loading skeleton. `waited`: the action itself already gave the page a moment.
   */
  async settle(waited = false): Promise<void> {
    // Long enough for a click's navigation to be requested; the quiet wait below covers the rest.
    if (!waited) await Bun.sleep(START_MS);
    const started = Date.now();
    const within = () => Date.now() - started < SETTLE_LIMIT_MS && !this.isClosed;
    for (;;) {
      while ((this.navigationPending || this.loading) && within()) {
        await this.waitForLoadEnd(Math.max(10, SETTLE_LIMIT_MS - (Date.now() - started)));
      }
      if (!this.documentReady) {
        while (within()) {
          const state = await this.evaluate<string>("document.readyState").catch(() => "loading");
          if (state === "complete" || this.isClosed) {
            if (state === "complete") this.documentReady = true;
            break;
          }
          await Bun.sleep(100);
        }
      }
      await this.drawn();
      // A page that set off a navigation while it was being watched (a click handler that waits
      // before it moves on) is waited for too, or the agent sees it half loaded.
      if (!(this.navigationPending || this.loading) || !within()) break;
    }
  }

  private waitForLoadEnd(maxMs: number): Promise<void> {
    if ((!this.navigationPending && !this.loading) || this.isClosed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.loadWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(maxMs, 250));
      this.loadWaiters.add(done);
    });
  }

  /**
   * Watches briefly for delayed navigation, data fetches, or DOM/URL mutations after an action
   * whose first snapshot looked unchanged. Resolves `true` immediately when activity begins, or
   * `false` if the page remained completely quiet for `windowMs`.
   */
  async waitForLateActivity(windowMs: number, loadsBefore: number, sinceMs: number): Promise<boolean> {
    if (this.isClosed) return false;
    if (this.navigationPending || this.loading || this.documentLoads > loadsBefore || this.loadingSince(sinceMs)) return true;
    let settled = false;
    let wake!: (active: boolean) => void;
    const done = new Promise<boolean>((resolve) => (wake = resolve));
    const finish = (active: boolean) => {
      if (settled) return;
      settled = true;
      wake(active);
    };
    const offs: (() => void)[] = [];
    const watch = (event: string, listener: Parameters<CdpConnection["on"]>[1]) => offs.push(this.conn.on(event, listener));
    watch("Page.frameRequestedNavigation", (p: { frameId: string }, sid) => {
      if (sid === this.session && p.frameId === this.mainFrameId) finish(true);
    });
    watch("Page.frameStartedLoading", (p: { frameId: string }, sid) => {
      if (sid === this.session && p.frameId === this.mainFrameId) finish(true);
    });
    watch("Page.frameNavigated", (p: { frame: { id: string; parentId?: string } }, sid) => {
      if (sid === this.session && !p.frame.parentId && p.frame.id === this.mainFrameId) finish(true);
    });
    watch("Network.requestWillBeSent", (p: { type?: string }, sid) => {
      if (sid === this.session && DATA_REQUESTS.has(p.type ?? "")) finish(true);
    });
    void this.evaluate<boolean>(LATE_MUTATION_JS(windowMs))
      .then((changed) => finish(Boolean(changed)))
      .catch(() => finish(!this.isClosed));
    try {
      return await this.whileOpen(done).catch(() => false);
    } finally {
      for (const off of offs) off();
    }
  }

  /**
   * Resolves once a frame from another site has loaded. Its document's request starts in this
   * page's session but ends in the frame's own, so its end is never reported here.
   */
  private async frameLoaded(session: string): Promise<void> {
    // about:blank is the empty document a frame has before its own arrives, never one from another site.
    const expression = "(document.readyState === 'complete' && document.URL !== 'about:blank') || new Promise((r) => addEventListener('load', () => document.URL !== 'about:blank' && r(true)))";
    const loaded = () => this.sendIn(session, "Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    // The frame's first, empty document may be replaced while it is asked; the second try asks the real one.
    await loaded().catch(loaded).catch(() => undefined);
  }

  private frameRequests(frameId: string): string[] {
    return [...this.requests].flatMap(([id, request]) => (request.frameId === frameId ? [id] : []));
  }

  /** Whether a data request the page began at or after `time` is still open. */
  loadingSince(time: number): boolean {
    return [...this.requests.values()].some(({ at }) => at >= time);
  }

  /**
   * Lightweight settle for intermediate batch actions, scroll, and hover: waits if a navigation or
   * data request actually started, otherwise yields one frame so synchronous/microtask handlers finish.
   */
  async settleLight(): Promise<void> {
    if (this.isClosed) return;
    const started = Date.now();
    if (this.navigationPending || this.loading) return this.settle(true);
    await Bun.sleep(12);
    if (this.navigationPending || this.loading || this.loadingSince(started)) return this.settle(true);
  }

  /**
   * Waits up to `maxMs` for dynamic page updates, returning early once network + DOM stay quiet
   * for `quietMs` (default 450ms). Eliminates wasted fixed sleeps like wait_for(seconds=8).
   */
  async waitQuiet(maxMs: number, quietMs = 450): Promise<number> {
    const started = Date.now();
    const limit = Math.max(0, maxMs);
    if (this.isClosed || limit === 0) return 0;
    const deadline = started + limit;
    while (!this.isClosed && Date.now() < deadline) {
      if (this.navigationPending || this.loading) {
        await Bun.sleep(40);
        continue;
      }
      const now = Date.now();
      let open = false;
      for (const [id, { at }] of this.requests) {
        if (now - at < LONG_REQUEST_MS) open = true;
        else this.requests.delete(id);
      }
      if (open) {
        await Bun.sleep(40);
        continue;
      }
      const left = deadline - Date.now();
      if (left <= 0) break;
      const wait = Math.min(quietMs, left);
      await this.evaluate(DOM_QUIET(wait, Math.min(200, wait), left)).catch(() => undefined);
      break;
    }
    return Date.now() - started;
  }

  /** Waits, up to 3 s, until no data request is open and the page has stopped changing. */
  private async drawn(): Promise<void> {
    const started = Date.now();
    const busy = () => {
      const now = Date.now();
      let open = false;
      for (const [id, { at }] of this.requests) {
        if (now - at < LONG_REQUEST_MS) open = true;
        else this.requests.delete(id);
      }
      return open;
    };
    let hadRequests = false;
    for (;;) {
      while (busy() && Date.now() - started < BUSY_LIMIT_MS && !this.isClosed) {
        hadRequests = true;
        await Bun.sleep(40);
      }
      const left = BUSY_LIMIT_MS - (Date.now() - started);
      if (this.isClosed || left <= 0) return;
      const initial = hadRequests ? QUIET_MS : IDLE_QUIET_MS;
      await this.evaluate(DOM_QUIET(initial, QUIET_MS, Math.max(QUIET_MS, left))).catch(() => undefined);
      // A click handler can start a fetch right after drawn() enters DOM_QUIET; if a data request
      // is now in flight, wait for it and the DOM update it draws before returning.
      if (!busy() || Date.now() - started >= BUSY_LIMIT_MS || this.isClosed) break;
      hadRequests = true;
    }
  }

  /** Races a promise against this tab closing. */
  whileOpen<T>(promise: Promise<T>): Promise<T> {
    if (this.isClosed) return Promise.reject(new TabClosedError());
    return new Promise<T>((resolve, reject) => {
      const onClose = (error: Error) => reject(error);
      this.closedReject.push(onClose);
      promise.then(resolve, reject).finally(() => {
        this.closedReject = this.closedReject.filter((fn) => fn !== onClose);
      });
    });
  }

  async navigate(url: string, opts: { waitUntil?: WaitUntil; timeoutMs?: number } = {}): Promise<void> {
    const want = LIFECYCLE[opts.waitUntil ?? "load"];
    const result = await this.send<{ loaderId?: string; errorText?: string }>("Page.navigate", { url });
    if (result.errorText) throw new Error(`navigation to ${url} failed: ${result.errorText}`);
    if (!result.loaderId) return;
    await this.waitForLifecycle(result.loaderId, want, opts.timeoutMs ?? NAV_TIMEOUT_MS);
  }

  private waitForLifecycle(loaderId: string, name: string, timeoutMs: number): Promise<void> {
    if (this.lifecycle.some((e) => e.loaderId === loaderId && e.name === name)) return Promise.resolve();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let waiter!: { loaderId: string; name: string; resolve: () => void };
    const wait = new Promise<void>((resolve, reject) => {
      waiter = { loaderId, name, resolve };
      timer = setTimeout(() => {
        this.lifecycleWaiters.delete(waiter);
        reject(new Error(`page did not finish loading in ${timeoutMs / 1000}s`));
      }, timeoutMs);
      this.lifecycleWaiters.add(waiter);
    });
    return this.whileOpen(wait).finally(() => {
      clearTimeout(timer);
      this.lifecycleWaiters.delete(waiter);
    });
  }

  async evaluate<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{ result: { value?: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
    );
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    return res.result.value as T;
  }

  url(): Promise<string> {
    return this.evaluate<string>("location.href");
  }

  title(): Promise<string> {
    return this.evaluate<string>("document.title");
  }

  /**
   * Lets go of a tab without closing it: a user's tab an agent borrowed. Perch stops listening to
   * it, so it no longer answers the page's dialogs.
   */
  async detach(): Promise<void> {
    for (const off of this.unsubscribe.splice(0)) off();
    if (this.isClosed) return;
    this.isClosed = true;
    await this.conn.send("Target.detachFromTarget", { sessionId: this.session }).catch(() => undefined);
  }

  async close(): Promise<void> {
    if (this.isClosed) return;
    await this.conn.send("Target.closeTarget", { targetId: this.id }).catch(() => undefined);
  }
}
