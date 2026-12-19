import { FONTS, getFont } from "../lib/font";
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { transliterate } from "./phonetic";
import { clipboardToLines, escapeHtml, sanitizeStoredHtml } from "./sanitize";
import { applyFormat } from "./format";
import { Dir, LangCode } from "../lib/languages";
import { useDoc } from "../lib/store";

interface GlyphPath {
    path_d: string;
    x_offset: number;
    y_offset: number;
    x_advance: number;
    y_advance: number;
    cluster: number;
    units_per_em: number;
    ascender: number;
    descender: number;
}

type AlignType = "right" | "center" | "left" | "justify";

interface CharStyle {
    bold: boolean;
    italic: boolean;
    underline: boolean;
    color: string;
    fontSize: number;
    fontFamily: string;
    fontKey: string;
}

interface DomTextSegment {
    node: Text;
    globalStart: number;
    globalEnd: number;
    paraIndex: number;
    paraStartOffset: number;
    style: CharStyle;
}

interface BidiRun {
    text: string;
    dir: Dir;
    paraOffset: number;
    globalStart: number;
    fontFamily: string;
    fontKey: string;
}

interface DomParagraph {
    index: number;
    text: string;
    dir: Dir;
    align: AlignType;
    globalStart: number;
    globalEnd: number;
    charStyles: CharStyle[];
    runs: BidiRun[];
    listDepth: number;
    listType: "none" | "ordered" | "unordered";
    listMarker: string;
    markerScale: number;
    listEl?: HTMLElement;
    blockEl?: HTMLElement;
    effectiveFontSize: number;
}

interface PositionedGlyph extends GlyphPath {
    globalPos: number;
    advancePx: number;
    scale: number;
    isSpace: boolean;
    runDir: Dir;
    style: CharStyle;
}

interface VisualLine {
    paraIndex: number;
    lineIndexInPara: number;
    isLastLineOfPara: boolean;
    linePlainText: string;
    glyphs: PositionedGlyph[];
    totalWidthPx: number;
    maxLineWidth: number;
    startX: number;
    baselineY: number;
    startGlobal: number;
    endGlobal: number;
    dir: Dir;
    align: AlignType;
    listDepth: number;
    listMarker: string;
    markerScale: number;
    listEl?: HTMLElement;
}

const encoder = new TextEncoder();
    const decoder = new TextDecoder();

function escapeText(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function seedHtml(text: string): string {
    const lines = text.split("\n");
    return lines.map((l) => `<div>${l.length ? escapeText(l) : "<br>"}</div>`).join("");
}

function placeCaretAtEnd(el: HTMLElement) {
    const blockSel = "div,p,li,h1,h2,h3,h4,h5,h6,blockquote";
    const allBlocks = Array.from(el.querySelectorAll<HTMLElement>(blockSel));
    const leafBlocks = allBlocks.filter(
        (b) => !Array.from(b.children).some((c) => c.matches(blockSel))
    );
    const target = leafBlocks[leafBlocks.length - 1] || el;

    const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
    let lastText: Text | null = null;
    let n: Text | null;
    while ((n = walker.nextNode() as Text | null)) {
        if (n.nodeValue && n.nodeValue.length > 0) lastText = n;
    }

    const range = document.createRange();
    if (lastText) {
        range.setStart(lastText, lastText.nodeValue!.length);
    } else {
        range.selectNodeContents(target);
        range.collapse(false);
    }
    range.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
}

function utf8ByteToUtf16(paraText: string, targetByte: number): number {
    let bytes = 0;
    let utf16 = 0;
    for (const ch of paraText) {
        if (bytes >= targetByte) break;
        bytes += encoder.encode(ch).length;
        utf16 += ch.length;
    }
    return utf16;
}

function formatListNumber(n: number, lang: LangCode): string {
    const s = String(n);
    if (lang.startsWith("ar")) {
        return s.replace(/\d/g, (d) => "٠١٢٣٤٥٦٧٨٩"[Number(d)]);
    }
    if (/^(ur|fa)/.test(lang)) {
        return s.replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
    }
    return s;
}

function isStrongRtlChar(ch: string): boolean {
    const code = ch.codePointAt(0) ?? 0;
    return (
        (code >= 0x0590 && code <= 0x08ff) ||
        (code >= 0xfb1d && code <= 0xfdff) ||
        (code >= 0xfe70 && code <= 0xfeff)
    );
}

function isStrongLtrChar(ch: string): boolean {
    const code = ch.codePointAt(0) ?? 0;
    return (
        (code >= 0x0041 && code <= 0x005a) ||
        (code >= 0x0061 && code <= 0x007a) ||
        (code >= 0x0030 && code <= 0x0039) ||
        (code >= 0x00c0 && code <= 0x024f)
    );
}

/**
 * Splits a paragraph into directional runs (`rtl` for Arabic/Urdu, `ltr` for English/digits)
 * so embedded English phrases like "God is Love" shape left-to-right instead of mirroring.
 */
function splitBidiRuns(
    text: string,
    baseDir: Dir,
    paraGlobalStart: number,
    charStyles: CharStyle[]
): BidiRun[] {
    if (!text) return [];

    const chars = Array.from(text);
    const dirs: Dir[] = new Array(chars.length).fill(baseDir);

    for (let i = 0; i < chars.length; i++) {
        if (isStrongRtlChar(chars[i])) dirs[i] = "rtl";
        else if (isStrongLtrChar(chars[i])) dirs[i] = "ltr";
        else {
            // Neutral (space/punctuation): inherit previous strong run, else look ahead, else baseDir
            let resolved: Dir | null = i > 0 ? dirs[i - 1] : null;
            if (!resolved) {
                for (let j = i + 1; j < chars.length; j++) {
                    if (isStrongRtlChar(chars[j])) {
                        resolved = "rtl";
                        break;
                    }
                    if (isStrongLtrChar(chars[j])) {
                        resolved = "ltr";
                        break;
                    }
                }
            }
            dirs[i] = resolved ?? baseDir;
        }
    }

    // Keep spaces/punctuation between two strong LTR chars as LTR (e.g. "God is Love.")
    for (let i = 1; i < chars.length - 1; i++) {
        if (!isStrongRtlChar(chars[i]) && !isStrongLtrChar(chars[i])) {
            if (dirs[i - 1] === "ltr" && dirs[i + 1] === "ltr") {
                dirs[i] = "ltr";
            } else if (dirs[i - 1] === "rtl" && dirs[i + 1] === "rtl") {
                dirs[i] = "rtl";
            }
        }
    }

    const runs: BidiRun[] = [];
    let runStartUtf16 = 0;
    let currentText = "";
    let currentDir = dirs[0];
    let utf16Cursor = 0;

    for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        const currentFamily = charStyles[i - 1]?.fontFamily || "";
        const nextFamily = charStyles[i]?.fontFamily || "";
        if (
            (dirs[i] !== currentDir || nextFamily !== currentFamily) &&
            currentText.length > 0
        ) {
            runs.push({
                text: currentText,
                dir: currentDir,
                paraOffset: runStartUtf16,
                globalStart: paraGlobalStart + runStartUtf16,
                fontFamily: charStyles[runStartUtf16]?.fontFamily || "Noto Nastaliq Urdu",
                fontKey: charStyles[runStartUtf16]?.fontKey || "noto-nastaliq",
            });
            runStartUtf16 = utf16Cursor;
            currentText = ch;
            currentDir = dirs[i];
        } else {
            currentText += ch;
        }
        utf16Cursor += ch.length;
    }

    if (currentText.length > 0) {
        runs.push({
            text: currentText,
            dir: currentDir,
            paraOffset: runStartUtf16,
            globalStart: paraGlobalStart + runStartUtf16,
            fontFamily: charStyles[runStartUtf16]?.fontFamily || "Noto Nastaliq Urdu",
            fontKey: charStyles[runStartUtf16]?.fontKey || "noto-nastaliq",
        });
    }

    return runs;
}

function resolveElementStyle(el: Element | null, base: CharStyle): CharStyle {
    if (!el) return base;
    let bold = base.bold;
    let italic = base.italic;
    let underline = base.underline;
    let color = base.color;
    let fontSize = base.fontSize;
    let fontFamily = base.fontFamily;
    let fontKey = base.fontKey;

    const chain: Element[] = [];
    let cur: Element | null = el;
    while (cur && !cur.classList.contains("text-frame-edit")) {
        chain.push(cur);
        cur = cur.parentElement;
    }
    chain.reverse();

    for (const node of chain) {
        const tag = node.tagName;
        if (tag === "B" || tag === "STRONG") bold = true;
        if (tag === "I" || tag === "EM") italic = true;
        if (tag === "U" || tag === "INS") underline = true;

        const htmlEl = node as HTMLElement;
        const s = htmlEl.style;
        if (s) {
            if (s.fontWeight === "bold" || Number(s.fontWeight) >= 600) bold = true;
            else if (s.fontWeight === "normal" || s.fontWeight === "400") bold = false;

            if (s.fontStyle === "italic") italic = true;
            else if (s.fontStyle === "normal") italic = false;

            if (
                s.textDecoration?.includes("underline") ||
                s.textDecorationLine?.includes("underline")
            ) {
                underline = true;
            }
            if (s.color) color = s.color;
            if (s.fontSize) {
                const parsed = parseFloat(s.fontSize);
                if (Number.isFinite(parsed) && parsed > 0) fontSize = parsed;
            }
            // Font-family: must be INSIDE the `if (s)` block (was mistakenly placed outside the function)
            if (s.fontFamily) {
                const first = s.fontFamily.split(",")[0].trim().replace(/^["']|["']$/g, "");
                if (first) {
                    const found = FONTS.find((f) => f.cssFamily === first);
                    if (found) {
                        fontFamily = found.cssFamily;
                        fontKey = found.key;
                    }
                }
            }
        }
        if (tag === "FONT" && htmlEl.getAttribute("color")) {
            color = htmlEl.getAttribute("color")!;
        }
    }

    return { bold, italic, underline, color, fontSize, fontFamily, fontKey };
}

function parseEditorDom(
    host: HTMLElement,
    defaultDir: Dir,
        lang: LangCode,
        baseStyle: CharStyle,
        overrideAlign?: AlignType
): { paragraphs: DomParagraph[]; segments: DomTextSegment[] } {
    const blockSelector = "div,p,li,h1,h2,h3,h4,h5,h6,blockquote";
    const allBlocks = Array.from(host.querySelectorAll<HTMLElement>(blockSelector));
    const leafBlocks = allBlocks.filter(
        (el) => !Array.from(el.children).some((c) => c.matches(blockSelector))
    );
    const blocks = leafBlocks.length > 0 ? leafBlocks : [host];

    const paragraphs: DomParagraph[] = [];
    const segments: DomTextSegment[] = [];
    let globalCursor = 0;
    let prevBlockLastCharSize: number | null = null;   // NEW

    blocks.forEach((block, paraIndex) => {
        const paraStart = globalCursor;
        const attrDir = block.getAttribute("dir") as Dir | null;
        const paraDir: Dir = attrDir === "ltr" || attrDir === "rtl" ? attrDir : defaultDir;
        const defaultAlignForDir: AlignType = paraDir === "ltr" ? "left" : "right";
        const blockAlign =
        (block.style?.textAlign as AlignType) || overrideAlign || defaultAlignForDir;

        let listDepth = 0;
        let listType: "none" | "ordered" | "unordered" = "none";
        let listMarker = "";
        let listEl: HTMLElement | undefined = undefined;
        let markerScale = 1;

        if (block.tagName === "LI") {
            let cur: HTMLElement | null = block.parentElement;
            while (cur && cur !== host) {
                if (cur.tagName === "UL" || cur.tagName === "OL") {
                    if (listDepth === 0) {
                        listEl = cur;
                        listType = cur.tagName === "OL" ? "ordered" : "unordered";
                        if (listType === "ordered") {
                            const startAttr = parseInt(cur.getAttribute("start") || "1", 10) || 1;
                            const siblings = Array.from(cur.children).filter(
                                (c) => c.tagName === "LI"
                            );
                            const itemIdx = siblings.indexOf(block);
                            const num = startAttr + Math.max(0, itemIdx);
                            const lst = (cur.style?.listStyleType || "").toLowerCase();
                            const formatted =
                                lst === "decimal"
                                    ? String(num)
                                    : lst === "arabic-indic"
                                    ? String(num).replace(/\d/g, (d) => "٠١٢٣٤٥٦٧٨٩"[Number(d)])
                                    : lst === "persian"
                                    ? String(num).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)])
                                    : formatListNumber(num, lang);
                            listMarker = `${formatted}.`;
                            if (!cur.getAttribute("data-marker-scale") && lst === "decimal") {
                                markerScale = 0.78;
                            }
                        }
                    }
                    if (listDepth === 1 || markerScale === 1) {
                        const rawScale = parseFloat(cur.getAttribute("data-marker-scale") || "");
                        if (Number.isFinite(rawScale) && rawScale > 0.3 && rawScale <= 2.5) {
                            markerScale = rawScale;
                        }
                    }
                    listDepth++;
                }
                cur = cur.parentElement;
            }
            if (listType === "unordered") {
                listMarker = listDepth > 1 ? "◦" : "•";
            }
        }

        const charStyles: CharStyle[] = [];
        let paraText = "";

        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        for (
            let node = walker.nextNode() as Text | null;
        node;
        node = walker.nextNode() as Text | null
        ) {
            if (node.parentElement?.closest("ul,ol") !== block.closest("ul,ol")) {
                continue;
            }
            const value = node.nodeValue ?? "";
            if (!value.length) continue;

            const style = resolveElementStyle(node.parentElement, baseStyle);
            const segStart = globalCursor;
            const segEnd = segStart + value.length;

            segments.push({
                node,
                globalStart: segStart,
                globalEnd: segEnd,
                paraIndex,
                paraStartOffset: paraText.length,
                style,
            });

            for (let i = 0; i < value.length; i++) charStyles.push(style);
            paraText += value;
            globalCursor = segEnd;
        }
        // Font-size inheritance: if this block has NO explicit font size anywhere
        // (all chars at base), inherit from previous block's last char size.
        // Fixes: Enter after styled paragraph/list resetting size to frame default.
        const blockHasExplicitSize = charStyles.some(
            (cs) => Math.abs(cs.fontSize - baseStyle.fontSize) > 0.5
        );
        if (
            !blockHasExplicitSize &&
            prevBlockLastCharSize !== null &&
            charStyles.length > 0
        ) {
            for (let i = 0; i < charStyles.length; i++) {
                charStyles[i].fontSize = prevBlockLastCharSize;
            }
        }
        // Compute effective font size for this block (inherits if all base)
        let effectiveFontSize = baseStyle.fontSize;
        if (charStyles.length > 0) {
            effectiveFontSize = charStyles[0].fontSize;
        } else if (prevBlockLastCharSize !== null) {
            effectiveFontSize = prevBlockLastCharSize;
        }
        // Propagate to next block (even empty blocks pass inheritance forward)
        prevBlockLastCharSize = effectiveFontSize;
        paragraphs.push({
            index: paraIndex,
            effectiveFontSize,
            text: paraText,
            dir: paraDir,
            align: blockAlign,
            globalStart: paraStart,
            globalEnd: globalCursor,
            charStyles,
            runs: splitBidiRuns(paraText, paraDir, paraStart, charStyles),
                        listDepth,
                        listType,
                        listMarker,
                        markerScale,
                        listEl,
                        blockEl: block,
        });

        if (paraIndex < blocks.length - 1) globalCursor += 1;
    });

        return { paragraphs, segments };
}

function domPointToGlobalOffset(
    host: HTMLElement,
    container: Node,
    offset: number,
    segments: DomTextSegment[],
    paragraphs: DomParagraph[]
): number {
    // Host-level selection fallback (Ctrl+A uses selectNodeContents(host))
    if (container === host) {
        if (offset === 0) return 0;
        const lastPara = paragraphs[paragraphs.length - 1];
        return lastPara ? lastPara.globalEnd : 0;
    }

    // 1. Direct hit on a text segment
    if (container.nodeType === Node.TEXT_NODE) {
        const seg = segments.find((s) => s.node === container);
        if (seg) return Math.min(seg.globalEnd, seg.globalStart + offset);
    }

    // 2. Element-level cursor: find enclosing block, then match paragraph by blockEl
    const elem =
    container.nodeType === Node.TEXT_NODE
    ? (container as Text).parentElement
    : (container as Element);
    const closestBlock = elem?.closest?.(
        "div,p,li,h1,h2,h3,h4,h5,h6,blockquote"
    );
    if (closestBlock) {
        const para = paragraphs.find((p) => p.blockEl === closestBlock);
        if (para) {
            return offset === 0 ? para.globalStart : para.globalEnd;
        }
    }

    // 3. Fallback
    return paragraphs[paragraphs.length - 1]?.globalEnd ?? 0;
}

function globalOffsetToDomPoint(
    host: HTMLElement,
    globalOffset: number,
    segments: DomTextSegment[],
    paragraphs: DomParagraph[]
): { node: Node; offset: number } {
    for (const seg of segments) {
        if (globalOffset >= seg.globalStart && globalOffset <= seg.globalEnd) {
            return { node: seg.node, offset: globalOffset - seg.globalStart };
        }
    }

    for (let i = 0; i < paragraphs.length; i++) {
        const p = paragraphs[i];
        if (globalOffset >= p.globalStart && globalOffset <= p.globalEnd) {
            const block = host.children[i];
            if (block) return { node: block, offset: 0 };
        }
    }

    return { node: host, offset: host.childNodes.length };
}

function computeAlignedStartX(
    align: AlignType,
    dir: Dir,
    paddingX: number,
    maxLineWidth: number,
    rightEdgeX: number,
    totalWidthPx: number
): number {
    switch (align) {
        case "center":
            return paddingX + (maxLineWidth - totalWidthPx) / 2;
        case "left":
            return paddingX;
        case "right":
            return rightEdgeX - totalWidthPx;
        case "justify":
        default:
            return dir === "ltr" ? paddingX : rightEdgeX - totalWidthPx;
    }
}

function wrapParagraphRuns(
    para: DomParagraph,
    runGlyphs: GlyphPath[][],
    baseStyle: CharStyle,
    paddingX: number,
    maxLineWidth: number,
    rightEdgeX: number,
    startingBaselineY: number,
    lineHeightPx: number
): VisualLine[] {
    const indentPx = para.listDepth * (baseStyle.fontSize * 1.1);
    const effMaxWidth = Math.max(20, maxLineWidth - indentPx);
    const effPaddingX = para.dir === "ltr" ? paddingX + indentPx : paddingX;
    const effRightEdgeX = para.dir === "rtl" ? rightEdgeX - indentPx : rightEdgeX;

    if (para.runs.length === 0) {
        return [
            {
                paraIndex: para.index,
                lineIndexInPara: 0,
                isLastLineOfPara: true,
                linePlainText: "",
                glyphs: [],
                totalWidthPx: 0,
                maxLineWidth: effMaxWidth,
                startX: computeAlignedStartX(
                    para.align,
                    para.dir,
                    effPaddingX,
                    effMaxWidth,
                    effRightEdgeX,
                    0
                ),
                baselineY: startingBaselineY,
                startGlobal: para.globalStart,
                endGlobal: para.globalEnd,
                dir: para.dir,
                align: para.align,
                listDepth: para.listDepth,
                listMarker: para.listMarker,
                markerScale: para.markerScale,
                listEl: para.listEl,
            },
        ];
    }

    type Chunk = {
        glyphs: PositionedGlyph[];
        text: string;
        widthPx: number;
        isSpace: boolean;
        minPos: number;
        maxPos: number;
        runIdx: number;
    };

    // Build logical-order chunks across all Bidi runs while keeping each chunk's internal glyphs visual L-to-R
    const logicalChunks: Chunk[] = [];

    para.runs.forEach((run, runIdx) => {
        const rawGlyphs = runGlyphs[runIdx] ?? [];
        const runBytes = encoder.encode(run.text);
        const runVisualChunks: Chunk[] = [];
        let currentChunk: PositionedGlyph[] = [];
        let currentChunkText = "";

        const flush = (isSpace: boolean) => {
            if (currentChunk.length === 0) return;
            let widthPx = 0;
            let minPos = Infinity;
            let maxPos = 0;
            for (const g of currentChunk) {
                widthPx += g.advancePx;
                if (g.globalPos < minPos) minPos = g.globalPos;
                if (g.globalPos > maxPos) maxPos = g.globalPos;
            }
            runVisualChunks.push({
                glyphs: currentChunk,
                text: currentChunkText,
                widthPx,
                isSpace,
                minPos,
                maxPos,
                runIdx,
            });
            currentChunk = [];
            currentChunkText = "";
        };

        for (const g of rawGlyphs) {
            const isSpaceGlyph = g.path_d.length === 0 && g.x_advance > 0 && /[\s\u00A0]/.test(decoder.decode(runBytes.slice(g.cluster, g.cluster + 2)).charAt(0));
            const utf16InRun = utf8ByteToUtf16(run.text, g.cluster);
            const utf16InPara = run.paraOffset + utf16InRun;
            const globalPos = run.globalStart + utf16InRun;
            const style = para.charStyles[utf16InPara] ?? baseStyle;
            const upm = g.units_per_em > 0 ? g.units_per_em : 2048;
            const glyphScale = style.fontSize / upm;

            const positioned: PositionedGlyph = {
                ...g,
                globalPos,
                scale: glyphScale,
                advancePx: g.x_advance * glyphScale,
                isSpace: isSpaceGlyph,
                runDir: run.dir,
                style,
            };

            if (isSpaceGlyph) {
                flush(false);
                runVisualChunks.push({
                    glyphs: [positioned],
                    text: " ",
                    widthPx: positioned.advancePx,
                    isSpace: true,
                    minPos: positioned.globalPos,
                    maxPos: positioned.globalPos,
                    runIdx,
                });
            } else {
                currentChunk.push(positioned);
            }
        }
        flush(false);

        // Attach logical text to non-space chunks in this run
        const runLogical =
        run.dir === "rtl" ? [...runVisualChunks].reverse() : runVisualChunks;
        const wordsInRun = run.text.split(" ");
        let wordCursor = 0;
        for (const chunk of runLogical) {
            if (!chunk.isSpace) {
                chunk.text = wordsInRun[wordCursor] ?? "";
                wordCursor++;
            } else {
                wordCursor++;
            }
            logicalChunks.push(chunk);
        }
    });

    // Pack logical chunks into wrapped lines
    const wrappedLogicalLines: Chunk[][] = [[]];
    let currentLineWidth = 0;

    for (const chunk of logicalChunks) {
        const line = wrappedLogicalLines[wrappedLogicalLines.length - 1];
        if (
            line.length > 0 &&
            !chunk.isSpace &&
            currentLineWidth + chunk.widthPx > effMaxWidth
        ) {
            wrappedLogicalLines.push([chunk]);
            currentLineWidth = chunk.widthPx;
        } else {
            line.push(chunk);
            currentLineWidth += chunk.widthPx;
        }
    }

    return wrappedLogicalLines.map((logicalLine, idx) => {
        const isLastLine = idx === wrappedLogicalLines.length - 1;
        // const visualLineChunks = para.dir === "rtl" ? [...logicalLine].reverse() : logicalLine;

        // New: reverse groups (by run) for RTL para; within each group reverse chunks only for RTL runs
        const visualLineChunks = (() => {
            const groups: { runIdx: number; chunks: Chunk[] }[] = [];
            for (const c of logicalLine) {
                const last = groups[groups.length - 1];
                if (!last || last.runIdx !== c.runIdx) groups.push({ runIdx: c.runIdx, chunks: [c] });
                else last.chunks.push(c);
            }
            const ordered = para.dir === "rtl" ? [...groups].reverse() : groups;
            return ordered.flatMap((g) => {
                const runDir = para.runs[g.runIdx]?.dir ?? para.dir;
                return runDir === "rtl" ? [...g.chunks].reverse() : g.chunks;
            });
        })();

        const glyphs: PositionedGlyph[] = visualLineChunks.flatMap((c) =>
        c.glyphs.map((g) => ({ ...g }))
        );
        let totalWidthPx = visualLineChunks.reduce((sum, c) => sum + c.widthPx, 0);

        // Word-spacing justify fallback when Kashida isn't applied
        if (para.align === "justify" && !isLastLine && totalWidthPx < effMaxWidth) {
            const spaceGlyphs = glyphs.filter((g) => g.isSpace && g.path_d.length === 0 && g.advancePx > 0);
            if (spaceGlyphs.length > 0) {
                const extraPerSpace = (effMaxWidth - totalWidthPx) / spaceGlyphs.length;
                for (const sg of spaceGlyphs) sg.advancePx += extraPerSpace;
                totalWidthPx = effMaxWidth;
            }
        }

        const startGlobal =
        logicalLine.length > 0
        ? Math.min(...logicalLine.map((c) => c.minPos))
        : para.globalStart;
        const endGlobal = isLastLine
        ? para.globalEnd
        : Math.max(...logicalLine.map((c) => c.maxPos)) + 1;

        return {
            paraIndex: para.index,
            lineIndexInPara: idx,
            isLastLineOfPara: isLastLine,
            linePlainText: logicalLine.map((c) => c.text).join(""),
                                   glyphs,
                                   totalWidthPx,
                                   maxLineWidth: effMaxWidth,
                                   startX: computeAlignedStartX(
                                       para.align,
                                       para.dir,
                                       effPaddingX,
                                       effMaxWidth,
                                       effRightEdgeX,
                                       totalWidthPx
                                   ),
                                   baselineY: startingBaselineY + idx * lineHeightPx,
                                   startGlobal,
                                   endGlobal,
                                   dir: para.dir,
                                   align: para.align,
                                   listDepth: para.listDepth,
                                   listMarker: para.listMarker,
                                   markerScale: para.markerScale,
                                   listEl: para.listEl,
        };
    });
}

// Document-wide "All pages selected" pub/sub (Ctrl+A)
let allPagesSelectedGlobal = false;
export function isAllPagesSelected(): boolean { return allPagesSelectedGlobal; }
// MS Word-style independent list marker selection (double-click a bullet/number to format via ribbon)
let selectedMarkerListEl: HTMLElement | null = null;
const markerListeners = new Set<() => void>();
function notifyMarkerListeners() {
    for (const fn of markerListeners) fn();
}
export function getSelectedMarkerList(): HTMLElement | null {
    if (selectedMarkerListEl && !selectedMarkerListEl.isConnected) {
        selectedMarkerListEl = null;
    }
    return selectedMarkerListEl;
}
export function subscribeSelectedMarker(fn: () => void): () => void {
    markerListeners.add(fn);
    return () => { markerListeners.delete(fn); };
}
export function getSelectedMarkerSize(fallbackSize = 18): number | null {
    const el = getSelectedMarkerList();
    if (!el) return null;
    const raw = parseFloat(el.getAttribute("data-marker-font-size") || "");
    return Number.isFinite(raw) && raw >= 6 ? Math.round(raw) : Math.round(fallbackSize * 0.78);
}
export function clearSelectedMarkerList() {
    if (!selectedMarkerListEl) return;
    selectedMarkerListEl = null;
    notifyMarkerListeners();
}
export function adjustSelectedMarkerSize(delta: number, fallbackSize = 18): boolean {
    const el = getSelectedMarkerList();
    if (!el) return false;
    const raw = parseFloat(el.getAttribute("data-marker-font-size") || "");
    const cur = Number.isFinite(raw) && raw >= 6 ? raw : Math.round(fallbackSize * 0.78);
    const next = Math.max(6, Math.min(200, Math.round(cur + delta)));
    el.setAttribute("data-marker-font-size", String(next));
    const editEl = el.closest(".text-frame-edit") as HTMLElement | null;
    if (editEl) editEl.dispatchEvent(new Event("input", { bubbles: true }));
    notifyMarkerListeners();
    return true;
}
export function updateSelectedMarkerList(patch: {
    sizeDelta?: number;
    fontSize?: number;
    toggleBold?: boolean;
    toggleItalic?: boolean;
    toggleUnderline?: boolean;
    color?: string;
}): boolean {
    const el = getSelectedMarkerList();
    if (!el) return false;
    if (typeof patch.fontSize === "number") {
        el.setAttribute("data-marker-font-size", String(Math.max(8, Math.min(200, Math.round(patch.fontSize)))));
    }
    if (patch.toggleBold) {
        const cur = el.getAttribute("data-marker-bold") === "1";
        el.setAttribute("data-marker-bold", cur ? "0" : "1");
    }
    if (patch.toggleItalic) {
        const cur = el.getAttribute("data-marker-italic") === "1";
        el.setAttribute("data-marker-italic", cur ? "0" : "1");
    }
    if (patch.toggleUnderline) {
        const cur = el.getAttribute("data-marker-underline") === "1";
        el.setAttribute("data-marker-underline", cur ? "0" : "1");
    }
    if (patch.color) {
        el.setAttribute("data-marker-color", patch.color);
    }
    const editEl = el.closest(".text-frame-edit") as HTMLElement | null;
    if (editEl) editEl.dispatchEvent(new Event("input", { bubbles: true }));
    notifyMarkerListeners();
    return true;
}

const allPagesListeners = new Set<(v: boolean) => void>();
function setAllPagesSelected(next: boolean) {
    if (allPagesSelectedGlobal === next) return;
    allPagesSelectedGlobal = next;
    for (const fn of allPagesListeners) fn(next);
}
function getFullDocumentText(): string {
    const pages = useDoc.getState().pages;
    const chunks: string[] = [];
    for (const page of pages) {
        const main = page.frames.find((f) => f.isPageFrame) ?? page.frames[0];
        if (main && (!main.kind || main.kind === "text")) {
            chunks.push(main.text ?? "");
        }
    }
    return chunks.join("\n").trim();
}
function clearAllDocumentPages() {
    const doc = useDoc.getState();
    const firstPage = doc.pages[0];
    const firstFrame = firstPage?.frames.find((f) => f.isPageFrame) ?? firstPage?.frames[0];
    if (!firstPage || !firstFrame) return;
    useDoc.setState((st) => ({
        past: [...st.past, st.pages].slice(-100),
        future: [],
        dirty: true,
        revision: st.revision + 1,
        pages: [{ ...firstPage, frames: [{ ...firstFrame, text: "", html: "<div><br></div>" }] }],
        activePageId: firstPage.id,
        selectedFrameId: firstFrame.id,
    }));
    setAllPagesSelected(false);
}

// Bounded LRU caches for InPage-smooth typing, formatting, and cursor blink
const MAX_SHAPE_CACHE = 600;
const shapeCache = new Map<string, GlyphPath[]>();
function getCachedShape(text: string, dir: Dir, fontKey: string): Promise<GlyphPath[]> {
    const key = `${fontKey}\0${dir}\0${text}`;
    const hit = shapeCache.get(key);
    if (hit) {
        shapeCache.delete(key);
        shapeCache.set(key, hit);
        return Promise.resolve(hit);
    }
    return invoke<GlyphPath[]>("get_shaped_glyph_paths", {
        text,
        dir,
        fontKey,
    }).then((res) => {
        if (shapeCache.size >= MAX_SHAPE_CACHE) {
            const first = shapeCache.keys().next().value;
            if (first !== undefined) shapeCache.delete(first);
        }
        shapeCache.set(key, res);
        return res;
    });
}

const MAX_PATH_CACHE = 4000;
const path2DCache = new Map<string, Path2D>();
function getPath2D(d: string): Path2D {
    let cached = path2DCache.get(d);
    if (!cached) {
        if (path2DCache.size >= MAX_PATH_CACHE) {
            const first = path2DCache.keys().next().value;
            if (first !== undefined) path2DCache.delete(first);
        }
        cached = new Path2D(d);
        path2DCache.set(d, cached);
    }
    return cached;
}

// ============================================================================
// CanvasRichEditor
// ============================================================================

export function CanvasRichEditor({
    frameId,
    readOnly = false,
    html,
    fallbackText,
    phonetic,
    lang,
    dir,
    fontKey,
    kashida = false,
    phoneticMap,
    style,
    onChange,
    onOverflow,
    revision,
}: {
    frameId: string;
    readOnly?: boolean;
    html: string | undefined;
    fallbackText: string;
    phonetic: boolean;
    lang: LangCode;
    dir: Dir;
    fontKey?: string;
    kashida?: boolean;
    phoneticMap: Record<string, string> | undefined;
    style: React.CSSProperties;
    onChange: (html: string, text: string, checkpoint?: boolean) => void;
    onOverflow?: (keepText: string, overflowText: string) => void;
    revision: number;
}) {
    const wrapperRef = useRef<HTMLDivElement>(null);
    const hostRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);

    const initialized = useRef(false);
    const lastEmitted = useRef<string | null>(null);
    const lastRevision = useRef(revision);

    const [size, setSize] = useState({ width: 500, height: 240 });
    const [domVersion, setDomVersion] = useState(0);
    const [selectionRange, setSelectionRange] = useState({
        from: 0,
        to: 0,
        head: 0,
        empty: true,
    });
    const [isFocused, setIsFocused] = useState(false);
    const [caretVisible, setCaretVisible] = useState(true);
    const [allPagesSelected, setAllPagesSelectedState] = useState(allPagesSelectedGlobal);
    useEffect(() => {
        const listener = (v: boolean) => setAllPagesSelectedState(v);
        allPagesListeners.add(listener);
        return () => { allPagesListeners.delete(listener); };
    }, []);

    const [shapedState, setShapedState] = useState<{
        paragraphs: DomParagraph[];
        segments: DomTextSegment[];
        runGlyphsPerPara: GlyphPath[][][];
    }>({ paragraphs: [], segments: [], runGlyphsPerPara: [] });

    const visualLinesRef = useRef<VisualLine[]>([]);
    const layoutCacheRef = useRef<{ state: unknown; width: number; fontSize: number; lh: number; pt: number; mt: number; lines: VisualLine[] }>({
        state: null, width: 0, fontSize: 0, lh: 0, pt: 0, mt: 0, lines: [],
    });
    const canvasSelectionRectRef = useRef<DOMRect | null>(null);
    const markerHitboxesRef = useRef<{ x: number; y: number; w: number; h: number; listEl: HTMLElement }[]>([]);
    const overflowTimerRef = useRef<number | null>(null);
    const lastOverflowKeyRef = useRef<string>("");
    const isDraggingRef = useRef(false);
    const dragAnchorGlobalRef = useRef(0);

    const baseFontSize =
    typeof style.fontSize === "number"
    ? style.fontSize
    : parseFloat(String(style.fontSize || 32)) || 32;
    const lineHeightMult =
    typeof style.lineHeight === "number"
    ? style.lineHeight
    : parseFloat(String(style.lineHeight || 1.7)) || 1.7;
    const overrideAlign = style.textAlign as AlignType | undefined;

    const baseCharStyle: CharStyle = {
        bold: Number(style.fontWeight) >= 600 || style.fontWeight === "bold",
        italic: style.fontStyle === "italic",
        underline: String(style.textDecoration || "").includes("underline"),
        color: String(style.color || "#1a1714"),
        fontSize: baseFontSize,
        fontFamily: getFont(fontKey || "noto-nastaliq").cssFamily,
        fontKey: fontKey || "noto-nastaliq",
    };

    useEffect(() => {
        const el = wrapperRef.current;
        if (!el) return;
        const ro = new ResizeObserver((entries) => {
            const entry = entries[0];
            if (!entry) return;
            const w = Math.round(entry.contentRect.width);
            const h = Math.round(entry.contentRect.height);
            if (w > 0 && h > 0) setSize({ width: w, height: h });
        });
        ro.observe(el);
        return () => ro.disconnect();
    }, []);

    useEffect(() => {
        try {
            document.execCommand("defaultParagraphSeparator", false, "div");
        } catch {
            /* ignore */
        }
    }, []);

    useEffect(() => {
        const host = hostRef.current as
        | (HTMLDivElement & { __canvasSelectionRect?: () => DOMRect | null })
        | null;
        if (!host) return;
        host.__canvasSelectionRect = () => canvasSelectionRectRef.current;
        return () => {
            delete host.__canvasSelectionRect;
        };
    }, []);

    useEffect(() => {
        const host = hostRef.current as
        | (HTMLDivElement & { __harfsazEffectiveFontSize?: () => number | null })
        | null;
        if (!host) return;

        host.__harfsazEffectiveFontSize = (): number | null => {
            const el = hostRef.current;
            if (!el) return null;
            const sel = window.getSelection();
            if (!sel || sel.rangeCount === 0) return null;
            const range = sel.getRangeAt(0);
            if (!el.contains(range.startContainer)) return null;

            const { paragraphs, segments } = parseEditorDom(
                el,
                dir,
                lang,
                baseCharStyle,
                overrideAlign
            );
            const headOff = domPointToGlobalOffset(
                el,
                range.startContainer,
                range.startOffset,
                segments,
                paragraphs
            );
            for (const p of paragraphs) {
                if (headOff >= p.globalStart && headOff <= p.globalEnd) {
                    return p.effectiveFontSize ?? null;
                }
            }
            return null;
        };

        return () => {
            delete host.__harfsazEffectiveFontSize;
        };
    }, [dir, lang, overrideAlign, baseCharStyle.fontSize]);

    useEffect(() => {
        const el = hostRef.current;
        if (!el) return;
        const focused = document.activeElement === el;
        const revChanged = revision !== lastRevision.current;
        lastRevision.current = revision;

        if (
            !initialized.current ||
            revChanged ||
            (!focused && el.innerHTML !== (html ?? ""))
        ) {
            el.innerHTML =
            html && html.length > 0
            ? sanitizeStoredHtml(html) ?? ""
            : seedHtml(fallbackText);
            initialized.current = true;
            lastEmitted.current = el.innerHTML;
            if (revChanged && focused) placeCaretAtEnd(el);
            setDomVersion((v) => v + 1);
        }
    }, [html, fallbackText, revision]);

    const emit = useCallback(
        (event?: Event | React.FormEvent) => {
            const el = hostRef.current;
            if (!el || el.dataset.formatting === "true") return;
            const nextHtml = el.innerHTML;
            setDomVersion((v) => v + 1);
            if (nextHtml === lastEmitted.current) return;
            lastEmitted.current = nextHtml;
            onChange(nextHtml, el.innerText, event?.type === "harfsaz-format");
        },
        [onChange]
    );

    const phoneticRef = useRef(phonetic);
    const mapRef = useRef(phoneticMap);
    phoneticRef.current = phonetic;
    mapRef.current = phoneticMap;

    useEffect(() => {
        const el = hostRef.current;
        if (!el) return;

        function onBeforeInput(e: InputEvent) {
            if (!phoneticRef.current || !mapRef.current) return;
            if (e.inputType !== "insertText" || !e.data || e.data.length !== 1) return;
            if ((e as InputEvent & { isComposing?: boolean }).isComposing) return;
            if (!/[A-Za-z0-9.,?;'~]/.test(e.data)) return;

            e.preventDefault();
            const out = transliterate(e.data, mapRef.current);
            const sel = window.getSelection();
            if (!sel || sel.rangeCount === 0) return;
            const range = sel.getRangeAt(0);
            range.deleteContents();

            const startNode = range.startContainer;
            if (startNode.nodeType === Node.TEXT_NODE) {
                const textNode = startNode as Text;
                const offset = range.startOffset;
                textNode.insertData(offset, out);
                const pos = offset + out.length;
                range.setStart(textNode, pos);
                range.setEnd(textNode, pos);
            } else {
                const node = document.createTextNode(out);
                range.insertNode(node);
                range.setStart(node, out.length);
                range.setEnd(node, out.length);
            }
            sel.removeAllRanges();
            sel.addRange(range);
            emit();
        }

        function onPaste(e: ClipboardEvent) {
            if (!e.clipboardData) return;
            const lines = clipboardToLines(e.clipboardData);
            if (lines.length === 0) return;
            e.preventDefault();
            if (lines.length === 1) {
                document.execCommand("insertText", false, lines[0]);
            } else {
                const pastedHtml = lines
                .map((l) => `<div>${l ? escapeHtml(l) : "<br>"}</div>`)
                .join("");
                document.execCommand("insertHTML", false, pastedHtml);
            }
            emit();
        }

        el.addEventListener("harfsaz-format", emit);
        el.addEventListener("beforeinput", onBeforeInput);
        el.addEventListener("paste", onPaste);
        return () => {
            el.removeEventListener("harfsaz-format", emit);
            el.removeEventListener("beforeinput", onBeforeInput);
            el.removeEventListener("paste", onPaste);
        };
    }, [emit]);

    // Shape each Bidi run independently with its own direction (`rtl` vs `ltr`)
    useEffect(() => {
        const el = hostRef.current;
        if (!el) return;
        let isStale = false;

        const { paragraphs, segments } = parseEditorDom(
            el,
            dir,
            lang,
            baseCharStyle,
            overrideAlign
        );

        Promise.all(
            paragraphs.map((p) =>
            Promise.all(
                p.runs.map((run) =>
                run.text.length > 0
                ? getCachedShape(run.text, run.dir, run.fontKey)
                : Promise.resolve([])
                )
            )
            )
        )
        .then((runGlyphsPerPara) => {
            if (!isStale) {
                setShapedState({ paragraphs, segments, runGlyphsPerPara });
            }
        })
        .catch((err) => console.error("Rust shaping error:", err));

        return () => {
            isStale = true;
        };
    }, [
        domVersion,
        dir,
        lang,
        fontKey,
        style.fontSize,
        style.fontWeight,
        style.fontStyle,
        style.textDecoration,
        style.color,
        style.textAlign,
    ]);

    const syncSelectionFromDom = useCallback(() => {
        const el = hostRef.current;
        const sel = window.getSelection();
        if (!el || !sel || sel.rangeCount === 0) return;
        const range = sel.getRangeAt(0);
        if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) {
            return;
        }

        const { paragraphs, segments } = parseEditorDom(
            el,
            dir,
            lang,
            baseCharStyle,
            overrideAlign
        );
        const startOff = domPointToGlobalOffset(
            el,
            range.startContainer,
            range.startOffset,
            segments,
            paragraphs
        );
        const endOff = domPointToGlobalOffset(
            el,
            range.endContainer,
            range.endOffset,
            segments,
            paragraphs
        );
        const headOff = sel.focusNode
        ? domPointToGlobalOffset(
            el,
            sel.focusNode,
            sel.focusOffset,
            segments,
            paragraphs
        )
        : endOff;

        setSelectionRange({
            from: Math.min(startOff, endOff),
                          to: Math.max(startOff, endOff),
                          head: headOff,
                          empty: range.collapsed,
        });
    }, [dir, lang, overrideAlign, baseCharStyle.fontSize]);

    useEffect(() => {
        document.addEventListener("selectionchange", syncSelectionFromDom);
        return () =>
        document.removeEventListener("selectionchange", syncSelectionFromDom);
    }, [syncSelectionFromDom]);

    // Capture-phase keyboard handler: Ctrl+A, Tab/Shift+Tab, Ctrl+B/I/U/Z/Y
    useEffect(() => {
        if (readOnly) return;

        const onGlobalKeyDown = (e: KeyboardEvent) => {
            const host = hostRef.current;
            if (!host || document.activeElement !== host) return;

            const isMod = e.ctrlKey || e.metaKey;
            const keyLower = e.key.toLowerCase();

            // Tab / Shift+Tab: indent/outdent inside editor instead of moving DOM focus
            if (e.key === "Tab") {
                e.preventDefault();
                e.stopPropagation();

                if (e.shiftKey) {
                    const sel = window.getSelection();
                    if (sel && sel.rangeCount > 0 && sel.isCollapsed) {
                        const r = sel.getRangeAt(0);
                        if (r.startContainer.nodeType === Node.TEXT_NODE) {
                            const txt = r.startContainer as Text;
                            const before = txt.data.slice(0, r.startOffset);
                            const match = before.match(/[\u00A0 ]{1,4}$/);
                            if (match) {
                                txt.deleteData(r.startOffset - match[0].length, match[0].length);
                                const newPos = r.startOffset - match[0].length;
                                r.setStart(txt, newPos);
                                r.setEnd(txt, newPos);
                                sel.removeAllRanges();
                                sel.addRange(r);
                            }
                        }
                    }
                } else {
                    document.execCommand("insertText", false, "\u00A0\u00A0\u00A0\u00A0");
                }
                emit();
                syncSelectionFromDom();
                return;
            }
            // Backspace symmetry: delete a full tab group (4 NBSPs) at once
            if (e.key === "Backspace" && !e.shiftKey && !isMod) {
                const sel = window.getSelection();
                if (sel && sel.rangeCount > 0 && sel.isCollapsed) {
                    const r = sel.getRangeAt(0);
                    if (r.startContainer.nodeType === Node.TEXT_NODE) {
                        const txt = r.startContainer as Text;
                        const before = txt.data.slice(0, r.startOffset);
                        if (before.endsWith("\u00A0\u00A0\u00A0\u00A0")) {
                            e.preventDefault();
                            e.stopPropagation();
                            // Save offset BEFORE deleteData — live range adjusts after delete
                            const oldOffset = r.startOffset;
                            const newPos = Math.max(0, oldOffset - 4);
                            txt.deleteData(newPos, 4);
                            // Use a FRESH range (not the live one) to avoid live-adjust quirks
                            const freshRange = document.createRange();
                            freshRange.setStart(txt, newPos);
                            freshRange.collapse(true);
                            sel.removeAllRanges();
                            sel.addRange(freshRange);
                            emit();
                            syncSelectionFromDom();
                            return;
                        }
                    }
                }
                return;
            }
            // Enter in a list item:
            // - If item is empty -> exit list (create paragraph after)
            // - If item has text at cursor end -> create new empty li (browser default)
            if (e.key === "Enter" && !e.shiftKey && !isMod) {
                const sel = window.getSelection();
                if (sel && sel.rangeCount > 0 && sel.isCollapsed) {
                    const r = sel.getRangeAt(0);
                    const startNode = r.startContainer;
                    const startEl =
                    startNode.nodeType === Node.TEXT_NODE
                    ? (startNode as Text).parentElement
                    : (startNode as Element);
                    const li = startEl?.closest?.("li");
                    if (li) {
                        const liText = (li.textContent || "").replace(/[\s\u00A0\u200B]/g, "");
                        if (liText === "") {
                            e.preventDefault();
                            e.stopPropagation();

                            const host = hostRef.current;
                            const ol = li.parentElement;
                            const container = ol?.parentElement;
                            if (!host || !ol || !container) return;

                            // Decide BEFORE removing li whether ol will become empty
                            const olWillBeEmpty = ol.children.length <= 1;

                            // Remove the empty li
                            li.remove();

                            // Create new paragraph with an EXPLICIT empty text node
                            // (WebKit cursor placement requires a text node, not just <br>)
                            const div = document.createElement("div");
                            const emptyTextNode = document.createTextNode("\u200B"); // ZWSP ensures valid cursor
                            div.appendChild(emptyTextNode);
                            div.appendChild(document.createElement("br"));

                            if (olWillBeEmpty) {
                                container.replaceChild(div, ol);
                            } else {
                                container.insertBefore(div, ol.nextSibling);
                            }

                            // Refocus host (focus may drift during DOM surgery)
                            host.focus({ preventScroll: true });

                            // Place caret inside the emptyTextNode (not on div element)
                            const newRange = document.createRange();
                            newRange.setStart(emptyTextNode, 1); // after ZWSP, at end of empty text
                            newRange.collapse(true);
                            sel.removeAllRanges();
                            sel.addRange(newRange);

                            emit();

                            // Fallback: after React re-render, if selection drifted away from our div, re-assert
                            requestAnimationFrame(() => {
                                const host2 = hostRef.current;
                                if (!host2 || !div.contains(document.activeElement)) return;
                                const sel2 = window.getSelection();
                                if (!sel2 || sel2.rangeCount === 0) return;
                                const cur = sel2.getRangeAt(0);
                                if (div.contains(cur.startContainer)) return; // good, cursor is in div

                                // Otherwise force it back
                                const r2 = document.createRange();
                                r2.setStart(emptyTextNode, 1);
                                r2.collapse(true);
                                sel2.removeAllRanges();
                                sel2.addRange(r2);
                                syncSelectionFromDom();
                            });

                            return;
                        }
                    }
                }
            }

            // Actions when ALL pages are selected (Ctrl+A)
            if (allPagesSelectedGlobal) {
                if (isMod && keyLower === "c") {
                    e.preventDefault();
                    e.stopPropagation();
                    void navigator.clipboard?.writeText(getFullDocumentText());
                    return;
                }
                if (isMod && keyLower === "x") {
                    e.preventDefault();
                    e.stopPropagation();
                    void navigator.clipboard?.writeText(getFullDocumentText());
                    clearAllDocumentPages();
                    return;
                }
                if (e.key === "Backspace" || e.key === "Delete") {
                    e.preventDefault();
                    e.stopPropagation();
                    clearAllDocumentPages();
                    return;
                }
                if (
                    e.key === "Escape" ||
                    e.key === "ArrowLeft" ||
                    e.key === "ArrowRight" ||
                    e.key === "ArrowUp" ||
                    e.key === "ArrowDown"
                ) {
                    setAllPagesSelected(false);
                    if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                    }
                    return;
                }
                if (!isMod && e.key.length === 1) {
                    clearAllDocumentPages();
                    return;
                }
            }

            if (isMod && keyLower === "a") {
                e.preventDefault();
                e.stopPropagation();
                if (e.shiftKey) {
                    // Ctrl+Shift+A: select current page only
                    setAllPagesSelected(false);
                    const range = document.createRange();
                    range.selectNodeContents(host);
                    const sel = window.getSelection();
                    sel?.removeAllRanges();
                    sel?.addRange(range);
                    syncSelectionFromDom();
                } else {
                    // Ctrl+A: select ALL pages
                    setAllPagesSelected(true);
                }
                return;
            }

            if (isMod && ((keyLower === "b" || e.code === "KeyB") || (keyLower === "i" || e.code === "KeyI") || (keyLower === "u" || e.code === "KeyU"))) {
                e.preventDefault();
                e.stopPropagation();
                const cmd =
                (keyLower === "b" || e.code === "KeyB") ? "bold" : (keyLower === "i" || e.code === "KeyI") ? "italic" : "underline";
                const sel = window.getSelection();
                if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
                    applyFormat(cmd);
                    host.dispatchEvent(new Event("harfsaz-format", { bubbles: true }));
                    syncSelectionFromDom();
                } else {
                    const docStore = useDoc.getState();
                    const activePageId = docStore.activePageId;
                    if (getSelectedMarkerList()) {
                    if (cmd === "bold") updateSelectedMarkerList({ toggleBold: true });
                    else if (cmd === "italic") updateSelectedMarkerList({ toggleItalic: true });
                    else if (cmd === "underline") updateSelectedMarkerList({ toggleUnderline: true });
                    return;
                }
                const frame = docStore.pages
                    .find((p) => p.id === activePageId)
                    ?.frames.find((f) => f.id === frameId);
                    if (frame) {
                        docStore.updateFrame(activePageId, frameId, {
                            [cmd]: !frame[cmd],
                        });
                    }
                }
                return;
            }

            // MS Word-style alignment shortcuts (works in both us & pk layouts)
            if (isMod && !e.shiftKey && !e.altKey && (keyLower === "r" || e.code === "KeyR" || keyLower === "l" || e.code === "KeyL")) {
                e.preventDefault();
                e.stopPropagation();
                const align = (keyLower === "r" || e.code === "KeyR") ? "right" : "left";
                const docStore = useDoc.getState();
                const pageId = docStore.pages.find((pg) => pg.frames.some((fr) => fr.id === frameId))?.id;
                if (allPagesSelectedGlobal) {
                    for (const pg of docStore.pages) {
                        for (const fr of pg.frames) {
                            if (!fr.kind || fr.kind === "text") {
                                docStore.updateFrame(pg.id, fr.id, { align });
                            }
                        }
                    }
                } else if (pageId) {
                    docStore.updateFrame(pageId, frameId, { align });
                }
                return;
            }

            if (isMod && (keyLower === "z" || e.code === "KeyZ")) {
                e.preventDefault();
                e.stopPropagation();
                if (e.shiftKey) useDoc.getState().redo();
                else useDoc.getState().undo();
                return;
            }

            if (isMod && (keyLower === "y" || e.code === "KeyY")) {
                e.preventDefault();
                e.stopPropagation();
                useDoc.getState().redo();
            }
        };

        window.addEventListener("keydown", onGlobalKeyDown, { capture: true });
        return () =>
        window.removeEventListener("keydown", onGlobalKeyDown, { capture: true });
    }, [readOnly, frameId, emit, syncSelectionFromDom]);

    useEffect(() => {
        if (!isFocused || readOnly) {
            setCaretVisible(false);
            return;
        }
        setCaretVisible(true);
        const timer = setInterval(() => setCaretVisible((v) => !v), 530);
        return () => clearInterval(timer);
    }, [isFocused, readOnly, selectionRange]);

    // Main Canvas Draw Loop
    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas || size.width <= 0 || size.height <= 0) return;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.round(size.width * dpr);
        canvas.height = Math.round(size.height * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, size.width, size.height);

        const paddingX = 8;
        const stylePaddingTop =
        typeof style.paddingTop === "number"
        ? style.paddingTop
        : parseFloat(String(style.paddingTop || 6)) || 6;
        const styleMarginTop =
        typeof style.marginTop === "number"
        ? style.marginTop
        : parseFloat(String(style.marginTop || 0)) || 0;

        // Derive ascender offset from font metrics when available so Write & Preview align identically
        const sampleGlyph = shapedState.runGlyphsPerPara
        .flat()
        .flat()
        .find((g) => g.units_per_em > 0);
        const ascenderPx = sampleGlyph
        ? (sampleGlyph.ascender / sampleGlyph.units_per_em) * baseFontSize
        : baseFontSize * 0.9;

        const maxLineWidth = Math.max(20, size.width - paddingX * 2);
        const rightEdgeX = size.width - paddingX;
        const effectiveLineHeight = Math.max(lineHeightMult, 1.05) * baseFontSize;

        const lc = layoutCacheRef.current;
        let allLines: VisualLine[];
        if (
            lc.state === shapedState &&
            lc.width === size.width &&
            lc.fontSize === baseFontSize &&
            lc.lh === effectiveLineHeight &&
            lc.pt === stylePaddingTop &&
            lc.mt === styleMarginTop
        ) {
            allLines = lc.lines;
        } else {
            allLines = [];
            let currentBaselineY = Math.max(
                baseFontSize * 0.85,
                stylePaddingTop + styleMarginTop + ascenderPx
            );

            shapedState.paragraphs.forEach((para, idx) => {
                const runGlyphs = shapedState.runGlyphsPerPara[idx] ?? [];
                const wrapped = wrapParagraphRuns(
                    para,
                    runGlyphs,
                    baseCharStyle,
                    paddingX,
                    maxLineWidth,
                    rightEdgeX,
                    currentBaselineY,
                    effectiveLineHeight
                );
                allLines.push(...wrapped);
                for (const wl of wrapped) {
                    const lineMaxFs = wl.glyphs.reduce(
                        (mx, g) => Math.max(mx, g.style.fontSize),
                        para.effectiveFontSize || baseFontSize
                    );
                    wl.baselineY = currentBaselineY;
                    currentBaselineY += Math.max(lineHeightMult, 1.05) * lineMaxFs;
                }
            });

            layoutCacheRef.current = {
                state: shapedState,
                width: size.width,
                fontSize: baseFontSize,
                lh: effectiveLineHeight,
                pt: stylePaddingTop,
                mt: styleMarginTop,
                lines: allLines,
            };
        }

        visualLinesRef.current = allLines;

        // Instant zero-Rust auto-pagination: split at first line passing canvas height
        if (!readOnly && onOverflow && allLines.length > 1) {
            const overflowLine = allLines.find(
                (l, i) => i > 0 && l.baselineY + baseFontSize * 0.45 > size.height
            );
            if (overflowLine) {
                const fullText = shapedState.paragraphs.map((p) => p.text).join("\n");
                const splitAt = Math.max(0, Math.min(overflowLine.startGlobal, fullText.length));
                const keepText = fullText.slice(0, splitAt).trimEnd();
                const overflowText = fullText.slice(splitAt).trimStart();
                const oKey = `${splitAt}:${fullText.length}:${baseFontSize}:${size.height}`;
                if (keepText && overflowText && oKey !== lastOverflowKeyRef.current) {
                    lastOverflowKeyRef.current = oKey;
                    if (overflowTimerRef.current !== null) {
                        window.clearTimeout(overflowTimerRef.current);
                    }
                    overflowTimerRef.current = window.setTimeout(() => {
                        overflowTimerRef.current = null;
                        onOverflow(keepText, overflowText);
                    }, 120);
                }
            } else {
                lastOverflowKeyRef.current = "";
                if (overflowTimerRef.current !== null) {
                    window.clearTimeout(overflowTimerRef.current);
                    overflowTimerRef.current = null;
                }
            }
        }
        // Justify/Kashida: invoke AFTER visualLinesRef is fresh (avoids timing bug
        // where a separate useEffect ran before the draw effect updated the ref).
        // Legacy auto-kashida IPC removed — manual real-time Kashida lives in ParagraphBar.tsx
        const { from, to, head, empty } = selectionRange;

        // Pass A: Selection highlight + Canvas DOMRect for SelectionMenu
        let nextDomRect: DOMRect | null = null;
        if (allPagesSelected || !empty) {
            let minX = Infinity;
            let maxX = -Infinity;
            let minY = Infinity;
            let maxY = -Infinity;

            ctx.fillStyle = isFocused
            ? "rgba(37, 99, 235, 0.25)"
            : "rgba(107, 114, 128, 0.2)";

            for (const line of allLines) {
                let penX = line.startX;
                for (const g of line.glyphs) {
                    if (allPagesSelected || (g.globalPos >= from && g.globalPos < to)) {
                        const topY = line.baselineY - g.style.fontSize * 0.9;
                        const boxH = g.style.fontSize * 1.4;
                        ctx.fillRect(penX, topY, g.advancePx, boxH);

                        minX = Math.min(minX, penX);
                        maxX = Math.max(maxX, penX + g.advancePx);
                        minY = Math.min(minY, topY);
                        maxY = Math.max(maxY, topY + boxH);
                    }
                    penX += g.advancePx;
                }
            }

            if (minX < Infinity) {
                const cRect = canvas.getBoundingClientRect();
                const scaleX = cRect.width > 0 ? cRect.width / size.width : 1;
                const scaleY = cRect.height > 0 ? cRect.height / size.height : 1;
                nextDomRect = new DOMRect(
                    cRect.left + minX * scaleX,
                    cRect.top + minY * scaleY,
                    Math.max(1, (maxX - minX) * scaleX),
                    Math.max(1, (maxY - minY) * scaleY)
                );
            }
        }
        canvasSelectionRectRef.current = nextDomRect;

        markerHitboxesRef.current = [];
        // Pass B: Draw list markers + shaped glyphs (including Kashida display override if active)
        for (const line of allLines) {
            if (line.lineIndexInPara === 0 && line.listDepth > 0 && line.listMarker) {
                const indentPx = line.listDepth * (baseFontSize * 1.1);
                ctx.save();
                ctx.fillStyle = baseCharStyle.color;
                const mEl = line.listEl;
                const mBoldAttr = mEl?.getAttribute("data-marker-bold");
                const markerBold = mBoldAttr != null
                    ? mBoldAttr === "1"
                    : baseCharStyle.bold || (line.glyphs.length > 0 && line.glyphs.every((g) => g.style.bold));
                const markerItalic = mEl?.getAttribute("data-marker-italic") === "1";
                const markerUnderline = mEl?.getAttribute("data-marker-underline") === "1";
                const markerColor = mEl?.getAttribute("data-marker-color") || baseCharStyle.color;
                const mFsAttr = parseFloat(mEl?.getAttribute("data-marker-font-size") || "");
                const markerBaseFs =
                    line.glyphs.reduce((mx, g) => Math.max(mx, g.style?.fontSize || 0), 0) ||
                    baseFontSize;
                const finalMarkerFs = Number.isFinite(mFsAttr) && mFsAttr >= 8
                    ? mFsAttr
                    : Math.round(markerBaseFs * (line.listMarker.match(/^[0-9]/) ? 0.78 : 0.92));
                ctx.fillStyle = markerColor;
                ctx.font = `${markerItalic ? "italic " : ""}${markerBold ? "bold " : ""}${finalMarkerFs}px sans-serif`;
                ctx.textAlign = line.dir === "rtl" ? "left" : "right";
                const markerX =
                line.dir === "rtl"
                ? rightEdgeX - indentPx + baseFontSize * 0.35
                : paddingX + indentPx - baseFontSize * 0.35;
                const mw = Math.max(16, ctx.measureText(line.listMarker).width + 6);
                const boxX = line.dir === "rtl" ? markerX - 3 : markerX - mw + 3;
                const boxY = line.baselineY - finalMarkerFs * 0.95;
                const boxH = finalMarkerFs * 1.2;
                if (mEl) {
                    markerHitboxesRef.current.push({ x: boxX, y: boxY, w: mw, h: boxH, listEl: mEl });
                    if (getSelectedMarkerList() === mEl) {
                        ctx.save();
                        ctx.fillStyle = "rgba(37, 99, 235, 0.25)";
                        ctx.fillRect(boxX, boxY, mw, boxH);
                        ctx.restore();
                    }
                }
                ctx.fillText(line.listMarker, markerX, line.baselineY);
                if (markerUnderline) {
                    const uw = ctx.measureText(line.listMarker).width;
                    const ux = line.dir === "rtl" ? markerX : markerX - uw;
                    ctx.save();
                    ctx.strokeStyle = markerColor;
                    ctx.lineWidth = Math.max(1, finalMarkerFs / 16);
                    ctx.beginPath();
                    ctx.moveTo(ux, line.baselineY + Math.max(1.5, finalMarkerFs * 0.1));
                    ctx.lineTo(ux + uw, line.baselineY + Math.max(1.5, finalMarkerFs * 0.1));
                    ctx.stroke();
                    ctx.restore();
                }
                ctx.restore();
            }

            let penX = line.startX;
            for (const g of line.glyphs) {
                ctx.fillStyle = g.style.color;
                ctx.strokeStyle = g.style.color;

                if (g.path_d && g.path_d.length > 0) {
                    const drawX = penX + g.x_offset * g.scale;
                    const drawY = line.baselineY - g.y_offset * g.scale;
                    const path = getPath2D(g.path_d);

                    ctx.save();
                    ctx.translate(drawX, drawY);
                    ctx.scale(g.scale, -g.scale);

                    if (g.style.italic) {
                        ctx.transform(1, 0, 0.2, 1, 0, 0);
                    }
                    if (g.style.bold) {
                        ctx.lineWidth = 0.65 / g.scale;
                        ctx.lineJoin = "round";
                        ctx.stroke(path);
                    }

                    ctx.fill(path);
                    ctx.restore();
                }

                if (g.style.underline) {
                    ctx.lineWidth = Math.max(1, g.style.fontSize * 0.05);
                    ctx.beginPath();
                    ctx.moveTo(penX, line.baselineY + g.style.fontSize * 0.25);
                    ctx.lineTo(
                        penX + g.advancePx,
                        line.baselineY + g.style.fontSize * 0.25
                    );
                    ctx.stroke();
                }

                penX += g.advancePx;
            }
        }

        // Pass C: Blinking caret
        if (!readOnly && isFocused && caretVisible && empty && !allPagesSelected && allLines.length > 0) {
            let targetLine = allLines[allLines.length - 1];
            for (const line of allLines) {
                // Strict-interior match: at boundary head=line2.startGlobal, line1 must not match
                if (head >= line.startGlobal && head < line.endGlobal) {
                    targetLine = line;
                    break;
                }
                // Allow head === endGlobal ONLY on last line of paragraph (text end)
                if (
                    line.isLastLineOfPara &&
                    head >= line.startGlobal &&
                    head <= line.endGlobal
                ) {
                    targetLine = line;
                    break;
                }
            }
            let caretX = targetLine.startX;
            for (const g of targetLine.glyphs) {
                const shouldAdvance =
                g.runDir === "rtl" ? g.globalPos >= head : g.globalPos < head;
                if (shouldAdvance) caretX += g.advancePx;
            }

            let cursorFontSize = baseFontSize;
            for (const para of shapedState.paragraphs) {
                if (head >= para.globalStart && head <= para.globalEnd) {
                    cursorFontSize = para.effectiveFontSize ?? baseFontSize;
                    break;
                }
            }

            ctx.strokeStyle = "#2563eb";
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(caretX, targetLine.baselineY - cursorFontSize * 0.85);
            ctx.lineTo(caretX, targetLine.baselineY + cursorFontSize * 0.45);
            ctx.stroke();
        }
    }, [
        shapedState,
        kashida,
        allPagesSelected,
        selectionRange,
        isFocused,
        caretVisible,
        readOnly,
        size,
        baseFontSize,
        lineHeightMult,
        style.paddingTop,
        style.marginTop,
    ]);

    const hitTestCanvas = useCallback(
        (clientX: number, clientY: number): number => {
            const canvas = canvasRef.current;
            const lines = visualLinesRef.current;
            if (!canvas || lines.length === 0) return 0;

            const rect = canvas.getBoundingClientRect();
            const scaleX = rect.width > 0 ? rect.width / size.width : 1;
            const scaleY = rect.height > 0 ? rect.height / size.height : 1;
            const clickX = (clientX - rect.left) / scaleX;
            const clickY = (clientY - rect.top) / scaleY;

            let closestLine = lines[0];
            let minDistY = Infinity;
            for (const line of lines) {
                const distY = Math.abs(
                    clickY - (line.baselineY - baseFontSize * 0.25)
                );
                if (distY < minDistY) {
                    minDistY = distY;
                    closestLine = line;
                }
            }

            let targetGlobal =
            closestLine.dir === "rtl"
            ? closestLine.endGlobal
            : closestLine.startGlobal;
            let bestDistX = Math.abs(clickX - closestLine.startX);

            let penX = closestLine.startX;
            for (const g of closestLine.glyphs) {
                const edgeX = penX + g.advancePx;
                const dist = Math.abs(clickX - edgeX);
                if (dist < bestDistX) {
                    bestDistX = dist;
                    targetGlobal = g.runDir === "rtl" ? g.globalPos : g.globalPos + 1;
                }
                penX = edgeX;
            }

            return targetGlobal;
        },
        [baseFontSize, size.width, size.height]
    );

    const setDomSelectionOffsets = useCallback(
        (anchorGlobal: number, focusGlobal: number) => {
            const el = hostRef.current;
            if (!el) return;
            const sel = window.getSelection();
            if (!sel) return;

            const a = globalOffsetToDomPoint(
                el,
                anchorGlobal,
                shapedState.segments,
                shapedState.paragraphs
            );
            const f = globalOffsetToDomPoint(
                el,
                focusGlobal,
                shapedState.segments,
                shapedState.paragraphs
            );

            if (typeof sel.setBaseAndExtent === "function") {
                sel.setBaseAndExtent(a.node, a.offset, f.node, f.offset);
            } else {
                const range = document.createRange();
                const [start, end] = anchorGlobal <= focusGlobal ? [a, f] : [f, a];
                range.setStart(start.node, start.offset);
                range.setEnd(end.node, end.offset);
                sel.removeAllRanges();
                sel.addRange(range);
            }
            syncSelectionFromDom();
        },
        [shapedState.segments, shapedState.paragraphs, syncSelectionFromDom]
    );

    useEffect(() => {
        const onMove = (e: MouseEvent) => {
            if (!isDraggingRef.current) return;
            // Smooth auto-scroll when dragging near top/bottom of the document viewport
            const scroller = canvasRef.current?.closest(".canvas-workspace") as HTMLElement | null;
            if (scroller) {
                const sr = scroller.getBoundingClientRect();
                const edge = 60;
                if (e.clientY < sr.top + edge) {
                    const strength = Math.min(1, (sr.top + edge - e.clientY) / edge);
                    scroller.scrollTop -= Math.ceil(18 * strength);
                } else if (e.clientY > sr.bottom - edge) {
                    const strength = Math.min(1, (e.clientY - (sr.bottom - edge)) / edge);
                    scroller.scrollTop += Math.ceil(18 * strength);
                }
            }
            const headGlobal = hitTestCanvas(e.clientX, e.clientY);
            setDomSelectionOffsets(dragAnchorGlobalRef.current, headGlobal);
        };
        const onUp = () => {
            isDraggingRef.current = false;
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
        return () => {
            window.removeEventListener("mousemove", onMove);
            window.removeEventListener("mouseup", onUp);
        };
    }, [hitTestCanvas, setDomSelectionOffsets]);

    const handleCanvasMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
        if (readOnly || e.button === 2) return;
        e.preventDefault();
        const host = hostRef.current;
        host?.focus({ preventScroll: true });

        setAllPagesSelected(false);

        // Triple-click: select current visual line
        if (e.detail >= 3) {
            isDraggingRef.current = false;
            const canvas = canvasRef.current;
            const lines = visualLinesRef.current;
            if (canvas && lines.length > 0) {
                const rect = canvas.getBoundingClientRect();
                const scaleY = rect.height > 0 ? rect.height / size.height : 1;
                const clickY = (e.clientY - rect.top) / scaleY;
                let closestLine = lines[0];
                let minDistY = Infinity;
                for (const line of lines) {
                    const distY = Math.abs(clickY - (line.baselineY - baseFontSize * 0.25));
                    if (distY < minDistY) {
                        minDistY = distY;
                        closestLine = line;
                    }
                }
                setDomSelectionOffsets(closestLine.startGlobal, closestLine.endGlobal);
            }
            return;
        }

        const clickedGlobal = hitTestCanvas(e.clientX, e.clientY);

        // Double-click on bullet/number marker: select entire list's markers (MS Word-style)
        if (e.detail === 2) {
            const c = canvasRef.current;
            if (c && markerHitboxesRef.current.length > 0) {
                const r = c.getBoundingClientRect();
                const sx = r.width > 0 ? r.width / size.width : 1;
                const sy = r.height > 0 ? r.height / size.height : 1;
                const cx = (e.clientX - r.left) / sx;
                const cy = (e.clientY - r.top) / sy;
                const hit = markerHitboxesRef.current.find(
                    (b) => cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h
                );
                if (hit) {
                    e.preventDefault();
                    selectedMarkerListEl = hit.listEl;
                    notifyMarkerListeners();
                    return;
                }
            }
        }
        if (selectedMarkerListEl) clearSelectedMarkerList();

        // Double-click: select word under cursor
        if (e.detail === 2) {
            isDraggingRef.current = false;
            const fullText = shapedState.paragraphs.map((p) => p.text).join("\n");
            let start = Math.max(0, Math.min(clickedGlobal, fullText.length));
            let end = start;
            while (start > 0 && !/\s/.test(fullText[start - 1])) start--;
            while (end < fullText.length && !/\s/.test(fullText[end])) end++;
            if (start < end) {
                setDomSelectionOffsets(start, end);
            } else {
                setDomSelectionOffsets(clickedGlobal, clickedGlobal);
            }
            return;
        }

        const anchorGlobal = e.shiftKey ? selectionRange.from : clickedGlobal;
        isDraggingRef.current = true;
        dragAnchorGlobalRef.current = anchorGlobal;
        setDomSelectionOffsets(anchorGlobal, clickedGlobal);
    };

    const handleCanvasContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
        if (readOnly) return;
        e.preventDefault();
        const host = hostRef.current;
        if (!host) return;
        host.focus({ preventScroll: true });

        if (selectionRange.empty) {
            const pos = hitTestCanvas(e.clientX, e.clientY);
            const text = host.innerText;
            let start = pos;
            let end = pos;
            while (start > 0 && !/\s/.test(text[start - 1])) start--;
            while (end < text.length && !/\s/.test(text[end])) end++;
            if (start < end) {
                setDomSelectionOffsets(start, end);
            }
        }

        host.dispatchEvent(
            new MouseEvent("contextmenu", {
                bubbles: true,
                cancelable: true,
                clientX: e.clientX,
                clientY: e.clientY,
            })
        );
    };

    return (
        <div
        ref={wrapperRef}
        style={{
            position: "relative",
            width: "100%",
            height: "100%",
            overflow: "hidden",
        }}
        >
        <div
        ref={hostRef}
        className="text-frame-edit"
        data-frame-id={frameId}
        contentEditable={!readOnly}
        role={readOnly ? undefined : "textbox"}
        aria-label={readOnly ? undefined : "Document text"}
        aria-multiline={readOnly ? undefined : true}
        suppressContentEditableWarning
        dir={dir}
        lang={lang}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        // @ts-expect-error WebKit attribute
        autocorrect="off"
        style={{
            ...style,
            position: "absolute",
            inset: 0,
            opacity: 0,
            pointerEvents: "none",
            color: "transparent",
            caretColor: "transparent",
            userSelect: "text",
            overflow: "hidden",
        }}
        onInput={emit}
        onKeyUp={syncSelectionFromDom}
        onFocus={() => {
            setIsFocused(true);
            syncSelectionFromDom();
        }}
        onBlur={() => setIsFocused(false)}
        />

        <canvas
        ref={canvasRef}
        onMouseDown={handleCanvasMouseDown}
        onContextMenu={handleCanvasContextMenu}
        style={{
            position: "relative",
            width: "100%",
            height: "100%",
            display: "block",
            pointerEvents: readOnly ? "none" : "auto",
            cursor: readOnly ? "default" : "text",
            userSelect: "none",
            WebkitUserSelect: "none",
        }}
        />
        </div>
    );
}
