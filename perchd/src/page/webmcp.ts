/**
 * WebMCP discovery: detects pages that expose agent tools via navigator.modelContext (WebMCP)
 * or declarative tool forms (`<form toolname="...">`), surfacing them cleanly alongside snapshots.
 */

import type { Tab } from "../browser/tab";

export type WebMcpTool = { name: string; description: string };

const DISCOVER_WEBMCP_JS = `(() => {
  const out = [];
  const seen = new Set();
  const add = (name, description) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    out.push({ name: String(name).slice(0, 80), description: String(description || '').replace(/\\s+/g, ' ').trim().slice(0, 140) });
  };
  try {
    const mc = navigator.modelContext;
    const list = mc && (typeof mc.listTools === 'function' ? mc.listTools() : Array.isArray(mc.tools) ? mc.tools : null);
    if (Array.isArray(list)) for (const t of list.slice(0, 20)) if (t && t.name) add(t.name, t.description);
  } catch {}
  try {
    for (const form of document.querySelectorAll('form[toolname]')) {
      add(form.getAttribute('toolname'), form.getAttribute('tooldescription') || form.getAttribute('aria-label') || '');
      if (out.length >= 20) break;
    }
  } catch {}
  return out;
})()`;

export async function discoverWebMcp(tab: Tab): Promise<WebMcpTool[]> {
  const res = await tab.evaluate<WebMcpTool[]>(DISCOVER_WEBMCP_JS).catch(() => []);
  return Array.isArray(res) ? res : [];
}

export function formatWebMcpNote(tools: readonly WebMcpTool[]): string {
  if (!tools.length) return "";
  const list = tools.map((t) => (t.description ? `${t.name} (${t.description})` : t.name)).join("; ");
  return `[WebMCP tools on this page: ${list}]`;
}
