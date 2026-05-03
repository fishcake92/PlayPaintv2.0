// =========================================================================
// state.ts — All mutable application state with typed setters
//
// PHASE 2 CHANGES:
//   - Added `glReady` flag (set by initRenderer after WebGL2 initialises)
//
// PHASE 3 CHANGES (pub-sub):
//   - Typed pub-sub (on / emit) added below.  Modules subscribe once on
//     boot instead of being called imperatively after every mutation.
//     Zero circular-import risk — state.ts still only imports types.ts.
//
//   Event keys and payload types:
//     'redraw'     — visual state changed; renderer should queue a frame
//     'layers'     — layer array / activeLayerIdx mutated; layer-list UI stale
//     'tool'       — active tool or freeMode changed; toolbar UI stale
//     'canvasSize' — canvasWidth / canvasHeight changed; status bar stale
// =========================================================================

import type { Layer, PendingPreview, SelectionRect, Point, HistoryEntry } from './types.js';

// ── Typed pub-sub ─────────────────────────────────────────────────────────

export type StateEventMap = {
  redraw:     void;
  layers:     void;
  tool:       void;
  canvasSize: void;
};

type Listener = () => void;
const _listeners = new Map<keyof StateEventMap, Set<Listener>>();

/** Subscribe to a state event. Returns an unsubscribe function. */
export function on<K extends keyof StateEventMap>(key: K, fn: Listener): () => void {
  if (!_listeners.has(key)) _listeners.set(key, new Set());
  _listeners.get(key)!.add(fn);
  return () => _listeners.get(key)?.delete(fn);
}

/** Emit a state event synchronously to all current subscribers. */
export function emit<K extends keyof StateEventMap>(key: K): void {
  _listeners.get(key)?.forEach(fn => fn());
}

// ── Tool ──────────────────────────────────────────────────────────────────
export let tool:     string = 'free';
export let freeMode: string = 'pen';
export function setTool(v: string):     void { tool     = v; emit('tool'); }
export function setFreeMode(v: string): void { freeMode = v; emit('tool'); }

// ── Drawing flags ─────────────────────────────────────────────────────────
export let drawing:      boolean = false;
export let fillShapes:   boolean = false;
export let isProcessing: boolean = false;
export let tolerance:    number  = 40;
export let blendMode:    string  = 'source-over';
export let usePressure:  boolean = false;

export function setDrawing(v: boolean):      void { drawing      = v; }
export function setFillShapes(v: boolean):   void { fillShapes   = v; }
export function setIsProcessing(v: boolean): void { isProcessing = v; }
export function setTolerance(v: number):     void { tolerance    = v; }
export function setBlendMode(v: string):     void { blendMode    = v; }
export function setUsePressure(v: boolean):  void { usePressure  = v; }

// ── Canvas dimensions ─────────────────────────────────────────────────────
export let canvasWidth:  number = 2000;
export let canvasHeight: number = 2000;
export let canvasPreset: string = 'Custom';

export function setCanvasWidth(v: number):  void { canvasWidth  = v; emit('canvasSize'); }
export function setCanvasHeight(v: number): void { canvasHeight = v; emit('canvasSize'); }
export function setCanvasPreset(v: string): void { canvasPreset = v; }

// ── Viewport ──────────────────────────────────────────────────────────────
export let scale:    number  = 1;
export let offsetX:  number  = 0;
export let offsetY:  number  = 0;
export let panning:  boolean = false;
export let panStart: Point   = { x: 0, y: 0 };

export function setScale(v: number):    void { scale   = v; }
export function setOffsetX(v: number):  void { offsetX = v; }
export function setOffsetY(v: number):  void { offsetY = v; }
export function setPanning(v: boolean): void { panning = v; }
export function setPanStart(v: Point):  void { panStart = v; }

// ── Render ────────────────────────────────────────────────────────────────
export let needsRedraw:    boolean              = false;
export let pendingPreview: PendingPreview | null = null;
// FIX (bug 1): blink-phase flag — toggled every 500 ms by the RAF loop in
// renderer.ts; read by drawTextPreview in text.ts to show/hide the cursor bar.
// Lives in state.ts to avoid a circular import between renderer ↔ text.
export let cursorVisible:  boolean              = true;

export function setNeedsRedraw(v: boolean):                  void { needsRedraw    = v; if (v) emit('redraw'); }
export function setPendingPreview(v: PendingPreview | null): void { pendingPreview = v; }
export function setCursorVisible(v: boolean):                void { cursorVisible  = v; }

// ── Phase 2: WebGL renderer readiness ────────────────────────────────────
// Set to true by initRenderer() in renderer.ts after WebGL2 initialises.
// Other modules can read this to decide between the GL and Canvas 2D path.
export let glReady: boolean = false;
export function setGLReady(v: boolean): void { glReady = v; }

// ── Gradient ──────────────────────────────────────────────────────────────
export let useGradient:   boolean = false;
export let gradientType:  string  = 'linear';
export let gradientAngle: number  = 180;

export function setUseGradient(v: boolean):  void { useGradient   = v; }
export function setGradientType(v: string):  void { gradientType  = v; }
export function setGradientAngle(v: number): void { gradientAngle = v; }

// ── Grid ──────────────────────────────────────────────────────────────────
export let showGrid: boolean = false;
export let gridSize: number  = 20;
export function setShowGrid(v: boolean): void { showGrid = v; }
export function setGridSize(v: number):  void { gridSize = v; }

// ── Drawing coords ────────────────────────────────────────────────────────
export let startX = 0, startY = 0, lastX = 0, lastY = 0;
export function setStartX(v: number): void { startX = v; }
export function setStartY(v: number): void { startY = v; }
export function setLastX(v: number):  void { lastX  = v; }
export function setLastY(v: number):  void { lastY  = v; }

// ── Stroke point recording (for Command Pattern replay) ───────────────────
export let strokePoints: Array<{ x: number; y: number; w?: number; h?: number }> = [];
export function setStrokePoints(v: typeof strokePoints): void { strokePoints = v; }
export function pushStrokePoint(p: typeof strokePoints[0]): void { strokePoints.push(p); }

// ── Selection ─────────────────────────────────────────────────────────────
export let selRect:      SelectionRect | null = null;
export let hasSelection: boolean = false;
export let selDrawing:   boolean = false;
export let selStart:     Point   | null = null;
export let marchOffset:  number  = 0;

export function setSelRect(v: SelectionRect | null): void { selRect      = v; }
export function setHasSelection(v: boolean):         void { hasSelection = v; }
export function setSelDrawing(v: boolean):           void { selDrawing   = v; }
export function setSelStart(v: Point | null):        void { selStart     = v; }
export function incMarchOffset(): void { marchOffset = (marchOffset + 1) % 40; }

// ── Layer system ──────────────────────────────────────────────────────────
export let layers:         Layer[] = [];
export let activeLayerIdx: number  = 0;
export let layerCounter:   number  = 0;

export function setLayers(v: Layer[]):        void { layers         = v; emit('layers'); }
export function setActiveLayerIdx(v: number): void { activeLayerIdx = v; emit('layers'); }
export function setLayerCounter(v: number):   void { layerCounter   = v; }

export function getOffscreen(): HTMLCanvasElement        { return layers[activeLayerIdx].canvas; }
export function getOffctx():    CanvasRenderingContext2D { return layers[activeLayerIdx].ctx; }

// ── History — Command Pattern + Checkpoints ───────────────────────────────
export const CHECKPOINT_INTERVAL = 20;  // checkpoint every 20 cmds (was 10) — halves blob count
export const MAX_UNDO            = 60;
export const MAX_REDO            = 60;  // redo stack cap — matches MAX_UNDO for full symmetry
export const RDP_EPSILON         = 0.5;

export let commandStack: HistoryEntry[] = [];
export let redoStack:    HistoryEntry[] = [];

export function setCommandStack(v: HistoryEntry[]): void { commandStack = v; }
export function setRedoStack(v: HistoryEntry[]):    void { redoStack    = v; }
