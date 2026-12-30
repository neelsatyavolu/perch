/** The browser tools, identical for every model, and a small validator for their arguments. */

import { APP_TOOLS } from "../apps/index";
import type { ToolSpec } from "../models/types";
import { FILL_TOOL_SPECS } from "./fill-tools";

type Prop = { type: "string" | "number" | "boolean" | "array"; description?: string; items?: { type: "string" } | { type: "object"; properties: Record<string, unknown>; required?: string[] } };

function spec(name: string, description: string, properties: Record<string, Prop>, required: string[] = []): ToolSpec {
  return { name, description, parameters: { type: "object", properties, required, additionalProperties: false } };
}

const ref: Prop = { type: "string", description: "Element ref from the snapshot, like e12" };
/** What a script-like step is for, shown to the user in the chat's step list. */
const title: Prop = { type: "string", description: "A few words saying what this step is for, shown to the user, e.g. \"Read each pen's reviews\"" };
const from: Prop = { type: "number", description: "Character to start at, from the last part's note" };
const page: Prop = { type: "number", description: "A PDF page number (1 is the first) to see as an image" };

export const TOOL_SPECS: ToolSpec[] = [
  spec("navigate", "Open a URL in the current agent tab. Returns the page snapshot (set interactive for controls/headings only).", { url: { type: "string" }, interactive: { type: "boolean", description: "Return only interactive controls and headings" } }, ["url"]),
  spec(
    "snapshot",
    "Read the page as text; interactive elements have refs like e12. Options: full (far content), interactive (controls/headings only), selector/ref (scope subtree), diff (changes only).",
    {
      full: { type: "boolean" },
      interactive: { type: "boolean" },
      selector: { type: "string" },
      ref,
      diff: { type: "boolean" },
    },
  ),
  spec("find", "Find elements anywhere on the page by role and name, even far from view, and get their refs. Set contains to match part of the name.", { role: { type: "string", description: "e.g. button, textbox, spinbutton, link, row; empty for any" }, name: { type: "string" }, contains: { type: "boolean" } }, ["name"]),
  spec("click", "Click an element by ref. Perch cancels the page's confirm dialogs (\"Are you sure?\"); set confirm to press OK on the one this click opens, after a cancelled try showed its text.", { ref, confirm: { type: "boolean", description: "Press OK on the confirm dialog this click opens" } }, ["ref"]),
  spec("type", "Replace the text in a field by ref, typing key by key. Also sets dates, colours and sliders. Set submit to press Enter after.", { ref, text: { type: "string" }, submit: { type: "boolean" } }, ["ref", "text"]),
  spec("select", "Choose a dropdown option by its label or value.", { ref, value: { type: "string" } }, ["ref", "value"]),
  spec("press", "Press a key in the focused element, such as Enter, Escape, Tab or Meta+A.", { key: { type: "string" } }, ["key"]),
  spec("scroll", "Scroll by pixels (positive is down), or bring a ref into view. With both, scroll the panel the ref is in (a side list, a dialog) by dy.", { dy: { type: "number" }, ref }),
  spec("drag", "Drag an element by ref onto another element (to), or by dx, dy pixels. For sliders, sortable lists, maps and drop zones.", { ref, to: { type: "string", description: "Ref of the element to drop on" }, dx: { type: "number" }, dy: { type: "number" } }, ["ref"]),
  spec("hover", "Move the mouse over an element by ref, or to x, y in the last screenshot's pixels, for menus, tooltips and chart values. The pointer stays there, so what it opens stays open for the next step.", { ref, x: { type: "number" }, y: { type: "number" } }),
  spec("upload", "Attach files from this Mac (full paths, such as a file inside an attached folder) by ref: a file input, or the button that opens the file picker (Upload, Select Files, a drop zone). The files go in without the picker showing.", { ref, paths: { type: "array", items: { type: "string" } } }, ["ref", "paths"]),
  spec("write_file", "Save a text file in this chat's own folder, for example to upload it to a form. Returns its path.", { name: { type: "string" }, content: { type: "string" } }, ["name", "content"]),
  spec("read_document", "Read the file a link points to (PDF, .pptx, .docx, .doc, .rtf, .xlsx, page, text) with the user's sign-in. Saves it in this chat's folder and returns its text; from reads on, page shows one PDF page as an image (scans, handwriting).", { url: { type: "string" }, from, page }, ["url"]),
  spec("make_zip", "Bundle files from this chat's folder (made with write_file or saved by read_document) into a .zip there. Leave files empty to include them all. Returns its path.", { name: { type: "string" }, files: { type: "array", items: { type: "string" }, description: "File names in this chat's folder" } }, ["name"]),
  spec("wait_for", "Wait until text appears on the page (or with gone, until it goes, as a loading message does), or wait a number of seconds. Returns the page.", { text: { type: "string" }, gone: { type: "boolean" }, timeout_s: { type: "number" }, seconds: { type: "number" } }),
  spec("back", "Go back one page in the current tab.", {}),
  spec(
    "screenshot",
    "See the visible page as an image (canvas, maps, charts, scanned docs). Set annotated to overlay ref IDs, or selector to crop tightly onto one element.",
    { annotated: { type: "boolean" }, selector: { type: "string" } },
  ),
  spec("click_at", "Click at x, y in the last screenshot's pixels.", { x: { type: "number" }, y: { type: "number" } }, ["x", "y"]),
  spec("repl", "Run JavaScript on a read-only copy of the page; returns JSON. The copy has no page scripts, frames or canvas, and media reads as stopped: for live state use snapshot or screenshot. Use return in multi-line code. Secrets can't be read.", { code: { type: "string" }, title }, ["code"]),
  spec("type_text", "Type text at the keyboard focus, without a ref: for editors drawn on canvas such as Google Sheets and Docs. Click the cell or spot first; press Enter or Tab after to move on.", { text: { type: "string" } }, ["text"]),
  spec("save_pdf", "Save the current page as a PDF in the user's Downloads folder. Returns its path.", { name: { type: "string", description: "File name, without .pdf" } }),
  spec(
    "network",
    "Inspect page network requests, console logs (console: true), or read a same-origin GET JSON/text response observed on the page (body_url).",
    {
      filter: { type: "string", description: "Only URLs containing this text" },
      type: { type: "string", description: "Document, Fetch, XHR, Script, Stylesheet, Image, Font or Other" },
      failed: { type: "boolean", description: "Only failed requests and error statuses" },
      console: { type: "boolean", description: "Return recent console.log/warn/error messages instead of network requests" },
      body_url: { type: "string", description: "Same-origin GET URL observed on the page to inspect its JSON/text response body" },
    },
  ),
  spec("downloads", "List files downloaded in the last hour (newest first), with their paths, so a download can be found, read or uploaded.", {}),
  spec("read_download", "Read a file the downloads tool lists (PDF, .pptx, .docx, .doc, .rtf, .xlsx, text): its text, or with page one PDF page as an image (scans, handwriting).", { path: { type: "string" }, from, page }, ["path"]),
  spec(
    "batch",
    "Run actions you already know in a row (fill a form: type, type, select, click). Each is approved as usual; stops at the first that fails or needs a change of plan. Returns the page after the last.",
    { actions: { type: "array", description: "Up to 25 of: click, click_at, type, select, press, scroll, hover, drag, type_text, wait_for, navigate, back, open_tab, switch_tab, close_tab, find, snapshot", items: { type: "object", properties: { name: { type: "string" }, args: { type: "object" } }, required: ["name"] } }, title },
    ["actions"],
  ),
  spec(
    "script",
    "Run JavaScript that calls browser tools in a row, with loops and checks, to save turns: search several queries and read each, open results and pull their prices. Each action is approved as usual.",
    {
      code: {
        type: "string",
        description:
          "Body of an async function; use await, and return or log() only what you need. Functions: navigate(url, {interactive}), snapshot({full, interactive, selector, ref, diff}), find(role, name, {contains}) (returns [{ref, role, name}] from the whole page), click(ref, {confirm}), type(ref, text, {submit}), type_text(text), select(ref, value), press(key), scroll(dy), hover(ref), drag(ref, to), wait_for({text, gone, seconds}), back(), tabs(), open_tab(url, {sub_profile, interactive}), close_tab(id or {all, keep}), switch_tab(id), sub_profile({op, name, note}), read_pages([urls]) (their text, loaded at the same time), screenshot({annotated, selector}), save_pdf(name), js(code) (runs code on a read-only copy of the page, like repl, and returns its JSON result), network({filter, type, failed, console, body_url}) (the page's requests, console logs, or same-origin body), sleep(s), log(...). Each returns what the tool of that name returns; a failed call throws. No fetch or DOM here: use js() for the page.",
      },
      title,
    },
    ["code"],
  ),
  spec(
    "read_pages",
    "Read up to 8 pages at once (search results, products, articles you have links for), with the user's sign-in, in tabs that close again. Returns their text, without refs. Much faster than opening them in turn; to act on one, open it.",
    { urls: { type: "array", items: { type: "string" }, description: "Full addresses" }, title },
    ["urls"],
  ),
  spec("tabs", "List open tabs with their ids. The current agent tab is marked with *.", {}),
  spec("open_tab", "Open a URL in a new agent tab and make it current. Optional sub_profile isolates cookies/storage; interactive returns controls/headings only.", { url: { type: "string" }, sub_profile: { type: "string" }, interactive: { type: "boolean", description: "Return only interactive controls and headings" } }, ["url"]),
  spec("switch_tab", "Make another tab current, by id from tabs or a unique keyword from its title or URL.", { id: { type: "string", description: "Tab id from tabs, or a unique title/URL keyword" } }, ["id"]),
  spec("close_tab", "Close an agent-opened tab by id (defaults to the current tab). When you are done with the browser, close every tab you opened with all: true; put pages the user still needs, such as a draft to review or a form to finish, in keep.", {
    id: { type: "string" },
    all: { type: "boolean", description: "Close every tab you opened. The user's own tabs stay" },
    keep: { type: "array", items: { type: "string" }, description: 'With all: ids of tabs to leave open for the user; "current" is the current tab' },
  }),
  spec("sub_profile", "Manage isolated multi-account cookie jars: op is create, list, note, or close.", { op: { type: "string" }, name: { type: "string" }, note: { type: "string" } }, ["op"]),
  spec("done", "Finish the task with a short answer for the user.", { answer: { type: "string" } }, ["answer"]),
  ...FILL_TOOL_SPECS,
];

const BY_NAME = new Map([...TOOL_SPECS, ...APP_TOOLS.map((t) => t.spec)].map((s) => [s.name, s]));

/** Short notes on arguments whose meaning is not obvious from the name, for argument errors. */
const HINTS: Record<string, string> = { "scroll.dy": "pixels, negative is up" };

/** "scroll takes dy (pixels, negative is up), ref": so a model that guessed wrong can fix the call. */
function takes(name: string, schema: { properties: Record<string, Prop> }): string {
  const keys = Object.keys(schema.properties).map((k) => (HINTS[`${name}.${k}`] ? `${k} (${HINTS[`${name}.${k}`]})` : k));
  return keys.length ? `; ${name} takes ${keys.join(", ")}` : `; ${name} takes no arguments`;
}

/** Returns a plain error for the model, or null when the arguments fit the tool's schema. */
export function validate(name: string, args: Record<string, unknown>): string | null {
  const tool = BY_NAME.get(name);
  if (!tool) return name === "js" ? `unknown tool "js": js() works only inside script. To run code on the page by itself, use repl` : `unknown tool "${name}"`;
  if ("__unparsed" in args) return `the arguments for "${name}" were not valid JSON`;
  const schema = tool.parameters as { properties: Record<string, Prop>; required: string[] };
  for (const key of schema.required) if (args[key] === undefined || args[key] === null) return `missing argument "${key}"${takes(name, schema)}`;
  for (const [key, value] of Object.entries(args)) {
    const prop = schema.properties[key];
    if (!prop) return `unexpected argument "${key}"${takes(name, schema)}`;
    if (value === undefined || value === null) continue;
    const ok =
      prop.type === "array"
        ? Array.isArray(value) && value.every((v) => (prop.items?.type === "object" ? typeof v === "object" && v !== null && !Array.isArray(v) : typeof v === "string"))
        : typeof value === prop.type && !(prop.type === "number" && !Number.isFinite(value));
    if (!ok) return `argument "${key}" must be ${prop.type === "array" ? (prop.items?.type === "object" ? "a list of objects" : "a list of strings") : `a ${prop.type}`}`;
  }
  return null;
}
