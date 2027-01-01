//! Window pictures: per-window Wayland buffer capture (`hyprland_toplevel_export_manager_v1` or
//! `ext_image_copy_capture_manager_v1`), X11's own GetImage, or grim on wlroots compositors (Hyprland, Sway) for a
//! window on screen under Full Access. Saved whole as PNG; the MCP copy is cropped to `zoom` and fitted to 1280 pixels.

use crate::access::Mode;
use crate::desktop::{x11, Backend, WmWindow};
use crate::wl::{self, CaptureAttempt};
use std::io::Cursor;
use std::process::{Command, Stdio};

pub const FIT: u32 = 1280;

pub struct Image {
    pub w: u32,
    pub h: u32,
    pub rgba: Vec<u8>,
}

/// Whether windows can be captured here in `mode`, in words for the person.
pub fn available(backend: &Backend, mode: Mode) -> Result<String, String> {
    let full = mode == Mode::Full;
    match backend {
        Backend::X11(_) => Ok("X11 gives pictures of windows on the current desktop".into()),
        Backend::Hyprland(_) => {
            if let Some(proto) = wl::window_capture_protocol(true, false) {
                return Ok(format!(
                    "Wayland {proto} captures each window's own buffer (even on hidden workspaces)"
                ));
            }
            if let Some(proto) = wl::window_capture_protocol(false, true) {
                return if full {
                    Ok(format!(
                        "Wayland {proto} captures each window's own buffer under Full Access"
                    ))
                } else {
                    Err(format!(
                        "Wayland {proto} captures windows here under Full Access only"
                    ))
                };
            }
            let has_grim = Command::new("grim")
                .arg("-h")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            match (full, has_grim) {
                (true, Ok(_)) => Ok("grim captures windows that are on screen".into()),
                (false, Ok(_)) => {
                    Err("grim captures on-screen windows under Full Access only".into())
                }
                (_, Err(e)) => Err(no_grim(e)),
            }
        }
        Backend::Sway(_) => {
            if let Some(proto) = wl::window_capture_protocol(false, true) {
                return if full {
                    Ok(format!(
                        "Wayland {proto} captures each window's own buffer under Full Access"
                    ))
                } else {
                    Err(format!(
                        "Wayland {proto} captures windows here under Full Access only"
                    ))
                };
            }
            let has_grim = Command::new("grim")
                .arg("-h")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            match (full, has_grim) {
                (true, Ok(_)) => Ok("grim captures windows that are on screen".into()),
                (false, Ok(_)) => {
                    Err("grim captures on-screen windows under Full Access only".into())
                }
                (_, Err(e)) => Err(no_grim(e)),
            }
        }
        Backend::AtspiOnly(d) => {
            if let Some(proto) = wl::window_capture_protocol(false, true) {
                return if full {
                    Ok(format!(
                        "Wayland {proto} captures each window's own buffer under Full Access"
                    ))
                } else {
                    Err(format!(
                        "Wayland {proto} captures windows here under Full Access only"
                    ))
                };
            }
            Err(portal_only(d))
        }
    }
}

/// Direct per-window Wayland buffer capture (never shows overlapping windows, panels, or notifications, and works on
/// hidden workspaces). Under Default access, only exact-handle Hyprland export is permitted; `ext_image_copy_capture`
/// matches toplevels across all workspaces and is therefore restricted to Full Access.
pub fn capture_window_buffer(
    backend: &Backend,
    w: &WmWindow,
    mode: Mode,
) -> Option<Result<Image, String>> {
    let hypr_handle = match backend {
        Backend::Hyprland(_) => Some(w.id as u32),
        Backend::Sway(_) | Backend::AtspiOnly(_) => None,
        Backend::X11(_) => return None,
    };
    let allow_ext = mode == Mode::Full;
    match wl::capture_window(hypr_handle, allow_ext, &w.app, &w.title) {
        CaptureAttempt::Captured(f) => Some(Ok(Image {
            w: f.w,
            h: f.h,
            rgba: f.rgba,
        })),
        CaptureAttempt::Failed(e) => Some(Err(e)),
        CaptureAttempt::Unsupported => None,
    }
}

fn no_grim(e: std::io::Error) -> String {
    format!("grim didn't run ({e}); install grim for screenshots on wlroots")
}

fn portal_only(desktop: &str) -> String {
    let desktop = if desktop == "unknown" {
        "this desktop"
    } else {
        desktop
    };
    format!("{desktop} on Wayland lets only its own screenshot portal capture windows, and that asks the person each time")
}

/// The window's pixels, or why there are none (the caller turns it into not_supported).
pub fn capture(backend: &Backend, w: &WmWindow) -> Result<Image, String> {
    match backend {
        Backend::X11(d) => {
            if !w.visible {
                return Err(
                    "the window isn't mapped on the current desktop, so X11 has no pixels for it"
                        .into(),
                );
            }
            let (iw, ih, rgba) = x11::capture(d, w.id as u32)?;
            Ok(Image { w: iw, h: ih, rgba })
        }
        Backend::Hyprland(_) | Backend::Sway(_) => {
            if !w.visible {
                return Err(format!(
                    "the window is on {} and not on screen; grim captures only what an output shows",
                    w.workspace.as_deref().map(|x| format!("workspace {x}")).unwrap_or_else(|| "no visible workspace".into())
                ));
            }
            let (x, y, ww, hh) = w
                .rect
                .ok_or("the window manager gave no position for the window")?;
            let out = Command::new("grim")
                .args([
                    "-s",
                    "1",
                    "-t",
                    "png",
                    "-g",
                    &format!("{x},{y} {ww}x{hh}"),
                    "-",
                ])
                .stdin(Stdio::null())
                .stderr(Stdio::piped())
                .output()
                .map_err(no_grim)?;
            if !out.status.success() {
                return Err(format!(
                    "grim failed: {}",
                    String::from_utf8_lossy(&out.stderr).trim()
                ));
            }
            decode(&out.stdout)
        }
        Backend::AtspiOnly(d) => Err(portal_only(d)),
    }
}

pub fn decode(bytes: &[u8]) -> Result<Image, String> {
    let mut dec = png::Decoder::new(Cursor::new(bytes));
    dec.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = dec.read_info().map_err(|e| e.to_string())?;
    let mut buf = vec![0; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf).map_err(|e| e.to_string())?;
    let (w, h) = (info.width, info.height);
    let px = (w * h) as usize;
    let rgba = match info.color_type {
        png::ColorType::Rgba => buf[..px * 4].to_vec(),
        png::ColorType::Rgb => buf[..px * 3]
            .chunks_exact(3)
            .flat_map(|c| [c[0], c[1], c[2], 255])
            .collect(),
        png::ColorType::GrayscaleAlpha => buf[..px * 2]
            .chunks_exact(2)
            .flat_map(|c| [c[0], c[0], c[0], c[1]])
            .collect(),
        png::ColorType::Grayscale => buf[..px].iter().flat_map(|&g| [g, g, g, 255]).collect(),
        other => return Err(format!("unexpected PNG color type {other:?}")),
    };
    Ok(Image { w, h, rgba })
}

pub fn encode(img: &Image) -> Result<Vec<u8>, String> {
    let opaque = img.rgba.chunks_exact(4).all(|p| p[3] == 255);
    let mut out = vec![];
    {
        let mut enc = png::Encoder::new(&mut out, img.w, img.h);
        enc.set_depth(png::BitDepth::Eight);
        enc.set_compression(png::Compression::Fast);
        enc.set_filter(png::FilterType::Sub);
        if opaque {
            enc.set_color(png::ColorType::Rgb);
            let mut rgb = Vec::with_capacity((img.w * img.h * 3) as usize);
            for p in img.rgba.chunks_exact(4) {
                rgb.extend_from_slice(&p[..3]);
            }
            let mut wr = enc.write_header().map_err(|e| e.to_string())?;
            wr.write_image_data(&rgb).map_err(|e| e.to_string())?;
        } else {
            enc.set_color(png::ColorType::Rgba);
            let mut wr = enc.write_header().map_err(|e| e.to_string())?;
            wr.write_image_data(&img.rgba).map_err(|e| e.to_string())?;
        }
    }
    Ok(out)
}

pub fn crop(img: &Image, x: u32, y: u32, w: u32, h: u32) -> Image {
    let x = x.min(img.w.saturating_sub(1));
    let y = y.min(img.h.saturating_sub(1));
    let w = w.min(img.w - x).max(1);
    let h = h.min(img.h - y).max(1);
    let mut rgba = Vec::with_capacity((w * h * 4) as usize);
    for row in y..y + h {
        let start = ((row * img.w + x) * 4) as usize;
        rgba.extend_from_slice(&img.rgba[start..start + (w * 4) as usize]);
    }
    Image { w, h, rgba }
}

/// Fitted so the longer side is at most `max`, by averaging each source box (no aliasing on text).
pub fn fit(img: &Image, max: u32) -> Image {
    let long = img.w.max(img.h);
    if long <= max {
        return Image {
            w: img.w,
            h: img.h,
            rgba: img.rgba.clone(),
        };
    }
    let scale = max as f64 / long as f64;
    let (nw, nh) = (
        ((img.w as f64 * scale).round() as u32).max(1),
        ((img.h as f64 * scale).round() as u32).max(1),
    );
    let mut rgba = vec![0u8; (nw * nh * 4) as usize];
    for ny in 0..nh {
        let y0 = (ny as f64 / scale) as u32;
        let y1 = if ny + 1 == nh {
            img.h
        } else {
            (((ny + 1) as f64 / scale) as u32).clamp(y0 + 1, img.h)
        };
        for nx in 0..nw {
            let x0 = (nx as f64 / scale) as u32;
            let x1 = if nx + 1 == nw {
                img.w
            } else {
                (((nx + 1) as f64 / scale) as u32).clamp(x0 + 1, img.w)
            };
            let mut acc = [0u32; 4];
            let mut n = 0u32;
            for sy in y0..y1 {
                for sx in x0..x1 {
                    let i = ((sy * img.w + sx) * 4) as usize;
                    for c in 0..4 {
                        acc[c] += img.rgba[i + c] as u32;
                    }
                    n += 1;
                }
            }
            let o = ((ny * nw + nx) * 4) as usize;
            for c in 0..4 {
                rgba[o + c] = (acc[c] / n.max(1)) as u8;
            }
        }
    }
    Image { w: nw, h: nh, rgba }
}

pub fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let b = [c[0], *c.get(1).unwrap_or(&0), *c.get(2).unwrap_or(&0)];
        let n = (b[0] as u32) << 16 | (b[1] as u32) << 8 | b[2] as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if c.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

pub struct MarkBox {
    pub id: usize,
    pub ref_id: String,
    pub role: String,
    pub label: String,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

pub(crate) const DIGIT_GLYPHS: [[u8; 7]; 10] = [
    [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110], // 0
    [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110], // 1
    [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111], // 2
    [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110], // 3
    [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010], // 4
    [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110], // 5
    [0b01110, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b01110], // 6
    [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000], // 7
    [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110], // 8
    [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00001, 0b01110], // 9
];

fn blend_px(img: &mut Image, x: i32, y: i32, c: [u8; 4]) {
    if x < 0 || y < 0 || x >= img.w as i32 || y >= img.h as i32 {
        return;
    }
    let idx = ((y as u32 * img.w + x as u32) * 4) as usize;
    let a = c[3] as u32;
    let inv = 255 - a;
    for (ch, &src) in c.iter().enumerate().take(3) {
        img.rgba[idx + ch] = ((src as u32 * a + img.rgba[idx + ch] as u32 * inv) / 255) as u8;
    }
    img.rgba[idx + 3] = 255;
}

pub(crate) fn fill_rect(img: &mut Image, x: i32, y: i32, w: i32, h: i32, c: [u8; 4]) {
    let x0 = x.max(0);
    let y0 = y.max(0);
    let x1 = (x + w).min(img.w as i32);
    let y1 = (y + h).min(img.h as i32);
    for py in y0..y1 {
        for px in x0..x1 {
            blend_px(img, px, py, c);
        }
    }
}

fn stroke_rect(img: &mut Image, x: i32, y: i32, w: i32, h: i32, thick: i32, c: [u8; 4]) {
    if w <= 0 || h <= 0 {
        return;
    }
    fill_rect(img, x, y, w, thick, c);
    fill_rect(img, x, y + h - thick, w, thick, c);
    fill_rect(img, x, y, thick, h, c);
    fill_rect(img, x + w - thick, y, thick, h, c);
}

/// Test the fitted pixel rectangle before reserving a badge number.
pub fn in_crop(
    img: &Image,
    (x, y, w, h): (i32, i32, i32, i32),
    ox: f64,
    oy: f64,
    scale: f64,
) -> bool {
    let x = ((x as f64 - ox) * scale).round();
    let y = ((y as f64 - oy) * scale).round();
    let w = (w as f64 * scale).round();
    let h = (h as f64 * scale).round();
    w > 0.0 && h > 0.0 && x + w > 0.0 && y + h > 0.0 && x < img.w as f64 && y < img.h as f64
}

/// Overlays crisp Local Studio cobalt (`#346BF1`) Set-of-Marks bounding boxes and numbered pill badges onto `img`.
pub fn annotate_image(
    img: &mut Image,
    marks: &[MarkBox],
    origin_x: f64,
    origin_y: f64,
    px_per_pt: f64,
) -> usize {
    if marks.is_empty() || px_per_pt <= 0.0 {
        return 0;
    }
    let cobalt_fill = [0x34, 0x6B, 0xF1, 240];
    let cobalt_stroke = [0x34, 0x6B, 0xF1, 200];
    let white = [255, 255, 255, 255];
    let mut drawn = 0usize;
    let mut occupied: Vec<(i32, i32, i32, i32)> = Vec::new();
    for m in marks {
        let rx = ((m.x as f64 - origin_x) * px_per_pt).round() as i32;
        let ry = ((m.y as f64 - origin_y) * px_per_pt).round() as i32;
        let rw = (m.w as f64 * px_per_pt).round() as i32;
        let rh = (m.h as f64 * px_per_pt).round() as i32;
        if !in_crop(img, (m.x, m.y, m.w, m.h), origin_x, origin_y, px_per_pt) {
            continue;
        }
        stroke_rect(img, rx, ry, rw, rh, 2, cobalt_stroke);

        let digits: Vec<usize> =
            m.id.to_string()
                .bytes()
                .filter_map(|b| b.is_ascii_digit().then_some((b - b'0') as usize))
                .collect();
        let scale = 2i32;
        let glyph_w = 5 * scale;
        let glyph_h = 7 * scale;
        let gap = 2i32;
        let pad_x = 5i32;
        let pad_y = 3i32;
        let bw = digits.len() as i32 * glyph_w
            + (digits.len().saturating_sub(1) as i32) * gap
            + pad_x * 2;
        let bh = glyph_h + pad_y * 2;
        let bx = rx.clamp(2, (img.w as i32 - bw - 2).max(2));
        let mut by = ry.clamp(2, (img.h as i32 - bh - 2).max(2));
        if occupied.iter().any(|&(ox, oy, ow, oh)| {
            bx < ox + ow && bx + bw > ox && by < oy + oh && by + bh > oy
        }) {
            by = (by + bh + 2).clamp(2, (img.h as i32 - bh - 2).max(2));
        }
        occupied.push((bx, by, bw, bh));

        fill_rect(img, bx, by, bw, bh, cobalt_fill);
        stroke_rect(img, bx, by, bw, bh, 1, white);
        let mut gx = bx + pad_x;
        for d in digits {
            for (row_i, &mask) in DIGIT_GLYPHS[d].iter().enumerate() {
                for col_i in 0..5 {
                    if (mask & (1 << (4 - col_i))) != 0 {
                        fill_rect(
                            img,
                            gx + col_i * scale,
                            by + pad_y + row_i as i32 * scale,
                            scale,
                            scale,
                            white,
                        );
                    }
                }
            }
            gx += glyph_w + gap;
        }
        drawn += 1;
    }
    drawn
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offscreen_controls_do_not_use_the_visible_badge_budget() {
        let img = Image {
            w: 100,
            h: 100,
            rgba: vec![0; 40000],
        };
        let visible: Vec<_> = (0..=60)
            .map(|x| (x * 10, 0, 10, 10))
            .filter(|r| in_crop(&img, *r, 600.0, 0.0, 1.0))
            .take(60)
            .collect();
        assert_eq!(visible, [(600, 0, 10, 10)]);
        assert!(in_crop(&img, (595, 0, 10, 10), 600.0, 0.0, 1.0));
        assert!(!in_crop(&img, (650, 0, 10, 10), 600.0, 0.0, 2.0));
    }

    #[test]
    fn base64_matches_known_vectors() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn fit_keeps_aspect_and_png_round_trips() {
        let img = Image {
            w: 2560,
            h: 100,
            rgba: vec![200; 2560 * 100 * 4],
        };
        let f = fit(&img, 1280);
        assert_eq!((f.w, f.h), (1280, 50));
        assert_eq!(f.rgba[0], 200);
        let back = decode(&encode(&f).unwrap()).unwrap();
        assert_eq!((back.w, back.h), (1280, 50));
        let c = crop(&img, 10, 10, 20, 5);
        assert_eq!((c.w, c.h, c.rgba.len()), (20, 5, 400));
    }

    #[test]
    fn encode_uses_rgb_for_opaque_and_preserves_alpha_for_translucent() {
        let opaque = Image {
            w: 4,
            h: 2,
            rgba: [10, 20, 30, 255].repeat(8),
        };
        let bytes = encode(&opaque).unwrap();
        let info = png::Decoder::new(std::io::Cursor::new(&bytes))
            .read_info()
            .unwrap();
        assert_eq!(info.info().color_type, png::ColorType::Rgb);
        assert_eq!(decode(&bytes).unwrap().rgba, opaque.rgba);

        let mut translucent = opaque;
        translucent.rgba[3] = 128;
        let bytes = encode(&translucent).unwrap();
        let info = png::Decoder::new(std::io::Cursor::new(&bytes))
            .read_info()
            .unwrap();
        assert_eq!(info.info().color_type, png::ColorType::Rgba);
        assert_eq!(decode(&bytes).unwrap().rgba, translucent.rgba);
    }
}
