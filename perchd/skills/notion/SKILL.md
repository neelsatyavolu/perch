---
name: notion
description: Search, read, edit, and organize pages and databases in Notion (notion.so) using the user's signed-in workspace.
---

# Notion

The user is signed in at `https://www.notion.so`.

## Search and read

- Press `Meta+P` (Quick Find) to jump directly to any page or database by title.
- For large pages or database tables, use `repl` to extract all visible rows/properties cleanly, or `snapshot({ selector: 'main' })` to skip the workspace sidebar.

## Edit pages and databases

- Click a block or cell first, then use `type_text` and `press("Enter")` / `press("Escape")` (Notion renders rich contenteditable blocks).
- For database filters/sorts, verify the filtered row count changed after applying a filter.
