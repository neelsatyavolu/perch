/** The network tool: the requests the current page made, one line each, newest last. */

import type { LoggedRequest } from "../browser/tab";

/** The most rows one call shows; a filter narrows a busy page down. */
const MAX_ROWS = 100;
const MAX_URL = 300;

export type NetworkFilter = { filter?: string; type?: string; failed?: boolean };

const size = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} kB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** True for a request that failed to load or got an error status. */
const isFailed = (r: LoggedRequest) => Boolean(r.failed) || (r.status ?? 0) >= 400;

function row(r: LoggedRequest): string {
  const status = r.failed ? `failed (${r.failed})` : r.status === undefined ? "pending" : String(r.status);
  const done = r.failed || r.status === undefined ? [] : [r.mimeType, r.fromCache ? "cached" : r.bytes === undefined ? undefined : size(r.bytes)];
  const parts = [r.method, status, r.type, ...done, r.ms === undefined ? undefined : `${r.ms} ms`];
  const url = r.url.length > MAX_URL ? `${r.url.slice(0, MAX_URL)}…` : r.url;
  return `${parts.filter(Boolean).join(" ")} ${url}`;
}

/** Formats a tab's request log for the model, after the filters in `f`. */
export function formatNetwork(log: LoggedRequest[], f: NetworkFilter = {}): string {
  const text = f.filter?.toLowerCase();
  const type = f.type?.toLowerCase();
  const rows = log.filter((r) => (!text || r.url.toLowerCase().includes(text)) && (!type || r.type.toLowerCase() === type) && (!f.failed || isFailed(r)));
  const narrowed = text || type || f.failed ? ` matching (of ${log.length})` : "";
  if (!rows.length) return `No requests${narrowed} on this page since it loaded.`;
  const shown = rows.slice(-MAX_ROWS);
  const cut = rows.length > shown.length ? `, showing the last ${shown.length}; set filter or type to narrow` : "";
  const failed = rows.filter(isFailed).length;
  const head = `${rows.length} request${rows.length === 1 ? "" : "s"}${narrowed} on this page${failed ? `, ${failed} failed` : ""}${cut} (oldest first; no headers or bodies):`;
  return [head, ...shown.map(row)].join("\n");
}
