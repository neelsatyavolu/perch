---
version: 2
name: Perch
extends: ~/DESIGN.md (Ledger v3)
description: |
  Perch's interface: Ledger's tokens, type and rules, adapted for a browser people
  look at all day. The chrome stays quiet so the websites carry the colour. A theme
  changes every surface, text and accent token at once; layout, type and spacing never change.
---

# Perch design system

Perch follows `~/DESIGN.md` (Ledger) and the unslop rules (unslop by Damir Sokolovsky, @heydamir, CC BY 4.0). This file records what is different for a browser, and the themes. Where this file is silent, Ledger applies.

## What changes from Ledger

| Ledger | Perch | Why |
|---|---|---|
| 64px nav bar, 96–128px section rhythm | Tab strip 36, toolbar 40, sidebar header 44, rows 32, menu rows 28 | A browser frame is dense; height belongs to the page |
| Body 15px | Chrome 13px, chat 14px, captions 12px | Matches Chrome and Safari so Perch feels native |
| No shadows, blur or glass | Frosted glass chrome and surfaces (Aside parity): the macOS tab strip, side panel, composer, cards, command bar, and popups sit on blurred translucent tints with a 1px specular hairline edge (`Contrast` and Reduce Transparency stay opaque) | Owner updated direction to match Aside's translucent macOS glass look across the browser chrome and WebUI |
| Serif hero on every page | Newsreader only on the new tab page title, empty states and the welcome screen, at 40px or larger | The chrome is a tool, not an editorial |
| Dark and light | Ten themes and six accents (below), including Sakura mode | People live in a browser; it should feel like theirs |
| One accent use list | Accent marks: the perch dot, focus rings, text selection, the search engine chip, links in chat, the active artifact | Same restraint, named for browser surfaces |

Everything else carries over: Newsreader / Geist / Geist Mono, weights 400 and 500, the 4px grid, radii (controls, rows and chips 8, panels, menus, dialogs and cards 12, the new tab address box 16, the composer and the approval that takes its place 20, pills full; owner's Aside-parity layout, 2026-11-11). The native chrome (toolbar buttons, menu rows, menus) stays tighter: 4 for buttons and rows, 6 for menus and bubbles, three text roles plus `stone`, hairlines for depth, the single easing curve, no gradients, glows, glass (menus aside) or emoji.

## Themes

A theme sets every colour token. The accent is chosen separately and works on every theme. The default is Ink with Blue.

| Token | Ink | Graphite | Dusk | Paper | Fog | Mist | Sage | Contrast | Sakura | Yozakura |
|---|---|---|---|---|---|---|---|---|---|---|
| canvas (tab strip, sidebar) | `#0E0E0D` | `#1C1D20` | `#0E1116` | `#F7F5EF` | `#F3F4F6` | `#F1F4F8` | `#F2F4EE` | `#000000` | `#FAF2F4` | `#150F12` |
| card (toolbar, active tab, pages) | `#141413` | `#232428` | `#141922` | `#FBFAF6` | `#FAFAFB` | `#F8FAFC` | `#F9FAF6` | `#000000` | `#FDF7F8` | `#1C1418` |
| elevated (address bar, chips) | `#1A1A18` | `#2B2C31` | `#1B2130` | `#EFECE4` | `#E8EAED` | `#E4E9F0` | `#E6EADF` | `#141414` | `#F3E2E7` | `#261B20` |
| ink | `#F2F0EA` | `#F2F3F5` | `#EEF2F8` | `#16161A` | `#1A1C20` | `#141A24` | `#1B2019` | `#FFFFFF` | `#2A1A1F` | `#F8E9ED` |
| body | ink at 86% | ink at 86% | ink at 86% | ink at 86% | ink at 86% | ink at 86% | ink at 86% | `#FFFFFF` | ink at 86% | ink at 86% |
| mute | `#8B8A87` | `#9A9DA3` | `#8E98A8` | `#676667` | `#5F636A` | `#5A6576` | `#5E665A` | `#C8C8C8` | `#765C64` | `#A88E96` |
| hairline | ink at 8% | white 7% | white 7% | ink at 10% | ink at 10% | ink at 10% | ink at 10% | white 28% | ink at 10% | ink at 8% |
| hairline-strong | ink at 18% | white 14% | white 14% | ink at 22% | ink at 22% | ink at 22% | ink at 22% | white 50% | ink at 22% | ink at 18% |
| primary button | `#F2F0EA` on `#0E0E0D` | `#F2F3F5` on `#1C1D20` | `#EEF2F8` on `#0E1116` | `#16161A` on `#F7F5EF` | `#1A1C20` on `#F3F4F6` | `#141A24` on `#F1F4F8` | `#1B2019` on `#F2F4EE` | `#FFFFFF` on `#000000` | `#2A1A1F` on `#FAF2F4` | `#F8E9ED` on `#150F12` |

- **Ink**: Ledger dark. Warm off-black, not pure black; card and elevated are Ledger's `surface-card` and `surface-hover`.
- **Graphite**: a neutral grey for people who find black too stark. Close to Chrome's and Aside's dark grey.
- **Dusk**: a blue-grey dark for night reading.
- **Paper**: Ledger light, on warm paper.
- **Fog**: a neutral light grey, Graphite's light partner.
- **Mist**: a cool blue-grey light, Dusk's light partner.
- **Sage**: a soft green-grey paper.
- **Contrast**: for low vision and bright rooms. It turns on automatically with macOS Increase Contrast.
- **Sakura**: cherry-blossom light. Blush paper and a warm sumi ink with a red-brown cast, never purple. Picking it turns on Sakura mode (below).
- **Yozakura**: night sakura, its dark partner. A plum-brown dark with blush ink.

"Match system" switches between a dark theme the user picks (Ink by default) and its light partner: Fog for Graphite, Mist for Dusk, Sakura for Yozakura and Paper for the rest.

## Accents

| Accent | On dark themes | On Paper and Sakura | Note |
|---|---|---|---|
| Blue (default) | `#4C8DFF` | `#2A63CC` | Ledger's accent |
| Teal | `#2EC4B6` | `#0B7C73` | |
| Amber | `#F5A524` | `#9C5A00` | |
| Rose | `#FF6B8A` | `#C93558` | |
| Mono | `#E6E8EB` | `#2A2C30` | No hue; the perch dot and selection use ink |
| Sakura | `#F5A3BC` | `#B03762` | Blossom pink on dark, cherry on light |

Accent tint is the accent at 22% over the elevated colour on dark themes and 10% on Paper; it is used for text selection and the search engine chip. Selected rows, picked options and the current step are a surface step (elevated) with a hairline ring and ink text, never an accent fill or an accent edge on a rounded row (owner review, 2026-11-05). Every accent meets 4.5:1 as text on its theme's card and canvas colours. Small text on elevated surfaces uses ink, not the accent. Links in chat are underlined (2px offset) so the Mono accent still reads as a link. Purple and gradients are not offered (Blackletter's rule).

State colours: ok `#4FBF85`, warn `#D9A23A`, danger `#EE5A4B` on dark themes, `#BC2E23` on Paper. State is always said in words too; a coloured dot never stands alone.

## Surfaces in the browser

- **Tab strip and sidebar**: canvas. **Toolbar, active tab and Perch's own pages**: card. The active tab joins the toolbar so the two read as one piece: 10px top corners, 8px feet that curve into the toolbar's top edge, one 1px outline around both, and a light fill that fades to nothing where they meet. The active tab floats as a pill instead when it is pinned, or when the side chat is what lies under it. Hovered and selected tabs are always pills.
- **Address bar**: 28px tall, 4px radius (chips inside it 4px); it sits on the toolbar colour at rest and steps to elevated on hover and focus. Focus, here and on every control: a 2px solid accent outline with a 2px offset (a 45% ring failed the 3:1 rule for controls).
- **Tabs**: flexible width, 72 to 220px, shrinking as tabs are added; a 16px close button shows on hover, focus and the active tab; a 1×16px hairline separates inactive tabs. A browser menu button (28×28) ends the toolbar. Agent tabs sit in a tab group labelled "Agent" (20px chip, 8px radius, accent tint).
- **Switches**: on uses the primary button's colours (`btn-bg` track, `btn-fg` knob; white knob on Paper), so a page of switches doesn't fill with the accent.
- **Sleeping tabs** (memory saver): title in mute colour with a 12px moon icon. Never lowered opacity: a sleeping tab must stay readable (AA) and clickable.
- **The perch dot**: 6px accent circle. On a tab the agent is using and in the sidebar header while a task runs, breathing (opacity 1 to 0.35, 2.4s). While a task waits for approval it is still: one static dot on the profile button, and nothing breathes. In a chat it also marks the current step (8px), or the working row when no site is known. It appears nowhere else; cards and hints say the state in words.
- **Approval card**: takes the composer's place at the foot of the chat, on the composer's surface, 20px radius, 16px padding. In order: what and where, who it goes to, exactly what will be sent (editable when it is text being typed), then the answers side by side, 36px high. The confirm button names the action ("Send message", "Pay $42.18") and the other one answers it ("Don't send"). Long text scrolls inside, so the answers are always in view. "Don't ask again" is a checkbox that goes with the answer. Focus never lands on the confirm button by itself, and someone already typing keeps the composer beside the card.

## Setup and "What Perch can do"

- **Setup** is four steps: bring your things over, connect your AI, when it asks first, make it yours. Every step has one main button at its foot and a way to leave it for later. Chats run on a plan, Claude Code, Codex, an API key or a local model that can use tools; setup says so when none of the connected ones can. Extra choices (what to bring, API keys, permissions macOS wants) show only when they're needed, and rows for 1Password and coding agents only where those are installed.
- A 600px column, title in Newsreader 44px, one-line lead, then the content, with the buttons right under it. In a short window the content scrolls and the buttons stay in view; nothing solid sits behind them.
- **What Perch can do** (perch://tour) opens after setup and stays reachable from the command bar and Settings, under About. Five things to try for real, then a list of everything else, each with its page or shortcut. A new feature gets a row there. One 640px column, since the side chat sits beside it; its pages open in new tabs.

## New tab page

- A 680px column: the Perch mark (48px), then the address box (680 wide, 16px radius) with a Search | Ask segmented control (28px tall) at its right end; the shortcuts (`Tab` Google, `⌘↵` Ask) sit in 12px mute text under the box.
- A collapsible chat rail on the left (270px, rows 32px with 8px radius): New chat, Search chats, then recent chats, as in Aside.
- Below the box: "Chats" and "Routines" switcher, three recent cards (elevated fill, no border, 16px padding, 112px tall, title plus two lines, time in mono), then "Suggested": lighter cards (transparent, 32px icon tile, 104px tall). A suggestion disappears once its job is done; after setup the suggestions become tasks to run ("Summarise unread mail").
- No greeting headline. Users can hide each section.

## Chat

- **A new chat** starts with two or three tasks that fit the open page, each a row that sends itself, then the latest chats.
- **The user's message** is a soft ink tint, 18px radius with a 6px corner by the edge, no outline. Replies have no box. Replies have copy, branch and a timestamp on hover.
- **Work** is a list of steps in plain words: a green check for done, the perch dot for current. Under it one row says the site and the time so far, with Watch when the work is on another site. A finished reply folds its steps into one line with how long they took ("7 steps in 26 seconds"); a stopped or failed one has no check.
- **The composer** is one box: the page it uses (which can be taken out), the text, then attach, a picker each for when Perch asks, the model and the effort (with Fast mode), and one round button. A narrow panel folds the effort to a gauge, then Ask and Guard to the shield; Skip confirmation is always spelled out.
- While an approval is up it is the only status in the thread: no separate "working" row.
- Full-page chat: chat list 248px (collapses below 1100px) grouped Needs you, Pinned, Earlier, each row with its last message; conversation 640px wide and at least 480px, artifact pane 360px and resizable.

## Sakura mode

The one place Perch decorates. It is on while the Sakura or Yozakura theme shows, and everywhere else stays as quiet as this file says. Its art uses natural cherry colours, not the accent: a Somei-Yoshino blossom is nearly white with a blush at its heart, on dark bark. It is also the one place gradients are allowed, inside the decorations only (petal shading, bark, the moon), never on a surface, control or text.

- **Petals**: a canvas behind the page (sakura/Petals.tsx, engine.ts), 14 to 38 petals by window size. Each has a depth: far petals are smaller, slower, fainter and softer, near ones larger and crisper. They tumble (a flip about their own axis, drawn as a squash, so a petal edge-on nearly vanishes), ride a wind that gusts and eases, swirl away from the pointer, and some come to rest on the bottom edge and fade. About a third start at the branch's blossoms. Clicking the page's empty background sends a gust of petals from that spot. The canvas sits under every piece of content, never takes a click, and stops drawing in a hidden tab.
- **The branch**: drawn in the new tab page's top right corner, 380 to 620px wide with the window: tapered bark with lenticels and a highlight, clusters of two to four five-petal blossoms (notched petals shaded base to tip, a red eye, stamens with yellow anthers) hanging on thin stems, closed buds and a few bronze young leaves. The branch and each cluster sway slowly. It fades out as it reaches toward the content, so text over it stays easy to read, and it is hidden below 900px wide.
- **Yozakura**: a soft moon behind the branch, and blossoms and petals lit as if by it.
- **The blossom mark**: the dot in the Perch mark becomes a shaded five-petal blossom with a dark eye and anthers, deeper pink than the branch's so it reads at 20px on a blush tile, on Perch's own pages and in the sidebar; on the welcome screen it drifts down turning instead of dropping. The 6px status dot stays a dot.
- **Petal burst**: sending a chat message lets six petals tumble from the send button over 1.1s.
- **Reduce Motion**: the petals are drawn once, still; nothing sways or bursts.
- **Turning it on**: Settings › Appearance › Sakura mode picks Sakura (Yozakura from a dark theme) and the Sakura accent; off goes back to Paper or Ink with Blue. Picking either theme directly works too.
- Pink is the accent Sakura mode suggests, but any accent works on both themes and every accent meets 4.5:1 on them.

## Website (perchbrowser.com)

The site is the glass window on a desktop. `site/public/css/themes.css` copies every theme and accent from `ui/src/styles/tokens.css`; when a token changes here, change it there too.

- **Wallpaper**: glass needs something behind it. One mountain photograph in two grades, dusk under dark themes and dawn under light ones, on the hero, the Browsing window, Themes and the closing section. The rest of the page is canvas and card.
- **The window**: real sizes and alphas from the native chrome. Strip 36, toolbar 40, a 6px glass frame round a 12px viewport, 16px outer radius, canvas at 72% (dark) or 62% (light) over a 44px blur.
- **The header is the tab strip**: 56px smoked glass; the section in view wears the active tab's pill.
- **Type**: Newsreader for the first and last headline and the title of a short page. Section headings are Geist 500, 30 to 44px, -0.032em. No labels above headings.
- **Muted text on glass** is `--mute-glass` (mute mixed 32% towards ink), because the photograph shows through and plain mute falls under 4.5:1.
- **Interaction**: the approval card in the hero really answers, and picking a theme repaints the page. Everything else holds still.

## Motion

Ledger's curve, `cubic-bezier(0.2, 0, 0, 1)`. 120ms hover and press, 180ms menus, 240ms the sidebar. Settings sections dissolve in place: the old one fades in 160ms, the new one eases in over 340ms, and nothing moves. Only colour, opacity and transform animate. Reduce Motion makes changes instant.
