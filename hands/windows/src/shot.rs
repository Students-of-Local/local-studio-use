//! Window picture utilities: fast PNG encoding (Compression::Fast + FilterType::Sub),
//! decoding, cropping, box-averaged downscaling to 1280px, and base64 encoding.

#[cfg(test)]
use std::io::Cursor;

pub const FIT: u32 = 1280;

#[derive(Clone, Debug)]
pub struct Image {
    pub w: u32,
    pub h: u32,
    pub rgba: Vec<u8>,
}

#[cfg(test)]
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
            .as_chunks::<3>()
            .0
            .iter()
            .flat_map(|c| [c[0], c[1], c[2], 255])
            .collect(),
        png::ColorType::GrayscaleAlpha => buf[..px * 2]
            .as_chunks::<2>()
            .0
            .iter()
            .flat_map(|c| [c[0], c[0], c[0], c[1]])
            .collect(),
        png::ColorType::Grayscale => buf[..px].iter().flat_map(|&g| [g, g, g, 255]).collect(),
        other => return Err(format!("unexpected PNG color type {other:?}")),
    };
    Ok(Image { w, h, rgba })
}

/// Encodes `img` to PNG using fast deflate + Sub filter for minimal latency on desktop UI frames.
pub fn encode(img: &Image) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity((img.w as usize * img.h as usize) / 2);
    {
        let mut enc = png::Encoder::new(&mut out, img.w, img.h);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        enc.set_compression(png::Compression::Fast);
        enc.set_filter(png::FilterType::Sub);
        let mut wr = enc.write_header().map_err(|e| e.to_string())?;
        wr.write_image_data(&img.rgba).map_err(|e| e.to_string())?;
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
        return img.clone();
    }
    let scale = max as f64 / long as f64;
    let (nw, nh) = (
        ((img.w as f64 * scale).round() as u32).max(1),
        ((img.h as f64 * scale).round() as u32).max(1),
    );
    let mut rgba = vec![0u8; (nw * nh * 4) as usize];
    for ny in 0..nh {
        let y0 = (ny as f64 / scale) as u32;
        let y1 = (((ny + 1) as f64 / scale) as u32).clamp(y0 + 1, img.h);
        for nx in 0..nw {
            let x0 = (nx as f64 / scale) as u32;
            let x1 = (((nx + 1) as f64 / scale) as u32).clamp(x0 + 1, img.w);
            let mut acc = [0u32; 4];
            let mut n = 0u32;
            for sy in y0..y1 {
                for sx in x0..x1 {
                    let i = ((sy * img.w + sx) * 4) as usize;
                    for (c, slot) in acc.iter_mut().enumerate() {
                        *slot += img.rgba[i + c] as u32;
                    }
                    n += 1;
                }
            }
            let o = ((ny * nw + nx) * 4) as usize;
            for (c, &val) in acc.iter().enumerate() {
                rgba[o + c] = (val / n.max(1)) as u8;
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

const DIGIT_GLYPHS: [[u8; 7]; 10] = [
    [
        0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110,
    ],
    [
        0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110,
    ],
    [
        0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111,
    ],
    [
        0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110,
    ],
    [
        0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010,
    ],
    [
        0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110,
    ],
    [
        0b01110, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b01110,
    ],
    [
        0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000,
    ],
    [
        0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110,
    ],
    [
        0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00001, 0b01110,
    ],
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

fn fill_rect(img: &mut Image, x: i32, y: i32, w: i32, h: i32, c: [u8; 4]) {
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

/// Overlays Local Studio cobalt (`#346BF1`) Set-of-Marks boxes and numbered pill badges onto `img`.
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
        if rx + rw <= 0 || ry + rh <= 0 || rx >= img.w as i32 || ry >= img.h as i32 {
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
        if occupied
            .iter()
            .any(|&(ox, oy, ow, oh)| bx < ox + ow && bx + bw > ox && by < oy + oh && by + bh > oy)
        {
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
    fn base64_matches_known_vectors() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn fit_keeps_aspect_and_fast_png_round_trips() {
        let img = Image {
            w: 2560,
            h: 100,
            rgba: vec![200; 2560 * 100 * 4],
        };
        let f = fit(&img, 1280);
        assert_eq!((f.w, f.h), (1280, 50));
        assert_eq!(f.rgba[0], 200);
        let bytes = encode(&f).unwrap();
        let back = decode(&bytes).unwrap();
        assert_eq!((back.w, back.h), (1280, 50));
        let c = crop(&img, 10, 10, 20, 5);
        assert_eq!((c.w, c.h, c.rgba.len()), (20, 5, 400));
    }
}
