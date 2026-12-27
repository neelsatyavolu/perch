import { expect, test } from "bun:test";
import { History } from "../src/agent/history";
import type { Message } from "../src/models/types";

const page = (n: number, size = 1000): Message => ({ role: "tool", callId: `c${n}`, name: "snapshot", content: `Page: Shop (https://shop.example/${n})\n${"x".repeat(size)}` });
const turn = (n: number): Message => ({ role: "assistant", text: "", toolCalls: [{ id: `c${n}`, name: "snapshot", args: {} }], reasoning: { from: "m", items: [{ type: "thinking", signature: `s${n}` }] } });
const first: Message = { role: "user", text: "Buy socks" };

test("old pages stay until they add up, then all go at once and the history grows again from there", () => {
  const history = new History([first], { short: false, limit: 3500 });
  const sent: Message[][] = [];
  for (let n = 0; n < 8; n++) {
    history.add(turn(n));
    history.add(page(n));
    sent.push(history.messages());
  }
  const grew = sent.slice(1).map((now, i) => JSON.stringify(now.slice(0, sent[i]!.length)) === JSON.stringify(sent[i]));
  // One clean-up every few steps, not one at every step.
  expect(grew.filter((g) => !g).length).toBe(1);
  const cleaned = sent[grew.indexOf(false) + 1]!;
  expect(cleaned.filter((m) => m.role === "tool" && m.content.startsWith("[older page snapshot of https://shop.example/"))).toHaveLength(cleaned.filter((m) => m.role === "tool").length - 1);
  // Reasoning written before the change would be refused.
  expect(cleaned.some((m) => m.role === "assistant" && m.reasoning)).toBe(false);
  expect(sent.at(-1)!.some((m) => m.role === "assistant" && m.reasoning)).toBe(true);
});

test("old screenshots count too, and the newest one always stays", () => {
  const history = new History([first], { short: false });
  for (let n = 0; n < 14; n++) history.add({ role: "tool", callId: `c${n}`, name: "screenshot", content: "Screenshot", image: `img${n}` });
  const kept = history.messages().filter((m) => m.role === "tool" && m.image);
  expect(kept).toHaveLength(1);
  expect(kept[0]).toMatchObject({ image: "img13" });
});

test("a model with little room gets the newest page only", () => {
  const history = new History([first, page(1), page(2)], { short: true });
  expect(history.messages().filter((m) => m.role === "tool" && m.content.includes("xxx"))).toHaveLength(1);
});

test("several pages in one result shrink once, and stay shrunk", () => {
  const batch: Message = { role: "tool", callId: "b", name: "batch", content: "Action 1 (snapshot):\nPage: Shop (https://shop.example/a)\nxxx\nAction 2 (snapshot):\nPage: Shop (https://shop.example/b)\nxxx" };
  const history = new History([first, batch, page(1)], { short: true });
  const once = history.messages();
  expect(once[1]).toMatchObject({ content: "Action 1 (snapshot):\n[older page snapshot of https://shop.example/a, 6 lines]" });
  expect(history.messages()).toEqual(once);
});
