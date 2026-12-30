import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { render } from "preact";
import { act } from "preact/test-utils";
import type { ApprovalCard as Card, TabInfo } from "../src/api/types";
import { declineLabel } from "../src/components/approval";
import { workSite } from "../src/components/message";
import { starters } from "../src/components/start";
import { FullChat } from "../src/pages/full-chat";
import { Sidebar } from "../src/pages/sidebar";
import { fakeClient } from "./fake-client";
import { reduceMotion } from "./setup";

beforeAll(reduceMotion);

let root: HTMLElement;
beforeEach(() => {
  root = document.createElement("div");
  document.body.appendChild(root);
});
afterEach(() => {
  act(() => render(null, root));
  root.remove();
});

const tab: TabInfo = { id: "tA", windowId: "w1", title: "Mailroom", url: "https://mail.example/inbox" };
const settle = () => act(async () => void (await Bun.sleep(20)));
const press = async (el: Element | null | undefined) => {
  await act(async () => (el as HTMLElement).click());
  await settle();
};
const type = (el: HTMLTextAreaElement, text: string) =>
  act(async () => {
    el.value = text;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const enter = async (el: Element) => {
  await act(async () => void el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  await settle();
};
const named = (text: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === text);
const field = () => root.querySelector<HTMLTextAreaElement>(".field")!;

/** The side chat of `tab` with a task running on it. */
async function running(draft = "") {
  const client = fakeClient();
  const side = await client.openSideChat("tA", "w1");
  client.chatsById.set(side.id, { ...client.chatsById.get(side.id)!, draft });
  client.windows.set("w1", { windowId: "w1", tab, chatId: side.id });
  await act(async () => render(<Sidebar client={client} windowId="w1" />, root));
  await settle();
  await act(async () => client.emit({ type: "run.started", chatId: side.id, runId: "r1", message: { id: "u1", role: "user", text: "Reply to Maya", time: new Date().toISOString(), context: tab } }));
  const ask = (over: Partial<Card> = {}) =>
    act(async () =>
      client.emit({ type: "run.approval", chatId: side.id, runId: "r1", card: { id: "p1", chatId: side.id, runId: "r1", title: "Send email to Maya", site: "mail.example", kind: "risky", body: "Thursday works.", editable: true, confirm: "Send email", danger: false, ...over } }),
    );
  return { client, side, ask };
}
const called = (client: ReturnType<typeof fakeClient>, name: string) => client.calls.filter((c) => c.name === name).map((c) => c.args);

test("an approval takes the composer's place, says so, and gives it back with focus once answered", async () => {
  const { client, side, ask } = await running();
  field().focus();
  await ask();
  expect(root.querySelector<HTMLElement>(".composer-block")!.hidden).toBe(true);
  expect(root.querySelector(".dock [role=status]")!.textContent).toBe("Perch needs your answer: Send email to Maya");
  // Focus goes to the sheet, never onto the button that sends.
  expect(document.activeElement).toBe(root.querySelector(".approve"));
  await press(named("Don’t send"));
  expect(called(client, "decide")).toEqual([["p1", false]]);
  await act(async () => client.emit({ type: "run.finished", chatId: side.id, runId: "r1", message: { id: "a1", role: "assistant", text: "Left as a draft.", time: new Date().toISOString() } }));
  await settle();
  expect(root.querySelector(".approve")).toBeNull();
  expect(root.querySelector<HTMLElement>(".composer-block")!.hidden).toBe(false);
  expect(document.activeElement).toBe(field());
});

test("the text can be changed before it goes out; unchanged text is not sent back, and empty text can't be sent", async () => {
  const { client, ask } = await running();
  await ask();
  const body = root.querySelector<HTMLTextAreaElement>("textarea.body")!;
  await type(body, "  ");
  expect((named("Send email") as HTMLButtonElement).disabled).toBe(true);
  await type(body, "Thursday at 4 works.");
  await press(named("Send email"));
  expect(called(client, "decide")).toEqual([["p1", true, "Thursday at 4 works."]]);
  await ask({ id: "p2" });
  await press(named("Send email"));
  expect(called(client, "decide").at(-1)).toEqual(["p2", true]);
  await ask({ id: "p3", editable: undefined });
  expect(root.querySelector("textarea.body")).toBeNull();
  expect(root.querySelector(".body")!.textContent).toBe("Thursday works.");
});

test("changed text is still there after the card was out of sight, and a step that clears a field can be allowed", async () => {
  const { client, side, ask } = await running();
  await ask({ id: "p7" });
  await type(root.querySelector<HTMLTextAreaElement>("textarea.body")!, "Thursday at 5.");
  await act(async () => render(null, root));
  const chat = client.chatsById.get(side.id)!;
  await act(async () => render(<Sidebar client={client} windowId="w1" />, root));
  await settle();
  await act(async () => client.emit({ type: "run.started", chatId: chat.id, runId: "r1", message: { id: "u1", role: "user", text: "Reply to Maya", time: new Date().toISOString() } }));
  await ask({ id: "p7" });
  expect(root.querySelector<HTMLTextAreaElement>("textarea.body")!.value).toBe("Thursday at 5.");
  await ask({ id: "p8", body: "" });
  expect((named("Send email") as HTMLButtonElement).disabled).toBe(false);
});

test("someone typing keeps their composer when an approval arrives, and Enter replaces the step instead of queueing", async () => {
  const { client, ask } = await running("Ask for 4 instead");
  await ask();
  expect(root.querySelector<HTMLElement>(".composer-block")!.hidden).toBe(false);
  await enter(field());
  const sent = called(client, "send")[0]!;
  expect(sent[1]).toBe("Ask for 4 instead");
  expect(JSON.stringify(sent)).toContain("steer");
  expect(called(client, "decide")).toEqual([]);
});

test("Reply instead brings the composer back beside the sheet, and Stop task stays in reach", async () => {
  const { client, ask } = await running();
  await ask();
  await press(named("Stop task"));
  expect(called(client, "cancel")).toHaveLength(1);
  await press(named("Reply instead"));
  expect(root.querySelector<HTMLElement>(".composer-block")!.hidden).toBe(false);
  expect(root.querySelector(".approve")).not.toBeNull();
  expect(field().placeholder).toBe("Say what to do instead");
});

test("a card held for an outside agent offers only the answer, even with a draft waiting", async () => {
  const { ask } = await running("half a message");
  await ask({ runId: "held-1", editable: undefined, confirm: "Allow codex" });
  expect(named("Reply instead")).toBeUndefined();
  expect(named("Stop task")).toBeUndefined();
  expect(named("Don’t allow")).toBeDefined();
  expect(root.querySelector<HTMLElement>(".composer-block")!.hidden).toBe(true);
});

test("the other answer uses the action's own word", () => {
  expect(["Send message", "Pay $42.18", "Delete 3 files", "Sign in", "Type and press Enter", "Sender list", "Turn on"].map(declineLabel)).toEqual(["Don’t send", "Don’t pay", "Don’t delete", "Don’t sign in", "Don’t allow", "Don’t allow", "Don’t allow"]);
});

test("Watch shows the task's tab only when the task is on another site than this one", async () => {
  const { client, side } = await running();
  expect(root.querySelector(".work")!.textContent).toContain("Working on mail.example");
  expect(named("Watch")).toBeUndefined();
  await act(async () => client.emit({ type: "run.step", chatId: side.id, runId: "r1", label: "Open calendar", detail: "https://calendar.example/week" }));
  expect(root.querySelector(".work")!.textContent).toContain("Working on calendar.example");
  await press(named("Watch"));
  expect(called(client, "watch")).toEqual([[side.id]]);
  client.watch = async () => ({ shown: false });
  await press(named("Watch"));
  expect(root.querySelector(".note.error")!.textContent).toContain("no tab of its own");
});

test("the site a task is on is the last address a step opened, else the page it was sent from", () => {
  expect(workSite(["Read the page"], tab)).toBe("mail.example");
  expect(workSite([{ label: "Open", detail: "https://www.a.example/x" }, { label: "Read", detail: "log(1)" }], tab)).toBe("a.example");
  expect(workSite([], { ...tab, url: "chrome://newtab/" })).toBe("");
});

test("a new side chat offers tasks for the page and recent chats; one click sends, and the page can be left out", async () => {
  const client = fakeClient();
  await client.createChat();
  client.windows.set("w1", { windowId: "w1", tab, chatId: null });
  await act(async () => render(<Sidebar client={client} windowId="w1" />, root));
  await settle();
  expect(root.querySelectorAll(".start-page .recent")).toHaveLength(1);
  await press(root.querySelector('[aria-label="Stop using this page"]'));
  expect(root.querySelector(".page")!.textContent).toBe("Use this page");
  await type(field(), "What is 2 + 2?");
  // A suggestion would send in place of what is typed.
  expect(root.querySelector<HTMLButtonElement>(".starter")!.disabled).toBe(true);
  await enter(field());
  expect(JSON.stringify(called(client, "send")[0])).not.toContain("mail.example");
  expect(JSON.stringify(called(client, "send")[0])).toContain('"noPage":true');
  await act(async () => render(null, root));
  client.windows.set("w1", { windowId: "w1", tab, chatId: null });
  await act(async () => render(<Sidebar client={client} windowId="w1" />, root));
  await settle();
  await press(root.querySelector(".starter"));
  const sent = called(client, "send").at(-1)!;
  expect(sent[1]).toBe("Summarize this page");
  expect(JSON.stringify(sent)).toContain("mail.example");
});

test("a suggestion never brings back a page the user took out", async () => {
  const client = fakeClient();
  client.windows.set("w1", { windowId: "w1", tab, chatId: null });
  await act(async () => render(<Sidebar client={client} windowId="w1" />, root));
  await settle();
  await press(root.querySelector('[aria-label="Stop using this page"]'));
  expect(root.querySelector(".start-page")!.textContent).not.toContain("this page");
  await press(root.querySelector(".starter"));
  const sent = JSON.stringify(called(client, "send")[0]);
  expect(sent).not.toContain("mail.example");
  expect(sent).toContain('"noPage":true');
});

test("suggestions fit the page", () => {
  const first = (url: string) => starters({ ...tab, url })[0]!.title;
  expect(first("https://mail.google.com/mail/u/0")).toBe("Summarize my unread mail");
  expect(first("https://www.youtube.com/watch?v=1")).toBe("Summarize this video");
  expect(first("https://www.youtube.com/")).toBe("Summarize this page");
  expect(first("https://notmail.google.com.evil.example/")).toBe("Summarize this page");
  expect(starters(null)).toEqual(starters({ ...tab, url: "chrome://newtab/" }));
});

test("a private window's new chat says it isn't saved and lists no other chats", async () => {
  const client = fakeClient();
  await client.createChat();
  client.windows.set("w1", { windowId: "w1", tab: { ...tab, incognito: true }, chatId: null });
  await act(async () => render(<Sidebar client={client} windowId="w1" />, root));
  await settle();
  expect(root.querySelector(".start-page .note")!.textContent).toContain("private window");
  expect(root.querySelector(".recent")).toBeNull();
});

test("the full-page chat docks its approval the same way", async () => {
  const client = fakeClient();
  const chat = await client.createChat();
  await act(async () => render(<FullChat client={client} initialChat={chat.id} />, root));
  await settle();
  await act(async () => client.emit({ type: "run.started", chatId: chat.id, runId: "r1", message: { id: "u1", role: "user", text: "Go", time: new Date().toISOString() } }));
  await act(async () => client.emit({ type: "run.approval", chatId: chat.id, runId: "r1", card: { id: "p1", chatId: chat.id, runId: "r1", title: "Delete it", site: "a.example", kind: "risky", confirm: "Delete", danger: true } }));
  expect(root.querySelector(".thread .approve")).toBeNull();
  await press(root.querySelector(".dock .approve .primary"));
  expect(called(client, "decide")).toEqual([["p1", true]]);
});
