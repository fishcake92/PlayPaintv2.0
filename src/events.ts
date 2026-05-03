// =========================================================================
// events.ts — Mouse, touch, keyboard, wheel, slider, and modal listeners
//
// PHASE 2 CHANGES vs original:
//   - mousemove uses getCoalescedEvents() for high-frequency input
//   - mousedown casts to PointerEvent for real stylus pressure
//   - markLayerDirty() called after every brush stroke point
// =========================================================================

import * as S from './state.js';
import { canvas, brushSizeSlider, brushSizeValEl, opacitySlider, opacityValEl,
         toleranceSlider, toleranceValEl, mousePosDisplay,
         getBrushSize, getOpacity, getColor1 } from './dom.js';
import { getMousePos, clampOffset, resetView, getStrokeBuffer, markLayerDirty, markLayerFullyDirty,
         zoomCanvas, fitToScreen } from './renderer.js';
import { setTool, changeFreeMode, toggleGradient, toggleFill, toggleGrid,
         clearLayer, exitMode, togglePanel,
         openSaveModal, closeSaveModal, doSave, updateSaveModalUI,
         openFilterModal, closeFilterModal,
         openCanvasModal, closeCanvasModal, applyCanvasPreset, applyCanvasCustom } from './toolbar.js';
import { undo, redo, saveSnapshot, rdpSimplify } from './history.js';
import { renderLayerList, addLayer, deleteLayer, duplicateLayer, mergeDown, moveLayerUp, moveLayerDown, flattenAll } from './layers.js';
import { applyFilter, addSwatch, loadPalette, togglePressure,
         floodFill, pickColor, getEffectiveBrushSize, getEffectiveOpacity } from './tools/paint.js';
import { toggleFontStyle, textState, startTextInput, commitText, cancelText, positionTextCursor, insertNewline, textBackspace, setTextAlign, setShadowEnabled, setShadowColor, setShadowBlur, setShadowOffsetX, setShadowOffsetY, setOutlineEnabled, setOutlineColor, setOutlineWidth, setLetterSpacing } from './tools/text.js';
import { cropToSelection, copySelection, clearSelection, deselect } from './tools/selection.js';
import { drawShape, buildFillStyle } from './tools/shapes.js';
import {
  bezierState, bzStart, bzEnd, bzCtrl, bzCtrl2,
  setBezierState, setBzStart, setBzEnd, setBzCtrl, setBzCtrl2,
  setBzMousePos, setBzDragTarget, bzDragTarget, bzHitTest,
  commitBezier, cancelBezier,
} from './tools/bezier.js';
import { selRect, selDrawing, selStart,
         setSelRect, setHasSelection, setSelDrawing, setSelStart } from './state.js';
import type { Point } from './types.js';

// ── Touch state ───────────────────────────────────────────────────────────
let touchStartDist  = 0, touchStartScale = 1;
let touch2PrevMidX  = 0, touch2PrevMidY  = 0;
let lastTapTime     = 0;
const DBL_TAP_MS    = 300;

function touchOffset(t: Touch): { offsetX: number; offsetY: number } {
  const r = canvas.getBoundingClientRect();
  return { offsetX: t.clientX - r.left, offsetY: t.clientY - r.top };
}
function offsetToPos(ox: number, oy: number): Point {
  return { x: (ox - S.offsetX) / S.scale, y: (oy - S.offsetY) / S.scale };
}

// ── Shared stroke commit ──────────────────────────────────────────────────
function commitStroke(): void {
  const { strokeCanvas, strokeCtx } = getStrokeBuffer();
  const offctx = S.getOffctx();
  if (S.tool === 'free') {
    offctx.globalAlpha              = getOpacity();
    offctx.globalCompositeOperation = (S.freeMode === 'eraser' ? 'destination-out' : S.blendMode) as GlobalCompositeOperation;
    offctx.drawImage(strokeCanvas, 0, 0);
    offctx.globalAlpha = 1; offctx.globalCompositeOperation = 'source-over';
    strokeCtx.clearRect(0, 0, S.canvasWidth, S.canvasHeight);

    // FIX (eraser flash): dirty tiles are uploaded and their sets cleared each
    // frame during the stroke, so by mouseup there is no outstanding dirty
    // region even though the CPU canvas has just been modified by the erase.
    // Mark the whole layer stale so the post-erase pixels are re-uploaded on
    // the very next frame, preventing the one-frame snap back to pre-erase state.
    const layerId = S.layers[S.activeLayerIdx]?.id;
    if (layerId != null) markLayerFullyDirty(layerId);

    const pts = S.freeMode === 'spray'
      ? [...S.strokePoints]
      : rdpSimplify(S.strokePoints, S.RDP_EPSILON);
    saveSnapshot({ type: 'free', layerIdx: S.activeLayerIdx, points: pts,
      color: getColor1(), size: getBrushSize(), mode: S.freeMode,
      opacity: getOpacity(), blendMode: S.blendMode });
    S.setStrokePoints([]);
  } else if (S.pendingPreview) {
    const p = S.pendingPreview;

    // Snapshot gradient BEFORE drawing (captures current UI state at commit time)
    const fillGradient = S.useGradient
      ? { type: S.gradientType, x1: p.x1, y1: p.y1, x2: p.x2, y2: p.y2,
          col1: getColor1(), col2: (document.getElementById('col2') as HTMLInputElement).value,
          angle: S.gradientAngle }
      : null;

    offctx.save();
    offctx.globalCompositeOperation = S.blendMode as GlobalCompositeOperation;
    offctx.strokeStyle = p.strokeStyle;
    offctx.lineWidth   = p.lineWidth;
    offctx.globalAlpha = p.alpha;
    if (fillGradient) {
      offctx.fillStyle = buildFillStyle(offctx, p.x1, p.y1, p.x2, p.y2) as string;
    } else {
      offctx.fillStyle = getColor1();
    }
    drawShape(offctx, p.tool, p.x1, p.y1, p.x2, p.y2, p.w, p.h);
    offctx.restore();

    saveSnapshot({ type: 'shape', layerIdx: S.activeLayerIdx,
      tool: p.tool, x1: p.x1, y1: p.y1, x2: p.x2, y2: p.y2,
      color: p.strokeStyle, fillColor: S.useGradient ? null : getColor1(),
      fillGradient, size: p.lineWidth, opacity: p.alpha,
      blendMode: S.blendMode, fillShapes: S.fillShapes });

    // Phase 2: mark layer dirty after shape commit
    const layerId = S.layers[S.activeLayerIdx]?.id;
    if (layerId != null) markLayerFullyDirty(layerId);
  }
  S.setPendingPreview(null);
}

// ── Shared pointer down ───────────────────────────────────────────────────
function handlePointerDown(pos: Point, pressure: number): void {
  S.setStartX(pos.x); S.setStartY(pos.y); S.setLastX(pos.x); S.setLastY(pos.y);

  // Block drawing on locked layers (allow navigation tools through)
  const _drawingTools = ['free', 'paint', 'text', 'bezier', 'rect', 'circle', 'ellipse',
    'triangle', 'diamond', 'hexagon', 'pentagon', 'arrow', 'star', 'roundrect', 'line'];
  if (_drawingTools.includes(S.tool) && S.layers[S.activeLayerIdx]?.locked) {
    // Flash the lock icon briefly
    const activeRow = document.querySelector('.layer-row.active .layer-lock-icon, .layer-row.active .active-lock');
    if (activeRow) { activeRow.classList.add('lock-flash'); setTimeout(() => activeRow.classList.remove('lock-flash'), 600); }
    return;
  }

  if (S.tool === 'bezier') {
    if      (bezierState === 0) { setBzStart({ ...pos }); setBezierState(1); }
    else if (bezierState === 1) {
      setBzEnd({ ...pos });
      const mx = (bzStart!.x + pos.x) / 2, my = (bzStart!.y + pos.y) / 2;
      setBzCtrl({ x: mx, y: my }); setBzCtrl2({ x: mx, y: my }); setBezierState(2);
    } else if (bezierState === 4) { setBzDragTarget(bzHitTest(pos)); }
    S.setNeedsRedraw(true); return;
  }
  if (S.tool === 'text')       { if (textState) commitText(); startTextInput(pos.x, pos.y); return; }
  if (S.tool === 'eyedropper') { pickColor(pos.x, pos.y); return; }
  if (S.tool === 'select') {
    setSelStart({ ...pos }); setSelRect({ x: pos.x, y: pos.y, w: 0, h: 0 });
    setHasSelection(false); setSelDrawing(true); return;
  }

  S.setDrawing(true);
  if (S.tool === 'paint') { floodFill(Math.floor(S.startX), Math.floor(S.startY)); S.setDrawing(false); return; }

  const { strokeCtx } = getStrokeBuffer();
  if (S.tool === 'free') {
    S.setStrokePoints([{ x: S.startX, y: S.startY }]);
    strokeCtx.clearRect(0, 0, S.canvasWidth, S.canvasHeight);
    strokeCtx.globalAlpha = 1; strokeCtx.globalCompositeOperation = 'source-over';
    strokeCtx.strokeStyle = getColor1(); strokeCtx.fillStyle = getColor1();
    strokeCtx.lineWidth = S.freeMode === 'eraser'
      ? getEffectiveBrushSize(pressure) * 3 : getEffectiveBrushSize(pressure);
    strokeCtx.lineCap = 'round'; strokeCtx.lineJoin = 'round';
    strokeCtx.beginPath(); strokeCtx.moveTo(S.startX, S.startY);
  }
  // Shape tools (rect, circle, etc.) have no per-mousedown setup — their preview
  // is built lazily in handlePointerMove via setPendingPreview, and committed in
  // commitStroke() with a full save()/restore() cycle on the layer ctx.
  S.setNeedsRedraw(true);
}

// ── Shared pointer move ───────────────────────────────────────────────────
function handlePointerMove(pos: Point, pressure: number, buttonsDown: boolean): void {
  if (mousePosDisplay) mousePosDisplay.textContent = `${Math.floor(pos.x)}, ${Math.floor(pos.y)}`;

  if (S.tool === 'bezier') {
    setBzMousePos({ ...pos });
    if (bezierState === 1)                                { S.setNeedsRedraw(true); return; }
    if (bezierState === 2 && buttonsDown)                 { setBzCtrl({ ...pos }); S.setNeedsRedraw(true); return; }
    if (bezierState === 3 && buttonsDown)                 { setBzCtrl2({ ...pos }); S.setNeedsRedraw(true); return; }
    if (bezierState === 4 && buttonsDown && bzDragTarget) {
      if      (bzDragTarget === 'start') setBzStart({ ...pos });
      else if (bzDragTarget === 'end')   setBzEnd({ ...pos });
      else if (bzDragTarget === 'cp1')   setBzCtrl({ ...pos });
      else if (bzDragTarget === 'cp2')   setBzCtrl2({ ...pos });
      S.setNeedsRedraw(true); return;
    }
    S.setNeedsRedraw(true); return;
  }

  if (S.tool === 'select' && selDrawing && selStart) {
    setSelRect({ x: selStart.x, y: selStart.y, w: pos.x - selStart.x, h: pos.y - selStart.y });
    S.setNeedsRedraw(true); return;
  }

  if (!S.drawing || S.tool === 'paint' || S.tool === 'eyedropper') return;
  const cx = pos.x, cy = pos.y;
  const { strokeCtx } = getStrokeBuffer();

  if (S.tool === 'free') {
    const bSize = getEffectiveBrushSize(pressure);
    if (S.freeMode === 'spray') {
      const radius = bSize * 3, density = 10 + bSize * 2;
      strokeCtx.fillStyle = getColor1();
      strokeCtx.globalAlpha = getEffectiveOpacity(pressure);
      for (let i = 0; i < density; i++) {
        const a = Math.random() * 2 * Math.PI, r = Math.sqrt(Math.random()) * radius;
        const px = cx + Math.cos(a) * r, py = cy + Math.sin(a) * r;
        const pw = Math.random() + 0.5,  ph = Math.random() + 0.5;
        strokeCtx.fillRect(px, py, pw, ph);
        if (S.strokePoints.length < 4000) S.pushStrokePoint({ x: px, y: py, w: pw, h: ph });
      }
      // Phase 2: mark spray area dirty
      const layerId = S.layers[S.activeLayerIdx]?.id;
      if (layerId != null) markLayerDirty(layerId, cx, cy, bSize * 3);
    } else if (S.freeMode === 'brush') {
      strokeCtx.strokeStyle = getColor1(); strokeCtx.lineWidth = bSize;
      strokeCtx.globalAlpha = getEffectiveOpacity(pressure);
      strokeCtx.shadowBlur = bSize * 0.8; strokeCtx.shadowColor = getColor1();
      strokeCtx.lineTo(cx, cy); strokeCtx.stroke();
      strokeCtx.shadowBlur = 0; strokeCtx.beginPath(); strokeCtx.moveTo(cx, cy);
      S.pushStrokePoint({ x: cx, y: cy });
      // Phase 2: mark brush area dirty
      const layerId = S.layers[S.activeLayerIdx]?.id;
      if (layerId != null) markLayerDirty(layerId, cx, cy, bSize * 0.5 + 2);
    } else {
      strokeCtx.lineWidth = bSize;
      strokeCtx.globalAlpha = getEffectiveOpacity(pressure);
      strokeCtx.lineTo(cx, cy); strokeCtx.stroke();
      strokeCtx.beginPath(); strokeCtx.moveTo(cx, cy);
      S.pushStrokePoint({ x: cx, y: cy });
      // Phase 2: mark pen area dirty
      const layerId = S.layers[S.activeLayerIdx]?.id;
      if (layerId != null) markLayerDirty(layerId, cx, cy, bSize * 0.5 + 2);
    }
  } else if (buttonsDown) {
    S.setPendingPreview({
      tool: S.tool, x1: S.startX, y1: S.startY, x2: cx, y2: cy,
      w: cx - S.startX, h: cy - S.startY,
      strokeStyle: getColor1(),
      fillStyle:   buildFillStyle(S.getOffctx(), S.startX, S.startY, cx, cy),
      alpha: getOpacity(), lineWidth: getBrushSize(),
    });
  }
  S.setLastX(cx); S.setLastY(cy); S.setNeedsRedraw(true);
}

// ── Shared pointer up ─────────────────────────────────────────────────────
function handlePointerUp(): void {
  if (S.tool === 'bezier') {
    if      (bezierState === 2) { setBezierState(3); setBzCtrl2({ ...bzCtrl! }); }
    else if (bezierState === 3) { setBezierState(4); }
    setBzDragTarget(null); S.setNeedsRedraw(true); return;
  }
  if (S.tool === 'select' && selDrawing) {
    setSelDrawing(false);
    if (selRect && Math.abs(selRect.w) > 4 && Math.abs(selRect.h) > 4) {
      setHasSelection(true);
      const el = document.getElementById('selectSubToolbar');
      if (el) el.style.display = 'flex';
    } else setSelRect(null);
    S.setNeedsRedraw(true); return;
  }
  if (S.drawing) commitStroke();
  S.setDrawing(false); S.setPanning(false); S.setPendingPreview(null);
  S.setNeedsRedraw(true);
  renderLayerList();
}

// ── Mouse events ──────────────────────────────────────────────────────────
canvas.addEventListener('contextmenu', e => e.preventDefault());

canvas.addEventListener('mousedown', (e: MouseEvent) => {
  if (e.button === 2 || e.shiftKey) {
    S.setPanning(true); S.setPanStart({ x: e.offsetX, y: e.offsetY });
    canvas.style.cursor = 'grabbing'; return;
  }
  // Only use real pressure for a stylus — mouse always reports 0.5 which
  // halves brush size and opacity uselessly. Fall back to 1 (full) for mouse/touch.
  const pe       = e as unknown as PointerEvent;
  const pressure = pe.pointerType === 'pen' ? (pe.pressure ?? 1) : 1;
  handlePointerDown(getMousePos(e), pressure);
  canvas.style.cursor = 'crosshair';
});

canvas.addEventListener('mousemove', (e: MouseEvent) => {
  if (S.panning) {
    S.setOffsetX(S.offsetX + e.offsetX - S.panStart.x);
    S.setOffsetY(S.offsetY + e.offsetY - S.panStart.y);
    S.setPanStart({ x: e.offsetX, y: e.offsetY });
    clampOffset(); S.setNeedsRedraw(true); return;
  }

  // Phase 2: getCoalescedEvents() — process all sub-frame pointer samples
  // On a standard mouse this is just [e]. On a high-frequency stylus it
  // may be 4–16 samples, each with its own x/y/pressure. Processing all
  // of them eliminates jagged strokes at high speeds.
  const coalesced = (e as unknown as PointerEvent).getCoalescedEvents?.() ?? [];
  const events    = coalesced.length > 0 ? coalesced : [e as unknown as PointerEvent];

  for (const ce of events) {
    const pos      = getMousePos(ce as unknown as MouseEvent);
    // Same guard as mousedown — only use real pressure for a stylus
    const pressure = ce.pointerType === 'pen' ? (ce.pressure ?? 1) : 1;
    handlePointerMove(pos, pressure, e.buttons === 1);
  }
});

canvas.addEventListener('mouseup', () => {
  handlePointerUp();
});

window.addEventListener('mouseup', () => {
  if (!S.drawing && !S.panning && !selDrawing) return;
  handlePointerUp();
  canvas.style.cursor = S.tool === 'eyedropper' ? 'cell' : 'crosshair';
  S.setNeedsRedraw(true); renderLayerList();
});

canvas.addEventListener('dblclick', () => {
  if (S.tool === 'bezier' && bezierState >= 2) { commitBezier(); return; }
  if (S.tool === 'bezier' && bezierState === 1) { cancelBezier(); return; }
  if (S.tool === 'text'   && textState)         { commitText();   return; }
  resetView();
});

canvas.addEventListener('wheel', e => {
  e.preventDefault();
  const f  = e.deltaY < 0 ? 1.1 : 0.9;
  const wx = (e.offsetX - S.offsetX) / S.scale, wy = (e.offsetY - S.offsetY) / S.scale;
  const ns = S.scale * f;
  if (ns > 0.05 && ns < 20) {
    S.setScale(ns);
    S.setOffsetX(e.offsetX - wx * S.scale);
    S.setOffsetY(e.offsetY - wy * S.scale);
    clampOffset(); S.setNeedsRedraw(true);
  }
}, { passive: false });

// ── Touch events ──────────────────────────────────────────────────────────
canvas.addEventListener('touchstart', e => {
  e.preventDefault();
  if (e.touches.length === 2) {
    touchStartDist  = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
    touchStartScale = S.scale;
    touch2PrevMidX  = (e.touches[0].clientX + e.touches[1].clientX) / 2;
    touch2PrevMidY  = (e.touches[0].clientY + e.touches[1].clientY) / 2;
    S.setPanning(false); S.setDrawing(false); return;
  }
  if (e.touches.length !== 1) return;
  const t = e.touches[0], off = touchOffset(t), pos = offsetToPos(off.offsetX, off.offsetY);
  const now = Date.now(), isDoubleTap = now - lastTapTime < DBL_TAP_MS; lastTapTime = now;
  if (isDoubleTap) {
    if (S.tool === 'bezier' && bezierState >= 2) { commitBezier(); return; }
    if (S.tool === 'bezier' && bezierState === 1) { cancelBezier(); return; }
    if (S.tool === 'text' && textState) { commitText(); return; }
    resetView(); return;
  }
  handlePointerDown(pos, t.force > 0 ? t.force : 1);
}, { passive: false });

canvas.addEventListener('touchmove', e => {
  e.preventDefault();
  if (e.touches.length === 2) {
    const rect = canvas.getBoundingClientRect();
    const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
    const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
    const dist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
    const ns   = Math.max(0.05, Math.min(20, touchStartScale * dist / touchStartDist));
    const cx   = midX - rect.left, cy = midY - rect.top;
    const panDX = midX - touch2PrevMidX, panDY = midY - touch2PrevMidY;
    touch2PrevMidX = midX; touch2PrevMidY = midY;
    const wx = (cx - S.offsetX) / S.scale, wy = (cy - S.offsetY) / S.scale;
    S.setScale(ns); S.setOffsetX(cx - wx * S.scale + panDX); S.setOffsetY(cy - wy * S.scale + panDY);
    clampOffset(); S.setNeedsRedraw(true); return;
  }
  if (e.touches.length !== 1) return;
  const t = e.touches[0], off = touchOffset(t), pos = offsetToPos(off.offsetX, off.offsetY);
  handlePointerMove(pos, t.force > 0 ? t.force : 1, true);
}, { passive: false });

canvas.addEventListener('touchend', e => { e.preventDefault(); handlePointerUp(); }, { passive: false });

// ── Keyboard shortcuts ────────────────────────────────────────────────────
window.addEventListener('keydown', e => {
  const tag = (e.target as HTMLElement).tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

  if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key === 'y') { e.preventDefault(); redo(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); openSaveModal(); return; }

  if (S.tool === 'text' && textState) {
    if (e.key === 'Enter' && (e.shiftKey || e.ctrlKey || e.metaKey)) { e.preventDefault(); commitText(); return; }
    if (e.key === 'Enter') { e.preventDefault(); insertNewline(); return; }
    if (e.key === 'Escape') { cancelText(); return; }
    if (e.key === 'Backspace') { e.preventDefault(); textBackspace(); return; }
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) { textState.text += e.key; positionTextCursor(); S.setNeedsRedraw(true); return; }
  }

  if (S.tool === 'bezier') {
    if (e.key === 'Enter')  { commitBezier(); return; }
    if (e.key === 'Escape') { cancelBezier(); return; }
    if (e.key === 'z' && bezierState >= 2) {
      if (bezierState === 4 || bezierState === 3) { setBezierState(2); setBzCtrl2(null); S.setNeedsRedraw(true); return; }
      if (bezierState === 2) { setBezierState(1); setBzCtrl(null); setBzCtrl2(null); setBzEnd(null); S.setNeedsRedraw(true); return; }
    }
  }

  if (e.key === 'Escape') deselect();

  if (!e.ctrlKey && !e.metaKey) {
    const map: Record<string, string> = {
      f:'free', r:'rect', c:'circle', e:'ellipse', t:'triangle', l:'line',
      b:'bezier', p:'paint', i:'eyedropper', s:'select', w:'text', x:'eraser',
      d:'diamond', h:'hexagon', n:'pentagon', a:'arrow', u:'star', q:'roundrect',
    };
    const v = map[e.key.toLowerCase()];
    if (v) { v === 'eraser' ? changeFreeMode('eraser') : setTool(v); }
    if (e.key.toLowerCase() === 'g') toggleGrid();
  }
});

window.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  const ids = ['save-modal-overlay', 'filter-modal-overlay', 'canvas-modal-overlay'];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el && el.style.display !== 'none') { el.style.display = 'none'; return; }
  }
});

// ── Sliders ───────────────────────────────────────────────────────────────
toleranceSlider.addEventListener('input', () => { S.setTolerance(parseInt(toleranceSlider.value, 10)); toleranceValEl.textContent = String(S.tolerance); });
brushSizeSlider.addEventListener('input', () => { if (brushSizeValEl) brushSizeValEl.textContent = brushSizeSlider.value; });
opacitySlider.addEventListener('input',   () => { if (opacityValEl) opacityValEl.textContent = `${opacitySlider.value}%`; });

document.getElementById('font-size')?.addEventListener('input', e => {
  const v = (e.target as HTMLInputElement).value;
  const el = document.getElementById('fontSizeVal');
  if (el) el.textContent = `${v}px`;
  S.setNeedsRedraw(true);
});

const gradTypeEl  = document.getElementById('gradient-type') as HTMLSelectElement | null;
const gradAngleEl = document.getElementById('gradient-angle') as HTMLInputElement | null;
gradTypeEl?.addEventListener('change',  () => { S.setGradientType(gradTypeEl.value);  import('./toolbar.js').then(({ updateToolbar }) => updateToolbar()); });
gradAngleEl?.addEventListener('input',  () => { S.setGradientAngle(parseInt(gradAngleEl.value, 10)); const av = document.getElementById('angleVal'); if (av) av.textContent = `${S.gradientAngle}°`; });

// ── Modal overlay click-outside ───────────────────────────────────────────
document.getElementById('save-modal-overlay')?.addEventListener('click',   e => { if (e.target === e.currentTarget) closeSaveModal(); });
document.getElementById('filter-modal-overlay')?.addEventListener('click', e => { if (e.target === e.currentTarget) closeFilterModal(); });
document.getElementById('canvas-modal-overlay')?.addEventListener('click', e => { if (e.target === e.currentTarget) closeCanvasModal(); });

document.querySelectorAll('input[name="save-format"]').forEach(r => r.addEventListener('change', updateSaveModalUI));
document.querySelectorAll('input[name="save-bg"]').forEach(r => r.addEventListener('change', updateSaveModalUI));

// ── Navigator click-to-pan ────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  const mini = document.getElementById('mini-preview-canvas') as HTMLCanvasElement | null;
  mini?.addEventListener('click', e => {
    const rect  = mini.getBoundingClientRect();
    const mw    = mini.offsetWidth, mh = mini.offsetHeight;
    const ratio = Math.min(mw / S.canvasWidth, mh / S.canvasHeight);
    const nw    = S.canvasWidth * ratio, nh = S.canvasHeight * ratio;
    const nx    = (mw - nw) / 2, ny = (mh - nh) / 2;
    const wx    = (e.clientX - rect.left - nx) / ratio;
    const wy    = (e.clientY - rect.top  - ny) / ratio;
    const dpr   = window.devicePixelRatio || 1;
    const cw    = canvas.width / dpr, ch = canvas.height / dpr;
    S.setOffsetX(cw / 2 - wx * S.scale);
    S.setOffsetY(ch / 2 - wy * S.scale);
    clampOffset(); S.setNeedsRedraw(true);
  });
});

// ── Mobile panel resize ───────────────────────────────────────────────────
window.addEventListener('resize', () => {
  if (window.innerWidth > 640) {
    document.getElementById('left-panel')?.classList.remove('open');
    document.getElementById('panel-overlay')?.classList.remove('visible');
    document.getElementById('panel-toggle-btn')?.classList.remove('active');
  }
});

// ── DOM wiring (replaces all onclick/onchange/oninput in index.html) ──────
// All handler binding is done here so no function need be on window.
document.addEventListener('DOMContentLoaded', () => {
  const on = (id: string, ev: string, fn: (e: Event) => void) =>
    document.getElementById(id)?.addEventListener(ev, fn);
  const onAll = (sel: string, ev: string, fn: (e: Event) => void) =>
    document.querySelectorAll(sel).forEach(el => el.addEventListener(ev, fn));

  // ── Header / panel ────────────────────────────────────────────────────
  on('panel-toggle-btn',  'click', () => togglePanel());
  document.getElementById('panel-overlay')?.addEventListener('click', () => togglePanel());
  on('btn-grid',          'click', () => toggleGrid());

  // ── Tool buttons ──────────────────────────────────────────────────────
  const toolIds: [string, string][] = [
    ['tool-free',      'free'],      ['tool-line',      'line'],
    ['tool-bezier',    'bezier'],    ['tool-arrow',     'arrow'],
    ['tool-rect',      'rect'],      ['tool-roundrect', 'roundrect'],
    ['tool-circle',    'circle'],    ['tool-ellipse',   'ellipse'],
    ['tool-triangle',  'triangle'],  ['tool-diamond',   'diamond'],
    ['tool-star',      'star'],      ['tool-pentagon',  'pentagon'],
    ['tool-hexagon',   'hexagon'],   ['tool-select',    'select'],
    ['tool-text',      'text'],      ['tool-paint',     'paint'],
    ['tool-eyedropper','eyedropper'],
  ];
  toolIds.forEach(([id, tool]) => on(id, 'click', () => setTool(tool)));
  on('tool-eraser', 'click', () => changeFreeMode('eraser'));

  // ── Free sub-toolbar ──────────────────────────────────────────────────
  on('sub-pen',   'click', () => changeFreeMode('pen'));
  on('sub-brush', 'click', () => changeFreeMode('brush'));
  on('sub-spray', 'click', () => changeFreeMode('spray'));

  // ── Toggles ───────────────────────────────────────────────────────────
  on('btn-gradient', 'click', () => toggleGradient());
  on('btn-fill',     'click', () => toggleFill());
  on('btn-pressure', 'click', () => togglePressure());

  // ── Stroke blend mode ─────────────────────────────────────────────────
  (document.getElementById('blend-mode') as HTMLSelectElement | null)
    ?.addEventListener('change', e => S.setBlendMode((e.target as HTMLSelectElement).value));

  // ── Grid size ─────────────────────────────────────────────────────────
  on('grid-size', 'change', e => {
    S.setGridSize(parseInt((e.target as HTMLInputElement).value, 10));
    S.setNeedsRedraw(true);
  });

  // ── History ───────────────────────────────────────────────────────────
  on('btn-undo', 'click', () => undo());
  on('btn-redo', 'click', () => redo());
  on('btn-undo-side', 'click', () => undo()); // side-panel undo button was missing its handler

  // ── Zoom / view ───────────────────────────────────────────────────────
  // Header zoom buttons
  onAll('#top-bar button[data-zoom]', 'click', e => {
    const f = parseFloat((e.currentTarget as HTMLElement).dataset['zoom'] ?? '1');
    zoomCanvas(f);
  });
  on('btn-fit', 'click', () => fitToScreen());

  // Side panel zoom buttons (data-zoom approach used; fallback to explicit ids)
  on('btn-zoom-in',  'click', () => zoomCanvas(1.25));
  on('btn-zoom-out', 'click', () => zoomCanvas(0.8));
  on('btn-zoom-in2', 'click', () => zoomCanvas(1.2));
  on('btn-zoom-out2','click', () => zoomCanvas(0.8));

  // ── Filters / clear / exit ────────────────────────────────────────────
  on('btn-open-filters', 'click', () => openFilterModal());
  on('btn-exit-mode',    'click', () => exitMode());
  on('btn-clear-layer',  'click', () => clearLayer());

  // Filter buttons (each has data-filter attribute)
  onAll('.filter-btn[data-filter]', 'click', e =>
    applyFilter((e.currentTarget as HTMLElement).dataset['filter'] ?? ''));

  // ── Save modal ────────────────────────────────────────────────────────
  on('btn-open-save',   'click', () => openSaveModal());
  on('btn-close-save',  'click', () => closeSaveModal());
  on('btn-do-save',     'click', () => doSave());
  on('save-quality',    'input', e => {
    const val = (e.target as HTMLInputElement).value;
    const display = document.getElementById('quality-val');
    if (display) display.textContent = `${val}%`;
  });

  // ── Canvas size modal ─────────────────────────────────────────────────
  on('btn-open-canvas-modal',  'click', () => openCanvasModal());
  on('btn-close-canvas-modal', 'click', () => closeCanvasModal());
  on('btn-apply-canvas',       'click', () => applyCanvasCustom());
  onAll('.canvas-preset-btn[data-preset]', 'click', e => {
    const btn = e.currentTarget as HTMLElement;
    applyCanvasPreset(btn.dataset['preset'] ?? '', btn);
  });

  // ── Filter modal close ────────────────────────────────────────────────
  on('btn-close-filters', 'click', () => closeFilterModal());

  // ── Layer controls ────────────────────────────────────────────────────
  on('btn-add-layer',       'click', () => addLayer());
  on('btn-duplicate-layer', 'click', () => duplicateLayer());
  on('btn-merge-down',   'click', () => mergeDown());
  on('btn-layer-up',     'click', () => moveLayerUp());
  on('btn-layer-down',   'click', () => moveLayerDown());
  on('btn-flatten-all',  'click', () => flattenAll());
  on('btn-delete-layer',    'click', () => deleteLayer());

  // ── Text tool ─────────────────────────────────────────────────────────
  on('btn-bold',   'click', () => toggleFontStyle('bold'));
  on('btn-italic', 'click', () => toggleFontStyle('italic'));

  // ── Selection toolbar ─────────────────────────────────────────────────
  on('btn-crop-selection',  'click', () => cropToSelection());
  on('btn-copy-selection',  'click', () => copySelection());
  on('btn-clear-selection', 'click', () => clearSelection());
  on('btn-deselect',        'click', () => deselect());

  // ── Colour swatches ───────────────────────────────────────────────────
  on('btn-add-swatch', 'click', () => addSwatch());
  onAll('.swatch-palette-btn[data-palette]', 'click', e =>
    loadPalette((e.currentTarget as HTMLElement).dataset['palette'] ?? '', e.currentTarget as HTMLElement));

  // ── Navigator open-canvas shortcut in side panel ──────────────────────
  on('btn-canvas-size-shortcut', 'click', () => openCanvasModal());
});

// ── Text tool — new control listeners ─────────────────────────────────────
document.getElementById('font-family')?.addEventListener('change', () => S.setNeedsRedraw(true));

document.getElementById('btn-underline')?.addEventListener('click', () => toggleFontStyle('underline'));
document.getElementById('btn-strikethrough')?.addEventListener('click', () => toggleFontStyle('strikethrough'));

document.querySelectorAll<HTMLButtonElement>('.btn-align').forEach(btn => {
  btn.addEventListener('click', () => {
    const a = btn.dataset.align as CanvasTextAlign;
    if (a) setTextAlign(a);
  });
});

document.getElementById('letter-spacing')?.addEventListener('input', e => {
  const v = parseInt((e.target as HTMLInputElement).value, 10);
  const el = document.getElementById('letterSpacingVal');
  if (el) el.textContent = `${v}px`;
  setLetterSpacing(v);
});

document.getElementById('btn-shadow')?.addEventListener('click', () => {
  import('./tools/text.js').then(T => T.setShadowEnabled(!T.shadowEnabled));
});
document.getElementById('text-shadow-color')?.addEventListener('input', e => setShadowColor((e.target as HTMLInputElement).value));
document.getElementById('shadow-blur')?.addEventListener('input', e => {
  const v = parseInt((e.target as HTMLInputElement).value, 10);
  const el = document.getElementById('shadowBlurVal');
  if (el) el.textContent = String(v);
  setShadowBlur(v);
});
document.getElementById('shadow-offset-x')?.addEventListener('input', e => {
  const v = parseInt((e.target as HTMLInputElement).value, 10);
  const el = document.getElementById('shadowOffsetXVal');
  if (el) el.textContent = String(v);
  setShadowOffsetX(v);
});
document.getElementById('shadow-offset-y')?.addEventListener('input', e => {
  const v = parseInt((e.target as HTMLInputElement).value, 10);
  const el = document.getElementById('shadowOffsetYVal');
  if (el) el.textContent = String(v);
  setShadowOffsetY(v);
});

document.getElementById('btn-outline')?.addEventListener('click', () => {
  import('./tools/text.js').then(T => T.setOutlineEnabled(!T.outlineEnabled));
});
document.getElementById('text-outline-color')?.addEventListener('input', e => setOutlineColor((e.target as HTMLInputElement).value));
document.getElementById('outline-width')?.addEventListener('input', e => {
  const v = parseInt((e.target as HTMLInputElement).value, 10);
  const el = document.getElementById('outlineWidthVal');
  if (el) el.textContent = `${v}px`;
  setOutlineWidth(v);
});
