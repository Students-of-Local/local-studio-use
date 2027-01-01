//! Compose exact window buffers locally. Only the fitted pixels survive each push.
use crate::shot::{self, fill_rect, Image, DIGIT_GLYPHS};
use serde_json::{json, Value};

pub struct Sheet {
    canvas: Image,
    count: usize,
    tiles: Vec<Value>,
}

impl Sheet {
    pub fn new(count: usize) -> Self {
        let h = if count <= 2 { 600 } else { 1200 };
        let rgba = [16, 25, 40, 255].repeat(1600 * h as usize);
        let canvas = Image { w: 1600, h, rgba };
        Self { canvas, count, tiles: Vec::new() }
    }

    pub fn push(&mut self, image: &Image, id: i64) {
        let i = self.tiles.len();
        let (w, h) = (image.w, image.h);
        if i >= self.count || self.count > 4 || w == 0 || h == 0 || image.rgba.len() > 128 << 20
            || w.checked_mul(h).and_then(|n| n.checked_mul(4)) != Some(image.rgba.len() as u32)
        {
            self.count = 0; // A bad or extra frame invalidates the entire sheet.
            return;
        }
        // Each 800 x 600 cell leaves a 12px margin and a 36px number band.
        let long = w.max(h) as u64;
        let fit = (776 * long / w as u64).min(540 * long / h as u64);
        let fitted;
        let frame = if fit < long { fitted = shot::fit(image, fit as u32); &fitted } else { image };
        let (width, height) = (frame.w, frame.h);
        let left = if self.count == 3 && i == 2 { 400 } else { (i % 2) as u32 * 800 };
        let x = left + (800 - width) / 2;
        let y = (i / 2) as u32 * 600 + (636 - height) / 2;
        let canvas = &mut self.canvas;
        for (row, pixels) in frame.rgba.chunks_exact(width as usize * 4).enumerate() {
            let start = ((y as usize + row) * 1600 + x as usize) * 4;
            canvas.rgba[start..start + pixels.len()].copy_from_slice(pixels);
        }
        self.tiles.push(json!({"number":i+1,"window":id,"x":x,"y":y,"width":width,"height":height}));
        let (x, y) = (x as i32, y as i32 - 36);
        fill_rect(canvas, x, y + 1, 31, 31, [50, 102, 229, 255]);
        for (row, bits) in DIGIT_GLYPHS[i + 1].iter().enumerate() {
            for col in 0..5 {
                if bits & (16 >> col) != 0 {
                    fill_rect(canvas, x + 8 + col * 3, y + 6 + row as i32 * 3, 3, 3, [255; 4]);
                }
            }
        }
        for n in 0..self.count {
            let color = if i == n { [144, 175, 255, 255] } else { [65, 80, 106, 255] };
            fill_rect(canvas, x + 44 + 18 * n as i32, y + 15, 13, 3, color);
        }
    }

    pub fn finish(self) -> Result<(Vec<u8>, Value), String> {
        if self.count < 2 || self.tiles.len() != self.count {
            return Err("Incomplete window previews. Refresh the window list.".into());
        }
        Ok((shot::encode(&self.canvas)?, Value::Array(self.tiles)))
    }
}

#[test]
fn ordered_viewports_preserve_all_corners_and_keep_numbers_outside() {
    let mut sheet = Sheet::new(2);
    for (w, h, id) in [(540, 1080, 83), (1552, 776, 17)] {
        let mut image = Image { w, h, rgba: [id, 0, 0, 255].repeat((w * h) as usize) };
        for (x, y, c) in [(0, 0, 1), (w - 8, 0, 2), (0, h - 8, 3), (w - 8, h - 8, 4)] {
            fill_rect(&mut image, x as i32, y as i32, 8, 8, [id, c, 0, 255]);
        }
        sheet.push(&image, id as i64);
    }
    let (png, tiles) = sheet.finish().unwrap();
    let out = shot::decode(&png).unwrap();
    assert_eq!((out.w, out.h), (1600, 600));
    for (i, id, width, height) in [(0, 83, 270, 540), (1, 17, 776, 388)] {
        let tile = &tiles[i];
        let x = tile["x"].as_u64().unwrap() as usize;
        let y = tile["y"].as_u64().unwrap() as usize;
        assert_eq!(*tile, json!({"number":i+1,"window":id,"x":x,"y":y,"width":width,"height":height}));
        let pixel = |x, y| &out.rgba[(y * 1600 + x) * 4..][..4];
        for (u, v, c) in [(0,0,1), (width-1,0,2), (0,height-1,3), (width-1,height-1,4)] {
            assert_eq!(pixel(x + u, y + v), &[id, c, 0, 255]);
        }
        assert_eq!(pixel(x + 15, y - 29), &[255; 4]);
        assert_eq!(pixel(x + 12, y - 29) == [255; 4], i == 1);
    }
}

#[test]
fn fractional_fit_includes_the_last_source_row_and_column() {
    for (w, h) in [(12, 7), (7, 12)] {
        let mut image = Image { w, h, rgba: vec![0; (w * h * 4) as usize] };
        *image.rgba.last_mut().unwrap() = 255;
        let fitted = shot::fit(&image, 4);
        assert_eq!(fitted.rgba.last(), Some(&21)); // one opaque pixel in the final 3x4 or 4x3 box
    }
}

#[test]
fn three_previews_center_the_last_window_and_its_number() {
    let mut sheet = Sheet::new(3);
    let windows = [(49, 320, 240, 240, 198), (12, 400, 300, 1000, 168), (27, 776, 540, 412, 648)];
    for (id, w, h, _, _) in windows {
        sheet.push(&Image { w, h, rgba: [id, 90, 70, 255].repeat((w * h) as usize) }, id as i64);
    }
    let (png, tiles) = sheet.finish().unwrap();
    let out = shot::decode(&png).unwrap();
    assert_eq!((out.w, out.h), (1600, 1200));
    let pixel = |x: usize, y: usize| &out.rgba[(y * 1600 + x) * 4..][..4];
    for (i, (id, w, h, x, y)) in windows.into_iter().enumerate() {
        assert_eq!(tiles[i], json!({"number":i+1,"window":id,"x":x,"y":y,"width":w,"height":h}));
        for u in [x, x + w as usize - 1] {
            for v in [y, y + h as usize - 1] {
                assert_eq!(pixel(u, v), &[id, 90, 70, 255]);
            }
        }
    }
    // Read the actual digit independently of the renderer's glyph table.
    for (row, bits) in [30, 1, 1, 14, 1, 1, 30].into_iter().enumerate() {
        for col in 0..5 {
            let color = if bits & (16 >> col) != 0 { [255; 4] } else { [50, 102, 229, 255] };
            assert_eq!(pixel(421 + col * 3, 619 + row * 3), &color);
        }
    }
    for x in [411, 1188] {
        assert_eq!(pixel(x, 648), &[16, 25, 40, 255]);
    }
}
