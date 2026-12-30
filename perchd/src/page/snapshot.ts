/**
 * A compact text view of a page for the model, built from the accessibility tree.
 *
 *   - heading "Inbox" [level=1]
 *   - button "Compose" [ref=e3]
 *   - textbox "To" [ref=e7] value="maya@chenstudio.co"
 *   - row "#100001 | $4.00"
 *     - link "View order 1" [ref=e12]
 *   - … 9,940 more below
 *
 * Interactive elements get refs. Only content within one screen above and two below the
 * scroll position is listed unless `full` is set. Secret fields always show "••••".
 */

import type { Tab } from "../browser/tab";
import { captureLayout, placement, type Layout } from "./layout";
import { RefTable, refsFor } from "./refs";
import { hider, secretTexts } from "./secret-text";
import { hasSecretOptions, isSecretField, REDACTED, rememberedSecrets, secretKey } from "./secrets";

export type Snapshot = { text: string; refs: RefTable; omitted: number; title?: string; url?: string };
export const DEFAULT_BUDGET = 12_000;
/**
 * A full snapshot was asked for, so it gets more room. In benchmark runs, of the full snapshots the
 * default cut, the median page came to about 20,000 characters and 84% fit in 30,000 (about 7,500
 * tokens); agents that were cut pulled up to 20,000 characters of innerText through the REPL instead.
 */
export const FULL_BUDGET = 30_000;
const TEXT_LIMIT = 160;
/** Page text is what the agent reads, so a paragraph is cut only when it is very long. */
const PARAGRAPH_LIMIT = 2_000;

const INTERACTIVE = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "menuitem",
  "menuitemcheckbox", "menuitemradio", "tab", "option", "slider", "spinbutton", "treeitem",
  "Date", "DateTime", "InputTime",
]);
/** Chromium's internal roles for date and time inputs, shown as one field each. */
const ROLE_NAMES: Record<string, string> = { Date: "date", DateTime: "datetime", InputTime: "time" };
/** Interactive roles that can contain more interactive elements (nested tree items). */
const NESTING = new Set(["treeitem"]);
const VALUED = new Set(["textbox", "searchbox", "combobox", "spinbutton", "slider", "Date", "DateTime", "InputTime"]);
const CONTAINERS = new Set([
  "navigation", "main", "search", "dialog", "alertdialog", "region", "form", "status", "alert",
  "complementary", "contentinfo", "banner", "table", "list", "menu", "menubar", "tablist", "toolbar", "tree", "grid", "listbox",
]);
const NAME_ONLY_CONTAINERS = new Set(["region", "form", "list", "banner", "contentinfo"]);

type AXValue = { value?: unknown };
type AXNode = {
  nodeId: string;
  ignored?: boolean;
  role?: AXValue;
  name?: AXValue;
  value?: AXValue;
  properties?: { name: string; value: AXValue }[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
};
export type FrameTree = { frame: { id: string }; childFrames?: FrameTree[] };
/**
 * One frame's accessibility tree. A cross-site iframe has its own session, its owning iframe
 * element in the page, and its own field attributes (node ids repeat across processes).
 */
type Tree = { frameId: string; nodes: Map<string, AXNode>; root: AXNode | undefined; session?: string; owner?: number; attrs?: Map<number, Record<string, string>> };

export type SnapshotOptions = {
  budget?: number;
  full?: boolean;
  /** Keep only interactive controls, headings, alerts/status and their containers (~60-75% smaller). */
  interactive?: boolean;
  /** Scope the snapshot to the subtree of a CSS selector (e.g. '[role="dialog"]', 'main'). */
  selector?: string;
  /** Scope the snapshot to the subtree of an existing ref (e.g. 'e12'). */
  ref?: string;
};

type Ctx = {
  trees: Map<string, Tree>;
  secrets: Set<string>;
  frameOwners: Map<number, string>;
  layout: Layout;
  refs: RefTable;
  full: boolean;
  interactive: boolean;
  omitted: number;
};

async function scopeBackendNodeId(tab: Tab, refs: RefTable, opts: SnapshotOptions): Promise<{ backendNodeId: number; session?: string } | null> {
  if (opts.ref) {
    try {
      const target = refs.resolve(opts.ref);
      return { backendNodeId: target.backendNodeId, session: target.session };
    } catch {
      return null;
    }
  }
  if (!opts.selector) return null;
  const { root } = await tab.send<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 0 });
  const { nodeId } = await tab.send<{ nodeId: number }>("DOM.querySelector", { nodeId: root.nodeId, selector: opts.selector }).catch(() => ({ nodeId: 0 }));
  if (!nodeId) return null;
  const { node } = await tab.send<{ node: { backendNodeId: number } }>("DOM.describeNode", { nodeId }).catch(() => ({ node: { backendNodeId: 0 } }));
  return node.backendNodeId ? { backendNodeId: node.backendNodeId } : null;
}

export async function snapshot(tab: Tab, opts: SnapshotOptions = {}): Promise<Snapshot> {
  const budget = opts.budget ?? (opts.full ? FULL_BUDGET : DEFAULT_BUDGET);
  const refs = refsFor(tab);
  refs.syncGeneration(tab.documentLoads);
  const scoped = opts.ref || opts.selector ? await scopeBackendNodeId(tab, refs, opts) : null;
  if ((opts.ref || opts.selector) && !scoped) {
    return { text: `- (no element matched ${opts.ref ? `ref ${opts.ref}` : `selector "${opts.selector}"`})`, refs, omitted: 0 };
  }
  const mainSecrets = secretTexts(tab, null, undefined).catch(() => [] as string[]);
  const [, { frameTree }, , layout] = await Promise.all([
    ensureDom(tab),
    tab.send<{ frameTree: FrameTree }>("Page.getFrameTree"),
    enableAccessibility(tab, undefined),
    captureLayout(tab),
  ]);
  const inProcess = flattenFrames(frameTree);
  const crossSite = [...tab.frameSessions.keys()].filter((id) => !inProcess.includes(id));
  const frames = [...inProcess, ...crossSite];
  const full = opts.full ?? Boolean(scoped);
  const crossSecrets = crossSite.map((id) => secretTexts(tab, null, tab.frameSessions.get(id)).catch(() => [] as string[]));
  const owners = frames.length > 1 ? await frameOwners(tab, frames.slice(1)) : new Map<number, string>();
  const trees = await loadTrees(tab, frames, layout, full, owners);
  await fillMissingAttrs(tab, trees, layout);
  const ctx: Ctx = { trees, secrets: rememberedSecrets(tab), frameOwners: owners, layout, refs, full, interactive: Boolean(opts.interactive), omitted: 0 };
  await hideSecretNames(ctx, tab, frames[0]!, [mainSecrets, ...crossSecrets]);
  if (scoped) {
    for (const tree of trees.values()) {
      if ((tree.session ?? undefined) !== (scoped.session ?? undefined)) continue;
      for (const node of tree.nodes.values()) {
        if (node.backendDOMNodeId === scoped.backendNodeId) {
          const lines = renderNode(ctx, tree, node, 0);
          return { ...fitBudget(lines, budget, ctx.omitted, ctx.refs, full), title: layout.title, url: layout.url };
        }
      }
    }
    return { text: `- (matched element has no accessible subtree)`, refs, omitted: 0, title: layout.title, url: layout.url };
  }
  const main = trees.get(frames[0]!)!;
  const lines = main.root ? renderChildren(ctx, main, main.root, 0) : [];
  return { ...fitBudget(lines, budget, ctx.omitted, ctx.refs, full), title: layout.title, url: layout.url };
}

export function flattenFrames(tree: FrameTree): string[] {
  return [tree.frame.id, ...(tree.childFrames ?? []).flatMap(flattenFrames)];
}

const enabled = new WeakMap<Tab, Set<string>>();
const domPrepared = new WeakMap<Tab, number>();

async function ensureDom(tab: Tab): Promise<void> {
  if (domPrepared.get(tab) === tab.documentLoads) return;
  await tab.send("DOM.getDocument", { depth: 0 });
  domPrepared.set(tab, tab.documentLoads);
}

async function enableAccessibility(tab: Tab, session: string | undefined): Promise<void> {
  let sessions = enabled.get(tab);
  if (!sessions) enabled.set(tab, (sessions = new Set()));
  const key = session ?? "main";
  if (sessions.has(key)) return;
  await tab.sendIn(session, "Accessibility.enable");
  sessions.add(key);
}

/** Leaf roles whose children add nothing to the snapshot. */
const LEAVES = new Set([...[...INTERACTIVE].filter((r) => !NESTING.has(r)), "StaticText", "img"]);

/**
 * Value-bearing fields the layout pass found no attributes for (for example in frames it did not
 * capture) get them from DOM.describeNode, so secret detection never fails open.
 */
async function fillMissingAttrs(tab: Tab, trees: Map<string, Tree>, layout: Layout): Promise<void> {
  const work: Promise<void>[] = [];
  for (const tree of trees.values()) {
    const store = tree.session ? (tree.attrs ??= new Map()) : layout.attrs;
    for (const node of tree.nodes.values()) {
      const id = node.backendDOMNodeId;
      if (id === undefined || !VALUED.has(str(node.role)) || store.has(id)) continue;
      work.push(
        tab
          .sendIn<{ node: { attributes?: string[] } }>(tree.session, "DOM.describeNode", { backendNodeId: id })
          .then(({ node: described }) => {
            const pairs = described.attributes ?? [];
            const attrs: Record<string, string> = {};
            for (let i = 0; i + 1 < pairs.length; i += 2) attrs[pairs[i]!.toLowerCase()] = pairs[i + 1]!;
            store.set(id, attrs);
          })
          .catch(() => undefined),
      );
    }
  }
  await Promise.all(work);
}

/** Pages with up to this many DOM nodes get their accessibility tree in one call. */
const ONE_CALL_NODES = 30_000;

/**
 * Fetches the accessibility tree, keeping only nodes near the viewport. Each CDP call waits its
 * turn on the page's main thread, which on a page still running its scripts can take 0.5 s, so
 * the tree comes in one call (Amazon's 8,700 nodes in about 1 s, where a call per node took 14 s)
 * and is walked here. A very large page is fetched level by level instead, opening only nodes
 * near the viewport: a full fetch of a 10,000-row page takes about 7 s.
 *
 * Perch itself is told which nodes are far from the viewport and leaves out what is in them, so
 * there one call does for a page of any size.
 */
async function loadTree(tab: Tab, frameId: string, layout: Layout, full: boolean, session?: string, far?: number[]): Promise<Tree> {
  await enableAccessibility(tab, session);
  const all =
    full || far || session !== undefined || layout.mainNodes.size <= ONE_CALL_NODES
      ? await tab
          .sendIn<{ nodes: AXNode[] }>(session, "Accessibility.getFullAXTree", { frameId, ...(far ? { far } : {}) })
          .then(({ nodes }) => new Map(nodes.map((n) => [n.nodeId, n])))
          .catch(() => null)
      : null;
  const fetched = all ? [...all.values()] : [];
  const root = fetched.find((n) => !n.parentId) ?? fetched[0] ?? (await tab.sendIn<{ node: AXNode }>(session, "Accessibility.getRootAXNode", { frameId })).node;
  const children = (n: AXNode): Promise<AXNode[]> =>
    all
      ? Promise.resolve((n.childIds ?? []).flatMap((id) => all.get(id) ?? []))
      : tab.sendIn<{ nodes: AXNode[] }>(session, "Accessibility.getChildAXNodes", { id: n.nodeId, frameId }).then((r) => r.nodes);
  const nodes = new Map<string, AXNode>([[root.nodeId, root]]);
  let frontier = [root];
  while (frontier.length > 0) {
    const open = frontier.filter(
      // A cross-site frame is loaded in full: its node ids are not in the page's layout.
      (n) => (n.childIds?.length ?? 0) > 0 && (!LEAVES.has(str(n.role)) || (all !== null && str(n.role) === "combobox")) && (full || session !== undefined || placement(layout, n.backendDOMNodeId) === "near"),
    );
    const results = await Promise.all(open.map(children));
    frontier = [];
    for (const batch of results) {
      for (const node of batch) {
        if (nodes.has(node.nodeId)) continue;
        nodes.set(node.nodeId, node);
        frontier.push(node);
      }
    }
  }
  return { frameId, nodes, root, ...(session ? { session } : {}) };
}

async function loadTrees(tab: Tab, frames: string[], layout: Layout, full: boolean, owners: Map<number, string>): Promise<Map<string, Tree>> {
  const trees = new Map<string, Tree>();
  const ownerOf = new Map([...owners].map(([owner, frameId]) => [frameId, owner]));
  const far = tab.conn.farNodes && !full ? [...layout.mainNodes].filter((id) => placement(layout, id) !== "near") : undefined;
  await Promise.all(
    frames.map(async (frameId) => {
      try {
        const session = tab.frameSessions.get(frameId);
        // The layout covers the page itself; frames come whole.
        const tree = await loadTree(tab, frameId, layout, full, session, frameId === frames[0] ? far : undefined);
        if (session) tree.owner = ownerOf.get(frameId);
        trees.set(frameId, tree);
      } catch {
        trees.set(frameId, { frameId, nodes: new Map(), root: undefined });
      }
    }),
  );
  return trees;
}

export async function frameOwners(tab: Tab, childFrames: string[]): Promise<Map<number, string>> {
  const owners = new Map<number, string>();
  await Promise.all(
    childFrames.map(async (frameId) => {
      try {
        const { backendNodeId } = await tab.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId });
        owners.set(backendNodeId, frameId);
      } catch {
        // Cross-process frames are attached separately; skip them here.
      }
    }),
  );
  return owners;
}

function str(value: AXValue | undefined): string {
  const raw = value?.value;
  return typeof raw === "string" ? raw : raw === undefined || raw === null ? "" : String(raw);
}

function clean(text: string, limit = TEXT_LIMIT): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const cut = flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
  return cut.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function prop(node: AXNode, name: string): unknown {
  return node.properties?.find((p) => p.name === name)?.value.value;
}

function children(tree: Tree, node: AXNode): AXNode[] {
  return (node.childIds ?? []).map((id) => tree.nodes.get(id)).filter((n): n is AXNode => n !== undefined);
}

/** Renders a node's children, collapsing runs of off-screen ones into "… N more above/below". */
function renderChildren(ctx: Ctx, tree: Tree, node: AXNode, depth: number): string[] {
  const out: string[] = [];
  let run: { where: "above" | "below"; count: number } | null = null;
  const flush = () => {
    if (run) out.push(`${"  ".repeat(depth)}- … ${run.count.toLocaleString("en-US")} more ${run.where}`);
    run = null;
  };
  for (const child of children(tree, node)) {
    const where = ctx.full ? "near" : placement(ctx.layout, child.backendDOMNodeId);
    if (where !== "near") {
      ctx.omitted += 1;
      if (run && run.where === where) run.count += 1;
      else {
        flush();
        run = { where, count: 1 };
      }
      continue;
    }
    flush();
    out.push(...renderNode(ctx, tree, child, depth));
  }
  flush();
  return out;
}

function renderNode(ctx: Ctx, tree: Tree, node: AXNode, depth: number): string[] {
  if (!tree.session && node.backendDOMNodeId !== undefined && ctx.layout.hidden.has(node.backendDOMNodeId)) return [];
  if (node.ignored) return renderChildren(ctx, tree, node, depth);
  const role = str(node.role);
  const name = clean(str(node.name));
  const pad = "  ".repeat(depth);

  // Iframe owners are page nodes; ids inside a cross-site frame may repeat them by chance.
  const ownedFrame = !tree.session && node.backendDOMNodeId !== undefined ? ctx.frameOwners.get(node.backendDOMNodeId) : undefined;
  if (ownedFrame) {
    const inner = ctx.trees.get(ownedFrame);
    const body = inner?.root ? renderChildren(ctx, inner, inner.root, depth + 1) : [];
    return [`${pad}- iframe${name ? ` "${name}"` : ""}`, ...body];
  }
  if (INTERACTIVE.has(role) && node.backendDOMNodeId !== undefined) {
    const ref = ctx.refs.refFor(node.backendDOMNodeId, tree.frameId, tree.session, tree.owner);
    const line = `${pad}- ${ROLE_NAMES[role] ?? role} "${name}" [ref=${ref}]${extras(ctx, tree, node, role)}`;
    return NESTING.has(role) ? [line, ...interactiveInside(ctx, tree, node, depth + 1)] : [line];
  }
  if (role === "heading") return [`${pad}- heading "${name}" [level=${prop(node, "level") ?? 2}]`, ...interactiveInside(ctx, tree, node, depth + 1)];
  if (role === "StaticText") return ctx.interactive || !name ? [] : [`${pad}- text "${clean(str(node.name), PARAGRAPH_LIMIT)}"`];
  if (role === "img") return ctx.interactive || !name ? [] : [`${pad}- img "${name}"`];
  if (role === "row") return ctx.interactive ? interactiveInside(ctx, tree, node, depth) : renderRow(ctx, tree, node, depth);
  if (CONTAINERS.has(role)) {
    const body = renderChildren(ctx, tree, node, depth + 1);
    if (body.length === 0) return [];
    if (NAME_ONLY_CONTAINERS.has(role) && !name) return outdent(body);
    return [`${pad}- ${role}${name ? ` "${name}"` : ""}`, ...body];
  }
  return renderClickable(ctx, tree, node, depth) ?? renderChildren(ctx, tree, node, depth);
}

/** Lines one level further left. Rendering them again instead would double the work at every level of nesting. */
const outdent = (lines: string[]): string[] => lines.map((line) => line.slice(2));

/**
 * A plain element styled as clickable (cursor: pointer) with text and nothing interactive inside,
 * such as a custom suggestion or menu item, becomes one line with a ref.
 */
function renderClickable(ctx: Ctx, tree: Tree, node: AXNode, depth: number): string[] | null {
  const id = node.backendDOMNodeId;
  if (id === undefined || tree.session || !ctx.layout.clickable.has(id)) return null;
  const inner = renderChildren(ctx, tree, node, depth + 1);
  if (inner.length === 0 || inner.some((line) => line.includes("[ref="))) return outdent(inner);
  const full = textOf(tree, node).join(" ").replace(/\s+/g, " ").trim();
  if (!full) return outdent(inner);
  const ref = ctx.refs.refFor(id, tree.frameId, tree.session, tree.owner);
  const pad = "  ".repeat(depth);
  // Short items read as one line; a long clickable block keeps its text so nothing is lost.
  if (full.length <= SHORT_CLICKABLE && inner.length <= 3) return [`${pad}- clickable "${clean(full)}" [ref=${ref}]`];
  return [`${pad}- clickable [ref=${ref}]`, ...inner];
}

const SHORT_CLICKABLE = 120;

function textOf(tree: Tree, node: AXNode): string[] {
  const role = str(node.role);
  if (role === "StaticText" || role === "img") return [str(node.name)].filter(Boolean);
  return children(tree, node).flatMap((child) => textOf(tree, child));
}

/** Only the lines with refs from a node's subtree: links in headings, nested tree items. */
function interactiveInside(ctx: Ctx, tree: Tree, node: AXNode, depth: number): string[] {
  return renderChildren(ctx, tree, node, depth).filter((line) => line.includes("[ref="));
}

/**
 * A table row on one line, a slot per cell so values stay under their column (an empty cell is an
 * empty slot), and interactive cells' elements as their own lines below. Trailing empty or
 * interactive cells are left off the line: nothing after them needs lining up.
 */
/** Plain StaticText inside a table cell outside interactive descendants (e.g. HN "482 points by" beside user/comment links). */
function nonInteractiveText(tree: Tree, node: AXNode): string[] {
  const role = str(node.role);
  if (INTERACTIVE.has(role)) return [];
  if (role === "StaticText") {
    const t = str(node.name).replace(/\s+/g, " ").trim();
    return t && t !== "|" ? [t] : [];
  }
  return children(tree, node).flatMap((child) => nonInteractiveText(tree, child));
}

function renderRow(ctx: Ctx, tree: Tree, row: AXNode, depth: number): string[] {
  const slots: { text: string; interactive: boolean; hasOwnText: boolean }[] = [];
  const actionable: string[] = [];
  for (const cell of children(tree, row)) {
    const inner = renderChildren(ctx, tree, cell, depth + 1).filter((line) => line.includes("[ref="));
    actionable.push(...inner);
    const cellName = clean(str(cell.name), 80);
    const own = inner.length > 0 ? clean(nonInteractiveText(tree, cell).join(" "), 80) : "";
    slots.push({ text: cellName || own, interactive: inner.length > 0, hasOwnText: Boolean(own) });
  }
  while (slots.length && (!slots.at(-1)!.text || (slots.at(-1)!.interactive && !slots.at(-1)!.hasOwnText))) slots.pop();
  return [`${"  ".repeat(depth)}- row "${slots.map((s) => s.text).join(" | ")}"`, ...actionable];
}

/** Whether a field's value, and a dropdown's choices, are kept from the model. A secret field is remembered as one. */
function secrecy(ctx: Ctx, tree: Tree, node: AXNode, role: string): { secret: boolean; hideOptions: boolean } {
  const id = node.backendDOMNodeId;
  if (id === undefined) return { secret: false, hideOptions: false };
  const attrs = tree.session ? tree.attrs?.get(id) : ctx.layout.attrs.get(id);
  const key = secretKey(id, tree.session);
  if (attrs && isSecretField(attrs)) ctx.secrets.add(key);
  // Fail closed: a field with a value but no known attributes is treated as secret.
  const secret = ctx.secrets.has(key) || (str(node.value) !== "" && attrs === undefined && role !== "combobox");
  return { secret, hideOptions: !attrs || (secret && (!isSecretField(attrs) || hasSecretOptions(attrs))) };
}

/** Takes what secret fields hold out of the names around them (secret-text.ts). */
async function hideSecretNames(ctx: Ctx, tab: Tab, mainFrameId: string, prefetched: Promise<string[]>[]): Promise<void> {
  // In-process child iframes share the main session, so they need their own document backendNodeId.
  // The main frame and cross-site frames were already scanned in parallel with loadTrees().
  const inProcessChildren = [...ctx.trees.values()]
    .filter((t) => !t.session && t.frameId !== mainFrameId && t.root?.backendDOMNodeId !== undefined)
    .map((t) => secretTexts(tab, t.root!.backendDOMNodeId!, undefined).catch(() => [] as string[]));
  const texts = (await Promise.all([...prefetched, ...inProcessChildren])).flat();
  for (const tree of ctx.trees.values()) {
    for (const node of tree.nodes.values()) {
      const role = str(node.role);
      if (!VALUED.has(role)) continue;
      const { secret, hideOptions } = secrecy(ctx, tree, node, role);
      if (secret) texts.push(str(node.value), ...(hideOptions ? optionNodes(tree, node).map((o) => str(o.name)) : []));
    }
  }
  const hide = hider(texts);
  for (const tree of ctx.trees.values()) {
    for (const [id, node] of tree.nodes) {
      const name = str(node.name);
      const shown = hide(name);
      if (shown !== name) tree.nodes.set(id, { ...node, name: { ...node.name, value: shown } });
    }
  }
}

function extras(ctx: Ctx, tree: Tree, node: AXNode, role: string): string {
  const parts: string[] = [];
  let hideOptions = false;
  if (VALUED.has(role)) {
    const value = str(node.value);
    const kept = secrecy(ctx, tree, node, role);
    hideOptions = kept.hideOptions;
    if (kept.secret) {
      if (value) parts.push(`value="${REDACTED}"`);
    } else if (value) parts.push(`value="${clean(value, 200)}"`);
  }
  const checked = prop(node, "checked");
  if (checked !== undefined) parts.push(`checked=${checked}`);
  const expanded = prop(node, "expanded");
  if (expanded !== undefined) parts.push(`expanded=${expanded}`);
  // Toggle buttons (filters, view switches) and chosen tabs or options: their state is the filter.
  const pressed = prop(node, "pressed");
  if (pressed !== undefined) parts.push(`pressed=${pressed}`);
  if (prop(node, "selected") === true) parts.push("selected");
  if (prop(node, "disabled") === true) parts.push("disabled");
  const options = role === "combobox" && !hideOptions ? dropdownOptions(tree, node) : "";
  if (options) parts.push(`options="${options}"`);
  return parts.length ? ` ${parts.join(" ")}` : "";
}

const OPTIONS_LIMIT = 300;

function optionNodes(tree: Tree, node: AXNode): AXNode[] {
  const popup = children(tree, node).find((n) => str(n.role) === "MenuListPopup");
  const inside = (n: AXNode): AXNode[] => children(tree, n).flatMap((c) => (str(c.role) === "option" ? [c] : inside(c)));
  return popup ? inside(popup) : [];
}

/**
 * A native dropdown's options. It opens as a menu drawn outside the page, which nothing here can
 * see, so the choices are listed on its line; a long list is cut, and select matches any of them.
 */
function dropdownOptions(tree: Tree, node: AXNode): string {
  const names = optionNodes(tree, node)
    .map((o) => ({ name: clean(str(o.name), 80), off: prop(o, "disabled") === true }))
    .filter((o) => o.name)
    .map((o) => (o.off ? `${o.name} (disabled)` : o.name));
  let shown = 0;
  for (let size = 0; shown < names.length && (size += names[shown]!.length + 3) <= OPTIONS_LIMIT; ) shown++;
  return `${names.slice(0, shown).join(" | ")}${shown < names.length ? ` | … ${names.length - shown} more` : ""}`;
}

/**
 * Cuts the lines to the budget. A full snapshot that is still cut cannot be asked for in full
 * again, so its notice says how much was left out and which tools reach the rest.
 */
function fitBudget(lines: string[], budget: number, omitted: number, refs: RefTable, full: boolean): Snapshot {
  const cap = budget.toLocaleString("en-US");
  const notice = (n: number, chars: number) =>
    full
      ? `- … ${n.toLocaleString("en-US")} more lines (${chars.toLocaleString("en-US")} characters) left out: even the full snapshot stops at ${cap} characters. Use find to get refs anywhere on the page by name, interactive: true or selector to narrow the snapshot, scroll and snapshot to read the part you need, or read_document with this page's address for its text`
      : `- … ${n.toLocaleString("en-US")} more lines cut at ${cap} characters; scroll, use interactive: true or selector, or ask for the full page`;
  const room = budget - notice(lines.length, budget * 100).length - 1;
  let size = 0;
  for (let i = 0; i < lines.length; i++) {
    size += lines[i]!.length + 1;
    if (size > room) {
      const rest = lines.slice(i);
      const chars = rest.reduce((sum, line) => sum + line.length + 1, 0);
      return { text: [...lines.slice(0, i), notice(rest.length, chars)].join("\n"), refs, omitted: omitted + rest.length };
    }
  }
  return { text: lines.join("\n"), refs, omitted };
}
