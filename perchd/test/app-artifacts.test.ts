import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore, parseArtifactBlocks } from "../src/app/artifacts";
import { startArtifactServer, type ArtifactServer } from "../src/app/artifact-server";
import { memoryKeychain } from "../src/app/keychain";
import { Vault } from "../src/app/vault";

let dir: string;
let store: ArtifactStore;
let server: ArtifactServer;
const chatId = "11111111-1111-4111-8111-111111111111";

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "perch-art-"));
  store = await ArtifactStore.load(join(dir, "artifacts"), await Vault.open(memoryKeychain(), "Default"));
  server = startArtifactServer({ store, frameAncestors: ["chrome://perch-chat"] });
});
afterAll(() => {
  server.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("saving the same title again adds a version", async () => {
  const a = await store.save({ chatId, title: "Budget", kind: "markdown", content: "# v1" });
  const b = await store.save({ chatId, title: "Budget", kind: "markdown", content: "# v2" });
  expect(b.id).toBe(a.id);
  expect(b.versions).toHaveLength(2);
  expect((await store.content(a.id, 1))?.content).toBe("# v1");
  expect((await store.content(a.id))?.content).toBe("# v2");
  expect(store.forChat(chatId).map((x) => x.title)).toEqual(["Budget"]);
});

test("artifacts are encrypted on disk", async () => {
  await store.save({ chatId, title: "Secret plan", kind: "html", content: "<p>launch codes</p>" });
  for (const name of readdirSync(join(dir, "artifacts"))) {
    expect(readFileSync(join(dir, "artifacts", name)).toString("latin1")).not.toContain("launch codes");
  }
});

test("kinds, sizes and image types are checked", async () => {
  await expect(store.save({ chatId, title: "x", kind: "exe" as never, content: "" })).rejects.toThrow(/kind/);
  await expect(store.save({ chatId, title: "x", kind: "image", content: "AAAA", mime: "image/svg+xml" })).rejects.toThrow(/PNG, JPEG, WebP or GIF/);
  await expect(store.save({ chatId, title: "", kind: "markdown", content: "x" })).rejects.toThrow(/title/);
  await expect(store.save({ chatId, title: "big", kind: "markdown", content: "x".repeat(3_000_000) })).rejects.toThrow(/too large/);
});

test("artifact blocks in a reply are found and replaced by markers", () => {
  const reply = [
    "Here is the chart.",
    "",
    '```artifact html "Subscriptions, last 12 months"',
    "<h1>Subs</h1>",
    "```",
    "And the script:",
    "````artifact code:python \"fetch.py\"",
    "print('```')",
    "````",
    "```js",
    "plain code stays",
    "```",
  ].join("\n");
  const parsed = parseArtifactBlocks(reply);
  expect(parsed.blocks).toEqual([
    { kind: "html", title: "Subscriptions, last 12 months", content: "<h1>Subs</h1>" },
    { kind: "code", language: "python", title: "fetch.py", content: "print('```')" },
  ]);
  expect(parsed.text).toContain("[[artifact:#0]]");
  expect(parsed.text).toContain("[[artifact:#1]]");
  expect(parsed.text).toContain("plain code stays");
  expect(parsed.text).not.toContain("<h1>Subs</h1>");
});

test("an unknown kind or an unclosed block is left as it is", () => {
  expect(parseArtifactBlocks('```artifact exe "x"\nboom\n```').blocks).toHaveLength(0);
  const open = parseArtifactBlocks('```artifact html "x"\n<p>still streaming');
  expect(open.blocks).toHaveLength(0);
  expect(open.text).toContain("still streaming");
});

test("the artifact origin sends a strict CSP and a sandbox", async () => {
  const meta = await store.save({ chatId, title: "Page", kind: "html", content: "<p>hi</p>" });
  const url = server.urlFor(meta.id, meta.versions.length);
  expect(new URL(url).origin).toBe(server.origin);
  const res = await fetch(url);
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("<p>hi</p>");
  const csp = res.headers.get("content-security-policy")!;
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("sandbox allow-scripts");
  expect(csp).not.toContain("allow-same-origin");
  // No popups: window.open would carry data out to any site.
  expect(csp).not.toContain("allow-popups");
  expect(csp).toContain("connect-src 'none'");
  expect(csp).toContain("frame-ancestors chrome://perch-chat");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("access-control-allow-origin")).toBeNull();
});

test("a wrong capability, an unknown version or a bad Host is refused", async () => {
  const meta = await store.save({ chatId, title: "Page 2", kind: "html", content: "<p>x</p>" });
  const good = new URL(server.urlFor(meta.id, 1));
  const forged = new URL(good);
  forged.searchParams.set("k", "A".repeat(43));
  expect((await fetch(forged)).status).toBe(404);
  expect((await fetch(server.urlFor(meta.id, 7))).status).toBe(404);
  expect((await fetch(good, { headers: { host: "evil.example" } })).status).toBe(403);
  expect((await fetch(good, { method: "POST" })).status).toBe(405);
});

test("markdown is served as a page to read, with no markup from the document", async () => {
  const md = await store.save({ chatId, title: "Notes", kind: "markdown", content: "# Plan\n\n<script>x</script> **bold** [ok](https://a.example) [bad](javascript:alert(1))" });
  const res = await fetch(server.urlFor(md.id, 1));
  expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(res.headers.get("content-security-policy")).toContain("script-src 'none'");
  expect(res.headers.get("content-security-policy")).not.toContain("allow-scripts");
  const page = await res.text();
  expect(page).toContain("<h1>Plan</h1>");
  expect(page).toContain("<strong>bold</strong>");
  expect(page).toContain('<a href="https://a.example" rel="noreferrer">ok</a>');
  expect(page).toContain("&lt;script&gt;x&lt;/script&gt;");
  expect(page).not.toContain("<script");
  expect(page).not.toContain('href="javascript');
  const file = await store.save({ chatId, title: "notes.md", kind: "file", content: Buffer.from("- [x] done").toString("base64"), mime: "text/markdown" });
  const handed = await (await fetch(server.urlFor(file.id, 1))).text();
  expect(handed).toContain('<li class="task"><input type="checkbox" disabled checked> done</li>');
});

test("other text kinds are served as plain text and images with their type", async () => {
  const code = await store.save({ chatId, title: "Notes", kind: "code", content: "<script>x</script>" });
  const res = await fetch(server.urlFor(code.id, 1));
  expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
  const img = await store.save({ chatId, title: "Logo", kind: "image", content: png, mime: "image/png" });
  const r = await fetch(server.urlFor(img.id, 1));
  expect(r.headers.get("content-type")).toBe("image/png");
  expect(Buffer.from(await r.arrayBuffer()).toString("hex")).toBe("89504e470d0a1a0a");
});

test("removing a chat's artifacts deletes their files", async () => {
  const other = "22222222-2222-4222-8222-222222222222";
  await store.save({ chatId: other, title: "Gone", kind: "json", content: "{}" });
  const before = readdirSync(join(dir, "artifacts")).length;
  await store.removeForChat(other);
  expect(readdirSync(join(dir, "artifacts")).length).toBe(before - 1);
  expect(store.forChat(other)).toEqual([]);
});

test("a copy keeps every version under a new id and chat, and survives removing the source chat", async () => {
  const other = "22222222-2222-4222-8222-222222222222";
  const from = "33333333-3333-4333-8333-333333333333";
  const a = await store.save({ chatId: from, title: "Plan", kind: "markdown", content: "v1" });
  await store.save({ chatId: from, title: "Plan", kind: "markdown", content: "v2" });
  const copy = await store.copy(a.id, other);
  expect(copy.id).not.toBe(a.id);
  expect(copy).toMatchObject({ chatId: other, title: "Plan", kind: "markdown" });
  expect((await store.content(copy.id, 1))?.content).toBe("v1");
  await store.removeForChat(from);
  expect(store.get(a.id)).toBeUndefined();
  expect((await store.content(copy.id))?.content).toBe("v2");
  await expect(store.copy("missing", other)).rejects.toThrow(/no artifact/);
});

test("artifacts of private chats, and of chats the store does not know, never reach the disk", async () => {
  const { keptInMemory } = await import("../src/app/app");
  const [normal, priv, gone]: [string, string, string] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const known = new Map([[normal, { incognito: undefined }], [priv, { incognito: true }]]);
  const inMemory = keptInMemory({ get: (id: string) => known.get(id) as never });
  expect([inMemory(normal), inMemory(priv), inMemory(gone)]).toEqual([false, true, true]);
  const d = mkdtempSync(join(tmpdir(), "perch-art-mem-"));
  try {
    const s = await ArtifactStore.load(join(d, "artifacts"), await Vault.open(memoryKeychain(), "Default"), inMemory);
    await s.save({ chatId: gone, title: "Plan", kind: "markdown", content: "# private" });
    await s.save({ chatId: priv, title: "Plan", kind: "markdown", content: "# private" });
    expect(readdirSync(d).flatMap((f) => readdirSync(join(d, f)))).toEqual([]);
    expect((await s.content(s.forChat(priv)[0]!.id))?.content).toBe("# private");
    await s.save({ chatId: normal, title: "Plan", kind: "markdown", content: "# kept" });
    expect(readdirSync(join(d, "artifacts"))).toHaveLength(1);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("content stays on disk: a restart knows every artifact from the list, and rereads a file that changed", async () => {
  const d = mkdtempSync(join(tmpdir(), "perch-art-list-"));
  try {
    const [folder, vault] = [join(d, "artifacts"), await Vault.open(memoryKeychain(), "Default")];
    const first = await ArtifactStore.load(folder, vault);
    const big = await first.save({ chatId, title: "Deck", kind: "markdown", content: "secret words" });
    const gone = await first.save({ chatId, title: "Removed", kind: "markdown", content: "x" });
    await first.remove(gone.id);
    expect(JSON.stringify([...(first as unknown as { records: Map<string, unknown> }).records.values()])).not.toContain("secret words");
    // A file that opens only through the list proves the start did not read it.
    const file = join(folder, `${big.id}.art`);
    const [bytes, { atimeMs, mtimeMs }] = [readFileSync(file), statSync(file)];
    writeFileSync(file, Buffer.alloc(bytes.length));
    // Half a millisecond on: as seconds, the time itself can come back a millisecond short.
    utimesSync(file, atimeMs / 1000, (mtimeMs + 0.5) / 1000);
    const listed = (await ArtifactStore.load(folder, vault)).forChat(chatId);
    expect(listed.map((r) => r.title)).toEqual(["Deck"]);
    // Changed since: opened again, and left out while it does not open.
    writeFileSync(file, bytes.subarray(1));
    expect((await ArtifactStore.load(folder, vault)).forChat(chatId)).toEqual([]);
    writeFileSync(file, bytes);
    const again = await ArtifactStore.load(folder, vault);
    expect((await again.content(big.id))?.content).toBe("secret words");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("an artifact is saved, and found again, though its list cannot be written", async () => {
  const d = mkdtempSync(join(tmpdir(), "perch-art-nolist-"));
  try {
    const [folder, vault] = [join(d, "artifacts"), await Vault.open(memoryKeychain(), "Default")];
    mkdirSync(`${folder}.list`);
    const store = await ArtifactStore.load(folder, vault);
    await store.save({ chatId, title: "Deck", kind: "markdown", content: "words" });
    expect((await ArtifactStore.load(folder, vault)).forChat(chatId).map((r) => [r.title, r.versions.length])).toEqual([["Deck", 1]]);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
