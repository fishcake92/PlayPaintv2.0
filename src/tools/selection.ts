// =========================================================================
// tools/selection.ts — Marquee selection, crop, copy, clear
// =========================================================================

import * as S from '../state.js';
import type { Layer } from '../types.js';
import { saveSnapshot } from '../history.js';
import { createLayerCanvas } from '../layers.js';
import { markLayerFullyDirty } from '../renderer.js';

// ── Marching-ants overlay ─────────────────────────────────────────────────
export function drawSelectionOverlay(tc: CanvasRenderingContext2D): void {
  if (!S.selRect) return;
  S.incMarchOffset();
  tc.save();
  tc.strokeStyle    = '#fff';
  tc.lineWidth      = 1.5 / S.scale;
  tc.setLineDash([5 / S.scale, 5 / S.scale]);
  tc.lineDashOffset = -S.marchOffset / S.scale;
  tc.strokeRect(S.selRect.x, S.selRect.y, S.selRect.w, S.selRect.h);
  tc.strokeStyle    = '#000';
  tc.lineDashOffset = -(S.marchOffset + 5) / S.scale;
  tc.strokeRect(S.selRect.x, S.selRect.y, S.selRect.w, S.selRect.h);
  tc.setLineDash([]);
  tc.fillStyle = 'rgba(59,130,246,.05)';
  tc.fillRect(S.selRect.x, S.selRect.y, S.selRect.w, S.selRect.h);
  tc.restore();
  S.setNeedsRedraw(true);
}

// ── Deselect ──────────────────────────────────────────────────────────────
export function deselect(): void {
  S.setSelRect(null);
  S.setHasSelection(false);
  S.setNeedsRedraw(true);
  const el = document.getElementById('selectSubToolbar');
  if (el) el.style.display = 'none';
}

// ── Normalise ─────────────────────────────────────────────────────────────
function getNormSelRect(): { x: number; y: number; w: number; h: number } | null {
  if (!S.selRect) return null;
  const x = S.selRect.w < 0 ? S.selRect.x + S.selRect.w : S.selRect.x;
  const y = S.selRect.h < 0 ? S.selRect.y + S.selRect.h : S.selRect.y;
  return {
    x: Math.floor(x), y: Math.floor(y),
    w: Math.ceil(Math.abs(S.selRect.w)),
    h: Math.ceil(Math.abs(S.selRect.h)),
  };
}

// ── Actions ───────────────────────────────────────────────────────────────
export function cropToSelection(): void {
  const r = getNormSelRect();
  if (!r || r.w < 2 || r.h < 2) return;

  // Apply the crop to every layer canvas first, then capture the POST-crop
  // blobs for the history command.  Previously the blobs were captured before
  // the crop ran, so executeCommand('crop') on redo would restore the
  // pre-crop state — meaning redo was effectively a no-op (undo the crop again).
  S.layers.forEach((L: Layer) => {
    const tmp = createLayerCanvas();
    const tc  = tmp.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
    tc.drawImage(L.canvas, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
    L.ctx.clearRect(0, 0, S.canvasWidth, S.canvasHeight);
    L.ctx.drawImage(tmp, 0, 0);
    // Phase 2: crop wrote new pixels to every layer canvas — sync GPU textures
    markLayerFullyDirty(L.id);
  });

  // Capture POST-crop blobs so replay/redo can restore the cropped result
  Promise.all(
    S.layers.map((L: Layer) => new Promise<Blob>(res =>
      L.canvas.toBlob((b: Blob | null) => res(b!), 'image/png')
    ))
  ).then(perLayerBlobs => {
    saveSnapshot({ type: 'crop', perLayerBlobs });
    deselect();
    S.setNeedsRedraw(true);
  });
}

export function copySelection(): void {
  const r = getNormSelRect();
  if (!r || r.w < 2 || r.h < 2) return;
  const tmp = document.createElement('canvas');
  tmp.width = r.w; tmp.height = r.h;
  const tc  = tmp.getContext('2d')!;
  tc.fillStyle = '#fff'; tc.fillRect(0, 0, r.w, r.h);
  S.layers.forEach((L: Layer) => {
    if (!L.visible) return;
    tc.save();
    tc.globalAlpha = L.opacity;
    tc.globalCompositeOperation = (L.blendMode ?? 'source-over') as GlobalCompositeOperation;
    tc.drawImage(L.canvas, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
    tc.restore();
  });
  tmp.toBlob(blob => {
    if (!blob) return;
    try {
      navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    } catch {
      alert('Clipboard write failed — copy not supported in this browser.');
    }
  });
}

export function clearSelection(): void {
  const r = getNormSelRect();
  if (!r) return;
  const activeLayer = S.layers[S.activeLayerIdx];
  S.getOffctx().clearRect(r.x, r.y, r.w, r.h);
  // Phase 2: cleared pixels on CPU canvas — sync GPU texture next frame
  if (activeLayer) markLayerFullyDirty(activeLayer.id);
  saveSnapshot({ type: 'clearSel', layerIdx: S.activeLayerIdx, rect: r });
  deselect();
  S.setNeedsRedraw(true);
}
