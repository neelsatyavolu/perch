/**
 * What an approval card shows from the page around a click: the values its form sends, and the
 * total of a purchase. Both are read only when a card will be shown.
 */

import type { ToolCall } from "../models/types";
import { call as callOn, liveNode } from "../page/node";
import { refsFor } from "../page/refs";
import type { ToolContext } from "./tools";

const REF = /^e\d{1,7}$/;

/**
 * Runs with `this` as the clicked element. Its own form is the one that goes out; a button outside
 * every form gets the focused field's form, or the page's only one. A box or option that isn't
 * ticked sends nothing, so it isn't listed.
 */
const FORM_FN = `function () {
  const el = this.nodeType === 1 ? this : this.parentElement;
  const isSecret = (f) => f.type === 'password' || /(^|\\s)(cc-|one-time-code|current-password|new-password)/i.test(f.getAttribute('autocomplete') || '');
  const form = el && (el.form || el.closest('form')) || document.activeElement && document.activeElement.form || (document.forms.length === 1 ? document.forms[0] : null);
  if (!form) return '';
  const flat = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const labelled = (f) => {
    const label = f.labels && f.labels[0];
    if (!label) return '';
    const copy = label.cloneNode(true);
    copy.querySelectorAll('input, select, textarea, button').forEach((c) => c.remove());
    return flat(copy.textContent).replace(/\\s*:$/, '');
  };
  return [...form.elements]
    .filter((f) => f.name && !/^(hidden|submit|image|button|reset)$/.test(f.type) && f.value && (!/^(checkbox|radio)$/.test(f.type) || f.checked))
    .slice(0, 8)
    .map((f) => {
      const label = labelled(f);
      if (f.type === 'radio') return f.name + ': ' + (label || f.value);
      const shown = isSecret(f) ? '••••' : f.type === 'checkbox' ? 'Yes' : f.tagName === 'SELECT' && f.selectedOptions[0] ? flat(f.selectedOptions[0].textContent) : String(f.value);
      return (label || f.name) + ': ' + shown.slice(0, 120);
    })
    .join('; ');
}`;

/** The clicked element's form as "Label: value; Label: value", or "" when there is none to read. */
export async function formValues(ctx: ToolContext, call: ToolCall): Promise<string> {
  const ref = call.args.ref;
  if (!ctx.tab || typeof ref !== "string" || !REF.test(ref)) return "";
  try {
    return (await callOn<string | null>(ctx.tab, await liveNode(ctx.tab, refsFor(ctx.tab), ref), FORM_FN)) ?? "";
  } catch {
    // The card still names the button and the site.
    return "";
  }
}

const AMOUNT = String.raw`(?:(?:US|CA|AU|NZ|HK|S)?[$€£¥₹₩]\s?\d[\d.,]*\d|(?:US|CA|AU|NZ|HK|S)?[$€£¥₹₩]\s?\d|\d[\d.,]*\s?(?:€|円|USD|EUR|GBP|JPY|CAD|AUD)(?!\w))`;
/** Names only the sum to pay carries; a plain "total" can also be one line's. */
const FINAL = new RegExp(String.raw`\b(?:grand total|order total|total due|amount due|total to pay|total price|total amount)\b[^\d$€£¥₹₩]{0,30}?(${AMOUNT})`, "gi");
const TOTAL = new RegExp(String.raw`(?<!sub[\s-]?)\btotal\b[^\d$€£¥₹₩]{0,30}?(${AMOUNT})`, "gi");

/** The one total in a page's text, or undefined when there is none or the page shows several: no amount beats a wrong one. */
export function totalIn(text: string): string | undefined {
  const flat = text.replace(/\s+/g, " ");
  for (const pattern of [FINAL, TOTAL]) {
    const found = new Set([...flat.matchAll(pattern)].map((m) => m[1]!.trim()));
    if (found.size) return found.size === 1 ? [...found][0] : undefined;
  }
  return undefined;
}

/** What the page says a purchase comes to. */
export async function pageTotal(ctx: ToolContext): Promise<string | undefined> {
  const text = await ctx.tab?.evaluate<string>("(document.body && document.body.innerText || '').slice(0, 60000)").catch(() => "");
  return text ? totalIn(text) : undefined;
}
