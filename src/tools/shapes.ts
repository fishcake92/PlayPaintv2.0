// =========================================================================
// tools/shapes.ts — Shape drawing engine & gradient fill builders
// =========================================================================

import * as S from '../state.js';
import { getColor1, getColor2 } from '../dom.js';

// ── Gradient (uses current UI state) ─────────────────────────────────────
export function buildFillStyle(
  context: CanvasRenderingContext2D,
  x1: number, y1: number,
  x2: number, y2: number
): string | CanvasGradient {
  if (!S.useGradient) return getColor1();
  return buildFillStyleDirect(
    context, S.gradientType, x1, y1, x2, y2,
    getColor1(), getColor2(), S.gradientAngle
  );
}

// ── Gradient (explicit params, used by history replay) ────────────────────
export function buildFillStyleDirect(
  context: CanvasRenderingContext2D,
  type: string,
  x1: number, y1: number,
  x2: number, y2: number,
  col1: string, col2: string,
  angle: number
): string | CanvasGradient {
  const w = x2 - x1, h = y2 - y1;
  const cx = x1 + w / 2, cy = y1 + h / 2;

  if (type === 'radial') {
    const r = Math.sqrt(w * w + h * h) / 2;
    const g = context.createRadialGradient(cx, cy, 0, cx, cy, r || 1);
    g.addColorStop(0, col1); g.addColorStop(1, col2);
    return g;
  }
  const rad = (angle || 180) * Math.PI / 180;
  const hw  = Math.abs(w) / 2 || 1, hh = Math.abs(h) / 2 || 1;
  const gx  = Math.cos(rad) * hw,   gy = Math.sin(rad) * hh;
  const g   = context.createLinearGradient(cx - gx, cy - gy, cx + gx, cy + gy);
  g.addColorStop(0, col1); g.addColorStop(1, col2);
  return g;
}

// ── Shape engine ──────────────────────────────────────────────────────────
export function drawShape(
  context: CanvasRenderingContext2D,
  shape: string,
  x1: number, y1: number,
  x2: number, y2: number,
  w: number, h: number
): void {
  context.lineCap  = 'round';
  context.lineJoin = 'round';
  context.beginPath();

  switch (shape) {
    case 'rect':
      context.rect(x1, y1, w, h);
      break;

    case 'roundrect': {
      const r = Math.min(Math.abs(w), Math.abs(h)) * 0.15;
      context.roundRect(x1, y1, w, h, r);
      break;
    }

    case 'circle': {
      const cx = x1 + w / 2, cy = y1 + h / 2;
      context.arc(cx, cy, Math.min(Math.abs(w), Math.abs(h)) / 2, 0, Math.PI * 2);
      break;
    }

    case 'ellipse':
      context.ellipse(x1 + w / 2, y1 + h / 2, Math.abs(w / 2), Math.abs(h / 2), 0, 0, Math.PI * 2);
      break;

    case 'line':
      context.moveTo(x1, y1); context.lineTo(x2, y2);
      break;

    case 'triangle':
      context.moveTo(x1 + w / 2, y1); context.lineTo(x2, y2); context.lineTo(x1, y2);
      context.closePath();
      break;

    case 'diamond': {
      const cx = x1 + w / 2, cy = y1 + h / 2;
      context.moveTo(cx, y1); context.lineTo(x2, cy);
      context.lineTo(cx, y2); context.lineTo(x1, cy);
      context.closePath();
      break;
    }

    case 'star': {
      const cx = x1 + w / 2, cy = y1 + h / 2;
      const outer = Math.min(Math.abs(w), Math.abs(h)) / 2;
      const inner = outer * 0.4;
      for (let i = 0; i < 10; i++) {
        const a = i * Math.PI / 5 - Math.PI / 2;
        const r = i % 2 === 0 ? outer : inner;
        i === 0
          ? context.moveTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r)
          : context.lineTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
      }
      context.closePath();
      break;
    }

    case 'pentagon': {
      const cx = x1 + w / 2, cy = y1 + h / 2;
      const r  = Math.min(Math.abs(w), Math.abs(h)) / 2;
      for (let i = 0; i < 5; i++) {
        const a = i * 2 * Math.PI / 5 - Math.PI / 2;
        i === 0
          ? context.moveTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r)
          : context.lineTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
      }
      context.closePath();
      break;
    }

    case 'hexagon': {
      const cx = x1 + w / 2, cy = y1 + h / 2;
      const r  = Math.min(Math.abs(w), Math.abs(h)) / 2;
      for (let i = 0; i < 6; i++) {
        const a = i * 2 * Math.PI / 6;
        i === 0
          ? context.moveTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r)
          : context.lineTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
      }
      context.closePath();
      break;
    }

    case 'arrow': {
      const hw    = Math.abs(w), hh = Math.abs(h);
      const sx    = w >= 0 ? x1 : x2, sy = h >= 0 ? y1 : y2;
      const ex    = w >= 0 ? x2 : x1;
      const hLen  = Math.min(hw, hh) * 0.4;
      const shaft = hh * 0.35;
      const sy1   = sy + hh / 2 - shaft / 2;
      const sy2   = sy + hh / 2 + shaft / 2;
      context.moveTo(sx,        sy1);
      context.lineTo(ex - hLen, sy1);
      context.lineTo(ex - hLen, sy + hh / 2 - shaft);
      context.lineTo(ex,        sy + hh / 2);
      context.lineTo(ex - hLen, sy + hh / 2 + shaft);
      context.lineTo(ex - hLen, sy2);
      context.lineTo(sx,        sy2);
      context.closePath();
      break;
    }
  }

  if (S.fillShapes && shape !== 'line') context.fill();
  context.stroke();
}
