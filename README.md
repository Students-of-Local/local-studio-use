# Local Studio Use

[![CI](https://github.com/Students-of-Local/local-studio-use/actions/workflows/browser-ci.yml/badge.svg?branch=main)](https://github.com/Students-of-Local/local-studio-use/actions/workflows/browser-ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)

Browser use and computer use for AI agents. Claude Code, Codex, Gemini CLI, Cursor, OpenCode, Windsurf, pi, or any MCP
client drives your real browser in its own background tab group without interrupting your work, and reaches desktop apps
through native platform drivers (Rust AT-SPI/Wayland on Linux, Swift Accessibility on macOS).

## Quick install

**macOS and Linux:**

```sh
curl -fsSL https://raw.githubusercontent.com/Students-of-Local/local-studio-use/main/install.sh | sh
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/Students-of-Local/local-studio-use/main/install.ps1 | iex
```

The installer verifies `SHA256SUMS` (and `gh attestation verify` when signed in), installs `local-studio-browser`,
`local-studio-computer`, and the unpacked extension, registers native messaging hosts for installed Chromium browsers,
and wires every detected coding agent automatically. If no prebuilt release exists yet for your platform, `install.sh`
falls back to building from source automatically.

Then load the extension once in Chrome, Helium, Brave, Edge, or Chromium:

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick `~/.local/share/local-studio-browser/extension` (on macOS: `~/Library/Application Support/Local Studio Browser/extension`).

Run `local-studio-browser doctor` anytime to check every component.

## What ships in this repo

- **Chrome extension** (`src/`, `static/`): Chromium 141+ (Helium, Chrome, Brave, Edge, Chromium). Runs agent tabs in a
  dedicated background tab group with non-interrupting focus guards and a Local Studio side panel.
- **Native computer use** (`hands/`): `local-studio-computer` reads and drives desktop apps via native Rust (Linux
  AT-SPI + Wayland buffer capture) and Swift (macOS Accessibility).
- **MCP server and CLI** (`cli/`): `local-studio-browser mcp` serves browser and computer tools over stdio, including
  diff-only page snapshots (`read_page({ since: "last" })`), multi-step form batching (`actions`), and occlusion
  dismissal hints.

The Local Studio app also ships all of these and keeps them updated. With the app running, the side panel chats through
your local models and holds no API key.

## Build from source (manual)

Needs Node 22+, git, and a Chromium 141+ browser (plus Rust `cargo` on Linux to build `local-studio-computer`):

```bash
git clone https://github.com/Students-of-Local/local-studio-use && cd local-studio-use
./install.sh --source
```

Or step by step:

```bash
./scripts/setup-siblings.sh        # clones pinned pi-mono and mini-lit into vendor/, patches, installs
npm run build                      # writes the unpacked extension to dist-chrome/
(cd cli && npm run build && npm link)
local-studio-browser setup         # registers the native host, wires coding agents, waits for extension
```

## Connect an agent manually

`install.sh` and `local-studio-browser setup --agents --yes` configure Claude Code, Codex, Gemini CLI, Cursor,
Windsurf, OpenCode, OMP, and pi automatically. To add Claude Code by hand:

```bash
claude mcp add --scope user local-studio -- ~/.local-studio/browser/local-studio-browser mcp
```

[GUIDE.md](GUIDE.md#connect-your-agent) covers Codex, Gemini CLI, Cursor, OpenCode, and other clients.

## Checks

```bash
./check.sh                         # biome, tsc, theme check, extension and CLI unit tests
```

CI (`.github/workflows/browser-ci.yml`) runs the same on every pull request, plus Windows CLI tests, headless
end-to-end tests, a clean-home install test, and the market eval (`evals/market`).

## More

- [GUIDE.md](GUIDE.md): full user guide (sessions, skills, library, remote MCP, safety model).
- [docs/](docs/README.md): design notes and references. [docs/remote.md](docs/remote.md): reaching the MCP server from
  claude.ai, ChatGPT, and grok.com.
- [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and [PRIVACY.md](PRIVACY.md).

## Credits

The agent bridge is the work of [0xSero](https://github.com/0xSero) ([0xSero/sitegeist](https://github.com/0xSero/sitegeist)).
The extension is [Mario Zechner](https://github.com/badlogic)'s [Sitegeist](https://github.com/badlogic/sitegeist),
built on [pi](https://github.com/badlogic/pi-mono) and [mini-lit](https://github.com/badlogic/mini-lit). Details are in
[GUIDE.md](GUIDE.md#credits) and [docs/fork-changes.md](docs/fork-changes.md).

## License

[AGPL-3.0](LICENSE), unchanged from upstream. If you run a modified version for others over a network, the AGPL asks you
to offer them its source. The Local Studio name and logo are not covered by this license.
