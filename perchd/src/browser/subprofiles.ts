/**
 * Ephemeral isolated sub-profiles (cookie jars) for multi-account workflows, backed by CDP
 * Target.createBrowserContext. Each sub-profile keeps its own cookies/storage, auto-expires after
 * 1 hour unused, and disposes cleanly when closed or when the session ends.
 */

import type { Browser } from "./browser";

export type SubProfileSummary = { name: string; note?: string; createdAt: number; lastUsed: number };

type Entry = { name: string; browserContextId: string; note?: string; createdAt: number; lastUsed: number; timer: ReturnType<typeof setTimeout> };

const DEFAULT_TTL_MS = 60 * 60_000;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;

export class SubProfileManager {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly browser: Browser, private readonly ttlMs = DEFAULT_TTL_MS) {}

  async create(name: string, note?: string): Promise<SubProfileSummary> {
    const clean = name.trim();
    if (!NAME_RE.test(clean)) throw new Error("Sub-profile name must be 1–48 characters of letters, digits, ., _, -");
    const existing = this.entries.get(clean);
    if (existing) {
      this.touch(existing);
      if (note !== undefined) existing.note = note;
      return { name: existing.name, ...(existing.note ? { note: existing.note } : {}), createdAt: existing.createdAt, lastUsed: existing.lastUsed };
    }
    const { browserContextId } = await this.browser.conn.send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: true });
    const now = Date.now();
    const timer = setTimeout(() => void this.close(clean).catch(() => undefined), this.ttlMs);
    timer.unref?.();
    const entry: Entry = { name: clean, browserContextId, ...(note ? { note } : {}), createdAt: now, lastUsed: now, timer };
    this.entries.set(clean, entry);
    return { name: clean, ...(note ? { note } : {}), createdAt: now, lastUsed: now };
  }

  contextId(name: string): string {
    const entry = this.entries.get(name.trim());
    if (!entry) throw new Error(`Sub-profile "${name}" does not exist. Create it with subProfiles.create("${name}") first.`);
    this.touch(entry);
    return entry.browserContextId;
  }

  note(name: string, text: string): SubProfileSummary {
    const entry = this.entries.get(name.trim());
    if (!entry) throw new Error(`Sub-profile "${name}" does not exist.`);
    this.touch(entry);
    entry.note = text.trim();
    return { name: entry.name, ...(entry.note ? { note: entry.note } : {}), createdAt: entry.createdAt, lastUsed: entry.lastUsed };
  }

  list(): SubProfileSummary[] {
    return [...this.entries.values()].map((e) => ({ name: e.name, ...(e.note ? { note: e.note } : {}), createdAt: e.createdAt, lastUsed: e.lastUsed }));
  }

  async close(name: string): Promise<boolean> {
    const entry = this.entries.get(name.trim());
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.entries.delete(entry.name);
    await this.browser.conn.send("Target.disposeBrowserContext", { browserContextId: entry.browserContextId }).catch(() => undefined);
    return true;
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((name) => this.close(name)));
  }

  private touch(entry: Entry): void {
    entry.lastUsed = Date.now();
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => void this.close(entry.name).catch(() => undefined), this.ttlMs);
    entry.timer.unref?.();
  }
}
