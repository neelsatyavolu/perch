/**
 * The markdown viewer: a Markdown document the agent made (an artifact, or a handed-over .md file)
 * as a page to read in a tab, rather than its raw text. It builds HTML from escaped text only, so
 * a document can never inject markup or script, and the page itself has no script at all. Colours
 * follow the Paper and Ink themes (DESIGN.md), picked by the system's light or dark setting.
 */

const SAFE_URL = /^(https?:|mailto:|#)/i;
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Bold, italic and strikethrough on text that is already escaped and holds no tags. */
function emphasis(text: string): string {
  return text
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "<strong>$2</strong>")
    .replace(/(^|[^*\w])\*(?=\S)([^*]*?\S)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/(^|[^_\w])_(?=\S)([^_]*?\S)_(?![_\w])/g, "$1<em>$2</em>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>");
}

const link = (url: string, label: string) => `<a href="${escapeHtml(url)}" rel="noreferrer">${label}</a>`;

/**
 * Inline marks: code, links, bold, italic and strikethrough. Code spans and links are taken out
 * first and kept as placeholders, so no later pattern ever runs over a tag or inside an attribute,
 * and every address is escaped exactly once, when its tag is written.
 */
export function inlineHtml(text: string): string {
  const held: string[] = [];
  const hold = (html: string) => `\u0000${held.push(html) - 1}\u0000`;
  let out = text.replace(/\u0000/g, "");
  out = out.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_, _ticks, code: string) => hold(`<code>${escapeHtml(code.trim())}</code>`));
  // Images show as a link to the picture: the page loads nothing from the network.
  out = out.replace(/!\[([^\]]*)\]\(([^()\s]+)(?:\s+"[^"]*")?\)/g, (whole, alt: string, url: string) =>
    SAFE_URL.test(url) ? hold(link(url, escapeHtml(alt) || "Image")) : whole,
  );
  out = out.replace(/\[([^\]]+)\]\(([^()\s]+)(?:\s+"[^"]*")?\)/g, (whole, label: string, url: string) =>
    SAFE_URL.test(url) ? hold(link(url, emphasis(escapeHtml(label)))) : whole,
  );
  out = out.replace(/(^|[\s(])(https?:\/\/[^\s<>"'`\u0000]+[^\s<>"'`\u0000.,;:!?)])/g, (_, lead: string, url: string) => lead + hold(link(url, escapeHtml(url))));
  out = emphasis(escapeHtml(out));
  // Placeholders inside placeholders (code in a link label) come back in turn.
  for (let pass = 0; pass < 3 && out.includes("\u0000"); pass++) out = out.replace(/\u0000(\d+)\u0000/g, (_, i: string) => held[Number(i)] ?? "");
  return out;
}

function cells(row: string): string[] {
  return row.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

function table(lines: string[]): string {
  const head = cells(lines[0]!);
  const align = cells(lines[1]!).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : ""));
  const cell = (tag: string, text: string, i: number) => `<${tag}${align[i] ? ` style="text-align:${align[i]}"` : ""}>${inlineHtml(text)}</${tag}>`;
  const body = lines.slice(2).map((row) => `<tr>${cells(row).map((c, i) => cell("td", c, i)).join("")}</tr>`);
  return `<div class="table"><table><thead><tr>${head.map((c, i) => cell("th", c, i)).join("")}</tr></thead><tbody>${body.join("")}</tbody></table></div>`;
}

/** One list and the lines under it, nested by indent. Returns the HTML and the next line to read. */
function list(lines: string[], start: number): [string, number] {
  const first = lines[start]!.match(LIST_ITEM)!;
  const indent = first[1]!.length;
  const ordered = /\d/.test(first[2]!);
  const items: string[] = [];
  let i = start;
  while (i < lines.length) {
    const m = lines[i]!.match(LIST_ITEM);
    if (!m || m[1]!.length !== indent || /\d/.test(m[2]!) !== ordered) break;
    let body = m[3]!;
    const task = body.match(/^\[([ xX])\]\s+(.*)$/);
    const box = task ? `<input type="checkbox" disabled${task[1] !== " " ? " checked" : ""}> ` : "";
    if (task) body = task[2]!;
    i++;
    // Wrapped lines of the same item, then any list nested under it.
    while (i < lines.length && lines[i]!.trim() && !LIST_ITEM.test(lines[i]!) && /^\s+/.test(lines[i]!)) body += ` ${lines[i++]!.trim()}`;
    let nested = "";
    while (i < lines.length) {
      const sub = lines[i]!.match(LIST_ITEM);
      if (!sub || sub[1]!.length <= indent) break;
      const [html, next] = list(lines, i);
      nested += html;
      i = next;
    }
    items.push(`<li${task ? ' class="task"' : ""}>${box}${inlineHtml(body)}${nested}</li>`);
  }
  const startAt = ordered ? Number.parseInt(first[2]!, 10) : 1;
  const tag = ordered ? "ol" : "ul";
  return [`<${tag}${ordered && startAt !== 1 ? ` start="${startAt}"` : ""}>${items.join("")}</${tag}>`, i];
}

/** A Markdown document as HTML body content. Unclosed fences run to the end, as in the chat. */
export function markdownToHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = line.match(FENCE);
    if (fence) {
      const close = lines.findIndex((l, j) => j > i && l.trim().startsWith(fence[1]!) && !l.trim().slice(fence[1]!.length).trim());
      const end = close < 0 ? lines.length : close;
      const language = fence[2]!.trim().split(/\s+/)[0] ?? "";
      out.push(`<pre${language ? ` data-language="${escapeHtml(language)}"` : ""}><code>${escapeHtml(lines.slice(i + 1, end).join("\n"))}</code></pre>`);
      i = end + 1;
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const heading = line.match(/^\s{0,3}(#{1,6})\s+([\s\S]*?)\s*#*\s*$/);
    if (heading) {
      const level = heading[1]!.length;
      out.push(`<h${level}>${inlineHtml(heading[2]!)}</h${level}>`);
      i++;
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push("<hr>");
      i++;
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]!)) {
      let end = i + 2;
      while (end < lines.length && lines[end]!.includes("|") && lines[end]!.trim()) end++;
      out.push(table(lines.slice(i, end)));
      i = end;
      continue;
    }
    if (/^\s{0,3}>/.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i]!)) quoted.push(lines[i++]!.replace(/^\s{0,3}>\s?/, ""));
      out.push(`<blockquote>${markdownToHtml(quoted.join("\n"))}</blockquote>`);
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const [html, next] = list(lines, i);
      out.push(html);
      i = next;
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !FENCE.test(lines[i]!) && !/^\s{0,3}(#{1,6}\s|>)/.test(lines[i]!) && !(para.length && LIST_ITEM.test(lines[i]!))) para.push(lines[i++]!.trim());
    // Every pass reads at least one line, whatever the line holds.
    if (!para.length) para.push(lines[i++]!.trim());
    out.push(`<p>${para.map(inlineHtml).join("<br>")}</p>`);
  }
  return out.join("\n");
}

const STYLE = `
:root{color-scheme:light dark;--canvas:#F7F5EF;--card:#FBFAF6;--elevated:#EFECE4;--ink:#16161A;--body:rgba(22,22,26,.86);--mute:#676667;--hair:rgba(22,22,26,.10);--hair-strong:rgba(22,22,26,.22);--accent:#2A63CC}
@media (prefers-color-scheme:dark){:root{--canvas:#0E0E0D;--card:#141413;--elevated:#1A1A18;--ink:#F2F0EA;--body:rgba(242,240,234,.86);--mute:#8B8A87;--hair:rgba(242,240,234,.08);--hair-strong:rgba(242,240,234,.18);--accent:#4C8DFF}}
*{box-sizing:border-box}
html{background:var(--canvas)}
body{margin:0;color:var(--body);font:16px/1.65 Geist,ui-sans-serif,-apple-system,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:720px;margin:0 auto;padding:56px 32px 96px}
.doc-title{font:500 12px/1.4 "Geist Mono",ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--mute);margin:0 0 32px;padding-bottom:12px;border-bottom:1px solid var(--hair);overflow-wrap:anywhere}
h1,h2,h3,h4,h5,h6{color:var(--ink);font-weight:500;line-height:1.25;margin:2em 0 .6em}
h1{font-size:32px;letter-spacing:-.01em;margin-top:0}h2{font-size:24px}h3{font-size:19px}h4,h5,h6{font-size:16px}
main>h1:first-of-type{margin-top:0}
p,ul,ol,blockquote,pre,.table{margin:0 0 1em}
ul,ol{padding-left:1.5em}li{margin:.25em 0}li>ul,li>ol{margin:.25em 0 0}
li.task{list-style:none;margin-left:-1.4em}li.task input{margin:0 .5em 0 0;vertical-align:-1px}
a{color:var(--accent);text-decoration:underline;text-underline-offset:2px}
strong{color:var(--ink);font-weight:500}
hr{border:0;border-top:1px solid var(--hair);margin:2em 0}
blockquote{margin-left:0;padding:0 0 0 16px;border-left:2px solid var(--hair-strong);color:var(--mute)}
code{font:.875em/1.5 "Geist Mono",ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--elevated);border-radius:4px;padding:.1em .35em}
pre{background:var(--card);border:1px solid var(--hair);border-radius:8px;padding:14px 16px;overflow:auto}
pre code{background:none;padding:0;font-size:13px}
.table{overflow-x:auto}
table{border-collapse:collapse;font-size:14px;min-width:50%}
th,td{border-bottom:1px solid var(--hair);padding:8px 12px;text-align:left;vertical-align:top}
th{color:var(--ink);font-weight:500;border-bottom-color:var(--hair-strong)}
::selection{background:color-mix(in srgb,var(--accent) 22%,transparent)}
@media (max-width:600px){main{padding:32px 20px 64px}h1{font-size:26px}}
@media print{html{background:#fff}main{max-width:none;padding:0}}
`;

/** A whole page for `markdown`, titled `title` (its file name or artifact title). */
export function markdownPage(title: string, markdown: string): string {
  const name = escapeHtml(title);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${name}</title><style>${STYLE}</style></head><body><main><p class="doc-title">${name}</p>${markdownToHtml(markdown)}</main></body></html>`;
}
