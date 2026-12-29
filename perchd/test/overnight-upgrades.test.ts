import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { botBlockAdvisory, detectBotBlock } from "../src/agent/bot-detect";
import { snapshotDiff } from "../src/agent/changes";
import { History } from "../src/agent/history";
import { loadByomPages } from "../src/memory/byom";
import { cosine, LocalSemanticEmbedder } from "../src/memory/search";
import { McpProxy } from "../src/cli/mcp-proxy";
import type { Message } from "../src/models/types";

test("snapshotDiff produces compact +/- lines ignoring ref churn", () => {
  const before = [
    '- heading "Shop" [level=1]',
    '- button "Filter" [ref=e1]',
    '- text "10 results"',
    '- link "Shoes" [ref=e2]',
  ].join("\n");
  const after = [
    '- heading "Shop" [level=1]',
    '- button "Filter" [ref=e10]',
    '- text "3 results"',
    '- link "Shoes" [ref=e11]',
    '- button "Clear filter" [ref=e12]',
  ].join("\n");
  const diff = snapshotDiff(before, after);
  expect(diff).toContain('+ - text "3 results"');
  expect(diff).toContain('+ - button "Clear filter" [ref=e12]');
  expect(diff).toContain('- - text "10 results"');
  expect(diff).not.toContain('heading "Shop"');
  expect(diff).not.toContain('link "Shoes"');
});

test("detectBotBlock identifies Cloudflare/Akamai/DataDome blocks and ignores normal articles", () => {
  const cf = detectBotBlock({
    url: "https://example.com",
    title: "Just a moment...",
    snapshot: '- text "Verify you are human by completing the action below."',
    status: 403,
  });
  expect(cf).toEqual({ vendor: "Cloudflare", kind: "waf" });
  expect(botBlockAdvisory(cf!)).toContain("Never solve CAPTCHAs");

  const akamai = detectBotBlock({
    url: "https://shop.example",
    title: "Access Denied",
    snapshot: `- text "You don't have permission to access http://shop.example on this server. Reference #18.abc123."`,
    status: 403,
  });
  expect(akamai).toEqual({ vendor: "Akamai", kind: "waf" });

  // Normal long article mentioning Cloudflare must NOT trigger a false positive.
  const article = detectBotBlock({
    url: "https://blog.example/post",
    title: "How Cloudflare Workers Scale",
    snapshot: `${"word ".repeat(900)} verify you are human`,
    status: 200,
  });
  expect(article).toBeNull();
});

test("LocalSemanticEmbedder ranks morphologically similar and typo queries ahead of unrelated text", async () => {
  const embedder = new LocalSemanticEmbedder();
  const [q, good, typo, unrelated] = await embedder.embed([
    "flight booking preferences window seat",
    "Prefers window seats on airline flights and books direct routes",
    "flght bookng prefrences windw seat",
    "Favorite pizza topping is basil and mozzarella cheese",
  ]);
  const sGood = cosine(q!, good!);
  const sTypo = cosine(q!, typo!);
  const sUnrelated = cosine(q!, unrelated!);
  expect(sGood).toBeGreaterThan(sUnrelated + 0.15);
  expect(sTypo).toBeGreaterThan(sUnrelated + 0.15);
});

test("loadByomPages indexes external Markdown files read-only and skips secrets", () => {
  const dir = mkdtempSync(join(tmpdir(), "perch-byom-"));
  try {
    writeFileSync(
      join(dir, "travel.md"),
      [
        "---",
        "tags: [personal]",
        "---",
        "# Travel Notes",
        "- Always fly out of SFO when possible",
        "- Favorite hotel chain is Hyatt Regency",
        "- sk-ant-api03-SECRETTOKENSHOULDBESKIPPED1234567890",
      ].join("\n"),
    );
    const pages = loadByomPages([dir]);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.title).toBe("Travel Notes");
    expect(pages[0]!.path).toBe("external/travel.md");
    const texts = pages[0]!.current.map((f) => f.text);
    expect(texts).toContain("Always fly out of SFO when possible");
    expect(texts.some((t) => t.includes("sk-ant-"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("History compacts bulky non-page tool outputs (read_pages, script, repl) beyond the recency window", () => {
  const first: Message = { role: "user", text: "Compare prices" };
  const h = new History([first], { short: true });
  for (let i = 0; i < 5; i++) {
    h.add({ role: "assistant", text: "", toolCalls: [{ id: `r${i}`, name: "read_pages", args: {} }] });
    h.add({ role: "tool", callId: `r${i}`, name: "read_pages", content: `Page dump ${i}\n${"data ".repeat(500)}` });
  }
  const msgs = h.messages().filter((m) => m.role === "tool");
  const compacted = msgs.filter((m) => m.content.startsWith("[older read_pages output,"));
  const intact = msgs.filter((m) => m.content.startsWith("Page dump "));
  expect(compacted).toHaveLength(3);
  expect(intact).toHaveLength(2);
});

test("McpProxy in --memory mode refuses browser-control tool calls", async () => {
  const proxy = new McpProxy(
    { env: {}, cwd: "/tmp", stdout: () => {}, stderr: () => {} },
    { session: "s1", title: "test", onEnd: "close", memoryOnly: true },
    () => {},
  );
  const res = await proxy.message({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "navigate", arguments: { url: "https://example.com" } } });
  expect(res?.result?.isError).toBe(true);
  expect(res?.result?.content?.[0]?.text).toContain("disabled in --memory read-only mode");
  proxy.close();
});
