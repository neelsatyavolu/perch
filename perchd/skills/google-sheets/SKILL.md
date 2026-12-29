---
name: google-sheets
description: Read, edit, filter, and analyze spreadsheets in Google Sheets (docs.google.com/spreadsheets) in the user's signed-in Google account.
---

# Google Sheets

Google Sheets draws cells on `<canvas>`. The accessibility tree shows the Name Box (active cell address) and Formula Bar.

## Read values accurately

- Prefer exporting as CSV/TSV via `read_document` on `https://docs.google.com/spreadsheets/d/<SHEET_ID>/export?format=csv` (add `&gid=<GID>` for a specific tab) — instant, exact, zero canvas guessing!
- For a single cell, click the Name Box, type the cell reference (e.g. `C14`), press `Enter`, then read the Formula Bar in `snapshot`.

## Write cells reliably

- Click the Name Box, type the target cell (e.g. `B2`), press `Enter`, then use `type_text` followed by `press("Enter")` or `press("Tab")`.
- Batch multiple cell edits inside `script` so `ctx.quiet` skips re-snapshotting after each keystroke.
