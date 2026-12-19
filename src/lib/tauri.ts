// Thin typed wrappers around the Rust commands exposed in src-tauri/src/lib.rs.
import { invoke } from "@tauri-apps/api/core";
import { cloudAi, cloudMe } from "./cloud";

/** True when running inside the Tauri desktop runtime (vs. a plain browser tab). */
export function isTauri(): boolean {
  return typeof (window as any).__TAURI_INTERNALS__ !== "undefined";
}

/** Guard: throw a clear, catchable error if a Rust command is called in-browser. */
function ensureTauri(feature: string): void {
  if (!isTauri()) {
    throw new Error(
      `${feature} requires the Harfsaz desktop app (Tauri). Run "pnpm app:dev".`
    );
  }
}

export interface ShapedGlyph {
  glyph_id: number;
  cluster: number;
  x_advance: number;
  y_advance: number;
  x_offset: number;
  y_offset: number;
}

export interface ShapedRun {
  glyphs: ShapedGlyph[];
  total_advance: number;
  rtl: boolean;
}

/** Shape Urdu text into positioned glyphs via the Rust HarfBuzz/rustybuzz core. */
export function shapeText(
  text: string,
  fontBytes: Uint8Array,
  fontSize: number
): Promise<ShapedRun> {
  ensureTauri("Shaping");
  return invoke<ShapedRun>("shape_text", {
    text,
    fontBytes: Array.from(fontBytes),
                           fontSize,
  });
}

export interface RenderGlyph {
  glyph_id: number;
  cluster: number;
  pen_x: number;
  pen_y: number;
  x_offset: number;
  y_offset: number;
  path: string;
}
export interface RenderLine {
  glyphs: RenderGlyph[];
  width: number;
  baseline_y: number;
}
export interface RenderLayout {
  lines: RenderLine[];
  used_height: number;
  rtl: boolean;
}

/** Lay out text into vector glyphs (SVG paths) — the print-grade render path. */
export function layoutText(
  text: string,
  fontBytes: Uint8Array,
  fontSize: number,
  frameWidth: number,
  /** "justify" elongates letters with kashida; others only set the line origin. */
  align: "right" | "center" | "left" | "justify" = "right"
): Promise<RenderLayout> {
  ensureTauri("Print-grade rendering");
  return invoke<RenderLayout>("layout_text", {
    text,
    fontBytes: Array.from(fontBytes),
                              fontSize,
                              frameWidth,
                              align,
  });
}

export function measureTextHeight(params: {
  text: string;
  fontKey?: string;
  fontSize: number;
  frameWidth: number;
  align?: "right" | "center" | "left" | "justify";
}): Promise<number> {
  ensureTauri("Text measurement");
  return invoke<number>("measure_text_height", {
    text: params.text,
    fontKey: params.fontKey,
    fontSize: params.fontSize,
    frameWidth: params.frameWidth,
    align: params.align ?? "right",
  });
}

// ---- AI ----

/** Window event fired after the desktop AI settings are saved. */
export const AI_SETTINGS_CHANGED = "harfsaz-ai-settings";

export function localAiEnabled(): Promise<boolean> {
  return isTauri() ? invoke<boolean>("local_ai_enabled") : Promise.resolve(false);
}

async function runAi<T>(command: string, params: Record<string, unknown>, body: Record<string, unknown>): Promise<T> {
  return await localAiEnabled() ? invoke<T>(command, params) : cloudAi<T>(body);
}

export type AiTask =
| { kind: "write"; mode: "compose" | "continue" | "rephrase" | "tone"; tone?: string }
| { kind: "proofread" }
| { kind: "translate"; target: "urdu" | "english" | "roman_to_urdu" }
| { kind: "layout"; mode: "headline" | "caption" | "layout_suggest" };

export interface AiResponse {
  output: string;
  model: string;
  tokens: number;
}

export function aiTask(params: {
  task: AiTask;
  text: string;
  instruction?: string;
  model?: string;
}): Promise<AiResponse> {
  return runAi<AiResponse>("ai_task", { req: params }, { op: "task", task: params.task, text: params.text, instruction: params.instruction });
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

/** Multi-turn chat with conversation context (the AI panel thread). */
export function aiChat(messages: ChatMessage[], system: string): Promise<AiResponse> {
  return runAi<AiResponse>("ai_chat", { messages, system }, { op: "chat", messages, system });
}

export interface Correction {
  original: string;
  suggestion: string;
  reason: string;
}
export interface ProofreadResult {
  corrections: Correction[];
  model: string;
  tokens: number;
}

/** Inline, non-destructive proofread: returns span-level corrections to apply. */
export function aiProofreadInline(text: string, model?: string): Promise<ProofreadResult> {
  return runAi<ProofreadResult>("ai_proofread_inline", { text, model }, { op: "proofread_inline", text });
}

/** Add diacritics/harakat (تشكيل) to RTL text. lang = base code (ar/fa/ur). */
export function aiAddDiacritics(text: string, lang: string, model?: string): Promise<AiResponse> {
  return runAi<AiResponse>("ai_add_diacritics", { text, lang, model }, { op: "diacritics", text, lang });
}

export type TransformAction =
| "rephrase" | "grammar" | "expand" | "shorten" | "formal" | "casual"
| "simplify" | "caption" | "define" | "translate_en" | "translate_ur" | "custom";

/** Transform selected text per an action (or a custom instruction). */
export function aiTransform(params: {
  text: string;
  action: TransformAction;
  instruction?: string;
  lang?: string;
  model?: string;
}): Promise<AiResponse> {
  {
    return runAi<AiResponse>("ai_transform", params, { op: "transform", text: params.text, action: params.action, instruction: params.instruction, lang: params.lang });
  }
}

export interface OcrResult {
  text: string;
  model: string;
  tokens: number;
}

/** How the transcription should treat the source layout. */
export type OcrMode = "plain" | "layout";

/**
 * Transcribe an attached image/PDF of handwritten or printed text into editable
 * Unicode via the active provider's vision model.
 *
 * `data` may be a bare base64 string or a whole `data:…;base64,…` URL.
 */
export function aiOcr(params: {
  data: string;
  mediaType: string;
  lang: string;
  mode: OcrMode;
  diacritics: boolean;
  instruction?: string;
  model?: string;
}): Promise<OcrResult> {
  {
    return runAi<OcrResult>("ai_ocr", params, {
      op: "ocr",
      data: params.data,
      mediaType: params.mediaType,
      lang: params.lang,
      mode: params.mode,
      diacritics: params.diacritics,
      instruction: params.instruction,
    });
  }
}

export function aiKeyPresent(): Promise<boolean> {
  // In the browser "a key" means a signed-in Harfsaz account (hosted AI).
  return cloudMe().then((me) => me !== null);
}

/** Name of the active AI provider (Claude / DeepSeek / Mistral / OpenAI / Claude CLI). */
export function aiProvider(): Promise<string> {
  return Promise.resolve("Harfsaz AI");
}

export interface AiSettingsView {
  provider: string;
  model: string;
  has_key: boolean;
  endpoint: string;
  system_prompt: string;
}

/** Read saved AI settings (provider/model + whether a key is stored). */
export function getAiSettings(): Promise<AiSettingsView> {
  if (!isTauri()) return Promise.resolve({ provider: "", model: "", has_key: false, endpoint: "", system_prompt: "" });
  return invoke<AiSettingsView>("get_ai_settings");
}

/** Save AI settings locally (provider, key, model). A blank key keeps the
 *  currently-stored one — use `clearAiKey` to remove it. */
export function setAiSettings(provider: string, apiKey: string, model: string, endpoint: string, systemPrompt: string): Promise<void> {
  ensureTauri("AI settings");
  return invoke<void>("set_ai_settings", { provider, apiKey, model, endpoint, systemPrompt });
}

/** Forget the stored API key (keeps the provider/model choice). */
export function clearAiKey(): Promise<void> {
  ensureTauri("AI settings");
  return invoke<void>("clear_ai_key");
}

// ---- Printing ----

export interface PrinterInfo {
  name: string;
  is_default: boolean;
}

export function listPrinters(): Promise<PrinterInfo[]> {
  if (!isTauri()) return Promise.resolve([]);
  return invoke<PrinterInfo[]>("list_printers");
}

export function printFile(params: {
  filePath: string;
  printer?: string;
  copies: number;
  range?: string;
  grayscale: boolean;
}): Promise<string> {
  ensureTauri("Printing");
  return invoke<string>("print_file", params);
}

/** Text recovered from an InPage (.inp) document. */
export interface InpageDoc {
  paragraphs: string[];
  /** True when the reliable pre-3.0 record format was decoded. */
  legacy_format: boolean;
}

/** Extract the text of an InPage file (read on the Rust side by path). */
export function importInpage(path: string): Promise<InpageDoc> {
  ensureTauri("InPage import");
  return invoke<InpageDoc>("import_inpage", { path });
}
