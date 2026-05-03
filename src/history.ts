// =========================================================================
// history.ts — Command stack, undo/redo, checkpoint capture, replay engine
//
// PHASE 2 CHANGES vs original:
//   - replayCommands() calls markLayerFullyDirty() on every restored layer
//     after a checkpoint is applied, so GPU textures sync on undo/redo.
//   - executeCommand() calls markLayerFullyDirty() after any command that
//     writes pixels directly to a layer canvas (free, shape, bezier, text,
//     fill, filter, clear, clearSel, crop, mergeDown, duplicateLayer).
//   - registerLayerTexture() / unregisterLayerTexture() called wherever
//     layers are created or destroyed inside executeCommand().
// =========================================================================

import * as S from './state.js';
import { createLayerCanvas, restoreLayerFromBlob } from './layers.js';
import { drawShape, buildFillStyleDirect } from './tools/shapes.js';
import { scheduleAutoSave } from './persistence.js';
import {
  registerLayerTexture,
  unregisterLayerTexture,
  markLayerFullyDirty,
} from './renderer.js';
import type { HistoryEntry, HistoryCommand, Layer, Checkpoint } from './types.js';

// ── RDP stroke simplification ─────────────────────────────────────────────
export function rdpSimplify(pts: { x: number; y: number }[], epsilon: number): { x: number; y: number }[] {
  if (pts.length < 3) return pts;
  let maxDist = 0, maxIdx = 0;
  const first = pts[0], last = pts[pts.length - 1];
  const dx = last.x - first.x, dy = last.y - first.y, len = Math.sqrt(dx * dx + dy * dy) || 1;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = Math.abs(dy * pts[i].x - dx * pts[i].y + last.x * first.y - last.y * first.x) / len;
    if (d > maxDist) { maxDist = d; maxIdx = i; }
  }
  if (maxDist > epsilon) {
    const l = rdpSimplify(pts.slice(0, maxIdx + 1), epsilon);
    const r = rdpSimplify(pts.slice(maxIdx), epsilon);
    return [...l.slice(0, -1), ...r];
  }
  return [first, last];
}

// ── Checkpoint capture ────────────────────────────────────────────────────
export function captureCheckpoint(): Promise<Checkpoint> {
  return Promise.all(
    S.layers.map(L => new Promise<Blob>(r => L.canvas.toBlob(b => r(b!), 'image/png')))
  ).then(blobs => ({
    blobs,
    activeLayerIdx: S.activeLayerIdx,
    layerMeta: S.layers.map(L => ({ name: L.name, visible: L.visible, opacity: L.opacity, blendMode: L.blendMode, id: L.id })),
    layerCounter: S.layerCounter,
  }));
}

// ── Public saveSnapshot ───────────────────────────────────────────────────
export function saveSnapshot(cmd: HistoryCommand): void {
  // Drop the oldest entry if we've hit the undo cap — free its blobs eagerly
  if (S.commandStack.length >= S.MAX_UNDO + 1) {
    _freeEntryBlobs(S.commandStack.shift()!);
  }

  const entry: HistoryEntry = { cmd, checkpoint: null };
  S.commandStack.push(entry);

  // Eagerly free all redo stack blobs before dropping the references —
  // checkpoint PNGs and filter/crop blobs can be tens of MB each.
  for (const e of S.redoStack) _freeEntryBlobs(e);
  S.setRedoStack([]);

  if (S.commandStack.length % S.CHECKPOINT_INTERVAL === 0) {
    captureCheckpoint().then(cp => {
      // Guard: by the time the async PNG encode resolves, this entry may have
      // been trimmed off the commandStack by a subsequent saveSnapshot() call,
      // OR moved to the redoStack by an undo() call.  In both cases the entry
      // is still valid and may be replayed later, so we must check both stacks
      // before deciding to free the blobs.
      if (S.commandStack.includes(entry) || S.redoStack.includes(entry)) {
        entry.checkpoint = cp;
      } else {
        // Entry was fully evicted from history — free the blobs immediately
        cp.blobs = [];
      }
    });
  }

  scheduleAutoSave();
}

/** Null out any Blob references on a history entry so GC can reclaim them. */
function _freeEntryBlobs(entry: HistoryEntry): void {
  if (entry.checkpoint) {
    entry.checkpoint.blobs = [];   // release PNG blobs
    entry.checkpoint = null;
  }
  const cmd = entry.cmd;
  // filter commands embed a full-layer PNG blob
  if (cmd.type === 'filter') (cmd as any).blob = null;
  // crop commands embed per-layer PNG blobs
  if (cmd.type === 'crop')   (cmd as any).perLayerBlobs = [];
}

// ── Replay engine ─────────────────────────────────────────────────────────
export async function replayCommands(stack: HistoryEntry[]): Promise<void> {
  let checkpointIdx = -1;
  let checkpoint: Checkpoint | null = null;
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].checkpoint) { checkpointIdx = i; checkpoint = stack[i].checkpoint!; break; }
  }

  if (checkpoint) {
    // Free GPU textures for all current layers before replacing them
    for (const L of S.layers) unregisterLayerTexture(L.id);

    const restored = await Promise.all(
      checkpoint.blobs.map((blob, i) => {
        const url = URL.createObjectURL(blob);
        return new Promise<Layer>(resolve => {
          const img = new Image();
          img.onload = () => {
            const c    = createLayerCanvas();
            const lctx = c.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
            lctx.drawImage(img, 0, 0);
            URL.revokeObjectURL(url);
            const m = checkpoint!.layerMeta[i];
            resolve({ canvas: c, ctx: lctx, name: m.name, visible: m.visible, opacity: m.opacity, blendMode: m.blendMode ?? 'source-over', id: m.id });
          };
          img.src = url;
        });
      })
    );
    S.setLayers(restored);
    S.setActiveLayerIdx(checkpoint.activeLayerIdx);
    S.setLayerCounter(checkpoint.layerCounter);

    // Phase 2: register GPU textures for all restored layers and mark them dirty
    for (const L of restored) {
      registerLayerTexture(L.id);
      markLayerFullyDirty(L.id);
    }

    // Replay only commands after the checkpoint
    for (let i = checkpointIdx + 1; i < stack.length; i++) {
      await executeCommand(stack[i].cmd);
    }
  } else {
    // No checkpoint — free old textures then replay from scratch
    for (const L of S.layers) unregisterLayerTexture(L.id);
    S.setLayers([]);
    S.setLayerCounter(0);
    S.setActiveLayerIdx(0);
    for (const entry of stack) {
      await executeCommand(entry.cmd);
    }
  }

  const { renderLayerList } = await import('./layers.js');
  renderLayerList();
  S.setNeedsRedraw(true);
}

// ── Command executor ──────────────────────────────────────────────────────
export async function executeCommand(cmd: HistoryCommand): Promise<void> {
  switch (cmd.type) {

    case 'canvasInit': {
      const c    = createLayerCanvas();
      const lctx = c.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
      const id   = S.layerCounter + 1;
      S.setLayerCounter(id);
      S.layers.push({ canvas: c, ctx: lctx, name: 'Background', visible: true, opacity: 1, blendMode: 'source-over', id });
      S.setActiveLayerIdx(0);
      // Phase 2
      registerLayerTexture(id);
      break;
    }

    case 'addLayer': {
      const c    = createLayerCanvas();
      const lctx = c.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
      const id   = S.layerCounter + 1;
      S.setLayerCounter(id);
      S.layers.push({ canvas: c, ctx: lctx, name: cmd.name ?? `Layer ${id}`, visible: true, opacity: 1, blendMode: 'source-over', id });
      S.setActiveLayerIdx(S.layers.length - 1);
      // Phase 2
      registerLayerTexture(id);
      break;
    }

    case 'deleteLayer': {
      if (cmd.wasIdx < S.layers.length) {
        // Phase 2: free GPU texture
        unregisterLayerTexture(S.layers[cmd.wasIdx].id);
        S.layers.splice(cmd.wasIdx, 1);
      }
      S.setActiveLayerIdx(Math.min(cmd.wasIdx, S.layers.length - 1));
      break;
    }

    case 'duplicateLayer': {
      const src  = S.layers[cmd.srcIdx];
      const c    = createLayerCanvas();
      const lctx = c.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
      lctx.drawImage(src.canvas, 0, 0);
      const id   = S.layerCounter + 1;
      S.setLayerCounter(id);
      S.layers.splice(cmd.srcIdx + 1, 0, {
        canvas: c, ctx: lctx,
        name: `${src.name} copy`, visible: true, opacity: src.opacity, blendMode: src.blendMode ?? 'source-over', id,
      });
      S.setActiveLayerIdx(cmd.srcIdx + 1);
      // Phase 2
      registerLayerTexture(id);
      markLayerFullyDirty(id);
      break;
    }

    case 'mergeDown': {
      const above = S.layers[cmd.aboveIdx];
      const below = S.layers[cmd.belowIdx];
      if (!above || !below) break;
      below.ctx.save();
      below.ctx.globalAlpha              = above.opacity;
      below.ctx.globalCompositeOperation = (above.blendMode ?? 'source-over') as GlobalCompositeOperation;
      below.ctx.drawImage(above.canvas, 0, 0);
      below.ctx.restore();
      // Phase 2
      unregisterLayerTexture(above.id);
      markLayerFullyDirty(below.id);
      S.layers.splice(cmd.aboveIdx, 1);
      S.setActiveLayerIdx(cmd.belowIdx);
      break;
    }

    case 'layerMeta': {
      const L = S.layers[cmd.idx];
      if (!L) break;
      if (cmd.visible   !== undefined) L.visible   = cmd.visible;
      if (cmd.opacity   !== undefined) L.opacity   = cmd.opacity;
      if (cmd.name      !== undefined) L.name      = cmd.name;
      if (cmd.blendMode !== undefined) L.blendMode = cmd.blendMode;
      break;
    }

    case 'free': {
      const L = S.layers[cmd.layerIdx];
      if (!L || cmd.points.length < 2) break;
      const c = L.ctx;
      c.save();
      c.globalAlpha              = cmd.opacity;
      c.globalCompositeOperation = (cmd.mode === 'eraser' ? 'destination-out' : cmd.blendMode) as GlobalCompositeOperation;
      c.strokeStyle = cmd.color;
      c.fillStyle   = cmd.color;
      c.lineWidth   = cmd.size;
      c.lineCap     = 'round';
      c.lineJoin    = 'round';
      if (cmd.mode === 'brush') { c.shadowBlur = cmd.size * 0.8; c.shadowColor = cmd.color; }
      if (cmd.mode === 'spray') {
        for (const p of cmd.points) {
          c.fillStyle = cmd.color;
          const sp = p as { x: number; y: number; w?: number; h?: number };
          c.fillRect(sp.x, sp.y, sp.w ?? 1, sp.h ?? 1);
        }
      } else {
        c.beginPath();
        c.moveTo(cmd.points[0].x, cmd.points[0].y);
        for (let i = 1; i < cmd.points.length; i++) c.lineTo(cmd.points[i].x, cmd.points[i].y);
        c.stroke();
      }
      c.shadowBlur = 0;
      c.restore();
      // Phase 2
      markLayerFullyDirty(L.id);
      break;
    }

    case 'shape': {
      const L = S.layers[cmd.layerIdx];
      if (!L) break;
      const c = L.ctx;
      c.save();
      c.globalAlpha              = cmd.opacity;
      c.globalCompositeOperation = cmd.blendMode as GlobalCompositeOperation;
      c.strokeStyle              = cmd.color;
      c.lineWidth                = cmd.size;
      c.fillStyle                = cmd.fillColor ?? cmd.color;
      if (cmd.fillGradient) {
        const fg = cmd.fillGradient;
        c.fillStyle = buildFillStyleDirect(c, fg.type, fg.x1, fg.y1, fg.x2, fg.y2, fg.col1, fg.col2, fg.angle);
      }
      const prevFill = S.fillShapes;
      S.setFillShapes(!!cmd.fillShapes);
      drawShape(c, cmd.tool, cmd.x1, cmd.y1, cmd.x2, cmd.y2, cmd.x2 - cmd.x1, cmd.y2 - cmd.y1);
      S.setFillShapes(prevFill);
      c.restore();
      // Phase 2
      markLayerFullyDirty(L.id);
      break;
    }

    case 'bezier': {
      const L = S.layers[cmd.layerIdx];
      if (!L) break;
      const cp1 = cmd.cp1 ?? cmd.end;
      const cp2 = cmd.cp2 ?? cp1;
      const c   = L.ctx;
      c.save();
      c.strokeStyle              = cmd.color;
      c.lineWidth                = cmd.size;
      c.globalAlpha              = cmd.opacity;
      c.globalCompositeOperation = cmd.blendMode as GlobalCompositeOperation;
      c.lineCap = 'round'; c.lineJoin = 'round';
      c.beginPath();
      c.moveTo(cmd.start.x, cmd.start.y);
      c.bezierCurveTo(cp1.x, cp1.y, cp2.x, cp2.y, cmd.end.x, cmd.end.y);
      c.stroke();
      c.restore();
      // Phase 2
      markLayerFullyDirty(L.id);
      break;
    }

    case 'text': {
      const L = S.layers[cmd.layerIdx];
      if (!L) break;
      const c = L.ctx;
      c.save();
      c.font                     = cmd.font;
      c.fillStyle                = cmd.color;
      c.globalAlpha              = cmd.opacity;
      c.globalCompositeOperation = cmd.blendMode as GlobalCompositeOperation;
      c.fillText(cmd.text, cmd.x, cmd.y);
      c.restore();
      // Phase 2
      markLayerFullyDirty(L.id);
      break;
    }

    case 'fill': {
      const L = S.layers[cmd.layerIdx];
      if (!L) break;
      const { replayFloodFill } = await import('./tools/paint.js');
      replayFloodFill(L, cmd);
      // Note: replayFloodFill() itself calls markLayerFullyDirty() — no dupe needed
      break;
    }

    case 'filter': {
      const L = S.layers[cmd.layerIdx];
      if (!L) break;
      await restoreLayerFromBlob(L, cmd.blob);
      // Note: restoreLayerFromBlob() itself calls markLayerFullyDirty()
      break;
    }

    case 'clear': {
      const L = S.layers[cmd.layerIdx];
      if (!L) break;
      L.ctx.clearRect(0, 0, S.canvasWidth, S.canvasHeight);
      // Phase 2
      markLayerFullyDirty(L.id);
      break;
    }

    case 'clearSel': {
      const L = S.layers[cmd.layerIdx];
      if (!L) break;
      L.ctx.clearRect(cmd.rect.x, cmd.rect.y, cmd.rect.w, cmd.rect.h);
      // Phase 2
      markLayerFullyDirty(L.id);
      break;
    }

    case 'crop': {
      for (let i = 0; i < cmd.perLayerBlobs.length; i++) {
        const L = S.layers[i];
        if (!L) continue;
        await restoreLayerFromBlob(L, cmd.perLayerBlobs[i]);
        // Note: restoreLayerFromBlob() calls markLayerFullyDirty()
      }
      break;
    }
  }
}

// ── Undo / redo ───────────────────────────────────────────────────────────
export async function undo(): Promise<void> {
  if (S.isProcessing || S.commandStack.length <= 1) return;
  S.setIsProcessing(true);
  try {
    const popped = S.commandStack.pop()!;
    S.redoStack.push(popped);

    // Cap the redo stack — free oldest entries beyond the limit
    const MAX_REDO = S.MAX_REDO;
    while (S.redoStack.length > MAX_REDO) {
      _freeEntryBlobs(S.redoStack.shift()!);
    }

    await replayCommands(S.commandStack);
  } finally {
    // Always reset the flag — even if replayCommands() throws — so the app
    // does not get permanently stuck in a non-interactive processing state.
    S.setIsProcessing(false);
  }
}

export async function redo(): Promise<void> {
  if (S.isProcessing || S.redoStack.length === 0) return;
  S.setIsProcessing(true);
  try {
    const entry = S.redoStack.pop()!;
    S.commandStack.push(entry);
    await replayCommands(S.commandStack);
  } finally {
    // Always reset the flag — even if replayCommands() throws — so the app
    // does not get permanently stuck in a non-interactive processing state.
    S.setIsProcessing(false);
  }
}

// Re-export Layer type for consumers that import from here
export type { Layer } from './types.js';
