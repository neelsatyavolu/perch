import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/preact";
import { Welcome } from "../../src/pages/welcome/Welcome";
import { renderWithApi } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

type R = ReturnType<typeof renderWithApi>;
/** The step's own buttons, at its foot. */
const foot = () => within(document.querySelector<HTMLElement>(".wl-foot")!);
const press = (name: string) => fireEvent.click(foot().getByRole("button", { name }));
const heading = (r: R, name: string) => r.findByRole("heading", { level: 1, name });

const BRING = "Bring your things over";
const CONNECT = "Connect your AI";
const ASK = "When should it ask you?";
const LOOK = "Make it yours";

async function toBring(r: R) {
  fireEvent.click(await r.findByRole("button", { name: "Get started" }));
  await heading(r, BRING);
}
async function toConnect(r: R) {
  await toBring(r);
  press("Skip for now");
  await heading(r, CONNECT);
}
async function toAsk(r: R) {
  await toConnect(r);
  await r.findByRole("button", { name: "Sign in to Grok" });
  press("Set up later");
  await heading(r, ASK);
}
async function importFrom(r: R, name: RegExp) {
  fireEvent.click(await r.findByRole("radio", { name }));
  press("Import");
  await heading(r, "Your things are here");
}

describe("Welcome", () => {
  test("all four steps can be left for later, with no AI connected", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true });
    await toAsk(r);
    expect(r.getByRole("list", { name: "Step 3 of 4" })).toBeTruthy();
    press("Continue");
    await heading(r, LOOK);
    fireEvent.click(r.getByRole("radio", { name: "Dusk" }));
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dusk"));
    press("Finish");
    await waitFor(async () => expect((await r.api.getOnboarding()).finished).toBe(true));
    await waitFor(() => expect(r.nav.at(-1)).toEqual({ what: "page", detail: { page: "tour", section: undefined } }));
    expect(r.nav.some((n) => n.what === "background-tab")).toBe(false);
  });

  test("an import is one press, everything ticked, and builds memory at the end", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true });
    await toBring(r);
    await importFrom(r, /Chrome/);
    expect((r.getByRole("checkbox", { name: /Build my memory from what came over/ }) as HTMLInputElement).checked).toBe(true);
    press("Continue");
    await heading(r, CONNECT);
    fireEvent.click(await r.findByRole("button", { name: "Sign in to Grok" }));
    await waitFor(() => expect(foot().getByRole("button", { name: "Continue" })).toBeTruthy());
    press("Continue");
    await heading(r, ASK);
    press("Continue");
    await heading(r, LOOK);
    press("Finish");
    await waitFor(() => expect(r.nav.at(-1)).toEqual({ what: "page", detail: { page: "tour", section: "memory" } }));
    expect(r.nav.some((n) => n.what === "background-tab")).toBe(true);
    expect((await r.api.getOnboarding()).done).toEqual(["import", "models", "appearance", "memory"]);
  });

  test("an import with no AI to build memory on says so in the tour, and starts nothing", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true });
    await toBring(r);
    await importFrom(r, /Chrome/);
    press("Continue");
    await heading(r, CONNECT);
    await r.findByRole("button", { name: "Sign in to Grok" });
    press("Set up later");
    await heading(r, ASK);
    press("Continue");
    await heading(r, LOOK);
    press("Finish");
    await waitFor(() => expect(r.nav.at(-1)).toEqual({ what: "page", detail: { page: "tour", section: "memory-later" } }));
    expect(r.nav.some((n) => n.what === "background-tab")).toBe(false);
  });

  test("what to bring stays out of the way until asked for, and unticking changes what comes over", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true });
    await toBring(r);
    fireEvent.click(await r.findByRole("radio", { name: /Chrome/ }));
    expect(r.queryByRole("group", { name: "What to bring from Chrome" })).toBeNull();
    fireEvent.click(r.getByRole("button", { name: "Choose what to bring" }));
    fireEvent.click(await r.findByRole("checkbox", { name: /Passwords/ }));
    expect(r.getByText(/^Comes over:/).textContent).not.toContain("passwords");
  });

  test("Safari asks for what it needs only after Import is pressed, and Back returns", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true });
    await toBring(r);
    fireEvent.click(await r.findByRole("radio", { name: /Safari/ }));
    press("Import");
    await heading(r, "Safari needs two things first");
    press("Back");
    await heading(r, BRING);
  });

  test("a failed import can be tried again or left", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true, failJobs: "Chrome's profile is locked." });
    await toBring(r);
    fireEvent.click(await r.findByRole("radio", { name: /Chrome/ }));
    press("Import");
    await heading(r, "The import stopped");
    expect(r.getByRole("alert").textContent).toContain("Chrome's profile is locked.");
    expect(foot().getByRole("button", { name: "Try again" })).toBeTruthy();
    press("Continue without it");
    await heading(r, CONNECT);
  });

  test("a Mac with no other browser, 1Password or agents isn't offered any of them", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true, bareMac: true });
    await toBring(r);
    await r.findByText(/found no other browser/);
    press("Continue");
    await heading(r, CONNECT);
    await r.findByRole("button", { name: "Sign in to Grok" });
    expect(r.queryByText(/1Password/)).toBeNull();
    expect(r.queryByText(/Use Perch from/)).toBeNull();
  });

  test("API keys and local models are there when asked for", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true });
    await toConnect(r);
    fireEvent.click(await r.findByRole("button", { name: "Use an API key or a model on this Mac" }));
    expect(r.getByRole("button", { name: "Add key for OpenRouter" })).toBeTruthy();
    expect(r.getByRole("button", { name: "Connect Models on this Mac" })).toBeTruthy();
  });

  test("the coding agents on this Mac connect with one press", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true });
    await toConnect(r);
    await r.findByText("Use Perch from Claude Code, Claude Desktop and Codex");
    fireEvent.click(r.getByRole("button", { name: "Connect" }));
    expect(await r.findByText(/Quit and reopen each one/)).toBeTruthy();
  });

  test("Guard is picked, and each choice shows what it does with the same four things", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true });
    await toAsk(r);
    const asks = () => document.querySelectorAll(".wl-examples dd.asks").length;
    expect(((await r.findByRole("radio", { name: /^Guard/ })) as HTMLInputElement).checked).toBe(true);
    expect(asks()).toBe(2);
    fireEvent.click(r.getByRole("radio", { name: /^Skip confirmation/ }));
    await waitFor(() => expect(asks()).toBe(1));
    fireEvent.click(r.getByRole("radio", { name: /^Ask/ }));
    await waitFor(() => expect(asks()).toBe(3));
    expect((await r.api.getPermissions()).mode).toBe("ask");
  });

  test("an API key is enough for chats", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true, bareMac: true });
    await r.api.connectProvider({ kind: "api-key", provider: "openrouter", key: "sk-or-v1-0123456789abcdef0123456789abcdef" });
    await toBring(r);
    await r.findByText(/found no other browser/);
    press("Continue");
    expect(await r.findByText(/Key ending cdef/)).toBeTruthy();
    expect(foot().getByRole("button", { name: "Continue" })).toBeTruthy();
    await waitFor(() => expect(r.queryByText(/chats and tasks need another one/)).toBeNull());
  });

  test("setup says so when nothing connected can use Perch's tools", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true, bareMac: true });
    await r.api.connectProvider({ kind: "endpoint", name: "Ollama", baseUrl: "http://localhost:11434/v1" });
    const real = r.api.getComposer;
    (r.api as { getComposer: typeof real }).getComposer = async () => ({ ...(await real()), models: [], model: "" });
    await toBring(r);
    await r.findByText(/found no other browser/);
    press("Continue");
    expect(await r.findByText(/chats and tasks need another one/)).toBeTruthy();
  });

  test("nothing can be changed between pressing Import and the import starting", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true });
    await toBring(r);
    fireEvent.click(await r.findByRole("radio", { name: /Chrome/ }));
    let go = () => {};
    const real = r.api.startImport;
    (r.api as { startImport: typeof real }).startImport = (x) => new Promise((ok) => (go = () => ok(real(x))));
    press("Import");
    await waitFor(() => expect((foot().getByRole("button", { name: "Skip for now" }) as HTMLButtonElement).disabled).toBe(true));
    expect((document.querySelector(".wl-body") as HTMLFieldSetElement).disabled).toBe(true);
    go();
    await heading(r, "Your things are here");
  });

  test("a mode the organization doesn't allow can't be picked", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true, policy: { MaxPermissionMode: "guard" } });
    await toAsk(r);
    expect(((await r.findByRole("radio", { name: /^Skip confirmation/ })) as HTMLInputElement).disabled).toBe(true);
    // The stricter one stays open.
    expect((r.getByRole("radio", { name: /^Ask/ }) as HTMLInputElement).disabled).toBe(false);
  });

  test("Perch can be made the default browser", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true });
    await toAsk(r);
    press("Continue");
    await heading(r, LOOK);
    fireEvent.click(await r.findByRole("button", { name: "Make default" }));
    expect(await r.findByText("Default", {}, { timeout: 4000 })).toBeTruthy();
  });

  test("Back steps back, and back to the start", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true });
    await toConnect(r);
    press("Back");
    await heading(r, BRING);
    press("Back");
    expect(await heading(r, "Welcome to Perch")).toBeTruthy();
  });

  test("Claude's sign-in finishes with the pasted code when the browser can't read it itself", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true });
    await toConnect(r);
    fireEvent.click(await r.findByRole("button", { name: "Sign in to Claude" }));
    const field = await r.findByLabelText("Paste the code Claude shows after you approve");
    fireEvent.input(field, { target: { value: "abc#def" } });
    fireEvent.submit(field.closest("form")!);
    await waitFor(async () => expect((await r.api.listProviders()).find((p) => p.id === "claude")?.state).toBe("connected"));
  });

  test("after a restart (Full Disk Access) setup opens on its step, with the same things picked and left out", async () => {
    const r = renderWithApi(<Welcome />, { signedOut: true });
    await toBring(r);
    fireEvent.click(await r.findByRole("radio", { name: /Safari/ }));
    fireEvent.click(r.getByRole("button", { name: "Choose what to bring" }));
    fireEvent.click(await r.findByRole("checkbox", { name: /Passwords/ }));
    await waitFor(() => expect(localStorage.getItem("perch.welcome.place")).toMatch(/safari(?!.*passwords)/));
    cleanup();
    const again = renderWithApi(<Welcome />, { signedOut: true });
    await heading(again, BRING);
    await waitFor(() => expect((again.getByRole("radio", { name: /Safari/ }) as HTMLInputElement).checked).toBe(true));
    await waitFor(() => expect(again.getByText(/^Comes over:/).textContent).not.toContain("passwords"));
  });
});
