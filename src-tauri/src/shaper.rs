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

fn font_filename_for_key(font_key: &str) -> &'static str {
    match font_key {
        "noto-nastaliq-bold" => "NotoNastaliqUrdu-Bold.ttf",
        "noto-nastaliq" => "NotoNastaliqUrdu-Regular.ttf",
        "gulzar" => "Gulzar-Regular.ttf",
        "noto-naskh" | "noto-naskh-arabic" => "NotoNaskhArabic-Regular.ttf",
        "amiri" => "Amiri-Regular.ttf",
        "amiri-quran" => "AmiriQuran-Regular.ttf",
        "vazirmatn" => "Vazirmatn-Regular.ttf",
        "vazir" => "Vazir-Regular.ttf",
        "scheherazade" | "scheherazade-new" => "ScheherazadeNew-Regular.ttf",
        "lateef" => "Lateef-Regular.ttf",
        "noto-sans-arabic" => "NotoSansArabic-Regular.ttf",
        "noto-kufi-arabic" => "NotoKufiArabic-Regular.ttf",
        "aref-ruqaa" => "Aref-Ruqaa-Regular.ttf",
        "katibeh" => "Katibeh-Regular.ttf",
        "markazi" => "Markazi-Regular.ttf",
        "mirza" => "Mirza-Regular.ttf",
        "ibm-plex-sans-arabic" => "IBMPlexSansArabic-Regular.ttf",
        "cairo" => "Cairo-Regular.ttf",
        "tajawal" => "Tajawal-Regular.ttf",
        "sahel" => "Sahel-Regular.ttf",
        "samim" => "Samim-Regular.ttf",
        "shabnam" => "Shabnam-Regular.ttf",
        "harmattan" => "Harmattan-Regular.ttf",
        "estedad" => "Estedad-Regular.ttf",
        "ruwudu" => "Ruwudu-Regular.ttf",
        "reem-kufi" => "ReemKufi-Regular.ttf",
        "kufam" => "Kufam-Regular.ttf",
        "lalezar" => "Lalezar-Regular.ttf",
        "jomhuria" => "Jomhuria-Regular.ttf",
        "el-messiri" => "ElMessiri-Regular.ttf",
        "almarai" => "Almarai-Regular.ttf",
        "alkalami" => "Alkalami-Regular.ttf",
        "mada" => "Mada-Regular.ttf",
        "marhey" => "Marhey-Regular.ttf",
        "changa" => "Changa-Regular.ttf",
        "baloo-bhaijaan" | "baloo-bhaijaan-2" => "BalooBhaijaan2-Regular.ttf",
        "readex-pro" => "ReadexPro-Regular.ttf",
        "qahiri" => "Qahiri-Regular.ttf",
        "rakkas" => "Rakkas-Regular.ttf",
        "vibes" => "Vibes-Regular.ttf",
        "harfsaz-kufi" => "HarfsazKufi-Regular.ttf",
        "frank-ruhl" | "frank-ruhl-libre" => "FrankRuhlLibre-Regular.ttf",
        "david-libre" => "DavidLibre-Regular.ttf",
        "heebo" => "Heebo-Regular.ttf",
        "rubik" => "Rubik-Regular.ttf",
        "assistant" => "Assistant-Regular.ttf",
        "alef" => "Alef-Regular.ttf",
        "bellefair" => "Bellefair-Regular.ttf",
        "secular-one" => "SecularOne-Regular.ttf",
        "suez-one" => "SuezOne-Regular.ttf",
        "lemonada" => "Lemonada-Regular.ttf",
        "noto-sans-hebrew" => "NotoSansHebrew-Regular.ttf",
        "noto-serif-hebrew" => "NotoSerifHebrew-Regular.ttf",
        _ => "NotoNastaliqUrdu-Regular.ttf",
    }
}

pub fn load_font_by_key(font_key: &str) -> Result<Vec<u8>, String> {
    let cache = FONT_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    {
        let guard = cache
        .lock()
        .map_err(|_| "Font cache lock poisoned".to_string())?;
        if let Some(bytes) = guard.get(font_key) {
            return Ok(bytes.clone());
        }
    }

    if let Some(abs_path) = font_key.strip_prefix("sys:") {
        let bytes = std::fs::read(abs_path)
            .map_err(|e| format!("Failed to read system font '{abs_path}': {e}"))?;
        let mut guard = cache
            .lock()
            .map_err(|_| "Font cache lock poisoned".to_string())?;
        guard.insert(font_key.to_string(), bytes.clone());
        return Ok(bytes);
    }

    let filename = font_filename_for_key(font_key);
    let candidates = [
        format!("fonts/{filename}"),
            format!("../public/fonts/{filename}"),
                "fonts/NotoNastaliqUrdu-Regular.ttf".to_string(),
                "../public/fonts/NotoNastaliqUrdu-Regular.ttf".to_string(),
    ];

    let bytes = candidates
    .iter()
    .find_map(|p| std::fs::read(p).ok())
    .ok_or_else(|| format!("Failed to read font '{filename}' for key '{font_key}'"))?;

    let mut guard = cache
    .lock()
    .map_err(|_| "Font cache lock poisoned".to_string())?;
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

fn setup_buffer(text: &str, dir: Option<&str>) -> UnicodeBuffer {
    let mut buffer = UnicodeBuffer::new();
    buffer.push_str(text);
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
    buffer
}

/// Fast advance-only width measurement (zero SVG outline generation).
fn measure_advance_px(text: &str, dir: Option<&str>, face: &Face, scale: f32) -> f32 {
    // Strip U+0640 (tatweel) at shape time ONLY for fonts missing that glyph (e.g. Gulzar),
    // so switching fonts never produces broken .notdef gaps while preserving document text.
    let cleaned_cow: std::borrow::Cow<'_, str> =
        if text.contains('\u{0640}') && face.glyph_index('\u{0640}').is_none() {
            std::borrow::Cow::Owned(text.chars().filter(|&c| c != '\u{0640}').collect())
        } else {
            std::borrow::Cow::Borrowed(text)
        };
    let buffer = setup_buffer(&cleaned_cow, dir);
    let shaped = rustybuzz::shape(face, &[], buffer);
    shaped
    .glyph_positions()
    .iter()
    .map(|p| p.x_advance as f32 * scale)
    .sum()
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

    let buffer = setup_buffer(text, dir);
    let ot_features = [
        rustybuzz::Feature::new(rustybuzz::ttf_parser::Tag::from_bytes(b"kern"), 1, ..),
        rustybuzz::Feature::new(rustybuzz::ttf_parser::Tag::from_bytes(b"curs"), 1, ..),
        rustybuzz::Feature::new(rustybuzz::ttf_parser::Tag::from_bytes(b"mark"), 1, ..),
        rustybuzz::Feature::new(rustybuzz::ttf_parser::Tag::from_bytes(b"mkmk"), 1, ..),
        rustybuzz::Feature::new(rustybuzz::ttf_parser::Tag::from_bytes(b"liga"), 1, ..),
        rustybuzz::Feature::new(rustybuzz::ttf_parser::Tag::from_bytes(b"rlig"), 1, ..),
        rustybuzz::Feature::new(rustybuzz::ttf_parser::Tag::from_bytes(b"calt"), 1, ..),
    ];
    let glyph_buffer = rustybuzz::shape(&face, &ot_features, buffer);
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

pub fn justify_line_kashida(
    text: &str,
    dir: &str,
    font_size: f32,
    target_width_px: f32,
    font_key: Option<&str>,
    max_tatweels_per_word: usize,
) -> Result<JustifiedLineResult, String> {
    let font_bytes = load_font_by_key(font_key.unwrap_or("noto-nastaliq"))?;
    let face = Face::from_slice(&font_bytes, 0)
    .ok_or_else(|| "Invalid TTF/OTF font data".to_string())?;
    let upm = face.units_per_em().max(1) as f32;
    let scale = font_size / upm;

    let current_width_px = measure_advance_px(text, Some(dir), &face, scale);
    let space_count = text.trim().chars().filter(|&c| c == ' ').count();

    if current_width_px >= target_width_px - 0.5 || text.trim().is_empty() {
        return Ok(JustifiedLineResult {
            strategy: "none".into(),
                  glyphs: shape_with_font_bytes(text, Some(dir), &font_bytes)?,
                  extra_word_spacing_px: 0.0,
        });
    }

    let extra_needed_px = target_width_px - current_width_px;
    let words: Vec<&str> = text.split(' ').collect();
    let eligible: Vec<usize> = words
    .iter()
    .enumerate()
    .filter(|(_, w)| kashida_rs::kashida_position(w).is_some())
    .map(|(i, _)| i)
    .collect();

    if dir != "rtl" || eligible.is_empty() {
        let extra_space = if space_count > 0 {
            extra_needed_px / space_count as f32
        } else {
            0.0
        };
        return Ok(JustifiedLineResult {
            strategy: "word_spacing".into(),
                  glyphs: shape_with_font_bytes(text, Some(dir), &font_bytes)?,
                  extra_word_spacing_px: extra_space,
        });
    }

    // Grow tatweels stepwise and measure real shaped line width (no isolated U+0640 assumption).
    let cap = max_tatweels_per_word.max(1);
    let mut counts = vec![0usize; words.len()];
    let mut best_line = text.to_string();
    let mut best_width = current_width_px;
    let mut grew_any = false;

    'outer: for _round in 0..cap {
        let mut round_grew = false;
        for &idx in &eligible {
            counts[idx] += 1;
            let candidate = words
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

            let w = measure_advance_px(&candidate, Some(dir), &face, scale);

            if w > target_width_px + 0.5 {
                counts[idx] -= 1;
                break 'outer;
            }
            if w <= best_width + 0.01 {
                // Font ignores tatweel at this site (e.g. Noto Nastaliq Urdu) — undo and bail cleanly.
                counts[idx] -= 1;
                if !grew_any {
                    break 'outer;
                }
                continue;
            }

            best_line = candidate;
            best_width = w;
            grew_any = true;
            round_grew = true;

            if target_width_px - best_width <= 0.5 {
                break 'outer;
            }
        }
        if !round_grew {
            break;
        }
    }

    if !grew_any {
        let extra_space = if space_count > 0 {
            extra_needed_px / space_count as f32
        } else {
            0.0
        };
        return Ok(JustifiedLineResult {
            strategy: "word_spacing".into(),
                  glyphs: shape_with_font_bytes(text, Some(dir), &font_bytes)?,
                  extra_word_spacing_px: extra_space,
        });
    }

    let kashida_glyphs = shape_with_font_bytes(&best_line, Some(dir), &font_bytes)?;
    let leftover_px = (target_width_px - best_width).max(0.0);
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


/// One-click InPage-style Kashida on selected text.
/// mode = "add"   -> inserts 1 tatweel (U+0640) at the best joining site per eligible word.
/// mode = "clear" -> strips existing tatweels (U+0640) from text.
pub fn apply_kashida_to_text(text: &str, mode: &str) -> String {
    if mode == "clear" {
        return text.chars().filter(|&c| c != '\u{0640}').collect();
    }

    if mode == "sub" {
        let mut out = String::with_capacity(text.len());
        let mut removed_in_word = false;
        for ch in text.chars() {
            if ch.is_whitespace() {
                removed_in_word = false;
                out.push(ch);
            } else if ch == '\u{0640}' && !removed_in_word {
                removed_in_word = true;
            } else {
                out.push(ch);
            }
        }
        return out;
    }

    let mut out = String::with_capacity(text.len() + 16);
    let mut word = String::new();

    let flush_word = |buf: &mut String, dest: &mut String| {
        if buf.is_empty() {
            return;
        }
        // Separate trailing punctuation so kashida_position sees the clean word
        let trimmed_end = buf
            .trim_end_matches(|c: char| "۔،؛؟!.:,;)»﴾\"'".contains(c))
            .len();
        let (core, suffix) = buf.split_at(trimmed_end);

        // If the word already contains a tatweel, grow it by +1 right next to it
        if let Some(pos) = core.find('\u{0640}') {
            dest.push_str(&core[..pos]);
            dest.push('\u{0640}');
            dest.push_str(&core[pos..]);
        } else if kashida_rs::kashida_position(core).is_some() {
            dest.push_str(&kashida_rs::elongate(core, 1));
        } else {
            dest.push_str(core);
        }
        dest.push_str(suffix);
        buf.clear();
    };

    for ch in text.chars() {
        if ch.is_whitespace() {
            flush_word(&mut word, &mut out);
            out.push(ch);
        } else {
            word.push(ch);
        }
    }
    flush_word(&mut word, &mut out);
    out
}


#[derive(serde::Serialize)]
pub struct SystemFontInfo {
    pub name: String,
    pub path: String,
}

/// Scans user/system font directories for locally installed TTF/OTF fonts (e.g., Noori/Faiz/Sadaf).
pub fn list_system_fonts() -> Vec<SystemFontInfo> {
    let mut results = Vec::new();
    let mut dirs = Vec::new();
    if let Ok(home) = std::env::var("HOME") {
        dirs.push(std::path::PathBuf::from(&home).join(".local/share/fonts"));
        dirs.push(std::path::PathBuf::from(&home).join(".fonts"));
    }
    dirs.push(std::path::PathBuf::from("/usr/share/fonts"));

    fn walk(dir: &std::path::Path, out: &mut Vec<SystemFontInfo>, depth: usize) {
        if depth > 4 { return; }
        let Ok(entries) = std::fs::read_dir(dir) else { return; };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, out, depth + 1);
            } else if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
                let ext_l = ext.to_ascii_lowercase();
                if ext_l == "ttf" || ext_l == "otf" {
                    let name = path.file_stem().and_then(|s| s.to_str()).unwrap_or("").to_string();
                    let lower = name.to_ascii_lowercase();
                    let is_kbd_helper = lower.starts_with("kbd");
                    let is_urdu = [
                        "urdu", "nastaliq", "nastaleeq", "naskh", "noori", "jameel",
                        "awami", "mehr", "faiz", "lahori", "sadaf", "alqalam", "al-qalam",
                        "nafees", "alvi", "fajer", "gulzar", "amiri", "mirza", "kasheeda",
                        "kashida", "scheherazade", "lateef", "kufi", "ruqaa", "diwani",
                        "thuluth", "arab", "farsi", "persian", "vazirmatn", "bashir",
                    ].iter().any(|kw| lower.contains(kw));
                    if !name.is_empty() && is_urdu && !is_kbd_helper {
                        out.push(SystemFontInfo {
                            name,
                            path: path.to_string_lossy().into_owned(),
                        });
                    }
                }
            }
        }
    }

    for d in dirs {
        walk(&d, &mut results, 0);
    }
    results.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    results.dedup_by(|a, b| a.name.eq_ignore_ascii_case(&b.name));
    results
}
