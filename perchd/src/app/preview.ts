/** The first words of a reply for the chat list: its text without the Markdown that lays it out. */

const MAX_PREVIEW = 140;
/** A long reply is cut before it is read: only its start can show. */
const MAX_READ = 4000;

export function plainPreview(markdown: string): string {
  return markdown
    .slice(0, MAX_READ)
    .replace(/\[\[(?:artifact|file):[^\]]+\]\]/g, "")
    .replace(/^[ \t]*(?:```|~~~).*$/gm, "")
    // A table: its ruled line goes, and its cells read as a list.
    .replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|?)+[ \t]*$/gm, "")
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_, row: string) => row.split("|").map((c) => c.trim()).filter(Boolean).join(", "))
    .replace(/!?\[([^\]]*)\]\([^)\s]*\)/g, "$1")
    .replace(/^[ \t]*(?:#{1,6}|>|[-*+]|\d+\.)[ \t]+/gm, "")
    .replace(/(\*\*|__|~~|`)(.+?)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_PREVIEW);
}
