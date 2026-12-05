# The extension's brand

The extension and its helper match Local Studio's mark, colors, and voice. The source mark lives in [docs/brand](../../docs/brand/README.md); this file explains how the extension renders it.

## Mark

`node media/brand/build.mjs` copies `docs/brand/mark.svg` and `docs/brand/mark-mono.svg` into `src/components/local-studio-svg.ts` and renders `static/icon-{16,32,48,128}.png`. Add `--svg` to skip PNG generation. Point `LOCAL_STUDIO_BROWSER_CHROMIUM` at any Chromium binary when Playwright's build is not installed. Never edit generated outputs by hand; `test/local-studio-logo.test.mjs` checks that code and PNGs match `docs/brand`.

Draw the mark on a bare background with no tile, outline, shadow, or rotation.

## Palette

The default preset (`standard` in `src/appearance/palettes.ts`) and fallbacks in `src/app.css` match Local Studio's neutral and cobalt palette. Every text pair reaches WCAG AA (4.5:1); `src/appearance/tokens.ts` adjusts accent text automatically for custom accents.

| Role | Light | Dark |
| --- | --- | --- |
| Page | `#fafafa` | `#0a0a0a` |
| Card | `#ffffff` | `#111111` |
| Quiet fill | `#f2f2f2` | `#161616` |
| Text | `#1f2328` | `#ececec` |
| Muted text | `#59636e` | `#8b949e` |
| Border | `#d8dee4` | `#22262c` |
| Accent and text on it | `#1b4ed8`, `#ffffff` | `#346bf1`, `#ffffff` |
| Error | `#cf222e` | `#f85149` |
| Done | `#1a7f37` | `#3fb950` |

The panel opens dark until the user picks light or Match system. It uses the system UI font and bundles no webfonts. While an agent script runs in a page, the viewport edge glows faintly cobalt and stays still.

## Voice

Plain, direct American English. State what the tool does and what the user controls. Avoid hype, em or en dashes, and filler words. Safety claims name the exact guard and who approves.
