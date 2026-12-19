import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { captureColorSelection, applySelectionColor, ColorSelection } from "../editor/selectionColor";
import { documentTypography, FrameTypography, useDoc, useSelectedFrame, TextFrame, textToHtml } from "../lib/store";
import { IconTip } from "./ui/tooltip";
import { Select, SelectOption } from "./ui/select";
import { ColorButton } from "./ui/colorpicker";
import {
  Minus,
  Plus,
  AlignRight,
  AlignCenter,
  AlignLeft,
  AlignJustify,
  LineHeight,
  LetterSpacing,
  TypeGlyph,
} from "./ui/icons";
import { FONTS, FONT_STYLE_ORDER, getFont, registerSystemFonts } from "../lib/font";
import { LANGUAGES, languagePatch } from "../lib/languages";
import { editorForFrame, rangeInEditor, selectedParagraphs } from "../editor/paragraphs";
import { applyTypography, TypographyProperty, TypographyTarget } from "../editor/typography";
import { applyFormat, applyAlign, queryFormat } from "../editor/format";
import { isAllPagesSelected, getSelectedMarkerList, updateSelectedMarkerList, adjustSelectedMarkerSize, getSelectedMarkerSize, subscribeSelectedMarker } from "../editor/CanvasRichEditor";

const FONT_OPTIONS: SelectOption[] = FONT_STYLE_ORDER.flatMap((style) =>
FONTS.filter((f) => f.style === style).map((f) => ({
  value: f.key,
  label: f.label,
  group: style,
}))
);

const LANG_OPTIONS: SelectOption[] = LANGUAGES.map((l) => ({
  value: l.code,
  label: `${l.nativeLabel} · ${l.label}`,
  group: l.dir === "rtl" ? "Right-to-left" : "Left-to-right",
}));

const ALIGNS: { v: TextFrame["align"]; icon: React.ReactNode; tip: string }[] = [
  { v: "right", icon: <AlignRight size={16} />, tip: "Align right" },
{ v: "center", icon: <AlignCenter size={16} />, tip: "Align center" },
{ v: "left", icon: <AlignLeft size={16} />, tip: "Align left" },
{ v: "justify", icon: <AlignJustify size={16} />, tip: "Justify" },
];

/** Main format toolbar — InPage's format ribbon, modernized into clean groups. */
function applyPatchToAllPages(
  p: Partial<TextFrame>,
  clearInlineProp?: "font-size" | "font-family" | "line-height" | "letter-spacing" | "color"
) {
  const needsReflow =
    p.fontSize !== undefined ||
    p.fontKey !== undefined ||
    p.lineHeight !== undefined ||
    p.letterSpacing !== undefined ||
    p.lang !== undefined;

  useDoc.setState((s) => {
    if (needsReflow) {
      // Collapse all page frames onto Page 1 with the new typography so
      // CanvasRichEditor's instant onOverflow re-packs into tightly-filled pages
      // (fixes BOTH contraction when shrinking and expansion when growing).
      const firstPage = s.pages[0];
      const firstFrame = firstPage?.frames.find((f) => f.isPageFrame) ?? firstPage?.frames[0];
      if (!firstPage || !firstFrame) return s;

      const mergedText = s.pages
        .map((pg) => {
          const mf = pg.frames.find((fr) => fr.isPageFrame) ?? pg.frames[0];
          return mf && (!mf.kind || mf.kind === "text") ? (mf.text ?? "") : "";
        })
        .filter((t) => t.trim().length > 0)
        .join("\n");

      return {
        past: [...s.past, s.pages].slice(-100),
        future: [],
        dirty: true,
        revision: s.revision + 1,
        pages: [
          {
            ...firstPage,
            frames: [
              {
                ...firstFrame,
                ...p,
                text: mergedText,
                html: textToHtml(mergedText),
              },
            ],
          },
        ],
        activePageId: firstPage.id,
        selectedFrameId: firstFrame.id,
      };
    }

    return {
      past: [...s.past, s.pages].slice(-100),
      future: [],
      dirty: true,
      revision: s.revision + 1,
      pages: s.pages.map((page) => ({
        ...page,
        frames: page.frames.map((frame) => {
          if (frame.kind && frame.kind !== "text") return frame;
          let nextHtml = frame.html;
          if (clearInlineProp && nextHtml) {
            const re = new RegExp(`\\s*${clearInlineProp}\\s*:[^;"']+;?`, "gi");
            nextHtml = nextHtml.replace(re, "");
          }
          return { ...frame, ...p, html: nextHtml };
        }),
      })),
    };
  });
}

export function Toolbar() {
  const [, setMarkerTick] = useState(0);
  useEffect(() => subscribeSelectedMarker(() => setMarkerTick((n) => n + 1)), []);
  const [sysFontOptions, setSysFontOptions] = useState<SelectOption[]>([]);
  useEffect(() => {
    invoke<{ name: string; path: string }[]>("list_system_fonts")
      .then((list) => {
        registerSystemFonts(list);
        setSysFontOptions(
          list.map((f) => ({
            value: `sys:${f.path}`,
            label: f.name,
            group: "Installed Urdu",
          }))
        );
      })
      .catch(() => {});
  }, []);

  const sel = useSelectedFrame();
  const updateFrame = useDoc((s) => s.updateFrame);
  const f = sel?.frame;
  const dis = !sel || (f?.kind !== undefined && f.kind !== "text");

  const [selFormats, setSelFormats] = useState({
    bold: false,
    italic: false,
    underline: false,
    hasSelection: false,
  });

  const patch = (p: Partial<TextFrame>) => sel && updateFrame(sel.page.id, sel.frame.id, p);

  const toolbar = useRef<HTMLDivElement>(null);
  const typography = useRef<TypographyTarget | null>(null);
  const [scope, setScope] = useState("context");
  const pages = useDoc(s => s.pages);
  const updateDocumentTypography = useDoc(s => s.updateDocumentTypography);
  const [metrics, setMetrics] = useState<{ font: string; size: number; leading: number; spacing: number } | null>(null);
  const frameId = f?.id;

  useEffect(() => {
    function track() {
      const host = frameId && editorForFrame(frameId);
      const selection = window.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;

      if (host && range && rangeInEditor(host, range)) {
        typography.current = { host, range: range.cloneRange() };

        // Selection ke bold/italic/underline format track karein
        if (!selection?.isCollapsed) {
          setSelFormats({
            bold: queryFormat("bold"),
                        italic: queryFormat("italic"),
                        underline: queryFormat("underline"),
                        hasSelection: true,
          });
        } else {
          setSelFormats({ bold: false, italic: false, underline: false, hasSelection: false });
        }

        const start = range.startContainer;
        const element = start instanceof Element ? start : start.parentElement;
        if (element) {
          const css = getComputedStyle(element);
          const size = parseFloat(css.fontSize);
          const block = selectedParagraphs(host, range)[0] ?? element.closest("td,th") ?? element;
          const paragraphCss = getComputedStyle(block);
          setMetrics({
            font: FONTS.find(font => font.cssFamily === css.fontFamily.split(",")[0].trim().replace(/^["']|["']$/g, ""))?.key ?? "",
                     size,
                     leading: parseFloat(paragraphCss.lineHeight) / parseFloat(paragraphCss.fontSize) || 1.7,
                     spacing: parseFloat(css.letterSpacing) || 0,
          });
        }
      } else if (!toolbar.current?.contains(document.activeElement) &&
        !document.activeElement?.closest("[role=listbox],[role=option]")) {
        typography.current = null;
      setMetrics(null);
      setSelFormats({ bold: false, italic: false, underline: false, hasSelection: false });
        }
    }

    typography.current = null;
    setMetrics(null);
    setSelFormats({ bold: false, italic: false, underline: false, hasSelection: false });
    document.addEventListener("selectionchange", track);
    document.addEventListener("focusin", track);
    document.addEventListener("harfsaz-format", track);
    track();

    return () => {
      document.removeEventListener("selectionchange", track);
      document.removeEventListener("focusin", track);
      document.removeEventListener("harfsaz-format", track);
    };
  }, [frameId]);

  const current = scope === "context" ? metrics : null;
  const defaults = scope === "document" ? documentTypography(pages) : f;

  function formatTypography(property: TypographyProperty, value: string, typographyPatch: Partial<FrameTypography>) {
    if (isAllPagesSelected()) {
      applyPatchToAllPages(typographyPatch, property);
      return;
    }
    const target = typography.current;
    if (scope === "context" && target && target.host.dataset.frameId === frameId &&
      applyTypography(target, property, value)) return;
    if (scope === "document") updateDocumentTypography(typographyPatch);
    else patch(typographyPatch);
  }

  const setSize = (n: number) => {
    const size = Math.max(8, Math.min(400, n));
    if (getSelectedMarkerList()) { updateSelectedMarkerList({ fontSize: size }); return; }
    formatTypography("font-size", `${size}px`, { fontSize: size });
  };

  // True when text is currently selected inside an editor
  const hasSelection = () => {
    const s = window.getSelection();
    return !!s && s.rangeCount > 0 && !s.isCollapsed;
  };

  // B/I/U: style the selection if any, else toggle the whole frame.
  const styleCmd = (
    cmd: "bold" | "italic" | "underline",
    frameKey: "bold" | "italic" | "underline"
  ) => {
    if (getSelectedMarkerList()) {
      if (cmd === "bold") updateSelectedMarkerList({ toggleBold: true });
      else if (cmd === "italic") updateSelectedMarkerList({ toggleItalic: true });
      else if (cmd === "underline") updateSelectedMarkerList({ toggleUnderline: true });
      return;
    }
    if (isAllPagesSelected()) {
      applyPatchToAllPages({ [frameKey]: !f?.[frameKey] } as Partial<TextFrame>);
      return;
    }
    if (hasSelection() && applyFormat(cmd)) {
      // re-emit handled by editor onInput
    } else {
      patch({ [frameKey]: !f?.[frameKey] } as Partial<TextFrame>);
    }
  };

  const colorSelection = useRef<ColorSelection | null>(null);
  const [selectedColor, setSelectedColor] = useState<string | null>(null);

  useEffect(() => {
    setSelectedColor(null);
    const track = () => {
      const target = f ? captureColorSelection(f.id) : null;
      if (!target) return;
      const node = target.range.startContainer;
      const element = node.nodeType === Node.ELEMENT_NODE ? node as HTMLElement : node.parentElement;
      if (element) setSelectedColor(window.getComputedStyle(element).color);
    };
      document.addEventListener("selectionchange", track);
      return () => document.removeEventListener("selectionchange", track);
  }, [f?.id, f?.color]);

  const colorCmd = (value: string) => {
    if (isAllPagesSelected()) {
      applyPatchToAllPages({ color: value }, "color");
      setSelectedColor(value);
      colorSelection.current = null;
      return;
    }
    if (colorSelection.current) {
      if (applySelectionColor(colorSelection.current, value)) setSelectedColor(value);
    } else patch({ color: value });
    colorSelection.current = null;
  };

  // Alignment is always per-paragraph in the rich editor
  const alignCmd = (a: TextFrame["align"]) => {
    if (isAllPagesSelected()) {
      applyPatchToAllPages({ align: a });
      return;
    }
    const inEditor = !!document.activeElement?.closest?.(".text-frame-edit");
    if (inEditor && applyAlign(a)) return;
    patch({ align: a });
  };

  // Keep the editor selection alive when pressing a toolbar control.
  const keepSelection = (e: React.MouseEvent) => e.preventDefault();

  return (
    <div ref={toolbar} aria-label="Text formatting" className="format-toolbar flex shrink-0 items-center gap-3 overflow-x-auto border-b border-line bg-surface px-5 py-3">
    {/* Language / keyboard */}
    <Group label="Language">
    <Select
    ariaLabel="Language"
    value={f?.lang ?? "ur"}
    disabled={dis}
    onChange={(code) => {
      const lp = languagePatch(code as any);
      if (isAllPagesSelected()) applyPatchToAllPages(lp);
      else patch(lp);
    }}
    options={LANG_OPTIONS}
    className="w-[150px]"
    />
    </Group>

    <Group label="Apply typography to">
    <select aria-label="Typography scope" value={scope} onChange={e => setScope(e.target.value)}
    className="h-8 rounded-lg border border-line bg-paper px-2 text-xs">
    <option value="context">Selection or paragraph</option>
    <option value="frame">Frame defaults</option>
    <option value="document">Document defaults</option>
    </select>
    </Group>

    {/* Font */}
    <Group label="Font">
    <Select
    ariaLabel="Font"
    value={current?.font || defaults?.fontKey || "noto-nastaliq"}
    disabled={dis}
    onChange={(v) => formatTypography("font-family", `"${getFont(v).cssFamily}", serif`, { fontKey: v })}
    options={[...FONT_OPTIONS, ...sysFontOptions]}
    className="w-[170px]"
    />
    </Group>

    {/* Size */}
    <Group label="Size">
    <div className="flex h-8 items-center rounded-lg border border-line bg-paper/60">
    <button
    disabled={dis}
    aria-label="Decrease font size"
    onClick={() => { const base = current?.size ?? defaults?.fontSize ?? 18; if (!adjustSelectedMarkerSize(-2, base)) setSize(base - 2); }}
    className="flex h-full w-7 items-center justify-center rounded-l-lg text-ink-soft transition-colors hover:bg-paper-edge hover:text-ink disabled:opacity-45"
    >
    <Minus size={14} />
    </button>
    <MetricInput
    aria-label="Font size"
    value={getSelectedMarkerSize(current?.size ?? defaults?.fontSize ?? 18) ?? current?.size ?? defaults?.fontSize ?? 18}
    disabled={dis}
    onCommit={setSize}
    className="h-full w-10 border-x border-line bg-transparent text-center text-[13px] font-semibold tabular-nums outline-none disabled:opacity-45 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
    />
    <button
    disabled={dis}
    aria-label="Increase font size"
    onClick={() => { const base = current?.size ?? defaults?.fontSize ?? 18; if (!adjustSelectedMarkerSize(2, base)) setSize(base + 2); }}
    className="flex h-full w-7 items-center justify-center rounded-r-lg text-ink-soft transition-colors hover:bg-paper-edge hover:text-ink disabled:opacity-45"
    >
    <Plus size={14} />
    </button>
    </div>
    </Group>

    <Group label="Color">
    <ColorButton value={selectedColor ?? f?.color ?? "#262722"} disabled={dis} title="Text color"
    onOpen={() => { colorSelection.current = f ? captureColorSelection(f.id) : null; }} onChange={colorCmd} />
    </Group>

    <Divider />

    {/* Style (top) + Alignment (bottom) — compact double-layer block */}
    <div className="flex shrink-0 flex-col gap-1" onMouseDown={keepSelection}>
      <div className="flex h-[26px] items-center justify-center gap-0.5 rounded-md border border-line bg-paper/60 px-1">
        <Toggle
    active={selFormats.hasSelection ? selFormats.bold : !!f?.bold}
    disabled={dis}
    tip="Bold (selection or frame)"
    onClick={() => styleCmd("bold", "bold")}
    >
    <TypeGlyph letter="B" bold />
    </Toggle>
    <Toggle
    active={selFormats.hasSelection ? selFormats.italic : !!f?.italic}
    disabled={dis}
    tip="Italic"
    onClick={() => styleCmd("italic", "italic")}
    >
    <TypeGlyph letter="I" italic />
    </Toggle>
    <Toggle
    active={selFormats.hasSelection ? selFormats.underline : !!f?.underline}
    disabled={dis}
    tip="Underline"
    onClick={() => styleCmd("underline", "underline")}
    >
    <TypeGlyph letter="U" underline />
    </Toggle>
      </div>
      <div className="flex h-[26px] items-center justify-center gap-0.5 rounded-md border border-line bg-paper/60 px-1">
        {ALIGNS.map((a) => (
      <IconTip key={a.v} label={a.tip}>
      <button
      disabled={dis}
      aria-label={a.tip}
      onClick={() => alignCmd(a.v)}
      className="flex h-7 w-7 items-center justify-center rounded-md text-ink transition-colors hover:bg-paper-edge disabled:opacity-45"
      >
      {a.icon}
      </button>
      </IconTip>
    ))}
      </div>
    </div>

    <Divider />

    <Group label="Text direction">
    <Select ariaLabel="Text direction" value={f?.dir ?? "rtl"} disabled={dis}
    onChange={(dir) => {
      const d = dir as "rtl" | "ltr";
      if (isAllPagesSelected()) { applyPatchToAllPages({ dir: d }); return; }
      if (hasSelection() && applyDirToSelection(d)) return;   // per-paragraph
      patch({ dir: d });                                       // fallback: frame-wide
    }}
    options={[{ value: "rtl", label: "← RTL" }, { value: "ltr", label: "LTR →" }]} className="w-[88px]" />
    </Group>

    {/* Spacing */}
    <Group label="Line height">
    <Stepper
    icon={<LineHeight size={13} className="text-ink-soft" />}
    tip="Paragraph line spacing"
    value={current?.leading ?? defaults?.lineHeight ?? 1.7}
    step={0.1}
    min={1}
    max={4}
    disabled={dis}
    onChange={(n) => formatTypography("line-height", String(n), { lineHeight: n })}
    />
    </Group>
    <Group label="Letter spacing">
    <Stepper
    icon={<LetterSpacing size={13} className="text-ink-soft" />}
    tip="Letter spacing in pixels"
    value={current?.spacing ?? defaults?.letterSpacing ?? 0}
    step={0.5}
    disabled={dis}
    onChange={(n) => formatTypography("letter-spacing", `${n}px`, { letterSpacing: n })}
    />
    </Group>
    </div>
  );
}

/** A labeled control: small caption above, control below — clean & airy. */
function Group({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex shrink-0 flex-col gap-1">
    <span className="px-0.5 text-[10px] font-medium tracking-wide text-ink-soft">{label}</span>
    <div className="flex h-8 items-center">{children}</div>
    </div>
  );
}

function Divider() {
  return <span className="mx-1 mt-[18px] h-7 w-px self-start bg-line/70" />;
}

/** Compact icon + number stepper used for spacing controls. */
function Stepper({
  icon,
  tip,
  value,
  step,
  min,
  max,
  disabled,
  onChange,
}: {
  icon: React.ReactNode;
  tip: string;
  value: number;
  step: number;
  min?: number;
  max?: number;
  disabled?: boolean;
  onChange: (n: number) => void;
}) {
  return (
    <IconTip label={tip}>
    <div className="flex h-8 items-center gap-1.5 rounded-lg border border-line bg-paper/60 px-2.5">
    {icon}
    <MetricInput
    aria-label={tip}
    step={step}
    min={min}
    max={max}
    value={value}
    disabled={disabled}
    onCommit={onChange}
    className="w-9 bg-transparent text-center text-[13px] font-medium tabular-nums outline-none disabled:opacity-45 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
    />
    </div>
    </IconTip>
  );
}

function Toggle({
  active,
  disabled,
  tip,
  onClick,
  children,
}: {
  active: boolean;
  disabled?: boolean;
  tip: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <IconTip label={tip}>
    <button
    aria-label={tip}
    aria-pressed={active}
    data-active={active}
    disabled={disabled}
    onClick={onClick}
    className="flex h-7 w-7 items-center justify-center rounded-md text-ink transition-colors hover:bg-paper-edge disabled:opacity-45 data-[active=true]:bg-accent data-[active=true]:text-white"
    >
    {children}
    </button>
    </IconTip>
  );
}

function MetricInput({ value, onCommit, ...props }: Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange"> & {
  value: number;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return <input {...props} type="number" value={draft ?? Number(value.toFixed(2))}
  onChange={e => setDraft(e.target.value)}
  onKeyDown={e => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.blur();
    }
    if (e.key === "Escape") {
      e.preventDefault();
      setDraft(null);
    }
  }}
  onBlur={e => {
    const next = e.currentTarget.valueAsNumber;
    setDraft(null);
    if (draft !== null && Number.isFinite(next) && next >= Number(props.min ?? -Infinity) && next <= Number(props.max ?? Infinity)) onCommit(next);
  }} />;
}

function applyDirToSelection(dir: "rtl" | "ltr"): boolean {
  const s = window.getSelection();
  if (!s || s.rangeCount === 0) return false;
  const range = s.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const host = (node instanceof Element ? node : node.parentElement)
  ?.closest?.(".text-frame-edit") as HTMLElement | null;
  if (!host || host.getAttribute("contenteditable") !== "true") return false;
  const blocks = selectedParagraphs(host, range);
  if (!blocks.length) return false;
  blocks.forEach((b) => b.setAttribute("dir", dir));
  host.dispatchEvent(new Event("harfsaz-format", { bubbles: true }));
  return true;
}
