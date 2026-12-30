import { expect, test } from "bun:test";
import { plainPreview } from "../src/app/preview";

test("a chat's preview is the reply's words, without its Markdown", () => {
  expect(plainPreview('The values were:\n\n```json\n{ "size": "medium" }\n```')).toBe('The values were: { "size": "medium" }');
  expect(plainPreview("- [Python.org](https://www.python.org/downloads/) lists **Python 3.15.3** as `latest`.\n- Two")).toBe("Python.org lists Python 3.15.3 as latest. Two");
  expect(plainPreview("## Grades\n\n| Class | Grade |\n| --- | :---: |\n| Physics C | A |")).toBe("Grades Class, Grade Physics C, A");
  expect(plainPreview("1. First\n> said\n[[artifact:a1]] [[file:/tmp/x.pdf]] end")).toBe("First said end");
  expect(plainPreview("5 * 3 and snake_case, a | b, x - y")).toBe("5 * 3 and snake_case, a | b, x - y");
  expect(plainPreview("a".repeat(500))).toHaveLength(140);
});
