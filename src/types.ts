// =========================================================================
// types.ts — Shared TypeScript interfaces and type aliases
// =========================================================================

// ── Layer ─────────────────────────────────────────────────────────────────

export interface Layer {
  canvas:    HTMLCanvasElement;
  ctx:       CanvasRenderingContext2D;
  name:      string;
  visible:   boolean;
  locked?:   boolean;        // when true, drawing is blocked on this layer
  opacity:   number;         // 0–1
  blendMode: string;         // CSS blend mode string, e.g. 'source-over'
  id:        number;         // stable unique ID, never reused after deletion
}

// ── Viewport / geometry ───────────────────────────────────────────────────

export interface Point {
  x: number;
  y: number;
}

export interface SelectionRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

// ── Pending shape preview ─────────────────────────────────────────────────

export interface PendingPreview {
  tool:        string;
  x1:          number;
  y1:          number;
  x2:          number;
  y2:          number;
  w:           number;
  h:           number;
  strokeStyle: string;
  fillStyle:   string | CanvasGradient;
  alpha:       number;
  lineWidth:   number;
}

// ── History ───────────────────────────────────────────────────────────────

export interface HistoryEntry {
  cmd:        HistoryCommand;
  checkpoint: Checkpoint | null;
}

export interface Checkpoint {
  blobs:          Blob[];
  activeLayerIdx: number;
  layerMeta:      { name: string; visible: boolean; locked?: boolean; opacity: number; blendMode: string; id: number }[];
  layerCounter:   number;
}

export type HistoryCommand =
  | { type: 'canvasInit' }
  | { type: 'addLayer';       name?: string }
  | { type: 'deleteLayer';    wasIdx: number }
  | { type: 'duplicateLayer'; srcIdx: number }
  | { type: 'mergeDown';      aboveIdx: number; belowIdx: number }
  | { type: 'flattenAll' }
  | { type: 'moveLayer';      fromIdx: number; toIdx: number }
  | { type: 'layerMeta';      idx: number; name?: string; visible?: boolean; locked?: boolean; opacity?: number; blendMode?: string }
  | {
      type:      'free';
      layerIdx:  number;
      points:    { x: number; y: number; w?: number; h?: number }[];
      color:     string;
      size:      number;
      mode:      string;
      opacity:   number;
      blendMode: string;
    }
  | {
      type:         'shape';
      layerIdx:     number;
      tool:         string;
      x1:           number;
      y1:           number;
      x2:           number;
      y2:           number;
      color:        string;
      fillColor:    string | null;
      fillGradient: { type: string; x1: number; y1: number; x2: number; y2: number; col1: string; col2: string; angle: number } | null;
      size:         number;
      opacity:      number;
      blendMode:    string;
      fillShapes:   boolean;
    }
  | {
      type:      'bezier';
      layerIdx:  number;
      start:     Point;
      end:       Point;
      cp1:       Point | null;
      cp2:       Point | null;
      color:     string;
      size:      number;
      opacity:   number;
      blendMode: string;
    }
  | {
      type:      'text';
      layerIdx:  number;
      text:      string;
      x:         number;
      y:         number;
      font:      string;
      color:     string;
      opacity:   number;
      blendMode: string;
    }
  | {
      type:      'fill';
      layerIdx:  number;
      x:         number;
      y:         number;
      color:     string;
      tol:       number;
      opacity:   number;
      useGrad:   boolean;
      gradType:  string;
      gradAngle: number;
      col2:      string;
    }
  | { type: 'filter';   layerIdx: number; blob: Blob }
  | { type: 'clear';    layerIdx: number }
  | { type: 'clearSel'; layerIdx: number; rect: SelectionRect }
  | { type: 'crop';     perLayerBlobs: Blob[] };
