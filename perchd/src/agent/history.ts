/**
 * What the model is sent of the task so far. Providers keep the start of a request they have seen
 * before and read it again for a tenth of the price and in no time, but only while it is the same to
 * the byte; and the newest Claude models refuse their own reasoning back once anything before it has
 * changed. So the history only grows, with old pages left in it, until they take up STALE_LIMIT; then
 * all of them shrink to a line at once, and it grows again from there.
 *
 * A model on the user's own computer has little room and no such discount: for it the old pages go at
 * every step.
 */

import type { Message } from "../models/types";

/** Characters of outdated pages and screenshots kept before they are cleared: about 50,000 tokens. */
export const STALE_LIMIT = 200_000;
/** What a screenshot counts for, so at most ten old ones are sent. */
const IMAGE_WEIGHT = 20_000;

const PAGE = /(?:^|\n)Page: /;
const isPage = (m: Message) => m.role === "tool" && PAGE.test(m.content);
const hasImage = (m: Message) => m.role !== "assistant" && Boolean(m.image);

/** Keeps only the newest page snapshot and screenshot in full; older ones become one line. */
export function compact(messages: readonly Message[]): Message[] {
  const lastPage = messages.findLastIndex(isPage);
  const lastImage = messages.findLastIndex(hasImage);
  return messages.map((m, i) => {
    if (m.role !== "tool") return m;
    let next = m;
    if (isPage(m) && i !== lastPage) {
      const url = m.content.match(/(?:^|\n)Page: .*\((.*)\)\n/)?.[1] ?? "the page";
      const lines = m.content.split("\n").length;
      const note = m.content.slice(0, m.content.search(PAGE)).trim();
      next = { ...next, content: `${note ? `${note}\n` : ""}[older page snapshot of ${url}, ${lines} lines]` };
    }
    if (next.image && i !== lastImage) next = { ...next, image: undefined, content: `${next.content}\n[older screenshot removed]` };
    return next;
  });
}

/** How much of `messages` is pages and screenshots that a newer one has replaced. */
function staleSize(messages: readonly Message[]): number {
  const lastPage = messages.findLastIndex(isPage);
  const lastImage = messages.findLastIndex(hasImage);
  return messages.reduce((sum, m, i) => {
    if (m.role !== "tool") return sum;
    return sum + (isPage(m) && i !== lastPage ? m.content.length : 0) + (m.image && i !== lastImage ? IMAGE_WEIGHT : 0);
  }, 0);
}

/** The reasoning belongs to the history it was written in, so it goes when that changes. */
function withoutReasoning(m: Message): Message {
  if (m.role !== "assistant" || !m.reasoning) return m;
  const { reasoning: _, ...rest } = m;
  return rest;
}

export class History {
  private sent: readonly Message[];

  constructor(first: readonly Message[], private readonly opts: { short: boolean; limit?: number }) {
    this.sent = first;
  }

  add(message: Message): void {
    this.sent = [...this.sent, message];
  }

  /** The messages for the next request. */
  messages(): Message[] {
    if (this.opts.short) this.sent = compact(this.sent);
    else if (staleSize(this.sent) > (this.opts.limit ?? STALE_LIMIT)) this.sent = compact(this.sent).map(withoutReasoning);
    return [...this.sent];
  }
}
