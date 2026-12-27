/**
 * What a control's label says it does, for Guard (permissions.ts). A label is a command only when
 * it starts with one: "Delete draft" deletes, "Select transfer type", "Blog post" and "How do I
 * delete my account?" do not. Reading any mention of such a word as the command is what used to
 * make Guard stop on filters, headings and menu items.
 */

/** What a consequential action does; the second look (guard-check.ts) treats each differently. */
export type Effect =
  | "send" // reaches other people or the public
  | "delete" // cannot be undone
  | "account" // closes, leaves or cancels something, or takes someone's access away
  | "authorize" // gives an app or a person access
  | "hand-in" // a final submission: an application, an assignment
  | "book" // starts or moves along a booking or order, on a page that shows no way to pay
  | "upload" // a file leaves the Mac
  | "address" // an address long enough to carry data out
  | "unknown"; // nobody could tell what it does

/** Icon-font glyphs, arrows and punctuation drawn before a label. */
const LEADING_MARKS = /^[^\p{L}\p{N}$€£¥₹]+/u;
/** Words that come before the command without changing it: "Yes, delete it", "Save and publish", "Click to send". */
const FILLER = /^(?:yes|ok|okay|confirm|please|permanently|now|just|finally|click|tap|press|here|to|and|&|i want to|go ahead(?: and)?|(?:save|review|finish|continue|proceed|agree|accept|approve|close|check)(?=,? (?:and|&|to) )|,)\b[\s,:&-]*/i;

/** The label from its command word on. */
export function command(label: string): string {
  let rest = label.replace(/\s+/g, " ").replace(LEADING_MARKS, "").trim();
  for (let i = 0; i < 6; i++) {
    const next = rest.replace(FILLER, "").replace(LEADING_MARKS, "");
    if (next === rest || !next) break;
    rest = next;
  }
  return rest;
}

const SUBMITTED = "application|assignment|homework|exam|test|claim|report|request|proposal|essay|paper|submission|entry|for (?:review|grading|approval)";
const YOUR = "(?:my |your |the |this |an? |all )?";

const COMMANDS: readonly [Effect, RegExp][] = [
  ["account", new RegExp(`^(?:deactivate\\b|close ${YOUR}account|cancel ${YOUR}(?:account|subscription|membership|plan|order|reservation|booking|appointment)|remove ${YOUR}(?:members?|users?|people|person|collaborators?|access|account|admin|everyone)\\b|leave ${YOUR}(?:group|team|organi[sz]ation|workspace|server|channel|meeting)|revoke\\b|transfer ownership|make (?:owner|admin))`, "i")],
  ["delete", /^(?:delete|erase|discard|trash|empty (?:the )?(?:trash|bin)|move to (?:the )?(?:trash|bin)|factory reset)\b/i],
  ["authorize", /^(?:authori[sz]e|grant|allow (?:access|all|app)|give access)\b|^allow$/i],
  ["hand-in", new RegExp(`^(?:turn (?:it )?in|hand (?:it )?in|submit ${YOUR}(?:final )?(?:${SUBMITTED}))\\b`, "i")],
  ["send", /^(?:send|publish|go live|push live|make (?:it )?(?:live|public)|deploy|unpublish|broadcast|merge|transfer(?! (?:type|options?|details|times?|services?|student|credits?)\b))\b/i],
];
/**
 * Commands that open a box to write in on most sites ("Reply", "Share", "New post") and send what
 * was written on others. They send when the page holds something written.
 */
const OPENERS = /^(?:reply|respond|forward|share|invite|post|repost|comment|add (?:a )?(?:comment|reply)|message|email|text|tweet|dm)\b(?! (?:type|code|id|office|settings|options|history)\b)/i;
/** Whether a label only opens a box to write in, or a menu of ways to share. */
export const isOpener = (label: string): boolean => OPENERS.test(command(label));
/** Strong command words count anywhere in a short label ("Message send", "Draft: delete"), unless it starts by looking or choosing. */
const STRONG: readonly [Effect, RegExp][] = [
  ["delete", /\b(?:delete|erase|discard)\b/i],
  ["send", /\b(?:send|publish|deploy)\b/i],
];
const LOOKS = /^(?:select|choose|pick|view|show|open|see|read|search|filter|sort|go|back|undo|don'?t|do not|never|no|not|hide|close|expand|collapse|download|copy|preview|browse|learn|about|how|recently|scheduled|edit|cancel|keep|stop|un\w+)\b/i;
const SHORT_WORDS = 3;

/**
 * The consequence a label commands, or null. `draft`: whether the page holds something written that
 * an opener would send; undefined when that is not known, which counts as yes.
 */
export function effectOf(label: string, draft?: boolean): Effect | null {
  const said = command(label);
  for (const [effect, words] of COMMANDS) if (words.test(said)) return effect;
  if (OPENERS.test(said)) return draft === false ? null : "send";
  if (LOOKS.test(said) || said.split(" ").length > SHORT_WORDS) return null;
  return STRONG.find(([, words]) => words.test(said))?.[0] ?? null;
}

const MONEY = "(?:us|ca|a)?[$€£¥₹]\\s?\\d";
/** Spends money wherever it is: no page is needed to know what "Place order" does. */
const PAYS = new RegExp(
  [
    `^(?:securely |instantly )?(?:pay|buy|purchase)\\b(?! (?:later|attention|stubs?|periods?|rates?|scales?|grades?|history)\\b)`,
    `^(?:place|submit|complete|confirm|finali[sz]e|make|authori[sz]e) ${YOUR}(?:order|purchase|payment|donation)\\b`,
    `\\b(?:and|&) (?:pay|buy|purchase|place order)\\b`,
    `^donate ${MONEY}`,
    `^(?:price:? *)?${MONEY}[\\d,.]*$`,
    `\\bfor ${MONEY}`,
    `\\bsubscribe\\b.*${MONEY}`,
    `^add to order\\b.*${MONEY}`,
    `\\b(?:1|one)[- ]click\\b.*\\b(?:buy|order|purchase|pay|checkout)\\b`,
  ].join("|"),
  "i",
);
/** Wallet buttons, named by the brand alone: one press can charge the account behind it. */
const WALLET = /^(?:check ?out with |continue with |use )?(?:(?:apple|google|g|shop|amazon|samsung|meta|cash ?app) ?pay|paypal|venmo|klarna|afterpay|affirm|clearpay|link by stripe)\b/i;
/** `opens`: the control is a link, which outside a checkout only leads to the brand's page. */
export const isWallet = (label: string, opens: boolean, payable: boolean): boolean => WALLET.test(label.trim()) && (!opens || payable);
/**
 * Commits to something a saved card may be charged for, with nothing on the page to show it: a
 * booking's last button, a one-click rental, a trial that turns into a plan.
 */
const COMMITS = new RegExp(
  `^(?:(?:complete|confirm|finali[sz]e|submit) ${YOUR}(?:booking|reservation|checkout)|request to book|rent (?:this|it|now|for|e-?book)|pre[- ]?order|start ${YOUR}(?:\\S+ )?trial|try \\S+ free|(?:yes, )?subscribe (?:now|today)|yes, subscribe|upgrade (?:now|to|my|plan))\\b`,
  "i",
);
/** Usually opens a form or a list of times, and spends nothing itself. "Check out" only opens the checkout, so it is not here. */
const BOOKS = /^(?:book|reserve|rent|order|get (?:it|this)|donate|upgrade|(?:complete|confirm|submit) (?:my |your |the )?(?:appointment|registration))\b/i;
/** Names what it adds to a bill that is paid later: "Continue ($19.99)", "Add late checkout ($30)". */
const PRICED = new RegExp(`^(?:add|extend|renew|continue|next|proceed|confirm|complete|submit|start|unlock)\\b.*${MONEY}`, "i");
/** On a page that can take a payment, these finish it. */
const FINISHES = /^(?:confirm|complete|submit|place|order|book|reserve|finish|agree|authori[sz]e|donate|start|subscribe|upgrade|rent|check ?out|request|continue|next|proceed|done|ok|okay|yes|save)\b/i;
const CARTS = /^add(?: it| this| them| one| all| items?)? to (?:my |your |the )?(?:cart|bag|basket|trolley)\b(?!.*\b(?:and|&) (?:buy|pay|check ?out|purchase)\b)/i;

/**
 * Whether a label spends money: "pays" when it does or may, "books" when it leads to a payment
 * that a later click makes, else null. `payable`: the page shows a way to pay (a card field, a
 * saved card, a payment frame), where the button that moves on is often the one that charges.
 */
export function moneyOf(label: string, payable: boolean): "pays" | "books" | null {
  // Icons drawn before the label are dropped; words before the command are kept for "and pay".
  const whole = label.replace(/\s+/g, " ").replace(LEADING_MARKS, "").trim();
  if (CARTS.test(whole)) return null;
  const either = (words: RegExp) => words.test(whole) || words.test(command(whole));
  if (either(PAYS) || either(COMMITS)) return "pays";
  if (payable && (either(FINISHES) || either(PRICED))) return "pays";
  return either(BOOKS) || either(PRICED) ? "books" : null;
}

const PASSWORD = /\b(?:change|update|reset|save|set) (?:my |your |the )?(?:new )?password\b/i;
export const changesPassword = (label: string): boolean => PASSWORD.test(label);
/** Buttons that send a password form. */
export const advances = (label: string): boolean => /\b(?:continue|next|confirm|complete|submit|save|update|done|apply|finish|proceed|change|set|verify)\b/i.test(label);
