// =========================================================================
// layers.ts — Layer CRUD, list rendering, drag-to-reorder, context menu
// =========================================================================

import * as S from './state.js';
import { on as onState } from './state.js';
import { saveSnapshot } from './history.js';
import {
  registerLayerTexture,
  unregisterLayerTexture,
  markLayerFullyDirty,
} from './renderer.js';

// ── Canvas factory ────────────────────────────────────────────────────────

export function createLayerCanvas(): HTMLCanvasElement {
  const c    = document.createElement('canvas');
  c.width    = S.canvasWidth;
  c.height   = S.canvasHeight;
  return c;
}

// ── Layer CRUD ────────────────────────────────────────────────────────────

export function addLayer(): void {
  const c    = createLayerCanvas();
  const lctx = c.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
  const id   = S.layerCounter + 1;
  S.setLayerCounter(id);
  const layer = { canvas: c, ctx: lctx, name: `Layer ${id}`, visible: true, locked: false, opacity: 1, blendMode: 'source-over', id };
  S.layers.push(layer);
  S.setActiveLayerIdx(S.layers.length - 1);
  registerLayerTexture(id);
  saveSnapshot({ type: 'addLayer', name: layer.name });
}

export function deleteLayer(): void {
  if (S.layers.length <= 1) return;
  const wasIdx = S.activeLayerIdx;
  const id     = S.layers[wasIdx].id;
  saveSnapshot({ type: 'deleteLayer', wasIdx });
  unregisterLayerTexture(id);
  S.layers.splice(wasIdx, 1);
  S.setActiveLayerIdx(Math.max(0, wasIdx - 1));
}

export function duplicateLayer(): void {
  const srcIdx = S.activeLayerIdx;
  const src    = S.layers[srcIdx];
  const c      = createLayerCanvas();
  const lctx   = c.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
  lctx.drawImage(src.canvas, 0, 0);
  const id = S.layerCounter + 1;
  S.setLayerCounter(id);
  const layer = {
    canvas: c, ctx: lctx,
    name: `${src.name} copy`, visible: true, locked: false,
    opacity: src.opacity, blendMode: src.blendMode ?? 'source-over', id,
  };
  S.layers.splice(srcIdx + 1, 0, layer);
  S.setActiveLayerIdx(srcIdx + 1);
  registerLayerTexture(id);
  markLayerFullyDirty(id);
  saveSnapshot({ type: 'duplicateLayer', srcIdx });
}

export function mergeDown(): void {
  const aboveIdx = S.activeLayerIdx;
  const belowIdx = aboveIdx - 1;
  if (belowIdx < 0) return;
  const above = S.layers[aboveIdx];
  const below = S.layers[belowIdx];
  saveSnapshot({ type: 'mergeDown', aboveIdx, belowIdx });
  below.ctx.save();
  below.ctx.globalAlpha = above.opacity;
  below.ctx.globalCompositeOperation = above.blendMode as GlobalCompositeOperation;
  below.ctx.drawImage(above.canvas, 0, 0);
  below.ctx.restore();
  unregisterLayerTexture(above.id);
  markLayerFullyDirty(below.id);
  S.layers.splice(aboveIdx, 1);
  S.setActiveLayerIdx(belowIdx);
}

export function flattenAll(): void {
  if (S.layers.length <= 1) return;
  if (!confirm('Flatten all layers into one? This cannot be undone cleanly.')) return;
  saveSnapshot({ type: 'flattenAll' });

  // Composite all visible layers onto a new canvas
  const c    = createLayerCanvas();
  const lctx = c.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
  for (const L of S.layers) {
    if (!L.visible) continue;
    lctx.save();
    lctx.globalAlpha = L.opacity;
    lctx.globalCompositeOperation = L.blendMode as GlobalCompositeOperation;
    lctx.drawImage(L.canvas, 0, 0);
    lctx.restore();
  }

  // Free all GPU textures
  for (const L of S.layers) unregisterLayerTexture(L.id);

  const id = S.layerCounter + 1;
  S.setLayerCounter(id);
  S.layers.length = 0;
  S.layers.push({ canvas: c, ctx: lctx, name: 'Flattened', visible: true, locked: false, opacity: 1, blendMode: 'source-over', id });
  S.setActiveLayerIdx(0);
  registerLayerTexture(id);
  markLayerFullyDirty(id);
}

export function moveLayerUp(): void {
  const idx = S.activeLayerIdx;
  if (idx >= S.layers.length - 1) return;
  saveSnapshot({ type: 'moveLayer', fromIdx: idx, toIdx: idx + 1 });
  [S.layers[idx], S.layers[idx + 1]] = [S.layers[idx + 1], S.layers[idx]];
  S.setActiveLayerIdx(idx + 1);
  S.setNeedsRedraw(true);
}

export function moveLayerDown(): void {
  const idx = S.activeLayerIdx;
  if (idx <= 0) return;
  saveSnapshot({ type: 'moveLayer', fromIdx: idx, toIdx: idx - 1 });
  [S.layers[idx], S.layers[idx - 1]] = [S.layers[idx - 1], S.layers[idx]];
  S.setActiveLayerIdx(idx - 1);
  S.setNeedsRedraw(true);
}

export function toggleLayerLock(idx: number): void {
  const L = S.layers[idx];
  if (!L) return;
  L.locked = !L.locked;
  saveSnapshot({ type: 'layerMeta', idx, locked: L.locked });
  renderLayerList();
}

// ── Blob restore (used by history replay) ─────────────────────────────────

export function restoreLayerFromBlob(L: { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; id: number }, blob: Blob): Promise<void> {
  return new Promise(resolve => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      L.ctx.clearRect(0, 0, S.canvasWidth, S.canvasHeight);
      L.ctx.drawImage(img, 0, 0);
      URL.revokeObjectURL(url);
      markLayerFullyDirty(L.id);
      resolve();
    };
    img.src = url;
  });
}

// ── Context menu ──────────────────────────────────────────────────────────

let _ctxMenu: HTMLDivElement | null = null;

function hideContextMenu(): void {
  _ctxMenu?.remove();
  _ctxMenu = null;
}

function showContextMenu(e: MouseEvent, layerIdx: number): void {
  e.preventDefault();
  hideContextMenu();

  const L   = S.layers[layerIdx];
  const menu = document.createElement('div');
  menu.className = 'layer-ctx-menu';
  menu.style.cssText = `position:fixed;left:${e.clientX}px;top:${e.clientY}px;z-index:9999;`;

  const items: { label: string; icon: string; action: () => void; danger?: boolean; disabled?: boolean }[] = [
    {
      label: 'Rename',
      icon: '✏️',
      action: () => {
        const nameEl = document.querySelector<HTMLElement>(`.layer-row[data-idx="${layerIdx}"] .layer-name`);
        if (nameEl) nameEl.dispatchEvent(new MouseEvent('dblclick'));
      },
    },
    {
      label: L.locked ? 'Unlock Layer' : 'Lock Layer',
      icon: L.locked ? '🔓' : '🔒',
      action: () => toggleLayerLock(layerIdx),
    },
    {
      label: L.visible ? 'Hide Layer' : 'Show Layer',
      icon: L.visible ? '🙈' : '👁',
      action: () => {
        L.visible = !L.visible;
        saveSnapshot({ type: 'layerMeta', idx: layerIdx, visible: L.visible });
        S.setNeedsRedraw(true);
        renderLayerList();
      },
    },
    { label: '─', icon: '', action: () => {}, disabled: true },
    {
      label: 'Duplicate',
      icon: '📋',
      action: () => { S.setActiveLayerIdx(layerIdx); duplicateLayer(); },
    },
    {
      label: 'Merge Down',
      icon: '⬇️',
      action: () => { S.setActiveLayerIdx(layerIdx); mergeDown(); },
      disabled: layerIdx === 0,
    },
    { label: '─', icon: '', action: () => {}, disabled: true },
    {
      label: 'Move Up',
      icon: '↑',
      action: () => { S.setActiveLayerIdx(layerIdx); moveLayerUp(); },
      disabled: layerIdx >= S.layers.length - 1,
    },
    {
      label: 'Move Down',
      icon: '↓',
      action: () => { S.setActiveLayerIdx(layerIdx); moveLayerDown(); },
      disabled: layerIdx <= 0,
    },
    { label: '─', icon: '', action: () => {}, disabled: true },
    {
      label: 'Delete Layer',
      icon: '🗑️',
      action: () => { S.setActiveLayerIdx(layerIdx); deleteLayer(); },
      danger: true,
      disabled: S.layers.length <= 1,
    },
  ];

  for (const item of items) {
    if (item.label === '─') {
      const sep = document.createElement('div');
      sep.className = 'layer-ctx-sep';
      menu.appendChild(sep);
      continue;
    }
    const btn = document.createElement('button');
    btn.className = 'layer-ctx-item' + (item.danger ? ' danger' : '') + (item.disabled ? ' disabled' : '');
    btn.innerHTML = `<span class="layer-ctx-icon">${item.icon}</span><span>${item.label}</span>`;
    if (!item.disabled) {
      btn.onclick = () => { hideContextMenu(); item.action(); };
    }
    menu.appendChild(btn);
  }

  document.body.appendChild(menu);
  _ctxMenu = menu;

  // Ensure it doesn't overflow viewport
  const rect = menu.getBoundingClientRect();
  if (rect.right > window.innerWidth)  menu.style.left = `${e.clientX - rect.width}px`;
  if (rect.bottom > window.innerHeight) menu.style.top  = `${e.clientY - rect.height}px`;

  setTimeout(() => document.addEventListener('click', hideContextMenu, { once: true }), 0);
}

// ── Drag-to-reorder ───────────────────────────────────────────────────────

let _dragSrcIdx:   number | null = null;
let _dragGhost:    HTMLElement | null = null;
let _dragOverIdx:  number | null = null;

function startDrag(e: MouseEvent | TouchEvent, srcIdx: number): void {
  _dragSrcIdx  = srcIdx;
  _dragOverIdx = null;

  // Ghost element
  const ghost    = document.createElement('div');
  ghost.className = 'layer-drag-ghost';
  ghost.textContent = S.layers[srcIdx].name;
  document.body.appendChild(ghost);
  _dragGhost = ghost;

  moveDragGhost(e);
}

function moveDragGhost(e: MouseEvent | TouchEvent): void {
  if (!_dragGhost) return;
  const x = 'touches' in e ? e.touches[0].clientX : (e as MouseEvent).clientX;
  const y = 'touches' in e ? e.touches[0].clientY : (e as MouseEvent).clientY;
  _dragGhost.style.left = `${x + 12}px`;
  _dragGhost.style.top  = `${y - 12}px`;
}

function endDrag(targetIdx: number | null): void {
  _dragGhost?.remove();
  _dragGhost = null;
  document.querySelectorAll('.layer-row').forEach(r => r.classList.remove('drag-over'));

  if (_dragSrcIdx !== null && targetIdx !== null && targetIdx !== _dragSrcIdx) {
    const from = _dragSrcIdx;
    const to   = targetIdx;
    saveSnapshot({ type: 'moveLayer', fromIdx: from, toIdx: to });

    const [moved] = S.layers.splice(from, 1);
    S.layers.splice(to, 0, moved);

    // Adjust activeLayerIdx to follow the moved layer
    if (S.activeLayerIdx === from) {
      S.setActiveLayerIdx(to);
    } else {
      // Shift active index if it was in the range affected by the move
      let ai = S.activeLayerIdx;
      if (from < to) {
        if (ai > from && ai <= to) ai--;
      } else {
        if (ai >= to && ai < from) ai++;
      }
      S.setActiveLayerIdx(ai);
    }
    S.setNeedsRedraw(true);
  }
  _dragSrcIdx  = null;
  _dragOverIdx = null;
}

// ── Checkerboard pattern (transparency indicator on thumbs) ───────────────

let _checkerPattern: CanvasPattern | null = null;
function getCheckerPattern(ctx: CanvasRenderingContext2D): CanvasPattern {
  if (_checkerPattern) return _checkerPattern;
  const c = document.createElement('canvas');
  c.width = c.height = 8;
  const cx = c.getContext('2d')!;
  cx.fillStyle = '#ccc'; cx.fillRect(0, 0, 8, 8);
  cx.fillStyle = '#fff'; cx.fillRect(0, 0, 4, 4); cx.fillRect(4, 4, 4, 4);
  _checkerPattern = ctx.createPattern(c, 'repeat')!;
  return _checkerPattern;
}

// ── Layer list UI ─────────────────────────────────────────────────────────

export function renderLayerList(): void {
  const list = document.getElementById('layer-list');
  if (!list) return;
  list.innerHTML = '';

  // Update layer count in header
  const countBadge = document.getElementById('layer-count-badge');
  if (countBadge) countBadge.textContent = String(S.layers.length);

  const opacitySlider = document.getElementById('layer-opacity') as HTMLInputElement | null;
  const opacityVal    = document.getElementById('layerOpacityVal');

  // Render top-to-bottom (reverse draw order — topmost layer first)
  for (let i = S.layers.length - 1; i >= 0; i--) {
    const L    = S.layers[i];
    const isActive = i === S.activeLayerIdx;
    const row  = document.createElement('div');
    row.className = 'layer-row' + (isActive ? ' active' : '') + (L.locked ? ' locked' : '');
    row.dataset['idx'] = String(i);
    row.draggable = true;

    // ── Drag handle ──────────────────────────────────────────────────────
    const handle = document.createElement('div');
    handle.className = 'layer-drag-handle';
    handle.title = 'Drag to reorder';
    handle.innerHTML = `<svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor"><circle cx="3" cy="2" r="1.2"/><circle cx="7" cy="2" r="1.2"/><circle cx="3" cy="6" r="1.2"/><circle cx="7" cy="6" r="1.2"/><circle cx="3" cy="10" r="1.2"/><circle cx="7" cy="10" r="1.2"/></svg>`;

    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      startDrag(e, i);
      const onMove = (mv: MouseEvent) => {
        moveDragGhost(mv);
        // Highlight hovered row
        const el = document.elementFromPoint(mv.clientX, mv.clientY)?.closest('.layer-row') as HTMLElement | null;
        document.querySelectorAll('.layer-row').forEach(r => r.classList.remove('drag-over'));
        if (el && el.dataset['idx'] !== undefined) {
          el.classList.add('drag-over');
          _dragOverIdx = parseInt(el.dataset['idx']!);
        }
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        endDrag(_dragOverIdx);
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });

    // ── Thumbnail ────────────────────────────────────────────────────────
    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'layer-thumb-wrap';

    const thumb = document.createElement('canvas');
    const _dpr  = window.devicePixelRatio || 1;
    const _tw = 44, _th = 34;
    thumb.width  = _tw * _dpr;
    thumb.height = _th * _dpr;
    thumb.style.width  = `${_tw}px`;
    thumb.style.height = `${_th}px`;
    thumb.className = 'layer-thumb';
    const tc = thumb.getContext('2d')!;
    tc.setTransform(_dpr, 0, 0, _dpr, 0, 0);
    // Checkerboard background (shows transparency)
    tc.fillStyle = getCheckerPattern(tc);
    tc.fillRect(0, 0, _tw, _th);
    tc.drawImage(L.canvas, 0, 0, S.canvasWidth, S.canvasHeight, 0, 0, _tw, _th);
    thumbWrap.appendChild(thumb);

    // ── Info column ──────────────────────────────────────────────────────
    const info = document.createElement('div');
    info.className = 'layer-info';

    // Name row
    const nameRow = document.createElement('div');
    nameRow.className = 'layer-name-row';

    const name = document.createElement('span');
    name.className   = 'layer-name';
    name.textContent = L.name;
    name.title       = L.name;
    name.ondblclick  = (e) => {
      e.stopPropagation();
      const input = document.createElement('input');
      input.value = L.name;
      input.className = 'layer-name-input';
      name.replaceWith(input);
      input.focus();
      input.select();
      const commit = () => {
        const newName = input.value.trim() || L.name;
        L.name = newName;
        saveSnapshot({ type: 'layerMeta', idx: i, name: newName });
        renderLayerList();
      };
      input.onblur = commit;
      input.onkeydown = e2 => { if (e2.key === 'Enter') input.blur(); if (e2.key === 'Escape') { input.value = L.name; input.blur(); } };
    };
    nameRow.appendChild(name);

    // Lock icon (inline in name row)
    if (L.locked) {
      const lockIcon = document.createElement('span');
      lockIcon.className = 'layer-lock-icon';
      lockIcon.title = 'Layer is locked';
      lockIcon.textContent = '🔒';
      nameRow.appendChild(lockIcon);
    }

    info.appendChild(nameRow);

    // Meta row: blend mode + opacity
    const metaRow = document.createElement('div');
    metaRow.className = 'layer-meta-row';

    const blendLabel = document.createElement('span');
    blendLabel.className = 'layer-blend-badge';
    blendLabel.textContent = _blendLabel(L.blendMode ?? 'source-over');
    blendLabel.title = `Blend mode: ${L.blendMode ?? 'source-over'}`;

    const opBadge = document.createElement('span');
    opBadge.className = 'layer-opacity-badge';
    opBadge.textContent = `${Math.round(L.opacity * 100)}%`;
    opBadge.title = `Opacity: ${Math.round(L.opacity * 100)}%`;

    metaRow.appendChild(blendLabel);
    metaRow.appendChild(opBadge);
    info.appendChild(metaRow);

    // ── Controls column ──────────────────────────────────────────────────
    const controls = document.createElement('div');
    controls.className = 'layer-controls';

    // Visibility toggle
    const vis = document.createElement('button');
    vis.className = 'layer-icon-btn' + (L.visible ? '' : ' inactive');
    vis.title = L.visible ? 'Hide layer' : 'Show layer';
    vis.innerHTML = L.visible
      ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`
      : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19m-6.72-1.07a3 3 0 11-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`;
    vis.onclick = e => {
      e.stopPropagation();
      L.visible = !L.visible;
      saveSnapshot({ type: 'layerMeta', idx: i, visible: L.visible });
      S.setNeedsRedraw(true);
      renderLayerList();
    };

    // Lock toggle
    const lock = document.createElement('button');
    lock.className = 'layer-icon-btn' + (L.locked ? ' active-lock' : '');
    lock.title = L.locked ? 'Unlock layer' : 'Lock layer';
    lock.innerHTML = L.locked
      ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg>`
      : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 019.9-1"/></svg>`;
    lock.onclick = e => {
      e.stopPropagation();
      toggleLayerLock(i);
    };

    controls.appendChild(vis);
    controls.appendChild(lock);

    // ── Assemble row ─────────────────────────────────────────────────────
    row.appendChild(handle);
    row.appendChild(thumbWrap);
    row.appendChild(info);
    row.appendChild(controls);

    row.onclick = () => {
      S.setActiveLayerIdx(i);
      if (opacitySlider) {
        opacitySlider.value = String(Math.round(L.opacity * 100));
        if (opacityVal) opacityVal.textContent = `${opacitySlider.value}%`;
      }
      const sel = document.getElementById('layer-blend-mode') as HTMLSelectElement | null;
      if (sel) sel.value = L.blendMode ?? 'source-over';
      renderLayerList();
    };

    row.addEventListener('contextmenu', e => showContextMenu(e, i));

    list.appendChild(row);
  }

  // Sync bottom controls to active layer
  const active = S.layers[S.activeLayerIdx];
  if (active && opacitySlider) {
    opacitySlider.value = String(Math.round(active.opacity * 100));
    if (opacityVal) opacityVal.textContent = `${opacitySlider.value}%`;
  }
  const blendSel = document.getElementById('layer-blend-mode') as HTMLSelectElement | null;
  if (active && blendSel) blendSel.value = active.blendMode ?? 'source-over';

  // Update move buttons enabled state
  const btnUp   = document.getElementById('btn-layer-up');
  const btnDown = document.getElementById('btn-layer-down');
  if (btnUp)   btnUp.toggleAttribute('disabled',   S.activeLayerIdx >= S.layers.length - 1);
  if (btnDown) btnDown.toggleAttribute('disabled',  S.activeLayerIdx <= 0);
}

// ── Blend mode short labels ───────────────────────────────────────────────
function _blendLabel(mode: string): string {
  const map: Record<string, string> = {
    'source-over': 'Normal',  'multiply':    'Multiply', 'screen':     'Screen',
    'overlay':     'Overlay', 'darken':      'Darken',   'lighten':    'Lighten',
    'color-dodge': 'Dodge',   'color-burn':  'Burn',     'hard-light': 'Hard Lt',
    'soft-light':  'Soft Lt', 'difference':  'Differ',   'exclusion':  'Exclusion',
    'hue':         'Hue',     'saturation':  'Sat',      'color':      'Color',
    'luminosity':  'Lumin',
  };
  return map[mode] ?? mode;
}

// ── Reactivity subscriptions ──────────────────────────────────────────────
onState('layers', () => renderLayerList());
