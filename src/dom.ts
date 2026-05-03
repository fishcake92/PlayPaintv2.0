// =========================================================================
// dom.ts — Typed DOM element references and basic value accessors
// =========================================================================

function req<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing DOM element: #${id}`);
  return el as T;
}

function opt<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

// ── Display canvas ────────────────────────────────────────────────────────
export const canvas = req<HTMLCanvasElement>('canvas');

// ── Color inputs ──────────────────────────────────────────────────────────
export const color1El = req<HTMLInputElement>('col');
export const color2El = req<HTMLInputElement>('col2');

// ── Sliders ───────────────────────────────────────────────────────────────
export const toleranceSlider = req<HTMLInputElement>('tolerance-slider');
export const toleranceValEl  = req<HTMLElement>('toleranceVal');
export const brushSizeSlider = req<HTMLInputElement>('brushSize');
export const brushSizeValEl  = opt<HTMLElement>('brushSizeVal');
export const opacitySlider   = req<HTMLInputElement>('opacity');
export const opacityValEl    = opt<HTMLElement>('opacityVal');

// ── Status / display ──────────────────────────────────────────────────────
export const currentToolDisp = opt<HTMLElement>('current-tool-display');
export const zoomDisplay     = opt<HTMLElement>('zoom-level');
export const mousePosDisplay = opt<HTMLElement>('mouse-pos');

// ── Value accessors ───────────────────────────────────────────────────────
export function getBrushSize(): number { return parseInt(brushSizeSlider.value, 10); }
export function getOpacity():   number { return parseInt(opacitySlider.value, 10) / 100; }
export function getColor1():    string { return color1El.value; }
export function getColor2():    string { return color2El.value; }
