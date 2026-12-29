/**
 * Finding where to point the mouse at an element: in view, visible, and not covered by something
 * else. Pages often scroll smoothly, pin headers over content, or hide native controls behind
 * styled labels; each of those is handled here so a click lands where a person's would.
 */

import type { Tab } from "../browser/tab";
import { call, callForObject, describe, type Node } from "./node";

export type Point = { x: number; y: number };
type Live = { objectId: string; session?: string };

/** Another element would get the click: a dialog, a banner, or the page's own drawing of a control. */
export class CoveredError extends Error {
  constructor(message: string, readonly cover: Live) {
    super(message);
  }
}

const STABLE_TRIES = 12;
const STABLE_MS = 16;
/** Scrolls without animation, whatever the page's scroll-behavior says. */
const SCROLL_TO_CENTRE = "function () { const el = this.nodeType === 1 ? this : this.parentElement; if (el) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); }";
const CLIPPED = "the element is hidden or clipped on screen; scroll its container or open the panel it is in";

export async function mouse(tab: Tab, type: string, point: Point, extra: object = {}): Promise<void> {
  await tab.send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, ...extra });
}

export async function clickAtPoint(tab: Tab, point: Point): Promise<void> {
  await mouse(tab, "mouseMoved", point);
  await mouse(tab, "mousePressed", point, { button: "left", buttons: 1, clickCount: 1 });
  await mouse(tab, "mouseReleased", point, { button: "left", buttons: 0, clickCount: 1 });
}

/** Top-left of a cross-site iframe's content box in page coordinates. */
export async function frameOffset(tab: Tab, owner: number | undefined): Promise<Point> {
  if (owner === undefined) return { x: 0, y: 0 };
  const { quads } = await tab.send<{ quads: number[][] }>("DOM.getContentQuads", { backendNodeId: owner });
  const q = quads[0];
  return q ? { x: Math.min(q[0]!, q[6]!), y: Math.min(q[1]!, q[3]!) } : { x: 0, y: 0 };
}

/** The centre of the element's first box with an area, in its own frame's coordinates. */
async function boxCentre(tab: Tab, node: Node): Promise<Point | null> {
  const { quads } = await tab
    .sendIn<{ quads: number[][] }>(node.session, "DOM.getContentQuads", { objectId: node.objectId })
    .catch(() => ({ quads: [] as number[][] }));
  const quad = quads.find((q) => Math.abs((q[4]! - q[0]!) * (q[5]! - q[1]!)) > 1);
  return quad ? { x: (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4, y: (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4 } : null;
}

/** The element's centre in page coordinates; polls until it stops moving when `wait` is set (after scrolling). */
async function settledCentre(tab: Tab, node: Node, wait = false): Promise<Point | null> {
  let last = await boxCentre(tab, node);
  if (wait) {
    for (let i = 0; i < STABLE_TRIES && last; i++) {
      await Bun.sleep(STABLE_MS);
      const next = await boxCentre(tab, node);
      if (next && Math.abs(next.x - last.x) < 1 && Math.abs(next.y - last.y) < 1) break;
      last = next;
    }
  }
  if (!last) return null;
  const offset = await frameOffset(tab, node.owner);
  return { x: offset.x + last.x, y: offset.y + last.y };
}

/** The element's centre if it is on screen now, without scrolling; otherwise null. */
export async function onScreen(tab: Tab, node: Node): Promise<Point | null> {
  const point = await settledCentre(tab, node);
  return point && (await inViewport(tab, point)) ? point : null;
}

async function inViewport(tab: Tab, point: Point): Promise<boolean> {
  const [w, h] = await tab.evaluate<[number, number]>("[innerWidth, innerHeight]");
  return point.x >= 0 && point.y >= 0 && point.x < w && point.y < h;
}

export async function scrollToCentre(tab: Tab, node: Node): Promise<void> {
  if (node.owner !== undefined) {
    const { object } = await tab.send<{ object: { objectId?: string } }>("DOM.resolveNode", { backendNodeId: node.owner }).catch(() => ({ object: {} as { objectId?: string } }));
    if (object.objectId) await call(tab, { objectId: object.objectId }, SCROLL_TO_CENTRE).catch(() => undefined);
  }
  await call(tab, node, SCROLL_TO_CENTRE).catch(() => undefined);
}

/**
 * The element a click at a viewport point would reach, from the target's own document: the point
 * is moved into same-process iframes, and open shadow roots are entered. (DOM.getNodeForLocation
 * takes document coordinates, so it misses on any scrolled page; elementFromPoint does not.)
 */
const ELEMENT_AT = `function (x, y) {
  const deepest = (doc) => { let el = doc.elementFromPoint(x, y); while (el && el.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(x, y); if (!inner || inner === el) break; el = inner; } return el; };
  const frames = [];
  for (let w = (this.ownerDocument || document).defaultView; w && w.frameElement; w = w.parent) frames.unshift(w.frameElement);
  for (const f of frames) {
    // Each same-process iframe on the way down is hit-tested in its parent first, so an overlay
    // in a parent page counts as a cover.
    const hit = deepest(f.ownerDocument);
    if (hit !== f) return hit;
    const r = f.getBoundingClientRect(); x -= r.left + f.clientLeft; y -= r.top + f.clientTop;
  }
  return deepest(this.ownerDocument || document);
}`;

/**
 * Whether the hit is the target, inside it, inside a label for it (custom checkboxes), or the host
 * of a closed shadow root the target is in (elementFromPoint stops at such hosts).
 */
const RECEIVES = `function (other) {
  for (let n = other; n; n = n.parentNode || n.host) { if (n === this) return true; if (n.tagName === 'LABEL' && n.control === this) return true; }
  for (let n = this; n; ) { if (n.parentNode) n = n.parentNode; else if (n.host) { n = n.host; if (n === other) return true; } else break; }
  return false;
}`;

/**
 * Whether the cover is the element's own drawing: a date or price laid over its cell. It sits in
 * the same small box, so a click on it is what a person would do. Checkboxes and radios are left
 * out: their drawing may not toggle them (toggleHiddenControl).
 */
const DRAWN_OVER = `function (cover) {
  if (this.tagName === 'INPUT' && /^(checkbox|radio)$/.test(this.type)) return false;
  const box = this.parentElement;
  if (!box || !box.contains(cover) || cover.contains(this) || cover.closest('a[href], button, input, select, textarea, [role=button], dialog, [role=dialog]')) return false;
  // Something with an action of its own is another control, however small the box.
  const own = cover.closest('[role=link], [role=menuitem], [role=tab], [role=checkbox], [role=switch], [tabindex]');
  if (own && own !== box && box.contains(own)) return false;
  // A drawing that handles the click itself says what its cell says ("24", "$40"), never a word of its own ("Pay").
  const acts = cover.closest('[onclick]');
  const name = ((this.getAttribute('aria-label') || '') + ' ' + (this.innerText || '')).toLowerCase();
  if (acts && acts !== box && box.contains(acts) && ((acts.innerText || '').toLowerCase().match(/\\p{L}{2,}/gu) || []).some((word) => !name.includes(word))) return false;
  const area = (el) => { const r = el.getBoundingClientRect(); return r.width * r.height; };
  return area(box) <= 2 * area(this);
}`;

/**
 * Combined hit-test + receives + drawn-over check in a single CDP round-trip.
 * Returns "ok" when the click hits the target, "clipped" when off-screen/empty, or "covered"
 * (only then do we fetch the covering element's objectId to describe it).
 */
const HIT_CHECK = `function (x, y) {
  const elAt = ${ELEMENT_AT};
  const receives = ${RECEIVES};
  const drawnOver = ${DRAWN_OVER};
  const hit = elAt.call(this, x, y);
  if (!hit) return 'clipped';
  if (receives.call(this, hit)) return 'ok';
  try { if (drawnOver.call(this, hit)) return 'ok'; } catch {}
  return 'covered';
}`;

/** The element that would get a click at the point instead of the node, or undefined if the node gets it. */
async function coverAt(tab: Tab, node: { objectId: string; session?: string }, point: Point): Promise<string | undefined> {
  const verdict = await call<string>(tab, node, HIT_CHECK, [point.x, point.y]);
  if (verdict === "ok") return undefined;
  if (verdict === "clipped") throw new Error(CLIPPED);
  const hit = await callForObject(tab, node, ELEMENT_AT, [point.x, point.y]);
  if (!hit) throw new Error(CLIPPED);
  return hit;
}

/** Calls `fn` on the node with another live element as its argument, for a yes or no. */
async function askAbout(tab: Tab, node: Live, fn: string, other: string): Promise<boolean> {
  const { result } = await tab.sendIn<{ result: { value?: boolean } }>(node.session, "Runtime.callFunctionOn", { objectId: node.objectId, functionDeclaration: fn, arguments: [{ objectId: other }], returnByValue: true });
  return result.value === true;
}

/** Throws "covered by …" when another element would receive a click at the point. */
async function assertHittable(tab: Tab, target: Node, point: Point): Promise<void> {
  let cover: Live | undefined;
  if (target.owner !== undefined) {
    // A cross-site iframe: its element in the page must get the click before anything inside it.
    const { object } = await tab.send<{ object: { objectId?: string } }>("DOM.resolveNode", { backendNodeId: target.owner });
    const ownerCover = object.objectId ? await coverAt(tab, { objectId: object.objectId }, point) : undefined;
    if (ownerCover) cover = { objectId: ownerCover };
  }
  if (!cover) {
    // Then hit-test in the frame's own coordinates and session.
    const offset = await frameOffset(tab, target.owner);
    const inner = await coverAt(tab, target, { x: point.x - offset.x, y: point.y - offset.y });
    if (inner) cover = { objectId: inner, session: target.session };
  }
  if (!cover) return;
  const what = await describe(tab, cover);
  // Dialogs and banners are the usual covers, and they can be closed.
  const hint = /^(dialog|alertdialog|iframe|div|section|aside|element)( |$)/.test(what) ? "; close it first (its Close, Reject or X button), or press Escape" : "";
  throw new CoveredError(`covered by ${what}${hint}`, cover);
}

/**
 * A point inside the element that a click would reach. Scrolls it to the middle of the screen when
 * it is off screen, or when something pinned (a header, a banner) covers it where it is.
 */
export async function aim(tab: Tab, node: Node, opts: { hitTest?: boolean } = {}): Promise<Point> {
  const hitTest = opts.hitTest ?? true;
  const [initial, viewport] = await Promise.all([settledCentre(tab, node, false), tab.evaluate<[number, number]>("[innerWidth, innerHeight]")]);
  const fits = (p: Point | null) => Boolean(p && p.x >= 0 && p.y >= 0 && p.x < viewport[0] && p.y < viewport[1]);
  let point = initial;
  let centred = false;
  if (!fits(point)) {
    await scrollToCentre(tab, node);
    centred = true;
    point = await settledCentre(tab, node, true);
  }
  if (!point) throw new Error("the element is not visible");
  if (!fits(point)) throw new Error(CLIPPED);
  if (!hitTest) return point;
  try {
    await assertHittable(tab, node, point);
    return point;
  } catch (error) {
    if (!centred) {
      await scrollToCentre(tab, node);
      const again = await settledCentre(tab, node, true);
      if (!again) throw error;
      const hit = await assertHittable(tab, node, again).then(() => true, () => false);
      if (hit) return again;
    }
    // Its middle is covered, but a part of it may show beside the cover (a floating chat button, a side panel).
    const beside = await clearPoint(tab, node);
    if (beside) return beside;
    throw error;
  }
}

/** Whether a point is on another control inside the element (Delete at the end of a mail's row), which would get the click. */
async function onInnerControl(tab: Tab, node: Node, point: Point): Promise<boolean> {
  const offset = await frameOffset(tab, node.owner);
  const hit = await callForObject(tab, node, ELEMENT_AT, [point.x - offset.x, point.y - offset.y]);
  return !hit || (await askAbout(tab, node, INNER_CONTROL, hit).catch(() => true));
}

const INNER_CONTROL = `function (hit) {
  const control = hit.closest('a[href], button, input, select, textarea, summary, [role=button], [role=link], [role=menuitem], [role=checkbox], [role=switch], [onclick]');
  return Boolean(control && control !== this && this.contains(control));
}`;

/** Where to try, as shares of the element's width and height, when its middle is covered. */
const ASIDE: readonly (readonly [number, number])[] = [[0.15, 0.5], [0.85, 0.5], [0.5, 0.2], [0.5, 0.8], [0.3, 0.5], [0.7, 0.5]];
/** An element smaller than this has no other part worth trying. */
const MIN_ASIDE = 24;

async function clearPoint(tab: Tab, node: Node): Promise<Point | null> {
  const { quads } = await tab.sendIn<{ quads: number[][] }>(node.session, "DOM.getContentQuads", { objectId: node.objectId }).catch(() => ({ quads: [] as number[][] }));
  const q = quads[0];
  if (!q) return null;
  const [left, top, width, height] = [q[0]!, q[1]!, q[4]! - q[0]!, q[5]! - q[1]!];
  if (width < MIN_ASIDE && height < MIN_ASIDE) return null;
  const offset = await frameOffset(tab, node.owner);
  for (const [x, y] of ASIDE) {
    const point = { x: offset.x + left + width * x, y: offset.y + top + height * y };
    if (!(await inViewport(tab, point))) continue;
    if ((await assertHittable(tab, node, point).then(() => true, () => false)) && !(await onInnerControl(tab, node, point))) return point;
  }
  return null;
}

/** For a native checkbox or radio: its first visible label, as a live object id. */
const VISIBLE_LABEL = `function () {
  if (this.tagName !== 'INPUT' || !/^(checkbox|radio)$/.test(this.type) || this.disabled) return null;
  return [...(this.labels || [])].find((l) => l.getClientRects().length > 0 && getComputedStyle(l).visibility !== 'hidden') || null;
}`;

/**
 * Whether a cover is part of the control's own widget: inside its label or its parent element (the
 * styled box a site draws over a hidden input). A page-wide parent does not count.
 */
const OWN_WIDGET = `function (cover) {
  const inside = (root) => { for (let n = cover; n; n = n.parentNode || n.host) if (n === root) return true; return false; };
  const doc = this.ownerDocument;
  const parent = this.parentElement;
  if (parent && parent !== doc.body && parent !== doc.documentElement && inside(parent)) return true;
  return [...(this.labels || [])].some(inside);
}`;

/** A cover that is not the control's own drawing (a dialog, a banner) blocks the click: rethrown. */
async function rethrowForeignCover(tab: Tab, node: Node, error: unknown): Promise<void> {
  if (!(error instanceof CoveredError)) return;
  const own = await tab
    .sendIn<{ result: { value?: boolean } }>(node.session, "Runtime.callFunctionOn", {
      objectId: node.objectId,
      functionDeclaration: OWN_WIDGET,
      arguments: [{ objectId: error.cover.objectId }],
      returnByValue: true,
    })
    .then(({ result }) => result.value === true)
    .catch(() => false);
  if (!own) throw error;
}

/**
 * Sites hide native checkboxes and radios and draw their own. When the control itself cannot be
 * clicked (`why` is the error from aiming at it), click its visible label as a person would, or
 * toggle the control so the page gets its normal click and change events. A dialog or banner over
 * the control or its label is never clicked through: its "covered by" error is rethrown. Returns
 * false for anything that is not such a control.
 */
export async function toggleHiddenControl(tab: Tab, node: Node, why: unknown): Promise<boolean> {
  const isControl = await call<boolean>(tab, node, "function () { return this.tagName === 'INPUT' && /^(checkbox|radio)$/.test(this.type) && !this.disabled; }");
  if (!isControl) return false;
  await rethrowForeignCover(tab, node, why);
  const label = await callForObject(tab, node, VISIBLE_LABEL);
  if (label) {
    try {
      const point = await aim(tab, { ...node, objectId: label });
      await clickAtPoint(tab, point);
      return true;
    } catch (error) {
      await rethrowForeignCover(tab, node, error);
      // Otherwise fall back to toggling the control itself.
    }
  }
  await call(tab, node, "function () { this.click(); }");
  return true;
}

/**
 * The visible box of an editor that types through a hidden field (math editors, code editors):
 * the nearest ancestor, a few levels up, with an area a person could click. Null for anything else.
 */
const EDITOR_BOX = `function () {
  if (this.tagName !== 'TEXTAREA' && this.tagName !== 'INPUT') return null;
  const r = this.getBoundingClientRect();
  if (r.width > 2 && r.height > 2) return null;
  const doc = this.ownerDocument;
  let n = this.parentElement;
  for (let i = 0; n && i < 4 && n !== doc.body && n !== doc.documentElement; i++, n = n.parentElement) {
    const b = n.getBoundingClientRect();
    if (b.width > 4 && b.height > 4) return n;
  }
  return null;
}`;

/**
 * A text field the page hides behind its own drawing of the editor (MathQuill's answer boxes, code
 * editors): a person clicks the editor, so Perch does too. Returns false for anything else.
 */
export async function clickHiddenEditor(tab: Tab, node: Node, why: unknown): Promise<boolean> {
  if (!(why instanceof Error) || !/^the element is (not visible|hidden or clipped)/.test(why.message)) return false;
  const box = await callForObject(tab, node, EDITOR_BOX).catch(() => undefined);
  if (!box) return false;
  await clickAtPoint(tab, await aim(tab, { ...node, objectId: box }));
  return true;
}

/** Links and buttons, which a script click works on like a person's. */
const IS_LINK_OR_BUTTON = `function () {
  if (this.disabled) return false;
  return this.matches('a[href], button, input[type=button], input[type=submit], input[type=reset], summary, [role=button], [role=link], [role=menuitem], [role=tab]');
}`;
/**
 * Whether the element is clipped where it was aimed at, not covered by something else: the hit is
 * its own container, or its centre lies outside a container that hides overflow (a closed menu).
 */
const CLIPPED_THERE = `function (cover) {
  for (let n = this; n; n = n.parentNode || n.host) if (n === cover) return true;
  const r = this.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;
  const doc = this.ownerDocument;
  for (let n = this.parentElement; n && n !== doc.body && n !== doc.documentElement; n = n.parentElement) {
    const s = getComputedStyle(n);
    if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
    const b = n.getBoundingClientRect();
    if (x < b.left || x > b.right || y < b.top || y > b.bottom) return true;
  }
  return false;
}`;
/**
 * Whether a cover is a small widget floating over the page (a chat bubble, a "back to top"
 * button), not a dialog or banner that wants an answer: pinned to the window, under a third of it,
 * and not a dialog. The page under it is still in use, so a person would press on past it.
 */
const FLOATING = `function () {
  if (this.closest('dialog, [role=dialog], [role=alertdialog], [aria-modal=true]')) return false;
  let pinned = null;
  for (let n = this; n && n.nodeType === 1; n = n.parentElement) if (getComputedStyle(n).position === 'fixed') pinned = n;
  if (!pinned) return false;
  const doc = this.ownerDocument;
  if (/cookie|consent|gdpr|modal|overlay|dialog|paywall/i.test([pinned.id, pinned.className, this.id, this.className, this.title].join(' '))) return false;
  // The whole of what is pinned counts: a small line of text can sit in a layer over the full page.
  const r = pinned.getBoundingClientRect();
  return r.width * r.height < 0.33 * doc.defaultView.innerWidth * doc.defaultView.innerHeight;
}`;

export const SCRIPT_CLICK = "with a script click: it is off screen, hidden, clipped (perhaps in a closed menu) or under a floating widget, so check the page changed as you expected";

/**
 * A link or button that cannot be pointed at (`why` is the error from aiming): off screen even
 * after scrolling, with no box (in a closed menu), clipped by its container, or under its own
 * card's drawing or a floating chat widget. It gets the element's own click, as the page would from a person. A dialog or
 * banner over it is never clicked through: its "covered by" error is rethrown, as for checkboxes.
 * Returns false for anything that is not a link or button.
 */
export async function clickHiddenTarget(tab: Tab, node: Node, why: unknown): Promise<boolean> {
  const clickable = await call<boolean>(tab, node, IS_LINK_OR_BUTTON).catch(() => false);
  if (!clickable) return false;
  if (why instanceof CoveredError) {
    const clipped = await tab
      .sendIn<{ result: { value?: boolean } }>(node.session, "Runtime.callFunctionOn", { objectId: node.objectId, functionDeclaration: CLIPPED_THERE, arguments: [{ objectId: why.cover.objectId }], returnByValue: true })
      .then(({ result }) => result.value === true)
      .catch(() => false);
    const floating = !clipped && (await call<boolean>(tab, why.cover, FLOATING).catch(() => false));
    if (!clipped && !floating) await rethrowForeignCover(tab, node, why);
  } else if (!(why instanceof Error) || !/^the element is (not visible|hidden or clipped)/.test(why.message)) {
    return false;
  }
  await call(tab, node, "function () { this.click(); }");
  return true;
}
