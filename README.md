# Perch

Perch is an open-source AI browser for macOS. It is Chromium with an agent beside every tab, and extensions from the Chrome Web Store run as they do in Chrome. The agent works in the sites you're signed in to, on the ChatGPT, Claude or Grok account you already pay for.

**[Download for Mac](https://github.com/neelsatyavolu/perch/releases/latest)** (beta, macOS 13 or later, Apple silicon) · [perchbrowser.com](https://perchbrowser.com)

- **Asks first.** In Guard, the default mode, the agent does what you asked for, and stops before it pays, changes a password, or sends, deletes or uploads something you didn't ask for. Ask mode waits on every change, and site rules can always allow, always ask or never touch a site.
- **Activity log.** Every action is listed with the time, the site and whether you approved it.
- **Your models.** Perch has no account, paid plan or model of its own. Use Claude through Claude Code, sign in to ChatGPT or Grok, add an API key, or run a local model with Ollama or LM Studio.
- **A browser first.** Spaces, split view, reader view and themes.

## Build from source

See [docs/building.md](docs/building.md). The original design is in [docs/superpowers/specs/2026-11-02-perch-design.md](docs/superpowers/specs/2026-11-02-perch-design.md), and the visual system is in [DESIGN.md](DESIGN.md).

## For IT teams and security reports

IT teams can deploy and manage Perch with the MDM tools they use for Chrome; see [docs/enterprise/](docs/enterprise/deploying.md). To report a security problem, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Chromium is BSD licensed by the Chromium Authors.
