/**
 * Caveatly, built into Perch, blocks ads with its own lists alongside Perch's. Perch's blocker
 * settings stay the one place to control blocking: whenever they change, and whenever Caveatly
 * starts and asks, this sends Caveatly the master switch and the sites protections are off for.
 * Caveatly only takes these messages from this extension (its caveatly_embed.controller) and
 * hides its own switches inside Perch. Its popup's "Pause on this site" asks Perch to change the
 * same list ("caveatly.setSiteOff") and gets the new state back.
 */

import { listableHost, type Settings } from "../shared/settings";

export const CAVEATLY_ID = "mefnjppdmliabfgljepbdgdalmgggmid";

export type BlockerState = { readonly type: "perch.blocker"; readonly on: boolean; readonly sitesOff: readonly string[] };

export function blockerState(settings: Settings): BlockerState {
  return { type: "perch.blocker", on: settings.blocker, sitesOff: [...settings.sitesOff] };
}

/** Tells Caveatly; it may be off in Settings or still starting, which is fine: it asks when it starts. */
export async function syncCaveatly(settings: Settings, send: typeof chrome.runtime.sendMessage = chrome.runtime.sendMessage): Promise<void> {
  try {
    await send(CAVEATLY_ID, blockerState(settings));
  } catch {
    // Not running: it asks for the state with "caveatly.ready" when it starts.
  }
}

/** Caveatly's "caveatly.ready" when it starts: answered with the current state. Anyone else is ignored. */
export function isCaveatlyAsking(raw: unknown, sender: chrome.runtime.MessageSender): boolean {
  return sender.id === CAVEATLY_ID && (raw as { type?: unknown } | null)?.type === "caveatly.ready";
}

export type SiteOffRequest = { readonly host: string; readonly off: boolean };

/** Caveatly's popup pausing or resuming a site, with the host as Perch lists it. Anyone else, or a host Perch can't list, is ignored. */
export function caveatlySiteOff(raw: unknown, sender: chrome.runtime.MessageSender): SiteOffRequest | null {
  if (sender.id !== CAVEATLY_ID) return null;
  const msg = raw as { type?: unknown; host?: unknown; off?: unknown } | null;
  if (msg?.type !== "caveatly.setSiteOff" || typeof msg.host !== "string" || typeof msg.off !== "boolean") return null;
  const host = listableHost(msg.host);
  return host ? { host, off: msg.off } : null;
}
