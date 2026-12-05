# Development Rules

Source of truth for coding agents in this repository (`CLAUDE.md` points here; human contributors see `CONTRIBUTING.md`). If no concrete task was given, read `README.md` first.

## Commands and Checks

Run the checks your change touches before claiming done (CI runs these in `.github/workflows/browser-ci.yml`):

```bash
./check.sh                               # format, lint, types, theme check, extension tests
npx biome check .                        # format and lint
npx tsc --noEmit                         # extension type check
node scripts/check-theme.mjs             # no hard-coded colors outside tokens and allowlist
node --import tsx --test test/*.test.mjs # extension unit tests
(cd cli && npx tsc --noEmit && npm test) # CLI build and unit tests
```

- Do not start `npm run dev` (dev watcher runs separately via `./dev.sh`).
- Build extension without bumping the version: `LOCAL_STUDIO_BROWSER_NO_BUMP=1 LOCAL_STUDIO_BROWSER_OUT_DIR=<dir> npm run build`.
- Bridge reload after `src/` edits: `npm run build && local-studio-browser reload` (always `&&`, never reload after a failed build). Use `local-studio-browser debug` for bridge state and timings.
- End-to-end and DOM benchmark (requires `cd cli && npx playwright-core install chromium`): `(cd cli && npm run test:e2e)`, `(cd cli && npm run test:e2e:panel)`, and `(cd cli && npm run bench:dom)` (44 pages in `cli/test/dom-bench/pages/`, ratchet in `floor.json`; update only with `node test/dom-bench/run.mjs --update`, never simplify a page or switch to a selector).
- A unit test proves logic, not what the user sees on screen. State exactly what you ran.

## Names and Identifiers

The product is **Local Studio**. The extension and `local-studio-browser` are its browser use; `local-studio-computer` is its computer use. No shipped file, filename, or build output may contain an earlier product name (`test/product-name.test.mjs`).

- CLI command, npm package, and `User-Agent`: `local-studio-browser` (`COMMAND_NAME` in `cli/src/self.ts`). Build CLI-printed commands as template literals using `${COMMAND_NAME}` (`cli/test/rendered-names.test.mjs`). Extension commands come from `hostCommand()` (`src/bridge/host-command.ts`).
- MCP server name: `local-studio` (`MCP_NAME`, `DEFAULT_MCP_NAME`). Native host: `com.localstudio.browser`. Services: `com.localstudio.browser.*`.
- Socket dir: `/tmp/local-studio-browser-<user>` (`LOCAL_STUDIO_BROWSER_SOCKET_DIR`). Config dir: `~/.local-studio/browser` (`LOCAL_STUDIO_BROWSER_DIR` / `LOCAL_STUDIO_DATA_DIR`). Data/cache: `~/.local/share/local-studio-browser`, `~/.cache/local-studio-browser`.
- Env vars: read via `envVar("NAME")` (`cli/src/env.ts`) -> `LOCAL_STUDIO_BROWSER_*` (and `LOCAL_STUDIO_COMPUTER_*` for hands).
- Pinned extension ID: `igjafcggmahiboobmnhfkndodphjdnhg` (`src/bridge/extension-id.json`). Never change `manifest.chrome.json`'s `key`.

## Single Executable and Packaging

- `cli/scripts/compile.mjs` builds `local-studio-browser` via `bun build --compile --bytecode` with `LOCAL_STUDIO_BROWSER_CLI_COMPILED=1` (`cli/src/self.ts`).
- `scripts/package-release.mjs` produces test archives for `local-studio-browser install --release`. Re-run `cd cli && node --test test/compiled.test.mjs` after touching launchers, `install.ts`, `paths.ts`, or `index.ts`.
- Any test calling `install` must set a throwaway `HOME` and unset `XDG_CONFIG_HOME` and `XDG_DATA_HOME`.

## Code Quality and Dependencies

- Avoid `any` unless unavoidable; inspect `node_modules` types instead of guessing.
- Never use inline imports (`await import(...)` or `import("pkg").Type`) in `background.js` or outside explicit lazy wrappers in `src/lazy/`.
- Ask before removing intentional functionality.
- Upstream `@mariozechner/mini-lit`, `pi-ai`, `pi-web-ui`, and `pi-agent-core` live in `vendor/` (gitignored). Persist required `pi-mono` edits in `patches/pi-mono.patch` (`scripts/setup-siblings.sh`).

## Skills and Plugins

- Shipped skills live in `skills/` (`SKILL.md` with matching `name` and one-line `description`, max 150 lines / 8,000 chars; optional `asks.txt`, `where.txt`, `names.txt`). Validate with `LOCAL_STUDIO_SKILLS_DIR=$PWD/skills local-studio skills list --shipped --json`. Treat skill edits as security changes (`docs/skill-security.md`); never quote attack strings or commit personal skills.
- `plugins/browser-use` and `plugins/computer-use` are Local Studio v0 plugins (`capabilities = []`). Add any new plugin file to `PLUGINS` in `cli/src/local-studio.ts` and validate with `scripts/validate-local-studio-plugins.sh`.

## Brand and Sign-in Policy

- Brand mark and palette live in `docs/brand/` and `media/brand/BRAND.md`. Regenerate `src/components/local-studio-svg.ts` and `static/icon-*.png` via `node media/brand/build.mjs` (never edit generated outputs by hand; `test/local-studio-logo.test.mjs` verifies them).
- Sign-in policy (`docs/auth-policy.md`, `test/auth-policy.test.mjs`): API keys plus only documented third-party subscription routes using Local Studio's own registration (Sign in with ChatGPT open-source flow, GitHub Copilot via Copilot SDK). Tokens stay in `cli/src/subscriptions/`. Never spoof another app's OAuth client id/headers, spawn provider CLIs, or add Claude/Google subscription sign-ins.

## Git, Changelog, and Review Rules

- Never run `git add -A`, `git add .`, `git reset --hard`, `git checkout .`, `git clean -fd`, `git stash`, or `git commit --no-verify`. Stage explicit file paths only.
- Never commit unless asked. Every change goes through a PR against `main` with green CI. Never weaken a check or CI in a feature PR.
- `CHANGELOG.md`: add new entries under `## [Unreleased]` (`Breaking Changes`, `Added`, `Changed`, `Fixed`, `Removed`). Start with one user-facing sentence under 110 chars; never modify released sections.
- `docs/decisions.md`: append new design defaults (`D1`, `D2`, ...); never rewrite existing entries.
- Prose style: technical, direct, concise; no emojis, no filler.

## Repository Map

- `src/`: extension (`sidepanel.ts`, `background.ts`, `browser/`, `bridge/`, `models/`, `auth/`, `subscriptions/`, `privacy/`, `dialogs/`, `tools/`, `components/`, `composer/`, `transcript/`, `artifacts/`, `prompts/`, `storage/`)
- `cli/src/`: `local-studio-browser` CLI, native host (`host.ts`), Unix-socket client (`client.ts`), MCP server (`mcp.ts`), setup/doctor/install, skills, library, remote/hub/tunnels, signed updates
- `hands/`: native computer-use helpers (`hands/linux/` Rust AT-SPI/X11/Wayland, `hands/mac/` Swift + Rust engine)
- `test/`, `cli/test/`: extension and CLI test suites (including `e2e` and `dom-bench`)
- `static/manifest.chrome.json`, `docs/`, `media/brand/`, `plugins/`, `skills/`, `.github/`
