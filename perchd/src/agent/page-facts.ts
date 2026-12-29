/**
 * Facts of the page Guard judges an action by (permissions.ts, PageContext), read from the page
 * itself: whether it can take a payment, whether anything is written that a Post or Reply would
 * send, whether it is a shopping cart. None of it reaches the model.
 */

import { existsSync, realpathSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import { homedir } from "node:os";
import type { Tab } from "../browser/tab";
import type { PageContext } from "./permissions";
import type { ToolContext } from "./tools";

/**
 * `payment` is a way to pay on the page now: a card field, a payment frame, a saved card, or the
 * review step of an order. An address with "checkout" in it is not enough: the shipping step's
 * Continue spends nothing. Same-process frames are looked into, since many editors live in one.
 */
const PAGE_CONTEXT_JS = `(() => {
  const docs = [document];
  for (let i = 0; i < docs.length && docs.length < 12; i++) for (const f of docs[i].querySelectorAll('iframe')) { try { if (f.contentDocument) docs.push(f.contentDocument); } catch {} }
  const all = (sel) => docs.flatMap((d) => [...d.querySelectorAll(sel)]);
  const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const words = (el) => [el.name, el.id, el.getAttribute('aria-label'), el.placeholder, el.getAttribute('autocomplete')].join(' ');
  const inputs = all('input').filter(visible);
  const card = inputs.some((el) => /(^|\\s)cc-(number|csc|exp)/i.test(el.getAttribute('autocomplete') || '') || /card.?number|cardnumber|\\bcvc\\b|\\bcvv\\b|security code|expiration date/i.test(words(el)));
  // A frame with no size is a script's own (Stripe puts one on every page of a shop).
  const shown = (el) => { const r = el.getBoundingClientRect(); return visible(el) && r.width > 20 && r.height > 10; };
  const payFrame = all('iframe').filter(shown).some((f) =>
    /js\\.stripe\\.com|braintree|adyen|paypal|squareup|klarna|affirm|checkout\\.com|payments?\\./i.test(f.src) || /payment|card number|secure (card|checkout)/i.test(f.title || ''));
  const reviewUrl = /\\/pay(ment)?s?(\\/|$)|\\/order\\/(review|confirm)|\\/(cart|booking|checkout)\\/(confirm|review|payment)|\\/buy\\/spc/i.test(location.pathname);
  const saved = /checkout|booking|order|buy|reserv|subscri|billing/i.test(location.pathname) &&
    /\\b(visa|master ?card|amex|american express|discover|card|paypal)\\b[^\\n]{0,20}(ending|\\u2022{2,}|\\*{2,}|\\.{4})/i.test((document.body ? document.body.textContent || '' : '').slice(0, 80000));
  const passwords = inputs.filter((el) => el.type === 'password');
  const newPassword = passwords.some((el) => /new-password/i.test(el.getAttribute('autocomplete') || '')) ||
    (passwords.length >= 2 && passwords.some((el) => /new|confirm/i.test(words(el))));
  const written = all('textarea, [contenteditable=""], [contenteditable=true], [contenteditable=plaintext-only]').some((el) => visible(el) && (el.tagName === 'TEXTAREA' ? el.value : el.innerText || '').trim().length > 0);
  const messageBox = inputs.some((el) => /^(|text)$/.test(el.getAttribute('type') || '') && el.value.trim() && /message|comment|reply|post|chat|caption/i.test(words(el)));
  const cart = /\\/(cart|basket|bag|trolley)(\\/|$|\\.)/i.test(location.pathname);
  return { payment: card || payFrame || reviewUrl || saved, passwordChange: newPassword, draft: written || messageBox, cart };
})()`;

/** What the current page is; nothing known when it cannot be read. A cross-site frame may hold the text box, so "nothing written" is not claimed beside one the agent works in. */
export async function pageContext(ctx: ToolContext): Promise<PageContext> {
  if (!ctx.tab) return {};
  const facts = await ctx.tab.evaluate<PageContext>(PAGE_CONTEXT_JS).catch((): PageContext => ({}));
  if (facts.draft !== false || ctx.tab.frameSessions.size === 0) return facts;
  return (await writtenInFrames(ctx.tab)) ? { ...facts, draft: true } : facts;
}

const WRITTEN_JS = `[...document.querySelectorAll('textarea, [contenteditable=""], [contenteditable=true]')].some((el) => el.getClientRects().length > 0 && (el.tagName === 'TEXTAREA' ? el.value : el.innerText || '').trim().length > 0)`;

/** Whether something is written in a cross-site frame. One that does not answer counts as yes. */
async function writtenInFrames(tab: Tab): Promise<boolean> {
  const answers = await Promise.all(
    [...tab.frameSessions.values()].map((session) =>
      tab.sendIn<{ result: { value?: boolean } }>(session, "Runtime.evaluate", { expression: WRITTEN_JS, returnByValue: true }).then((r) => r.result.value !== false, () => true),
    ),
  );
  return answers.some(Boolean);
}

/**
 * Whether an address is a link on one of the agent's pages, exactly: then the page made it, and it
 * carries nothing the agent read elsewhere. Covers signed file links and search filters.
 */
export async function linkedAddress(ctx: ToolContext, url: string): Promise<boolean> {
  const tabs = [...new Set([ctx.tab, ...ctx.owned, ...ctx.borrowedTabs])].filter((t): t is Tab => Boolean(t && !t.closed));
  const find = `(() => { const want = ${JSON.stringify(url)}; const same = (u) => { try { return new URL(u, location.href).href === new URL(want).href; } catch { return false; } }; return same(location.href) || [...document.querySelectorAll('a[href], iframe[src], embed[src]')].some((el) => same(el.href || el.src)); })()`;
  const answers = await Promise.all(tabs.map((t) => t.evaluate<boolean>(find).catch(() => false)));
  return answers.includes(true);
}

/** Keys, certificates, password stores and dotfiles such as .env: never read, and never uploaded without asking. */
export const SECRET_FILE = /^\.|^id_(rsa|dsa|ecdsa|ed25519)\b|\.(pem|key|p12|pfx|kdbx|keychain(-db)?|asc|gpg|ppk)$/i;
/** Folders whose files are credentials or another app's private data. */
const SECRET_FOLDERS = [".ssh", ".aws", ".gnupg", ".config", ".docker", ".kube", "Library/Keychains", "Library/Application Support", "Library/Cookies"];

/** Whose files an upload sends: ones this chat made, ones holding secrets, or others. The strictest of several wins. */
export function uploadKind(paths: readonly string[], workDir: string): "made" | "secret" | "other" {
  // The real path, so a link in the chat's folder to a key elsewhere is seen for what it is.
  const real = paths.map((p) => (existsSync(p) ? realpathSync(p) : resolve(p)));
  const home = resolve(homedir());
  const secret = (p: string) => SECRET_FILE.test(basename(p)) || SECRET_FOLDERS.some((f) => p.startsWith(resolve(home, f) + sep));
  const work = existsSync(workDir) ? realpathSync(workDir) : resolve(workDir);
  if (real.some(secret)) return "secret";
  return real.length > 0 && real.every((p) => p.startsWith(work + sep)) ? "made" : "other";
}
