# Development Rules

This file is the source of truth for coding agents in this repository.

## Overview

`local-studio-use` is the unified **Local Studio Computer (`lsc`)** repository:
- `hands/mac`: macOS native helper (`local-studio-computer`), Swift + Rust engine, Accessibility + ScreenCaptureKit + drag-and-drop `grant` assistant.
- `hands/linux`: Linux native static Rust helper (`local-studio-computer`), AT-SPI2 + Hyprland/Sway/X11 + Wayland off-screen capture.
- `hands/windows`: Windows native Rust helper (`local-studio-computer.exe`), UI Automation + PrintWindow capture.
- `cli/`: Unified `lsc` CLI, Ardia-style `lsc repl`, zero-extension hybrid browser engine (`cli/src/browser.ts`), and stdio MCP server (`lsc mcp`).

There is no Chrome extension in this repository. Browser control works through zero-extension CDP/headless Chromium (`cli/src/browser.ts`) and background OS computer use for all browsers (Safari, Firefox, Chrome, Helium, Ardia, Brave, Edge).

## Commands

Run before saying work is done:

```bash
./check.sh
(cd hands/mac && swift test -j 2)           # on macOS
(cd hands/linux && cargo test)              # on Linux
(cd hands/windows && cargo test)            # cross-platform unit tests
```

## Protocol Lockstep

Whenever changing any tool schema or verb behavior in `hands/mac`, `hands/linux`, or `hands/windows`, update all four together:
1. `docs/hands-protocol.md`
2. `cli/test/helpers/hands-conformance.mjs`
3. `cli/test/helpers/fake-hands.mjs`
4. All three OS helpers (`hands/mac`, `hands/linux`, `hands/windows`)

## Brand & UX Rules

- Background computer use must never steal focus, move the user's cursor, or open uninvited HUDs or overlays.
- Use the official Local Studio cobalt palette (`#346BF1` / `#1B4ED8`) and circle-boolean cloud-and-three-leaves mark (`docs/brand/mark.svg` and `hands/mac/Sources/LocalStudioComputer/LocalStudioLogo.swift`).
- Never store personal paths, secrets, or credentials in the repo.
