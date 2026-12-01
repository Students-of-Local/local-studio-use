# Host contract

Local Studio Use is one product with several hosts: the Local Studio app, the `localstudio` plugin for T3 Code, and
a plain install with no host at all. This file is the contract between this repository and every host. A host is
any program that installs Local Studio Use, starts it, or styles its panel. Contract version: **1**.

Status: specified. The rules marked *(to build)* are not in the code yet; their pull requests are listed at the end.

## Rules

1. **One home.** This repository is the only source of the Chrome extension (`src/`, `static/`), computer use
   (`hands/`, `local-studio-computer`), the helper, native host and MCP server (`cli/`, `local-studio-browser`), and
   the default panel. The app repository and the plugin repository keep no copy; they install a release.
2. **Names stay.** These are what installed hosts and agents already use, so a rename would break them:

   | Thing | Name |
   | --- | --- |
   | Helper command | `local-studio-browser` |
   | Computer use command | `local-studio-computer` |
   | MCP server name in agent configs | `local-studio` |
   | Native messaging host | `com.localstudio.browser` |
   | Extension ID | `igjafcggmahiboobmnhfkndodphjdnhg` |
   | Install folder | `~/.local/share/local-studio-browser` (`$XDG_DATA_HOME` when set) |
   | Config folder | `~/.local-studio/browser` |

3. **Releases come from here.** *(to build)* `RELEASE_REPO` in `src/release-source.ts` becomes
   `Students-of-Local/local-studio-use`, and this repository publishes the signed `browser-v<x.y.z>` releases that
   [updates.md](updates.md) describes, built by `cli/scripts/package-release.mjs`. Today no release of the helper
   alone is published and the app carries its own copy; this rule replaces that.
4. **One install per person, shared by every host.** Every host installs with `local-studio-browser install
   --release <folder>` ([updates.md](updates.md)): one `versions/<version>-<12 hex>` folder per version under the
   install folder, the `release` pointer naming the one in use, the extension in the fixed `extension` folder, and
   the signature and checks run before any file moves. A host never installs a second copy and never downgrades; it
   upgrades only when the installed version is below its own minimum.
5. **Hosts ask before they rely.** *(to build)* `local-studio-browser contract --json` prints:

   ```json
   {"contract": 1, "version": "1.5.0", "capabilities": ["mcp", "computer", "remote", "host-theme", "host-panel"]}
   ```

   A host checks `contract == 1` and `version >= its minimum`. A helper without the command (1.4.x and older) is
   contract 0, and the host upgrades it. Within contract 1, JSON outputs only gain fields; removing or renaming one
   is contract 2.
6. **Stable JSON for host UI.** A host can draw its own native screens from these commands, whose `--json` shapes
   are part of contract 1: `contract`, `status`, `sites`, `sessions`, `tabs`, `theme`, `theme host`, `panel host`.
   Writes go through the same commands (`allow`, `theme host set`, `panel host set`), never by editing files in the
   config folder.

## The panel follows its host's theme

7. *(to build)* A host sets its theme with `local-studio-browser theme host set --host <id> --label <text> --file
   <path>` (or `--stdin`), and removes only its own with `theme host clear --host <id>`. The input is one host's
   theme; `<config folder>/host-theme.json` keeps one entry per host, with the time each was set:

   ```json
   {
     "host": "local-studio-app",
     "label": "Local Studio",
     "mode": "system",
     "light": {"bg": "#ffffff", "panel": "#f7f7f8", "text": "#1d1d1f", "muted": "#5f5f66", "border": "#dcdce0",
               "accent": "#3a6df0", "accentText": "#ffffff", "danger": "#c42b1c"},
     "dark":  {"bg": "#1e1e20", "panel": "#26262a", "text": "#f2f2f4", "muted": "#a1a1aa", "border": "#3a3a40",
               "accent": "#7aa2ff", "accentText": "#0b1020", "danger": "#ff6b5e"}
   }
   ```

   `light` and `dark` are `Palette`s (`src/appearance/palettes.ts`): `bg`, `panel`, `text`, `muted`, `border`,
   `accent`, `accentText` and `danger` are required, `soft` and `hover` are optional, and every color is `#rrggbb`.
   `mode` is `system`, `light` or `dark`. `host` is `[a-z0-9-]{1,40}`.
8. A host palette passes the checks the presets pass: every text color on its background reaches 4.5:1, and the focus
   ring and control edges reach 3:1. A pair that falls short is repaired with the presets' own helpers (`textOn`,
   `accentInk`, `controlEdge`), and `--json` lists each repair. A malformed color or field is refused, with exit 2
   and the field named.
9. Which theme the panel draws, first match wins: the person's own pick in Appearance, then the host theme, then the
   default preset. A host theme never overrides a person's pick. Appearance shows "Following Local Studio" (the
   host's label) and a way back to it.
10. The panel follows a host theme change while open, within one second and without a reload: the native host watches
    `host-theme.json` and sends the extension `{"type": "host-theme"}`.
11. Several hosts: the newest `set` applies. `clear` by one host removes only its entry, and the newest remaining one
    applies.
12. A host theme is data only, as D10 requires of every theme: colors and a mode, no code, no URLs, no selectors.
13. A missing or unreadable `host-theme.json` means no host theme. The panel never fails to draw because of it, and
    `doctor` names the problem.

## The host can write its own panel sections

14. *(to build)* A host lays out the panel with `local-studio-browser panel host set --host <id> --file <path>`,
    saved as `<config folder>/host-panel.json`:

    ```json
    {
      "host": "local-studio-app",
      "settings": {"hide": ["costs", "dictation"], "order": ["agents", "sites", "providers"],
                   "rename": {"providers": "Models"}},
      "sections": [
        {"id": "app-threads", "title": "Threads", "kind": "frame", "url": "http://127.0.0.1:18100/panel/threads"},
        {"id": "app-help", "title": "Local Studio", "kind": "cards",
         "cards": [{"title": "Open the app", "body": "Your threads and models live there.",
                    "actions": [{"label": "Open", "open": "localstudio://threads"}]}]}
      ]
    }
    ```

15. Settings section IDs are `providers`, `agents`, `connections`, `skills`, `sites`, `dictation`, `privacy`,
    `appearance`, `costs` and `about`. `agents`, `sites` and `privacy` hold the safety controls and cannot be
    hidden: a `hide` naming them is ignored and `doctor` says so. An unknown ID is ignored with a `doctor` warning.
16. A `frame` section draws a page the host serves itself, in a sandboxed iframe. Its URL must be loopback http
    (`127.0.0.1`, `[::1]` or `localhost`, any port). Anything else is refused at `set`, and a hand-edited file with
    one draws nothing for that section. The extension loads no code from a host: Manifest V3 forbids it, and the
    frame keeps the host's code in the host.
17. A frame gets the panel's colors so it matches: on load and on every theme change the panel posts
    `{"type": "local-studio-theme", "mode": "dark", "variables": {"--background": "#1e1e20", ...}}`, the same
    variables `appearanceVariables` gives the panel itself.
18. A `cards` section is text only: `title`, `body` (plain text) and up to three `actions` per card. An action opens
    a loopback URL or a `localstudio:` link. Actions run no commands.
19. A host's sections appear under its label in the panel's menu. `panel host clear --host <id>` removes them.

## What each host does

| Host | Installs | Theme | Panel |
| --- | --- | --- | --- |
| Local Studio app | Pins a minimum in `use-version`; installs or upgrades the release at start (rule 4) | Sets its theme whenever the app's appearance changes | Its own sections as `frame` pages served by the app; may draw native screens from rule 6 |
| `localstudio` plugin | Same pin; `localstudio use install` | Sets T3 Code's theme when it can read it, else none | None at first |
| No host | `install.sh` from a release, or a checkout | Presets, following the browser's light or dark | Default panel |

## Cases

Each row is a test. Rows 1 to 12 live in this repository; 13 to 16 in the host repositories.

| # | Given | Expect |
| --- | --- | --- |
| 1 | No host files, browser in dark mode | Default preset, dark |
| 2 | Valid host theme, person never picked one | Host palette drawn; Appearance says "Following Local Studio" |
| 3 | Valid host theme, person picked a preset | The person's preset drawn; host theme offered in Appearance |
| 4 | Host `text` `#777777` on `bg` `#888888` | Saved with `text` repaired to 4.5:1; `--json` lists `light.text` |
| 5 | Host `accent` is `red` | `theme host set` exits 2 naming `light.accent`; nothing saved |
| 6 | `host-theme.json` is not JSON | Default preset; `doctor` names the file |
| 7 | Host theme changes while the panel is open | Panel colors change within 1 s, no reload |
| 8 | App sets a theme, then the plugin; then the app clears its own | Plugin's theme drawn throughout the last two steps |
| 9 | `host-panel.json` hides `sites` and `costs` | `costs` hidden; `sites` shown; `doctor` warns about `sites` |
| 10 | Frame URL `https://example.com/x` | `panel host set` exits 2; nothing saved |
| 11 | Frame URL `http://127.0.0.1:18100/x` | Drawn sandboxed; receives `local-studio-theme` on load and on change |
| 12 | `contract --json` | `contract` 1 and this release's version |
| 13 | Host minimum 1.5.0, 1.6.0 installed | No change |
| 14 | Host minimum 1.6.0, 1.5.0 installed | Upgrades to the newest contract-1 release |
| 15 | Release asset checksum mismatch | Install stops; the version in use still runs |
| 16 | Helper 1.4.1 (no `contract` command) | Host treats it as contract 0 and upgrades |

## Pull requests, in order

This repository: this document; `RELEASE_REPO` and `contract`; the release workflow and install from a release
(cases 13 to 16 from the helper's side); host theme (1 to 8); host panel (9 to 11); then anything the app
repository's open `browser:` pull requests carry that this repository lacks.

The app repository: install by pin; theme and sections from the app; then remove `browser/` and close its
`browser:` pull requests with a link here. The plugin: install by pin and its theme.
