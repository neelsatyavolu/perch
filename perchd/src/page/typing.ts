/**
 * Typing as a person does: one key event per character, so pages that listen for keydown or keyup
 * (suggestion lists, search-as-you-type, input masks) react. Text inserted in one step fires only
 * an input event, and many suggestion widgets never open for it.
 */

import type { Tab } from "../browser/tab";
import { keyForChar } from "./keys";

/** Longer text goes in at once, with only its last character typed as a key. */
const KEY_BY_KEY_LIMIT = 80;
/** How long to look for a suggestion list after typing: longer for fields that announce one or trigger a fetch. */
const SUGGEST_WAIT_MS = { announced: 1500, plain: 40 };
const POLL_MS = 60;
const LISTED = 5;
const SHIFT = 8;

/**
 * Types text into the focused field. In a rich editor (`rich`: a contenteditable field), text with
 * newlines goes in a line at a time with Shift+Enter between lines: inserted in one step, editors
 * such as TipTap leave the caret one character early for each newline, so the next key lands
 * inside the text ("a look!" became "a !look"). Shift+Enter is the key editors take as a new line
 * and chat boxes do not take as send.
 */
export async function typeKeys(tab: Tab, text: string, opts: { rich?: boolean; fast?: boolean } = {}): Promise<void> {
  const lines = opts.rich ? splitLines(text) : [text];
  for (const [i, line] of lines.entries()) {
    if (i > 0) await shiftEnter(tab);
    if (i < lines.length - 1) await insertLine(tab, line);
    else if (line) await typeLine(tab, line, opts.fast);
  }
}

/** Inserts text at the focus in one step, as a paste does; in a rich editor, line by line as typeKeys does. */
export async function insertText(tab: Tab, text: string, opts: { rich?: boolean } = {}): Promise<void> {
  const lines = opts.rich ? splitLines(text) : [text];
  for (const [i, line] of lines.entries()) {
    if (i > 0) await shiftEnter(tab);
    await insertLine(tab, line);
  }
}

/** Evaluated in the page: whether the field with the focus is a rich editor, looking into the frames and shadow roots the page can reach. */
export const FOCUS_IS_RICH = `(() => {
  let el = document.activeElement;
  while (el) {
    const inner = el.shadowRoot?.activeElement ?? (el.tagName === 'IFRAME' ? (() => { try { return el.contentDocument?.activeElement; } catch { return null; } })() : null);
    if (!inner) break;
    el = inner;
  }
  return Boolean(el && el.isContentEditable);
})()`;

const splitLines = (text: string): string[] => text.replace(/\r\n?/g, "\n").split("\n");

async function insertLine(tab: Tab, line: string): Promise<void> {
  if (line) await tab.send("Input.insertText", { text: line });
}

async function shiftEnter(tab: Tab): Promise<void> {
  const base = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: SHIFT };
  await tab.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, text: "\r", unmodifiedText: "\r" });
  await tab.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

async function typeLine(tab: Tab, text: string, fast = false): Promise<void> {
  const chars = [...text];
  const bulk = (fast && chars.length > 1) || chars.length > KEY_BY_KEY_LIMIT;
  const keyed = bulk ? chars.slice(-1) : chars;
  if (bulk) await tab.send("Input.insertText", { text: chars.slice(0, -1).join("") });
  for (const ch of keyed) {
    const def = keyForChar(ch);
    if (!def) {
      await tab.send("Input.insertText", { text: ch });
      continue;
    }
    const base = { key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode, modifiers: def.shift ? SHIFT : 0 };
    await tab.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, text: def.text, unmodifiedText: def.text });
    await tab.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  }
}

/** Called on the field: whether it says it has a suggestion list (ARIA, datalist, autocomplete off). */
export const ANNOUNCES_SUGGESTIONS = `function () {
  const a = (n) => this.getAttribute && this.getAttribute(n);
  return Boolean(a('role') === 'combobox' || a('aria-autocomplete') || a('aria-haspopup') || a('aria-controls') || a('list') || a('autocomplete') === 'off');
}`;

/** Called on the field: the visible suggestion-like items in its document, as short text. */
export const VISIBLE_SUGGESTIONS = `function () {
  const doc = this.ownerDocument || document;
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
  const sel = '[role=option], [role=listbox] li, [class*=suggest i] li, [class*=autocomplete i] li, [class*=typeahead i] li, [id*=suggest i] li, [id*=autocomplete i] li, .pac-item';
  const out = [];
  for (const el of doc.querySelectorAll(sel)) {
    if (!visible(el)) continue;
    const text = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
    if (text && !out.includes(text)) out.push(text);
  }
  return out.slice(0, 50);
}`;

/**
 * Waits briefly for suggestions that were not there before typing. Plain fields with no active
 * network fetch check once after a frame instead of burning 300 ms; fields that announce a list
 * or kick off a fetch get the full window. Returns a note for the model, or "" when none appeared.
 */
export async function suggestionNote(read: () => Promise<string[]>, before: string[], announced: boolean, loading?: () => boolean): Promise<string> {
  const known = new Set(before);
  let fresh: string[] = [];
  if (!announced && !loading?.()) {
    await Bun.sleep(SUGGEST_WAIT_MS.plain);
    fresh = (await read().catch(() => [])).filter((t) => !known.has(t));
    if (fresh.length === 0 && !loading?.()) return "";
  }
  const deadline = Date.now() + SUGGEST_WAIT_MS.announced;
  while (fresh.length === 0 && Date.now() < deadline) {
    await Bun.sleep(POLL_MS);
    fresh = (await read().catch(() => [])).filter((t) => !known.has(t));
    if (fresh.length > 0) break;
    if (!announced && !loading?.()) break;
  }
  if (fresh.length === 0) return "";
  // Server-backed lists often fill in over a few frames; read once more when it settles.
  await Bun.sleep(POLL_MS);
  const settled = (await read().catch(() => [])).filter((t) => !known.has(t));
  const items = settled.length >= fresh.length ? settled : fresh;
  const shown = items.slice(0, LISTED).map((t) => `"${t}"`).join(", ");
  const more = items.length > LISTED ? ", …" : "";
  return `; ${items.length} suggestion${items.length === 1 ? "" : "s"} appeared: ${shown}${more}. Click the one you want; many sites ignore typed text until you do`;
}
