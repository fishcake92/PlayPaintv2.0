// =========================================================================
// toolbar.ts — Tool switching, UI refresh, modals, canvas resize, export
// =========================================================================

import * as S from './state.js';
import { on as onState } from './state.js';
import { currentToolDisp } from './dom.js';
import { cancelBezier, bezierState } from './tools/bezier.js';
import { cancelText } from './tools/text.js';
import { deselect } from './tools/selection.js';
import { renderLayerList } from './layers.js';
import { saveSnapshot, captureCheckpoint } from './history.js';
import type { HistoryEntry } from './types.js';
import { setupCanvasResolution, resizeStrokeBuffer, markLayerFullyDirty, registerLayerTexture, unregisterLayerTexture } from './renderer.js';

// ── Tool management ───────────────────────────────────────────────────────
export function setTool(t: string): void {
  if (S.tool === 'bezier' && t !== 'bezier') cancelBezier();
  if (S.tool === 'text'   && t !== 'text')   cancelText();
  if (S.tool === 'select' && t !== 'select') deselect();
  // Reset eraser BEFORE calling setTool — after setTool S.tool is already `t`
  // so the guard `S.tool === 'free' && S.freeMode === 'eraser'` can never fire.
  if (S.freeMode === 'eraser' && t !== 'free') S.setFreeMode('pen');
  S.setTool(t);
  // updateToolbar() fires via 'tool' subscription
}

export function changeFreeMode(m: string): void {
  S.setTool('free'); S.setFreeMode(m);
  // updateToolbar() fires via 'tool' subscription
}

export function exitMode(): void {
  cancelBezier(); cancelText(); deselect();
  setTool('free'); changeFreeMode('pen');
}

// ── Toolbar UI refresh ────────────────────────────────────────────────────
export function updateToolbar(): void {
  document.querySelectorAll<HTMLButtonElement>('#toolbar button, #freeSubToolbar button')
    .forEach(b => b.classList.remove('active'));

  const tid = (S.tool === 'free' && S.freeMode === 'eraser') ? 'tool-eraser' : `tool-${S.tool}`;
  document.getElementById(tid)?.classList.add('active');

  const fst = document.getElementById('freeSubToolbar');
  const tst = document.getElementById('textSubToolbar');
  const sst = document.getElementById('selectSubToolbar');
  if (fst) fst.style.display = (S.tool === 'free' && S.freeMode !== 'eraser') ? 'flex' : 'none';
  if (tst) tst.style.display = S.tool === 'text'   ? 'flex' : 'none';
  if (sst) sst.style.display = (S.tool === 'select' && S.hasSelection) ? 'flex' : 'none';
  if (S.tool === 'free' && S.freeMode !== 'eraser') document.getElementById(`sub-${S.freeMode}`)?.classList.add('active');

  document.getElementById('btn-gradient')?.classList.toggle('active', S.useGradient);
  document.getElementById('btn-fill')?.classList.toggle('active', S.fillShapes);
  document.getElementById('btn-pressure')?.classList.toggle('active', S.usePressure);

  const col2w = document.getElementById('col2-wrapper');
  const gs    = document.getElementById('gradient-settings');
  const ac    = document.getElementById('angle-control');
  const gt    = document.getElementById('gradient-type') as HTMLSelectElement | null;
  if (col2w) { col2w.style.opacity = S.useGradient ? '1' : '.3'; col2w.style.pointerEvents = S.useGradient ? 'auto' : 'none'; }
  if (gs)    gs.style.display = S.useGradient ? 'flex' : 'none';
  if (ac && gt) ac.style.display = (S.useGradient && (gt.value === 'linear' || gt.value === 'conical')) ? 'flex' : 'none';

  if (currentToolDisp) {
    let label = S.tool.charAt(0).toUpperCase() + S.tool.slice(1);
    if (S.tool === 'free') label += ` (${S.freeMode})`;
    if (S.tool === 'bezier') {
      const hints = [
        'Click to place start point', 'Click to place end point',
        'Drag to set control point 1', 'Drag to set control point 2',
        'Drag handles to adjust — Enter to commit',
      ];
      label = `Bézier — ${hints[bezierState] ?? 'ready'}`;
    }
    currentToolDisp.textContent = label;
  }
}

// ── Toggle helpers ────────────────────────────────────────────────────────
export function toggleGradient(): void { S.setUseGradient(!S.useGradient); updateToolbar(); S.setNeedsRedraw(true); }
export function toggleFill():     void { S.setFillShapes(!S.fillShapes); updateToolbar(); }
export function toggleGrid():     void {
  S.setShowGrid(!S.showGrid);
  document.getElementById('btn-grid')?.classList.toggle('active', S.showGrid);
  S.setNeedsRedraw(true);
}

export function clearLayer(): void {
  if (!confirm('Clear active layer? (Ctrl+Z to undo)')) return;
  S.getOffctx().clearRect(0, 0, S.canvasWidth, S.canvasHeight);
  markLayerFullyDirty(S.layers[S.activeLayerIdx].id);
  saveSnapshot({ type: 'clear', layerIdx: S.activeLayerIdx });
  S.setNeedsRedraw(true);
}

// ── Save modal ────────────────────────────────────────────────────────────
export function openSaveModal():  void { const el = document.getElementById('save-modal-overlay'); if (el) { el.style.display = 'flex'; updateSaveModalUI(); } }
export function closeSaveModal(): void { const el = document.getElementById('save-modal-overlay'); if (el) el.style.display = 'none'; }

export function updateSaveModalUI(): void {
  const fmt  = document.querySelector<HTMLInputElement>('input[name="save-format"]:checked')?.value ?? 'png';
  const bg   = document.querySelector<HTMLInputElement>('input[name="save-bg"]:checked')?.value ?? 'white';
  const qs   = document.getElementById('quality-section');
  if (qs) qs.style.display = (fmt === 'jpeg' || fmt === 'webp') ? 'block' : 'none';
  const jpgNT = fmt === 'jpeg';
  const to = document.getElementById('transparent-option');
  if (to) { to.style.opacity = jpgNT ? '.4' : '1'; to.style.pointerEvents = jpgNT ? 'none' : 'auto'; }
  const tn = document.getElementById('transparency-note');
  if (tn) tn.style.display = (jpgNT && bg === 'transparent') ? 'block' : 'none';
  if (jpgNT && bg === 'transparent') {
    const wb = document.querySelector<HTMLInputElement>('input[name="save-bg"][value="white"]');
    if (wb) wb.checked = true;
  }
}

export function doSave(): void {
  const fmt = document.querySelector<HTMLInputElement>('input[name="save-format"]:checked')?.value ?? 'png';
  const bg  = document.querySelector<HTMLInputElement>('input[name="save-bg"]:checked')?.value ?? 'white';
  const q   = parseInt((document.getElementById('save-quality') as HTMLInputElement).value, 10) / 100;
  const fn  = (document.getElementById('save-filename') as HTMLInputElement).value.trim() || 'drawing';
  const sc  = document.createElement('canvas');
  sc.width = S.canvasWidth; sc.height = S.canvasHeight;
  const sctx = sc.getContext('2d')!;
  if (!(bg === 'transparent' && fmt !== 'jpeg')) { sctx.fillStyle = bg === 'black' ? '#000' : '#fff'; sctx.fillRect(0, 0, S.canvasWidth, S.canvasHeight); }
  S.layers.forEach(L => {
    if (L.visible) {
      sctx.globalAlpha = L.opacity;
      sctx.globalCompositeOperation = L.blendMode as GlobalCompositeOperation;
      sctx.drawImage(L.canvas, 0, 0);
    }
  });
  sctx.globalAlpha = 1;
  sctx.globalCompositeOperation = 'source-over';
  const mimes: Record<string, string> = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' };
  const link = document.createElement('a');
  link.href     = sc.toDataURL(mimes[fmt] ?? 'image/png', q);
  link.download = `${fn}.${fmt === 'jpeg' ? 'jpg' : fmt}`;
  link.click();
  closeSaveModal();
}

// ── Filter modal ──────────────────────────────────────────────────────────
export function openFilterModal():  void { const el = document.getElementById('filter-modal-overlay'); if (el) el.style.display = 'flex'; }
export function closeFilterModal(): void { const el = document.getElementById('filter-modal-overlay'); if (el) el.style.display = 'none'; }

// ── Canvas size modal ─────────────────────────────────────────────────────
const CANVAS_PRESETS: Record<string, { w: number; h: number; label: string }> = {
  'a4-portrait':  { w: 794,  h: 1123, label: 'A4 Portrait'   },
  'a4-landscape': { w: 1123, h: 794,  label: 'A4 Landscape'  },
  'a5-portrait':  { w: 559,  h: 794,  label: 'A5 Portrait'   },
  'a5-landscape': { w: 794,  h: 559,  label: 'A5 Landscape'  },
  'hd':           { w: 1280, h: 720,  label: 'HD 720p'        },
  'fhd':          { w: 1920, h: 1080, label: 'Full HD 1080p'  },
  'square-sm':    { w: 1000, h: 1000, label: 'Square 1000'   },
  'square-lg':    { w: 2000, h: 2000, label: 'Square 2000'   },
};

export function openCanvasModal(): void {
  (document.getElementById('canvas-w-input') as HTMLInputElement).value = String(S.canvasWidth);
  (document.getElementById('canvas-h-input') as HTMLInputElement).value = String(S.canvasHeight);
  document.querySelectorAll('.canvas-preset-btn').forEach(b => b.classList.remove('selected'));
  const el = document.getElementById('canvas-modal-overlay');
  if (el) el.style.display = 'flex';
}
export function closeCanvasModal(): void {
  const el = document.getElementById('canvas-modal-overlay');
  if (el) el.style.display = 'none';
}

export function applyCanvasPreset(key: string, btn: HTMLElement): void {
  const p = CANVAS_PRESETS[key]; if (!p) return;
  (document.getElementById('canvas-w-input') as HTMLInputElement).value = String(p.w);
  (document.getElementById('canvas-h-input') as HTMLInputElement).value = String(p.h);
  document.querySelectorAll('.canvas-preset-btn').forEach(b => b.classList.remove('selected'));
  btn.classList.add('selected');
}

export function applyCanvasCustom(): void {
  const w = parseInt((document.getElementById('canvas-w-input') as HTMLInputElement).value, 10);
  const h = parseInt((document.getElementById('canvas-h-input') as HTMLInputElement).value, 10);
  if (!w || !h || w < 100 || h < 100 || w > 8000 || h > 8000) { alert('Please enter valid dimensions between 100 and 8000 pixels.'); return; }
  if (!confirm(`Resize canvas to ${w} × ${h}px? This will clear all layers.`)) return;
  resizeCanvas(w, h);
  closeCanvasModal();
}

export function resizeCanvas(w: number, h: number): void {
  S.setCanvasWidth(w); S.setCanvasHeight(h); S.setCanvasPreset('Custom');
  for (const [, p] of Object.entries(CANVAS_PRESETS)) { if (p.w === w && p.h === h) { S.setCanvasPreset(p.label); break; } }

  resizeStrokeBuffer(w, h);

  // Free all existing GPU textures before discarding the layer array
  for (const L of S.layers) unregisterLayerTexture(L.id);

  // Reset all history state
  S.setLayers([]); S.setLayerCounter(0); S.setRedoStack([]);
  const initEntry: HistoryEntry = { cmd: { type: 'canvasInit' }, checkpoint: null };
  S.setCommandStack([initEntry]);

  // Create background layer INLINE (not via addLayer) to avoid the async saveSnapshot
  // that addLayer() fires — which would push to commandStack after our reset above.
  const c    = document.createElement('canvas');
  c.width    = w; c.height = h;
  const lctx = c.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
  S.setLayerCounter(1);
  S.layers.push({ canvas: c, ctx: lctx, name: 'Background', visible: true, opacity: 1, blendMode: 'source-over', id: 1 });
  S.setActiveLayerIdx(0);

  // Allocate a GPU texture for the new Background layer
  registerLayerTexture(1);

  // Capture checkpoint asynchronously — safe because commandStack is already finalised above
  captureCheckpoint().then(cp => { initEntry.checkpoint = cp; });

  renderLayerList();

  S.setScale(1); S.setOffsetX(0); S.setOffsetY(0);
  setupCanvasResolution();
  updateCanvasSizeDisplay();
  S.setNeedsRedraw(true);
}

export function updateCanvasSizeDisplay(): void {
  const sizeEl   = document.getElementById('canvas-size-display');
  const presetEl = document.getElementById('canvas-preset-display');
  const statusEl = document.getElementById('status-canvas-size');
  if (sizeEl)   sizeEl.textContent   = `${S.canvasWidth} × ${S.canvasHeight}`;
  if (presetEl) presetEl.textContent = S.canvasPreset;
  if (statusEl) statusEl.textContent = `${S.canvasWidth} × ${S.canvasHeight}`;
}

// ── Mobile panel ──────────────────────────────────────────────────────────
export function togglePanel(): void {
  const panel   = document.getElementById('left-panel')!;
  const overlay = document.getElementById('panel-overlay')!;
  const btn     = document.getElementById('panel-toggle-btn');
  const isOpen  = panel.classList.contains('open');
  panel.classList.toggle('open', !isOpen);
  overlay.classList.toggle('visible', !isOpen);
  btn?.classList.toggle('active', !isOpen);
}

// ── Reactivity subscriptions ──────────────────────────────────────────────
// updateToolbar() and updateCanvasSizeDisplay() now self-trigger on state
// changes instead of being called imperatively after every mutation.
onState('tool',       () => updateToolbar());
onState('canvasSize', () => updateCanvasSizeDisplay());
