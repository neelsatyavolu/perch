/**
 * Scrolling with the mouse wheel, and saying what happened: how far the page (or the panel under
 * the pointer) moved, whether more content loaded, and whether the end was reached. Lists that
 * load as you scroll are common, and an agent that cannot tell "loading" from "the end" stops early.
 */

import type { Tab } from "../browser/tab";
import { mouse } from "./pointing";

type ScrollState = { top: number; height: number; client: number; panel: boolean };

/** What the wheel at a point scrolls: the nearest scrollable box under it, or the page. */
const STATE_AT = (x: number, y: number) => `(() => {
  const page = document.scrollingElement || document.documentElement;
  let el = document.elementFromPoint(${x}, ${y});
  for (; el && el !== page && el !== document.body; el = el.parentElement) {
    const s = getComputedStyle(el);
    if (/(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 2) break;
  }
  const box = el && el !== document.body && el !== page ? el : page;
  return { top: box.scrollTop, height: box.scrollHeight, client: box.clientHeight, panel: box !== page };
})()`;

const MOVE_WAIT_MS = 500;
/** The same when there is nowhere left to scroll that way. */
const EDGE_WAIT_MS = 150;
/** How long to wait at the end for a list that loads more as you reach it: with nothing loading, after its request came back, or while one is open. */
const GROW_WAIT_MS = 700;
const GROW_LOADING_MS = 4000;
/** A list may have started loading a moment before this scroll, from the last one. */
const JUST_BEFORE_MS = 1500;
const POLL_MS = 50;

const atEnd = (s: ScrollState) => s.top + s.client >= s.height - 2;

/** How long a wheel event may wait for the page to take it before scrolling by script instead. */
const WHEEL_WAIT_MS = 3000;

/** Scrolls what the wheel at a point would scroll, by script: for pages that stopped taking input. */
const SCROLL_BY = (x: number, y: number, dy: number) => `(() => {
  const page = document.scrollingElement || document.documentElement;
  let el = document.elementFromPoint(${x}, ${y});
  for (; el && el !== page && el !== document.body; el = el.parentElement) {
    const s = getComputedStyle(el);
    if (/(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 2) break;
  }
  (el && el !== document.body && el !== page ? el : page).scrollBy(0, ${dy});
})()`;

/**
 * A wheel event, or a scripted scroll when the page has not taken the event in a few seconds:
 * input waits for a drawn frame, and a covered or busy window may not draw one for a long time.
 */
async function wheelOrScript(tab: Tab, point: { x: number; y: number }, delta: number): Promise<void> {
  const wheel = mouse(tab, "mouseWheel", point, { deltaX: 0, deltaY: delta }).then(() => true);
  wheel.catch(() => undefined);
  const late = new Promise<false>((resolve) => setTimeout(() => resolve(false), WHEEL_WAIT_MS));
  if (await Promise.race([wheel, late])) return;
  await tab.evaluate(SCROLL_BY(point.x, point.y, delta));
}

/** Scrolls with the wheel at a point, the middle of the window by default. */
export async function wheelScroll(tab: Tab, dy: number | undefined, at?: { x: number; y: number }): Promise<string> {
  const [w, h] = await tab.evaluate<[number, number]>("[innerWidth, innerHeight]");
  const point = at ? { x: Math.round(at.x), y: Math.round(at.y) } : { x: Math.round(w / 2), y: Math.round(h / 2) };
  const read = () => tab.evaluate<ScrollState>(STATE_AT(point.x, point.y));
  const before = await read();
  const delta = dy ?? h * 0.8;
  const begun = Date.now();
  await wheelOrScript(tab, point, delta);
  // Wait for it to start moving, then for it to stop (wheel scrolling can be animated).
  let after = before;
  const limit = (delta > 0 && atEnd(before)) || (delta < 0 && before.top <= 0) ? EDGE_WAIT_MS : MOVE_WAIT_MS;
  for (const started = Date.now(); Date.now() - started < limit; ) {
    await Bun.sleep(POLL_MS);
    const next = await read();
    if (next.top !== before.top && next.top === after.top) break;
    after = next;
  }
  const where = after.panel ? "the scrollable panel" : "the page";
  const loading = delta > 0 && atEnd(after) && tab.loadingSince(begun - JUST_BEFORE_MS);
  if (after.top === before.top && !loading) {
    return delta > 0 && atEnd(after) ? `${where} did not move: it is at the end` : delta < 0 && after.top <= 0 ? `${where} did not move: it is at the top` : `${where} did not move`;
  }
  const position = after.top === before.top ? `${where} did not move: it was at the end` : `scrolled ${where} to ${Math.round(after.top)} of ${Math.round(after.height)} px`;
  if (delta <= 0 || !atEnd(after)) return position;
  // At the end: give a lazy list time to add more.
  let grown = after;
  const reached = Date.now();
  for (let quiet = reached; Date.now() - quiet < GROW_WAIT_MS && Date.now() - reached < GROW_LOADING_MS; ) {
    await Bun.sleep(POLL_MS);
    if (tab.loadingSince(begun - JUST_BEFORE_MS)) quiet = Date.now();
    grown = await read();
    if (grown.height > after.height) break;
  }
  return grown.height > after.height
    ? `${position}; more content loaded at the end (now ${Math.round(grown.height)} px), so scroll again for more`
    : `${position}; this is the end of ${where}`;
}
