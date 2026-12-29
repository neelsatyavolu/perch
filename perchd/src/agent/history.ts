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

/** Characters of outdated tool results, pages, and screenshots kept before clearing: ~25,000 tokens. */
export const STALE_LIMIT = 100_000;
/** What a screenshot counts for, so at most ~5 old ones accumulate before compaction. */
const IMAGE_WEIGHT = 20_000;
/** Non-page tool results larger than this are compacted once superseded by newer results. */
const BULKY_TOOL_CHARS = 1_200;
/** Number of most recent non-page bulky tool results kept intact during compaction. */
const KEEP_RECENT_BULKY = 2;

const PAGE = /(?:^|\n)Page: /;
const isPage = (m: Message) => m.role === "tool" && PAGE.test(m.content);
const isBulkyTool = (m: Message) => m.role === "tool" && !PAGE.test(m.content) && m.content.length > BULKY_TOOL_CHARS;
const hasImage = (m: Message) => m.role !== "assistant" && Boolean(m.image);

function recentBulkyIndices(messages: readonly Message[]): Set<number> {
  const keep = new Set<number>();
  for (let i = messages.length - 1; i >= 0 && keep.size < KEEP_RECENT_BULKY; i--) {
    if (isBulkyTool(messages[i]!)) keep.add(i);
  }
  return keep;
}

/** Keeps the newest page snapshot, newest screenshot, and 2 newest bulky tool outputs in full; older ones shrink to one line. */
export function compact(messages: readonly Message[]): Message[] {
  const lastPage = messages.findLastIndex(isPage);
  const lastImage = messages.findLastIndex(hasImage);
  const keepBulky = recentBulkyIndices(messages);
  return messages.map((m, i) => {
    if (m.role !== "tool") return m;
    let next = m;
    if (isPage(m) && i !== lastPage) {
      const url = m.content.match(/(?:^|\n)Page: .*\((.*)\)\n/)?.[1] ?? "the page";
      const lines = m.content.split("\n").length;
      const note = m.content.slice(0, m.content.search(PAGE)).trim();
      next = { ...next, content: `${note ? `${note}\n` : ""}[older page snapshot of ${url}, ${lines} lines]` };
    } else if (isBulkyTool(m) && !keepBulky.has(i)) {
      const lines = m.content.split("\n").length;
      const preview = m.content.slice(0, 120).replace(/\s+/g, " ").trim();
      next = { ...next, content: `[older ${m.name} output, ${lines} lines (${m.content.length} chars): ${preview}…]` };
    }
    if (next.image && i !== lastImage) next = { ...next, image: undefined, content: `${next.content}\n[older screenshot removed]` };
    return next;
  });
}

/** How much of `messages` is stale pages, bulky tool outputs, and screenshots that newer ones replaced. */
function staleSize(messages: readonly Message[]): number {
  const lastPage = messages.findLastIndex(isPage);
  const lastImage = messages.findLastIndex(hasImage);
  const keepBulky = recentBulkyIndices(messages);
  return messages.reduce((sum, m, i) => {
    if (m.role !== "tool") return sum;
    const staleContent = (isPage(m) && i !== lastPage) || (isBulkyTool(m) && !keepBulky.has(i)) ? m.content.length : 0;
    return sum + staleContent + (m.image && i !== lastImage ? IMAGE_WEIGHT : 0);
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
