/**
 * Where setup was, kept in this page's storage: Full Disk Access (Safari's data, 1Password) only
 * takes effect after Perch restarts, and setup opens again on that step afterwards.
 */

import type { ImportKind } from "../../api";
import type { ImportPick } from "../import/useImport";

export type StepId = "bring" | "connect" | "ask" | "look";
export const STEPS: readonly StepId[] = ["bring", "connect", "ask", "look"];

const PLACE = "perch.welcome.place";
export type Place = {
  readonly step: StepId;
  readonly imported: boolean;
  readonly memory: boolean;
  /** The browser, profiles and kinds of data picked, so nothing left out comes over after a restart. */
  readonly pick?: ImportPick;
};

const strings = (x: unknown): readonly string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : []);

export function loadPlace(): Place | null {
  try {
    const p = JSON.parse(localStorage.getItem(PLACE) ?? "null") as Partial<Place> | null;
    if (!p || !STEPS.includes(p.step as StepId)) return null;
    return { step: p.step as StepId, imported: p.imported === true, memory: p.memory !== false, ...(typeof p.pick?.browser === "string" ? { pick: { browser: p.pick.browser, profiles: strings(p.pick.profiles), kinds: strings(p.pick.kinds) as readonly ImportKind[] } } : {}) };
  } catch {
    return null;
  }
}

export function savePlace(place: Place | null): void {
  try {
    if (place) localStorage.setItem(PLACE, JSON.stringify(place));
    else localStorage.removeItem(PLACE);
  } catch {
    // Without storage, setup starts over after a restart; nothing is lost but the place.
  }
}
