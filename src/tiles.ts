// =========================================================================
// tiles.ts — Dirty-tile tracking for partial GPU re-upload
//
// HOW IT WORKS:
//   The document canvas is divided into TILE_SIZE×TILE_SIZE pixel tiles.
//   When a brush stroke touches a region, we mark those tiles dirty on
//   the affected layer.  Before compositing, renderer.ts uploads only the
//   dirty tiles (via uploadLayerTextureTile) instead of the entire layer
//   texture — saving GPU bandwidth and CPU readback time on large canvases.
//
// TILE_SIZE:
//   128px is the sweet spot — small enough that a typical brush stroke
//   only dirties 1–4 tiles, large enough that sub-image uploads amortise
//   the WebGL call overhead.
// =========================================================================

export const TILE_SIZE = 128;

/** Opaque set of (tileCol, tileRow) pairs, keyed by `"col,row"`. */
export type DirtySet = Set<string>;

// Per-layer dirty sets: layerId → DirtySet
const _dirtyMap = new Map<number, DirtySet>();

// ── Public API ────────────────────────────────────────────────────────────

/** Return (or create) the dirty set for a layer. */
export function getDirtySet(layerId: number): DirtySet {
  if (!_dirtyMap.has(layerId)) _dirtyMap.set(layerId, new Set());
  return _dirtyMap.get(layerId)!;
}

/**
 * Mark all tiles that overlap the rectangle (x, y, w, h) as dirty.
 * x, y, w, h are in document pixels.  w and h can be 0 for a point.
 */
export function markRectDirty(
  layerId: number,
  x: number,
  y: number,
  w: number,
  h: number,
  docW: number,
  docH: number
): void {
  const ds = getDirtySet(layerId);

  const col0 = Math.max(0, Math.floor(x / TILE_SIZE));
  const row0 = Math.max(0, Math.floor(y / TILE_SIZE));
  const col1 = Math.min(Math.ceil(docW / TILE_SIZE) - 1, Math.floor((x + Math.max(w, 1)) / TILE_SIZE));
  const row1 = Math.min(Math.ceil(docH / TILE_SIZE) - 1, Math.floor((y + Math.max(h, 1)) / TILE_SIZE));

  for (let c = col0; c <= col1; c++) {
    for (let r = row0; r <= row1; r++) {
      ds.add(`${c},${r}`);
    }
  }
}

/**
 * Mark every tile of a layer dirty (e.g. after a filter, undo, or
 * layer merge where the entire texture changed).
 */
export function markAllDirty(layerId: number, docW: number, docH: number): void {
  const ds = getDirtySet(layerId);
  const cols = Math.ceil(docW / TILE_SIZE);
  const rows = Math.ceil(docH / TILE_SIZE);
  for (let c = 0; c < cols; c++) {
    for (let r = 0; r < rows; r++) {
      ds.add(`${c},${r}`);
    }
  }
}

/** Clear the dirty set for a layer after its tiles have been uploaded. */
export function clearDirty(layerId: number): void {
  _dirtyMap.get(layerId)?.clear();
}

/** Remove the dirty set entirely (call when a layer is deleted). */
export function removeDirtySet(layerId: number): void {
  _dirtyMap.delete(layerId);
}

/**
 * Iterate dirty tiles and return their pixel rectangles.
 * Each rect is clamped to the document bounds.
 */
export function* iterDirtyTiles(
  layerId: number,
  docW: number,
  docH: number
): Generator<{ col: number; row: number; x: number; y: number; w: number; h: number }> {
  const ds = _dirtyMap.get(layerId);
  if (!ds) return;
  for (const key of ds) {
    const [c, r] = key.split(',').map(Number);
    const x = c * TILE_SIZE;
    const y = r * TILE_SIZE;
    yield {
      col: c,
      row: r,
      x,
      y,
      w: Math.min(TILE_SIZE, docW - x),
      h: Math.min(TILE_SIZE, docH - y),
    };
  }
}

/**
 * Given a brush stroke point and radius, mark the affected tiles dirty.
 * Convenience wrapper around markRectDirty.
 */
export function markBrushDirty(
  layerId: number,
  cx: number,
  cy: number,
  radius: number,
  docW: number,
  docH: number
): void {
  markRectDirty(
    layerId,
    cx - radius,
    cy - radius,
    radius * 2,
    radius * 2,
    docW,
    docH
  );
}
