//! Harfsaz — Tauri application entry. Wires the Nastaliq shaper and the Claude AI
//! bridge as invokable commands the React frontend can call.

mod account;
mod spell;
mod ai;
mod inpage;
mod printing;
mod settings;
mod shaping;
mod shaper;

use ai::{AiRequest, AiResponse};
use shaping::{RenderLayout, ShapedRun};

/// Shape a run of (Urdu) text into positioned glyphs.
///
/// `font_bytes` is the raw font file sent from the frontend as a byte array.
#[tauri::command]
fn shape_text(text: String, font_bytes: Vec<u8>, font_size: f32) -> Result<ShapedRun, String> {
    shaping::shape_text(&text, &font_bytes, font_size)
}
/// Lay out text into a frame and return positioned vector glyphs (SVG paths) —
/// the print-grade render path.
#[tauri::command]
fn layout_text(
    text: String,
    font_bytes: Vec<u8>,
    font_size: f32,
    frame_width: f32,
    align: Option<String>,
) -> Result<RenderLayout, String> {
    // "justify" triggers kashida elongation; other values just set line origin.
    let align = align.unwrap_or_else(|| "right".to_string());
    shaping::layout_text(&text, &font_bytes, font_size, frame_width, &align)
}

#[tauri::command]
fn measure_text_height(
    text: String,
    font_key: Option<String>,
    font_size: f32,
    frame_width: f32,
    align: Option<String>,
) -> Result<f32, String> {
    let bytes = shaper::load_font_by_key(font_key.as_deref().unwrap_or("noto-nastaliq"))?;
    let align = align.unwrap_or_else(|| "right".to_string());
    let layout = shaping::layout_text(&text, &bytes, font_size, frame_width, &align)?;
    Ok(layout.used_height)
}

/// Run an AI task (write / proofread / translate / layout) via Claude.
#[tauri::command]
async fn ai_task(req: AiRequest) -> Result<AiResponse, String> {
    ai::run_task(req).await
}

/// Multi-turn chat with conversation context (the AI panel's chat thread).
#[tauri::command]
async fn ai_chat(
    messages: Vec<ai::ChatMessage>,
    system: String,
) -> Result<ai::AiResponse, String> {
    ai::chat(messages, system).await
}

/// Add diacritics/harakat (تشكيل) to RTL text for the given base language.
#[tauri::command]
async fn ai_add_diacritics(
    text: String,
    lang: String,
    model: Option<String>,
) -> Result<ai::AiResponse, String> {
    ai::add_diacritics(text, lang, model).await
}

/// Transform a selected snippet (rephrase/grammar/caption/define/expand/custom…)
/// for the selection AI menu.
#[tauri::command]
async fn ai_transform(
    text: String,
    action: String,
    instruction: Option<String>,
    lang: Option<String>,
    model: Option<String>,
) -> Result<ai::AiResponse, String> {
    ai::transform(text, action, instruction, lang, model).await
}

/// Proofread Urdu text and return span-level corrections for inline,
/// non-destructive highlighting (accept/reject per suggestion).
#[tauri::command]
async fn ai_proofread_inline(
    text: String,
    model: Option<String>,
) -> Result<ai::ProofreadResult, String> {
    ai::proofread_inline(text, model).await
}

/// OCR an attached image/PDF (handwritten or printed) into editable text.
///
/// `data` is the file as base64 (a data URL is accepted too), `media_type` its
/// MIME type. `mode` is "plain" or "layout"; `diacritics` adds aerab.
#[tauri::command]
async fn ai_ocr(
    data: String,
    media_type: String,
    lang: String,
    mode: String,
    diacritics: bool,
    instruction: Option<String>,
    model: Option<String>,
) -> Result<ai::OcrResult, String> {
    ai::ocr(data, media_type, lang, mode, diacritics, instruction, model).await
}

/// Import an InPage (.inp) document: returns its paragraphs as Unicode text.
///
/// The file is read here rather than via the fs plugin so the OLE container
/// never has to cross the IPC bridge as a JSON byte array.
#[tauri::command]
fn import_inpage(path: String) -> Result<inpage::InpageDoc, String> {
    let bytes = std::fs::read(&path).map_err(|e| format!("Could not read file: {e}"))?;
    inpage::extract_text(&bytes)
}

/// List installed system printers (CUPS via lpstat).
#[tauri::command]
fn list_printers() -> Result<Vec<printing::PrinterInfo>, String> {
    printing::list_printers()
}

/// Print a file to a chosen printer via the OS print system (lp).
#[tauri::command]
fn print_file(
    file_path: String,
    printer: Option<String>,
    copies: u32,
    range: Option<String>,
    grayscale: bool,
) -> Result<String, String> {
    printing::print_file(file_path, printer, copies, range, grayscale)
}

/// Lightweight health check the UI can call on startup to confirm the active
/// AI provider is configured, without leaking any key.
#[tauri::command]
fn ai_key_present() -> bool {
    ai::is_configured()
}

/// Which AI provider is active (Claude / DeepSeek / Mistral / OpenAI / Claude CLI).
#[tauri::command]
fn ai_provider() -> String {
    ai::provider_name()
}

/// Read current AI settings (provider + model + whether a key is saved — never
/// returns the raw key).
#[tauri::command]
fn get_ai_settings() -> settings::AiSettingsView {
    settings::view()
}

/// Save AI settings (provider, api key, model) to local config. Takes effect
/// immediately (no restart). If `api_key` is blank the previously-saved key is
/// preserved, so the UI never has to read a key back to re-save the other
/// fields. Use `clear_ai_key` to actually remove a stored key.
#[tauri::command]
fn set_ai_settings(
    provider: String, api_key: String, model: String, endpoint: String, system_prompt: String,
) -> Result<(), String> {
    let provider = provider.trim().to_lowercase();
    if !matches!(provider.as_str(), "" | "anthropic" | "openai" | "gemini" | "custom" | "deepseek" | "mistral" | "claude-cli") {
        return Err("Unknown AI provider.".into());
    }
    let endpoint = endpoint.trim();
    if provider == "custom" {
        let url = reqwest::Url::parse(endpoint).map_err(|_| "Enter a valid chat completions URL.")?;
        // Plain HTTP only reaches a model server on this machine (Ollama, LM Studio).
        let loopback = url.host_str().is_some_and(|host| {
            let host = host.trim_start_matches('[').trim_end_matches(']');
            host.eq_ignore_ascii_case("localhost") ||
            host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
        });
        let secure = url.scheme() == "https" || (url.scheme() == "http" && loopback);
        if !secure || url.host().is_none() || !url.username().is_empty() ||
            url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
                return Err("Use an HTTPS chat completions URL (or http://localhost) without credentials, query or fragment.".into());
            }
            if model.trim().is_empty() {
                return Err("Enter the model ID for your custom endpoint.".into());
            }
    }
    let current = settings::load();
    let endpoint = if provider == "custom" { endpoint } else { "" };
    let key = if provider.is_empty() || provider == "claude-cli" {
        String::new()
    } else if api_key.trim().is_empty() && provider == current.provider && endpoint == current.endpoint {
        current.api_key
    } else {
        api_key.trim().to_string()
    };
    if !provider.is_empty() && provider != "claude-cli" && key.is_empty() {
        return Err("Enter an API key for this provider.".into());
    }
    settings::save(&settings::AiSettings {
        provider, api_key: key, model: model.trim().to_string(),
                   endpoint: endpoint.to_string(), system_prompt: system_prompt.trim().to_string(),
    })
}

/// Forget the stored API key and return to hosted AI.
#[tauri::command]
fn clear_ai_key() -> Result<(), String> {
    let mut current = settings::load();
    current.api_key.clear();
    current.provider.clear();
    settings::save(&current)
}

/// Own-key AI is used only when a provider is saved AND the user is signed in;
/// otherwise the app falls back to hosted AI (which asks them to sign in).
#[tauri::command]
fn local_ai_enabled() -> bool {
    // Standalone Linux fork: any configured local provider key is enough.
    ai::is_configured()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
#[tauri::command]
fn apply_kashida_text(text: String, mode: String) -> String {
    shaper::apply_kashida_to_text(&text, &mode)
}

#[tauri::command]
fn list_system_fonts() -> Vec<shaper::SystemFontInfo> {
    shaper::list_system_fonts()
}

#[tauri::command]
fn spell_status() -> spell::SpellStatus {
    spell::status()
}

#[tauri::command]
fn check_spelling_offline(text: String) -> Vec<spell::SpellIssue> {
    spell::check_text(&text)
}

#[tauri::command]
fn add_word_to_dict(word: String) -> Result<usize, String> {
    spell::add_user_word(&word)
}

pub fn run() {
    tauri::Builder::default()
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_fs::init())
    .invoke_handler(tauri::generate_handler![
        account::desktop_account,
        account::desktop_ai,
        shape_text,
        layout_text,
        measure_text_height,
        ai_task,
        ai_chat,
        ai_proofread_inline,
        ai_add_diacritics,
        ai_transform,
        ai_ocr,
        import_inpage,
        list_printers,
        print_file,
        ai_key_present,
        ai_provider,
        get_ai_settings,
        set_ai_settings,
        local_ai_enabled,
        clear_ai_key,
        get_shaped_glyph_paths,
        justify_line_with_kashida,
            apply_kashida_text,
            list_system_fonts,
            spell_status,
            check_spelling_offline,
            add_word_to_dict,
    ])
    .run(tauri::generate_context!())
    .expect("error while running Harfsaz");
}
#[tauri::command]
fn get_shaped_glyph_paths(
    text: String,
    dir: Option<String>,
    font_key: Option<String>,
) -> Result<Vec<shaper::GlyphPath>, String> {
    let bytes = shaper::load_font_by_key(font_key.as_deref().unwrap_or("noto-nastaliq"))?;
    shaper::shape_with_font_bytes(&text, dir.as_deref(), &bytes)
}
#[tauri::command]
fn justify_line_with_kashida(
    text: String,
    dir: String,
    font_size: f32,
    target_width_px: f32,
    font_key: Option<String>,
    max_tatweels_per_word: Option<usize>,
) -> Result<shaper::JustifiedLineResult, String> {
    shaper::justify_line_kashida(
        &text, &dir, font_size, target_width_px,
        font_key.as_deref(), max_tatweels_per_word.unwrap_or(4),
    )
}
