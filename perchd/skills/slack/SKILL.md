---
name: slack
description: Read channels, threads, DMs, search messages, and draft or send replies in Slack (app.slack.com) using the user's signed-in workspace.
---

# Slack

The user is signed in at `https://app.slack.com/client`.

## Navigate and search

- Open `https://app.slack.com/client` or jump to a channel URL directly if known.
- Use `press("Meta+K")` (Quick Switcher) or click the Search bar to jump to a channel, DM, or keyword query (`in:#channel`, `from:@name`, `after:2026-10-01`).
- Use `snapshot({ interactive: true })` to find channels and thread buttons quickly without reading long sidebars.

## Read threads

- Click the message or "N replies" button to open the right-hand thread pane, then `snapshot({ selector: '[aria-label*="Thread"]' })` to read only the thread.

## Send messages

- Focus the composer (`[role="textbox"]`), use `type`, and confirm the channel/recipient name before sending.
- Never send messages the user did not ask you to send; in Guard mode, unsolicited sends pause for approval.
