/**
 * Bring Your Own Memory (BYOM): indexes read-only external Markdown files, Obsidian vaults, or
 * notes folders into Perch's in-RAM MemoryIndex without ever modifying original files.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import type { Page } from "./page";
import { looksSecret } from "./sanitize";

const MAX_BYOM_FILES = 300;
const MAX_FILE_BYTES = 128 * 1024;
const MAX_FACTS_PER_FILE = 80;
const SKIP_DIRS = new Set([".git", "node_modules", ".obsidian", ".trash", "dist", "build"]);

function walkMarkdown(root: string, files: string[]): void {
  if (files.length >= MAX_BYOM_FILES || !existsSync(root)) return;
  let st;
  try {
    st = statSync(root);
  } catch {
    return;
  }
  if (st.isFile()) {
    if ((extname(root).toLowerCase() === ".md" || extname(root).toLowerCase() === ".markdown") && st.size <= MAX_FILE_BYTES) {
      files.push(root);
    }
    return;
  }
  if (!st.isDirectory()) return;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (files.length >= MAX_BYOM_FILES) break;
    if (entry.name.startsWith(".") && entry.name !== ".md") continue;
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
    walkMarkdown(join(root, entry.name), files);
  }
}

/** Parses one external markdown file into a read-only Memory Page, skipping anything that looks like a secret. */
function fileToPage(file: string, base: string): Page | null {
  let raw: string;
  let mtime: string;
  try {
    raw = readFileSync(file, "utf8");
    mtime = statSync(file).mtime.toISOString();
  } catch {
    return null;
  }
  const stripped = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const heading = stripped.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const title = heading || basename(file, extname(file));
  const rel = relative(base, file) || basename(file);
  const id = `byom-${createHash("sha256").update(file).digest("hex").slice(0, 16)}`;
  const lines = stripped
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*[-*+]\s+/, "").trim())
    .filter((l) => l.length >= 6 && !l.startsWith("#") && !l.startsWith("```") && !looksSecret(l))
    .slice(0, MAX_FACTS_PER_FILE);
  if (!lines.length) return null;
  const date = mtime.slice(0, 10);
  return {
    id,
    path: `external/${rel.replace(/\\/g, "/")}`,
    title,
    category: "concepts",
    created: mtime,
    updated: mtime,
    current: lines.map((text) => ({ text: text.slice(0, 400), added: date, source: "import" })),
    history: [],
  };
}

/** Loads read-only BYOM pages from configured paths (or `PERCH_BYOM_PATHS`, colon/comma separated). */
export function loadByomPages(paths: readonly string[] = []): Page[] {
  const raw = paths.length ? paths : (process.env.PERCH_BYOM_PATHS ?? "").split(/[:;,]/).map((s) => s.trim()).filter(Boolean);
  const pages: Page[] = [];
  for (const input of raw) {
    const abs = resolve(input);
    const files: string[] = [];
    walkMarkdown(abs, files);
    const base = existsSync(abs) && statSync(abs).isDirectory() ? abs : resolve(abs, "..");
    for (const file of files) {
      const page = fileToPage(file, base);
      if (page) pages.push(page);
    }
  }
  return pages;
}
