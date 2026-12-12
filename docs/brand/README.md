# Brand

The Local Studio mark is a solid cobalt disc cut by a cloud with three solid leaves inside, matching the native Local Studio app (`macos/Sources/Design/LogoMark.swift` and `macos/AppIcon.icon`). Both `mark.svg` and `mark-mono.svg` use a single flat vector `<path>` with `fill-rule="evenodd"`, cropped tightly to `viewBox="0 0 524 524"` so the silhouette stays crisp at 16px and 32px without gradients or filters.

<p align="center"><img src="mark.svg" width="160" alt="Local Studio mark: a cobalt disc cut by a cloud with three inner leaves"></p>

## Files

| File | Use |
| --- | --- |
| `mark.svg` | Flat cobalt mark (`#346BF1`), readable on light and dark backgrounds |
| `mark-mono.svg` | Single-ink mark (`currentColor`) for monochrome chrome and overlays |

`node media/brand/build.mjs` copies both into `src/components/local-studio-svg.ts` and renders `static/icon-{16,32,48,128}.png`.

## Color

Matches Local Studio's default palette (`linux/src/colors.rs` `DEFAULT_DARK` and `DEFAULT_LIGHT`):

| Role | Dark | Light |
| --- | --- | --- |
| Canvas | `#0A0A0A` | `#FAFAFA` |
| Surface | `#111111` | `#FFFFFF` |
| Accent | `#346BF1` cobalt | `#1B4ED8` deep cobalt |
| Text | `#ECECEC` | `#1F2328` |
| Muted | `#8B949E` | `#59636E` |
| Danger | `#F85149` | `#CF222E` |
