/**
 * Takes what secret fields hold out of the text around them. An element's accessible name is made
 * of everything inside it, so a heading, link or row around a card field is named after the number
 * in it, and the field's own inner text is a node too. None of the values collected here leave
 * perchd: they are only looked for, and replaced, in what the model is about to be shown.
 */

import type { Tab } from "../browser/tab";
import { hasSecretOptions, IS_SECRET_MARK_JS, isSecretField, REDACTED, rememberedSecrets, secretKey } from "./secrets";

/** Shorter values (a card's month) are everywhere on a page and give nothing away. */
const SHORTEST = 3;

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A card number or code is looked for however the page spaces it: 4111 1111 for 41111111. */
const pattern = (text: string) => {
  const digits = text.replace(/[\s-]/g, "");
  return /^\d{4,}$/.test(digits) ? [...digits].join("[\\s-]*") : escaped(text);
};

/** Replaces each of the texts wherever it stands on its own: a code of 123 is not taken out of $1,234. */
export function hider(texts: readonly string[]): (text: string) => string {
  const secrets = [...new Set(texts.map(flat))].filter((t) => t.length >= SHORTEST && !/^[•*]+$/.test(t)).sort((a, b) => b.length - a.length);
  if (!secrets.length) return (text) => text;
  const any = new RegExp(`(?<![\\p{L}\\p{N}]|\\d[.,])(?:${secrets.map(pattern).join("|")})(?![\\p{L}\\p{N}]|[.,]\\d)`, "gu");
  return (text) => {
    const line = flat(text);
    const hidden = line.replace(any, REDACTED);
    return hidden === line ? text : hidden;
  };
}

type FieldText = { type: string; autocomplete: string; value: string; options: string[] };

/** What a field holds, and for a dropdown its choices. */
const FIELD_TEXT = `function () {
  const list = this.tagName === 'SELECT';
  return {
    type: this.getAttribute('type') || '',
    autocomplete: this.getAttribute('autocomplete') || '',
    value: list ? [...this.selectedOptions].map((o) => o.label).join(' ') : String(this.value || ''),
    options: list ? [...this.options].flatMap((o) => [o.label, o.text, o.getAttribute('aria-label') || '']) : [],
  };
}`;

/**
 * Fast-path scan for marked secret fields inside a document and its open shadow roots.
 * Uses querySelectorAll('input,textarea,select') + targeted shadow-root discovery instead of
 * allocating querySelectorAll('*') across every DOM node, returning whether any marked secret exists.
 */
const HAS_SECRET_FIELDS = `function () {
  const roots = [this];
  for (let i = 0; i < roots.length; i++) {
    const root = roots[i];
    for (const el of root.querySelectorAll('input, textarea, select')) {
      if ((${IS_SECRET_MARK_JS})(el)) return true;
    }
    const all = root.getElementsByTagName ? root.getElementsByTagName('*') : root.querySelectorAll('*');
    for (let j = 0; j < all.length; j++) {
      const sr = all[j].shadowRoot;
      if (sr) roots.push(sr);
    }
  }
  return false;
}`;

/** The fields marked secret in a document, its open shadow roots included. */
const SECRET_FIELDS = `function () {
  const roots = [this];
  const out = [];
  for (let i = 0; i < roots.length; i++) {
    const root = roots[i];
    for (const el of root.querySelectorAll('input, textarea, select')) {
      if ((${IS_SECRET_MARK_JS})(el)) out.push(el);
    }
    const all = root.getElementsByTagName ? root.getElementsByTagName('*') : root.querySelectorAll('*');
    for (let j = 0; j < all.length; j++) {
      const sr = all[j].shadowRoot;
      if (sr) roots.push(sr);
    }
  }
  return out;
}`;

/**
 * The texts of one frame's secret fields, by its document's node id (or `null` to inspect the
 * session's top-level `document` directly without resolving a DOM node): those marked secret now,
 * which are remembered as such, and those seen as secret before.
 */
export async function secretTexts(tab: Tab, documentId: number | null, session: string | undefined): Promise<string[]> {
  const remembered = rememberedSecrets(tab);
  const prefix = secretKey(0, session).slice(0, -1);
  if (documentId === null) {
    // Fast path for main frame and cross-site frame roots: one evaluate on `document`, skipping
    // DOM.resolveNode and Runtime.releaseObjectGroup when the frame has no secret fields at all.
    const { result } = await tab.sendIn<{ result: { value?: boolean } }>(session, "Runtime.evaluate", {
      expression: `(${HAS_SECRET_FIELDS}).call(document)`,
      returnByValue: true,
    });
    const hasRemembered = [...remembered].some((key) => key.startsWith(prefix));
    if (!result.value && !hasRemembered) return [];
  }
  const objectGroup = `perch-secrets-${++reads}`;
  try {
    return await readSecrets(tab, documentId, session, objectGroup);
  } finally {
    void tab.sendIn(session, "Runtime.releaseObjectGroup", { objectGroup }).catch(() => undefined);
  }
}

let reads = 0;

async function readSecrets(tab: Tab, documentId: number | null, session: string | undefined, objectGroup: string): Promise<string[]> {
  const send = <T>(method: string, params: object) => tab.sendIn<T>(session, method, { ...params, objectGroup });
  const remembered = rememberedSecrets(tab);
  const prefix = secretKey(0, session).slice(0, -1);
  let docObjectId: string;
  if (documentId === null) {
    const doc = await send<{ result: { objectId?: string } }>("Runtime.evaluate", { expression: "document" });
    if (!doc.result.objectId) return [];
    docObjectId = doc.result.objectId;
  } else {
    const doc = await send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId: documentId });
    docObjectId = doc.object.objectId;
  }
  const hasMarked = await send<{ result: { value?: boolean } }>("Runtime.callFunctionOn", {
    objectId: docObjectId,
    functionDeclaration: HAS_SECRET_FIELDS,
    returnByValue: true,
  });
  if (hasMarked.result.value) {
    const fields = await send<{ result: { objectId: string } }>("Runtime.callFunctionOn", { objectId: docObjectId, functionDeclaration: SECRET_FIELDS });
    const { result } = await tab.sendIn<{ result: { name: string; value?: { objectId?: string } }[] }>(session, "Runtime.getProperties", { objectId: fields.result.objectId, ownProperties: true });
    await Promise.all(
      result.map(async ({ name, value }) => {
        if (!/^\d+$/.test(name) || !value?.objectId) return;
        const { node } = await tab.sendIn<{ node: { backendNodeId: number } }>(session, "DOM.describeNode", { objectId: value.objectId });
        remembered.add(secretKey(node.backendNodeId, session));
      }),
    );
  }
  const known = [...remembered].filter((key) => key.startsWith(prefix)).map((key) => Number(key.slice(prefix.length)));
  if (known.length === 0) return [];
  const texts = await Promise.all(
    known.map(async (backendNodeId) => {
      const { object } = await send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId });
      const { value } = (await send<{ result: { value: FieldText } }>("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: FIELD_TEXT, returnByValue: true })).result;
      const attrs = { type: value.type, autocomplete: value.autocomplete };
      // A list of saved cards gives away every choice, also once the page has dropped the marking.
      return [value.value, ...(hasSecretOptions(attrs) || !isSecretField(attrs) ? value.options : [])];
    }).map((read, i) =>
      read.catch((error) => {
        // The page has removed the field, so it is not asked about again.
        if (/No node/i.test(String(error))) remembered.delete(secretKey(known[i]!, session));
        return [] as string[];
      }),
    ),
  );
  // A code typed one digit a box is spelled out by the boxes together.
  const single = texts.map(([value]) => value ?? "").filter((value) => /^\d$/.test(value));
  return [...texts.flat(), single.join("")];
}
