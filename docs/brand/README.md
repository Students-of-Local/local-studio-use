# Brand

Local Studio uses a blue circle with a cloud cut out of it. The background shows through the cloud and around the circle.

<p align="center"><img src="mark.svg" width="160" alt="Local Studio blue cloud"></p>

## Files

| File | Use |
| --- | --- |
| `mark.svg` | Full color mark on any background |
| `mark-mono.svg` | One color (`currentColor`), for small monochrome places |

`media/brand/build.mjs` copies both into the extension and renders its icons from them, so a change to the shape changes all of them together.

## Color

| Role | Dark | Light |
| --- | --- | --- |
| Canvas | `#120C0F` ink | `#FBF6EE` cream |
| Surface | `#1F151A` | `#FFFDF9` |
| Accent | `#DC6F42` amber | `#B8512A` burnt amber |
| Gold (warning, cursor) | `#F4C76E` | `#B86E00` |
| Wine (second glow) | `#E06690` | `#A8345F` |
| Text | `#F3EBDD` | `#1F1418` |

The mark stays `#346BF1` in both appearances. Keep the 525 by 525 viewBox and the even-odd fill rule from the
Local Studio site’s `public/images/favicon.svg`. The panel and script bar use the full color mark.

## Motion

- The cloud stays still.
- The window glows faintly amber behind the composer, a little brighter while a thread works. It never moves.
- The composer gets an amber edge while its thread works.
