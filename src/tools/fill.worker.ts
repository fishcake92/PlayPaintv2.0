// =========================================================================
// fill.worker.ts — Flood fill on a dedicated worker thread
//
// Receives pixel data via Transferable ArrayBuffer (zero-copy), runs the
// full scanline fill + gradient pass, then transfers the result back.
// The main thread is never blocked — no getImageData/putImageData stall.
//
// MESSAGE IN  (main → worker):
//   { readBuf, writeBuf, W, H, sx, sy, c1, c2, tol, opacity,
//     useGrad, gradType, gradAngle }
//
//   readBuf:  Uint8ClampedArray buffer — composite (white bg + layer)
//   writeBuf: Uint8ClampedArray buffer — layer pixels to mutate
//   Both transferred (ownership moves to worker, zero-copy).
//
// MESSAGE OUT (worker → main):
//   { writeBuf } — mutated layer pixels transferred back
// =========================================================================

self.onmessage = (e: MessageEvent) => {
  const {
    readBuf, writeBuf,
    W, H, sx, sy,
    c1, c2, tol, opacity,
    useGrad, gradType, gradAngle,
  } = e.data as {
    readBuf:   ArrayBuffer;
    writeBuf:  ArrayBuffer;
    W: number; H: number;
    sx: number; sy: number;
    c1: number[]; c2: number[];
    tol: number; opacity: number;
    useGrad: boolean; gradType: string; gradAngle: number;
  };

  const readData  = new Uint8ClampedArray(readBuf);
  const writeData = new Uint8ClampedArray(writeBuf);

  const si = (sy * W + sx) * 4;
  const target = [readData[si], readData[si + 1], readData[si + 2], readData[si + 3]];

  // Early-exit: seed pixel already matches fill colour
  if (!useGrad &&
      target[0] === c1[0] && target[1] === c1[1] && target[2] === c1[2] &&
      Math.abs(target[3] - Math.round(255 * opacity)) < tol) {
    self.postMessage({ writeBuf }, [writeBuf]);
    return;
  }

  const visited = new Uint8Array(W * H);
  // Stack stores pairs as [y, x] (y pushed first) so that pop() gives x first then y,
  // matching the push(y, x±1) pattern used inside the loop.
  // BUG FIX: was [sx, sy] which caused pop() to assign sy→x and sx→y, swapping coords.
  const stack: number[] = [sy, sx];           // flat [y,x, y,x,...] — avoids object alloc
  const gradPixels: number[] = [];            // flat [x,y,x,y,...] for gradient pass

  const invOp = 1 - opacity;
  const [r1, g1, b1] = c1;

  function matchAt(i: number): boolean {
    return Math.abs(readData[i]     - target[0]) <= tol &&
           Math.abs(readData[i + 1] - target[1]) <= tol &&
           Math.abs(readData[i + 2] - target[2]) <= tol;
  }

  // Scanline fill — same algorithm as the main-thread version but avoids
  // Array<{x,y}> object allocation by using a flat number array.
  while (stack.length >= 2) {
    let x = stack.pop()!;
    let y = stack.pop()!;

    // Scan up to find the topmost unvisited matching pixel in this column
    while (y >= 0 && matchAt((y * W + x) * 4) && !visited[y * W + x]) y--;
    y++;

    let spanLeft = false, spanRight = false;

    while (y < H && matchAt((y * W + x) * 4) && !visited[y * W + x]) {
      const idx = y * W + x;
      visited[idx] = 1;

      if (!useGrad) {
        const p = idx * 4;
        writeData[p]     = (r1 * opacity + writeData[p]     * invOp + 0.5) | 0;
        writeData[p + 1] = (g1 * opacity + writeData[p + 1] * invOp + 0.5) | 0;
        writeData[p + 2] = (b1 * opacity + writeData[p + 2] * invOp + 0.5) | 0;
        writeData[p + 3] = (255 * opacity + writeData[p + 3] * invOp + 0.5) | 0;
      } else {
        gradPixels.push(x, y);
      }

      // Check left neighbour
      if (x > 0) {
        const li = idx - 1;
        if (!spanLeft && matchAt(li * 4) && !visited[li]) {
          stack.push(y, x - 1);
          spanLeft = true;
        } else if (spanLeft && (!matchAt(li * 4) || visited[li])) {
          spanLeft = false;
        }
      }

      // Check right neighbour
      if (x < W - 1) {
        const ri = idx + 1;
        if (!spanRight && matchAt(ri * 4) && !visited[ri]) {
          stack.push(y, x + 1);
          spanRight = true;
        } else if (spanRight && (!matchAt(ri * 4) || visited[ri])) {
          spanRight = false;
        }
      }

      y++;
    }
  }

  // Gradient pass — runs after fill so we know the full bounding box
  if (useGrad && gradPixels.length >= 2) {
    _applyGradient(writeData, gradPixels, W, c1, c2, opacity, gradType, gradAngle);
  }

  // Transfer writeBuf back — zero-copy, no serialisation
  self.postMessage({ writeBuf }, [writeBuf]);
};

function _applyGradient(
  data: Uint8ClampedArray,
  pixels: number[],   // flat [x,y,x,y,...]
  width: number,
  c1: number[], c2: number[],
  op: number,
  gradType: string,
  gradAngle: number
): void {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < pixels.length; i += 2) {
    const px = pixels[i], py = pixels[i + 1];
    if (px < minX) minX = px; if (px > maxX) maxX = px;
    if (py < minY) minY = py; if (py > maxY) maxY = py;
  }

  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const rx = (maxX - minX) / 2 || 1, ry = (maxY - minY) / 2 || 1;
  const rad = gradAngle * Math.PI / 180;
  const dx = Math.cos(rad), dy = Math.sin(rad);
  const mxP = Math.abs(rx * dx) + Math.abs(ry * dy) || 1;
  const inv = 1 / (2 * mxP);
  const mxR = 1 / (Math.sqrt(rx * rx + ry * ry) || 1);
  const [dr, dg, db] = [c2[0] - c1[0], c2[1] - c1[1], c2[2] - c1[2]];
  const invOp = 1 - op;

  for (let i = 0; i < pixels.length; i += 2) {
    const px = pixels[i], py = pixels[i + 1];
    const pi = (py * width + px) * 4;
    const pdx = px - cx, pdy = py - cy;

    let t: number;
    if (gradType === 'linear') {
      t = (pdx * dx + pdy * dy + mxP) * inv;
    } else if (gradType === 'radial') {
      t = Math.sqrt(pdx * pdx + pdy * pdy) * mxR;
    } else {
      t = (Math.atan2(pdy, pdx) - rad + Math.PI * 4) % (Math.PI * 2) / (Math.PI * 2);
    }
    t = t < 0 ? 0 : t > 1 ? 1 : t;

    data[pi]     = ((c1[0] + dr * t) * op + data[pi]     * invOp + 0.5) | 0;
    data[pi + 1] = ((c1[1] + dg * t) * op + data[pi + 1] * invOp + 0.5) | 0;
    data[pi + 2] = ((c1[2] + db * t) * op + data[pi + 2] * invOp + 0.5) | 0;
    data[pi + 3] = 255;
  }
}
