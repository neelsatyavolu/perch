/** Element positions and form-field attributes from one DOMSnapshot call. */

import type { Tab } from "../browser/tab";

export type Rect = { y: number; h: number };
export type Layout = {
  rects: Map<number, Rect>;
  attrs: Map<number, Record<string, string>>;
  mainNodes: Set<number>;
  /** The document, html and body: their boxes are viewport-sized, so they never count as off screen. */
  roots: Set<number>;
  /**
   * Fixed and sticky elements and every ancestor of one. A cookie banner is often a fixed box
   * inside a container placed at the end of a long page; the container must not be pruned.
   */
  pinned: Set<number>;
  /**
   * Elements a person would see as clickable: the outermost element of a cursor: pointer run that
   * is not a link, button or form field. Custom suggestion lists, chips and menus are often only this.
   */
  clickable: Set<number>;
  /** Non-control elements with computed opacity: 0 (hidden banners, closed fade popovers, off-state alerts). */
  hidden: Set<number>;
  scrollY: number;
  viewHeight: number;
  title: string;
  url: string;
};

/** Elements whose attributes are kept: form fields (secret detection) and iframes (payment frames). */
const FIELD_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT", "IFRAME"]);
const ROOT_TAGS = new Set(["#document", "HTML", "BODY"]);
/** Tags that are interactive in the accessibility tree already, or whose control is. */
const NATIVE_CONTROLS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "LABEL", "SUMMARY", "OPTION", "#text", "HTML", "BODY"]);

type Doc = {
  nodes: { backendNodeId: number[]; nodeName: number[]; attributes: number[][]; parentIndex: number[] };
  layout: { nodeIndex: number[]; bounds: number[][]; styles: number[][] };
};

const recentLayouts = new WeakMap<Tab, { layout: Layout; loads: number; at: number }>();
const LAYOUT_CACHE_MS = 1500;

/** Returns a freshly captured layout for this tab if still current (same document, within 1.5s). */
export function recentLayout(tab: Tab): Layout | null {
  const hit = recentLayouts.get(tab);
  if (!hit || hit.loads !== tab.documentLoads || Date.now() - hit.at > LAYOUT_CACHE_MS) return null;
  return hit.layout;
}

export async function captureLayout(tab: Tab): Promise<Layout> {
  const [snap, view] = await Promise.all([
    tab.send<{ documents: Doc[]; strings: string[] }>("DOMSnapshot.captureSnapshot", { computedStyles: ["position", "cursor", "opacity"] }),
    tab.evaluate<[number, number, string, string]>("[scrollY, innerHeight, document.title || '', location.href || '']"),
  ]);
  const layout: Layout = { rects: new Map(), attrs: new Map(), mainNodes: new Set(), roots: new Set(), pinned: new Set(), clickable: new Set(), hidden: new Set(), scrollY: view[0], viewHeight: view[1], title: view[2] ?? "", url: view[3] ?? "" };
  snap.documents.forEach((doc, docIndex) => {
    const ids = doc.nodes.backendNodeId;
    if (docIndex === 0) for (const id of ids) layout.mainNodes.add(id);
    doc.layout.nodeIndex.forEach((nodeIndex, i) => {
      const bounds = doc.layout.bounds[i];
      const id = ids[nodeIndex];
      if (bounds && id !== undefined) layout.rects.set(id, { y: bounds[1] ?? 0, h: bounds[3] ?? 0 });
      const position = snap.strings[doc.layout.styles[i]?.[0] ?? -1];
      if (position === "fixed" || position === "sticky") {
        for (let n = nodeIndex; n >= 0 && n !== undefined; n = doc.nodes.parentIndex[n] ?? -1) {
          const nodeId = ids[n];
          if (nodeId === undefined || layout.pinned.has(nodeId)) break;
          layout.pinned.add(nodeId);
        }
      }
      // Track opacity: 0 containers/text so invisible banners & closed fade popovers don't pollute snapshots.
      // Keep native INPUT controls (custom checkboxes, radios, file inputs are often styled opacity: 0).
      const opacity = snap.strings[doc.layout.styles[i]?.[2] ?? -1];
      if (opacity === "0" && id !== undefined) {
        const tag = snap.strings[doc.nodes.nodeName[nodeIndex] ?? -1] ?? "";
        if (tag !== "INPUT" && tag !== "SELECT" && tag !== "TEXTAREA") layout.hidden.add(id);
      }
    });
    markClickable(doc, snap.strings, layout.clickable);
    doc.nodes.nodeName.forEach((nameIndex, i) => {
      const id = ids[i];
      const tag = snap.strings[nameIndex] ?? "";
      if (id !== undefined && ROOT_TAGS.has(tag)) layout.roots.add(id);
      if (id === undefined || !FIELD_TAGS.has(tag)) return;
      const pairs = doc.nodes.attributes[i] ?? [];
      const attrs: Record<string, string> = {};
      for (let k = 0; k + 1 < pairs.length; k += 2) attrs[(snap.strings[pairs[k]!] ?? "").toLowerCase()] = snap.strings[pairs[k + 1]!] ?? "";
      layout.attrs.set(id, attrs);
    });
  });
  recentLayouts.set(tab, { layout, loads: tab.documentLoads, at: Date.now() });
  return layout;
}

/** Above, on, or below the window of one screen above to three screens below the scroll position. */
export function placement(layout: Layout, backendNodeId: number | undefined): "above" | "near" | "below" {
  if (backendNodeId === undefined || !layout.mainNodes.has(backendNodeId) || layout.roots.has(backendNodeId) || layout.pinned.has(backendNodeId)) return "near";
  const rect = layout.rects.get(backendNodeId);
  if (!rect) return "near";
  if (rect.y + rect.h < layout.scrollY - layout.viewHeight) return "above";
  if (rect.y > layout.scrollY + 3 * layout.viewHeight) return "below";
  return "near";
}

/** Adds the outermost cursor: pointer elements of one document that are not native controls. */
function markClickable(doc: Doc, strings: string[], out: Set<number>): void {
  const pointer = new Set<number>();
  const laidOut = new Set(doc.layout.nodeIndex);
  doc.layout.nodeIndex.forEach((nodeIndex, i) => {
    if (strings[doc.layout.styles[i]?.[1] ?? -1] === "pointer") pointer.add(nodeIndex);
  });
  for (const nodeIndex of pointer) {
    const tag = strings[doc.nodes.nodeName[nodeIndex] ?? -1] ?? "";
    if (NATIVE_CONTROLS.has(tag)) continue;
    // The cursor is inherited, so only the element where the pointer run starts counts.
    let parent = doc.nodes.parentIndex[nodeIndex] ?? -1;
    while (parent >= 0 && !laidOut.has(parent)) parent = doc.nodes.parentIndex[parent] ?? -1;
    if (parent >= 0 && pointer.has(parent)) continue;
    const id = doc.nodes.backendNodeId[nodeIndex];
    if (id !== undefined) out.add(id);
  }
}
