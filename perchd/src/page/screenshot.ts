/** Screenshots with secret fields covered, and coordinate input for pages a snapshot cannot describe. */

import type { Tab } from "../browser/tab";
import type { ActionResult } from "./actions";
import { captureLayout, recentLayout } from "./layout";
import { refsFor } from "./refs";
import { isSecretField, rememberedSecrets, secretKey } from "./secrets";

export type Screenshot = { jpegBase64: string; width: number; height: number; viewportWidth: number };
type Box = { x: number; y: number; w: number; h: number };

/** Embedded payment forms (card fields in a provider's iframe): covered whole. */
const PAYMENT_FRAME = /stripe|braintree|adyen|paypal|checkout|payment|squareup|klarna|affirm|card/i;

function quadBox(q: number[], dx = 0, dy = 0): Box {
  const xs = [q[0]!, q[2]!, q[4]!, q[6]!];
  const ys = [q[1]!, q[3]!, q[5]!, q[7]!];
  return { x: dx + Math.min(...xs), y: dy + Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

async function boxesOf(tab: Tab, session: string | undefined, ids: number[], dx = 0, dy = 0): Promise<Box[]> {
  const all = await Promise.all(
    ids.map((backendNodeId) =>
      tab
        .sendIn<{ quads: number[][] }>(session, "DOM.getContentQuads", { backendNodeId })
        .then((r) => r.quads.map((q) => quadBox(q, dx, dy)))
        .catch(() => [] as Box[]),
    ),
  );
  return all.flat();
}

/** Secret fields inside one cross-site iframe, in page coordinates. */
async function crossSiteBoxes(tab: Tab, frameId: string, session: string, remembered: Set<string>): Promise<Box[]> {
  const owner = await tab.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId }).catch(() => null);
  if (!owner) return [];
  const { quads } = await tab.send<{ quads: number[][] }>("DOM.getContentQuads", { backendNodeId: owner.backendNodeId }).catch(() => ({ quads: [] as number[][] }));
  const frame = quads[0] ? quadBox(quads[0]) : null;
  if (!frame) return [];
  const { root } = await tab.sendIn<{ root: { nodeId: number } }>(session, "DOM.getDocument", { depth: -1, pierce: true });
  const { nodeIds } = await tab.sendIn<{ nodeIds: number[] }>(session, "DOM.querySelectorAll", { nodeId: root.nodeId, selector: "input" });
  const checked = await Promise.all(
    nodeIds.map(async (nodeId) => {
      const [{ attributes }, { node }] = await Promise.all([
        tab.sendIn<{ attributes: string[] }>(session, "DOM.getAttributes", { nodeId }),
        tab.sendIn<{ node: { backendNodeId: number } }>(session, "DOM.describeNode", { nodeId }),
      ]);
      const attrs: Record<string, string> = {};
      for (let i = 0; i + 1 < attributes.length; i += 2) attrs[attributes[i]!.toLowerCase()] = attributes[i + 1]!;
      const key = secretKey(node.backendNodeId, session);
      if (isSecretField(attrs)) remembered.add(key);
      return remembered.has(key) ? node.backendNodeId : null;
    }),
  );
  const ids = checked.filter((id): id is number => id !== null);
  return boxesOf(tab, session, ids, frame.x, frame.y);
}

/**
 * Page-coordinate boxes of every secret field: in the page, its same-process iframes and shadow
 * roots (found through DOMSnapshot), in cross-site iframes (through their own sessions), plus
 * any payment iframe, covered whole.
 */
async function secretBoxes(tab: Tab): Promise<Box[]> {
  const layout = recentLayout(tab) ?? (await captureLayout(tab));
  const remembered = rememberedSecrets(tab);
  const ids = new Set<number>();
  for (const key of remembered) if (key.startsWith("main:")) ids.add(Number(key.slice(5)));
  for (const [id, attrs] of layout.attrs) {
    const isFrame = "src" in attrs || "srcdoc" in attrs || attrs.title !== undefined;
    if (isSecretField(attrs)) {
      ids.add(id);
      remembered.add(secretKey(id));
    } else if (isFrame && PAYMENT_FRAME.test(`${attrs.src ?? ""} ${attrs.title ?? ""} ${attrs.name ?? ""}`)) ids.add(id);
  }
  const page = await boxesOf(tab, undefined, [...ids]);
  const frames = await Promise.all([...tab.frameSessions].map(([frameId, session]) => crossSiteBoxes(tab, frameId, session, remembered).catch(() => [] as Box[])));
  return [...page, ...frames.flat()].filter((b) => b.w > 0 && b.h > 0);
}

const cover = (boxes: Box[]) => `(() => {
  for (const b of ${JSON.stringify(boxes)}) {
    const el = document.createElement('div');
    el.setAttribute('data-perch-mask', '');
    el.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;background:#000;left:' + b.x + 'px;top:' + b.y + 'px;width:' + b.w + 'px;height:' + b.h + 'px';
    document.documentElement.appendChild(el);
  }
})()`;
const UNCOVER = "document.querySelectorAll('[data-perch-mask],[data-perch-badge]').forEach((el) => el.remove())";

type RefBadge = { ref: string; x: number; y: number; w: number; h: number };

const annotate = (badges: RefBadge[]) => `(() => {
  for (const b of ${JSON.stringify(badges)}) {
    const box = document.createElement('div');
    box.setAttribute('data-perch-badge', '');
    box.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;border:1.5px solid #4C8DFF;border-radius:3px;box-sizing:border-box;left:' + b.x + 'px;top:' + b.y + 'px;width:' + b.w + 'px;height:' + b.h + 'px';
    const tag = document.createElement('span');
    tag.textContent = b.ref;
    tag.style.cssText = 'position:absolute;top:-1px;left:-1px;background:#4C8DFF;color:#fff;font:600 10px/12px ui-monospace,monospace;padding:1px 3px;border-radius:2px;';
    box.appendChild(tag);
    document.documentElement.appendChild(box);
  }
})()`;

async function refBadges(tab: Tab, viewW: number, viewH: number): Promise<RefBadge[]> {
  const entries = refsFor(tab).entries().filter(([, t]) => !t.session).slice(0, 80);
  const raw = await Promise.all(
    entries.map(async ([ref, target]) => {
      const { quads } = await tab.send<{ quads: number[][] }>("DOM.getContentQuads", { backendNodeId: target.backendNodeId }).catch(() => ({ quads: [] as number[][] }));
      const q = quads[0];
      if (!q) return null;
      const b = quadBox(q);
      if (b.w < 4 || b.h < 4 || b.x + b.w < 0 || b.y + b.h < 0 || b.x > viewW || b.y > viewH) return null;
      return { ref, x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h) };
    }),
  );
  return raw.filter((b): b is RefBadge => b !== null);
}

export async function screenshot(tab: Tab, opts: { maxWidth?: number; quality?: number; annotated?: boolean; selector?: string } = {}): Promise<Screenshot> {
  const { cssVisualViewport: view } = await tab.send<{ cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number } }>(
    "Page.getLayoutMetrics",
  );
  let clipX = view.pageX;
  let clipY = view.pageY;
  let clipW = view.clientWidth;
  let clipH = view.clientHeight;
  if (opts.selector) {
    const rect = await tab
      .evaluate<{ x: number; y: number; w: number; h: number } | null>(
        `(() => {
          const el = document.querySelector(${JSON.stringify(opts.selector)});
          if (!el) return null;
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          const r = el.getBoundingClientRect();
          return r.width > 4 && r.height > 4 ? { x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height } : null;
        })()`,
      )
      .catch(() => null);
    if (rect) {
      clipX = Math.max(0, rect.x);
      clipY = Math.max(0, rect.y);
      clipW = Math.min(2400, rect.w);
      clipH = Math.min(2400, rect.h);
    }
  }
  const scale = opts.maxWidth && clipW > opts.maxWidth ? opts.maxWidth / clipW : 1;
  const [boxes, badges] = await Promise.all([
    secretBoxes(tab),
    opts.annotated ? refBadges(tab, view.clientWidth, view.clientHeight) : Promise.resolve([] as RefBadge[]),
  ]);
  if (badges.length) await tab.evaluate(annotate(badges));
  if (boxes.length) await tab.evaluate(cover(boxes));
  try {
    const { data } = await tab.send<{ data: string }>("Page.captureScreenshot", {
      format: "jpeg",
      quality: opts.quality ?? 82,
      // The clip is in page coordinates: start at the scroll position, not the top of the page.
      clip: { x: clipX, y: clipY, width: clipW, height: clipH, scale },
    });
    return { jpegBase64: data, width: Math.round(clipW * scale), height: Math.round(clipH * scale), viewportWidth: view.clientWidth };
  } finally {
    if (boxes.length || badges.length) await tab.evaluate(UNCOVER).catch(() => undefined);
  }
}

export async function clickAt(tab: Tab, x: number, y: number): Promise<ActionResult> {
  try {
    for (const [type, extra] of [
      ["mouseMoved", {}],
      ["mousePressed", { button: "left", buttons: 1, clickCount: 1 }],
      ["mouseReleased", { button: "left", buttons: 0, clickCount: 1 }],
    ] as const) {
      await tab.send("Input.dispatchMouseEvent", { type, x, y, ...extra });
    }
    return { ok: true, note: `clicked at ${Math.round(x)}, ${Math.round(y)}` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Moves the mouse to a point and leaves it there, so a hover menu or tooltip stays open. */
export async function hoverAt(tab: Tab, x: number, y: number): Promise<ActionResult> {
  try {
    await tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    return { ok: true, note: `pointed at ${Math.round(x)}, ${Math.round(y)}` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function typeText(tab: Tab, text: string): Promise<ActionResult> {
  try {
    await tab.send("Input.insertText", { text });
    return { ok: true, note: `typed ${text.length} characters` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
