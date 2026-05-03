// =========================================================================
// webgl.ts — WebGL2 context bootstrap, shader compilation, texture utilities
//
// RESPONSIBILITIES:
//   - Create and own the WebGL2 rendering context
//   - Compile / link GLSL shader programs
//   - Allocate and update per-layer textures
//   - Provide helpers consumed by renderer.ts, tiles.ts, and paint.ts
// =========================================================================

// ── Types ─────────────────────────────────────────────────────────────────

export interface GLProgram {
  program:  WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
  attribs:  Record<string, number>;
}

export interface LayerTexture {
  texture: WebGLTexture;
  width:   number;
  height:  number;
  dirty:   boolean; // true → needs upload from CPU canvas before next composite
}

// ── Module-level GL state ─────────────────────────────────────────────────

let _gl:        WebGL2RenderingContext | null = null;
let _canvas:    HTMLCanvasElement      | null = null;

// Shader programs
let _compositeProgram: GLProgram | null = null;
let _fxaaProgram:      GLProgram | null = null;

// Full-screen quad (positions + UVs in one interleaved VBO)
let _quadVAO: WebGLVertexArrayObject | null = null;
let _quadVBO: WebGLBuffer            | null = null;

// Framebuffer used for off-screen compositing before the FXAA pass
let _compositeFBO:     WebGLFramebuffer | null = null;
let _compositeTexture: WebGLTexture     | null = null;
let _compositeFBOW = 0, _compositeFBOH = 0;

// ── Initialisation ────────────────────────────────────────────────────────

/**
 * Call once on DOMContentLoaded.
 * Creates a WebGL2 context on `displayCanvas` with MSAA hints and
 * compiles all shader programs.
 *
 * Returns true on success, false if WebGL2 is unavailable (caller should
 * fall back to Canvas 2D).
 */
export function initWebGL(displayCanvas: HTMLCanvasElement): boolean {
  _canvas = displayCanvas;

  const contextAttribs: WebGLContextAttributes = {
    antialias:              true,   // hardware MSAA — free quality boost
    alpha:                  false,  // opaque back-buffer; avoids premult issues
    premultipliedAlpha:     false,
    preserveDrawingBuffer:  false,  // we redraw every frame
    powerPreference:        'high-performance',
    desynchronized:         true,   // reduce input latency where supported
  };

  const gl = displayCanvas.getContext('webgl2', contextAttribs) as WebGL2RenderingContext | null;
  if (!gl) {
    console.warn('[WebGL] WebGL2 not available — falling back to Canvas 2D');
    return false;
  }
  _gl = gl;

  // Linear filtering is the default for our use; nearest for pixel-art mode
  // is set per-texture when needed.
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  // UNPACK_FLIP_Y_WEBGL is intentionally NOT set.
  // The vertex shader uses a ndc.y flip so aUV.y=0 lands at screen-top,
  // and texImage2D without flip stores canvas row-0 (top) at texture y=0
  // which is sampled by vUV.y=0 — giving correct top→top mapping.

  // Compile programs
  _compositeProgram = _buildProgram(gl, _COMPOSITE_VERT, _COMPOSITE_FRAG, {
    uniforms: ['uTexture', 'uDst', 'uOpacity', 'uBlendMode', 'uResolution',
               'uDocSize', 'uOffset', 'uScale'],
    attribs:  ['aPosition', 'aUV'],
  });

  _fxaaProgram = _buildProgram(gl, _FXAA_VERT, _FXAA_FRAG, {
    uniforms: ['uTexture', 'uResolution'],
    attribs:  ['aPosition', 'aUV'],
  });

  if (!_compositeProgram || !_fxaaProgram) {
    console.error('[WebGL] Shader compilation failed');
    return false;
  }

  _buildQuad(gl);
  console.log('[WebGL] WebGL2 initialised ✓ (MSAA + FXAA)');
  return true;
}

/** Return the live GL context (throws if initWebGL was never called). */
export function getGL(): WebGL2RenderingContext {
  if (!_gl) throw new Error('[WebGL] Context not initialised — call initWebGL() first');
  return _gl;
}

export function getCompositeProgram(): GLProgram {
  if (!_compositeProgram) throw new Error('[WebGL] Composite program not ready');
  return _compositeProgram;
}

export function getFXAAProgram(): GLProgram {
  if (!_fxaaProgram) throw new Error('[WebGL] FXAA program not ready');
  return _fxaaProgram;
}

export function getQuadVAO(): WebGLVertexArrayObject {
  if (!_quadVAO) throw new Error('[WebGL] Quad VAO not ready');
  return _quadVAO;
}

// ── Texture management ────────────────────────────────────────────────────

/**
 * Allocate a new RGBA8 texture the same size as the document canvas.
 * The texture is blank (zeroed) until uploadLayerTexture() is called.
 */
export function createLayerTexture(
  gl: WebGL2RenderingContext,
  width: number,
  height: number
): LayerTexture {
  const texture = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(
    gl.TEXTURE_2D, 0, gl.RGBA8,
    width, height, 0,
    gl.RGBA, gl.UNSIGNED_BYTE, null
  );
  // Bilinear filtering — good for painting at arbitrary zoom
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.bindTexture(gl.TEXTURE_2D, null);

  return { texture, width, height, dirty: true };
}

/**
 * Upload pixel data from a CPU-side HTMLCanvasElement into an existing
 * LayerTexture.  Only call when `dirty === true` to avoid redundant uploads.
 *
 * We use getImageData → Uint8Array rather than passing the HTMLCanvasElement
 * directly to texSubImage2D.  The direct-canvas form has an implicit Y-flip
 * whose magnitude depends on the canvas height; using a typed array gives an
 * explicit, flip-free mapping: canvas row Y → texture row Y.  This matches
 * the tile-upload convention so readPixelFromTexture is consistent for all
 * regions of the texture.
 */
export function uploadLayerTexture(
  gl: WebGL2RenderingContext,
  lt: LayerTexture,
  source: HTMLCanvasElement
): void {
  const imageData = source.getContext('2d')!.getImageData(0, 0, lt.width, lt.height);
  gl.bindTexture(gl.TEXTURE_2D, lt.texture);
  gl.texSubImage2D(
    gl.TEXTURE_2D, 0,
    0, 0, lt.width, lt.height,
    gl.RGBA, gl.UNSIGNED_BYTE,
    imageData.data
  );
  gl.bindTexture(gl.TEXTURE_2D, null);
  lt.dirty = false;
}

/**
 * Upload only a rectangular sub-region of the layer texture (tile update).
 * x, y, w, h are in document pixels.
 *
 * Uses getImageData → Uint8Array so the Y convention is identical to
 * uploadLayerTexture: source row Y → texture row Y.  The old scratch-canvas
 * approach had an implicit Y-flip proportional to the TILE height (not the
 * full texture height), which made readPixelFromTexture return the wrong row
 * for any tile that wasn't the full height of the texture.
 */
export function uploadLayerTextureTile(
  gl: WebGL2RenderingContext,
  lt: LayerTexture,
  source: HTMLCanvasElement,
  x: number,
  y: number,
  w: number,
  h: number
): void {
  const imageData = source.getContext('2d')!.getImageData(x, y, w, h);
  gl.bindTexture(gl.TEXTURE_2D, lt.texture);
  gl.texSubImage2D(
    gl.TEXTURE_2D, 0,
    x, y, w, h,
    gl.RGBA, gl.UNSIGNED_BYTE,
    imageData.data
  );
  gl.bindTexture(gl.TEXTURE_2D, null);
}

/** Free GPU memory for a layer that has been deleted. */
export function destroyLayerTexture(
  gl: WebGL2RenderingContext,
  lt: LayerTexture
): void {
  gl.deleteTexture(lt.texture);
}

// ── Off-screen composite FBO ──────────────────────────────────────────────

/**
 * Ensure the intermediate FBO used for compositing is the right size.
 * Called by renderer.ts whenever the display canvas is resized.
 */
export function ensureCompositeFBO(
  gl: WebGL2RenderingContext,
  w: number,
  h: number
): { fbo: WebGLFramebuffer; tex: WebGLTexture } {
  if (_compositeFBO && _compositeFBOW === w && _compositeFBOH === h) {
    return { fbo: _compositeFBO!, tex: _compositeTexture! };
  }

  // Cleanup old resources
  if (_compositeFBO)     gl.deleteFramebuffer(_compositeFBO);
  if (_compositeTexture) gl.deleteTexture(_compositeTexture);

  // Create new texture + FBO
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

  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  if (status !== gl.FRAMEBUFFER_COMPLETE) {
    console.error('[WebGL] Composite FBO incomplete:', status);
  }

  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D, null);

  _compositeFBO     = fbo;
  _compositeTexture = tex;
  _compositeFBOW    = w;
  _compositeFBOH    = h;

  return { fbo, tex };
}

// ── Pixel readback (for eyedropper / flood fill) ──────────────────────────

/**
 * Read a single RGBA pixel from a layer texture at document coordinates
 * (x, y).  Used by eyedropper and flood fill instead of getImageData().
 *
 * Note: readPixels is synchronous and stalls the GPU pipeline — keep calls
 * rare (only on user click, not every frame).
 */
export function readPixelFromTexture(
  gl: WebGL2RenderingContext,
  lt: LayerTexture,
  x: number,
  y: number
): Uint8Array {
  // Bind a temporary FBO pointing at the texture
  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, lt.texture, 0);

  const pixel = new Uint8Array(4);
  // Both uploadLayerTexture and uploadLayerTextureTile now use getImageData
  // typed arrays, giving a direct mapping: canvas/doc row Y → texture row Y.
  // readPixels origin is the FBO bottom-left; for a texture-backed FBO,
  // y=0 reads texture row 0 = doc row 0 (top).  No Y-flip needed.
  gl.readPixels(Math.floor(x), Math.floor(y), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);

  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.deleteFramebuffer(fbo);
  return pixel;
}

/**
 * Read a full layer's pixel data back to CPU for flood fill.
 * Returns a flat RGBA Uint8Array of size (width * height * 4).
 *
 * This is expensive — only call when a fill operation starts, not per-frame.
 */
export function readLayerPixels(
  gl: WebGL2RenderingContext,
  lt: LayerTexture
): Uint8Array {
  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, lt.texture, 0);

  const buf = new Uint8Array(lt.width * lt.height * 4);
  gl.readPixels(0, 0, lt.width, lt.height, gl.RGBA, gl.UNSIGNED_BYTE, buf);

  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.deleteFramebuffer(fbo);
  return buf;
}

// ── Internal helpers ──────────────────────────────────────────────────────

function _buildProgram(
  gl: WebGL2RenderingContext,
  vertSrc: string,
  fragSrc: string,
  spec: { uniforms: string[]; attribs: string[] }
): GLProgram | null {
  const vert = _compileShader(gl, gl.VERTEX_SHADER,   vertSrc);
  const frag = _compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  if (!vert || !frag) return null;

  const program = gl.createProgram()!;
  gl.attachShader(program, vert);
  gl.attachShader(program, frag);
  gl.linkProgram(program);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.error('[WebGL] Program link error:', gl.getProgramInfoLog(program));
    gl.deleteProgram(program);
    return null;
  }

  gl.deleteShader(vert);
  gl.deleteShader(frag);

  const uniforms: Record<string, WebGLUniformLocation | null> = {};
  for (const name of spec.uniforms) {
    uniforms[name] = gl.getUniformLocation(program, name);
  }

  const attribs: Record<string, number> = {};
  for (const name of spec.attribs) {
    attribs[name] = gl.getAttribLocation(program, name);
  }

  return { program, uniforms, attribs };
}

function _compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  src: string
): WebGLShader | null {
  const shader = gl.createShader(type)!;
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    console.error('[WebGL] Shader compile error:', gl.getShaderInfoLog(shader));
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

/**
 * Build a single VAO + VBO for a full-screen quad.
 * Layout: [x, y, u, v] — 4 floats per vertex, 6 vertices (2 triangles).
 */
function _buildQuad(gl: WebGL2RenderingContext): void {
  // NDC positions + UV coordinates.
  // Without UNPACK_FLIP_Y: canvas row-0 (top) → texture v=0.
  // The composite vertex shader flips NDC Y so vUV.y=0 → screen top.
  // This keeps texture sampling consistent: vUV=0 means doc-top = screen-top.
  const verts = new Float32Array([
  // x      y     u    v
    -1.0,  -1.0,  0.0, 0.0,
     1.0,  -1.0,  1.0, 0.0,
    -1.0,   1.0,  0.0, 1.0,
    -1.0,   1.0,  0.0, 1.0,
     1.0,  -1.0,  1.0, 0.0,
     1.0,   1.0,  1.0, 1.0,
  ]);

  _quadVAO = gl.createVertexArray()!;
  _quadVBO = gl.createBuffer()!;

  gl.bindVertexArray(_quadVAO);
  gl.bindBuffer(gl.ARRAY_BUFFER, _quadVBO);
  gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);

  const STRIDE = 4 * Float32Array.BYTES_PER_ELEMENT;
  // aPosition — vec2 at offset 0
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, STRIDE, 0);
  // aUV — vec2 at offset 8
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 2, gl.FLOAT, false, STRIDE, 2 * Float32Array.BYTES_PER_ELEMENT);

  gl.bindVertexArray(null);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
}

// ── GLSL Sources ──────────────────────────────────────────────────────────

// ── Composite pass ────────────────────────────────────────────────────────
// Draws one layer texture over the current framebuffer contents using
// standard src-over (Porter-Duff) blending in linear light space.

const _COMPOSITE_VERT = /* glsl */`#version 300 es
precision highp float;
layout(location = 0) in vec2 aPosition;
layout(location = 1) in vec2 aUV;

// Viewport transform — maps document space → NDC
// uOffset: pan offset in CSS pixels
// uScale:  zoom level
// uResolution: display canvas size in physical pixels (width, height)
// uDocSize:    document size in document pixels (width, height)
uniform vec2  uResolution;
uniform vec2  uDocSize;
uniform vec2  uOffset;   // CSS pixels
uniform float uScale;

out vec2 vUV;

void main() {
  // The full-screen quad covers [-1,1]×[-1,1] in NDC.
  // We want to map the document rectangle into that space
  // respecting the current pan/zoom.

  // Document rectangle corners in CSS pixels
  // (uOffset is top-left of document in CSS pixel space)
  vec2 docMin = uOffset;
  vec2 docMax = uOffset + uDocSize * uScale;

  // Map the quad's [0,1] UV to document CSS pixel position
  vec2 cssPos = mix(docMin, docMax, aUV);

  // Convert CSS pixels → NDC (flip Y because CSS Y goes down, GL Y goes up)
  // uResolution is in physical pixels; divide by DPR is handled by caller
  vec2 ndc = (cssPos / uResolution) * 2.0 - 1.0;
  ndc.y = -ndc.y;

  vUV = aUV;
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const _COMPOSITE_FRAG = /* glsl */`#version 300 es
precision highp float;

// uTexture: the layer being composited (source)
// uDst:     the current composite FBO contents (destination) — read for blend math
uniform sampler2D uTexture;
uniform sampler2D uDst;
uniform float     uOpacity;
uniform int       uBlendMode;
// Blend mode integers match the order in BLEND_MODE_MAP in renderer.ts:
//  0  source-over   (Normal)
//  1  multiply
//  2  screen
//  3  overlay
//  4  darken
//  5  lighten
//  6  color-dodge
//  7  color-burn
//  8  hard-light
//  9  soft-light
// 10  difference
// 11  exclusion
// 12  hue
// 13  saturation
// 14  color
// 15  luminosity

in  vec2 vUV;
out vec4 fragColor;

// ── sRGB helpers ──────────────────────────────────────────────────────────
vec3 toLinear(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c));
}
vec3 toSRGB(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

// ── Separable blend helpers ───────────────────────────────────────────────
float blendMultiply(float s, float d) { return s * d; }
float blendScreen(float s, float d)   { return s + d - s * d; }
float blendOverlay(float s, float d)  {
  return d < 0.5 ? 2.0 * s * d : 1.0 - 2.0 * (1.0 - s) * (1.0 - d);
}
float blendDarken(float s, float d)   { return min(s, d); }
float blendLighten(float s, float d)  { return max(s, d); }
float blendColorDodge(float s, float d) {
  return (s >= 1.0) ? 1.0 : min(1.0, d / (1.0 - s));
}
float blendColorBurn(float s, float d) {
  return (s <= 0.0) ? 0.0 : max(0.0, 1.0 - (1.0 - d) / s);
}
float blendHardLight(float s, float d) { return blendOverlay(d, s); }
float blendSoftLight(float s, float d) {
  if (s <= 0.5) {
    return d - (1.0 - 2.0*s) * d * (1.0 - d);
  } else {
    float dw = (d <= 0.25)
      ? ((16.0*d - 12.0)*d + 4.0)*d
      : sqrt(d);
    return d + (2.0*s - 1.0) * (dw - d);
  }
}
float blendDifference(float s, float d) { return abs(d - s); }
float blendExclusion(float s, float d)  { return s + d - 2.0*s*d; }

vec3 applySeparable(int mode, vec3 s, vec3 d) {
  if (mode == 1) return vec3(blendMultiply(s.r,d.r),  blendMultiply(s.g,d.g),  blendMultiply(s.b,d.b));
  if (mode == 2) return vec3(blendScreen(s.r,d.r),    blendScreen(s.g,d.g),    blendScreen(s.b,d.b));
  if (mode == 3) return vec3(blendOverlay(s.r,d.r),   blendOverlay(s.g,d.g),   blendOverlay(s.b,d.b));
  if (mode == 4) return vec3(blendDarken(s.r,d.r),    blendDarken(s.g,d.g),    blendDarken(s.b,d.b));
  if (mode == 5) return vec3(blendLighten(s.r,d.r),   blendLighten(s.g,d.g),   blendLighten(s.b,d.b));
  if (mode == 6) return vec3(blendColorDodge(s.r,d.r),blendColorDodge(s.g,d.g),blendColorDodge(s.b,d.b));
  if (mode == 7) return vec3(blendColorBurn(s.r,d.r), blendColorBurn(s.g,d.g), blendColorBurn(s.b,d.b));
  if (mode == 8) return vec3(blendHardLight(s.r,d.r), blendHardLight(s.g,d.g), blendHardLight(s.b,d.b));
  if (mode == 9) return vec3(blendSoftLight(s.r,d.r), blendSoftLight(s.g,d.g), blendSoftLight(s.b,d.b));
  if (mode == 10) return vec3(blendDifference(s.r,d.r),blendDifference(s.g,d.g),blendDifference(s.b,d.b));
  if (mode == 11) return vec3(blendExclusion(s.r,d.r), blendExclusion(s.g,d.g), blendExclusion(s.b,d.b));
  return s; // fallback
}

// ── Non-separable (hue/sat/color/luminosity) ──────────────────────────────
float lum(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
vec3  clipColor(vec3 c) {
  float l = lum(c), mn = min(min(c.r,c.g),c.b), mx = max(max(c.r,c.g),c.b);
  if (mn < 0.0) c = l + (c - l) * l / (l - mn);
  if (mx > 1.0) c = l + (c - l) * (1.0 - l) / (mx - l);
  return c;
}
vec3 setLum(vec3 c, float lm) { return clipColor(c + (lm - lum(c))); }
float sat(vec3 c) { return max(max(c.r,c.g),c.b) - min(min(c.r,c.g),c.b); }
vec3  setSat(vec3 c, float s) {
  // Sort indices so cMin≤cMid≤cMax
  float cMin = min(min(c.r,c.g),c.b);
  float cMax = max(max(c.r,c.g),c.b);
  if (cMax == cMin) return vec3(0.0);
  // Remap each channel
  vec3 r;
  r.r = (c.r == cMin) ? 0.0 : (c.r == cMax) ? s : s * (c.r - cMin) / (cMax - cMin);
  r.g = (c.g == cMin) ? 0.0 : (c.g == cMax) ? s : s * (c.g - cMin) / (cMax - cMin);
  r.b = (c.b == cMin) ? 0.0 : (c.b == cMax) ? s : s * (c.b - cMin) / (cMax - cMin);
  return r;
}

vec3 blendHue(vec3 s, vec3 d)        { return setLum(setSat(s, sat(d)), lum(d)); }
vec3 blendSaturation(vec3 s, vec3 d) { return setLum(setSat(d, sat(s)), lum(d)); }
vec3 blendColor(vec3 s, vec3 d)      { return setLum(s, lum(d)); }
vec3 blendLuminosity(vec3 s, vec3 d) { return setLum(d, lum(s)); }

// ── Main ──────────────────────────────────────────────────────────────────
void main() {
  // Source layer pixel (sRGB texture → linear for math)
  vec4 srcRaw = texture(uTexture, vUV);
  float srcA  = srcRaw.a * uOpacity;
  vec3  srcLin = toLinear(srcRaw.rgb);

  // Early-out: fully transparent source contributes nothing
  if (srcA < 0.0001) {
    discard;
  }

  // source-over with GL hardware blending (mode 0) — no dst read needed
  if (uBlendMode == 0) {
    fragColor = vec4(srcLin, srcA);
    return;
  }

  // All other modes: read current destination from FBO texture
  vec4 dstRaw = texture(uDst, vUV);
  vec3 dstLin = toLinear(dstRaw.rgb);
  float dstA  = dstRaw.a;

  // Apply the blend formula to get the mixed RGB
  vec3 blended;
  if      (uBlendMode >= 12) {
    // Non-separable group
    if      (uBlendMode == 12) blended = blendHue(srcLin, dstLin);
    else if (uBlendMode == 13) blended = blendSaturation(srcLin, dstLin);
    else if (uBlendMode == 14) blended = blendColor(srcLin, dstLin);
    else                       blended = blendLuminosity(srcLin, dstLin);
  } else {
    blended = applySeparable(uBlendMode, srcLin, dstLin);
  }

  // Porter-Duff source-over composite with the blended colour:
  //   out_rgb = blended * srcA + dstLin * dstA * (1 - srcA)
  //   out_a   = srcA + dstA * (1 - srcA)
  float outA   = srcA + dstA * (1.0 - srcA);
  vec3  outLin = (outA < 0.0001)
    ? vec3(0.0)
    : (blended * srcA + dstLin * dstA * (1.0 - srcA)) / outA;

  // Back to sRGB for storage
  fragColor = vec4(toSRGB(outLin), outA);
}
`;

// ── FXAA pass ─────────────────────────────────────────────────────────────
// Applied as a final post-process over the fully composited image.
// Implements the Nvidia FXAA 3.11 simplified variant.

const _FXAA_VERT = /* glsl */`#version 300 es
precision highp float;
layout(location = 0) in vec2 aPosition;
layout(location = 1) in vec2 aUV;
out vec2 vUV;
void main() {
  vUV = aUV;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`;

const _FXAA_FRAG = /* glsl */`#version 300 es
precision highp float;

uniform sampler2D uTexture;
uniform vec2      uResolution;  // display canvas pixel dimensions

in  vec2 vUV;
out vec4 fragColor;

// Luminance weight (perceptual)
float luma(vec3 rgb) {
  return dot(rgb, vec3(0.299, 0.587, 0.114));
}

void main() {
  vec2 texel = 1.0 / uResolution;

  // Sample 3×3 neighbourhood
  vec3 rgbNW = texture(uTexture, vUV + vec2(-1.0, -1.0) * texel).rgb;
  vec3 rgbNE = texture(uTexture, vUV + vec2( 1.0, -1.0) * texel).rgb;
  vec3 rgbSW = texture(uTexture, vUV + vec2(-1.0,  1.0) * texel).rgb;
  vec3 rgbSE = texture(uTexture, vUV + vec2( 1.0,  1.0) * texel).rgb;
  vec3 rgbM  = texture(uTexture, vUV).rgb;

  float lumaNW = luma(rgbNW);
  float lumaNE = luma(rgbNE);
  float lumaSW = luma(rgbSW);
  float lumaSE = luma(rgbSE);
  float lumaM  = luma(rgbM);

  float lumaMin = min(lumaM, min(min(lumaNW, lumaNE), min(lumaSW, lumaSE)));
  float lumaMax = max(lumaM, max(max(lumaNW, lumaNE), max(lumaSW, lumaSE)));
  float lumaRange = lumaMax - lumaMin;

  // Skip low-contrast regions (no edge)
  const float EDGE_THRESHOLD     = 0.0625;
  const float EDGE_THRESHOLD_MIN = 0.0312;
  if (lumaRange < max(EDGE_THRESHOLD_MIN, lumaMax * EDGE_THRESHOLD)) {
    fragColor = vec4(rgbM, 1.0);
    return;
  }

  // Gradient direction
  vec2 dir = vec2(
    -((lumaNW + lumaNE) - (lumaSW + lumaSE)),
     ((lumaNW + lumaSW) - (lumaNE + lumaSE))
  );

  float dirReduce = max(
    (lumaNW + lumaNE + lumaSW + lumaSE) * 0.25 * 0.125,
    0.0078125
  );
  float rcpDirMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);
  dir = clamp(dir * rcpDirMin, vec2(-8.0), vec2(8.0)) * texel;

  vec3 rgbA = 0.5 * (
    texture(uTexture, vUV + dir * (1.0 / 3.0 - 0.5)).rgb +
    texture(uTexture, vUV + dir * (2.0 / 3.0 - 0.5)).rgb
  );
  vec3 rgbB = rgbA * 0.5 + 0.25 * (
    texture(uTexture, vUV + dir * -0.5).rgb +
    texture(uTexture, vUV + dir *  0.5).rgb
  );

  float lumaB = luma(rgbB);
  if ((lumaB < lumaMin) || (lumaB > lumaMax)) {
    fragColor = vec4(rgbA, 1.0);
  } else {
    fragColor = vec4(rgbB, 1.0);
  }
}
`;
