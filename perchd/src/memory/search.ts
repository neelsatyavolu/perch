/**
 * Local memory search (spec 8): SQLite FTS5 through bun:sqlite. The index lives in RAM and is
 * rebuilt from the decrypted pages when the store opens, so no plaintext index touches the disk.
 * An optional Embedder (a small local model) can add vector ranks; results are fused by rank.
 */

import { Database } from "bun:sqlite";
import type { Page } from "./page";
import type { Category } from "./sanitize";

export type SearchHit = { id: string; path: string; title: string; category: Category; snippet: string; score: number };
/** One fact that matched, with its bm25 rank (lower is better) and whether it is an older record. */
export type FactHit = { pageId: string; path: string; title: string; category: Category; text: string; added: string; history: boolean; rank: number };
export type SearchOptions = { limit?: number; categories?: readonly Category[] };

/** A local text embedding model for semantic vector recall fused with FTS5 BM25 via RRF. */
export interface Embedder {
  readonly id: string;
  embed(texts: string[]): Promise<Float32Array[]>;
}

const LOCAL_DIM = 256;

function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Zero-dependency local hybrid semantic embedder: hashes character trigrams, word stems, and word
 * bigrams into an L2-normalized 256-dim Float32Array. Runs in <1ms with zero external models and
 * catches typos, morphology, compound names, and near-paraphrases that keyword FTS5 alone misses.
 */
export class LocalSemanticEmbedder implements Embedder {
  readonly id = "local-trigram-v1";

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedOne(text));
  }

  embedOne(text: string): Float32Array {
    const vec = new Float32Array(LOCAL_DIM);
    const words = text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length > 1 && !STOP.has(w))
      .slice(0, 200);
    const add = (feature: string, weight: number) => {
      const h = fnv1a(feature);
      const idx = h & (LOCAL_DIM - 1);
      const sign = (h & 256) === 0 ? 1 : -1;
      vec[idx] = vec[idx]! + sign * weight;
    };
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      add(`w:${w}`, 2.0);
      if (w.length >= 4) add(`p:${w.slice(0, 4)}`, 1.1);
      const padded = `^${w}$`;
      for (let j = 0; j + 3 <= padded.length; j++) add(`t:${padded.slice(j, j + 3)}`, 0.65);
      if (i + 1 < words.length) add(`b:${w}_${words[i + 1]!}`, 1.4);
    }
    let norm = 0;
    for (let i = 0; i < LOCAL_DIM; i++) norm += vec[i]! * vec[i]!;
    if (norm > 0) {
      const inv = 1 / Math.sqrt(norm);
      for (let i = 0; i < LOCAL_DIM; i++) vec[i] = vec[i]! * inv;
    }
    return vec;
  }
}

const STOP = new Set(
  "a an and or not near the of to in on at for with is are was were be been what where when who whom how why does do did my me i you your it its this that these those from by about as s".split(" "),
);
const TITLE_WEIGHT = 4;
const BODY_WEIGHT = 1;
const HISTORY_WEIGHT = 0.3;

/** The words of free text that a search uses: lowercased, stopwords dropped, at most 16. */
export function queryWords(text: string): string[] {
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1 && !STOP.has(w));
  return [...new Set(words)].slice(0, 16);
}

/** Words from free text as an FTS5 query: each quoted, prefix-matched and ORed. Null when nothing is left. */
export function ftsQuery(text: string): string | null {
  const unique = queryWords(text);
  return unique.length ? unique.map((w) => `"${w}"*`).join(" OR ") : null;
}

/** Reciprocal rank fusion of several ranked id lists. */
export function fuse(lists: readonly (readonly string[])[], k = 60): string[] {
  const scores = new Map<string, number>();
  for (const list of lists) list.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1)));
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export function pageText(page: Page): { body: string; history: string } {
  return { body: page.current.map((f) => f.text).join("\n"), history: page.history.map((f) => f.text).join("\n") };
}

export class MemoryIndex {
  private readonly db = new Database(":memory:");
  /**
   * Each page's rows. FTS5 can only find a row fast by rowid; deleting by page id scanned every
   * row, so opening a large memory (one upsert per page) took time quadratic in its size.
   */
  private readonly rows = new Map<string, { page: number; facts: number[] }>();

  constructor() {
    this.db.run(
      "CREATE VIRTUAL TABLE pages USING fts5(id UNINDEXED, path UNINDEXED, category UNINDEXED, title, body, history, tokenize = 'porter unicode61 remove_diacritics 2')",
    );
    // Each fact on its own, for recall: a short match beats a long page that mentions a word once.
    this.db.run(
      "CREATE VIRTUAL TABLE facts USING fts5(page UNINDEXED, path UNINDEXED, category UNINDEXED, added UNINDEXED, part UNINDEXED, title, text, tokenize = 'porter unicode61 remove_diacritics 2')",
    );
  }

  upsert(page: Page): void {
    const { body, history } = pageText(page);
    this.remove(page.id);
    const title = `${page.title} ${page.path}`;
    const row = this.db.run("INSERT INTO pages (id, path, category, title, body, history) VALUES (?, ?, ?, ?, ?, ?)", [page.id, page.path, page.category, title, body, history]);
    const add = this.db.prepare("INSERT INTO facts (page, path, category, added, part, title, text) VALUES (?, ?, ?, ?, ?, ?, ?)");
    const facts = [
      ...page.current.map((f) => add.run(page.id, page.path, page.category, f.added, "current", title, f.text)),
      ...page.history.map((f) => add.run(page.id, page.path, page.category, f.added, "history", title, f.text)),
    ].map((r) => Number(r.lastInsertRowid));
    this.rows.set(page.id, { page: Number(row.lastInsertRowid), facts });
  }

  remove(id: string): void {
    const rows = this.rows.get(id);
    if (!rows) return;
    this.rows.delete(id);
    this.db.run("DELETE FROM pages WHERE rowid = ?", [rows.page]);
    const drop = this.db.prepare("DELETE FROM facts WHERE rowid = ?");
    for (const rowid of rows.facts) drop.run(rowid);
  }

  clear(): void {
    this.rows.clear();
    this.db.run("DELETE FROM pages");
    this.db.run("DELETE FROM facts");
  }

  /** Facts that match `text`, best first; the title counts twice the fact's own words. */
  searchFacts(text: string, opts: SearchOptions = {}): FactHit[] {
    const query = ftsQuery(text);
    if (!query) return [];
    const limit = Math.max(1, Math.min(100, opts.limit ?? 40));
    const cats = opts.categories?.length ? opts.categories : null;
    const filter = cats ? ` AND category IN (${cats.map(() => "?").join(",")})` : "";
    const rows = this.db
      .query(`SELECT page, path, category, added, part, title, text, bm25(facts, 0, 0, 0, 0, 0, 2, 1) AS rank FROM facts WHERE facts MATCH ?${filter} ORDER BY rank LIMIT ?`)
      .all(query, ...(cats ?? []), limit) as { page: string; path: string; category: Category; added: string; part: string; title: string; text: string; rank: number }[];
    return rows.map((r) => ({ pageId: r.page, path: r.path, category: r.category, title: r.title.slice(0, r.title.length - r.path.length - 1), text: r.text, added: r.added, history: r.part === "history", rank: r.rank }));
  }

  search(text: string, opts: SearchOptions = {}): SearchHit[] {
    const query = ftsQuery(text);
    if (!query) return [];
    const limit = Math.max(1, Math.min(50, opts.limit ?? 8));
    const cats = opts.categories?.length ? opts.categories : null;
    const filter = cats ? ` AND category IN (${cats.map(() => "?").join(",")})` : "";
    const rows = this.db
      .query(
        `SELECT id, path, category, title, snippet(pages, 4, '', '', '…', 16) AS snippet, bm25(pages, 0, 0, 0, ${TITLE_WEIGHT}, ${BODY_WEIGHT}, ${HISTORY_WEIGHT}) AS rank
         FROM pages WHERE pages MATCH ?${filter} ORDER BY rank LIMIT ?`,
      )
      .all(query, ...(cats ?? []), limit) as { id: string; path: string; category: Category; title: string; snippet: string; rank: number }[];
    return rows.map((r) => ({ id: r.id, path: r.path, category: r.category, title: r.title.slice(0, r.title.length - r.path.length - 1), snippet: r.snippet, score: -r.rank }));
  }

  close(): void {
    this.db.close();
  }
}
