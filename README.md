# Local Studio Use

[![CI](https://github.com/Students-of-Local/local-studio-use/actions/workflows/browser-ci.yml/badge.svg?branch=main)](https://github.com/Students-of-Local/local-studio-use/actions/workflows/browser-ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)

Local Studio Use (`lsu`) is a single command line tool and MCP server for background desktop work and private browser sessions. Use [`lsu`](lsc/README.md) for both. It launches Ardia or Chromium with a temporary profile and needs no browser extension. Desktop work uses the native helper in [`hands/`](hands/). For search, crawl, and archive work, use Local Studio Search (`lss`).

Run [`lsu panel`](lsc/README.md#open-the-panel-in-your-own-tab) to add a bookmark for trusted sites. Find controls, collect quotes and tables, and review the text before sharing it with an agent or app.

## Linux quick start

From a trusted checkout, open a terminal in your desktop session and run:

```sh
./setup-linux.sh
```

This builds the CLI and native helper together, installs `~/.local/bin/lsu` for your user and checks the desktop. Use Node.js 22 or later, npm, Rust with Cargo, a C compiler and util-linux. The first build downloads dependencies. On Hyprland, desktop controls need the AT-SPI service from at-spi2-core. The installer never calls sudo or changes accessibility settings.

To connect detected agent clients, run `~/.local/bin/lsu setup`, or add `--mcp` to the installer. **Local desktop access defaults to Full Access.** [Choose an access mode](lsc/README.md#choose-desktop-access-before-starting) before connecting. Restart the client. Existing custom settings and refusals are preserved. Linux clients use absolute paths, so launching them from the desktop works without your shell PATH.

If the desktop check fails, the CLI stays installed. Run `~/.local/bin/lsu doctor` in the active desktop session. Private browser work needs Ardia or Chromium and no extension.

Run the same installer to update. It leaves an existing unmanaged launcher alone and prints a rollback command after an update. Each pair lives in its own `~/.local/share/local-studio-use/release.*` directory. Check `readlink ~/.local/bin/lsu` before archiving unused releases. To uninstall, disconnect the clients you registered, then remove the managed link and archive its release directory.

## Start from source

Build the CLI with Node.js 22. For desktop work, build the native helper for [macOS](hands/mac/README.md) or [Linux](hands/linux/README.md) and make it available on PATH.

```sh
cd lsc
npm ci
npm run build
node dist/index.js doctor
node dist/index.js browse read https://example.org
```

Use `lsu grant` for the Mac permission assistant. [The CLI guide](lsc/README.md) covers the REPL, access modes and connecting an MCP client.

## Checks

```sh
(cd lsc && npm run typecheck && npm test)
./check.sh
```

The CLI workflow runs on macOS, Linux and Windows. The repository check also exercises the legacy extension and native host. Their source and tests remain here for existing Local Studio app builds. The [legacy guide](GUIDE.md) covers those builds.

See [the helper protocol](docs/hands-protocol.md), [contributing](CONTRIBUTING.md), [security](SECURITY.md) and [privacy](PRIVACY.md).

## Credits

The agent bridge is the work of [0xSero](https://github.com/0xSero)
([0xSero/sitegeist](https://github.com/0xSero/sitegeist)). The extension is
[Mario Zechner](https://github.com/badlogic)'s [Sitegeist](https://github.com/badlogic/sitegeist),
built on his [pi](https://github.com/badlogic/pi-mono) and
[mini-lit](https://github.com/badlogic/mini-lit) libraries. Details are in
[GUIDE.md](GUIDE.md#credits) and [docs/fork-changes.md](docs/fork-changes.md).

## License

[AGPL-3.0](LICENSE), unchanged from upstream. If you run a modified version for others over a network, the AGPL asks you
to offer them its source. The Local Studio name and logo are not covered by this license.
