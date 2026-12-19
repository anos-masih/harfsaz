import { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { XMark, Sparkles, ImageTool, CheckAll } from "./ui/icons";
import { Select } from "./ui/select";
import { useUi } from "../lib/ui";
import { useUsage } from "../lib/usage";
import { useDoc, useSelectedFrame, textToHtml } from "../lib/store";
import { LANGUAGES, LangCode, languagePatch, getLanguage } from "../lib/languages";
import { aiOcr, localAiEnabled, measureTextHeight, OcrMode } from "../lib/tauri";
import { DEFAULT_FONT_KEY, ensureFontFace, getFont } from "../lib/font";
import { Attachment, formatBytes, pickAttachment, readAttachment } from "../lib/image";

const OCR_FONT_SIZE = 18;
const OCR_LINE_HEIGHT = 1.7;
const FRAME_PAD_X = 8;
const FRAME_PAD_Y = 6;
// Nastaliq line metrics in Canvas can be taller than rustybuzz used_height;
// reserve headroom so bottom lines never clip off the page frame.
const HEIGHT_SAFETY = 0.88;

/**
 * "Scan handwriting" — attach a photo, scan or PDF of handwritten/printed Urdu,
 * Arabic, Persian (etc.) and have the AI transcribe it into editable text you
 * can drop straight into a frame and typeset in Nastaliq.
 */

const OCR_LANGS: { value: string; label: string }[] = [
  { value: "auto", label: "Detect automatically" },
...LANGUAGES.filter((l) => !l.base).map((l) => ({
  value: l.code as string,
  label: `${l.nativeLabel} — ${l.label}`,
})),
];

const MODES: { value: OcrMode; label: string }[] = [
  { value: "plain", label: "Flowing paragraphs" },
{ value: "layout", label: "Keep original line breaks" },
];

export function OcrDialog() {
  const open = useUi((s) => s.ocrOpen);
  const setOpen = useUi((s) => s.setOcrOpen);
  const setSettingsOpen = useUi((s) => s.setSettingsOpen);
  const setUpgradeOpen = useUi((s) => s.setUpgradeOpen);

  const sel = useSelectedFrame();
  const setFrameContent = useDoc((s) => s.setFrameContent);
  const addFrameAt = useDoc((s) => s.addFrameAt);
  const addPage = useDoc((s) => s.addPage);

  const canUse = useUsage((s) => s.canUse());
  const record = useUsage((s) => s.record);

  const [file, setFile] = useState<Attachment | null>(null);
  const [lang, setLang] = useState<string>("ur");
  const [mode, setMode] = useState<OcrMode>("plain");
  const [diacritics, setDiacritics] = useState(false);
  const [instruction, setInstruction] = useState("");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const generation = useRef(0);
  const resultRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (open) return;
    generation.current++;
    setFile(null);
    setResult(null);
    setError(null);
    setNote(null);
    setInstruction("");
    setBusy(false);
  }, [open]);

  useEffect(() => {
    if (!open || !sel) return;
    const frameLang = getLanguage(sel.frame.lang);
    setLang(frameLang.base ?? frameLang.code);
    setDiacritics(!!frameLang.diacritized);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  async function accept(f: File | null) {
    if (!f) return;
    const request = ++generation.current;
    setFile(null);
    setBusy(false);
    setError(null);
    setNote(null);
    setResult(null);
    try {
      const attachment = await readAttachment(f);
      if (request !== generation.current) return;
      setFile(attachment);
    } catch (e) {
      if (request !== generation.current) return;
      setFile(null);
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  useEffect(() => {
    if (!open) return;
    function onPaste(e: ClipboardEvent) {
      const target = e.target as HTMLElement | null;
      if (target?.closest("textarea, input")) return;
      const item = Array.from(e.clipboardData?.items ?? []).find((i) =>
      i.type.startsWith("image/")
      );
      const pasted = item?.getAsFile();
      if (pasted) {
        e.preventDefault();
        void accept(pasted);
      }
    }
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  async function extract() {
    if (!file || busy) return;
    const request = ++generation.current;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const local = await localAiEnabled();
      if (request !== generation.current) return;
      if (!local && !canUse) {
        setError("Your AI allowance is used up. View your plan for more details.");
        setUpgradeOpen(true);
        return;
      }
      const res = await aiOcr({
        data: file.dataUrl,
        mediaType: file.mediaType,
        lang,
        mode,
        diacritics,
        instruction: instruction.trim() || undefined,
      });
      if (!local) record(res.tokens);
      if (request !== generation.current) return;
      setResult(res.text);
      setNote(
        `Transcribed with ${res.model}.${
          lang === "auto"
          ? " Choose the result language before inserting so the correct font and direction are used."
          : ""
        }`
      );
      requestAnimationFrame(() => resultRef.current?.focus());
    } catch (e) {
      if (request !== generation.current) return;
      setError(String(e));
    } finally {
      if (request === generation.current) setBusy(false);
    }
  }

  function frameLangPatch() {
    if (lang === "auto") return {};
    return languagePatch(lang as LangCode);
  }

  /** Split text into page-sized chunks using Rust font metrics. */
  async function paginateText(
    text: string,
    fontKey: string,
    frameWidth: number,
    maxFrameHeight: number,
    align: "right" | "center" | "left" | "justify"
  ): Promise<string[]> {
    const normalized = text.replace(/\r\n/g, "\n");
    const frameTextWidth = Math.max(40, frameWidth - FRAME_PAD_X * 2);
    const limitHeight = Math.max(OCR_FONT_SIZE * OCR_LINE_HEIGHT * 2, maxFrameHeight * HEIGHT_SAFETY);

    const rawBlocks = normalized.split("\n").map((s) => s.trimEnd());
    const blocks = rawBlocks.some((s) => s.length > 0) ? rawBlocks : [normalized];

    const measure = async (chunk: string) => {
      const h = await measureTextHeight({
        text: chunk || " ",
        fontKey,
        fontSize: OCR_FONT_SIZE,
        frameWidth: frameTextWidth,
        align,
      });
      return h + FRAME_PAD_Y * 2;
    };

    async function splitOversized(block: string): Promise<string[]> {
      const words = block.split(/\s+/).filter(Boolean);
      if (words.length === 0) return [""];
      const pieces: string[] = [];
      let current = "";
      for (const w of words) {
        const candidate = current ? `${current} ${w}` : w;
        const h = await measure(candidate);
        if (h > limitHeight && current) {
          pieces.push(current);
          current = w;
        } else {
          current = candidate;
        }
      }
      if (current) pieces.push(current);
      return pieces;
    }

    const chunks: string[] = [];
    let currentChunk = "";
    for (const block of blocks) {
      const candidate = currentChunk ? `${currentChunk}\n${block}` : block;
      const h = await measure(candidate);
      if (h <= limitHeight) {
        currentChunk = candidate;
      } else {
        if (currentChunk) {
          chunks.push(currentChunk);
          currentChunk = "";
        }
        const singleH = await measure(block);
        if (singleH <= limitHeight) {
          currentChunk = block;
        } else {
          const pieces = await splitOversized(block);
          for (let i = 0; i < pieces.length; i++) {
            if (i === pieces.length - 1) currentChunk = pieces[i];
            else chunks.push(pieces[i]);
          }
        }
      }
    }
    if (currentChunk) chunks.push(currentChunk);
    return chunks.length ? chunks : [normalized];
  }

  /**
   * Insert OCR text into the selected frame AND auto-flow overflow into new
   * document pages (normal `isPageFrame` text frames) so nothing is clipped and
   * every page supports full Harfsaz editing/formatting.
   */
  async function intoSelected(insertMode: "replace" | "append") {
    if (
      !sel ||
      !result ||
      busy ||
      lang === "auto" ||
      (sel.frame.kind && sel.frame.kind !== "text")
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const existing = sel.frame.text ?? "";
      const fullText =
      insertMode === "append" && existing.trim().length > 0
      ? `${existing}\n${result}`
      : result;

      const langPatch = frameLangPatch();
      const fontPatch = {
        ...langPatch,
        fontSize: OCR_FONT_SIZE,
        lineHeight: OCR_LINE_HEIGHT,
      };
      const fontKey: string =
      ("fontKey" in langPatch && typeof langPatch.fontKey === "string"
      ? langPatch.fontKey
      : undefined) ?? getLanguage(lang as LangCode).defaultFontKey;
      const align =
      sel.frame.align || (getLanguage(lang as LangCode).dir === "rtl" ? "right" : "left");

      const chunks = await paginateText(
        fullText,
        fontKey,
        sel.frame.width,
        sel.frame.height,
        align
      );

      // Put the first chunk in the selected frame as normal editable HTML/text.
      useDoc.getState().updateFrame(sel.page.id, sel.frame.id, fontPatch);
      setFrameContent(sel.page.id, sel.frame.id, chunks[0], "replace");

      // Flow any remaining chunks onto fresh pages using their main `isPageFrame`.
      for (let i = 1; i < chunks.length; i++) {
        addPage();
        const all = useDoc.getState().pages;
        const newPage = all[all.length - 1];
        const mainFrame = newPage?.frames[0];
        if (!newPage || !mainFrame) continue;
        useDoc.getState().updateFrame(newPage.id, mainFrame.id, fontPatch);
        setFrameContent(newPage.id, mainFrame.id, chunks[i], "replace");
      }

      // Return focus/view to the page where insertion began.
      useDoc.getState().setActivePage(sel.page.id);
      useDoc.getState().selectFrame(sel.frame.id);
      setOpen(false);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  /**
   * Create a new page-width text frame (or flow across new pages if the OCR
   * output exceeds one page) so every chunk stays editable and unclipped.
   */
  async function intoNewFrame() {
    if (!result || busy || lang === "auto") return;
    const doc = useDoc.getState();
    const basePage = doc.pages.find((p) => p.id === doc.activePageId) ?? doc.pages[0];
    if (!basePage) return;
    setBusy(true);
    setError(null);
    try {
      const margin = basePage.margin ?? 40;
      const contentWidth = basePage.width - margin * 2;
      const contentHeight = basePage.height - margin * 2;
      const langPatch = frameLangPatch();
      const fontPatch = {
        ...langPatch,
        fontSize: OCR_FONT_SIZE,
        lineHeight: OCR_LINE_HEIGHT,
      };
      const fontKey: string =
      ("fontKey" in langPatch && typeof langPatch.fontKey === "string"
      ? langPatch.fontKey
      : undefined) ?? getLanguage(lang as LangCode).defaultFontKey;
      const align: "right" | "left" =
      getLanguage(lang as LangCode).dir === "rtl" ? "right" : "left";

      const chunks = await paginateText(
        result,
        fontKey,
        contentWidth,
        contentHeight,
        align
      );

      // First chunk: place as a clean full-content frame on the current page.
      addFrameAt(
        basePage.id,
        "text",
        { x: margin, y: margin, width: contentWidth, height: contentHeight },
        {
          ...fontPatch,
          text: chunks[0],
          html: textToHtml(chunks[0]),
        }
      );

      // Remaining chunks: flow onto new pages' main editable `isPageFrame`.
      for (let i = 1; i < chunks.length; i++) {
        addPage();
        const all = useDoc.getState().pages;
        const newPage = all[all.length - 1];
        const mainFrame = newPage?.frames[0];
        if (!newPage || !mainFrame) continue;
        useDoc.getState().updateFrame(newPage.id, mainFrame.id, fontPatch);
        setFrameContent(newPage.id, mainFrame.id, chunks[i], "replace");
      }

      useDoc.getState().setActivePage(basePage.id);
      setOpen(false);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  const rtl = lang === "auto" ? true : getLanguage(lang).dir === "rtl";
  const previewFontKey =
  lang === "auto" ? DEFAULT_FONT_KEY : getLanguage(lang).defaultFontKey;
  const previewFamily = getFont(previewFontKey).cssFamily;

  useEffect(() => {
    if (open) ensureFontFace(previewFontKey).catch(() => {});
  }, [open, previewFontKey]);

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
    <Dialog.Portal>
    <Dialog.Overlay className="fixed inset-0 z-50 bg-black/30 animate-in fade-in-0" />
    <Dialog.Content
    dir="ltr"
    className="fixed left-1/2 top-1/2 z-50 flex max-h-[92vh] w-[900px] max-w-[95vw] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl border border-line bg-surface shadow-harfsaz animate-in fade-in-0 zoom-in-95"
    >
    <div className="flex shrink-0 items-start justify-between border-b border-line px-5 py-3">
    <div>
    <Dialog.Title className="flex items-center gap-2 text-base font-semibold">
    <Sparkles size={17} className="text-accent" />
    Scan handwriting → text
    </Dialog.Title>
    <Dialog.Description className="mt-0.5 text-xs text-ink-soft">
    Attach a photo, scan or PDF of handwritten or printed text — the AI
    transcribes it into editable Urdu, Arabic or Persian you can typeset.
    </Dialog.Description>
    </div>
    <Dialog.Close className="rounded-md p-1 text-ink-soft hover:bg-paper-edge">
    <XMark size={18} />
    </Dialog.Close>
    </div>

    <div className="grid min-h-0 flex-1 grid-cols-1 gap-5 overflow-y-auto px-5 py-4 md:grid-cols-2">
    {/* Source */}
    <div className="flex min-h-0 flex-col gap-3">
    <SectionLabel>1 · Attachment</SectionLabel>

    <div
    onDragOver={(e) => {
      e.preventDefault();
      setDragging(true);
    }}
    onDragLeave={() => setDragging(false)}
    onDrop={(e) => {
      e.preventDefault();
      setDragging(false);
      void accept(e.dataTransfer.files?.[0] ?? null);
    }}
    onClick={() => pickAttachment().then(accept)}
    role="button"
    tabIndex={0}
    onKeyDown={(e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        pickAttachment().then(accept);
      }
    }}
    className={`flex min-h-[240px] flex-1 cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed p-4 text-center transition-colors ${
      dragging
      ? "border-accent bg-accent/5"
      : "border-line bg-paper/60 hover:border-accent/60 hover:bg-paper-edge/50"
    }`}
    >
    {file ? (
      file.isPdf ? (
        <>
        <div className="flex h-20 w-16 items-center justify-center rounded-md border border-line bg-surface text-[11px] font-semibold text-ink-soft">
        PDF
        </div>
        <p className="max-w-full truncate text-xs font-medium text-ink">{file.name}</p>
        <p className="text-[11px] text-ink-soft">{formatBytes(file.size)}</p>
        </>
      ) : (
        <>
        <img
        src={file.dataUrl}
        alt="Attachment preview"
        className="max-h-[280px] max-w-full rounded-md border border-line object-contain"
        />
        <p className="max-w-full truncate text-xs font-medium text-ink">{file.name}</p>
        <p className="text-[11px] text-ink-soft">
        {formatBytes(file.size)} · click to replace
        </p>
        </>
      )
    ) : (
      <>
      <ImageTool size={26} className="text-ink-soft opacity-50" />
      <p className="text-sm font-medium text-ink">Drop an image or PDF here</p>
      <p className="text-[11px] leading-relaxed text-ink-soft">
      or click to browse · paste a screenshot with ⌘V
      <br />
      PNG, JPEG, WebP, GIF or PDF · up to 5&nbsp;MB
      </p>
      </>
    )}
    </div>

    <p className="text-[11px] leading-relaxed text-ink-soft">
    Best results come from a straight-on, well-lit shot cropped close to
    the writing. Faint pencil, heavy shadows and steep angles are what
    usually cost accuracy.
    </p>
    </div>

    {/* Options + result */}
    <div className="flex min-h-0 flex-col gap-3">
    <SectionLabel>2 · How to read it</SectionLabel>

    <div className="grid grid-cols-2 gap-3">
    <Field label="Language">
    <Select disabled={busy} value={lang} onChange={setLang} options={OCR_LANGS} className="w-full" />
    </Field>
    <Field label="Layout">
    <Select
    disabled={busy}
    value={mode}
    onChange={(v) => setMode(v as OcrMode)}
    options={MODES}
    className="w-full"
    />
    </Field>
    </div>

    <label className="flex cursor-pointer items-center gap-2 text-xs text-ink">
    <input
    type="checkbox"
    disabled={busy}
    checked={diacritics}
    onChange={(e) => setDiacritics(e.target.checked)}
    className="h-3.5 w-3.5 accent-[color:var(--accent)]"
    />
    Add aerab / harakat (تشکیل) while transcribing
    </label>

    <Field label="Extra instruction (optional)">
    <input
    disabled={busy}
    value={instruction}
    onChange={(e) => setInstruction(e.target.value)}
    placeholder="e.g. this is a poem — keep each verse on its own line"
    className="w-full rounded-md border border-line px-3 py-2 text-xs outline-none focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/20"
    />
    </Field>

    <button
    onClick={extract}
    disabled={!file || busy}
    className="flex items-center justify-center gap-2 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-deep disabled:opacity-45"
    >
    <Sparkles size={15} className={busy ? "animate-pulse" : ""} />
    {busy ? "Reading the handwriting…" : "Extract text"}
    </button>

    {error && (
      <p className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-xs text-danger">
      {error}{" "}
      {/no api key|api key set/i.test(error) && (
        <button className="underline" onClick={() => setSettingsOpen(true)}>
        Open Settings
        </button>
      )}
      </p>
    )}

    {result !== null && (
      <div className="flex min-h-0 flex-1 flex-col gap-1.5">
      <SectionLabel>3 · Review &amp; correct</SectionLabel>
      <textarea
      ref={resultRef}
      value={result}
      onChange={(e) => setResult(e.target.value)}
      dir={rtl ? "rtl" : "ltr"}
      lang={lang === "auto" ? undefined : lang}
      spellCheck={false}
      rows={8}
      style={{
        fontFamily: `"${previewFamily}", serif`,
        fontSize: 19,
        lineHeight: 1.9,
      }}
      className="min-h-[150px] w-full flex-1 resize-none rounded-lg border border-line bg-paper/60 px-3 py-2 text-ink outline-none focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/20"
      />
      {note && (
        <p className="flex items-center gap-1 text-[11px] text-ink-soft">
        <CheckAll size={12} className="text-accent" /> {note} Check it against
        the original before inserting.
        </p>
      )}
      </div>
    )}
    </div>
    </div>

    <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line px-5 py-3">
    {result !== null && (
      <button
      onClick={() => navigator.clipboard.writeText(result)}
      className="mr-auto rounded-md border border-line px-3 py-1.5 text-sm text-ink-soft hover:bg-paper-edge"
      >
      Copy text
      </button>
    )}
    <Dialog.Close className="rounded-md border border-line px-4 py-1.5 text-sm hover:bg-paper-edge">
    Close
    </Dialog.Close>
    <button
    onClick={() => void intoNewFrame()}
    disabled={!result || busy || lang === "auto"}
    className="rounded-md border border-line px-4 py-1.5 text-sm hover:bg-paper-edge disabled:opacity-40"
    >
    New text frame
    </button>
    <button
    onClick={() => void intoSelected("append")}
    disabled={!result || busy || lang === "auto" || !sel || (!!sel.frame.kind && sel.frame.kind !== "text")}
    title={sel ? "Add below the selected frame's text" : "Select a frame first"}
    className="rounded-md border border-line px-4 py-1.5 text-sm hover:bg-paper-edge disabled:opacity-40"
    >
    Append to frame
    </button>
    <button
    onClick={() => void intoSelected("replace")}
    disabled={!result || busy || lang === "auto" || !sel || (!!sel.frame.kind && sel.frame.kind !== "text")}
    title={sel ? "Replace the selected frame's text" : "Select a frame first"}
    className="rounded-md bg-accent px-4 py-1.5 text-sm font-medium text-white hover:bg-accent-deep disabled:opacity-45"
    >
    Insert into frame
    </button>
    </div>
    </Dialog.Content>
    </Dialog.Portal>
    </Dialog.Root>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-[11px] font-semibold uppercase tracking-wider text-ink-soft">
    {children}
    </span>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
    <span className="text-[11px] font-medium text-ink-soft">{label}</span>
    {children}
    </label>
  );
}
