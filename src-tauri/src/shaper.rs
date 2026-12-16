use rustybuzz::ttf_parser::{GlyphId, OutlineBuilder};
use rustybuzz::{Direction, Face, UnicodeBuffer};
use serde::Serialize;
use std::collections::HashMap;
use std::fmt::Write;
use std::sync::{Mutex, OnceLock};

static FONT_CACHE: OnceLock<Mutex<HashMap<String, Vec<u8>>>> = OnceLock::new();

#[derive(Debug, Clone, Serialize)]
pub struct GlyphPath {
    pub path_d: String,
    pub x_offset: i32,
    pub y_offset: i32,
    pub x_advance: i32,
    pub y_advance: i32,
    pub cluster: u32,
    pub units_per_em: u16,
    pub ascender: i16,
    pub descender: i16,
}

#[derive(Debug, Clone, Serialize)]
pub struct JustifiedLineResult {
    /// "kashida" | "word_spacing" | "none"
    pub strategy: String,
    pub glyphs: Vec<GlyphPath>,
    pub extra_word_spacing_px: f32,
}

struct SvgPathBuilder {
    path: String,
}

impl SvgPathBuilder {
    fn new() -> Self {
        Self {
            path: String::with_capacity(128),
        }
    }
}

impl OutlineBuilder for SvgPathBuilder {
    fn move_to(&mut self, x: f32, y: f32) {
        let _ = write!(self.path, "M{:.2} {:.2} ", x, y);
    }

    fn line_to(&mut self, x: f32, y: f32) {
        let _ = write!(self.path, "L{:.2} {:.2} ", x, y);
    }

    fn quad_to(&mut self, x1: f32, y1: f32, x: f32, y: f32) {
        let _ = write!(self.path, "Q{:.2} {:.2} {:.2} {:.2} ", x1, y1, x, y);
    }

    fn curve_to(&mut self, x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32) {
        let _ = write!(
            self.path,
            "C{:.2} {:.2} {:.2} {:.2} {:.2} {:.2} ",
            x1, y1, x2, y2, x, y
        );
    }

    fn close(&mut self) {
        self.path.push_str("Z ");
    }
}

fn font_file_for_key(font_key: &str) -> &'static str {
    match font_key {
        "noto-nastaliq-bold" => "fonts/NotoNastaliqUrdu-Bold.ttf",
        "noto-naskh" => "fonts/NotoNaskhArabic-Regular.ttf",
        "amiri" => "fonts/Amiri-Regular.ttf",
        _ => "fonts/NotoNastaliqUrdu-Regular.ttf",
    }
}

pub fn load_font_by_key(font_key: &str) -> Result<Vec<u8>, String> {
    let cache = FONT_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    {
        let guard = cache.lock().map_err(|_| "Font cache lock poisoned".to_string())?;
        if let Some(bytes) = guard.get(font_key) {
            return Ok(bytes.clone());
        }
    }

    let path = font_file_for_key(font_key);
    let bytes = std::fs::read(path)
    .or_else(|_| std::fs::read("fonts/NotoNastaliqUrdu-Regular.ttf"))
    .map_err(|e| format!("Failed to read font '{}': {}", path, e))?;

    let mut guard = cache.lock().map_err(|_| "Font cache lock poisoned".to_string())?;
    guard.insert(font_key.to_string(), bytes.clone());
    Ok(bytes)
}

fn has_rtl_script(text: &str) -> bool {
    text.chars().any(|c| {
        matches!(
            c,
            '\u{0590}'..='\u{08FF}' | '\u{FB1D}'..='\u{FDFF}' | '\u{FE70}'..='\u{FEFF}'
        )
    })
}

pub fn shape_with_font_bytes(
    text: &str,
    dir: Option<&str>,
    font_bytes: &[u8],
) -> Result<Vec<GlyphPath>, String> {
    if text.is_empty() {
        return Ok(Vec::new());
    }

    let face = Face::from_slice(font_bytes, 0)
    .ok_or_else(|| "Invalid TTF/OTF font data".to_string())?;

    let units_per_em = face.units_per_em();
    let ascender = face.ascender();
    let descender = face.descender();

    let mut buffer = UnicodeBuffer::new();
    buffer.push_str(text);

    // Honor explicit run direction; otherwise auto-detect script direction
    let use_rtl = match dir {
        Some("ltr") => false,
        Some("rtl") => true,
        _ => has_rtl_script(text),
    };

    if use_rtl {
        buffer.set_direction(Direction::RightToLeft);
        buffer.set_script(rustybuzz::script::ARABIC);
    } else {
        buffer.set_direction(Direction::LeftToRight);
        buffer.set_script(rustybuzz::script::LATIN);
    }
    buffer.guess_segment_properties();

    let glyph_buffer = rustybuzz::shape(&face, &[], buffer);
    let infos = glyph_buffer.glyph_infos();
    let positions = glyph_buffer.glyph_positions();

    let mut glyphs = Vec::with_capacity(infos.len());
    for (info, pos) in infos.iter().zip(positions.iter()) {
        let mut builder = SvgPathBuilder::new();
        face.outline_glyph(GlyphId(info.glyph_id as u16), &mut builder);

        glyphs.push(GlyphPath {
            path_d: builder.path,
            x_offset: pos.x_offset,
            y_offset: pos.y_offset,
            x_advance: pos.x_advance,
            y_advance: pos.y_advance,
            cluster: info.cluster,
            units_per_em: units_per_em as u16,
            ascender,
            descender,
        });
    }

    Ok(glyphs)
}

fn measure_line_width_px(
    text: &str,
    dir: Option<&str>,
    font_size: f32,
    font_bytes: &[u8],
) -> Result<f32, String> {
    let glyphs = shape_with_font_bytes(text, dir, font_bytes)?;
    let upm = glyphs.first().map(|g| g.units_per_em).unwrap_or(2048).max(1) as f32;
    let scale = font_size / upm;
    Ok(glyphs.iter().map(|g| g.x_advance as f32 * scale).sum())
}

pub fn justify_line_kashida(
    text: &str,
    dir: &str,
    font_size: f32,
    target_width_px: f32,
    font_key: Option<&str>,
    max_tatweels_per_word: usize,
) -> Result<JustifiedLineResult, String> {
    let font_bytes = load_font_by_key(font_key.unwrap_or("noto-nastaliq"))?;
    let base_glyphs = shape_with_font_bytes(text, Some(dir), &font_bytes)?;
    let upm = base_glyphs.first().map(|g| g.units_per_em).unwrap_or(2048).max(1) as f32;
    let scale = font_size / upm;
    let current_width_px: f32 = base_glyphs.iter().map(|g| g.x_advance as f32 * scale).sum();

    if current_width_px >= target_width_px || text.trim().is_empty() {
        return Ok(JustifiedLineResult {
            strategy: "none".into(),
                  glyphs: base_glyphs,
                  extra_word_spacing_px: 0.0,
        });
    }

    let extra_needed_px = target_width_px - current_width_px;
    let space_count = text.trim().chars().filter(|&c| c == ' ').count();
    let tatweel_width_px = measure_line_width_px("\u{0640}", Some("rtl"), font_size, &font_bytes)?;

    if tatweel_width_px <= 0.01 || dir != "rtl" {
        let extra_space = if space_count > 0 {
            extra_needed_px / space_count as f32
        } else {
            0.0
        };
        return Ok(JustifiedLineResult {
            strategy: "word_spacing".into(),
                  glyphs: base_glyphs,
                  extra_word_spacing_px: extra_space,
        });
    }

    let words: Vec<&str> = text.split(' ').collect();
    let eligible: Vec<usize> = words
    .iter()
    .enumerate()
    .filter(|(_, w)| kashida_rs::kashida_position(w).is_some())
    .map(|(i, _)| i)
    .collect();

    if eligible.is_empty() {
        let extra_space = if space_count > 0 {
            extra_needed_px / space_count as f32
        } else {
            0.0
        };
        return Ok(JustifiedLineResult {
            strategy: "word_spacing".into(),
                  glyphs: base_glyphs,
                  extra_word_spacing_px: extra_space,
        });
    }

    let total_tatweels = (extra_needed_px / tatweel_width_px).floor() as usize;
    let cap = max_tatweels_per_word.max(1);
    let mut counts = vec![0usize; words.len()];

    let mut remaining = total_tatweels;
    let mut round = 0;
    while remaining > 0 && round < cap {
        let mut added = false;
        for &idx in &eligible {
            if remaining == 0 {
                break;
            }
            if counts[idx] < cap {
                counts[idx] += 1;
                remaining -= 1;
                added = true;
            }
        }
        if !added {
            break;
        }
        round += 1;
    }

    let display_line: String = words
    .iter()
    .enumerate()
    .map(|(i, w)| {
        if counts[i] > 0 {
            kashida_rs::elongate(w, counts[i])
        } else {
            (*w).to_string()
        }
    })
    .collect::<Vec<_>>()
    .join(" ");

    let kashida_glyphs = shape_with_font_bytes(&display_line, Some(dir), &font_bytes)?;
    let new_width_px: f32 = kashida_glyphs.iter().map(|g| g.x_advance as f32 * scale).sum();
    let leftover_px = (target_width_px - new_width_px).max(0.0);
    let extra_space = if space_count > 0 && leftover_px > 0.5 {
        leftover_px / space_count as f32
    } else {
        0.0
    };

    Ok(JustifiedLineResult {
        strategy: "kashida".into(),
       glyphs: kashida_glyphs,
       extra_word_spacing_px: extra_space,
    })
}
