// =========================================================================
// renderer.ts — WebGL2 viewport, redraw pipeline, RAF loop, stroke buffer
//
// ARCHITECTURE (Phase 2):
//   1. Each layer owns an HTMLCanvasElement (CPU) + a WebGL texture (GPU).
//   2. On redraw, only dirty tiles are re-uploaded to the GPU (tiles.ts).
//   3. Layers are composited bottom-to-top into an off-screen FBO using
//      the composite shader (src-over, linear light blending).
//   4. A final FXAA pass blits the composited FBO to the display canvas.
//   5. Overlays (selection, bezier, text cursor, grid) are drawn on top
//      using a thin Canvas 2D overlay canvas — this avoids re-running the
//      full GL pipeline for UI elements that change every frame.
//
// FALLBACK:
//   If WebGL2 is unavailable, initWebGL() returns false and renderer.ts
//   falls back to the original Canvas 2D path automatically.
// =========================================================================

import * as S from './state.js';
import { on as onState } from './state.js';
import { canvas, zoomDisplay } from './dom.js';
import { drawBezierPreview } from './tools/bezier.js';
import { drawTextPreview } from './tools/text.js';
import { drawSelectionOverlay } from './tools/selection.js';
import { drawShape } from './tools/shapes.js';
import { createLayerCanvas } from './layers.js';
import {
  initWebGL, getGL, getCompositeProgram, getFXAAProgram, getQuadVAO,
  createLayerTexture, uploadLayerTexture, uploadLayerTextureTile,
  destroyLayerTexture, ensureCompositeFBO,
  type LayerTexture,
} from './webgl.js';
import {
  getDirtySet, markAllDirty, clearDirty, removeDirtySet,
  iterDirtyTiles, markBrushDirty,
} from './tiles.js';

// ── Blend mode string → integer map (matches uBlendMode in composite shader) ──
const BLEND_MODE_MAP: Record<string, number> = {
  'source-over':  0,
  'multiply':     1,
  'screen':       2,
  'overlay':      3,
  'darken':       4,
  'lighten':      5,
  'color-dodge':  6,
  'color-burn':   7,
  'hard-light':   8,
  'soft-light':   9,
  'difference':   10,
  'exclusion':    11,
  'hue':          12,
  'saturation':   13,
  'color':        14,
  'luminosity':   15,
};

// ── WebGL availability flag ───────────────────────────────────────────────

let _useWebGL = false;

// ── Overlay canvas (UI elements drawn on top of the WebGL output) ─────────
// A transparent Canvas 2D canvas stacked directly over the WebGL canvas.
// Only redrawn when tool overlays change — not every frame.

let _overlayCanvas: HTMLCanvasElement;
let _overlayCtx:    CanvasRenderingContext2D;

// ── Stroke buffer (CPU-side scratch pad, same as before) ──────────────────
let _strokeCanvas: HTMLCanvasElement;
let _strokeCtx:    CanvasRenderingContext2D;

// ── Per-layer GPU texture map ─────────────────────────────────────────────
// Keyed by layer.id (number).  Created on first redraw, destroyed on delete.
const _layerTextures = new Map<number, LayerTexture>();

// ── Ping-pong read FBO (for shader-side blend modes) ─────────────────────
// Holds a copy of the composite so non-src-over layers can read it as uDst.
let _readFBO:  WebGLFramebuffer | null = null;
let _readTex:  WebGLTexture     | null = null;
let _readFBOW = 0, _readFBOH = 0;

// ── FIX (bug 4): pooled blit read FBO — reused across all _blitFBO calls ──
// Previously _blitFBO created and deleted a new WebGLFramebuffer every call
// (once per non-source-over layer per frame).  Using a persistent object
// eliminates the per-frame alloc/free round-trip on the GPU driver.
let _blitReadFBO: WebGLFramebuffer | null = null;

// ── Eraser-mask FBO ───────────────────────────────────────────────────────
// FIX (eraser flash): during a live eraser stroke we need to show
// "active layer minus eraser alpha" composited normally, NOT destination-out
// applied to the already-composited FBO.
//
// Root cause of the flash: the old code called
//   gl.blendFuncSeparate(ZERO, ONE_MINUS_SRC_ALPHA, ...)
// on the composite FBO which already contains white paper.  commitStroke()
// applies destination-out to the transparent CPU layer canvas, then
// re-composites over white — a mathematically different operation.  The
// pixel values disagree for any partially-transparent stroke, causing a
// visible colour jump on mouseup.
//
// Fix: _buildErasedLayerTex() subtracts the eraser from the layer texture
// first (matching commitStroke() exactly), then the compositing loop uses
// that masked texture in place of the raw layer.
let _eraserFBO:  WebGLFramebuffer | null = null;
let _eraserTex:  WebGLTexture     | null = null;
let _eraserFBOW = 0, _eraserFBOH = 0;

// Set by _drawLiveContentWebGL(); consumed by the layer loop in _redrawWebGL().
// Non-null only while an eraser stroke is active.
let _liveErasedTex: WebGLTexture | null = null;

function ensureReadFBO(
  gl: WebGL2RenderingContext,
  w: number,
  h: number
): { fbo: WebGLFramebuffer; tex: WebGLTexture } {
  if (_readFBO && _readFBOW === w && _readFBOH === h) {
    return { fbo: _readFBO!, tex: _readTex! };
  }
  if (_readFBO) gl.deleteFramebuffer(_readFBO);
  if (_readTex) gl.deleteTexture(_readTex);

  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D, null);

  _readFBO = fbo; _readTex = tex; _readFBOW = w; _readFBOH = h;
  return { fbo, tex };
}

/**
 * Returns a texture = layerTex with eraserTex subtracted via destination-out
 * at the given opacity.  This is the GPU equivalent of:
 *
 *   offctx.globalCompositeOperation = 'destination-out';
 *   offctx.globalAlpha = opacity;
 *   offctx.drawImage(strokeCanvas, 0, 0);
 *
 * Operating on the layer texture (not the composite) ensures the live preview
 * is numerically identical to commitStroke(), eliminating the one-frame pop.
 *
 * The returned texture is owned by _eraserTex and is valid until the next call
 * or until the eraser FBO is reallocated.
 */
function _buildErasedLayerTex(
  gl: WebGL2RenderingContext,
  prog: ReturnType<typeof getCompositeProgram>,
  layerTex: WebGLTexture,
  eraserTex: WebGLTexture,
  opacity: number,
  w: number,
  h: number
): WebGLTexture {
  // Reallocate FBO/texture only when document size changes.
  if (!_eraserFBO || _eraserFBOW !== w || _eraserFBOH !== h) {
    if (_eraserFBO) gl.deleteFramebuffer(_eraserFBO);
    if (_eraserTex) gl.deleteTexture(_eraserTex);

    _eraserTex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, _eraserTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    _eraserFBO = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, _eraserFBO);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, _eraserTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);

    _eraserFBOW = w; _eraserFBOH = h;
  }

  gl.bindFramebuffer(gl.FRAMEBUFFER, _eraserFBO);
  gl.viewport(0, 0, w, h);

  // Step 1 — copy the layer texture as-is into the eraser FBO.
  // Use 1:1 document coordinates (uOffset = 0, uScale = 1).
  gl.disable(gl.BLEND);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, layerTex);
  gl.uniform1i(prog.uniforms['uBlendMode'], 0); // src-over copy
  gl.uniform1f(prog.uniforms['uOpacity'], 1.0);
  gl.uniform2f(prog.uniforms['uResolution'], w, h);
  gl.uniform2f(prog.uniforms['uDocSize'],    w, h);
  gl.uniform2f(prog.uniforms['uOffset'],     0, 0);
  gl.uniform1f(prog.uniforms['uScale'],      1.0);
  gl.bindVertexArray(getQuadVAO());
  gl.drawArrays(gl.TRIANGLES, 0, 6);

  // Step 2 — subtract eraser stroke with destination-out at `opacity`.
  // FIX (bug 3): blendFuncSeparate(ZERO, ONE_MINUS_SRC_ALPHA) uses the raw
  // src.a from the texture, ignoring uOpacity entirely.  Pre-scale src.a by
  // setting uOpacity so the composite shader multiplies it before the blend.
  // Blend equation becomes: dst.a = dst.a * (1 - src.a * opacity)  ✓
  gl.enable(gl.BLEND);
  gl.blendFuncSeparate(
    gl.ZERO, gl.ONE_MINUS_SRC_ALPHA,
    gl.ZERO, gl.ONE_MINUS_SRC_ALPHA,
  );
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, eraserTex);
  gl.uniform1f(prog.uniforms['uOpacity'], opacity);  // shader scales src.a by this
  gl.drawArrays(gl.TRIANGLES, 0, 6);

  // Restore src-over blending for the compositing loop that follows.
  gl.blendFuncSeparate(
    gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA,
    gl.ONE,       gl.ONE_MINUS_SRC_ALPHA,
  );
  gl.bindVertexArray(null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);

  return _eraserTex!;
}

/** Blit srcTex into dstFbo using WebGL2 native blitFramebuffer — no shader, no quality loss.
 *  FIX (bug 4): reuses a module-level _blitReadFBO instead of allocating a new
 *  WebGLFramebuffer on every call, eliminating per-frame GPU alloc/free overhead. */
function _blitFBO(
  gl: WebGL2RenderingContext,
  srcTex: WebGLTexture,
  dstFbo: WebGLFramebuffer,
  w: number,
  h: number
): void {
  if (!_blitReadFBO) _blitReadFBO = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, _blitReadFBO);
  gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, srcTex, 0);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dstFbo);
  gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
}

// ── Canvas 2D fallback context ────────────────────────────────────────────
let _ctx2d: CanvasRenderingContext2D | null = null;

// ── WebGL paper texture (1×1 white, for drawing doc background in FBO) ────
let _whiteTexture: WebGLTexture | null = null;

// ── Persistent stroke preview texture ────────────────────────────────────
let _strokeTexture:  WebGLTexture | null = null;
let _strokeTexW = 0, _strokeTexH = 0;

// ── Public: init stroke buffer ────────────────────────────────────────────

export function initStrokeBuffer(): void {
  _strokeCanvas = createLayerCanvas();
  _strokeCtx    = _strokeCanvas.getContext('2d') as CanvasRenderingContext2D;
}

export function getStrokeBuffer(): { strokeCanvas: HTMLCanvasElement; strokeCtx: CanvasRenderingContext2D } {
  return { strokeCanvas: _strokeCanvas, strokeCtx: _strokeCtx };
}

export function resizeStrokeBuffer(w: number, h: number): void {
  _strokeCanvas.width  = w;
  _strokeCanvas.height = h;
  _strokeCtx.clearRect(0, 0, w, h);
  if (_strokeTexture && _useWebGL) {
    const gl = getGL();
    gl.deleteTexture(_strokeTexture);
    _strokeTexture = null;
    _strokeTexW    = 0;
    _strokeTexH    = 0;
  }
}

// ── Bootstrap ─────────────────────────────────────────────────────────────

export function initRenderer(): void {
  _overlayCanvas = document.createElement('canvas');
  _overlayCanvas.style.cssText = 'position:absolute;top:0;left:0;pointer-events:none;';
  _overlayCtx = _overlayCanvas.getContext('2d')!;
  canvas.parentElement?.appendChild(_overlayCanvas);

  _useWebGL = initWebGL(canvas);

  if (_useWebGL) {
    S.setGLReady(true);
    const gl = getGL();
    _whiteTexture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, _whiteTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
      new Uint8Array([255, 255, 255, 255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindTexture(gl.TEXTURE_2D, null);
  } else {
    _ctx2d = canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
    console.warn('[Renderer] Using Canvas 2D fallback (WebGL2 unavailable)');
  }
}

// ── Canvas resolution ─────────────────────────────────────────────────────

export function setupCanvasResolution(): void {
  const dpr  = window.devicePixelRatio || 1;
  const cont = document.getElementById('canvas-container')!;
  const rect = cont.getBoundingClientRect();
  const dispW = Math.max(rect.width  || window.innerWidth,  100);
  const dispH = Math.max(rect.height || window.innerHeight, 100);

  canvas.width        = dispW * dpr;
  canvas.height       = dispH * dpr;
  canvas.style.width  = `${dispW}px`;
  canvas.style.height = `${dispH}px`;

  if (_overlayCanvas) {
    _overlayCanvas.width        = canvas.width;
    _overlayCanvas.height       = canvas.height;
    _overlayCanvas.style.width  = `${dispW}px`;
    _overlayCanvas.style.height = `${dispH}px`;
  }

  if (S.scale === 1 && (S.canvasWidth > dispW || S.canvasHeight > dispH)) {
    const fit = Math.min(dispW / S.canvasWidth, dispH / S.canvasHeight) * 0.9;
    S.setScale(Math.max(0.05, fit));
    S.setOffsetX((dispW - S.canvasWidth  * S.scale) / 2);
    S.setOffsetY((dispH - S.canvasHeight * S.scale) / 2);
    if (S.offsetX > 0) S.setOffsetX(Math.max(0, S.offsetX));
    if (S.offsetY > 0) S.setOffsetY(Math.max(0, S.offsetY));
  }

  if (_useWebGL) {
    const gl = getGL();
    gl.viewport(0, 0, canvas.width, canvas.height);
    // Recreate both FBOs at the new size — frees old GPU memory inside each fn
    ensureCompositeFBO(gl, canvas.width, canvas.height);
    ensureReadFBO(gl, canvas.width, canvas.height);
    for (const L of S.layers) markAllDirty(L.id, S.canvasWidth, S.canvasHeight);
  }

  redraw();
}

// ── Fit / zoom helpers ────────────────────────────────────────────────────

export function fitToScreen(): void {
  const dpr   = window.devicePixelRatio || 1;
  const dispW = canvas.width  / dpr;
  const dispH = canvas.height / dpr;
  const fit   = Math.min(dispW / S.canvasWidth, dispH / S.canvasHeight) * 0.9;
  S.setScale(Math.max(0.05, fit));
  S.setOffsetX((dispW - S.canvasWidth  * S.scale) / 2);
  S.setOffsetY((dispH - S.canvasHeight * S.scale) / 2);
  if (S.offsetX < 0) S.setOffsetX(0);
  if (S.offsetY < 0) S.setOffsetY(0);
  S.setNeedsRedraw(true);
}

export function resetView(): void { fitToScreen(); }

export function clampOffset(): void {
  const dpr  = window.devicePixelRatio || 1;
  const vw   = canvas.width  / dpr, vh = canvas.height / dpr;
  S.setOffsetX(Math.min(Math.max(S.offsetX, Math.min(vw - S.canvasWidth  * S.scale, 0)), 0));
  S.setOffsetY(Math.min(Math.max(S.offsetY, Math.min(vh - S.canvasHeight * S.scale, 0)), 0));
}

export function updateZoomDisplay(): void {
  if (zoomDisplay) zoomDisplay.textContent = `${Math.round(S.scale * 100)}%`;
}

export function zoomCanvas(factor: number): void {
  const dpr = window.devicePixelRatio || 1;
  const cw  = canvas.width / dpr, ch = canvas.height / dpr;
  const wx  = (cw / 2 - S.offsetX) / S.scale;
  const wy  = (ch / 2 - S.offsetY) / S.scale;
  const ns  = Math.max(0.05, Math.min(20, S.scale * factor));
  S.setScale(ns);
  S.setOffsetX(cw / 2 - wx * S.scale);
  S.setOffsetY(ch / 2 - wy * S.scale);
  clampOffset();
  S.setNeedsRedraw(true);
}

export function getMousePos(e: MouseEvent): { x: number; y: number } {
  return { x: (e.offsetX - S.offsetX) / S.scale, y: (e.offsetY - S.offsetY) / S.scale };
}

// ── Layer texture lifecycle ───────────────────────────────────────────────

export function registerLayerTexture(layerId: number): void {
  if (!_useWebGL) return;
  const gl = getGL();
  const lt = createLayerTexture(gl, S.canvasWidth, S.canvasHeight);
  _layerTextures.set(layerId, lt);
  markAllDirty(layerId, S.canvasWidth, S.canvasHeight);
}

export function unregisterLayerTexture(layerId: number): void {
  if (!_useWebGL) return;
  const lt = _layerTextures.get(layerId);
  if (lt) { destroyLayerTexture(getGL(), lt); _layerTextures.delete(layerId); }
  removeDirtySet(layerId);
}

export function markLayerDirty(
  layerId: number,
  cx: number, cy: number,
  radius: number
): void {
  if (!_useWebGL) return;
  markBrushDirty(layerId, cx, cy, radius, S.canvasWidth, S.canvasHeight);
}

export function markLayerFullyDirty(layerId: number): void {
  if (!_useWebGL) return;
  markAllDirty(layerId, S.canvasWidth, S.canvasHeight);
}

// ── Main redraw ───────────────────────────────────────────────────────────

export function redraw(): void {
  if (_useWebGL) {
    _redrawWebGL();
  } else {
    _redrawCanvas2D();
  }
  updateZoomDisplay();
  updateNavigator();
}

// ── WebGL redraw path ─────────────────────────────────────────────────────

function _redrawWebGL(): void {
  const gl    = getGL();
  const dpr   = window.devicePixelRatio || 1;
  const dispW = canvas.width;
  const dispH = canvas.height;

  // 1. Upload dirty tiles for every visible layer
  for (const L of S.layers) {
    if (!L.visible) continue;
    if (!_layerTextures.has(L.id)) registerLayerTexture(L.id);
    const lt = _layerTextures.get(L.id)!;
    const ds = getDirtySet(L.id);
    if (ds.size > 0) {
      if (ds.size > 8) {
        uploadLayerTexture(gl, lt, L.canvas);
      } else {
        for (const tile of iterDirtyTiles(L.id, S.canvasWidth, S.canvasHeight)) {
          uploadLayerTextureTile(gl, lt, L.canvas, tile.x, tile.y, tile.w, tile.h);
        }
      }
      clearDirty(L.id);
    }
  }

  // 2. Set up composite FBOs and shared GL state
  const fboA = ensureCompositeFBO(gl, dispW, dispH);
  const fboB = ensureReadFBO(gl, dispW, dispH);

  gl.bindFramebuffer(gl.FRAMEBUFFER, fboA.fbo);
  gl.viewport(0, 0, dispW, dispH);
  gl.clearColor(0.051, 0.067, 0.090, 1.0);
  gl.clear(gl.COLOR_BUFFER_BIT);

  gl.bindFramebuffer(gl.FRAMEBUFFER, fboB.fbo);
  gl.clearColor(0.051, 0.067, 0.090, 1.0);
  gl.clear(gl.COLOR_BUFFER_BIT);

  gl.enable(gl.BLEND);
  gl.blendFuncSeparate(
    gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA,
    gl.ONE,       gl.ONE_MINUS_SRC_ALPHA
  );

  const prog = getCompositeProgram();
  gl.useProgram(prog.program);
  gl.bindVertexArray(getQuadVAO());

  gl.uniform2f(prog.uniforms['uResolution'], dispW, dispH);
  gl.uniform2f(prog.uniforms['uDocSize'],    S.canvasWidth, S.canvasHeight);
  gl.uniform2f(prog.uniforms['uOffset'],     S.offsetX * dpr, S.offsetY * dpr);
  gl.uniform1f(prog.uniforms['uScale'],      S.scale * dpr);
  gl.uniform1i(prog.uniforms['uDst'],        1);
  gl.uniform1i(prog.uniforms['uTexture'],    0);

  // 3. White paper background — MUST bind fboA first so the paper quad is
  //    drawn into the composite FBO (fboA), not into fboB (the read/copy FBO).
  //    Previously _drawPaperShadow was called while fboB was still bound from
  //    the clear above, meaning the FXAA pass would read fboA with only the
  //    dark background colour (#0d1117) — no white paper, invisible document.
  gl.bindFramebuffer(gl.FRAMEBUFFER, fboA.fbo);
  _drawPaperShadow(gl, prog, dispW, dispH, dpr);

  // FIX (eraser flash): prepare the eraser-masked layer texture BEFORE the
  // compositing loop.  _prepareEraserTex() is a no-op for non-eraser strokes
  // and leaves _liveErasedTex null in that case.
  _prepareEraserTex(gl, prog, dispW, dispH, dpr);

  // _buildErasedLayerTex (called inside _prepareEraserTex when eraser is live)
  // sets the viewport to document size (w×h) and binds the eraser FBO.
  // We MUST restore the display viewport and re-bind fboA before the layer
  // loop runs, otherwise every layer draw call clips to document-pixel coords
  // inside the display-sized fboA — causing the canvas to disappear while the
  // eraser is held.
  gl.bindFramebuffer(gl.FRAMEBUFFER, fboA.fbo);
  gl.viewport(0, 0, dispW, dispH);

  // 4. Composite layers bottom-to-top.
  // When an eraser stroke is live, the active layer is swapped for the
  // pre-masked texture so the preview pixel-matches commitStroke().
  const activeLayerId  = S.layers[S.activeLayerIdx]?.id ?? -1;
  const eraserOverride = _liveErasedTex; // non-null only during eraser stroke

  for (const L of S.layers) {
    if (!L.visible) continue;
    const lt = _layerTextures.get(L.id);
    if (!lt) continue;

    // Substitute pre-erased texture for the active layer when eraser is live.
    const texToComposite = (eraserOverride !== null && L.id === activeLayerId)
      ? eraserOverride
      : lt.texture;

    const blendInt = BLEND_MODE_MAP[L.blendMode ?? 'source-over'] ?? 0;

    if (blendInt === 0) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboA.fbo);
      gl.enable(gl.BLEND);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texToComposite);
      gl.uniform1i(prog.uniforms['uBlendMode'], 0);
      gl.uniform1f(prog.uniforms['uOpacity'],   L.opacity);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    } else {
      _blitFBO(gl, fboA.tex, fboB.fbo, dispW, dispH);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboA.fbo);
      gl.disable(gl.BLEND);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texToComposite);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, fboB.tex);
      gl.uniform1i(prog.uniforms['uBlendMode'], blendInt);
      gl.uniform1f(prog.uniforms['uOpacity'],   L.opacity);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      gl.enable(gl.BLEND);
    }
  }

  // FIX (Bug 2): composite the non-eraser live stroke AFTER all layers so it
  // appears on top.  Previously this was called before the layer loop, which
  // meant every layer would overdraw the stroke — making live strokes invisible.
  // Eraser preview was already handled via layer substitution above.
  _compositeLiveStroke(gl, prog, fboA.fbo, dispW, dispH, dpr);

  gl.bindVertexArray(null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);

  // 5. FXAA pass → display canvas
  gl.viewport(0, 0, dispW, dispH);
  gl.disable(gl.BLEND);
  gl.clearColor(0.051, 0.067, 0.090, 1.0);
  gl.clear(gl.COLOR_BUFFER_BIT);

  const fxaaProg = getFXAAProgram();
  gl.useProgram(fxaaProg.program);
  gl.bindVertexArray(getQuadVAO());

  const { tex: compositeTex } = ensureCompositeFBO(gl, dispW, dispH);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, compositeTex);
  gl.uniform1i(fxaaProg.uniforms['uTexture'],    0);
  gl.uniform2f(fxaaProg.uniforms['uResolution'], dispW, dispH);
  gl.drawArrays(gl.TRIANGLES, 0, 6);

  gl.bindVertexArray(null);

  // 6. Overlay canvas (selection, bezier, text, grid, shape preview)
  _redrawOverlay(dpr);
}

function _drawPaperShadow(
  gl: WebGL2RenderingContext,
  prog: ReturnType<typeof getCompositeProgram>,
  dispW: number,
  dispH: number,
  dpr: number
): void {
  if (!_whiteTexture) return;
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, _whiteTexture);
  gl.uniform1i(prog.uniforms['uTexture'], 0);
  gl.uniform1i(prog.uniforms['uBlendMode'], 0); // must be src-over — previous frame's layer loop may leave a non-zero value
  gl.uniform1f(prog.uniforms['uOpacity'], 1.0);
  gl.disable(gl.BLEND);
  gl.drawArrays(gl.TRIANGLES, 0, 6);
  gl.enable(gl.BLEND);
  gl.blendFuncSeparate(
    gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA,
    gl.ONE,       gl.ONE_MINUS_SRC_ALPHA
  );
}

/**
 * ERASER-ONLY prep pass — called BEFORE the layer loop.
 *
 * Builds a masked copy of the active layer texture ("active layer minus eraser
 * alpha") and stores it in _liveErasedTex.  The compositing loop substitutes
 * this texture for the raw layer so the live erase preview is pixel-identical
 * to commitStroke().
 *
 * For non-eraser tools this function is a no-op and _liveErasedTex stays null.
 *
 * Previously named _drawLiveContentWebGL; the non-eraser stroke composite was
 * split out into _compositeLiveStroke (called AFTER the layer loop) to fix
 * Bug 2 (live stroke hidden beneath all layers).
 */
function _prepareEraserTex(
  gl: WebGL2RenderingContext,
  prog: ReturnType<typeof getCompositeProgram>,
  dispW: number,
  dispH: number,
  dpr: number
): void {
  _liveErasedTex = null; // always reset; non-null only when eraser is active

  if (!S.drawing || S.tool !== 'free') return;

  const sw = _strokeCanvas.width, sh = _strokeCanvas.height;

  // Allocate / reallocate the persistent stroke texture when dimensions change.
  if (!_strokeTexture || _strokeTexW !== sw || _strokeTexH !== sh) {
    if (_strokeTexture) gl.deleteTexture(_strokeTexture);
    _strokeTexture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, _strokeTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, sw, sh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    _strokeTexW = sw; _strokeTexH = sh;
  }

  // Upload stroke canvas pixels (CPU → GPU, no alloc this frame).
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, _strokeTexture);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, _strokeCanvas);

  const opacityEl = document.getElementById('opacity') as HTMLInputElement | null;
  const opacity   = opacityEl ? parseInt(opacityEl.value, 10) / 100 : 1.0;

  if (S.freeMode === 'eraser') {
    // FIX (eraser flash): do NOT apply destination-out to the composite FBO.
    // Instead, build "active layer - eraser" as a separate texture and let the
    // layer loop use it in place of the raw layer texture.  This matches
    // commitStroke() exactly and prevents the one-frame colour jump on mouseup.
    const activeLayer = S.layers[S.activeLayerIdx];
    const lt = activeLayer ? _layerTextures.get(activeLayer.id) : undefined;
    if (lt) {
      _liveErasedTex = _buildErasedLayerTex(
        gl, prog, lt.texture, _strokeTexture!, opacity, sw, sh
      );
      // _buildErasedLayerTex overrides uResolution/uDocSize/uOffset/uScale for
      // the 1:1 document blit — restore them now for the compositing loop.
      gl.useProgram(prog.program);
      gl.uniform2f(prog.uniforms['uResolution'], dispW, dispH);
      gl.uniform2f(prog.uniforms['uDocSize'],    S.canvasWidth, S.canvasHeight);
      gl.uniform2f(prog.uniforms['uOffset'],     S.offsetX * dpr, S.offsetY * dpr);
      gl.uniform1f(prog.uniforms['uScale'],      S.scale * dpr);
    }
    // Layer loop handles everything else — nothing to draw here.
  }
  // Non-eraser case is handled by _compositeLiveStroke after the layer loop.
}

/**
 * NON-ERASER stroke composite — called AFTER the layer loop.
 *
 * Composites the in-progress pen/brush/spray stroke on top of fboA so it
 * appears above all layers.  This is a no-op when no stroke is active or when
 * the active tool is the eraser (handled by layer substitution instead).
 *
 * Split from _drawLiveContentWebGL to fix Bug 2: calling the composite before
 * the layer loop caused every layer to render on top of the stroke.
 */
function _compositeLiveStroke(
  gl: WebGL2RenderingContext,
  prog: ReturnType<typeof getCompositeProgram>,
  compositeFBO: WebGLFramebuffer,
  dispW: number,
  dispH: number,
  dpr: number
): void {
  if (!S.drawing || S.tool !== 'free' || S.freeMode === 'eraser') return;
  if (!_strokeTexture) return; // texture allocated by _prepareEraserTex; bail if missing

  const opacityEl = document.getElementById('opacity') as HTMLInputElement | null;
  const opacity   = opacityEl ? parseInt(opacityEl.value, 10) / 100 : 1.0;

  // Non-eraser: composite stroke on top of fboA with source-over.
  gl.bindFramebuffer(gl.FRAMEBUFFER, compositeFBO);
  gl.viewport(0, 0, dispW, dispH);
  gl.uniform1i(prog.uniforms['uBlendMode'],   0);   // source-over — must be explicit; previous frame's layer loop may have left a non-zero value
  gl.uniform1i(prog.uniforms['uTexture'],    0);
  gl.uniform1f(prog.uniforms['uOpacity'],    opacity);
  gl.uniform2f(prog.uniforms['uResolution'], dispW, dispH);
  gl.uniform2f(prog.uniforms['uDocSize'],    S.canvasWidth, S.canvasHeight);
  gl.uniform2f(prog.uniforms['uOffset'],     S.offsetX * dpr, S.offsetY * dpr);
  gl.uniform1f(prog.uniforms['uScale'],      S.scale * dpr);
  gl.enable(gl.BLEND);
  gl.blendFuncSeparate(
    gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA,
    gl.ONE,       gl.ONE_MINUS_SRC_ALPHA
  );
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, _strokeTexture);
  gl.bindVertexArray(getQuadVAO());
  gl.drawArrays(gl.TRIANGLES, 0, 6);
}

// ── Overlay canvas redraw ─────────────────────────────────────────────────

function _redrawOverlay(dpr: number): void {
  if (!_overlayCtx) return;
  const oc = _overlayCtx;
  oc.setTransform(1, 0, 0, 1, 0, 0);
  oc.clearRect(0, 0, _overlayCanvas.width, _overlayCanvas.height);
  oc.setTransform(S.scale * dpr, 0, 0, S.scale * dpr, S.offsetX * dpr, S.offsetY * dpr);

  oc.save();
  oc.shadowBlur    = 14 / S.scale;
  oc.shadowColor   = 'rgba(0,0,0,0.45)';
  oc.shadowOffsetX = 0;
  oc.shadowOffsetY = 0;
  oc.strokeStyle   = 'rgba(255,255,255,0.01)';
  oc.lineWidth     = 1 / S.scale;
  oc.strokeRect(0, 0, S.canvasWidth, S.canvasHeight);
  oc.restore();

  if (S.hasSelection)      drawSelectionOverlay(oc);
  if (S.tool === 'text')   drawTextPreview(oc);
  if (S.tool === 'bezier') drawBezierPreview(oc);
  if (S.showGrid)          _drawGridOverlay(oc, S.scale);

  if (S.pendingPreview) {
    const p = S.pendingPreview;
    oc.save();
    oc.globalCompositeOperation = S.blendMode as GlobalCompositeOperation;
    oc.strokeStyle = p.strokeStyle;
    oc.fillStyle   = p.fillStyle;
    oc.globalAlpha = p.alpha;
    oc.lineWidth   = p.lineWidth;
    drawShape(oc, p.tool, p.x1, p.y1, p.x2, p.y2, p.w, p.h);
    oc.restore();
  }
}

// ── Canvas 2D fallback path ───────────────────────────────────────────────

function _redrawCanvas2D(): void {
  if (!_ctx2d) return;
  const tc  = _ctx2d;
  const dpr = window.devicePixelRatio || 1;

  tc.setTransform(1, 0, 0, 1, 0, 0);
  tc.fillStyle = '#0d1117';
  tc.fillRect(0, 0, canvas.width, canvas.height);
  tc.setTransform(S.scale * dpr, 0, 0, S.scale * dpr, S.offsetX * dpr, S.offsetY * dpr);

  tc.save();
  tc.fillStyle   = '#fff';
  tc.shadowBlur  = 10 / S.scale;
  tc.shadowColor = 'rgba(0,0,0,.3)';
  tc.fillRect(0, 0, S.canvasWidth, S.canvasHeight);
  tc.restore();

  const opacityEl   = document.getElementById('opacity') as HTMLInputElement | null;
  const strokeOp    = opacityEl ? parseInt(opacityEl.value, 10) / 100 : 1;
  const isLiveErase = S.drawing && S.tool === 'free' && S.freeMode === 'eraser';
  const activeId    = S.layers[S.activeLayerIdx]?.id;

  for (const L of S.layers) {
    if (!L.visible) continue;
    tc.save();
    tc.globalAlpha                = L.opacity;
    tc.globalCompositeOperation   = (L.blendMode ?? 'source-over') as GlobalCompositeOperation;

    // FIX (eraser flash): apply erase to the layer in a temp canvas before
    // compositing, not to the already-composited display canvas.  This matches
    // commitStroke() (destination-out on CPU layer → composite normally) and
    // eliminates the one-frame visual pop on mouseup.
    if (isLiveErase && L.id === activeId) {
      const tmp    = document.createElement('canvas');
      tmp.width    = S.canvasWidth;
      tmp.height   = S.canvasHeight;
      const tc2    = tmp.getContext('2d')!;
      tc2.drawImage(L.canvas, 0, 0);                       // copy layer
      tc2.globalAlpha              = strokeOp;
      tc2.globalCompositeOperation = 'destination-out';
      tc2.drawImage(_strokeCanvas, 0, 0);                  // subtract eraser
      tc.drawImage(tmp, 0, 0);                             // composite result
    } else {
      tc.drawImage(L.canvas, 0, 0);
    }
    tc.restore();
  }

  // Non-eraser live stroke overlay
  if (S.drawing && S.tool === 'free' && S.freeMode !== 'eraser') {
    tc.save();
    tc.globalAlpha              = strokeOp;
    tc.globalCompositeOperation = S.blendMode as GlobalCompositeOperation;
    tc.drawImage(_strokeCanvas, 0, 0);
    tc.restore();
  }

  if (S.pendingPreview) {
    const p = S.pendingPreview;
    tc.save();
    tc.globalCompositeOperation = S.blendMode as GlobalCompositeOperation;
    tc.strokeStyle = p.strokeStyle; tc.fillStyle = p.fillStyle;
    tc.globalAlpha = p.alpha;       tc.lineWidth  = p.lineWidth;
    drawShape(tc, p.tool, p.x1, p.y1, p.x2, p.y2, p.w, p.h);
    tc.restore();
  }

  if (S.hasSelection)      drawSelectionOverlay(tc);
  if (S.tool === 'text')   drawTextPreview(tc);
  if (S.tool === 'bezier') drawBezierPreview(tc);
  if (S.showGrid)          _drawGridOverlay(tc, S.scale);
}

// ── Grid overlay ──────────────────────────────────────────────────────────

function _drawGridOverlay(tc: CanvasRenderingContext2D, s: number): void {
  tc.save();
  tc.strokeStyle = 'rgba(100,116,139,.35)';
  tc.lineWidth   = Math.max(0.4, 0.8 / s);
  for (let x = 0; x <= S.canvasWidth;  x += S.gridSize) {
    tc.beginPath(); tc.moveTo(x, 0); tc.lineTo(x, S.canvasHeight); tc.stroke();
  }
  for (let y = 0; y <= S.canvasHeight; y += S.gridSize) {
    tc.beginPath(); tc.moveTo(0, y); tc.lineTo(S.canvasWidth, y); tc.stroke();
  }
  tc.restore();
}

// ── Navigator ─────────────────────────────────────────────────────────────

const _NAV_THROTTLE_MS = 100;
let   _lastNavComposite = 0;

function updateNavigator(): void {
  const mini = document.getElementById('mini-preview-canvas') as HTMLCanvasElement | null;
  if (!mini) return;
  const mc = mini.getContext('2d')!;
  const mw = mini.offsetWidth || 160, mh = mini.offsetHeight || 120;

  const now = Date.now();
  if ((now - _lastNavComposite) >= _NAV_THROTTLE_MS) {
    _lastNavComposite = now;
    // Scale canvas buffer by devicePixelRatio so it's crisp on HiDPI screens.
    const dpr = window.devicePixelRatio || 1;
    mini.width  = mw * dpr;
    mini.height = mh * dpr;
    mini.style.width  = `${mw}px`;
    mini.style.height = `${mh}px`;
    mc.setTransform(dpr, 0, 0, dpr, 0, 0);

    const ratio = Math.min(mw / S.canvasWidth, mh / S.canvasHeight);
    const nw = S.canvasWidth * ratio, nh = S.canvasHeight * ratio;
    const nx = (mw - nw) / 2, ny = (mh - nh) / 2;

    mc.clearRect(0, 0, mw, mh);
    mc.fillStyle = '#fff'; mc.fillRect(nx, ny, nw, nh);

    for (const L of S.layers) {
      if (!L.visible) continue;
      mc.save();
      mc.globalAlpha = L.opacity;
      mc.globalCompositeOperation = (L.blendMode ?? 'source-over') as GlobalCompositeOperation;
      mc.drawImage(L.canvas, 0, 0, S.canvasWidth, S.canvasHeight, nx, ny, nw, nh);
      mc.restore();
    }
  }

  const vp = document.getElementById('nav-viewport');
  if (!vp) return;
  const dpr = window.devicePixelRatio || 1;
  const cw  = canvas.width / dpr, ch = canvas.height / dpr;
  const ratio2 = Math.min(mw / S.canvasWidth, mh / S.canvasHeight);
  const nw2 = S.canvasWidth * ratio2, nh2 = S.canvasHeight * ratio2;
  const nx2 = (mw - nw2) / 2,  ny2 = (mh - nh2) / 2;
  const vx  = nx2 + (-S.offsetX / S.scale) * ratio2;
  const vy  = ny2 + (-S.offsetY / S.scale) * ratio2;
  const vw  = (cw / S.scale) * ratio2, vh = (ch / S.scale) * ratio2;
  const cx2 = Math.max(nx2, Math.min(nx2 + nw2, vx));
  const cy2 = Math.max(ny2, Math.min(ny2 + nh2, vy));
  vp.style.left   = `${cx2}px`;
  vp.style.top    = `${cy2}px`;
  vp.style.width  = `${Math.max(4, Math.min(vw, nx2 + nw2 - cx2))}px`;
  vp.style.height = `${Math.max(4, Math.min(vh, ny2 + nh2 - cy2))}px`;
}

// ── RAF loop ──────────────────────────────────────────────────────────────

const CURSOR_BLINK_MS = 500;  // matches standard OS cursor blink rate
let _lastBlinkRedraw  = 0;    // timestamp of last blink-triggered redraw
let _prevToolWasText  = false; // FIX (bug 5): detect tool-entry to reset blink phase
// cursorVisible lives in state.ts to avoid a circular import with text.ts.

export function startRenderLoop(): void {
  // Subscribe to state events that require a repaint.
  // 'redraw' is emitted by setNeedsRedraw(true) — the flag is already set
  // so the loop will pick it up on the next RAF tick without extra work.
  // 'layers' and 'tool' changes always need a visual refresh.
  onState('layers', () => S.setNeedsRedraw(true));
  onState('tool',   () => S.setNeedsRedraw(true));

  function loop(now: DOMHighResTimeStamp): void {
    const isText = S.tool === 'text';

    // FIX (bug 5): reset blink state whenever the text tool is freshly entered
    // so the cursor appears immediately and doesn't skip up to 500 ms.
    if (isText && !_prevToolWasText) {
      _lastBlinkRedraw = now;
      S.setCursorVisible(true);
      S.setNeedsRedraw(true);
    }
    _prevToolWasText = isText;

    // FIX (bug 1): toggle cursorVisible each blink interval so drawTextPreview
    // alternately shows and hides the cursor bar — previously it always drew it.
    if (isText && now - _lastBlinkRedraw >= CURSOR_BLINK_MS) {
      _lastBlinkRedraw = now;
      S.setCursorVisible(!S.cursorVisible);
      S.setNeedsRedraw(true);
    }
    if (S.needsRedraw) { redraw(); S.setNeedsRedraw(false); }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
}
