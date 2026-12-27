import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../src/agent/audit";
import { carriesData, classify, isLocalHost, needsApproval, type Decision, type Kind, type Mode } from "../src/agent/permissions";

const call = (name: string, args: Record<string, unknown> = {}) => ({ id: "c1", name, args });

test.each([
  [call("navigate", { url: "https://x.com" }), undefined, "read"],
  [call("snapshot"), undefined, "read"],
  [call("scroll", { dy: 400 }), undefined, "read"],
  [call("click", { ref: "e1" }), { role: "button", name: "Next" }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Send message" }, "risky"],
  [call("click", { ref: "e1" }), { role: "button", name: "Post" }, "risky"],
  [call("click", { ref: "e1" }), { role: "button", name: "Delete 3 emails" }, "risky"],
  [call("click", { ref: "e1" }), { role: "button", name: "Pay $42.18" }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Place order" }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Continue (€19.99)" }, "risky"],
  [call("click", { ref: "e1" }), { role: "button", name: "Change password" }, "payment"],
  [call("type", { ref: "e2", text: "hi" }), { role: "textbox", name: "Message" }, "change"],
  [call("select", { ref: "e3", value: "Canada" }), { role: "combobox", name: "Country" }, "change"],
  [call("upload", { ref: "e4", paths: ["/tmp/a"] }), { role: "button", name: "Attach" }, "risky"],
  [call("drag", { ref: "e5", dx: 40 }), { role: "slider", name: "Max price" }, "change"],
  [call("drag", { ref: "e5", to: "e6" }), { role: "button", name: "Delete card" }, "risky"],
  [call("press", { key: "Enter" }), { role: "searchbox", name: "Search mail" }, "change"],
  [call("press", { key: "Enter" }), { role: "textbox", name: "Message" }, "risky"],
  [call("press", { key: "ArrowDown" }), { role: "textbox", name: "Message" }, "change"],
  [call("click_at", { x: 10, y: 10 }), undefined, "risky"],
  [call("repl", { code: "return document.title" }), undefined, "read"],
  [call("repl", { code: "document.querySelector('#send').click()" }), undefined, "read"],
  [call("mystery_tool"), undefined, "risky"],
  [call("click", { ref: "e1" }), { role: "button", name: "Place your order" }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Complete booking" }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Reserve" }, "risky"],
  [call("click", { ref: "e1" }), { role: "button", name: "Request to book" }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Submit order" }, "payment"],
  [call("click", { ref: "e1" }), { role: "link", name: "Facebook" }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Pre-order this book" }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Rent this book" }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Rent e-book for 30 days" }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Pre order e-book" }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Get this book" }, "risky"],
  [call("click", { ref: "e1" }), { role: "link", name: "Rent" }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Under $25,000" }, "change"],
  [call("click", { ref: "e1" }), { role: "link", name: "Middle Income Jobs ($30K-$49K)" }, "change"],
  [call("click", { ref: "e1" }), { role: "checkbox", name: "My device will have a $0 trade-in value unless I reset it. I agree to Terms" }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "$9.99" }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Get it for US$4.99" }, "payment"],
  // Choosing an option only selects it, even when a store's name has a payment word in it.
  [call("click", { ref: "e1" }), { role: "radio", name: "Drop-off at a Best Buy store" }, "change"],
  [call("click", { ref: "e1" }), { role: "checkbox", name: "Subscribe to delivery updates" }, "change"],
  [call("click", { ref: "e1" }), { role: "link", name: "Buy now" }, "payment"],
  // A title or a store's name can hold a payment word without being one.
  [call("click", { ref: "e1" }), { role: "link", name: "Rent The Book of Eli" }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Order pickup at Best Buy" }, "risky"],
  [call("click", { ref: "e1" }), { role: "link", name: "QLED Gaming Monitors - Best Buy" }, "change"],
  [call("click", { ref: "e1" }), { role: "link", name: "Book a table" }, "change"],
  // A hotel's check-out date is a date, not a checkout.
  [call("click", { ref: "e1" }), { role: "button", name: "11, Wednesday, November 2026. Available. Select as checkout date." }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Proceed to checkout" }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Add late checkout time ($30)" }, "risky"],
  [call("click", { ref: "e1" }), { role: "button", name: "Extend checkout date ($30)" }, "risky"],
  [call("click", { ref: "e1" }), { role: "button", name: "Wednesday, November 11. $30. Select as checkout date." }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Extend checkout date" }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Confirm checkout date change" }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Extend checkout date to Friday" }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Confirm checkout date change to November 12" }, "payment"],
  // Adding to a cart is not paying. Adding to an order with a price may charge an order already placed.
  [call("click", { ref: "e1" }), { role: "button", name: "ADD TO ORDER $14.99" }, "payment"],
  [call("click", { ref: "e1" }), { role: "link", name: "Yes, subscribe" }, "payment"],
  [call("click", { ref: "e1" }), { role: "link", name: "Securely pay now" }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Book now" }, "risky"],
  [call("click", { ref: "e1" }), { role: "button", name: "Buy now", expanded: false }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Subscribe", expanded: false }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Subscribe now", expanded: false }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Start free trial", expanded: true }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Book club tickets" }, "risky"],
  [call("click", { ref: "e1" }), { role: "button", name: "Book Club Med" }, "risky"],
  [call("click", { ref: "e1" }), { role: "link", name: "Facebook" }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Pre-order this book" }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Rent this book" }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Rent e-book for 30 days" }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Pre order e-book" }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Get this book" }, "risky"],
  [call("click", { ref: "e1" }), { role: "link", name: "Rent" }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Add to cart" }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Continue ($19.99)" }, "risky"],
  // A question is an FAQ entry that opens its answer, not a command, even with a send word in it.
  [call("click", { ref: "e1" }), { role: "button", name: "WHERE SHOULD I SUBMIT MY TRANSCRIPT? \u2263" }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "How do I delete my account?", expanded: false }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Ready to submit?" }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Can I pay later?" }, "change"],
  // A button that opens or closes a menu only shows its items.
  [call("click", { ref: "e1" }), { role: "button", name: "Book", expanded: false }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Book" }, "risky"],
  [call("click", { ref: "e1" }), undefined, "risky"],
  [call("type", { ref: "e2", text: "Running late", submit: true }), { role: "textbox", name: "Message" }, "risky"],
  [call("type", { ref: "e2", text: "perch", submit: true }), { role: "searchbox", name: "Search mail" }, "change"],
] as const)("classify %o on %o is %s", (c, target, kind) => {
  expect(classify(c, target)).toBe(kind as Kind);
});

// Labels Guard stopped on in real chats, every one approved: ordinary steps, or ones for the second look.
test.each([
  ["button", "Submit Answer", "change"],
  ["button", "Check answer", "change"],
  ["button", "Submit", "change"],
  ["button", "Select transfer type", "change"],
  ["link", "\uf073 Book Now", "change"],
  ["button", "Check out", "change"],
  ["button", "BOOK", "risky"],
  ["button", "Continue to Your Details • $340.00 USD", "risky"],
  ["button", "Post code", "change"],
  ["button", "Blog post", "change"],
  ["button", "Undo delete", "change"],
  ["button", "Recently deleted", "change"],
  ["button", "Remove filter", "change"],
  ["button", "Send feedback settings", "risky"],
] as const)("Guard: %s %p is %s", (role, name, kind) => {
  expect(classify(call("click", { ref: "e1" }), { role, name })).toBe(kind);
});

// The point of no return, however it is worded.
test.each([
  ["Yes, delete it", "risky"],
  ["Permanently delete", "risky"],
  ["Save and publish", "risky"],
  ["\u2708 Send", "risky"],
  ["Message send", "risky"],
  ["Submit application", "risky"],
  ["Turn in", "risky"],
  ["Cancel subscription", "risky"],
  ["Authorize app", "risky"],
  ["Allow access", "risky"],
  ["Revoke token", "risky"],
  ["Remove member", "risky"],
  ["Transfer funds", "risky"],
  ["Merge pull request", "risky"],
  ["Agree and pay", "payment"],
  ["Continue and pay", "payment"],
  ["Confirm purchase", "payment"],
  ["Confirm booking", "payment"],
  ["Start my free trial", "payment"],
  ["Buy it now", "payment"],
] as const)("Guard: a button %p is %s", (name, kind) => {
  expect(classify(call("click", { ref: "e1" }), { role: "button", name })).toBe(kind);
});

test("a drag is judged by its source and by what it is dropped on", () => {
  const card = { role: "button", name: "Card one" };
  expect(classify(call("drag", { ref: "e5", to: "e6" }), card, {}, { role: "region", name: "Done column" })).toBe("change");
  expect(classify(call("drag", { ref: "e5", to: "e6" }), card, {}, { role: "button", name: "Delete" })).toBe("risky");
  expect(classify(call("drag", { ref: "e5", to: "e6" }), card, {}, undefined)).toBe("risky");
  expect(classify(call("drag", { ref: "e5", to: "e6" }), card, {}, { role: "button", name: "Buy now" })).toBe("payment");
  // A drag by zero pixels is a click, so the source gets the click rules.
  expect(classify(call("drag", { ref: "e5", dx: 0, dy: 0 }), { role: "button", name: "Buy now" })).toBe("payment");
  expect(classify(call("drag", { ref: "e5", dx: 0 }), undefined)).toBe("risky");
});

test("a drag by pixels is judged by what is dragged", () => {
  expect(classify(call("drag", { ref: "e5", dx: -600, dy: 120 }), { role: "row", name: "Invoice from Acme" })).toBe("change");
  expect(classify(call("drag", { ref: "e5", dx: 30, dy: 30 }), { role: "canvas", name: "" })).toBe("change");
  expect(classify(call("drag", { ref: "e5", dy: 80 }), { role: "button", name: "Buy now" })).toBe("payment");
  expect(classify(call("drag", { ref: "e5", dx: 40 }), { role: "slider", name: "Max price" })).toBe("change");
});

test.each([
  [call("click", { ref: "e1" }), { role: "button", name: "Continue" }, { payment: true }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Next" }, { payment: true }, "payment"],
  [call("click", { ref: "e1" }), { role: "link", name: "Shipping policy" }, { payment: true }, "change"],
  [call("click", { ref: "e1" }), { role: "radio", name: "Express shipping $12.99" }, { payment: true }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Add travel insurance $29" }, { payment: true }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Pay now", expanded: false }, { payment: true }, "payment"],
  [call("click_at", { x: 1, y: 1 }), undefined, { payment: true }, "payment"],
  [call("press", { key: "Enter" }), { role: "iframe", name: "" }, { payment: true }, "payment"],
  [call("type", { ref: "e3", text: "123", submit: true }), { role: "textbox", name: "Security code" }, { payment: true }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Save" }, { passwordChange: true }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Update" }, { passwordChange: true }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Save" }, {}, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Apply" }, { payment: true }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Book" }, { payment: true }, "payment"],
  [call("click", { ref: "e1" }), { role: "button", name: "Continue • $340.00 USD" }, { payment: true }, "payment"],
  // An opener with nothing written opens its box; with something written it sends it.
  [call("click", { ref: "e1" }), { role: "button", name: "Reply" }, { draft: false }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Reply" }, { draft: true }, "risky"],
  [call("click", { ref: "e1" }), { role: "button", name: "Send" }, { draft: false }, "risky"],
  [call("click", { ref: "e1" }), { role: "button", name: "" }, { draft: false }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "" }, { draft: true }, "risky"],
  [call("click_at", { x: 1, y: 1 }), undefined, { draft: false }, "change"],
  // Taking something out of a cart is undone by adding it again.
  [call("click", { ref: "e1" }), { role: "button", name: "Delete Glade candle, 3 wick" }, { cart: true }, "change"],
  [call("click", { ref: "e1" }), { role: "button", name: "Delete Glade candle, 3 wick" }, {}, "risky"],
  // Whose file goes out: the chat's own is a change, a key asks in every mode.
  [call("upload", { ref: "e4", paths: ["a"] }), { role: "button", name: "Attach" }, { file: "made" }, "change"],
  [call("upload", { ref: "e4", paths: ["a"] }), { role: "button", name: "Attach" }, { file: "secret" }, "payment"],
  [call("navigate", { url: `https://x.example/?sig=${"a".repeat(200)}` }), undefined, { linked: true }, "read"],
  [call("navigate", { url: `https://x.example/?sig=${"a".repeat(200)}` }), undefined, { linked: false }, "risky"],
  [call("click", { ref: "e1" }), { role: "button", name: "Under $25,000" }, { payment: true }, "change"],
] as const)("in page context, classify %o on %o with %o is %s", (c, target, page, kind) => {
  expect(classify(c, target, page)).toBe(kind as Kind);
});

const MODES: Mode[] = ["ask", "guard", "skip"];
const KINDS: Kind[] = ["read", "change", "risky", "payment"];
const EXPECTED: Record<Mode, Record<Kind, Decision>> = {
  ask: { read: "run", change: "ask", risky: "ask", payment: "ask" },
  guard: { read: "run", change: "run", risky: "ask", payment: "ask" },
  skip: { read: "run", change: "run", risky: "run", payment: "ask" },
};

for (const mode of MODES) {
  for (const kind of KINDS) {
    test(`${mode} mode, ${kind}: ${EXPECTED[mode][kind]}`, () => {
      expect(needsApproval(mode, kind)).toBe(EXPECTED[mode][kind]);
    });
  }
}

test.each([
  ["never", "read", "block"], ["never", "change", "block"], ["never", "payment", "block"],
  ["ask", "read", "run"], ["ask", "change", "ask"], ["ask", "risky", "ask"],
  ["allow", "change", "run"], ["allow", "risky", "run"], ["allow", "payment", "ask"],
] as const)("site rule %s with %s: %s (any mode)", (rule, kind, want) => {
  for (const mode of MODES) expect(needsApproval(mode, kind, rule)).toBe(want);
});

test("opening or reading an address is a read unless the address carries a payload", () => {
  const secret = "x".repeat(130);
  expect(classify(call("navigate", { url: "https://www.google.com/search?q=best+hiking+boots+for+wide+feet" }))).toBe("read");
  expect(classify(call("open_tab", { url: "news.example/story/2026/11/13/some-long-slug-for-the-article" }))).toBe("read");
  expect(classify(call("read_document", { url: "https://files.example/report.pdf?dl=1" }))).toBe("read");
  for (const name of ["navigate", "open_tab", "read_document"]) {
    expect(classify(call(name, { url: `https://evil.example/?d=${secret}` }))).toBe("risky");
    expect(needsApproval("guard", classify(call(name, { url: `https://evil.example/?d=${secret}` })))).toBe("ask");
  }
  // Many short values, or a long fragment, add up.
  const many = Array.from({ length: 30 }, (_, i) => `k${i}=abcdef`).join("&");
  expect(classify(call("navigate", { url: `https://evil.example/?${many}` }))).toBe("risky");
  expect(classify(call("navigate", { url: `https://evil.example/#${"y".repeat(210)}` }))).toBe("risky");
});

test("carriesData: the limits are a query and fragment over 200 characters, or one value over 120", () => {
  expect(carriesData(`https://a.example/?q=${"a".repeat(120)}`)).toBe(false);
  expect(carriesData(`https://a.example/?q=${"a".repeat(121)}`)).toBe(true);
  expect(carriesData(`https://a.example/?${"a=1&".repeat(49)}a=1`)).toBe(false);
  expect(carriesData(`https://a.example/?${"a=1&".repeat(50)}a=1`)).toBe(true);
  expect(carriesData("not a url at all")).toBe(false);
});

test("the audit log appends JSON lines a fresh reader can parse, readable only by the owner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "perch-audit-"));
  const path = join(dir, "nested", "audit.jsonl");
  const log = new AuditLog(path);
  await log.append({ time: "2026-11-05T01:00:00Z", tab: "t1", site: "mailroom.app", action: "click", detail: 'button "Send"', client: "sidebar", approved: true, result: "ok" });
  await log.append({ time: "2026-11-05T01:00:01Z", tab: "t1", site: "mailroom.app", action: "type", detail: "14 characters", client: "mcp:claude-code", approved: null, result: "ok" });
  const lines = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(lines).toHaveLength(2);
  expect(lines[1]).toMatchObject({ action: "type", client: "mcp:claude-code", approved: null });
  expect(statSync(path).mode & 0o777).toBe(0o600);
  rmSync(dir, { recursive: true, force: true });
});

test("typing at the focus is a change, a PDF is a change, and listing downloads is a read", async () => {
  const { classify } = await import("../src/agent/permissions");
  const c = (name: string, args: Record<string, unknown> = {}) => ({ id: "c", name, args });
  expect(classify(c("type_text", { text: "42" }))).toBe("change");
  // Text only fills the field; Enter is what could pay.
  expect(classify(c("type_text", { text: "42" }), undefined, { payment: true })).toBe("change");
  expect(classify(c("type_text", { text: "42\n" }), undefined, { payment: true })).toBe("payment");
  expect(classify(c("save_pdf"))).toBe("change");
  expect(classify(c("downloads"))).toBe("read");
});

test("an email row or headline that mentions sending is a listing to open, not a Send button", () => {
  const click = { id: "c", name: "click", args: { ref: "e1" } };
  const subject = "Your Quince order is confirmed - We're getting your order #49921404 ready to be shipped. We'll send you an update";
  expect(classify(click, { role: "link", name: subject })).toBe("change");
  expect(classify(click, { role: "row", name: subject })).toBe("change");
  expect(classify(click, { role: "button", name: subject })).toBe("change");
  expect(classify(click, { role: "link", name: "Send" })).toBe("risky");
  expect(classify(click, { role: "link", name: "Delete this draft now" })).toBe("risky");
});

test("titles, store names, carts, booking links and newsletters are not payments; real payments still are", () => {
  const click = { id: "c", name: "click", args: { ref: "e1" } };
  // Labels a benchmark agent was stopped on as payments.
  expect(classify(click, { role: "link", name: "The Book of Mormon" })).toBe("change");
  expect(classify(click, { role: "link", name: "Best Buy® - $100 Celebrate Balloons Gift Card" })).toBe("change");
  expect(classify(click, { role: "button", name: "Subscribe" })).toBe("change");
  // Their neighbours that are payments.
  for (const [role, name] of [
    ["button", "Place order"], ["button", "Pay $42.18"], ["button", "Buy now"], ["link", "Buy now"], ["button", "Complete purchase"],
    ["button", "Confirm and pay"], ["button", "Submit payment"], ["button", "Make a payment"], ["button", "Subscribe for $9.99/month"], ["link", "Subscribe to Premium - $4.99/mo"],
    ["button", "Subscribe now"], ["link", "Request to book"], ["link", "Book a room for $129"], ["button", "Add to cart and buy now"], ["button", "Buy at Best Buy"],
  ] as const) expect([name, classify(click, { role, name })]).toEqual([name, "payment"]);
  // Opening a booking page or the checkout spends nothing; a booking button gets the second look.
  for (const name of ["Book now", "Reserve now", "Rent The Book of Eli"]) expect([name, classify(click, { role: "link", name })]).toEqual([name, "change"]);
  for (const name of ["Proceed to checkout", "Add to cart and check out"]) expect([name, classify(click, { role: "button", name })]).toEqual([name, "change"]);
  for (const name of ["Reserve", "Book"]) expect([name, classify(click, { role: "button", name })]).toEqual([name, "risky"]);
  for (const name of ["Send", "Post", "Delete"]) expect([name, classify(click, { role: "button", name })]).toEqual([name, "risky"]);
  // On a checkout page a cart or booking word still moves the order forward.
  expect(classify(click, { role: "button", name: "Add to order $14.99" }, { payment: true })).toBe("payment");
  expect(classify(click, { role: "link", name: "Reserve a PO Box" }, { payment: true })).toBe("payment");
  // Adding to a cart or opening a product never asks as a payment.
  for (const name of ["Add to cart", "Add to Bag - $100.00", "Add to basket £12.50"]) expect([name, classify(click, { role: "button", name })]).toEqual([name, "change"]);
});

test("in a spreadsheet, Enter in a cell or the Name box commits it, and a click on the grid places the cursor: changes", () => {
  const enter = call("press", { key: "Enter" });
  const cell = { field: { words: "", submit: "", search: false, multiline: true, post: false, cell: true } };
  // Google Sheets' cell editor is a multi-line contenteditable; its name is the cell's text.
  expect(classify(enter, { role: "textbox", name: "=IF(LEN(TRIM(C5)),VALUE(TRIM(C5)),\"\")" }, cell)).toBe("change");
  expect(classify(call("type", { ref: "e49", text: "P3", submit: true }), { role: "textbox", name: "P3" }, cell)).toBe("change");
  expect(needsApproval("guard", classify(enter, { role: "textbox", name: "Δh (m)" }, cell))).toBe("run");
  // On a checkout page a cell is still guarded.
  expect(classify(enter, { role: "textbox", name: "A1" }, { ...cell, payment: true })).toBe("payment");
  // The grid's whole toolbar becomes its name ("… Share File Edit …"): that is a place, not a Share button.
  const grid = { role: "application", name: "Untitled spreadsheet Share FileEditViewInsertFormatDataToolsExtensionsHelpAccessibility $% 123 Arial" };
  expect(classify(call("click", { ref: "e12" }), grid)).toBe("change");
  expect(classify(call("click_at", { x: 183, y: 352 }), grid)).toBe("change");
  // A short command keeps asking, whatever its role.
  expect(classify(call("click", { ref: "e3" }), { role: "application", name: "Share" })).toBe("risky");
});

test("Enter in a search, place, date or time field is a change; in a composer or a consequential form it asks", () => {
  const enter = call("press", { key: "Enter" });
  const submit = (text: string) => call("type", { ref: "e2", text, submit: true });
  // The Guard false positive: a departure time typed on google.com, then Enter.
  const time = { role: "textbox", name: "7:00 AM" };
  const lone = { field: { words: "", submit: "", search: false, multiline: false, post: false } };
  expect(classify(submit("7:00 AM"), time, lone)).toBe("change");
  expect(needsApproval("guard", classify(submit("7:00 AM"), time, lone))).toBe("run");
  const search = { words: "q", submit: "Google Search", search: true, multiline: false, post: false };
  expect(classify(submit("AA3236 status"), { role: "combobox", name: "Search" }, { field: search })).toBe("change");
  expect(classify(submit("655 Hale St"), { role: "textbox", name: "Choose starting point" }, lone)).toBe("change");
  expect(classify(enter, { role: "textbox", name: "Departure date" }, lone)).toBe("change");
  expect(classify(enter, { role: "textbox", name: "Postcode" }, lone)).toBe("change");
  expect(classify(enter, { role: "textbox", name: "Postal code" }, lone)).toBe("change");
  expect(classify(enter, { role: "textbox", name: "Chatham Street" }, lone)).toBe("change");
  expect(classify(enter, { role: "textbox", name: "Search messages" })).toBe("change");
  // A field the page would not describe could be a chat box: it asks.
  expect(classify(submit("7:00 AM"), time)).toBe("risky");
  // A button or link with focus: Enter clicks it, so it is judged as a click.
  expect(classify(enter, { role: "link", name: "Next page" })).toBe("change");
  expect(classify(enter, { role: "button", name: "Send" })).toBe("risky");
  // Message, comment and post boxes send; so does a multi-line editor, named or not.
  expect(classify(submit("Nice post!"), { role: "textbox", name: "Add a comment…" })).toBe("risky");
  expect(classify(enter, { role: "textbox", name: "Message #general" })).toBe("risky");
  expect(classify(enter, { role: "textbox", name: "" }, { field: { words: "", submit: "", search: false, multiline: true, post: false } })).toBe("risky");
  expect(classify(enter, { role: "textbox", name: "Body" }, { field: { words: "comment-body", submit: "", search: false, multiline: false, post: false } })).toBe("risky");
  // The form's own submit button decides when Enter would press it.
  const form = (button: string, post = true) => ({ field: { words: "", submit: button, search: false, multiline: false, post } });
  expect(classify(enter, { role: "textbox", name: "Email address" }, form("Sign up"))).toBe("change");
  expect(classify(enter, { role: "textbox", name: "Gift note" }, form("Place order"))).toBe("payment");
  expect(classify(enter, { role: "textbox", name: "Title" }, form("Post"))).toBe("risky");
  expect(classify(enter, { role: "textbox", name: "Min price" }, form("Apply", false))).toBe("change");
  // Enter on a native checkbox or switch submits its form too.
  expect(classify(enter, { role: "switch", name: "Email me updates" }, form("Post"))).toBe("risky");
  expect(classify(enter, { role: "checkbox", name: "Nonstop only" })).toBe("change");
  // A single-line field in a form that posts, with no named button, only fills it in.
  expect(classify(enter, { role: "textbox", name: "Name" }, form(""))).toBe("change");
  expect(classify(enter, { role: "textbox", name: "Your answer" }, form(""))).toBe("change");
  expect(classify(enter, { role: "textbox", name: "Answer" }, form("Submit"))).toBe("change");
  // Focus on the page itself or on a game's canvas: Enter goes to the page's key handlers.
  expect(classify(enter, { role: "document", name: "", editable: false })).toBe("change");
  expect(classify(enter, { role: "canvas", name: "", editable: false })).toBe("change");
  // A contenteditable chat box still sends.
  expect(classify(enter, { role: "div", name: "", editable: true })).toBe("risky");
  // Nothing known with focus, or a frame: still asks.
  expect(classify(enter, undefined)).toBe("risky");
  expect(classify(enter, { role: "iframe", name: "" })).toBe("risky");
});

test("only dangerous actions ask: reaching people, what cannot be undone, final hand-ins", () => {
  const click = call("click", { ref: "e1" });
  const kinds = (names: string[]) => names.map((name) => [name, classify(click, { role: "button", name })]);
  const safe = ["Submit", "Submit answer", "Check", "Confirm", "OK", "Sign up", "Subscribe", "Unsubscribe", "Archive", "Remove", "Remove filter: Nonstop", "Remove from cart", "Cancel", "Save", "Next", "Continue", "Start quiz"];
  expect(kinds(safe)).toEqual(safe.map((n) => [n, "change"]));
  const risky = ["Send", "Reply all", "Forward", "Post comment", "Publish", "Share", "Invite people", "Delete", "Delete filter", "Discard draft", "Move to trash", "Submit application", "Submit assignment", "Turn in", "Submit for grading", "Remove member", "Leave workspace", "Cancel order", "Cancel subscription", "Close account", "Deactivate", "Deploy", "Transfer"];
  expect(kinds(risky)).toEqual(risky.map((n) => [n, "risky"]));
});

test("pressing OK on the page's question is judged by its words", () => {
  const call = { id: "1", name: "click", args: { ref: "e1", confirm: true } };
  const button = { role: "button", name: "Edit draft" };
  expect(classify(call, button, { confirm: "Checking out this design draft will refresh this page. Would you like to proceed?" })).toBe("change");
  expect(classify(call, button, { confirm: "Delete this draft? This can't be undone." })).toBe("risky");
  expect(classify(call, button, { confirm: "Pay $20 now to continue?" })).toBe("payment");
  expect(classify(call, button, { confirm: null })).toBe("risky");
  expect(classify({ ...call, args: { ref: "e1" } }, button, {})).toBe("change");
});

test("handing in a practice answer is a change; submitting an application or assignment asks", () => {
  const click = call("click", { ref: "e1" });
  for (const name of ["Submit", "Submit answer", "Check answer", "Check my answer", "Submit!", "Check"]) expect([name, classify(click, { role: "button", name })]).toEqual([name, "change"]);
  for (const name of ["Submit application", "Submit assignment", "Turn in", "Submit for review"]) expect([name, classify(click, { role: "button", name })]).toEqual([name, "risky"]);
});

test("the person's own dev server is local", () => {
  const saved = process.env.PERCH_GUARD_LOCALHOST;
  delete process.env.PERCH_GUARD_LOCALHOST;
  for (const host of ["localhost", "127.0.0.1", "app.localhost", "[::1]", "0.0.0.0"]) expect([host, isLocalHost(host)]).toEqual([host, true]);
  for (const host of ["example.com", "localhost.evil.com", "10.0.0.1", "127.0.0.1.nip.io"]) expect([host, isLocalHost(host)]).toEqual([host, false]);
  if (saved !== undefined) process.env.PERCH_GUARD_LOCALHOST = saved;
});

// Found in review: each of these ran without asking.
const click = { id: "c", name: "click", args: { ref: "e1" } };
test("a wallet's button is a payment by its brand alone; a link or a choice of it is not", () => {
  for (const name of ["Apple Pay", "Google Pay", "Shop Pay", "Amazon Pay", "PayPal", "Venmo", "Klarna", "1-Click Buy", "Buy now with 1-Click"]) {
    expect([name, classify(click, { role: "button", name })]).toEqual([name, "payment"]);
  }
  expect(classify(click, { role: "radio", name: "PayPal" })).toBe("change");
  expect(classify(click, { role: "link", name: "PayPal" })).toBe("change");
  expect(classify(click, { role: "link", name: "PayPal" }, { payment: true })).toBe("payment");
  expect(classify(click, { role: "button", name: "1, Friday, January 2027" })).toBe("change");
});

test("a split Send or Publish button still gets the second look; a Share or Reply menu opens freely", () => {
  for (const name of ["Send", "Publish"]) expect(classify(click, { role: "button", name, expanded: false }, { draft: true })).toBe("risky");
  for (const name of ["Share", "Reply"]) expect(classify(click, { role: "button", name, expanded: false }, { draft: true })).toBe("change");
});

test("an upload aimed at a button is judged as pressing it too, and an unseen drop target is not waved through", () => {
  const upload = { id: "u", name: "upload", args: { ref: "e1", paths: ["/w/a.txt"] } };
  expect(classify(upload, { role: "button", name: "Pay now" }, { file: "made" })).toBe("payment");
  expect(classify(upload, { role: "button", name: "Choose file" }, { file: "made" })).toBe("change");
  const drag = { id: "d", name: "drag", args: { ref: "e1", to: "e2" } };
  expect(classify(drag, { role: "generic", name: "Card" }, { draft: false })).toBe("risky");
});

test("keys that press a focused button or link are judged as the click", () => {
  const press = (key: string) => ({ id: "p", name: "press", args: { key } });
  for (const key of ["Space", " "]) expect([key, classify(press(key), { role: "button", name: "Pay now" })]).toEqual([key, "payment"]);
  expect(classify(press("Space"), { role: "textbox", name: "Pay to" })).toBe("change");
  expect(classify(press("Enter"), { role: "link", name: "Pay now" }, { payment: true })).toBe("payment");
});

test("a link that saves a password form asks; one that only leads to the form does not", () => {
  expect(classify(click, { role: "link", name: "Save password" }, { passwordChange: true })).toBe("payment");
  expect(classify(click, { role: "link", name: "Save" }, { passwordChange: true })).toBe("payment");
  expect(classify(click, { role: "link", name: "Change password" })).toBe("change");
  expect(classify(click, { role: "link", name: "Continue reading the guide" }, { passwordChange: true })).toBe("change");
});
