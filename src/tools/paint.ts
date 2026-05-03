// =========================================================================
// tools/paint.ts — Eyedropper, flood-fill, filters, swatches, pressure
//
// PHASE 2 CHANGES vs original:
//   - floodFill() calls markLayerFullyDirty() after writing pixels to L.ctx
//   - replayFloodFill() calls markLayerFullyDirty() after the same
//   - applyFilter() calls markLayerFullyDirty() after pixels are written
// =========================================================================

import * as S from '../state.js';
import { getColor1, getColor2, getOpacity, getBrushSize, opacitySlider, color1El } from '../dom.js';
import { saveSnapshot } from '../history.js';
import { createLayerCanvas } from '../layers.js';
import { markLayerFullyDirty } from '../renderer.js';
import type { Layer } from '../types.js';

// Vite ?worker import — bundled as a separate chunk, loaded off the main thread
import FillWorker from './fill.worker.ts?worker';

// Single persistent worker instance — avoids spawn cost per fill
let _fillWorker: Worker | null = null;
let _fillPending = false;  // true while a fill is in flight

function _getFillWorker(): Worker {
  if (!_fillWorker) {
    _fillWorker = new FillWorker();
  }
  return _fillWorker;
}

// ── Pressure ──────────────────────────────────────────────────────────────
export function togglePressure(): void {
  S.setUsePressure(!S.usePressure);
  document.getElementById('btn-pressure')?.classList.toggle('active', S.usePressure);
}

export function getEffectiveBrushSize(pressure: number | null | undefined): number {
  if (!S.usePressure || pressure == null) return getBrushSize();
  return Math.max(1, getBrushSize() * (pressure > 0 ? pressure : 1));
}

export function getEffectiveOpacity(pressure: number | null | undefined): number {
  if (!S.usePressure || pressure == null) return getOpacity();
  return Math.max(0.05, getOpacity() * (pressure > 0 ? pressure : 1));
}

// ── Eyedropper ────────────────────────────────────────────────────────────
// Reads from CPU layer canvases — no change needed for Phase 2.
export function pickColor(x: number, y: number): void {
  x = Math.floor(x); y = Math.floor(y);
  if (x < 0 || x >= S.canvasWidth || y < 0 || y >= S.canvasHeight) return;
  const tmp = document.createElement('canvas');
  tmp.width = 1; tmp.height = 1;
  const tc = tmp.getContext('2d')!;
  tc.fillStyle = '#fff'; tc.fillRect(0, 0, 1, 1);
  S.layers.forEach((L: Layer) => {
    if (L.visible) {
      tc.save();
      tc.globalAlpha = L.opacity;
      tc.globalCompositeOperation = (L.blendMode ?? 'source-over') as GlobalCompositeOperation;
      tc.drawImage(L.canvas, x, y, 1, 1, 0, 0, 1, 1);
      tc.restore();
    }
  });
  const px = tc.getImageData(0, 0, 1, 1).data;
  if (px[3] === 0) { color1El.value = '#ffffff'; _setToolFree(); return; }
  color1El.value = '#' + [px[0], px[1], px[2]].map(v => v.toString(16).padStart(2, '0')).join('');
  if (opacitySlider) { opacitySlider.value = String(Math.round(px[3] / 255 * 100)); opacitySlider.dispatchEvent(new Event('input')); }
  _setToolFree();
}

function _setToolFree(): void {
  import('../toolbar.js').then(({ setTool }) => setTool('free'));
}

// ── Flood fill ────────────────────────────────────────────────────────────
function hexToRGB(hex: string): [number, number, number] {
  return [parseInt(hex.slice(1, 3), 16) || 0, parseInt(hex.slice(3, 5), 16) || 0, parseInt(hex.slice(5, 7), 16) || 0];
}

function matchColor(data: Uint8ClampedArray, i: number, target: number[], tol: number): boolean {
  return Math.abs(data[i] - target[0]) <= tol &&
         Math.abs(data[i + 1] - target[1]) <= tol &&
         Math.abs(data[i + 2] - target[2]) <= tol;
}

export function floodFill(sx: number, sy: number): void {
  sx = Math.floor(sx); sy = Math.floor(sy);
  if (sx < 0 || sx >= S.canvasWidth || sy < 0 || sy >= S.canvasHeight) return;
  if (_fillPending) return;  // ignore click if previous fill still in flight

  const L         = S.layers[S.activeLayerIdx];
  const color     = getColor1();
  const col2      = getColor2();
  const tol       = S.tolerance;
  const opacity   = getOpacity();
  const useGrad   = S.useGradient;
  const gradType  = S.gradientType;
  const gradAngle = S.gradientAngle;
  const layerIdx  = S.activeLayerIdx;

  const W = S.canvasWidth, H = S.canvasHeight;

  // Build composite read buffer (white bg + ALL visible layers) — the fill
  // algorithm reads this to detect boundaries.  Previously only the active
  // layer was drawn, so shapes on any other layer were invisible to the flood
  // fill and it would leak through them, flooding the entire canvas.
  const tmp = document.createElement('canvas');
  tmp.width = W; tmp.height = H;
  const tc  = tmp.getContext('2d')!;
  tc.fillStyle = '#fff'; tc.fillRect(0, 0, W, H);
  for (const layer of S.layers) {
    if (!layer.visible) continue;
    tc.save();
    tc.globalAlpha = layer.opacity;
    tc.globalCompositeOperation = (layer.blendMode ?? 'source-over') as GlobalCompositeOperation;
    tc.drawImage(layer.canvas, 0, 0);
    tc.restore();
  }
  const readBuf  = tc.getImageData(0, 0, W, H).data.buffer.slice(0);  // copy
  const writeImg = L.ctx.getImageData(0, 0, W, H);
  const writeBuf = writeImg.data.buffer.slice(0);  // copy — transfer to worker

  const c1 = hexToRGB(color);
  const c2 = hexToRGB(col2);

  _fillPending = true;
  const worker = _getFillWorker();

  worker.onmessage = (e: MessageEvent) => {
    _fillPending = false;
    const result = new Uint8ClampedArray(e.data.writeBuf);
    writeImg.data.set(result);
    L.ctx.putImageData(writeImg, 0, 0);

    markLayerFullyDirty(L.id);
    saveSnapshot({
      type: 'fill', layerIdx,
      x: sx, y: sy, color, tol, opacity, useGrad, gradType, gradAngle, col2,
    });
    S.setNeedsRedraw(true);
  };

  worker.onerror = (err) => {
    _fillPending = false;
    console.error('[FillWorker] error:', err);
    // Fallback: run synchronously so the user still gets a fill
    _runFloodFill(L, sx, sy, color, tol, opacity, useGrad, gradType, gradAngle, col2);
    markLayerFullyDirty(L.id);
    saveSnapshot({
      type: 'fill', layerIdx,
      x: sx, y: sy, color, tol, opacity, useGrad, gradType, gradAngle, col2,
    });
    S.setNeedsRedraw(true);
  };

  // Transfer both buffers — zero-copy, no serialisation cost
  worker.postMessage(
    { readBuf, writeBuf, W, H, sx, sy, c1, c2, tol, opacity, useGrad, gradType, gradAngle },
    [readBuf, writeBuf]
  );
}

// Called by history replay (cmd is the stored fill descriptor)
export function replayFloodFill(L: Layer, cmd: any): void {
  _runFloodFill(L, cmd.x, cmd.y, cmd.color, cmd.tol, cmd.opacity,
    cmd.useGrad, cmd.gradType, cmd.gradAngle, cmd.col2);

  // Phase 2: mark dirty after replay too
  markLayerFullyDirty(L.id);
}

function _runFloodFill(
  L: Layer, sx: number, sy: number,
  color: string, tol: number, opacity: number,
  useGrad: boolean, gradType: string, gradAngle: number, col2hex: string
): void {
  const W = S.canvasWidth, H = S.canvasHeight;
  const tmp = document.createElement('canvas'); tmp.width = W; tmp.height = H;
  const tc  = tmp.getContext('2d')!;
  // Composite all visible layers (same as floodFill) so shapes on other layers
  // act as flood-fill boundaries.  Previously only L.canvas was drawn here,
  // causing fills to leak through shapes on any other layer during undo replay.
  tc.fillStyle = '#fff'; tc.fillRect(0, 0, W, H);
  for (const layer of S.layers) {
    if (!layer.visible) continue;
    tc.save();
    tc.globalAlpha = layer.opacity;
    tc.globalCompositeOperation = (layer.blendMode ?? 'source-over') as GlobalCompositeOperation;
    tc.drawImage(layer.canvas, 0, 0);
    tc.restore();
  }

  const readData  = tc.getImageData(0, 0, W, H).data;
  const imageData = L.ctx.getImageData(0, 0, W, H);
  const writeData = imageData.data;
  const c1 = hexToRGB(color);
  const c2 = hexToRGB(col2hex);
  const si = (sy * W + sx) * 4;
  const target = [readData[si], readData[si + 1], readData[si + 2], readData[si + 3]];
  if (target[0] === c1[0] && target[1] === c1[1] && target[2] === c1[2]) return;

  const stack: [number, number][] = [[sx, sy]];
  const visited = new Uint8Array(W * H);
  const pixels:  Array<{ x: number; y: number }> = [];

  while (stack.length) {
    let [x, y] = stack.pop()!;
    while (y >= 0 && matchColor(readData, (y * W + x) * 4, target, tol) && !visited[y * W + x]) y--;
    y++;
    let rL = false, rR = false;
    while (y < H && matchColor(readData, (y * W + x) * 4, target, tol) && !visited[y * W + x]) {
      const idx = y * W + x; visited[idx] = 1;
      if (!useGrad) {
        const p = idx * 4;
        writeData[p]     = Math.round(c1[0] * opacity + writeData[p]     * (1 - opacity));
        writeData[p + 1] = Math.round(c1[1] * opacity + writeData[p + 1] * (1 - opacity));
        writeData[p + 2] = Math.round(c1[2] * opacity + writeData[p + 2] * (1 - opacity));
        writeData[p + 3] = Math.round(255   * opacity + writeData[p + 3] * (1 - opacity));
      } else pixels.push({ x, y });
      if (x > 0)     { const li = idx - 1; if (!rL && matchColor(readData, li * 4, target, tol) && !visited[li]) { stack.push([x - 1, y]); rL = true; } else if (rL && (!matchColor(readData, li * 4, target, tol) || visited[li])) rL = false; }
      if (x < W - 1) { const ri = idx + 1; if (!rR && matchColor(readData, ri * 4, target, tol) && !visited[ri]) { stack.push([x + 1, y]); rR = true; } else if (rR && (!matchColor(readData, ri * 4, target, tol) || visited[ri])) rR = false; }
      y++;
    }
  }
  if (useGrad && pixels.length) _applyGradientPixels(writeData, pixels, W, c1, c2, opacity, gradType, gradAngle);
  L.ctx.putImageData(imageData, 0, 0);
}

function _applyGradientPixels(
  data: Uint8ClampedArray, pixels: Array<{ x: number; y: number }>, width: number,
  c1: number[], c2: number[], op: number, gradType: string, gradAngle: number
): void {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of pixels) { if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x; if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y; }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const rx = (maxX - minX) / 2 || 1, ry = (maxY - minY) / 2 || 1;
  const rad = gradAngle * Math.PI / 180, dx = Math.cos(rad), dy = Math.sin(rad);
  const mxP = Math.abs(rx * dx) + Math.abs(ry * dy) || 1;
  const inv = 1 / (2 * mxP), mxR = 1 / (Math.sqrt(rx * rx + ry * ry) || 1);
  const [dr, dg, db] = [c2[0] - c1[0], c2[1] - c1[1], c2[2] - c1[2]], invOp = 1 - op;
  for (const p of pixels) {
    const i = (p.y * width + p.x) * 4, pdx = p.x - cx, pdy = p.y - cy;
    let t = gradType === 'linear'
      ? (pdx * dx + pdy * dy + mxP) * inv
      : gradType === 'radial'
        ? Math.sqrt(pdx * pdx + pdy * pdy) * mxR
        : (Math.atan2(pdy, pdx) - rad + Math.PI * 4) % (Math.PI * 2) / (Math.PI * 2);
    t = Math.max(0, Math.min(1, t));
    data[i]     = ((c1[0] + dr * t) * op + data[i]     * invOp) | 0;
    data[i + 1] = ((c1[1] + dg * t) * op + data[i + 1] * invOp) | 0;
    data[i + 2] = ((c1[2] + db * t) * op + data[i + 2] * invOp) | 0;
    data[i + 3] = 255;
  }
}

// ── Filters ───────────────────────────────────────────────────────────────
export function applyFilter(type: string): void {
  const offctx = S.getOffctx();
  const w = S.canvasWidth, h = S.canvasHeight;

  // Run the filter first so the blob captures the POST-filter state.
  // Storing post-filter state means executeCommand('filter') can restore it
  // correctly on redo/replay.  Previously the pre-filter blob was captured
  // here, so redo would revert the layer to before the filter instead of
  // re-applying it.
  _runFilter(offctx, type, w, h);

  // Phase 2: filter wrote pixels via putImageData — GPU texture is stale
  markLayerFullyDirty(S.layers[S.activeLayerIdx].id);

  // Capture the POST-filter canvas state for the history command
  S.getOffscreen().toBlob(async (blob: Blob | null) => {
    saveSnapshot({ type: 'filter', layerIdx: S.activeLayerIdx, blob: blob! });
    S.setNeedsRedraw(true);
    const { closeFilterModal } = await import('../toolbar.js');
    closeFilterModal();
  }, 'image/png');
}

function _runFilter(offctx: CanvasRenderingContext2D, type: string, w: number, h: number): void {
  const conv = (kernel: number[], div: number) => {
    const src = offctx.getImageData(0, 0, w, h), dst = offctx.createImageData(w, h);
    const s = src.data, d = dst.data, kSz = Math.sqrt(kernel.length), half = Math.floor(kSz / 2);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0;
      for (let ky = 0; ky < kSz; ky++) for (let kx = 0; kx < kSz; kx++) {
        const ny = Math.max(0, Math.min(h - 1, y + ky - half)), nx = Math.max(0, Math.min(w - 1, x + kx - half));
        const idx = (ny * w + nx) * 4, k = kernel[ky * kSz + kx];
        r += s[idx] * k; g += s[idx + 1] * k; b += s[idx + 2] * k;
      }
      const i = (y * w + x) * 4;
      d[i] = Math.max(0, Math.min(255, r / div)); d[i + 1] = Math.max(0, Math.min(255, g / div));
      d[i + 2] = Math.max(0, Math.min(255, b / div)); d[i + 3] = s[i + 3];
    }
    offctx.putImageData(dst, 0, 0);
  };

  const getImg = () => offctx.getImageData(0, 0, w, h);
  const put    = (id: ImageData) => offctx.putImageData(id, 0, 0);

  if (type === 'grayscale') {
    const id = getImg();
    for (let i = 0; i < id.data.length; i += 4) { const v = id.data[i] * .299 + id.data[i + 1] * .587 + id.data[i + 2] * .114; id.data[i] = id.data[i + 1] = id.data[i + 2] = v; }
    put(id);
  } else if (type === 'invert') {
    const id = getImg();
    for (let i = 0; i < id.data.length; i += 4) { if (id.data[i + 3] === 0) continue; id.data[i] = 255 - id.data[i]; id.data[i + 1] = 255 - id.data[i + 1]; id.data[i + 2] = 255 - id.data[i + 2]; }
    put(id);
  } else if (type === 'sepia') {
    const id = getImg();
    for (let i = 0; i < id.data.length; i += 4) { const [r, g, b] = [id.data[i], id.data[i + 1], id.data[i + 2]]; id.data[i] = Math.min(255, r * .393 + g * .769 + b * .189); id.data[i + 1] = Math.min(255, r * .349 + g * .686 + b * .168); id.data[i + 2] = Math.min(255, r * .272 + g * .534 + b * .131); }
    put(id);
  } else if (type === 'blur')       conv([1,2,1,2,4,2,1,2,1], 16);
  else if (type === 'sharpen')      conv([0,-1,0,-1,5,-1,0,-1,0], 1);
  else if (type === 'emboss')       conv([-2,-1,0,-1,1,1,0,1,2], 1);
  else if (type === 'edgeDetect')   conv([-1,-1,-1,-1,8,-1,-1,-1,-1], 1);
  else if (type === 'brighten') {
    const id = getImg();
    for (let i = 0; i < id.data.length; i += 4) { if (!id.data[i + 3]) continue; id.data[i] = Math.min(255, id.data[i] + 30); id.data[i + 1] = Math.min(255, id.data[i + 1] + 30); id.data[i + 2] = Math.min(255, id.data[i + 2] + 30); }
    put(id);
  } else if (type === 'darken') {
    const id = getImg();
    for (let i = 0; i < id.data.length; i += 4) { if (!id.data[i + 3]) continue; id.data[i] = Math.max(0, id.data[i] - 30); id.data[i + 1] = Math.max(0, id.data[i + 1] - 30); id.data[i + 2] = Math.max(0, id.data[i + 2] - 30); }
    put(id);
  } else if (type === 'saturate' || type === 'desaturate') {
    const id = getImg(), amt = type === 'saturate' ? 1.4 : 0.4;
    for (let i = 0; i < id.data.length; i += 4) { const v = id.data[i] * .299 + id.data[i + 1] * .587 + id.data[i + 2] * .114; id.data[i] = Math.max(0, Math.min(255, v + (id.data[i] - v) * amt)); id.data[i + 1] = Math.max(0, Math.min(255, v + (id.data[i + 1] - v) * amt)); id.data[i + 2] = Math.max(0, Math.min(255, v + (id.data[i + 2] - v) * amt)); }
    put(id);
  } else if (type === 'flipH') {
    const tmp = createLayerCanvas(), tc = tmp.getContext('2d')!;
    tc.translate(w, 0); tc.scale(-1, 1); tc.drawImage(S.getOffscreen(), 0, 0);
    offctx.clearRect(0, 0, w, h); offctx.drawImage(tmp, 0, 0);
  } else if (type === 'flipV') {
    const tmp = createLayerCanvas(), tc = tmp.getContext('2d')!;
    tc.translate(0, h); tc.scale(1, -1); tc.drawImage(S.getOffscreen(), 0, 0);
    offctx.clearRect(0, 0, w, h); offctx.drawImage(tmp, 0, 0);
  } else if (type === 'rotate90') {
    // translate(w, 0) + rotate(+90°) rotates content so that what was the left
    // column becomes the top row.  For non-square canvases (w ≠ h) the old code
    // used a tmp canvas of size w×h (same as the source), which clips the rotated
    // image because the rotated dimensions are h×w.  Use a correctly-sized tmp.
    const tmp = document.createElement('canvas');
    tmp.width = h; tmp.height = w;  // rotated: width↔height swap
    const tc  = tmp.getContext('2d')!;
    tc.translate(h, 0); tc.rotate(Math.PI / 2);
    tc.drawImage(S.getOffscreen(), 0, 0);
    offctx.clearRect(0, 0, w, h); offctx.drawImage(tmp, 0, 0);
  }
}

// ── Swatches ──────────────────────────────────────────────────────────────
const DEFAULT_PALETTES: Record<string, string[]> = {
  material: ['#f44336','#e91e63','#9c27b0','#673ab7','#3f51b5','#2196f3','#03a9f4','#00bcd4','#009688','#4caf50','#8bc34a','#cddc39','#ffeb3b','#ffc107','#ff9800','#ff5722','#795548','#607d8b'],
  pastel:   ['#ffb3ba','#ffdfba','#ffffba','#baffc9','#bae1ff','#d5b3ff','#ffb3f0','#ffddb3','#b3f0ff','#b3ffcc','#f0ffb3','#ffb3b3','#c9b3ff','#b3fff0','#ffc9b3','#e8b3ff','#b3d4ff','#b3ffde'],
  neon:     ['#ff0090','#ff00ff','#00ff41','#00ffff','#ff6600','#ffff00','#0080ff','#8000ff','#ff0040','#00ff80','#ff8000','#40ff00','#0040ff','#ff4000','#00ff00','#ff00c0','#c0ff00','#0000ff'],
  earth:    ['#3b1e08','#5c3317','#8b5e3c','#a0785a','#c4956a','#d4b483','#e8d5b0','#c4a882','#7d6144','#504030','#2c1810','#6b4226','#9c6b3c','#b8860b','#8b6914','#6b5430','#4a3728','#9b7653'],
};

let userSwatches: string[] = JSON.parse(localStorage.getItem('spp_swatches') ?? '[]');

export function renderSwatches(): void {
  const grid = document.getElementById('swatch-grid');
  if (!grid) return;
  grid.innerHTML = '';
  userSwatches.forEach((hex, i) => {
    const el = document.createElement('div');
    el.className        = 'swatch-cell';
    el.style.background = hex;
    el.title            = hex;
    el.onclick          = () => { color1El.value = hex; };
    el.oncontextmenu    = e => { e.preventDefault(); userSwatches.splice(i, 1); _saveSwatches(); renderSwatches(); };
    grid.appendChild(el);
  });
}

export function addSwatch(): void {
  if (!userSwatches.includes(color1El.value)) { userSwatches.push(color1El.value); _saveSwatches(); renderSwatches(); }
}

function _saveSwatches(): void { localStorage.setItem('spp_swatches', JSON.stringify(userSwatches)); }

export function loadPalette(name: string, btn?: HTMLElement): void {
  document.querySelectorAll('.swatch-palette-btn').forEach(b => b.classList.remove('active'));
  btn?.classList.add('active');
  const colors = DEFAULT_PALETTES[name] ?? [];
  userSwatches = [...colors];
  _saveSwatches(); renderSwatches();
}
