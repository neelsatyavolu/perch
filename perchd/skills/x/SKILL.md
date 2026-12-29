---
name: x
description: Read posts, threads, profiles, bookmarks, notifications, and search on X / Twitter (x.com) using the user's signed-in account.
---

# X (Twitter)

The user is signed in at `https://x.com`.

## Fast URLs

- Search latest: `https://x.com/search?q=<query>&f=live`
- Search top: `https://x.com/search?q=<query>&f=top`
- Search operators: `from:handle`, `to:handle`, `since:2026-10-01`, `min_faves:50`, `filter:links`, `-filter:replies`
- Bookmarks: `https://x.com/i/bookmarks`

## Reading threads

- Open the tweet URL directly and scroll down once to load replies. Use `repl` to extract all `article[data-testid="tweet"]` text + timestamps cleanly in one call.
- Never post, reply, repost, or DM unless the user explicitly asked.
