# local-studio-computer for Windows

Local Studio's native computer-use helper for Windows: `local-studio-computer mcp [--connector]`. It speaks the hands protocol (`docs/hands-protocol.md`) over stdio using Windows UI Automation (`IUIAutomation` with single-pass `IUIAutomationCacheRequest`), background Win32 messaging (`PostMessageW`), and background window capture (`PrintWindow` with `PW_RENDERFULLCONTENT`).

Single standalone executable with zero runtime dependencies (release LTO + strip):

```powershell
cargo build --release
copy target\release\local-studio-computer.exe "$env:LOCALAPPDATA\local-studio\bin\"
```

## Subcommands

- `local-studio-computer mcp [--connector]`: stdio JSON-RPC 2.0 MCP server. `--connector` enforces the remote cap and answers `initialize` as `local-studio-connector`.
- `local-studio-computer grants --json`: reports live UI Automation, window enumeration, background capture, and UIPI elevation status.
- `local-studio-computer grant [--open]`: checks UIA availability and current token elevation, explains Windows UIPI behavior for elevated apps, and with `--open` launches `ms-settings:easeofaccess`.
- `local-studio-computer --version`: prints the helper version.

## Performance and Background Safety

- **Single-pass cached UIA walks**: `ElementFromHandleBuildCache` with `TreeScope_Subtree` fetches control type, name, automation id, bounding rect, enabled/offscreen/focus/password flags, runtime id, value, toggle, expand/collapse, selection, range, grid, and pattern-availability flags in one cross-process COM call, falling back to cached `ControlViewWalker` traversal only if a provider omits cached children.
- **Zero-interruption actions**: prefers UIA control patterns (`Invoke`, `Value`, `RangeValue`, `Toggle`, `SelectionItem`, `Scroll`, `ExpandCollapse`) and falls back to targeted `PostMessageW` without `SetForegroundWindow` or `SendInput` cursor hijacking.
- **Non-interruption guard**: checks `GetForegroundWindow` and `GetLastInputInfo` before every acting verb and refuses (`in_use` / `window_in_use`) to collide with a window the user is actively using. `open` launches minimized/inactive and restores the previous foreground window if focus shifts.
- **Background capture**: `PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT)` writes directly to a top-down 32-bit DIB section and encodes with fast PNG compression without raising occluded windows.

## Tests

Core protocol, row formatting, access policy, guard, MCP wire, and CLI tests run on macOS, Linux, and Windows:

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

Windows CI (`.github/workflows/browser-hands-windows.yml`) builds the release `.exe` on `windows-latest` and runs `cli/test/hands-conformance.test.mjs` across `full`, `default`, and `read_only` access modes.
