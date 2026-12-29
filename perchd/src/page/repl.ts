/**
 * The REPL: the model's JavaScript runs on a copy of the page, never on the page itself.
 *
 * The page's HTML is parsed into a document inside a sealed scratch tab: all network requests
 * are blocked there, and DOM writes throw. So REPL code can read and extract freely, but it
 * cannot click, submit, navigate or send anything, and cannot reach frames. The copy carries what
 * has been typed, chosen and ticked, except in secret fields (passwords, card numbers, one-time
 * codes, and fields that were ever shown as passwords), whose value attributes are stripped too.
 * Changing the page goes through the click, type and select tools and their approvals.
 */

import type { CdpConnection } from "../cdp/connection";
import { Tab } from "../browser/tab";
import { rememberedSecrets, secretKey } from "./secrets";

export type ReplResult = { result: unknown; error?: string };

export const NO_NETWORK_MESSAGE =
  "the REPL has no network access: it reads a copy of the page. To read an API, a feed or another page, open its URL with navigate or open_tab (JSON and text pages work too), then read it";
const NETWORK_ERROR = /Failed to fetch|Failed to parse URL|NetworkError|XMLHttpRequest|ERR_BLOCKED|WebSocket/i;

const FIELDS_UNREADABLE = "the page changed while the REPL was reading it; try again";

export const READ_ONLY_MESSAGE = "the REPL is read-only; use click, type and select to change the page";

const LOCK_DOWN = `(() => {
  if (window.__perchLocked) return;
  const msg = ${JSON.stringify(READ_ONLY_MESSAGE)};
  window.__perchStrip = Element.prototype.removeAttribute;
  // Puts the live page's field values on the copy; kept before the setters below are blocked.
  const setter = (proto, n) => Object.getOwnPropertyDescriptor(proto, n).set;
  const sets = { input: setter(HTMLInputElement.prototype, 'value'), area: setter(HTMLTextAreaElement.prototype, 'value'), checked: setter(HTMLInputElement.prototype, 'checked'), selected: setter(HTMLOptionElement.prototype, 'selected') };
  const text = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent').set;
  const removeChild = Node.prototype.removeChild;
  window.__perchClear = (el) => {
    if (el.tagName === 'TEXTAREA') { text.call(el, ''); sets.area.call(el, ''); }
    else if (el.tagName === 'SELECT') while (el.firstChild) removeChild.call(el, el.firstChild);
    else { window.__perchStrip.call(el, 'value'); sets.input.call(el, ''); }
  };
  window.__perchFill = (el, state) => {
    if ('files' in state) {
      // Empty stand-ins with the attached files' names: the copy never holds their contents.
      const dt = new DataTransfer();
      state.files.forEach((name) => dt.items.add(new File([], name)));
      el.files = dt.files;
    } else if ('checked' in state) sets.checked.call(el, state.checked);
    else if ('selected' in state) [...el.options].forEach((o, i) => sets.selected.call(o, Boolean(state.selected[i])));
    else if ('value' in state) (el.tagName === 'TEXTAREA' ? sets.area : sets.input).call(el, state.value);
  };
  // The copy is never drawn, and the browser's innerText of an undrawn page is its raw text: no
  // line breaks between blocks, with script and style text mixed in. This gives the text as a
  // drawn page reads instead: a line per block, tabs between table cells, no script or style.
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'TITLE', 'META', 'LINK', 'IFRAME', 'OBJECT', 'svg']);
  const BLOCK = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BODY', 'CAPTION', 'DD', 'DETAILS', 'DIALOG', 'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LEGEND', 'LI', 'MAIN', 'NAV', 'OL', 'OPTION', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TR', 'UL']);
  const shown = (el) => !el.hidden && !/display\\s*:\\s*none/i.test(el.getAttribute('style') || '');
  window.__perchText = function () {
    const out = [];
    const walk = (node, pre) => {
      if (node.nodeType === 3) { out.push({ text: pre ? node.data : node.data.replace(/[ \\t\\n\\r\\f]+/g, ' '), pre }); return; }
      if (node.nodeType !== 1 || SKIP.has(node.tagName) || !shown(node)) return;
      const tag = node.tagName;
      if (tag === 'BR') { out.push({ text: '\\n', pre: true }); return; }
      if ((tag === 'TD' || tag === 'TH') && node.previousElementSibling) out.push({ text: '\\t', pre: true });
      const breaks = tag === 'P' ? 2 : BLOCK.has(tag) ? 1 : 0;
      if (breaks) out.push(breaks);
      for (const child of node.childNodes) walk(child, pre || tag === 'PRE' || tag === 'TEXTAREA');
      if (breaks) out.push(breaks);
    };
    for (const child of this.childNodes) walk(child, this.tagName === 'PRE');
    // Pieces are joined once at the end; only the last one is ever looked at or trimmed, so a
    // long listing costs time in proportion to its length.
    const parts = [];
    let lines = 0;
    for (const item of out) {
      if (typeof item === 'number') { lines = Math.max(lines, item); continue; }
      let t = item.text;
      const last = parts.length ? parts[parts.length - 1] : '';
      if (!item.pre && (!parts.length || lines || /[ \\n\\t]$/.test(last))) t = t.replace(/^ +/, '');
      if (!t) continue;
      if (lines && parts.length) {
        parts[parts.length - 1] = last.replace(/ +$/, '');
        parts.push('\\n'.repeat(lines));
      }
      lines = 0;
      parts.push(t);
    }
    if (parts.length) parts[parts.length - 1] = parts[parts.length - 1].replace(/ +$/, '');
    return parts.join('');
  };
  for (const n of ['innerText', 'outerText']) {
    const d = Object.getOwnPropertyDescriptor(HTMLElement.prototype, n);
    if (d) Object.defineProperty(HTMLElement.prototype, n, { get: window.__perchText, set: d.set, configurable: true });
  }
  const fail = function () { throw new Error(msg); };
  const block = (proto, names) => names.forEach((n) => { if (proto && n in proto) Object.defineProperty(proto, n, { value: fail, configurable: true, writable: true }); });
  const blockSet = (proto, names) => names.forEach((n) => {
    const d = proto && Object.getOwnPropertyDescriptor(proto, n);
    if (d && d.set) Object.defineProperty(proto, n, { get: d.get, set: fail, configurable: true });
  });
  block(HTMLElement.prototype, ['click', 'focus', 'blur']);
  block(EventTarget.prototype, ['dispatchEvent']);
  block(HTMLFormElement.prototype, ['submit', 'requestSubmit', 'reset']);
  block(Node.prototype, ['appendChild', 'insertBefore', 'removeChild', 'replaceChild']);
  block(Element.prototype, ['setAttribute', 'removeAttribute', 'toggleAttribute', 'setAttributeNS', 'insertAdjacentHTML', 'insertAdjacentElement', 'insertAdjacentText', 'append', 'prepend', 'after', 'before', 'replaceWith', 'remove', 'replaceChildren', 'attachShadow']);
  blockSet(Element.prototype, ['innerHTML', 'outerHTML', 'className', 'id']);
  blockSet(Node.prototype, ['textContent', 'nodeValue']);
  blockSet(HTMLElement.prototype, ['innerText', 'outerText', 'hidden']);
  blockSet(HTMLInputElement.prototype, ['value', 'checked', 'type']);
  blockSet(HTMLTextAreaElement.prototype, ['value']);
  blockSet(HTMLSelectElement.prototype, ['value', 'selectedIndex']);
  blockSet(HTMLOptionElement.prototype, ['selected']);
  window.__perchLocked = true;
})()`;

const sandboxes = new WeakMap<CdpConnection, Promise<Tab>>();

/** A scratch tab is a process of its own, so it closes once no code has run in it for this long. */
let scratchIdleMs = 15_000;
export function setScratchIdleMs(ms: number): void {
  scratchIdleMs = ms;
}
/** The calls running in each scratch tab, and once there are none, the timer that closes it. */
const inUse = new WeakMap<Tab, number>();
const idleTimers = new WeakMap<Tab, ReturnType<typeof setTimeout>>();

/** How many calls a scratch tab has taken: each leaves a world behind, so it is replaced after this many. */
const callsTaken = new WeakMap<Tab, number>();
const CALLS_PER_TAB = 100;

/** Runs `work` in the scratch tab, which stays open for as long as any call is in it. */
async function withSandbox<T>(conn: CdpConnection, work: (scratch: Tab) => Promise<T>): Promise<T> {
  const scratch = await sandbox(conn);
  clearTimeout(idleTimers.get(scratch));
  inUse.set(scratch, (inUse.get(scratch) ?? 0) + 1);
  const taken = (callsTaken.get(scratch) ?? 0) + 1;
  callsTaken.set(scratch, taken);
  // Worn out: the next call opens a new one, and this one closes once the calls in it are done.
  if (taken === CALLS_PER_TAB) sandboxes.delete(conn);
  try {
    return await work(scratch);
  } finally {
    const left = inUse.get(scratch)! - 1;
    inUse.set(scratch, left);
    if (left === 0 && !scratch.closed && callsTaken.get(scratch)! >= CALLS_PER_TAB) void discardSandbox(conn, scratch);
    else if (left === 0 && !scratch.closed) {
      const timer = setTimeout(() => void discardSandbox(conn, scratch), scratchIdleMs);
      timer.unref();
      idleTimers.set(scratch, timer);
    }
  }
}

/** One sealed scratch tab per browser: no network, DOM writes blocked, hidden from tab lists. */
async function sandbox(conn: CdpConnection): Promise<Tab> {
  let pending = sandboxes.get(conn);
  if (!pending) {
    pending = (async () => {
      // A hidden target has no window or tab, so the user never sees it (a new window would get its
      // own Space beside a full-screen one). Older browsers without hidden targets get a window.
      const { targetId } = await conn
        .send<{ targetId: string }>("Target.createTarget", { url: "about:blank", hidden: true, background: true })
        .catch(() => conn.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", newWindow: true, background: true }));
      Tab.hidden.add(targetId);
      const tab = await Tab.attach(conn, targetId);
      await tab.send("Network.enable");
      await tab.send("Network.setBlockedURLs", { urls: ["*"] });
      return tab;
    })();
    sandboxes.set(conn, pending);
    // A scratch tab that failed to open is not kept: the next call tries again.
    const made = pending;
    made.catch(() => sandboxes.get(conn) === made && sandboxes.delete(conn));
  }
  const tab = await pending;
  if (!tab.closed) return tab;
  if (sandboxes.get(conn) === pending) sandboxes.delete(conn);
  return sandbox(conn);
}

/** How long one REPL call may run. */
const REPL_LIMIT_MS = 10_000;

/** Stops whatever runs in the scratch tab and closes it; the next call makes a new one. */
async function discardSandbox(conn: CdpConnection, scratch: Tab): Promise<void> {
  clearTimeout(idleTimers.get(scratch));
  // Only this one: a call may have opened its replacement already.
  const current = sandboxes.get(conn);
  if (current && (await current.catch(() => scratch)) === scratch && sandboxes.get(conn) === current) sandboxes.delete(conn);
  await scratch.send("Runtime.terminateExecution").catch(() => undefined);
  await conn.send("Target.closeTarget", { targetId: scratch.id }).then(() => Tab.hidden.delete(scratch.id), () => undefined);
}

/** A world's name picks it: the same name gives back the same world, so each one gets its own. */
let worldSerial = 0;

/**
 * Every REPL call runs in a world of its own on the scratch tab: code from one call cannot leave
 * anything behind (a replaced helper or prototype) that changes how the next copy is cleaned.
 */
async function freshWorld(scratch: Tab): Promise<number> {
  const { frameTree } = await scratch.send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree");
  const { executionContextId } = await scratch.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: `perch-repl-${++worldSerial}` });
  await scratch.send("Runtime.evaluate", { expression: LOCK_DOWN, contextId: executionContextId });
  return executionContextId;
}

/** A field's identity: the copy's fields are matched to the live page's by position and this. */
const FIELD_KEY = `(el) => [el.tagName, el.getAttribute('type') || '', el.getAttribute('name') || '', el.id || ''].join('|')`;
/**
 * Secret fields of any kind: passwords, and inputs, text areas or selects marked as card,
 * password or one-time-code fields, or named like one.
 */
const IS_SECRET_ANY = `(el) => {
  if (el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'password') return true;
  if ((el.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/).some((t) => /^(cc-.+|one-time-code|current-password|new-password)$/.test(t))) return true;
  return /pass|card|cvc|cvv|otp|one.?time/i.test((el.getAttribute('name') || '') + ' ' + (el.id || ''));
}`;
const FIND_SECRETS = `function () {
  const isSecret = ${IS_SECRET_ANY};
  return [...this.querySelectorAll('input, textarea, select')].filter(isSecret);
}`;
const READ_FIELDS = `function (...skip) {
  const isSecret = ${IS_SECRET_ANY};
  const key = ${FIELD_KEY};
  return [...this.querySelectorAll('input, textarea, select')].map((el) => {
    if (skip.includes(el) || isSecret(el)) return [key(el), 'secret'];
    if (el.tagName === 'SELECT') return [key(el), { selected: [...el.options].map((o) => o.selected) }];
    if (el.type === 'checkbox' || el.type === 'radio') return [key(el), { checked: el.checked }];
    if (el.type === 'file') return [key(el), { files: [...(el.files || [])].map((f) => f.name) }];
    return [key(el), { value: el.value }];
  });
}`;

type FieldState = [string, { value?: string; checked?: boolean; selected?: boolean[]; files?: string[] } | "secret"];

/**
 * What the user and the agent have typed, chosen and ticked: an HTML copy only has the values the
 * page loaded with, so without this a filled form reads as empty. It is read in an isolated world,
 * where the page's own scripts cannot replace the getters, so reading runs none of the page's
 * code. Secret fields found here are remembered, so they stay secret once shown as text; fields
 * that are or were secret give no state, and the copy strips theirs.
 */
async function liveFields(tab: Tab, documentId: number): Promise<FieldState[] | null> {
  try {
    const { frameTree } = await tab.send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree");
    const { executionContextId } = await tab.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "perch-repl-fields" });
    const resolve = async (node: { backendNodeId: number }) =>
      (await tab.send<{ object: { objectId: string } }>("DOM.resolveNode", { ...node, executionContextId })).object.objectId;
    const doc = await resolve({ backendNodeId: documentId });
    const remembered = rememberedSecrets(tab);
    const found = await tab.send<{ result: { objectId?: string } }>("Runtime.callFunctionOn", { objectId: doc, functionDeclaration: FIND_SECRETS, returnByValue: false });
    if (found.result.objectId) {
      const { result } = await tab.send<{ result: { name: string; value?: { objectId?: string } }[] }>("Runtime.getProperties", { objectId: found.result.objectId, ownProperties: true });
      await Promise.all(
        result.map(async (prop) => {
          if (!/^\d+$/.test(prop.name) || !prop.value?.objectId) return;
          const { node } = await tab.send<{ node: { backendNodeId: number } }>("DOM.describeNode", { objectId: prop.value.objectId });
          remembered.add(secretKey(node.backendNodeId));
        }),
      );
    }
    const mainSecretIds = [...remembered].filter((key) => key.startsWith("main:")).map((key) => Number(key.slice(5)));
    const resolvedSecrets = await Promise.all(
      mainSecretIds.map((backendNodeId) => resolve({ backendNodeId }).then((objectId) => ({ objectId }), () => null)),
    );
    const secrets = resolvedSecrets.filter((s): s is { objectId: string } => s !== null);
    const res = await tab.send<{ result: { value?: FieldState[] } }>("Runtime.callFunctionOn", { objectId: doc, functionDeclaration: READ_FIELDS, arguments: secrets, returnByValue: true });
    return res.result.value ?? null;
  } catch {
    return null;
  }
}

export async function repl(tab: Tab, code: string): Promise<ReplResult> {
  // By its backend id: node ids start over at every getDocument, another call's included.
  const { root } = await tab.send<{ root: { backendNodeId: number } }>("DOM.getDocument", { depth: 0 });
  const { outerHTML } = await tab.send<{ outerHTML: string }>("DOM.getOuterHTML", { backendNodeId: root.backendNodeId });
  const fields = await liveFields(tab, root.backendNodeId);
  // Without the field list the copy cannot tell which fields hold secrets, so nothing runs.
  if (!fields) return { result: undefined, error: FIELDS_UNREADABLE };
  const url = await tab.url();
  return withSandbox(tab.conn, (scratch) => runInCopy(tab, scratch, code, { outerHTML, fields, url }));
}

/** Runs the code on a cleaned copy of the page, in the scratch tab. */
async function runInCopy(tab: Tab, scratch: Tab, code: string, page: { outerHTML: string; fields: FieldState[]; url: string }): Promise<ReplResult> {
  const { outerHTML, fields, url } = page;
  // The copy is made and cleaned first, by code of ours alone. The model's code is compiled on its
  // own afterwards and given only the cleaned copy, so it cannot reach the raw HTML.
  const clean = `(() => {
    const isSecret = ${IS_SECRET_ANY};
    const document = new DOMParser().parseFromString(${JSON.stringify(outerHTML)}, 'text/html');
    const fields = ${JSON.stringify(fields)};
    const key = ${FIELD_KEY};
    const copied = [...document.querySelectorAll('input, textarea, select')];
    // Secret fields lose what the HTML held. A field the live page marks secret is cleared here
    // wherever a field with its identity sits, in case the copy parsed in a different order.
    const secretKeys = new Set(fields.filter((f) => f[1] === 'secret').map((f) => f[0]));
    for (const el of copied) if (isSecret(el) || secretKeys.has(key(el))) window.__perchClear(el);
    // Fields are matched by position and identity; a copy that parsed differently is left as is.
    copied.forEach((el, i) => {
      const live = fields[i];
      if (live && live[1] !== 'secret' && live[0] === key(el) && !secretKeys.has(key(el))) window.__perchFill(el, live[1]);
    });
    return document;
  })()`;
  const contextId = await freshWorld(scratch);
  const copy = await scratch.send<{ result: { objectId?: string } }>("Runtime.evaluate", { expression: clean, contextId, returnByValue: false });
  if (!copy.result.objectId) return { result: undefined, error: FIELDS_UNREADABLE };
  type Run = { result: { value?: unknown }; exceptionDetails?: { text: string; exception?: { description?: string } } };
  // Combine expression-wrapping + syntax validation into one CDP call on the hot path.
  const parsed = await prepareBody(scratch, contextId, code);
  if (!parsed.ok) {
    const syntax = await syntaxMessage(scratch, contextId, code);
    return { result: undefined, error: syntax };
  }
  const body = parsed.body;
  const running = scratch.send<Run>("Runtime.callFunctionOn", {
    functionDeclaration: `async function (document, href) {\n const location = new URL(href);\n const __value = await (async () => {\n ${body}\n })();\n return (${SERIALIZE})(__value);\n }`,
    executionContextId: contextId,
    arguments: [{ objectId: copy.result.objectId }, { value: url }],
    returnByValue: true,
    awaitPromise: true,
  });
  // Code that never finishes (an endless loop) would hold the one scratch tab every later call
  // uses: past the limit it is stopped and the tab thrown away, so the next call gets a fresh one.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), REPL_LIMIT_MS)));
  const res = await Promise.race([running.catch((error: unknown) => ({ failed: error }) as const), late]).finally(() => clearTimeout(timer));
  if (res === "late") {
    await discardSandbox(tab.conn, scratch);
    return { result: undefined, error: `the code ran for more than ${REPL_LIMIT_MS / 1000}s and was stopped` };
  }
  if ("failed" in res) {
    await discardSandbox(tab.conn, scratch);
    throw res.failed;
  }
  if (res.exceptionDetails) {
    const description = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text;
    const first = description.split("\n")[0]!.replace(/^(Uncaught )?(Type)?Error: /, "");
    return { result: undefined, error: NETWORK_ERROR.test(first) ? NO_NETWORK_MESSAGE : first };
  }
  // The value came back as JSON text made in the page (SERIALIZE); undefined stays undefined.
  const text = res.result.value;
  return { result: typeof text === "string" ? JSON.parse(text) : undefined };
}

/** The person's code parsed exactly as written, for a syntax error that names their code's own place. */
async function scriptError(scratch: Tab, contextId: number, code: string): Promise<string> {
  const r = await scratch
    .send<{ exceptionDetails?: { exception?: { description?: string }; text?: string } }>("Runtime.compileScript", { expression: code, sourceURL: "", persistScript: false, executionContextId: contextId })
    .catch(() => null);
  const d = r?.exceptionDetails;
  return (d?.exception?.description ?? d?.text ?? "").split("\n")[0]!.replace(/^(Uncaught )?SyntaxError: /, "");
}

/**
 * Picks expression-vs-statement body and validates syntax in a single Runtime.evaluate call.
 * Only falls back to scriptError when code actually has a syntax error.
 */
async function prepareBody(scratch: Tab, contextId: number, code: string): Promise<{ ok: true; body: string } | { ok: false }> {
  const expression = `return (${code.trim().replace(/;+$/, "")}\n);`;
  const check = `(() => {
    const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
    try { new AsyncFn('document', 'href', ${JSON.stringify(expression)}); return { ok: true, body: ${JSON.stringify(expression)} }; } catch {}
    try { new AsyncFn('document', 'href', ${JSON.stringify(code)}); return { ok: true, body: ${JSON.stringify(code)} }; } catch { return { ok: false }; }
  })()`;
  const r = await scratch.send<{ result: { value?: { ok: true; body: string } | { ok: false } } }>("Runtime.evaluate", { expression: check, contextId, returnByValue: true }).catch(() => null);
  return r?.result.value ?? { ok: true, body: code };
}

/** What is wrong with code that does not parse. A top-level return or await is fine here, so an error about one hides the real one. */
async function syntaxMessage(scratch: Tab, contextId: number, code: string): Promise<string> {
  const alone = await scriptError(scratch, contextId, code);
  const real = !alone || /illegal return|await is only valid/i.test(alone) ? await syntaxError(scratch, contextId, code) : alone;
  return real || "the code has a syntax error";
}

/** The message of a syntax error in `code` as an async function body, from the page's engine; "" when it parses. */
async function syntaxError(scratch: Tab, contextId: number, code: string): Promise<string> {
  const expression = `(() => { try { new (Object.getPrototypeOf(async function () {}).constructor)('document', 'href', ${JSON.stringify(code)}); return ''; } catch (e) { return e instanceof SyntaxError ? e.message : ''; } })()`;
  const r = await scratch.send<{ result: { value?: unknown } }>("Runtime.evaluate", { expression, contextId, returnByValue: true }).catch(() => null);
  return typeof r?.result.value === "string" ? r.result.value : "";
}

/**
 * Turns the result into JSON text in the page, so anything comes back readable: dates as ISO
 * text, BigInts as "12n", Maps and Sets as lists, functions and symbols named, repeats as
 * "[Circular]", and very deep or very big values cut off rather than failing.
 */
const SERIALIZE = `(value) => {
  if (value === undefined) return undefined;
  const seen = new WeakSet();
  const walk = (v, depth) => {
    if (v === null || typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'bigint') return v.toString() + 'n';
    if (typeof v === 'undefined') return null;
    if (typeof v === 'function') return '[Function' + (v.name ? ' ' + v.name : '') + ']';
    if (typeof v === 'symbol') return v.toString();
    if (v instanceof Date) return isNaN(v) ? 'Invalid Date' : v.toISOString();
    if (v instanceof Error) return v.name + ': ' + v.message;
    if (typeof Node !== 'undefined' && v instanceof Node) return '[' + (v.nodeName || 'Node') + ']';
    if (seen.has(v)) return '[Circular]';
    if (depth > 8) return '[…]';
    seen.add(v);
    if (v instanceof Map) return [...v].slice(0, 1000).map(([k, x]) => [walk(k, depth + 1), walk(x, depth + 1)]);
    if (v instanceof Set || Array.isArray(v) || ArrayBuffer.isView(v)) return [...v].slice(0, 1000).map((x) => walk(x, depth + 1));
    if (typeof Window !== 'undefined' && v instanceof Window) return '[Window]';
    const out = {};
    for (const k of Object.keys(v).slice(0, 1000)) { try { out[k] = walk(v[k], depth + 1); } catch { out[k] = '[unreadable]'; } }
    return out;
  };
  return JSON.stringify(walk(value, 0));
}`;
