// =========================================================================
// main.ts — Application entry point
//
// Boot order:
//   1. initRenderer()               — boot WebGL2 (or Canvas 2D fallback)
//   2. initStrokeBuffer()           — allocate off-screen stroke scratch pad
//   3. Create Background layer      — directly (canvasInit cmd covers it)
//   4. registerLayerTexture(1)      — allocate GPU texture for Background
//   5. captureCheckpoint()          — seed command stack with initial state
//   6. setupCanvasResolution()      — size display canvas + fit-to-screen
//   7. updateToolbar()              — paint toolbar active states
//   8. renderSwatches()             — populate colour swatch grid
//   9. initDB()                     — open IndexedDB
//  10. updateCanvasSizeDisplay()    — update status bar
//  11. startRenderLoop()            — start RAF loop LAST (after initRenderer)
// =========================================================================

import './events.js';

import * as S from './state.js';
import { saveSnapshot, captureCheckpoint } from './history.js';
import type { HistoryEntry } from './types.js';
import { initRenderer, initStrokeBuffer, setupCanvasResolution, startRenderLoop,
         registerLayerTexture } from './renderer.js';
import { updateToolbar, updateCanvasSizeDisplay, setTool } from './toolbar.js';
import { renderLayerList } from './layers.js';
import { renderSwatches } from './tools/paint.js';
import { initDB } from './persistence.js';

window.addEventListener('resize', setupCanvasResolution);

document.addEventListener('DOMContentLoaded', async () => {
  // 1. Boot WebGL2 renderer FIRST — must precede everything else
  initRenderer();

  // 2. Stroke scratch buffer
  initStrokeBuffer();

  // 3. Seed command stack
  const initEntry: HistoryEntry = { cmd: { type: 'canvasInit' }, checkpoint: null };
  S.setCommandStack([initEntry]);

  // 4. Create background layer directly
  const c    = document.createElement('canvas');
  c.width    = S.canvasWidth;
  c.height   = S.canvasHeight;
  const lctx = c.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
  S.setLayerCounter(1);
  S.layers.push({ canvas: c, ctx: lctx, name: 'Background', visible: true, opacity: 1, blendMode: 'source-over', id: 1 });
  S.setActiveLayerIdx(0);

  // 5. Allocate GPU texture for Background layer
  registerLayerTexture(1);

  // 6. Capture initial checkpoint
  const cp = await captureCheckpoint();
  initEntry.checkpoint = cp;

  // 7. UI boot
  setupCanvasResolution();
  updateToolbar();
  renderLayerList();
  renderSwatches();
  updateCanvasSizeDisplay();

  // 8a. Layer blend-mode select
  const layerBlendSelect = document.getElementById('layer-blend-mode') as HTMLSelectElement | null;
  layerBlendSelect?.addEventListener('change', () => {
    setLayerBlendMode(layerBlendSelect.value);
  });

  // 8b. Layer opacity slider
  const layerOpacitySlider = document.getElementById('layer-opacity') as HTMLInputElement | null;
  const layerOpacityVal    = document.getElementById('layerOpacityVal');
  layerOpacitySlider?.addEventListener('input', () => {
    const v = parseInt(layerOpacitySlider.value, 10) / 100;
    if (S.layers[S.activeLayerIdx]) {
      S.layers[S.activeLayerIdx].opacity = v;
      S.setNeedsRedraw(true);
      renderLayerList();
    }
    if (layerOpacityVal) layerOpacityVal.textContent = `${layerOpacitySlider.value}%`;
  });
  layerOpacitySlider?.addEventListener('change', () => {
    const v = parseInt(layerOpacitySlider.value, 10) / 100;
    if (S.layers[S.activeLayerIdx]) {
      saveSnapshot({ type: 'layerMeta', idx: S.activeLayerIdx, opacity: v });
    }
  });

  // 9. IndexedDB
  initDB();

  S.setNeedsRedraw(true);

  // 11. Start render loop LAST — renderer must be fully initialised first.
  // Previously startRenderLoop() was called at module scope before
  // DOMContentLoaded, so the RAF loop started before initRenderer() ran,
  // causing the first frames to redraw with uninitialised GL state.
  startRenderLoop();

  console.log('🎨 Studio Paint Pro — Phase 2 WebGL renderer ready');
});

/** Sets the LAYER composite blend mode (used by the WebGL compositor). */
function setLayerBlendMode(v: string): void {
  const L = S.layers[S.activeLayerIdx];
  if (!L) return;
  const prev = L.blendMode;
  if (prev === v) return;
  L.blendMode = v;
  saveSnapshot({ type: 'layerMeta', idx: S.activeLayerIdx, blendMode: v });
  S.setNeedsRedraw(true);
  const sel = document.getElementById('layer-blend-mode') as HTMLSelectElement | null;
  if (sel) sel.value = v;
}
