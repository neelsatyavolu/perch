/** Things the agent can do to a page. Every action reports success or a plain error; none throws. */

import { existsSync } from "node:fs";
import type { Tab } from "../browser/tab";
import { parseKey } from "./keys";
import { call, callForObject, describe, DESCRIBE, type Described, liveNode, type Node } from "./node";
import { aim, clickAtPoint, clickHiddenEditor, clickHiddenTarget, mouse, type Point, SCRIPT_CLICK, scrollToCentre, toggleHiddenControl } from "./pointing";
import { wheelScroll } from "./scrolling";
import { selectFromListbox } from "./listbox";
import { setSlider } from "./slider";
import { drag as dragTo, type DragTarget } from "./drag";
import type { RefTable } from "./refs";
import { hasSecretOptions, IS_SECRET_JS, isSecretField, rememberedSecrets, secretKey } from "./secrets";
import { ANNOUNCES_SUGGESTIONS, suggestionNote, typeKeys, VISIBLE_SUGGESTIONS } from "./typing";

export type ActionResult = { ok: true; note: string } | { ok: false; error: string };

const ok = (note: string): ActionResult => ({ ok: true, note });
const fail = (error: string): ActionResult => ({ ok: false, error });

async function attempt(work: () => Promise<ActionResult>): Promise<ActionResult> {
  try {
    return await work();
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

/** Role and name of the element behind a ref, read live from the page. */
export async function describeRef(tab: Tab, refs: RefTable, ref: string): Promise<Described | undefined> {
  try {
    return await call<Described>(tab, await liveNode(tab, refs, ref), DESCRIBE);
  } catch {
    return undefined;
  }
}

export function click(tab: Tab, refs: RefTable, ref: string): Promise<ActionResult> {
  return attempt(async () => {
    const node = await liveNode(tab, refs, ref);
    const info = await call<{ label: { role: string; name: string }; disabled?: true; options?: string[]; picker?: boolean }>(tab, node, CLICK_INFO);
    const label = info.label.name ? `${info.label.role} "${info.label.name}"` : info.label.role;
    if (info.disabled) return fail(disabled(label));
    if (info.options) return fail(`${label} is a dropdown; use select with one of its options: ${await optionList(tab, node, info.options)}`);
    if (!info.picker) return clickNode(tab, node, label);
    const { result, picker } = await keepingFilePickerClosed(tab, () => clickNode(tab, node, label));
    if (!picker || !result.ok) return result;
    return ok(`${result.note}; it opened a file picker, which Perch kept closed: to attach files, use upload with ${ref}`);
  });
}

async function clickNode(tab: Tab, node: Node, label: string): Promise<ActionResult> {
  let point: Point;
  try {
    point = await aim(tab, node);
  } catch (error) {
    if (await toggleHiddenControl(tab, node, error)) return ok(`clicked ${label}${await checkedState(tab, node)}`);
    if (await clickHiddenTarget(tab, node, error)) return ok(`clicked ${label} ${SCRIPT_CLICK}`);
    if (await clickHiddenEditor(tab, node, error)) return ok(`clicked the editor ${label} types into`);
    throw error;
  }
  await clickAtPoint(tab, point);
  return ok(`clicked ${label}`);
}

/** How long after a click a page's script may still open a file picker (exits early as soon as one opens). */
const PICKER_GRACE_MS = 25;

/**
 * Runs a click with the browser's file picker held back. The picker is a window of its own that
 * the agent can neither see nor use, and it would wait there for the user; upload sets files
 * directly instead. Only the click is covered, so the user's own clicks in the tab still open it.
 */
async function keepingFilePickerClosed(tab: Tab, work: () => Promise<ActionResult>): Promise<{ result: ActionResult; picker: boolean }> {
  let picker = false;
  let opened!: () => void;
  const fired = new Promise<void>((r) => (opened = r));
  const off = tab.conn.on("Page.fileChooserOpened", (_p, sid) => {
    if (sid === tab.session) {
      picker = true;
      opened();
    }
  });
  const intercepting = await tab.send("Page.setInterceptFileChooserDialog", { enabled: true }).then(() => true, () => false);
  try {
    const result = await work();
    if (intercepting && !picker) await Promise.race([fired, Bun.sleep(PICKER_GRACE_MS)]);
    return { result, picker };
  } finally {
    off();
    if (intercepting) await tab.send("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => undefined);
  }
}

const disabled = (label: string) => `${label} is disabled; the page enables it once it has what it needs (fill the required fields or make the choices before it)`;

/**
 * Element label, click refusals, and whether the control could plausibly open a file picker — all
 * in one CDP call. Plain links, checkboxes, radios, text inputs, tabs and options never open a
 * file picker, so clicking them skips the interceptor round-trips and grace wait.
 */
const CLICK_INFO = `function () {
  const describe = ${DESCRIBE};
  const label = describe.call(this);
  const el = this.nodeType === 1 ? this : this.parentElement;
  if (!el) return { label, picker: false };
  if (el.matches(':disabled')) return { label, disabled: true };
  if (el.tagName === 'SELECT' && !el.multiple && el.size <= 1) {
    return { label, options: [...el.options].map((o) => o.label.trim() + (o.disabled ? ' (disabled)' : '')) };
  }
  const tag = el.tagName;
  const type = (el.getAttribute('type') || '').toLowerCase();
  const role = (el.getAttribute('role') || '').toLowerCase();
  const href = tag === 'A' ? (el.getAttribute('href') || '').trim() : '';
  const navLink = tag === 'A' && href !== '' && href !== '#' && !/^javascript:/i.test(href);
  const nonPickerInput = tag === 'INPUT' && type !== 'file' && type !== 'button' && type !== 'submit' && type !== 'image';
  const nonPickerRole = /^(checkbox|radio|switch|tab|option|textbox|searchbox|spinbutton|slider|menuitemcheckbox|menuitemradio)$/.test(role);
  const picker = !navLink && !nonPickerInput && !nonPickerRole && tag !== 'TEXTAREA' && tag !== 'OPTION' && tag !== 'SUMMARY';
  return { label, picker };
}`;

/** Whether a dropdown's choices are secret themselves (saved cards), now or when it was last seen. */
async function hidesOptions(tab: Tab, node: Node): Promise<boolean> {
  const attrs = { autocomplete: await call<string>(tab, node, "function () { return this.getAttribute('autocomplete') || ''; }") };
  return hasSecretOptions(attrs) || (!isSecretField(attrs) && rememberedSecrets(tab).has(secretKey(node.backendNodeId, node.session)));
}

/** A dropdown's choices for an error message, unless they are secret. */
async function optionList(tab: Tab, node: Node, options: string[] = []): Promise<string> {
  return (await hidesOptions(tab, node)) ? "(hidden: they hold card or password details)" : options.join(", ");
}

async function checkedState(tab: Tab, node: Node): Promise<string> {
  const checked = await call<boolean>(tab, node, "function () { return this.checked; }").catch(() => undefined);
  return checked === undefined ? "" : checked ? " (now checked)" : " (now not checked)";
}

/** Drags an element onto another element, or by an offset in pixels. */
export function drag(tab: Tab, refs: RefTable, ref: string, to: DragTarget): Promise<ActionResult> {
  return attempt(async () => ok(await dragTo(tab, refs, ref, to)));
}

export function hover(tab: Tab, refs: RefTable, ref: string): Promise<ActionResult> {
  return attempt(async () => {
    const node = await liveNode(tab, refs, ref);
    await mouse(tab, "mouseMoved", await aim(tab, node, { hitTest: false }));
    return ok(`hovered ${await describe(tab, node)}`);
  });
}

/** Replaces the field's contents with text, as a person selecting all and typing would. */
export function type(tab: Tab, refs: RefTable, ref: string, text: string, opts: { submit?: boolean; skipSuggestions?: boolean } = {}): Promise<ActionResult> {
  return attempt(async () => {
    const chosen = await liveNode(tab, refs, ref);
    let node = chosen;
    let info = await call<{ state: "text" | "readonly" | "disabled" | "none"; direct: boolean; rich: boolean; watch: boolean; announced: boolean; slider: boolean; special: boolean; plain: boolean }>(tab, chosen, FIELD_INFO);
    if (info.slider) {
      const slider = await setSlider(tab, chosen, text);
      if (slider) return slider;
    }
    if (!info.direct && !info.special) {
      node = await innerField(tab, chosen);
      if (node !== chosen) info = await call(tab, node, FIELD_INFO);
    }
    if (info.special) {
      const special = await setSpecialInput(tab, node, text);
      if (special) return special;
    }
    // Typing at a link or a button would send the keys to whatever has focus, where a page's own
    // keyboard shortcuts could act; only something that takes text gets them.
    if (info.state === "readonly") return openPickerOf(tab, node, await describe(tab, chosen));
    if (info.state !== "text") return fail(notTypable(await describe(tab, chosen), info.state));
    if (node.owner !== undefined) await tab.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: node.owner }).catch(() => undefined);
    // Fuse scroll + focus + select into one CDP roundtrip for direct inputs; fall back to DOM.focus for custom roles.
    const focused = await call<boolean>(
      tab,
      node,
      "function () { if (typeof this.scrollIntoViewIfNeeded === 'function') this.scrollIntoViewIfNeeded(true); else this.scrollIntoView({ block: 'center', inline: 'nearest' }); if (typeof this.focus === 'function') this.focus(); if (typeof this.select === 'function') this.select(); else if (this.isContentEditable) document.execCommand('selectAll'); return document.activeElement === this || (this.getRootNode && this.getRootNode().activeElement === this); }",
    ).catch(() => false);
    if (!focused) {
      await tab.sendIn(node.session, "DOM.scrollIntoViewIfNeeded", { objectId: node.objectId }).catch(() => undefined);
      await tab.sendIn(node.session, "DOM.focus", { objectId: node.objectId });
      await call(tab, node, "function () { if (typeof this.select === 'function') this.select(); else if (this.isContentEditable) document.execCommand('selectAll'); }");
    }
    const watch = !opts.submit && text !== "" && info.watch && !(opts.skipSuggestions && !info.announced);
    const suggestions = () => call<string[]>(tab, node, VISIBLE_SUGGESTIONS);
    const before = watch ? await suggestions() : [];
    const typedAt = Date.now();
    // Plain fields without suggestion widgets insert the prefix in one CDP call + dispatch the final key,
    // firing full input/change/key events while cutting 15-character typing from 30 CDP roundtrips to 3.
    const fast = !info.rich && !info.announced && (Boolean(opts.skipSuggestions) || (info.plain && text.length > 1));
    if (text) await typeKeys(tab, text, { rich: info.rich, fast });
    else await press(tab, "Delete");
    if (opts.submit) await press(tab, "Enter");
    // What the field shows is checked before suggestions are waited for, which can take a second.
    const shown = opts.submit || !text ? "" : await shownNote(tab, node, text);
    const note = watch ? await suggestionNote(suggestions, before, info.announced, () => tab.loadingSince(typedAt)) : "";
    return ok(`typed ${text.length} characters${opts.submit ? " and pressed Enter" : ""}${shown}${note}`);
  });
}

const NOT_TEXT_INPUTS = "['button', 'submit', 'reset', 'checkbox', 'radio', 'image', 'hidden', 'file', 'color', 'range']";
const SPECIAL_INPUTS = "['date', 'time', 'datetime-local', 'month', 'week', 'color']";

/** Field state, editor kind, slider/special checks, and suggestion hints in a single CDP call. */
const FIELD_INFO = `function () {
  const t = this.tagName === 'INPUT' ? (this.type || 'text').toLowerCase() : '';
  const role = this.getAttribute ? (this.getAttribute('role') || '') : '';
  const slider = (this.tagName === 'INPUT' && t === 'range') || role === 'slider';
  const special = this.tagName === 'INPUT' && ${SPECIAL_INPUTS}.includes(t);
  const field = this.isContentEditable || this.tagName === 'TEXTAREA' || (this.tagName === 'INPUT' && !${NOT_TEXT_INPUTS}.includes(t));
  const state = !field
    ? (['textbox', 'searchbox', 'combobox', 'spinbutton'].includes(role) ? 'text' : 'none')
    : this.isContentEditable ? 'text' : this.disabled ? 'disabled' : this.readOnly ? 'readonly' : 'text';
  const rich = Boolean(this.isContentEditable);
  const watch = !(t === 'password' || t === 'number' || (this.tagName === 'TEXTAREA' && !role && !this.getAttribute('aria-autocomplete')));
  const announced = (${ANNOUNCES_SUGGESTIONS}).call(this);
  const doc = this.ownerDocument || document;
  const rect = this.getBoundingClientRect ? this.getBoundingClientRect() : { width: 0, height: 0 };
  const plain = !rich && !announced && (this.tagName === 'INPUT' || this.tagName === 'TEXTAREA') && rect.width > 2 && rect.height > 2 && role !== 'combobox' && role !== 'listbox' && !this.onkeydown && !this.onkeyup && !doc.querySelector('[role=listbox]');
  return { state, direct: field, rich, watch, announced, slider, special, plain };
}`;

/** Custom date pickers and dropdowns often draw a read-only field that opens a panel when clicked: a person would click it, so Perch does. */
async function openPickerOf(tab: Tab, node: Node, label: string): Promise<ActionResult> {
  const clicked = await clickNode(tab, node, label);
  // Still an error, so a batch does not go on to submit a form without the value.
  return clicked.ok ? fail(`${label} is read-only, so nothing was typed. Perch clicked it to open its picker: choose from what appears`) : clicked;
}

function notTypable(label: string, state: "disabled" | "none"): string {
  if (state === "disabled") return disabled(label);
  return `${label} isn't a text field; type into a field, or click this instead`;
}

/**
 * The text field that belongs to the element the agent chose, when that element is not one
 * itself: the control of a label, or the one field inside a wrapper (an ARIA combobox drawn as a
 * box around its input, as react-select and many date and place pickers do).
 */
const INNER_FIELD = `function () {
  const takes = (el) => el.isContentEditable || el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !${NOT_TEXT_INPUTS}.includes(el.type));
  if (takes(this)) return null;
  if (this.tagName === 'LABEL' && this.control && takes(this.control)) return this.control;
  const inside = [...this.querySelectorAll('input, textarea, [contenteditable]:not([contenteditable=false])')].filter((el) => takes(el) && el.getClientRects().length > 0);
  return inside.length === 1 ? inside[0] : null;
}`;

async function innerField(tab: Tab, node: Node): Promise<Node> {
  const inner = await callForObject(tab, node, INNER_FIELD).catch(() => undefined);
  if (!inner) return node;
  // The field's own node id, so a field once shown as secret is still known as one.
  const { node: described } = await tab.sendIn<{ node: { backendNodeId: number } }>(node.session, "DOM.describeNode", { objectId: inner });
  return { ...node, objectId: inner, backendNodeId: described.backendNodeId };
}

/**
 * What a field shows, unless it holds a secret; null for a secret. A rich editor's text is marked
 * rich: editors turn text into lists, links and chips, and some (Google Docs) empty their input after
 * each key, so it is only checked for typed characters that landed out of order.
 */
const SHOWN_TEXT = `function (remembered) {
  if (remembered || (${IS_SECRET_JS})(this)) return null;
  if (this.isContentEditable) return { text: String(this.innerText ?? ''), rich: true };
  if (this.tagName !== 'INPUT' && this.tagName !== 'TEXTAREA') return null;
  // A field with no box is an editor's hidden input (MathQuill, code editors): it hands each key to
  // the editor and empties itself, so its value says nothing about what was typed.
  const r = this.getBoundingClientRect();
  if (r.width <= 2 || r.height <= 2) return null;
  return { text: String(this.value ?? ''), rich: false };
}`;

/**
 * Input masks reformat typed text, maxlength cuts it, and some pages refuse it; the model is told
 * what the field shows when that differs from what it typed. Secret fields are never read.
 */
async function shownNote(tab: Tab, node: Node, text: string): Promise<string> {
  const remembered = rememberedSecrets(tab).has(secretKey(node.backendNodeId, node.session));
  const shown = await call<{ text: string; rich: boolean } | null>(tab, node, SHOWN_TEXT, [remembered]).catch(() => null);
  if (shown === null) return "";
  const [got, want] = [squeeze(shown.text), squeeze(text)];
  if (got === want) return "";
  if (shown.rich) return sameLetters(got, want) ? `; the field now shows "${around(got, want)}" (characters out of order). Select all, delete, and type it again` : "";
  if (!got) return "; the field is still empty: the page did not take the text. Click the field and use type_text, or check for a message near it";
  return `; the field now shows "${around(got, want)}"`;
}

const squeeze = (s: string) => s.replace(/\s+/g, " ").trim();

/** Whether two texts hold the same characters, in any order. */
function sameLetters(a: string, b: string): boolean {
  const sorted = (s: string) => [...s.replace(/ /g, "")].sort().join("");
  return sorted(a) === sorted(b);
}

/** What the field shows, cut to SHOWN_LIMIT around the first place it differs from what was typed. */
function around(shown: string, typed: string): string {
  if (shown.length <= SHOWN_LIMIT) return shown;
  let at = 0;
  while (at < shown.length && shown[at] === typed[at]) at++;
  const start = Math.max(0, Math.min(at - SHOWN_LIMIT / 2, shown.length - SHOWN_LIMIT));
  return `${start > 0 ? "…" : ""}${shown.slice(start, start + SHOWN_LIMIT)}${start + SHOWN_LIMIT < shown.length ? "…" : ""}`;
}

const SHOWN_LIMIT = 200;

const FORMATS: Record<string, [string, string]> = {
  date: ["YYYY-MM-DD", "2026-11-05"],
  time: ["HH:MM", "14:30"],
  "datetime-local": ["YYYY-MM-DDTHH:MM", "2026-11-05T14:30"],
  month: ["YYYY-MM", "2026-11"],
  week: ["YYYY-Www", "2026-W45"],
  color: ["#RRGGBB", "#4c8dff"],
};

/**
 * Date, time, month, week and colour inputs ignore typed text in Chromium, so their value is set
 * the way the browser's picker sets it: through the value setter, then input and change events.
 */
async function setSpecialInput(tab: Tab, node: Node, text: string): Promise<ActionResult | null> {
  const kind = await call<string>(tab, node, "function () { return this.tagName === 'INPUT' ? (this.getAttribute('type') || '').toLowerCase() : ''; }");
  const format = FORMATS[kind];
  if (!format) return null;
  const applied = await call<string>(
    tab,
    node,
    `function (v) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(this, v);
      if (this.value !== v && !(this.type === 'color' && this.value === v.toLowerCase())) return this.value;
      this.dispatchEvent(new Event('input', { bubbles: true }));
      this.dispatchEvent(new Event('change', { bubbles: true }));
      return this.value;
    }`,
    [text],
  );
  if (applied.toLowerCase() !== text.toLowerCase()) return fail(`this is a ${kind === "datetime-local" ? "date and time" : kind} field; give the value as ${format[0]}, for example ${format[1]}`);
  return ok(`set the ${kind} to ${applied}`);
}

export function select(tab: Tab, refs: RefTable, ref: string, choice: string): Promise<ActionResult> {
  return attempt(async () => {
    const node = await liveNode(tab, refs, ref);
    if (!(await call<boolean>(tab, node, "function () { return this.tagName === 'SELECT'; }"))) {
      return (await selectFromListbox(tab, node, choice)) ?? fail(`${await describe(tab, node)} isn't a dropdown; click it instead`);
    }
    // Read first: choosing can make the page redraw the field.
    const hidden = await hidesOptions(tab, node);
    const result = await call<{ chosen?: string; options?: string[]; disabled?: string }>(
      tab,
      node,
      `function (choice) {
        const opts = Array.from(this.options || []);
        const want = choice.trim().toLowerCase();
        const hit = opts.find(o => o.label.trim().toLowerCase() === want) || opts.find(o => o.value.toLowerCase() === want);
        if (!hit) return { options: opts.map(o => o.label.trim()) };
        if (hit.disabled) return { disabled: hit.label.trim(), options: opts.filter(o => !o.disabled).map(o => o.label.trim()) };
        this.value = hit.value;
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return { chosen: hit.label.trim() };
      }`,
      [choice],
    );
    if (result.disabled !== undefined) return fail(`${hidden ? "that option" : `option "${result.disabled}"`} is disabled; choose another: ${await optionList(tab, node, result.options)}`);
    if (result.chosen === undefined) return fail(`no option "${choice}"; options are: ${await optionList(tab, node, result.options)}`);
    return ok(hidden ? "selected that option" : `selected "${result.chosen}"`);
  });
}

export function press(tab: Tab, combo: string): Promise<ActionResult> {
  return attempt(async () => {
    const parsed = parseKey(combo);
    if (!parsed) return fail(`unknown key "${combo}"`);
    const { def, modifiers, commands } = parsed;
    const base = { key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode, modifiers };
    await tab.send("Input.dispatchKeyEvent", { type: def.text ? "keyDown" : "rawKeyDown", ...base, text: def.text, ...(commands ? { commands } : {}) });
    await tab.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    return ok(`pressed ${combo}`);
  });
}

export function scroll(tab: Tab, opts: { refs?: RefTable; ref?: string; dy?: number }): Promise<ActionResult> {
  return attempt(async () => {
    if (opts.ref && opts.refs) {
      const node = await liveNode(tab, opts.refs, opts.ref);
      // With dy too, the wheel turns over the element, so a side panel or a dialog's list scrolls.
      if (opts.dy !== undefined) return ok(await wheelScroll(tab, opts.dy, await aim(tab, node, { hitTest: false })));
      await scrollToCentre(tab, node);
      return ok(`scrolled ${opts.ref} into view`);
    }
    return ok(await wheelScroll(tab, opts.dy));
  });
}

/**
 * Sites often hide the real <input type=file> behind a styled button or drop zone. Find the input
 * that belongs to the element the agent chose: the element itself, the control of its label, an
 * input inside it, or the one file input in its nearest enclosing section.
 */
const FILE_INPUT_FOR = `function () {
  const isFile = (el) => el && el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'file';
  const el = this.nodeType === 1 ? this : this.parentElement;
  if (!el) return null;
  if (isFile(el)) return el;
  const label = el.closest('label');
  if (label && isFile(label.control)) return label.control;
  const inside = el.querySelectorAll('input[type=file]');
  if (inside.length === 1) return inside[0];
  for (let up = el.parentElement, depth = 0; up && depth < 4; up = up.parentElement, depth++) {
    const found = up.querySelectorAll('input[type=file]');
    if (found.length === 1) return found[0];
    if (found.length > 1) return null;
  }
  const all = document.querySelectorAll('input[type=file]');
  return all.length === 1 ? all[0] : null;
}`;

function fileInputFor(tab: Tab, node: Node): Promise<string | undefined> {
  return callForObject(tab, node, FILE_INPUT_FOR);
}

/** Runs `press` and returns the file input whose picker it opened, or null when none opened. */
async function openedPicker(tab: Tab, press: () => Promise<ActionResult>): Promise<{ session: typeof tab.session; backendNodeId: number } | null> {
  let opened: { session: typeof tab.session; backendNodeId: number } | null = null;
  const off = tab.conn.on("Page.fileChooserOpened", (params, sid) => {
    const id = (params as { backendNodeId?: number }).backendNodeId;
    if (typeof id === "number" && !opened) opened = { session: sid as typeof tab.session, backendNodeId: id };
  });
  try {
    const pressed = await press();
    if (!pressed.ok) return null;
    for (let waited = 0; !opened && waited < PICKER_WAIT_MS; waited += 50) await Bun.sleep(50);
    return opened;
  } finally {
    off();
  }
}

/** How long after pressing an upload button its file picker may take to open. */
const PICKER_WAIT_MS = 1500;

export function upload(tab: Tab, refs: RefTable, ref: string, paths: string[]): Promise<ActionResult> {
  return attempt(async () => {
    const missing = paths.filter((p) => !existsSync(p));
    if (missing.length) return fail(`file not found: ${missing.join(", ")}`);
    const node = await liveNode(tab, refs, ref);
    const input = await fileInputFor(tab, node);
    const attached = ok(`attached ${paths.length} file${paths.length === 1 ? "" : "s"}`);
    if (input) {
      await tab.sendIn(node.session, "DOM.setFileInputFiles", { files: paths, objectId: input });
      return attached;
    }
    // A button that opens the file picker from script ("Select Files" in WordPress's media library,
    // a drop zone): press it with the picker held back, and give the files to the input it opened.
    const picker = await openedPicker(tab, () => click(tab, refs, ref));
    if (!picker) return fail(`${ref} is not a file upload control, no file input belongs to it, and pressing it opened no file picker`);
    await tab.sendIn(picker.session, "DOM.setFileInputFiles", { files: paths, backendNodeId: picker.backendNodeId });
    return attached;
  });
}

/**
 * Whether the page shows the text, in its same-process frames and open shadow roots too. Spacing
 * and capitals are ignored: a page can show "Order placed" in capitals or with fixed spaces.
 */
const IS_SHOWN_JS = `(el) => {
  // A wrapper without a box of its own is shown when what it sits in is.
  while (el && getComputedStyle(el).display === 'contents') el = el.assignedSlot || el.parentElement || (el.getRootNode().host ?? null);
  return Boolean(el) && getComputedStyle(el).visibility !== 'hidden' && el.getClientRects().length > 0;
}`;
const SHOWS_TEXT = (text: string) => `(() => {
  const plain = (s) => s.replace(/\\s+/g, ' ').toLowerCase();
  const want = plain(${JSON.stringify(text)});
  const has = (el) => plain(el.innerText || '').includes(want);
  // A box on the page, or a wrapper without one of its own; innerText of anything else is its source text.
  const shown = ${IS_SHOWN_JS};
  const roots = [document];
  for (let i = 0; i < roots.length; i++) {
    const root = roots[i];
    if (root.body ? shown(root.body) && has(root.body) : [...root.children].some((el) => shown(el) && has(el))) return true;
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
      else if (el.tagName === 'IFRAME' && shown(el)) { try { if (el.contentDocument) roots.push(el.contentDocument); } catch {} }
    }
  }
  return false;
})()`;

const FRAME_WAIT_MS = 1000;

/** Whether the page shows the element a frame from another site sits in, which the frame itself can't tell. */
async function frameShown(tab: Tab, frameId: string): Promise<boolean> {
  const { backendNodeId } = await tab.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId });
  const { object } = await tab.send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId });
  return call<boolean>(tab, object, `function () { return (${IS_SHOWN_JS})(this); }`);
}

/** Whether the text shows anywhere on the page, frames from other sites included. */
async function showsText(tab: Tab, text: string): Promise<boolean> {
  const expression = SHOWS_TEXT(text);
  if (await tab.evaluate<boolean>(expression)) return true;
  // A frame too stuck to answer does not hold up the look at the rest.
  const frames = [...tab.frameSessions].map(([frameId, session]) =>
    Promise.race([
      tab.sendIn<{ result: { value?: boolean } }>(session, "Runtime.evaluate", { expression, returnByValue: true }).then((r) => r.result.value === true && frameShown(tab, frameId)).catch(() => false),
      Bun.sleep(FRAME_WAIT_MS).then(() => false),
    ]),
  );
  return (await Promise.all(frames)).some(Boolean);
}

/** Waits until the text is on the page, or with `gone` until it is not (a "Loading…" message). */
export function waitFor(tab: Tab, opts: { text?: string; timeoutMs?: number; gone?: boolean }): Promise<ActionResult> {
  return attempt(async () => {
    const timeout = opts.timeoutMs ?? 10_000;
    const text = opts.text ?? "";
    const gone = opts.gone === true;
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const there = await showsText(tab, text);
      if (there !== gone) return ok(gone ? `"${text}" is gone from the page` : `"${text}" is on the page`);
      await Bun.sleep(100);
    }
    return fail(`waited ${timeout / 1000}s; "${text}" ${gone ? "is still on the page" : "did not appear"}`);
  });
}

export function back(tab: Tab): Promise<ActionResult> {
  return attempt(async () => {
    const read = () => tab.send<{ currentIndex: number; entries: { id: number; url: string }[] }>("Page.getNavigationHistory");
    const history = await read();
    const previous = history.entries[history.currentIndex - 1];
    if (!previous) return fail("there is no earlier page in this tab");
    await tab.send("Page.navigateToHistoryEntry", { entryId: previous.id });
    // The place in the history, not the address: a page that rewrites its own address never matched.
    // Loading is waited for by settle, as after any other action.
    const arrived = async () => (await read().catch(() => history)).currentIndex !== history.currentIndex;
    for (let i = 0; i < 100 && !(await arrived()); i++) await Bun.sleep(25);
    return ok(`went back to ${previous.url}`);
  });
}
