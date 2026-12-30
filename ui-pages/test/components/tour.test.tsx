import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, waitFor } from "@testing-library/preact";
import { TourPage } from "../../src/pages/tour/Tour";
import { renderWithApi } from "./render";

afterEach(cleanup);
beforeEach(() => {
  window.location.hash = "";
  localStorage.clear();
});

type R = ReturnType<typeof renderWithApi>;
const step = (r: R, name: RegExp) => r.findByRole("button", { name });
const count = (n: number) => `Five things to try · ${n} done`;

describe("Tour", () => {
  test("five things to try, opening on the first; #memory says memory is building in its own tab", async () => {
    window.location.hash = "#memory";
    const r = renderWithApi(<TourPage />);
    expect(await r.findByRole("heading", { level: 1, name: "What Perch can do" })).toBeTruthy();
    expect((await step(r, /Ask about a page/)).getAttribute("aria-expanded")).toBe("true");
    expect(r.getByText(count(0))).toBeTruthy();
    expect(r.getByText(/building your memory in the “Build my memory” tab/)).toBeTruthy();
  });

  test("asking starts a chat beside the tour, and the step ticks off when the chat finishes", async () => {
    const r = renderWithApi(<TourPage />);
    fireEvent.click(await r.findByRole("button", { name: "Ask about this page" }));
    await waitFor(() => expect(r.nav.some((n) => n.what === "query" && (n.detail as { mode: string }).mode === "ask")).toBe(true));
    await waitFor(() => expect(r.getByText(count(1))).toBeTruthy(), { timeout: 5000 });
    expect((await step(r, /Hand it a task/)).getAttribute("aria-expanded")).toBe("true");
  }, 8000);

  test("the task uses Perch's own practice page, ignores Build my memory, and the tour comes back to front", async () => {
    const r = renderWithApi(<TourPage />);
    await r.api.startMemoryChat();
    fireEvent.click(await step(r, /Hand it a task/));
    const go = (await r.findByRole("button", { name: "Have it fill in an order" })) as HTMLButtonElement;
    await waitFor(() => expect(go.disabled).toBe(false));
    fireEvent.click(go);
    await waitFor(() => expect(r.getByText(count(1))).toBeTruthy(), { timeout: 5000 });
    const asked = r.nav.find((n) => n.what === "query")!.detail as { text: string };
    expect(asked.text).toContain("/practice/checkout/review");
    expect(asked.text).toContain("Don't place the order");
    expect(r.nav.some((n) => n.what === "show-this-tab")).toBe(true);
    expect(await r.findByRole("button", { name: "See the order" })).toBeTruthy();
  }, 8000);

  test("with no AI connected, the steps that need one offer to connect it", async () => {
    const r = renderWithApi(<TourPage />, { signedOut: true, bareMac: true });
    fireEvent.click(await r.findByRole("button", { name: "Connect your AI" }));
    await waitFor(() => expect(r.nav.at(-1)).toEqual({ what: "page", detail: { page: "settings", section: "models", newTab: true } }));
    expect(r.queryByRole("button", { name: "Ask about this page" })).toBeNull();
    fireEvent.click(await step(r, /Find anything/));
    expect(r.getByRole("button", { name: "Open the command bar" })).toBeTruthy();
  });

  test("Claude Code alone runs the chats but isn't offered a routine it can't run", async () => {
    const r = renderWithApi(<TourPage />, { signedOut: true, bareMac: true });
    await r.api.signIn("claude-code");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(await r.findByRole("button", { name: "Ask about this page" })).toBeTruthy();
    fireEvent.click(await step(r, /Make a routine/));
    expect(r.getByRole("button", { name: "Connect another AI" })).toBeTruthy();
    expect(r.queryByRole("button", { name: "Add routine" })).toBeNull();
  });

  test("Codex on this Mac runs the chats with nothing connected", async () => {
    const r = renderWithApi(<TourPage />, { signedOut: true });
    expect(await r.findByRole("button", { name: "Ask about this page" })).toBeTruthy();
    fireEvent.click(await step(r, /Make a routine/));
    expect(await r.findByRole("button", { name: "Connect another AI" })).toBeTruthy();
  });

  test("the routine step saves a real routine at the chosen time", async () => {
    const r = renderWithApi(<TourPage />);
    fireEvent.click(await step(r, /Make a routine/));
    fireEvent.input(await r.findByLabelText("Every weekday at"), { target: { value: "07:15" } });
    fireEvent.click(r.getByRole("button", { name: "Add routine" }));
    expect(await r.findByRole("button", { name: "See your routines" })).toBeTruthy();
    const made = (await r.api.listRoutines()).filter((x) => x.schedule.kind === "daily" && x.schedule.time === "07:15");
    expect(made).toHaveLength(1);
    expect(r.getByText(count(1))).toBeTruthy();
  });

  test("the command bar step opens the real command bar", async () => {
    const r = renderWithApi(<TourPage />);
    fireEvent.click(await step(r, /Find anything/));
    fireEvent.click(await r.findByRole("button", { name: "Open the command bar" }));
    await waitFor(() => expect(r.nav.some((n) => n.what === "open-command-bar")).toBe(true));
    expect(await r.findByText(count(1))).toBeTruthy();
  });

  test("an ask the busy side chat never took gives the button back, saying why", async () => {
    const r = renderWithApi(<TourPage />);
    (r.api as { submitQuery: unknown }).submitQuery = async () => undefined;
    fireEvent.click(await r.findByRole("button", { name: "Ask about this page" }));
    const real = Date.now;
    Date.now = () => real() + 20_000;
    try {
      expect(await r.findByText(/The side chat was busy/, {}, { timeout: 5000 })).toBeTruthy();
    } finally {
      Date.now = real;
    }
    expect((r.getByRole("button", { name: "Ask about this page" }) as HTMLButtonElement).disabled).toBe(false);
  }, 8000);

  test("Start browsing marks the tour finished, so it stops opening at launch", async () => {
    const r = renderWithApi(<TourPage />);
    fireEvent.click(await r.findByRole("button", { name: "Start browsing" }));
    await waitFor(() => expect(r.nav.map((n) => n.what)).toEqual(expect.arrayContaining(["finish-tour", "page"])));
  });

  test("someone who has tried everything can still open the page and stay on it", async () => {
    localStorage.setItem("perch.tour.done", JSON.stringify(["chat", "agent", "approve", "routine", "bar"]));
    const r = renderWithApi(<TourPage />);
    expect(await r.findByText("You've tried all five")).toBeTruthy();
    await waitFor(() => expect(r.nav.some((n) => n.what === "finish-tour")).toBe(true));
    expect(r.nav.some((n) => n.what === "page")).toBe(false);
  });

  test("everything else opens in a tab of its own", async () => {
    const r = renderWithApi(<TourPage />);
    fireEvent.click(await r.findByRole("button", { name: /^Memory/ }));
    await waitFor(() => expect(r.nav.at(-1)).toEqual({ what: "page", detail: { page: "memory", section: undefined, newTab: true } }));
  });
});
