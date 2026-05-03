// =========================================================================
// tools/text.ts — Text tool: placement, live preview, commit
//   Enhanced with: multi-line, underline, strikethrough, alignment,
//   letter spacing, shadow, and text outline.
// =========================================================================

import * as S from '../state.js';
import { canvas, getColor1, getOpacity } from '../dom.js';
import { saveSnapshot } from '../history.js';
import { markLayerFullyDirty } from '../renderer.js';

interface TextState { x: number; y: number; text: string; }

export let textState:        TextState | null = null;
export let fontBold:         boolean = false;
export let fontItalic:       boolean = false;
export let fontUnderline:    boolean = false;
export let fontStrikethrough:boolean = false;
export let textAlign:        CanvasTextAlign = 'center';
export let letterSpacing:    number = 0;   // px
export let shadowEnabled:    boolean = false;
export let shadowColor:      string  = '#000000';
export let shadowBlur:       number  = 4;
export let shadowOffsetX:    number  = 2;
export let shadowOffsetY:    number  = 2;
export let outlineEnabled:   boolean = false;
export let outlineColor:     string  = '#000000';
export let outlineWidth:     number  = 2;

// Module-level scratch context for text measurement — allocated once,
// reused on every keystroke instead of creating a new canvas each time.
const _measureCtx: CanvasRenderingContext2D =
  document.createElement('canvas').getContext('2d')!;

// ── Helpers ───────────────────────────────────────────────────────────────
function getFontSize(): number {
  return parseInt((document.getElementById('font-size') as HTMLInputElement | null)?.value ?? '32', 10);
}

// ── Font ──────────────────────────────────────────────────────────────────
export function getFontString(): string {
  const family = (document.getElementById('font-family') as HTMLSelectElement | null)?.value ?? 'Arial';
  const size   = getFontSize();
  return `${fontItalic ? 'italic ' : ''}${fontBold ? 'bold ' : ''}${size}px "${family}"`;
}

/** Apply shared text properties to any 2D context before drawing. */
function applyTextProps(ctx: CanvasRenderingContext2D): void {
  ctx.font        = getFontString();
  ctx.fillStyle   = getColor1();
  ctx.globalAlpha = getOpacity();
  ctx.globalCompositeOperation = S.blendMode as GlobalCompositeOperation;
  ctx.textAlign   = textAlign;
  // letterSpacing is supported in modern browsers (Chrome 94+, Firefox 95+)
  (ctx as any).letterSpacing = `${letterSpacing}px`;
  if (shadowEnabled) {
    ctx.shadowColor   = shadowColor;
    ctx.shadowBlur    = shadowBlur;
    ctx.shadowOffsetX = shadowOffsetX;
    ctx.shadowOffsetY = shadowOffsetY;
  } else {
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur  = 0;
  }
}

function clearShadow(ctx: CanvasRenderingContext2D): void {
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur  = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
}

/** Measure the widest line in a multi-line string. */
function measureWidth(ctx: CanvasRenderingContext2D, text: string): number {
  return text.split('\n').reduce((max, line) => Math.max(max, ctx.measureText(line).width), 0);
}

/** Draw multi-line text (fill + optional outline) with underline / strikethrough. */
function drawFullText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  baseY: number,
  fontSize: number,
  preview: boolean
): void {
  const lines      = text.split('\n');
  const lineHeight = fontSize * 1.2;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const ly   = baseY + i * lineHeight;

    // ── Outline (stroke text) ────────────────────────────────────────────
    if (outlineEnabled && outlineWidth > 0) {
      clearShadow(ctx);  // don't blur the outline
      ctx.save();
      ctx.strokeStyle = outlineColor;
      ctx.lineWidth   = outlineWidth * 2;
      ctx.lineJoin    = 'round';
      ctx.globalAlpha = getOpacity();
      ctx.strokeText(line, x, ly);
      ctx.restore();
    }

    // ── Fill text ────────────────────────────────────────────────────────
    if (shadowEnabled) {
      ctx.shadowColor   = shadowColor;
      ctx.shadowBlur    = shadowBlur;
      ctx.shadowOffsetX = shadowOffsetX;
      ctx.shadowOffsetY = shadowOffsetY;
    }
    ctx.fillText(line, x, ly);
    clearShadow(ctx);

    const lineW = ctx.measureText(line).width;
    const lx    = alignedX(x, lineW);

    // ── Underline ────────────────────────────────────────────────────────
    if (fontUnderline) {
      const uy = ly + fontSize * 0.12;
      ctx.save();
      ctx.strokeStyle = getColor1();
      ctx.lineWidth   = Math.max(1, fontSize / 16);
      ctx.globalAlpha = getOpacity();
      ctx.beginPath();
      ctx.moveTo(lx, uy);
      ctx.lineTo(lx + lineW, uy);
      ctx.stroke();
      ctx.restore();
    }

    // ── Strikethrough ────────────────────────────────────────────────────
    if (fontStrikethrough) {
      const sy = ly - fontSize * 0.32;
      ctx.save();
      ctx.strokeStyle = getColor1();
      ctx.lineWidth   = Math.max(1, fontSize / 16);
      ctx.globalAlpha = getOpacity();
      ctx.beginPath();
      ctx.moveTo(lx, sy);
      ctx.lineTo(lx + lineW, sy);
      ctx.stroke();
      ctx.restore();
    }
  }
}

/** For underline/strikethrough we always need the left edge of the line. */
function alignedX(anchorX: number, lineW: number): number {
  if (textAlign === 'center') return anchorX - lineW / 2;
  if (textAlign === 'right')  return anchorX - lineW;
  return anchorX;
}

// ── Toggle helpers ─────────────────────────────────────────────────────────
export function toggleFontStyle(s: 'bold' | 'italic' | 'underline' | 'strikethrough'): void {
  if (s === 'bold')          { fontBold          = !fontBold;          document.getElementById('btn-bold')?.classList.toggle('active', fontBold); }
  if (s === 'italic')        { fontItalic        = !fontItalic;        document.getElementById('btn-italic')?.classList.toggle('active', fontItalic); }
  if (s === 'underline')     { fontUnderline     = !fontUnderline;     document.getElementById('btn-underline')?.classList.toggle('active', fontUnderline); }
  if (s === 'strikethrough') { fontStrikethrough = !fontStrikethrough; document.getElementById('btn-strikethrough')?.classList.toggle('active', fontStrikethrough); }
  S.setNeedsRedraw(true);
}

export function setTextAlign(a: CanvasTextAlign): void {
  textAlign = a;
  document.querySelectorAll<HTMLButtonElement>('.btn-align').forEach(b => b.classList.remove('active'));
  document.getElementById(`btn-align-${a}`)?.classList.add('active');
  S.setNeedsRedraw(true);
}

export function setLetterSpacing(v: number): void {
  letterSpacing = v;
  S.setNeedsRedraw(true);
}

export function setShadowEnabled(v: boolean): void {
  shadowEnabled = v;
  const panel = document.getElementById('shadow-controls');
  if (panel) panel.style.display = v ? 'flex' : 'none';
  document.getElementById('btn-shadow')?.classList.toggle('active', v);
  S.setNeedsRedraw(true);
}
export function setShadowColor(v: string):  void { shadowColor   = v; S.setNeedsRedraw(true); }
export function setShadowBlur(v: number):   void { shadowBlur    = v; S.setNeedsRedraw(true); }
export function setShadowOffsetX(v: number):void { shadowOffsetX = v; S.setNeedsRedraw(true); }
export function setShadowOffsetY(v: number):void { shadowOffsetY = v; S.setNeedsRedraw(true); }

export function setOutlineEnabled(v: boolean): void {
  outlineEnabled = v;
  const panel = document.getElementById('outline-controls');
  if (panel) panel.style.display = v ? 'flex' : 'none';
  document.getElementById('btn-outline')?.classList.toggle('active', v);
  S.setNeedsRedraw(true);
}
export function setOutlineColor(v: string): void { outlineColor = v; S.setNeedsRedraw(true); }
export function setOutlineWidth(v: number): void { outlineWidth = v; S.setNeedsRedraw(true); }

// ── Start / cancel ────────────────────────────────────────────────────────
export function startTextInput(x: number, y: number): void {
  textState = { x, y, text: '' };
  positionTextCursor();
  S.setNeedsRedraw(true);
}

export function cancelText(): void {
  textState = null;
  S.setNeedsRedraw(true);
}

// ── Newline (Enter key) ───────────────────────────────────────────────────
export function insertNewline(): void {
  if (!textState) return;
  textState.text += '\n';
  positionTextCursor();
  S.setNeedsRedraw(true);
}

// ── Backspace ─────────────────────────────────────────────────────────────
export function textBackspace(): void {
  if (!textState) return;
  // Remove last character (handles multi-byte via spread)
  const chars = [...textState.text];
  chars.pop();
  textState.text = chars.join('');
  positionTextCursor();
  S.setNeedsRedraw(true);
}

// ── Cursor ────────────────────────────────────────────────────────────────
export function positionTextCursor(): void {
  const cur = document.getElementById('text-cursor');
  if (!cur || !textState) return;
  const fontSize = getFontSize();
  _measureCtx.font = getFontString();
  // Position cursor after last character of last line
  const lines     = textState.text.split('\n');
  const lastLine  = lines[lines.length - 1];
  const lastLineW = _measureCtx.measureText(lastLine).width;
  const lineIndex = lines.length - 1;
  const lineHeight = fontSize * 1.2;

  const anchorX = textState.x;
  const cursorX = anchorX + (textAlign === 'center' ? lastLineW / 2 : textAlign === 'right' ? 0 : lastLineW);

  const canvasRect = canvas.getBoundingClientRect();
  const contRect   = document.getElementById('canvas-container')!.getBoundingClientRect();
  cur.style.left    = `${canvasRect.left - contRect.left + cursorX * S.scale + S.offsetX}px`;
  cur.style.top     = `${canvasRect.top  - contRect.top  + (textState.y - fontSize * 0.85 + lineIndex * lineHeight) * S.scale + S.offsetY}px`;
  cur.style.height  = `${fontSize * S.scale}px`;
  cur.style.display = 'block';
}

// ── Preview ───────────────────────────────────────────────────────────────
export function drawTextPreview(tc: CanvasRenderingContext2D): void {
  if (!textState) return;
  const fontSize   = getFontSize();
  const lines      = textState.text.split('\n');
  const lineHeight = fontSize * 1.2;

  tc.save();
  applyTextProps(tc);

  drawFullText(tc, textState.text, textState.x, textState.y, fontSize, true);

  // ── Cursor bar ───────────────────────────────────────────────────────
  if (S.cursorVisible) {
    const lastLine  = lines[lines.length - 1];
    const lastW     = tc.measureText(lastLine).width;
    const lineIndex = lines.length - 1;
    const curY      = textState.y + lineIndex * lineHeight;

    let cursorAnchorX = textState.x;
    if (textAlign === 'center') cursorAnchorX += lastW / 2;
    else if (textAlign === 'right') cursorAnchorX += 0;
    else cursorAnchorX += lastW;

    const cx = cursorAnchorX + 1 / S.scale;
    tc.strokeStyle = getColor1();
    tc.lineWidth   = Math.max(0.5, 1.5 / S.scale);
    tc.lineCap     = 'round';
    tc.beginPath();
    tc.moveTo(cx, curY - fontSize * 0.85);
    tc.lineTo(cx, curY + fontSize * 0.15);
    tc.stroke();
  }

  // ── Baseline guide underline ─────────────────────────────────────────
  const maxW   = measureWidth(tc, textState.text);
  const lineY  = textState.y + (lines.length - 1) * lineHeight + fontSize * 0.12;
  const guideX = textState.x - (textAlign === 'center' ? maxW / 2 : textAlign === 'right' ? maxW : 0);
  tc.strokeStyle = getColor1();
  tc.globalAlpha = 0.25;
  tc.setLineDash([4 / S.scale, 4 / S.scale]);
  tc.beginPath();
  tc.moveTo(guideX, lineY);
  tc.lineTo(guideX + Math.max(maxW + 60 / S.scale, 80 / S.scale), lineY);
  tc.stroke();
  tc.setLineDash([]);

  tc.restore();
}

// ── Commit ────────────────────────────────────────────────────────────────
export function commitText(): void {
  if (!textState || !textState.text.trim()) { cancelText(); return; }
  const offctx = S.getOffctx();
  const font   = getFontString();
  offctx.save();
  applyTextProps(offctx);
  drawFullText(offctx, textState.text, textState.x, textState.y, getFontSize(), false);
  offctx.restore();

  markLayerFullyDirty(S.layers[S.activeLayerIdx].id);

  saveSnapshot({
    type: 'text', layerIdx: S.activeLayerIdx,
    text: textState.text, x: textState.x, y: textState.y,
    font, color: getColor1(), opacity: getOpacity(), blendMode: S.blendMode,
  });

  cancelText();
  S.setNeedsRedraw(true);
}
