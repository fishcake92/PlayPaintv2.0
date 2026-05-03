// =========================================================================
// tools/bezier.ts — Bézier curve tool state machine
// States: 0=idle 1=start placed 2=dragging CP1 3=dragging CP2 4=fine-tune
// =========================================================================

import * as S from '../state.js';
import type { Point } from '../types.js';
import { getColor1, getBrushSize, getOpacity } from '../dom.js';
import { buildFillStyle } from './shapes.js';
import { saveSnapshot } from '../history.js';
import { markLayerFullyDirty } from '../renderer.js';

// ── Module-level state ────────────────────────────────────────────────────
export let bezierState:  number       = 0;
export let bzStart:      Point | null = null;
export let bzEnd:        Point | null = null;
export let bzCtrl:       Point | null = null;
export let bzCtrl2:      Point | null = null;
export let bzMousePos:   Point | null = null;
export let bzDragTarget: string | null = null;

export function setBezierState(v: number):        void { bezierState  = v; }
export function setBzStart(v: Point | null):      void { bzStart      = v; }
export function setBzEnd(v: Point | null):        void { bzEnd        = v; }
export function setBzCtrl(v: Point | null):       void { bzCtrl       = v; }
export function setBzCtrl2(v: Point | null):      void { bzCtrl2      = v; }
export function setBzMousePos(v: Point | null):   void { bzMousePos   = v; }
export function setBzDragTarget(v: string | null): void { bzDragTarget = v; }

const HIT_RADIUS = 10; // screen-space px

// ── Hit test ──────────────────────────────────────────────────────────────
export function bzHitTest(pos: Point): string | null {
  const pts: Record<string, Point | null> = {
    start: bzStart, end: bzEnd, cp1: bzCtrl, cp2: bzCtrl2,
  };
  for (const [key, p] of Object.entries(pts)) {
    if (!p) continue;
    const dx = (p.x - pos.x) * S.scale;
    const dy = (p.y - pos.y) * S.scale;
    if (Math.sqrt(dx * dx + dy * dy) < HIT_RADIUS) return key;
  }
  return null;
}

// ── Preview ───────────────────────────────────────────────────────────────
export function drawBezierPreview(tc: CanvasRenderingContext2D): void {
  if (bezierState === 0 || !bzStart) return;
  tc.save();

  const cp1 = bzCtrl  ?? bzEnd ?? bzMousePos;
  const cp2 = bzCtrl2 ?? cp1;

  if (bezierState === 1 && bzMousePos) {
    tc.strokeStyle = getColor1();
    tc.lineWidth   = getBrushSize();
    tc.globalAlpha = getOpacity() * 0.6;
    tc.setLineDash([6 / S.scale, 4 / S.scale]);
    tc.beginPath();
    tc.moveTo(bzStart.x, bzStart.y);
    tc.lineTo(bzMousePos.x, bzMousePos.y);
    tc.stroke();
    tc.setLineDash([]);
  } else if (bezierState >= 2 && bzEnd && cp1 && cp2) {
    tc.strokeStyle              = getColor1();
    tc.lineWidth                = getBrushSize();
    tc.globalAlpha              = getOpacity();
    tc.globalCompositeOperation = S.blendMode as GlobalCompositeOperation;
    tc.lineCap = 'round'; tc.lineJoin = 'round';
    tc.beginPath();
    tc.moveTo(bzStart.x, bzStart.y);
    tc.bezierCurveTo(cp1.x, cp1.y, cp2.x, cp2.y, bzEnd.x, bzEnd.y);
    tc.stroke();
  }

  // Control arms
  tc.globalCompositeOperation = 'source-over';
  tc.strokeStyle = 'rgba(99,179,237,0.6)';
  tc.lineWidth   = 1 / S.scale;
  tc.setLineDash([3 / S.scale, 3 / S.scale]);
  tc.globalAlpha = 0.8;
  if (bzCtrl && bzStart) {
    tc.beginPath(); tc.moveTo(bzStart.x, bzStart.y); tc.lineTo(bzCtrl.x, bzCtrl.y); tc.stroke();
  }
  if (bzCtrl2 && bzEnd) {
    tc.beginPath(); tc.moveTo(bzEnd.x, bzEnd.y); tc.lineTo(bzCtrl2.x, bzCtrl2.y); tc.stroke();
  }
  tc.setLineDash([]);

  // Handle dots
  const r = 6 / S.scale;
  [
    { p: bzStart,  color: '#60a5fa', filled: true  },
    { p: bzEnd,    color: '#60a5fa', filled: true  },
    { p: bzCtrl,   color: '#a78bfa', filled: false },
    { p: bzCtrl2,  color: '#f472b6', filled: false },
  ].forEach(({ p, color, filled }) => {
    if (!p) return;
    tc.globalAlpha = 1;
    tc.strokeStyle = color;
    tc.fillStyle   = filled ? color : 'rgba(15,23,42,0.7)';
    tc.lineWidth   = 1.5 / S.scale;
    tc.beginPath(); tc.arc(p.x, p.y, r, 0, Math.PI * 2);
    tc.fill(); tc.stroke();
  });

  tc.restore();
}

// ── Commit / cancel ───────────────────────────────────────────────────────
export function commitBezier(): void {
  if (!bzStart || !bzEnd) return;
  const cp1 = bzCtrl  ?? bzEnd;
  const cp2 = bzCtrl2 ?? cp1;
  const offctx = S.getOffctx();
  offctx.save();
  offctx.strokeStyle              = getColor1();
  offctx.fillStyle                = buildFillStyle(offctx, bzStart.x, bzStart.y, bzEnd.x, bzEnd.y) as string;
  offctx.lineWidth                = getBrushSize();
  offctx.globalAlpha              = getOpacity();
  offctx.globalCompositeOperation = S.blendMode as GlobalCompositeOperation;
  offctx.lineCap = 'round'; offctx.lineJoin = 'round';
  offctx.beginPath();
  offctx.moveTo(bzStart.x, bzStart.y);
  offctx.bezierCurveTo(cp1.x, cp1.y, cp2.x, cp2.y, bzEnd.x, bzEnd.y);
  offctx.stroke();
  offctx.restore();

  // Phase 2: bezier pixels written to CPU canvas — sync GPU texture next frame
  markLayerFullyDirty(S.layers[S.activeLayerIdx].id);

  saveSnapshot({
    type: 'bezier', layerIdx: S.activeLayerIdx,
    start: { ...bzStart }, end: { ...bzEnd },
    cp1: { ...cp1 }, cp2: { ...cp2 },
    color: getColor1(), size: getBrushSize(),
    opacity: getOpacity(), blendMode: S.blendMode,
  });

  _reset();
  S.setNeedsRedraw(true);
}

export function cancelBezier(): void {
  _reset();
  S.setNeedsRedraw(true);
}

function _reset(): void {
  bzStart = bzEnd = bzCtrl = bzCtrl2 = bzMousePos = null;
  bezierState = 0;
  bzDragTarget = null;
}
