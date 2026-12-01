import { expect, test } from "bun:test";
import { inlineHtml, markdownPage, markdownToHtml } from "../src/app/markdown-page";

test("blocks: headings, lists, nested lists, quotes, rules, code and tables", () => {
  const html = markdownToHtml(["# Title", "", "Some *text* and `a <b>`.", "", "1. one", "2. two", "   - inner", "", "> quoted", "", "---", "", "```ts", "const a = 1 < 2;", "```", "", "| A | B |", "|---|--:|", "| 1 | 2 |"].join("\n"));
  expect(html).toContain("<h1>Title</h1>");
  expect(html).toContain("<p>Some <em>text</em> and <code>a &lt;b&gt;</code>.</p>");
  expect(html).toContain("<ol><li>one</li><li>two<ul><li>inner</li></ul></li></ol>");
  expect(html).toContain("<blockquote><p>quoted</p></blockquote>");
  expect(html).toContain("<hr>");
  expect(html).toContain('<pre data-language="ts"><code>const a = 1 &lt; 2;</code></pre>');
  expect(html).toContain('<th style="text-align:right">B</th>');
  expect(html).toContain("<td>1</td>");
});

test("inline: unsafe links stay text, bare addresses become links, snake_case stays", () => {
  expect(inlineHtml("[x](javascript:alert(1))")).not.toContain("<a");
  expect(inlineHtml("see https://a.example/x_y_z.")).toBe('see <a href="https://a.example/x_y_z" rel="noreferrer">https://a.example/x_y_z</a>.');
  expect(inlineHtml("my_var_name")).toBe("my_var_name");
  expect(inlineHtml('"quote" & <tag>')).toBe("&quot;quote&quot; &amp; &lt;tag&gt;");
});

test("an unclosed fence runs to the end, and the page has no script", () => {
  expect(markdownToHtml("```\nopen")).toBe("<pre><code>open</code></pre>");
  const page = markdownPage("<Plan>.md", "text");
  expect(page).toContain("<title>&lt;Plan&gt;.md</title>");
  expect(page).not.toContain("<script");
});

test("a link inside a link's address never becomes markup, and a line separator cannot stall the parser", () => {
  const html = inlineHtml("[a](https://x.example/(https://y.example/onmouseover=alert(1))");
  expect(html).not.toMatch(/href="[^"]*</);
  expect(html.match(/<a /g)?.length ?? 0).toBeLessThanOrEqual(1);
  expect(html).not.toMatch(/"\s*onmouseover/);
  expect(markdownToHtml("# a\u2028b")).toContain("<h1>");
  expect(markdownToHtml("##\u2028")).toBeTypeOf("string");
  expect(inlineHtml("[**bold** `x`](https://a.example)")).toBe('<a href="https://a.example" rel="noreferrer"><strong>bold</strong> <code>x</code></a>');
});
