import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/preact";
import { PageFrame, RELEASES_URL } from "../../src/ui/frame";

afterEach(cleanup);

describe("PageFrame without perchd", () => {
  test("points to the project's GitHub releases, not an unregistered domain", () => {
    const r = render(<PageFrame api={null}><p>page</p></PageFrame>);
    expect(r.getByRole("heading", { name: "Perch's background service isn't running" })).toBeTruthy();
    const text = r.getByRole("main").textContent ?? "";
    expect(text).toContain(RELEASES_URL);
    expect(RELEASES_URL.startsWith("https://github.com/")).toBe(true);
    expect(text).not.toContain("perchbrowser.com");
  });
});

describe("PageFrame appearance", () => {
  test("repaints when the browser says the appearance changed", async () => {
    const { act, waitFor } = await import("@testing-library/preact");
    const { createFakeApi } = await import("../../src/api/fake");
    const { DEFAULT_APPEARANCE } = await import("../../src/theme/apply");
    const listeners: ((data: unknown) => void)[] = [];
    const win = window as Window & { perch?: unknown };
    win.perch = { call: async () => undefined, subscribe: (_e: string, fn: (data: unknown) => void) => (listeners.push(fn), () => undefined) };
    try {
      render(<PageFrame api={createFakeApi()}><p>page</p></PageFrame>);
      await waitFor(() => expect(listeners.length).toBe(1));
      act(() => listeners[0]!({ ...DEFAULT_APPEARANCE, theme: "graphite" }));
      expect(document.documentElement.dataset.theme).toBe("graphite");
      act(() => listeners[0]!({ theme: "dusk" }));
      expect(document.documentElement.dataset.theme).toBe("graphite");
    } finally {
      delete win.perch;
    }
  });

  test("prefers-color-scheme changing right after a live theme switch does not revert to the stale theme", async () => {
    const { act, waitFor } = await import("@testing-library/preact");
    const { createFakeApi } = await import("../../src/api/fake");
    const { DEFAULT_APPEARANCE } = await import("../../src/theme/apply");
    const listeners: ((data: unknown) => void)[] = [];
    const mediaListeners: (() => void)[] = [];
    const origMatchMedia = window.matchMedia;
    const win = window as Window & { perch?: unknown };
    win.perch = { call: async () => undefined, subscribe: (_e: string, fn: (data: unknown) => void) => (listeners.push(fn), () => undefined) };
    (window as unknown as { matchMedia: unknown }).matchMedia = () => ({
      matches: false,
      addEventListener: (_t: string, fn: () => void) => mediaListeners.push(fn),
      removeEventListener: () => undefined,
    });
    try {
      render(<PageFrame api={createFakeApi()}><p>page</p></PageFrame>);
      await waitFor(() => expect(listeners.length).toBe(1));
      // Simulate Chromium firing appearance("paper") immediately followed by prefers-color-scheme change in the same turn.
      act(() => {
        listeners[0]!({ ...DEFAULT_APPEARANCE, theme: "paper" });
        for (const fn of mediaListeners) fn();
      });
      expect(document.documentElement.dataset.theme).toBe("paper");
      expect(document.documentElement.dataset.tone).toBe("light");
      act(() => {
        listeners[0]!({ ...DEFAULT_APPEARANCE, theme: "ink" });
        for (const fn of mediaListeners) fn();
      });
      expect(document.documentElement.dataset.theme).toBe("ink");
      expect(document.documentElement.dataset.tone).toBe("dark");
    } finally {
      delete win.perch;
      (window as unknown as { matchMedia: unknown }).matchMedia = origMatchMedia;
    }
  });
});

describe("PageFrame status toast", () => {
  async function announced(text: string, tone?: "polite" | "error") {
    const { createFakeApi } = await import("../../src/api/fake");
    const { useAnnounce } = await import("../../src/ui/frame");
    function Say() {
      const announce = useAnnounce();
      return <button type="button" onClick={() => announce(text, tone)}>say</button>;
    }
    const r = render(<PageFrame api={createFakeApi()}><Say /></PageFrame>);
    const { act } = await import("@testing-library/preact");
    act(() => r.getByText("say").click());
    return r;
  }

  test("a result is a polite status holding only the message, with nothing to dismiss", async () => {
    const r = await announced("Saved");
    const status = r.getByRole("status");
    expect(status.textContent).toBe("Saved");
    expect(status.closest(".toast")!.classList.contains("on")).toBe(true);
    expect(r.queryByRole("button", { name: "Dismiss" })).toBeNull();
  });

  test("an error is an alert with an icon and a Dismiss button that hides it, then clears it", async () => {
    const { act, waitFor } = await import("@testing-library/preact");
    const r = await announced("Perch couldn't save that.", "error");
    const alert = r.getByRole("alert");
    expect(alert.textContent).toBe("Perch couldn't save that.");
    const toast = alert.closest(".toast")!;
    expect(toast.querySelector("svg.i")).not.toBeNull();
    act(() => r.getByRole("button", { name: "Dismiss" }).click());
    // It fades out with the message still in place, then empties so the same message is read again next time.
    expect(toast.classList.contains("on")).toBe(false);
    expect(alert.textContent).toBe("Perch couldn't save that.");
    await waitFor(() => expect(alert.textContent).toBe(""));
  });
});
