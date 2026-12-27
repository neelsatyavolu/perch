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

/** Replaces each of the texts wherever it stands on its own: a code of 123 is not taken out of $1,234. */
export function hider(texts: readonly string[]): (text: string) => string {
  const secrets = [...new Set(texts.map(flat))].filter((t) => t.length >= SHORTEST && !/^[•*]+$/.test(t)).sort((a, b) => b.length - a.length);
  if (!secrets.length) return (text) => text;
  const any = new RegExp(`(?<![\\p{L}\\p{N}]|\\d[.,])(?:${secrets.map(escaped).join("|")})(?![\\p{L}\\p{N}]|[.,]\\d)`, "gu");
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
    options: list ? [...this.options].map((o) => o.label) : [],
  };
}`;

/** The fields marked secret in a document, its open shadow roots included. */
const SECRET_FIELDS = `function () {
  const roots = [this];
  const out = [];
  for (let i = 0; i < roots.length; i++) for (const el of roots[i].querySelectorAll('*')) {
    if (el.shadowRoot) roots.push(el.shadowRoot);
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && (${IS_SECRET_MARK_JS})(el)) out.push(el);
  }
  return out;
}`;

/**
 * The texts of one frame's secret fields, by its document's node id: those marked secret now,
 * which are remembered as such, and those seen as secret before.
 */
export async function secretTexts(tab: Tab, documentId: number, session: string | undefined): Promise<string[]> {
  const send = <T>(method: string, params: object) => tab.sendIn<T>(session, method, params);
  const remembered = rememberedSecrets(tab);
  const document = await send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId: documentId });
  const fields = await send<{ result: { objectId: string } }>("Runtime.callFunctionOn", { objectId: document.object.objectId, functionDeclaration: SECRET_FIELDS });
  const { result } = await send<{ result: { name: string; value?: { objectId?: string } }[] }>("Runtime.getProperties", { objectId: fields.result.objectId, ownProperties: true });
  await Promise.all(
    result.map(async ({ name, value }) => {
      if (!/^\d+$/.test(name) || !value?.objectId) return;
      const { node } = await send<{ node: { backendNodeId: number } }>("DOM.describeNode", { objectId: value.objectId });
      remembered.add(secretKey(node.backendNodeId, session));
    }),
  );
  const prefix = secretKey(0, session).slice(0, -1);
  const known = [...remembered].filter((key) => key.startsWith(prefix)).map((key) => Number(key.slice(prefix.length)));
  const texts = await Promise.all(
    known.map(async (backendNodeId) => {
      const { object } = await send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId });
      const { value } = (await send<{ result: { value: FieldText } }>("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: FIELD_TEXT, returnByValue: true })).result;
      const attrs = { type: value.type, autocomplete: value.autocomplete };
      // A list of saved cards gives away every choice, also once the page has dropped the marking.
      return [value.value, ...(hasSecretOptions(attrs) || !isSecretField(attrs) ? value.options : [])];
    }).map((read) => read.catch(() => [] as string[])), // The page has removed the field.
  );
  return texts.flat();
}
