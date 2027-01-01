/**
 * Finds elements anywhere on the page by role and accessible name, through Chromium's own
 * accessibility index, and gives them refs. A snapshot lists only what is near the viewport; a
 * table of 30 students or a dialog that just opened is reached here in one call, the way a
 * person would say "the Score box for Liz on Thursday".
 */

import type { Tab } from "../browser/tab";
import { refsFor } from "./refs";
import { secretTexts, hider } from "./secret-text";
import { REDACTED } from "./secrets";
import { flattenFrames, frameOwners, type FrameTree } from "./snapshot";

export type Found = { ref: string; role: string; name: string };

type AXNode = { ignored?: boolean; role?: { value?: string }; name?: { value?: string }; backendDOMNodeId?: number };

const MAX_FOUND = 100;

/**
 * Elements whose role is `role` (any role when empty) and whose name is `name`: exactly, or as a
 * case-insensitive substring when `contains` is set. The page itself comes first, then its frames.
 */
export async function find(tab: Tab, opts: { role?: string; name?: string; contains?: boolean }): Promise<Found[]> {
  const role = opts.role?.trim() || undefined;
  const name = opts.name?.trim() ?? "";
  const query = { ...(role ? { role } : {}), ...(name && !opts.contains ? { accessibleName: name } : {}) };
  const { frameTree } = await tab.send<{ frameTree: FrameTree }>("Page.getFrameTree");
  const main = frameTree.frame.id;
  const inside = [...new Set([...flattenFrames(frameTree).slice(1), ...tab.frameSessions.keys()])];
  const owners = await frameOwners(tab, inside);
  const ownerOf = new Map([...owners].map(([owner, id]) => [id, owner]));
  const frames: Frame[] = [main, ...inside].map((id) => ({ id, owner: ownerOf.get(id), session: tab.frameSessions.get(id) }));
  const batches = await Promise.all(
    frames.map(async (frame) => {
      const search = queryFrame(tab, frame, query, frame.id === main).then((nodes) => ({ ...frame, nodes }));
      // A frame that went away or can't be read has nothing to show; the page itself must answer.
      return frame.id === main ? search : search.catch(() => ({ ...frame, nodes: [] as AXNode[] }));
    }),
  );
  const want = name.toLowerCase();
  const refs = refsFor(tab);
  const found: Found[] = [];
  for (const { id, owner, session, nodes } of batches) {
    // Node ids belong to the process they were read in: a frame that has since moved is left out.
    if (tab.frameSessions.get(id) !== session) continue;
    for (const node of nodes) {
      if (found.length >= MAX_FOUND) return found;
      if (node.ignored || node.backendDOMNodeId === undefined) continue;
      const own = String(node.name?.value ?? "");
      if (own === REDACTED) continue;
      if (opts.contains && want && !own.toLowerCase().includes(want)) continue;
      found.push({ ref: refs.refFor(node.backendDOMNodeId, id, session, session ? owner : undefined), role: String(node.role?.value ?? ""), name: own });
    }
  }
  return found;
}

type Frame = { id: string; owner?: number; session?: string };

type Query = { role?: string; accessibleName?: string };

/** A frame's matching nodes. A frame from another site has a session, and so a document, of its own. */
async function queryFrame(tab: Tab, frame: Frame, query: Query, main: boolean): Promise<AXNode[]> {
  const { session } = frame;
  let root: number;
  if (session !== undefined || main) root = (await tab.sendIn<{ root: { backendNodeId: number } }>(session, "DOM.getDocument", { depth: 0 })).root.backendNodeId;
  else {
    if (frame.owner === undefined) return [];
    const { node } = await tab.send<{ node: { contentDocument?: { backendNodeId: number } } }>("DOM.describeNode", { backendNodeId: frame.owner });
    if (!node.contentDocument) return [];
    root = node.contentDocument.backendNodeId;
  }
  const search = session === undefined ? tab.send<{ nodes: AXNode[] }>("Accessibility.queryAXTree", { backendNodeId: root, ...query }).then(({ nodes }) => nodes) : querySite(tab, session, query);
  const [nodes, texts] = await Promise.all([search, secretTexts(tab, root, session)]);
  const hide = hider(texts);
  return nodes.map((node) => ({ ...node, name: { value: hide(String(node.name?.value ?? "")) } }));
}

/**
 * The same search in a frame from another site. Chromium stops drawing such a frame while it is
 * hidden or scrolled out of view, and queryAXTree waits for a drawing, so it would only time out.
 * The full tree comes without one.
 */
async function querySite(tab: Tab, session: string, { role, accessibleName }: Query): Promise<AXNode[]> {
  const { nodes } = await tab.sendIn<{ nodes: AXNode[] }>(session, "Accessibility.getFullAXTree");
  return nodes.filter((n) => (role === undefined || n.role?.value === role) && (accessibleName === undefined || n.name?.value === accessibleName));
}

/** One line per element, in the snapshot's own form, so refs read the same way. */
export function foundText(found: readonly Found[], opts: { role?: string; name?: string }): string {
  if (!found.length) return `nothing on the page is ${opts.role ? `a ${opts.role} ` : ""}named "${opts.name ?? ""}"; take a snapshot to see what is there`;
  // Escaped as the snapshot escapes names, so a name with a backslash or quote reads back whole.
  const lines = found.map((f) => `- ${f.role} "${f.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}" [ref=${f.ref}]`);
  return `${found.length === MAX_FOUND ? `the first ${MAX_FOUND} matches` : `${found.length} found`}:\n${lines.join("\n")}`;
}
