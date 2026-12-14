import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { aiTransform, TransformAction } from "../lib/tauri";
import { installSelectionMenuEvents } from "./selectionMenuEvents";
import { useUi } from "../lib/ui";

type SelRect = { left: number; top: number; width: number; height: number };

interface ActiveSel {
  host: HTMLElement;
  range: Range;
  text: string;
  rect: SelRect;
  lang: string;
}

const ACTIONS: {
  action: TransformAction;
  label: string;
  title: string;
  replaces: boolean;
}[] = [
  { action: "rephrase", label: "Rephrase", title: "Rephrase selection", replaces: true },
{ action: "grammar", label: "Grammar", title: "Fix grammar", replaces: true },
{ action: "shorten", label: "Shorter", title: "Make shorter", replaces: true },
{ action: "expand", label: "Longer", title: "Make longer", replaces: true },
{ action: "formal", label: "Formal", title: "Formal tone", replaces: true },
{ action: "casual", label: "Casual", title: "Casual tone", replaces: true },
{ action: "simplify", label: "Simplify", title: "Simplify text", replaces: true },
{ action: "caption", label: "Caption", title: "Make caption", replaces: true },
{ action: "define", label: "Define", title: "Meaning / define", replaces: false },
{ action: "translate_en", label: "→ EN", title: "Translate → English", replaces: true },
{ action: "translate_ur", label: "→ UR", title: "Translate → Urdu", replaces: true },
];

/**
 * Compact horizontal floating AI toolbar shown on right-click over selected text.
 * Anchors above the Canvas/DOM selection rect and flips below if near the top edge.
 */
export function SelectionMenu() {
  const [sel, setSel] = useState<ActiveSel | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [custom, setCustom] = useState("");
  const [showCustom, setShowCustom] = useState(false);
  const [cardSize, setCardSize] = useState({ width: 520, height: 42 });

  const dismissRef = useRef<() => void>(() => {});
  const cardRef = useRef<HTMLDivElement>(null);
  const setUpgradeOpen = useUi((s) => s.setUpgradeOpen);

  // Capture the current selection inside `.text-frame-edit`, preferring CanvasRichEditor's rect.
  function captureSelection(): ActiveSel | null {
    const s = window.getSelection();
    if (!s || s.rangeCount === 0 || s.isCollapsed) return null;
    const range = s.getRangeAt(0);
    const host =
    (range.commonAncestorContainer as HTMLElement).parentElement?.closest?.(
      ".text-frame-edit"
    ) ||
    (range.commonAncestorContainer as HTMLElement).closest?.(".text-frame-edit");
    if (!host || host.getAttribute("contenteditable") !== "true") return null;

    const text = s.toString().trim();
    if (!text) return null;

    const canvasHost = host as HTMLElement & {
      __canvasSelectionRect?: () => DOMRect | null;
    };
    const domRect =
    canvasHost.__canvasSelectionRect?.() ?? range.getBoundingClientRect();

    const lang = (host as HTMLElement).getAttribute("lang") || "ur";
    return {
      host: host as HTMLElement,
      range: range.cloneRange(),
      text,
      rect: {
        left: domRect.left,
        top: domRect.top,
        width: domRect.width,
        height: domRect.height,
      },
      lang,
    };
  }

  useEffect(() => {
    const events = installSelectionMenuEvents({
      capture: captureSelection,
      card: () => cardRef.current,
                                              close: () => setSel(null),
                                              open: (captured, contextEvent) => {
                                                // Anchor to the selection rect so the horizontal bar sits above the text;
                                                // fall back to pointer coordinates only if no valid rect is available.
                                                const hasValidRect =
                                                captured.rect.width > 0 || captured.rect.height > 0;
                                                const rect =
                                                !hasValidRect && contextEvent
                                                ? {
                                                  left: contextEvent.clientX,
                                                  top: contextEvent.clientY,
                                                  width: 0,
                                                  height: 0,
                                                }
                                                : captured.rect;

                                                setSel({ ...captured, rect });
                                                setResult(null);
                                                setError(null);
                                                setShowCustom(false);
                                              },
    });
    dismissRef.current = events.dismiss;
    return events.dispose;
  }, []);

  // Measure toolbar width & height dynamically for accurate above-selection placement
  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el || !sel) return;

    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        setCardSize((prev) =>
        Math.abs(prev.width - r.width) < 1 && Math.abs(prev.height - r.height) < 1
        ? prev
        : { width: r.width, height: r.height }
        );
      }
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [sel, result, showCustom, error]);

  // Dismiss on scroll so the floating bar never drifts away from the selection
  useEffect(() => {
    if (!sel) return;
    const onScroll = () => dismissRef.current();
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => window.removeEventListener("scroll", onScroll, { capture: true });
  }, [sel]);

  async function run(action: TransformAction, replaces: boolean, instruction?: string) {
    if (!sel) return;
    setBusy(action);
    setError(null);
    setResult(null);
    try {
      const res = await aiTransform({
        text: sel.text,
        action,
        instruction,
        lang: sel.lang,
      });
      if (replaces) {
        applyToSelection(sel.range, res.output);
        setSel(null);
      } else {
        setResult(res.output);
      }
    } catch (e) {
      const msg = String(e);
      setError(msg);
      if (/limit|quota|free/i.test(msg)) setUpgradeOpen(true);
    } finally {
      setBusy(null);
    }
  }

  if (!sel) return null;

  // Position ABOVE the selection rect; flip below if there isn't enough room above
  const anchorX = sel.rect.left + sel.rect.width / 2;
  let top = sel.rect.top - cardSize.height - 10;
  if (top < 8) {
    top = sel.rect.top + sel.rect.height + 10;
  }
  top = Math.min(Math.max(top, 8), Math.max(8, window.innerHeight - cardSize.height - 8));

  const left = Math.min(
    Math.max(anchorX - cardSize.width / 2, 8),
                        Math.max(8, window.innerWidth - cardSize.width - 8)
  );

  return (
    <div
    ref={cardRef}
    dir="ltr"
    className="fixed z-[60] max-w-[640px] rounded-xl border border-line bg-surface px-2 py-1.5 shadow-harfsaz"
    style={{ left, top }}
    onMouseDown={(e) => {
      // Keep the editor's selection alive while clicking toolbar buttons
      e.preventDefault();
      e.stopPropagation();
    }}
    >
    {result !== null ? (
      <div className="flex flex-row flex-wrap items-center gap-2">
      <span className="text-[11px] font-semibold uppercase tracking-wide text-ink-soft">
      ✦ AI
      </span>
      <div
      dir="auto"
      className="max-h-24 max-w-[360px] overflow-y-auto rounded-md bg-paper-edge px-2 py-1 text-xs text-ink"
      >
      {result}
      </div>
      <button
      className="whitespace-nowrap rounded-md border border-line px-2 py-1 text-xs text-ink hover:bg-paper-edge"
      onClick={() => navigator.clipboard.writeText(result)}
      >
      Copy
      </button>
      <button
      className="whitespace-nowrap rounded-md bg-accent px-2 py-1 text-xs text-white hover:bg-accent-deep"
      onClick={() => {
        applyToSelection(sel.range, result);
        setSel(null);
      }}
      >
      Replace
      </button>
      <button
      aria-label="Close selection actions"
      className="ml-auto rounded-md px-1.5 py-1 text-xs text-ink-soft hover:bg-paper-edge hover:text-ink"
      onClick={() => dismissRef.current()}
      >
      ✕
      </button>
      </div>
    ) : (
      <div className="flex flex-col gap-1">
      <div className="flex flex-row flex-wrap items-center gap-1">
      <span
      title={`${sel.text.length} characters selected`}
      className="px-1 text-[11px] font-semibold uppercase tracking-wide text-ink-soft"
      >
      ✦
      </span>

      {ACTIONS.map((a) => (
        <button
        key={a.action}
        title={a.title}
        disabled={!!busy}
        onClick={() => run(a.action, a.replaces)}
        className="whitespace-nowrap rounded-md px-2 py-1 text-xs text-ink transition-colors hover:bg-accent hover:text-white disabled:opacity-50"
        >
        {a.label}
        {busy === a.action ? "…" : ""}
        </button>
      ))}

      <button
      title="Custom AI prompt"
      onClick={() => setShowCustom((v) => !v)}
      className="whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium text-accent-deep hover:bg-paper-edge"
      >
      ✏️ Custom
      </button>

      <button
      aria-label="Close selection actions"
      title="Close"
      className="ml-auto whitespace-nowrap rounded-md px-1.5 py-1 text-xs text-ink-soft hover:bg-paper-edge hover:text-ink"
      onClick={() => dismissRef.current()}
      >
      ✕
      </button>
      </div>

      {showCustom && (
        <div className="flex items-center gap-1 border-t border-line pt-1">
        <input
        autoFocus
        value={custom}
        onMouseDown={(e) => e.stopPropagation()}
        onChange={(e) => setCustom(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && custom.trim()) {
            run("custom", true, custom.trim());
          } else if (e.key === "Escape") {
            setShowCustom(false);
          }
        }}
        placeholder="Custom: e.g. make it a poem…"
        className="flex-1 rounded-md border border-line bg-paper px-2 py-1 text-xs outline-none focus:border-accent"
        />
        <button
        disabled={!custom.trim() || !!busy}
        onClick={() => run("custom", true, custom.trim())}
        className="whitespace-nowrap rounded-md bg-accent px-2.5 py-1 text-xs text-white disabled:opacity-50"
        >
        Go
        </button>
        </div>
      )}
      </div>
    )}

    {error && <p className="mt-1 px-1 text-xs text-danger">{error}</p>}
    </div>
  );
}

/** Replace the selected range's contents with `text`, then collapse the caret. */
function applyToSelection(range: Range, text: string) {
  const s = window.getSelection();
  if (!s) return;
  s.removeAllRanges();
  s.addRange(range);
  range.deleteContents();
  const node = document.createTextNode(text);
  range.insertNode(node);
  range.setStartAfter(node);
  range.collapse(true);
  s.removeAllRanges();
  s.addRange(range);
  const host =
  (node.parentElement?.closest?.(".text-frame-edit") as HTMLElement) || null;
  host?.dispatchEvent(new Event("input", { bubbles: true }));
}
