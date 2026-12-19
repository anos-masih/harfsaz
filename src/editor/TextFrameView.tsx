import { useEffect } from "react";
import { TextFrame, useDoc } from "../lib/store";
import { SuggestionLayer } from "./SuggestionLayer";
import { CanvasRichEditor } from "./CanvasRichEditor";
import { ResizeHandles } from "./ResizeHandles";
import { useFrameTransform } from "./useFrameTransform";
import { Shape } from "./shapes";
import { ensureAllDocumentFonts, frameFontKeys, getFont } from "../lib/font";
import { getLanguage } from "../lib/languages";
import { useSuggestions } from "../lib/suggestions";
import { useUi } from "../lib/ui";

export function TextFrameView({ pageId, frame }: { pageId: string; frame: TextFrame }) {
  const selectedFrameId = useDoc((s) => s.selectedFrameId);
  const selectFrame = useDoc((s) => s.selectFrame);
  const updateFrame = useDoc((s) => s.updateFrame);
  const removeFrame = useDoc((s) => s.removeFrame);

  const mode = useUi((s) => s.viewMode);
  const phonetic = useUi((s) => s.phonetic);
  const revision = useDoc((s) => s.revision);
  const selected = selectedFrameId === frame.id;
  const font = getFont(frame.fontKey);
  const fontFamily = `"${font.cssFamily}", serif`;
  const hasSuggestions = useSuggestions(
    (s) => s.items.some((i) => i.frameId === frame.id)
  );
  const relocate = useSuggestions((s) => s.relocate);
  const { moveProps, startResize } = useFrameTransform(pageId, frame.id);

  function applyCorrection(start: number, end: number, suggestion: string) {
    const next = frame.text.slice(0, start) + suggestion + frame.text.slice(end);
    updateFrame(pageId, frame.id, { text: next, html: "" });
    relocate(frame.id, next);
  }

  useEffect(() => {
    ensureAllDocumentFonts(frameFontKeys(frame)).catch(() => {});
  }, [frame.fontKey, frame.html]);

  function handleRichChange(html: string, text: string, checkpoint = false) {
    updateFrame(pageId, frame.id, { html, text }, checkpoint);
  }

  function handleOverflow(keepText: string, overflowText: string) {
    if (!frame.isPageFrame || !keepText || !overflowText) return;
    const doc = useDoc.getState();
    const pageIdx = doc.pages.findIndex((p) => p.id === pageId);
    if (pageIdx === -1) return;
    const liveFrame = doc.pages[pageIdx].frames.find((f) => f.id === frame.id);
    if (!liveFrame) return;

    // 1. Keep fitting prefix on this page (updates text + html + bumps revision)
    doc.setFrameContent(pageId, frame.id, keepText, "replace");

    // 2. Push overflow to next page's main editable isPageFrame (create if needed)
    let nextPage = useDoc.getState().pages[pageIdx + 1];
    if (!nextPage) {
      useDoc.getState().addPage();
      const all = useDoc.getState().pages;
      nextPage = all[all.length - 1];
    }
    const nextFrame =
      nextPage.frames.find((f) => f.isPageFrame) ?? nextPage.frames[0];
    if (nextFrame) {
      const merged = nextFrame.text
        ? `${overflowText}\n${nextFrame.text}`
        : overflowText;
      useDoc.getState().updateFrame(nextPage.id, nextFrame.id, {
        fontKey: liveFrame.fontKey,
        fontSize: liveFrame.fontSize,
        lineHeight: liveFrame.lineHeight,
        lang: liveFrame.lang,
        dir: liveFrame.dir,
        align: liveFrame.align,
      });
      useDoc.getState().setFrameContent(nextPage.id, nextFrame.id, merged, "replace");
    }

    // Keep user on the page they were editing
    useDoc.getState().setActivePage(pageId);
    useDoc.getState().selectFrame(frame.id);
  }

  const textStyle: React.CSSProperties = {
    textAlign: frame.align,
    fontSize: frame.fontSize,
    fontFamily,
    fontWeight: frame.bold ? 700 : 400,
    fontStyle: frame.italic ? "italic" : "normal",
    textDecoration: frame.underline ? "underline" : "none",
    color: frame.color,
    lineHeight: frame.lineHeight,
    letterSpacing: frame.letterSpacing ? `${frame.letterSpacing}px` : undefined,
    marginTop: -Math.round(frame.fontSize * 0.32),
    paddingTop: 6,
  };

  const isPage = frame.isPageFrame;

  if (frame.kind === "image" || frame.kind === "shape") {
    return (
      <div
        className={`text-frame${selected ? " selected" : ""}`}
        style={{
          left: frame.x,
          top: frame.y,
          width: frame.width,
          height: frame.height,
          boxSizing: "border-box",
          overflow: "hidden",
          border:
            frame.kind === "shape"
              ? "none"
              : frame.borderWidth
                ? `${frame.borderWidth}px solid ${frame.borderColor || "#1a1714"}`
                : undefined,
          cursor: "move",
        }}
        onMouseDown={() => selectFrame(frame.id)}
        {...moveProps}
      >
        {frame.kind === "image" ? (
          frame.src ? (
            <img
              src={frame.src}
              alt=""
              draggable={false}
              className="pointer-events-none h-full w-full select-none"
              style={{ objectFit: frame.fit ?? "cover", borderRadius: 2 }}
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center bg-paper-edge text-xs text-ink-soft">
              No image
            </div>
          )
        ) : (
          <Shape
            kind={frame.shape ?? "rect"}
            width={frame.width}
            height={frame.height}
            fill={frame.fill}
            borderWidth={frame.borderWidth}
            borderColor={frame.borderColor}
          />
        )}
        {selected && (
          <>
            <DeleteButton onClick={() => removeFrame(pageId, frame.id)} />
            <ResizeHandles startResize={startResize} />
          </>
        )}
      </div>
    );
  }

  return (
    <div
      className={
        isPage ? "text-frame text-frame--page" : `text-frame${selected ? " selected" : ""}`
      }
      style={{
        left: frame.x,
        top: frame.y,
        width: frame.width,
        height: frame.height,
        background: frame.fill,
        boxSizing: "border-box",
        overflow: "hidden",
        border:
          !isPage && frame.borderWidth
            ? `${frame.borderWidth}px solid ${frame.borderColor}`
            : undefined,
      }}
      onMouseDown={() => selectFrame(frame.id)}
    >
      {mode === "edit" && hasSuggestions ? (
        <SuggestionLayer
          frameId={frame.id}
          text={frame.text}
          fontSize={frame.fontSize}
          fontFamily={fontFamily}
          onApply={applyCorrection}
        />
      ) : (
        <CanvasRichEditor
          frameId={frame.id}
          readOnly={mode === "preview"}
          html={frame.html}
          fallbackText={frame.text}
          phonetic={phonetic}
          lang={frame.lang}
          dir={frame.dir}
          fontKey={frame.fontKey}
          kashida={frame.kashida}
          phoneticMap={getLanguage(frame.lang).phoneticMap}
          style={textStyle}
          onChange={handleRichChange}
          onOverflow={frame.isPageFrame ? handleOverflow : undefined}
          revision={revision}
        />
      )}

      {selected && !isPage && (
        <>
          <span
            {...moveProps}
            title="Drag to move"
            className="harfsaz-chrome absolute -top-3 left-1/2 z-10 h-3 w-8 -translate-x-1/2 cursor-move rounded-t-md bg-accent"
          />
          <DeleteButton onClick={() => removeFrame(pageId, frame.id)} />
          <ResizeHandles startResize={startResize} />
        </>
      )}
    </div>
  );
}

function DeleteButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      title="Delete (or press Delete)"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className="harfsaz-chrome absolute -right-3 -top-3 z-20 flex h-6 w-6 items-center justify-center rounded-full border border-line bg-surface text-danger shadow-sm hover:bg-danger hover:text-white"
    >
      ✕
    </button>
  );
}
