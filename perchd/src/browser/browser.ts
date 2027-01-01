/** A Chromium instance controlled over the private pipe. */

import type { CdpConnection } from "../cdp/connection";
import { findChromeForTesting, launchChromium } from "../cdp/pipe";
import { withoutPasskeys } from "./no-passkeys";
import { Tab } from "./tab";

export type TabInfo = { id: string; url: string; title: string };

/** Browser and extension pages; Perch's own (perch://, the new tab page) are not the agent's to take. */
const INTERNAL_PAGE = /^(chrome-extension:\/\/|chrome:\/\/(?!newtab|new-tab-page|perch))/i;

/** Agent windows use a common laptop size, so pages lay out as they do for people. */
const AGENT_WINDOW = { width: 1440, height: 900 };

export class Browser {
  /** Pages opened by another page (target=_blank links, window.open), newest last. */
  private readonly popups: { id: string; opener: string; at: number }[] = [];
  /** Pages that opened with no opener (an extension's settings opened from chrome://extensions), newest last. */
  private readonly unopened: { id: string; at: number }[] = [];

  /**
   * True inside Perch, whose patches add the `Perch` CDP domain: agent tabs then open in the
   * user's window and are held drawing (`Perch.claimTab`) instead of getting windows of their own.
   */
  perch = false;
  /**
   * What this Perch build supports beyond the domain's commands, from `Perch.getInfo`'s
   * `features`: "perch-artifact" (the artifact scheme and its loader), for example.
   */
  features: ReadonlySet<string> = new Set();

  /** Agent tabs open in Perch's hidden agent window rather than the user's tab strip. */
  get agentTabs(): boolean {
    return this.perch && this.features.has("agentTabs");
  }

  private constructor(readonly conn: CdpConnection) {
    conn.on("Target.targetCreated", (p: { targetInfo: { targetId: string; type: string; openerId?: string } }) => {
      const t = p.targetInfo;
      if (t.type === "page" && t.openerId) this.popups.push({ id: t.targetId, opener: t.openerId, at: Date.now() });
      else if (t.type === "page") this.unopened.push({ id: t.targetId, at: Date.now() });
      if (this.popups.length > 50) this.popups.shift();
      if (this.unopened.length > 50) this.unopened.shift();
    });
  }

  /** Ids of pages the given tab opened at or after `since` (ms since the epoch). */
  openedBy(opener: string, since: number): string[] {
    return this.popups.filter((p) => p.opener === opener && p.at >= since).map((p) => p.id);
  }

  /**
   * A browser or extension page (chrome://, chrome-extension://) that opened at or after `since`
   * with no opener. Chromium opens an extension's options from chrome://extensions this way, so an
   * agent working there would otherwise leave the page in the user's window. Web pages with no
   * opener are the user's own and are never returned.
   */
  async internalOpenedSince(since: number): Promise<string | null> {
    for (const { id } of this.unopened.filter((u) => u.at >= since).reverse()) {
      // The address shows up a moment after the tab does.
      for (let i = 0; i < 20; i++) {
        const info = await this.conn.send<{ targetInfo: { url: string } }>("Target.getTargetInfo", { targetId: id }).catch(() => null);
        const url = info?.targetInfo.url ?? "";
        if (INTERNAL_PAGE.test(url)) return id;
        if (url && url !== "about:blank") break;
        await Bun.sleep(50);
      }
    }
    return null;
  }

  static async launch(opts: { userDataDir: string; executable?: string; headless?: boolean; args?: string[] }): Promise<Browser> {
    const conn = await launchChromium({
      executable: opts.executable ?? (await findChromeForTesting()),
      userDataDir: opts.userDataDir,
      headless: opts.headless ?? true,
      args: opts.args,
    });
    await conn.send("Target.setDiscoverTargets", { discover: true });
    return new Browser(conn);
  }

  /** The browser that started perchd, over a connection it handed over (src/cdp/adopt.ts). */
  static async adopt(conn: CdpConnection): Promise<Browser> {
    await conn.send("Browser.getVersion");
    await conn.send("Target.setDiscoverTargets", { discover: true });
    const browser = new Browser(conn);
    const info = await conn.send<{ perch?: boolean; features?: unknown }>("Perch.getInfo").catch(() => null);
    browser.perch = info?.perch === true;
    browser.features = new Set(Array.isArray(info?.features) ? info.features.filter((f): f is string => typeof f === "string") : []);
    conn.farNodes = browser.features.has("farNodes");
    return browser;
  }

  /**
   * A tab the agent opened from one of the user's tabs: moved into the hidden agent window with
   * the agent's other tabs and kept drawing. Without that window it is only claimed.
   */
  async adopt(targetId: string): Promise<void> {
    if (this.agentTabs && this.features.has("adoptAgentTab")) await this.conn.send("Perch.adoptAgentTab", { targetId }).catch(() => this.claim(targetId));
    else await this.claim(targetId);
  }

  /** Keeps a tab awake in the background (`render: false` avoids GPU compositor work for read-only tabs). Only inside Perch. */
  async claim(targetId: string, render = true): Promise<void> {
    if (this.perch) await this.conn.send("Perch.claimTab", { targetId, ...(render ? {} : { render: false }) }).catch(() => undefined);
  }

  /**
   * Tabs in the user's own windows, where picking an agent tab from the Agent Tabs list moves it.
   * Empty in a browser without a hidden agent window: there it says nothing about who has the tab.
   */
  async tabsInUserWindows(): Promise<ReadonlySet<string>> {
    if (!this.agentTabs) return new Set();
    const open = await this.conn.send<{ windows: { tabs: { tabId: string }[] }[] }>("Perch.getOpenTabs");
    return new Set(open.windows.flatMap((w) => w.tabs.map((t) => t.tabId)));
  }

  async release(targetId: string): Promise<void> {
    if (this.perch) await this.conn.send("Perch.releaseTab", { targetId }).catch(() => undefined);
  }

  /** Pauses or resumes GPU compositing on a claimed tab without dropping ownership (falls back to release/claim). */
  async setRendering(targetId: string, render: boolean): Promise<void> {
    if (!this.perch) return;
    await this.conn
      .send("Perch.setTabRendering", { targetId, render })
      .catch(() => (render ? this.claim(targetId, true) : this.release(targetId)));
  }

  /**
   * Opens an agent tab without taking focus from the user's tab. Chromium does not draw hidden
   * background tabs, and input events wait for a drawn frame, so a plain background tab never
   * receives clicks; an unfocused window of its own stays visible to the renderer.
   *
   * `lightweight`: for read-only text fetches (read_pages), skips spawning a new OS window and
   * requests non-compositing `render: false` inside Perch to save RAM/GPU.
   * `browserContextId`: opens the tab inside an isolated sub-profile cookie jar.
   */
  async newTab(url?: string, opts: { lightweight?: boolean; browserContextId?: string } = {}): Promise<Tab> {
    let targetId: string;
    if (opts.browserContextId && this.agentTabs && this.features.has("agentTabContexts")) {
      // A plain createTarget would put a window on the user's screen: another cookie jar's tabs
      // can't share a window with theirs.
      ({ targetId } = await this.conn.send<{ targetId: string }>("Perch.createAgentTab", {
        url: "about:blank",
        browserContextId: opts.browserContextId,
        ...(opts.lightweight ? { render: false } : {}),
      }));
    } else if (opts.browserContextId) {
      ({ targetId } = await this.conn.send<{ targetId: string }>("Target.createTarget", {
        url: "about:blank",
        browserContextId: opts.browserContextId,
        background: true,
        ...(opts.lightweight ? {} : { width: AGENT_WINDOW.width, height: AGENT_WINDOW.height }),
      }));
      await this.claim(targetId, !opts.lightweight);
    } else if (opts.lightweight) {
      if (this.agentTabs) {
        ({ targetId } = await this.conn.send<{ targetId: string }>("Perch.createAgentTab", { url: "about:blank", render: false }));
      } else {
        ({ targetId } = await this.conn
          .send<{ targetId: string }>("Target.createTarget", { url: "about:blank", hidden: true, background: true })
          .catch(() => this.conn.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", background: true })));
        await this.claim(targetId, false);
      }
    } else if (this.agentTabs) {
      // Perch keeps agent tabs in a hidden window of their own, listed under the toolbar's
      // Agent Tabs button, and holds them drawing (agent_tabs.h).
      ({ targetId } = await this.conn.send<{ targetId: string }>("Perch.createAgentTab", { url: "about:blank" }));
    } else {
      ({ targetId } = await this.conn.send<{ targetId: string }>(
        "Target.createTarget",
        this.perch
          ? { url: "about:blank", background: true }
          : { url: "about:blank", newWindow: true, background: true, width: AGENT_WINDOW.width, height: AGENT_WINDOW.height },
      ));
      await this.claim(targetId);
    }
    const tab = await Tab.attach(this.conn, targetId);
    await withoutPasskeys(tab);
    if (url) await tab.navigate(url);
    return tab;
  }

  async tabs(): Promise<TabInfo[]> {
    const { targetInfos } = await this.conn.send<{ targetInfos: { targetId: string; type: string; url: string; title: string }[] }>(
      "Target.getTargets",
    );
    return targetInfos.filter((t) => t.type === "page" && !Tab.hidden.has(t.targetId)).map((t) => ({ id: t.targetId, url: t.url, title: t.title }));
  }

  close(): Promise<void> {
    return this.conn.close();
  }
}
