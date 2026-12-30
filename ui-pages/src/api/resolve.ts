/**
 * Picks the backend for a page: the browser's `window.perch` bridge when Perch injected it,
 * the fake backend in a `--mode fake` build (development, smoke tests), otherwise none, and
 * the page says perchd isn't running. A production build never falls back to sample data.
 */

import type { Appearance, PerchApi } from "../api";
import { ACCENT_NAMES, type AccentName, THEME_NAMES, type ThemeName } from "../theme/tokens";
import { installHostBridge } from "./host";
import { createRpcApi, isBridge } from "./rpc";

export function appearanceFromQuery(search: string): Partial<Appearance> {
  const params = new URLSearchParams(search);
  const theme = params.get("theme");
  const accent = params.get("accent");
  return {
    ...(theme && (THEME_NAMES as readonly string[]).includes(theme) ? { theme: theme as ThemeName } : {}),
    ...(accent && (ACCENT_NAMES as readonly string[]).includes(accent) ? { accent: accent as AccentName } : {}),
  };
}

export async function loadApi(win: Window): Promise<PerchApi | null> {
  installHostBridge(win);
  // A fake build shows its sample data even inside Perch (screenshots of the real browser).
  const bridge = (win as Window & { perch?: unknown }).perch;
  if (isBridge(bridge) && import.meta.env?.MODE !== "fake") return createRpcApi(bridge);
  if (import.meta.env?.MODE === "fake") {
    const { createFakeApi } = await import("./fake");
    const params = new URLSearchParams(win.location.search);
    const queryAppearance = appearanceFromQuery(win.location.search);
    const fake = createFakeApi({
      // Follows the browser's light or dark theme unless the URL picks one.
      appearance: {
        ...(win.matchMedia?.("(prefers-color-scheme: light)").matches ? { theme: "paper" as ThemeName } : {}),
        ...queryAppearance,
      },
      onboarding: params.has("welcome") ? { finished: false, done: [] } : undefined,
      signedOut: params.has("welcome"),
      bareMac: params.has("bare"),
    });
    // When a fake build runs inside real Perch (screenshots / live UI checks)
    // without an explicit URL ?theme= override, read and mirror the browser's
    // live Appearance so switching themes (Ink, Paper, Yozakura, etc.) updates
    // the page immediately alongside native chrome.
    if (isBridge(bridge) && !queryAppearance.theme && !queryAppearance.accent) {
      const rpc = createRpcApi(bridge);
      return {
        ...fake,
        getAppearance: () => rpc.getAppearance().catch(() => fake.getAppearance()),
        setAppearance: (patch) => rpc.setAppearance(patch).catch(() => fake.setAppearance(patch)),
      };
    }
    return fake;
  }
  return null;
}
