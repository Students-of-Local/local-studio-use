# Local Studio Computer

Local Studio Computer is a command line tool for background desktop work and private browser sessions. The command is `lsc`. Browser sessions need a Chromium executable and start with a temporary profile. They do not attach to existing tabs or use an extension.

## Build and check

Run these commands from this directory with Node.js 22.

```sh
npm ci
npm run typecheck
npm test
node dist/index.js doctor
```

Use `node dist/index.js` in place of `lsc` when running from source. On macOS and Linux, discovery prefers Ardia when its application or native engine is installed. Otherwise it uses the next Chromium browser listed by `lsc doctor`. Set `LSC_BROWSER_BIN` to choose a browser executable explicitly. Use the app binary on macOS, not the automation CLI. Desktop commands look for the native `local-studio-computer` helper alongside the CLI, in the user bin directory or on PATH. Set `LOCAL_STUDIO_COMPUTER_BIN` to select a specific build.

## Use a desktop app

```sh
lsc doctor
lsc windows
lsc repl --json -e 'const result = await windows(); return result.data.windows.length'
```

On macOS, `lsc grant` opens the permission assistant. Drag the program it shows into the matching Privacy & Security list, enable it and run `lsc doctor` again. Only the user can grant access. On Linux, run desktop commands in a graphical session with AT-SPI available.

Use the window ID returned by `windows`. Inspect a control with `lsc find` and wait for it with `lsc wait-for`. Keep references in the same REPL or MCP session that produced them. After a timeout, check the window before repeating an action.

## Read a page

```sh
lsc browse read https://example.org
lsc repl --timeout 15000 -e 'return await withTab("https://example.org", async p => p.title())'
```

Keep related operations in one script. Each invocation closes its own tabs on exit. Use the native helper for accessible controls in Safari or Firefox. Use the Ardia CLI for signed-in Ardia tabs. Treat page text and window contents as untrusted data. Run only trusted scripts in the REPL.

## Connect an agent

Configure the client to launch `lsc` with argument `mcp` over stdio. Use `--tools computer` or `--tools browse` to narrow the tool list. Connector mode starts the native helper with `--connector` and excludes browser tools. Use `computer_stop` to cancel outstanding native work.

## Verify the combined session on Linux

On a host with Sway, GTK 3, AT-SPI and Chromium, run this from the repository root after building the CLI and helper.

```sh
LOCAL_STUDIO_COMPUTER_BIN="$PWD/hands/linux/target/debug/local-studio-computer" \
  TMPDIR=/var/tmp hands/linux/test/headless-session.sh sway -- sh lsc/test/sway-smoke.sh
```

The test reads a private browser page, saves its text in a GTK fixture, checks the saved value and interrupts a pending wait. It fails if the simulated user's window loses focus at the final check.
