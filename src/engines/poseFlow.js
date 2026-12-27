/**
 * Pure-JS, zero-dependency Pose Tracking helpers selectively adapted from
 * BARPATH Pose Lab v1 (verified offline, no external weights or runtimes):
 * 1. Downsampled luma + RGB thumbnail creation (<= 384px)
 * 2. 64-bin torso RGB color histogram & intersection similarity
 * 3. Bidirectional forward-backward checked sparse block optical flow
 *    (strictly visual bridging; NEVER fed into angles or load recommendations)
 * 4. Aspect-preserving affine ROI warp with black padding & exact analytical inverse
 */

/**
 * Computes a downsampled thumbnail from a canvas/video source.
 * Returns null safely in headless Node environments without canvas APIs.
 */
export function makePoseThumbnail(src, maxDim = 384, scratchCanvas = null, logicalWidth = null) {
  if (!src) return null;
  const sw = src.width || src.videoWidth || 0;
  const sh = src.height || src.videoHeight || 0;
  if (sw < 16 || sh < 16) return null;

  const downScale = Math.min(1, maxDim / Math.max(sw, sh));
  const w = Math.max(16, Math.round(sw * downScale));
  const h = Math.max(16, Math.round(sh * downScale));
  const k = w / (logicalWidth > 0 ? logicalWidth : sw);

  let c = scratchCanvas;
  if (!c) {
    if (typeof OffscreenCanvas !== 'undefined') {
      c = new OffscreenCanvas(w, h);
    } else if (typeof document !== 'undefined') {
      c = document.createElement('canvas');
    } else {
      return null;
    }
  }
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true, alpha: false });
  if (!ctx) return null;

  try {
    ctx.drawImage(src, 0, 0, w, h);
    const rgb = ctx.getImageData(0, 0, w, h).data;
    const data = new Uint8Array(w * h);
    for (let i = 0; i < data.length; i++) {
      data[i] = (rgb[4 * i] * 3 + rgb[4 * i + 1] * 6 + rgb[4 * i + 2]) / 10;
    }
    return { w, h, k, data, rgb };
  } catch {
    return null;
  }
}

/**
 * 64-bin (4x4x4) normalized RGB histogram over the torso interior (x: 20%..80%, y: 18%..78%).
 */
export function computeTorsoRgbHistogram(boxPx, thumb) {
  const hist = new Float32Array(64);
  if (!boxPx || !thumb?.rgb) return hist;
  const { k = 1, w, h, rgb } = thumb;
  const x0 = Math.max(0, Math.floor((boxPx.x + boxPx.w * 0.2) * k));
  const x1 = Math.min(w, Math.ceil((boxPx.x + boxPx.w * 0.8) * k));
  const y0 = Math.max(0, Math.floor((boxPx.y + boxPx.h * 0.18) * k));
  const y1 = Math.min(h, Math.ceil((boxPx.y + boxPx.h * 0.78) * k));

  let n = 0;
  for (let y = y0; y < y1; y += 3) {
    for (let x = x0; x < x1; x += 3) {
      const i = 4 * (y * w + x);
      const bin = (rgb[i] >> 6) * 16 + (rgb[i + 1] >> 6) * 4 + (rgb[i + 2] >> 6);
      hist[bin]++;
      n++;
    }
  }
  if (n > 0) {
    for (let i = 0; i < 64; i++) hist[i] /= n;
  }
  return hist;
}

/**
 * Histogram intersection similarity in [0, 1].
 */
export function histogramSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += a[i] < b[i] ? a[i] : b[i];
  }
  return sum;
}

/**
 * 7x7 SAD block matching within +/-9px search window.
 * Abstains on low-contrast patches (< 22) or ambiguous matches (best >= 0.95 * secondBest).
 */
export function matchBlockPatch(prevThumb, currThumb, x, y) {
  const A = prevThumb?.data;
  const B = currThumb?.data;
  const w = prevThumb?.w || 0;
  const h = prevThumb?.h || 0;
  if (!A || !B || w !== currThumb?.w || h !== currThumb?.h) return null;
  if (x < 13 || x >= w - 13 || y < 13 || y >= h - 13) return null;

  let min = 255;
  let max = 0;
  for (let j = -3; j <= 3; j++) {
    for (let i = -3; i <= 3; i++) {
      const v = A[(y + j) * w + x + i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  if (max - min < 22) return null;

  let best = Infinity;
  let second = Infinity;
  let dx = 0;
  let dy = 0;

  for (let v = -9; v <= 9; v++) {
    for (let u = -9; u <= 9; u++) {
      let cost = 0;
      for (let j = -3; j <= 3 && cost <= second; j++) {
        const rowA = (y + j) * w + x;
        const rowB = (y + j + v) * w + x + u;
        for (let i = -3; i <= 3; i++) {
          const diff = A[rowA + i] - B[rowB + i];
          cost += diff < 0 ? -diff : diff;
        }
      }
      if (cost < best) {
        second = best;
        best = cost;
        dx = u;
        dy = v;
      } else if (cost < second) {
        second = cost;
      }
    }
  }
  return best < 49 * 15 && best < 0.95 * second ? { dx, dy } : null;
}

/**
 * Forward-backward consistency checked sparse optical flow for one joint point.
 * Always returns reliable: false, source: 'flow' so downstream angles/VBT ignore it.
 */
export function trackJointOpticalFlow(prevThumb, currThumb, pt) {
  if (!prevThumb || !currThumb || !pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
  const k = currThumb.k || 1;
  const x = Math.round(pt.x * k);
  const y = Math.round(pt.y * k);
  const fwd = matchBlockPatch(prevThumb, currThumb, x, y);
  if (!fwd) return null;
  const bwd = matchBlockPatch(currThumb, prevThumb, x + fwd.dx, y + fwd.dy);
  if (!bwd || Math.hypot(fwd.dx + bwd.dx, fwd.dy + bwd.dy) > 1.1) return null;

  const baseConf = Number.isFinite(pt.confidence)
    ? pt.confidence
    : (Number.isFinite(pt.visibility) ? pt.visibility : 0.6);
  return {
    x: pt.x + fwd.dx / k,
    y: pt.y + fwd.dy / k,
    confidence: Math.max(0, Math.min(1, baseConf * 0.65)),
    source: 'flow',
    estimated: true,
    reliable: false,
  };
}

/**
 * Single affine transform for aspect-preserving ROI crops, black padding, and test-time roll.
 * Returns analytical inverse mapping normalized [0..1] crop output coords -> source pixel coords.
 */
export function warpCanvasForPose(ctx, src, box, deg = 0) {
  const q = (deg * Math.PI) / 180;
  const co = Math.cos(q);
  const si = Math.sin(q);
  const u = ctx.canvas.width;
  const v = ctx.canvas.height;
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const denomW = Math.max(1e-3, Math.abs(co) * box.w + Math.abs(si) * box.h);
  const denomH = Math.max(1e-3, Math.abs(si) * box.w + Math.abs(co) * box.h);
  const k = Math.min(u / denomW, v / denomH);

  ctx.resetTransform();
  ctx.fillStyle = 'black';
  ctx.fillRect(0, 0, u, v);
  ctx.setTransform(
    k * co,
    k * si,
    -k * si,
    k * co,
    u / 2 - k * (cx * co - cy * si),
    v / 2 - k * (cx * si + cy * co)
  );
  ctx.drawImage(src, 0, 0);
  ctx.resetTransform();

  return (p) => {
    const x = (p.x * u - u / 2) / k;
    const y = (p.y * v - v / 2) / k;
    return {
      ...p,
      x: cx + co * x + si * y,
      y: cy - si * x + co * y,
    };
  };
}
