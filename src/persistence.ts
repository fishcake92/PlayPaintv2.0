// =========================================================================
// persistence.ts — IndexedDB auto-save and session-restore toast
// =========================================================================

import * as S from './state.js';
import { createLayerCanvas } from './layers.js';
import { captureCheckpoint } from './history.js';
import { registerLayerTexture, markLayerFullyDirty } from './renderer.js';
import type { Layer } from './types.js';

let db:            IDBDatabase | null = null;
let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
let autoSaving:    boolean = false;  // guard against concurrent saves

// ── Init ──────────────────────────────────────────────────────────────────
export function initDB(): void {
  const req = indexedDB.open('StudioPaintPro', 2);
  req.onupgradeneeded = e => {
    const d = (e.target as IDBOpenDBRequest).result;
    if (!d.objectStoreNames.contains('autosave')) d.createObjectStore('autosave');
  };
  req.onsuccess = e => { db = (e.target as IDBOpenDBRequest).result; loadAutoSave(); };
  req.onerror   = () => console.warn('IndexedDB unavailable — auto-save disabled.');
}

// ── Schedule ──────────────────────────────────────────────────────────────
export function scheduleAutoSave(): void {
  if (autoSaveTimer !== null) clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(doAutoSave, 5000);  // 5 s — avoids saves mid-stroke
}

// ── Save ──────────────────────────────────────────────────────────────────
async function doAutoSave(): Promise<void> {
  if (!db || autoSaving) return;   // skip if already saving
  autoSaving = true;
  const ind = document.getElementById('autosave-indicator');
  if (ind) { ind.className = 'saving'; ind.textContent = '💾 Saving…'; }
  try {
    const blobs = await Promise.all(
      S.layers.map(L => new Promise<Blob>(r => L.canvas.toBlob(b => r(b!), 'image/png')))
    );
    // FIX (bug 2): blendMode was previously omitted from the saved meta, causing
    // all layers to revert to 'source-over' on restore.  Include it now so the
    // restore path's `m.blendMode ?? 'source-over'` fallback is never needed.
    const meta  = S.layers.map(L => ({ name: L.name, visible: L.visible, opacity: L.opacity, blendMode: L.blendMode, id: L.id }));
    const tx    = db.transaction('autosave', 'readwrite');
    const store = tx.objectStore('autosave');
    store.put({ blobs, meta, activeLayerIdx: S.activeLayerIdx, layerCounter: S.layerCounter }, 'session');
    tx.oncomplete = () => {
      autoSaving = false;
      if (ind) { ind.className = 'autosave-ok'; ind.textContent = '💾 Saved'; }
    };
    tx.onerror = () => { autoSaving = false; };
  } catch {
    autoSaving = false;
    const ind = document.getElementById('autosave-indicator');
    if (ind) { ind.className = 'error'; ind.textContent = '⚠️ Save failed'; }
  }
}

// ── Load ──────────────────────────────────────────────────────────────────
function loadAutoSave(): void {
  if (!db) return;
  const tx  = db.transaction('autosave', 'readonly');
  const req = tx.objectStore('autosave').get('session');
  req.onsuccess = e => {
    const data = (e.target as IDBRequest).result;
    if (data) showRestoreToast(data);
  };
}

// ── Restore toast ─────────────────────────────────────────────────────────
function showRestoreToast(data: any): void {
  const toast = document.getElementById('restore-toast');
  if (!toast) return;
  toast.classList.add('visible');

  let timer = setTimeout(() => dismiss(false), 8000);

  function dismiss(restore: boolean): void {
    clearTimeout(timer);
    toast!.classList.remove('visible');
    if (!restore && db) {
      db.transaction('autosave', 'readwrite').objectStore('autosave').delete('session');
    }
  }

  const yesBtn = document.getElementById('restore-btn-yes');
  if (yesBtn) {
    yesBtn.onclick = async () => {
      dismiss(true);
      const restored: Layer[] = await Promise.all(
        data.blobs.map((blob: Blob, i: number) => new Promise<Layer>(resolve => {
          const url = URL.createObjectURL(blob);
          const img = new Image();
          img.onload = () => {
            const c    = createLayerCanvas();
            const lctx = c.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
            lctx.drawImage(img, 0, 0);
            URL.revokeObjectURL(url);
            const m = data.meta[i];
            resolve({ canvas: c, ctx: lctx, name: m.name, visible: m.visible, opacity: m.opacity, blendMode: m.blendMode ?? 'source-over', id: m.id });
          };
          img.src = url;
        }))
      );
      S.setLayers(restored);
      S.setActiveLayerIdx(data.activeLayerIdx);
      S.setLayerCounter(data.layerCounter ?? restored.length);

      // Allocate a GPU texture for each restored layer and mark it for upload
      for (const L of restored) {
        registerLayerTexture(L.id);
        markLayerFullyDirty(L.id);
      }

      const { renderLayerList } = await import('./layers.js');
      renderLayerList();

      // Rebuild command stack — reuse the blobs already loaded from IDB
      // instead of re-encoding to PNG (saves ~N × 2 MB of redundant work).
      const restoredCheckpoint = {
        blobs: data.blobs as Blob[],  // already lossless PNG from IDB
        activeLayerIdx: S.activeLayerIdx,
        layerMeta: restored.map(L => ({ name: L.name, visible: L.visible, opacity: L.opacity, blendMode: L.blendMode, id: L.id })),
        layerCounter: S.layerCounter,
      };
      S.setCommandStack([{ cmd: { type: 'canvasInit' }, checkpoint: restoredCheckpoint }]);
      S.setRedoStack([]);
      S.setNeedsRedraw(true);
    };
  }

  const noBtn = document.getElementById('restore-btn-no');
  if (noBtn) noBtn.onclick = () => dismiss(false);
}
