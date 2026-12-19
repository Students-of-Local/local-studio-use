# Local Studio Computer (`lsc`)

[![CI](https://github.com/Students-of-Local/local-studio-use/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Students-of-Local/local-studio-use/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)

Background computer use and zero-extension browser control for AI agents across macOS, Linux, and Windows.

Zero focus steal. Zero cursor hijack. Zero browser extensions.

## Architecture

- **Native OS hands (`hands/`)**: `local-studio-computer` talks directly to each OS accessibility and off-screen window capture API so agents work quietly behind your windows without annoying overlays or cursor fighting:
  - **macOS (`hands/mac`)**: Swift + Rust static engine using Accessibility (`AXUIElement`) and `ScreenCaptureKit`, plus a drag-and-drop `lsc grant` permission assistant featuring the Local Studio brand mark.
  - **Linux (`hands/linux`)**: Static Rust binary (x86_64 and aarch64 musl) using batched AT-SPI2 cache reads, Hyprland/Sway/X11 background workspaces, and Wayland off-screen capture (`hyprland_toplevel_export_manager_v1`) even over bare SSH.
  - **Windows (`hands/windows`)**: Native Rust binary using UI Automation (`IUIAutomation`) and `PrintWindow` off-screen capture.
- **Unified CLI, REPL, and MCP server (`cli/`)**: `lsc` combines all 18 native `computer_*` verbs (including `wait_for`, `annotate: true` Set-of-Marks badges, universal label targeting, and `<50ms` `hands/stop` preemption) with a zero-extension hybrid browser engine (`lsc repl`, `lsc browse`, `browse_*` MCP tools).

## Quick Start

```bash
# Build the CLI
cd cli && npm ci && npm run build

# Build the native helper on macOS
hands/mac/scripts/package.sh ~/.local/bin

# Or on Linux
(cd hands/linux && cargo build --release && cp target/release/local-studio-computer ~/.local/bin/)

# Or on Windows
(cd hands/windows && cargo build --release)

# Check status and grant OS permissions (drag-and-drop on macOS)
lsc doctor
lsc grant
lsc setup
```

## Usage

### Single-session JS REPL (like `ardia repl`)

```bash
lsc repl -e '
  const w = await windows();
  const page = await openTab("https://example.com");
  const snap = await page.snapshot();
  const shot = await page.screenshot({ annotate: true });
  return { windows: w.data.windows.length, title: snap.title, marks: shot.marks };
'
```

### Direct CLI commands

```bash
lsc windows
lsc snapshot 4211 --annotate
lsc wait-for 4211 --text "Export complete" --timeout 8000
lsc browse read https://example.com
lsc browse read-urls https://example.com https://iana.org
lsc mcp
```

## Protocol & Checks

```bash
./check.sh
```

See [docs/hands-protocol.md](docs/hands-protocol.md) for the full 18-verb wire specification and conformance suite.

## License

[AGPL-3.0](LICENSE). The Local Studio name and logo are not covered by this license.
