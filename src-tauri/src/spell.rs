use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

#[derive(Serialize, Clone)]
pub struct SpellStatus {
    pub loaded: bool,
    pub word_count: usize,
    pub source_path: String,
}

#[derive(Serialize, Clone)]
pub struct SpellIssue {
    pub word: String,
    pub start: usize, // UTF-16 code unit / char index
    pub end: usize,
    pub suggestions: Vec<String>,
}

struct DictState {
    words: HashSet<String>,
    by_len: HashMap<usize, Vec<String>>,
    source_path: String,
}

static DICT: OnceLock<Mutex<DictState>> = OnceLock::new();

fn user_words_path() -> Option<PathBuf> {
    let home = std::env::var("HOME").ok()?;
    Some(PathBuf::from(home).join(".local/share/harfsaz/user_words.txt"))
}

/// Normalize Urdu/Arabic variants and strip Kashida + diacritics for accurate spellchecking.
pub fn normalize_urdu(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            // Strip tatweel/kashida & common Arabic/Urdu aerab diacritics
            '\u{0640}'
            | '\u{064B}'..='\u{065F}'
            | '\u{0670}'
            | '\u{06D6}'..='\u{06ED}'
            | '\u{200C}'
            | '\u{200D}' => continue,
            // Fold Arabic yeh/kaf variants to standard Urdu forms
            '\u{064A}' | '\u{0649}' => out.push('\u{06CC}'), // ي / ى -> ی
            '\u{0643}' => out.push('\u{06A9}'),              // ك -> ک
            '\u{06C1}' | '\u{0647}' | '\u{0629}' => out.push('\u{06C1}'), // ه / ة -> ہ
            _ => out.push(ch),
        }
    }
    out
}

fn is_urdu_word_char(c: char) -> bool {
    matches!(
        c,
        '\u{0600}'..='\u{06FF}'
            | '\u{0750}'..='\u{077F}'
            | '\u{FB50}'..='\u{FDFF}'
            | '\u{FE70}'..='\u{FEFF}'
            | '\u{200C}'
            | '\u{200D}'
    ) && !matches!(
        c,
        '\u{060C}' | '\u{061B}' | '\u{061F}' | '\u{06D4}' | '\u{0660}'..='\u{0669}' | '\u{06F0}'..='\u{06F9}'
    )
}

fn candidate_dict_paths() -> Vec<PathBuf> {
    let mut list = vec![
        PathBuf::from("dicts/ur_PK.dic"),
        PathBuf::from("src-tauri/dicts/ur_PK.dic"),
        PathBuf::from("../public/dicts/ur_PK.dic"),
    ];
    if let Ok(home) = std::env::var("HOME") {
        list.push(PathBuf::from(&home).join(".local/share/harfsaz/dicts/ur_PK.dic"));
        list.push(PathBuf::from(&home).join(".local/share/harfsaz/dicts/urdu_words.txt"));
    }
    list.push(PathBuf::from("/usr/share/hunspell/ur_PK.dic"));
    list.push(PathBuf::from("/usr/share/myspell/ur_PK.dic"));
    list
}

fn insert_word(state: &mut DictState, raw: &str) {
    // Strip Hunspell /AFFX flags and whitespace
    let base = raw.split('/').next().unwrap_or("").trim();
    if base.is_empty() {
        return;
    }
    let norm = normalize_urdu(base);
    if norm.chars().count() < 2 {
        return;
    }
    if state.words.insert(norm.clone()) {
        let len = norm.chars().count();
        state.by_len.entry(len).or_default().push(norm);
    }
}

fn load_dict_state() -> DictState {
    let mut state = DictState {
        words: HashSet::new(),
        by_len: HashMap::new(),
        source_path: String::new(),
    };

    for path in candidate_dict_paths() {
        if let Ok(content) = fs::read_to_string(&path) {
            state.source_path = path.to_string_lossy().into_owned();
            for (i, line) in content.lines().enumerate() {
                // Skip Hunspell word-count header line if numeric
                if i == 0 && line.trim().chars().all(|c| c.is_ascii_digit()) {
                    continue;
                }
                insert_word(&mut state, line);
            }
            break;
        }
    }

    // Load user's persistent personal dictionary
    if let Some(up) = user_words_path() {
        if let Ok(content) = fs::read_to_string(&up) {
            for line in content.lines() {
                insert_word(&mut state, line);
            }
        }
    }

    state
}

fn dict_mutex() -> &'static Mutex<DictState> {
    DICT.get_or_init(|| Mutex::new(load_dict_state()))
}

fn levenshtein_bounded(a: &[char], b: &[char], max_dist: usize) -> Option<usize> {
    let (m, n) = (a.len(), b.len());
    if m.abs_diff(n) > max_dist {
        return None;
    }
    let mut prev: Vec<usize> = (0..=n).collect();
    let mut curr = vec![0usize; n + 1];
    for i in 1..=m {
        curr[0] = i;
        let mut row_min = curr[0];
        for j in 1..=n {
            let cost = if a[i - 1] == b[j - 1] { 0 } else { 1 };
            curr[j] = (prev[j] + 1)
                .min(curr[j - 1] + 1)
                .min(prev[j - 1] + cost);
            row_min = row_min.min(curr[j]);
        }
        if row_min > max_dist {
            return None;
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    let d = prev[n];
    (d <= max_dist).then_some(d)
}

fn suggest_words(state: &DictState, word: &str, limit: usize) -> Vec<String> {
    let target: Vec<char> = word.chars().collect();
    let tlen = target.len();
    let first_ch = target.first().copied();
    let max_dist = if tlen <= 4 { 1 } else { 2 };

    let mut scored: Vec<(usize, bool, &str)> = Vec::new();
    for len in tlen.saturating_sub(max_dist)..=(tlen + max_dist) {
        if let Some(bucket) = state.by_len.get(&len) {
            for cand in bucket {
                let c_chars: Vec<char> = cand.chars().collect();
                if let Some(d) = levenshtein_bounded(&target, &c_chars, max_dist) {
                    let same_start = c_chars.first().copied() == first_ch;
                    scored.push((d, !same_start, cand.as_str()));
                }
            }
        }
    }
    scored.sort_by_key(|&(d, diff_start, _)| (d, diff_start));
    scored.into_iter().take(limit).map(|(_, _, w)| w.to_string()).collect()
}

pub fn status() -> SpellStatus {
    let guard = dict_mutex().lock().unwrap_or_else(|e| e.into_inner());
    SpellStatus {
        loaded: !guard.words.is_empty(),
        word_count: guard.words.len(),
        source_path: guard.source_path.clone(),
    }
}

pub fn check_text(text: &str) -> Vec<SpellIssue> {
    let guard = dict_mutex().lock().unwrap_or_else(|e| e.into_inner());
    if guard.words.is_empty() {
        return Vec::new();
    }

    let mut issues = Vec::new();
    let mut seen = HashSet::new();
    let mut word_start_char: Option<usize> = None;
    let mut word_buf = String::new();
    let mut char_idx = 0usize;

    let mut flush = |start: Option<usize>, end: usize, buf: &mut String, out: &mut Vec<SpellIssue>| {
        let Some(st) = start else { return; };
        let raw = buf.trim();
        let norm = normalize_urdu(raw);
        if norm.chars().count() >= 2 && !guard.words.contains(&norm) && seen.insert(norm.clone()) {
            let suggestions = suggest_words(&guard, &norm, 5);
            out.push(SpellIssue {
                word: raw.to_string(),
                start: st,
                end,
                suggestions,
            });
        }
        buf.clear();
    };

    for ch in text.chars() {
        if is_urdu_word_char(ch) {
            if word_start_char.is_none() {
                word_start_char = Some(char_idx);
            }
            word_buf.push(ch);
        } else {
            flush(word_start_char.take(), char_idx, &mut word_buf, &mut issues);
        }
        char_idx += ch.len_utf16();
    }
    flush(word_start_char.take(), char_idx, &mut word_buf, &mut issues);
    issues
}

pub fn add_user_word(word: &str) -> Result<usize, String> {
    let clean = word.trim();
    if clean.is_empty() {
        return Err("Empty word".into());
    }
    if let Some(up) = user_words_path() {
        if let Some(parent) = up.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut content = fs::read_to_string(&up).unwrap_or_default();
        if !content.is_empty() && !content.ends_with('\n') {
            content.push('\n');
        }
        content.push_str(clean);
        content.push('\n');
        fs::write(&up, content).map_err(|e| e.to_string())?;
    }
    let mut guard = dict_mutex().lock().map_err(|_| "Dict lock poisoned".to_string())?;
    insert_word(&mut guard, clean);
    Ok(guard.words.len())
}
