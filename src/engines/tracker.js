/**
 * Object Tracking Engine (Manual Anchor ZNCC + Radial Ring Rotation Descriptor + Satellite Consensus).
 *
 * Key rules:
 * - Preserves the initial anchor template untouched as ground truth.
 * - Handles plate rotation, mild illumination/scale shifts, fast movement, and brief occlusion.
 * - On tracking failure, NEVER jumps to an unrelated object and NEVER bridges gaps with fake lines.
 * - Records lost frames explicitly and widens search to re-acquire the ORIGINAL anchor.
 */

import { Kalman2D } from './signal.js';

export function extractGrayscale(rgba, width, height) {
  const n = width * height;
  const gray = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    gray[i] = 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2];
  }
  return gray;
}

export function extractGrayscaleROI(rgba, roiW, roiH) {
  return extractGrayscale(rgba, roiW, roiH);
}

function extractNormalizedPatch(gray, width, height, cx, cy, radius) {
  const size = radius * 2 + 1;
  const x0 = Math.round(cx) - radius;
  const y0 = Math.round(cy) - radius;
  if (x0 < 0 || y0 < 0 || x0 + size > width || y0 + size > height) return null;

  const patch = new Float32Array(size * size);
  let sum = 0;
  let idx = 0;
  for (let dy = 0; dy < size; dy++) {
    const row = (y0 + dy) * width + x0;
    for (let dx = 0; dx < size; dx++) {
      const v = gray[row + dx];
      patch[idx++] = v;
      sum += v;
    }
  }
  const mean = sum / patch.length;
  let sq = 0;
  for (let i = 0; i < patch.length; i++) {
    const d = patch[i] - mean;
    patch[i] = d;
    sq += d * d;
  }
  const norm = Math.sqrt(sq);
  const std = Math.sqrt(sq / patch.length);
  if (norm < 1e-3) return { data: patch, size, radius, mean, std, norm: 0, flat: true };
  for (let i = 0; i < patch.length; i++) patch[i] /= norm;
  return { data: patch, size, radius, mean, std, norm, flat: false };
}

function scoreNormalizedPatch(gray, width, height, tmpl, cx, cy) {
  if (!tmpl || tmpl.flat) return -1;
  const r = tmpl.radius;
  const size = tmpl.size;
  const x0 = Math.round(cx) - r;
  const y0 = Math.round(cy) - r;
  if (x0 < 0 || y0 < 0 || x0 + size > width || y0 + size > height) {
    // Border partial-overlap ZNCC: keep tracking targets whose center slides right up to frame edge
    if (cx < 0 || cx >= width || cy < 0 || cy >= height) return -1;
    const dxStart = Math.max(0, -x0);
    const dyStart = Math.max(0, -y0);
    const dxEnd = Math.min(size, width - x0);
    const dyEnd = Math.min(size, height - y0);
    const spanX = dxEnd - dxStart;
    const spanY = dyEnd - dyStart;
    const validN = spanX * spanY;
    if (validN < Math.floor(size * size * 0.42)) return -1;

    const tData = tmpl.data;
    let sumG = 0;
    let sumT = 0;
    for (let dy = dyStart; dy < dyEnd; dy++) {
      const rowG = (y0 + dy) * width + x0;
      const rowT = dy * size;
      for (let dx = dxStart; dx < dxEnd; dx++) {
        sumG += gray[rowG + dx];
        sumT += tData[rowT + dx];
      }
    }
    const meanG = sumG / validN;
    const meanT = sumT / validN;
    let num = 0;
    let sqG = 0;
    let sqT = 0;
    for (let dy = dyStart; dy < dyEnd; dy++) {
      const rowG = (y0 + dy) * width + x0;
      const rowT = dy * size;
      for (let dx = dxStart; dx < dxEnd; dx++) {
        const dg = gray[rowG + dx] - meanG;
        const dt = tData[rowT + dx] - meanT;
        num += dg * dt;
        sqG += dg * dg;
        sqT += dt * dt;
      }
    }
    if (sqG < 1e-3 || sqT < 1e-6) return -1;
    if (Math.sqrt(sqG / validN) < Math.max(2.0, tmpl.std * 0.22)) return -1;
    return num / Math.sqrt(sqG * sqT);
  }

  const n = size * size;
  let sum = 0;
  for (let dy = 0; dy < size; dy++) {
    const row = (y0 + dy) * width + x0;
    for (let dx = 0; dx < size; dx++) {
      sum += gray[row + dx];
    }
  }
  const mean = sum / n;

  let num = 0;
  let sq = 0;
  let tIdx = 0;
  const tData = tmpl.data;
  for (let dy = 0; dy < size; dy++) {
    const row = (y0 + dy) * width + x0;
    for (let dx = 0; dx < size; dx++) {
      const d = gray[row + dx] - mean;
      num += d * tData[tIdx++];
      sq += d * d;
    }
  }
  if (sq < 1e-3) return -1;
  const candStd = Math.sqrt(sq / n);
  // Reject flat regions matching a textured template
  if (candStd < Math.max(2.0, tmpl.std * 0.22)) return -1;
  return num / Math.sqrt(sq);
}

/**
 * Rotation-invariant concentric radial ring intensity descriptor.
 * Sampling at 4 concentric rings (0.25R, 0.50R, 0.75R, 1.00R) allows spinning plates to keep matching.
 */
function extractRadialDescriptor(gray, width, height, cx, cy, radius) {
  const fractions = [0.22, 0.45, 0.70, 0.95];
  const samplesPerRing = 16;
  const means = new Float32Array(fractions.length);
  const stds = new Float32Array(fractions.length);

  for (let f = 0; f < fractions.length; f++) {
    const rad = Math.max(2, radius * fractions[f]);
    let sum = 0;
    const vals = [];
    for (let k = 0; k < samplesPerRing; k++) {
      const a = (k * Math.PI * 2) / samplesPerRing;
      const sx = Math.round(cx + Math.cos(a) * rad);
      const sy = Math.round(cy + Math.sin(a) * rad);
      if (sx >= 0 && sx < width && sy >= 0 && sy < height) {
        const v = gray[sy * width + sx];
        vals.push(v);
        sum += v;
      }
    }
    if (vals.length === 0) return null;
    const m = sum / vals.length;
    let sq = 0;
    for (let i = 0; i < vals.length; i++) {
      const d = vals[i] - m;
      sq += d * d;
    }
    means[f] = m;
    stds[f] = Math.sqrt(sq / vals.length);
  }

  // Zero-mean normalize ring mean profile for illumination invariance
  let globalMean = 0;
  for (let i = 0; i < means.length; i++) globalMean += means[i];
  globalMean /= means.length;
  let sq = 0;
  const normMeans = new Float32Array(means.length);
  for (let i = 0; i < means.length; i++) {
    const d = means[i] - globalMean;
    normMeans[i] = d;
    sq += d * d;
  }
  const norm = Math.sqrt(sq);
  if (norm > 1e-3) {
    for (let i = 0; i < normMeans.length; i++) normMeans[i] /= norm;
  }

  return { means, normMeans, stds, flat: norm < 1.5 };
}

function compareRadialDescriptors(a, b) {
  if (!a || !b) return 0;
  if (a.flat || b.flat) return a.flat === b.flat ? 0.5 : 0;
  let dot = 0;
  for (let i = 0; i < a.normMeans.length; i++) {
    dot += a.normMeans[i] * b.normMeans[i];
  }
  // Map [-1, 1] correlation to [0, 1]
  return Math.max(0, (dot + 1) / 2);
}

function subPixelOffset(gray, width, height, tmpl, cx, cy, centerScore) {
  const sxL = scoreNormalizedPatch(gray, width, height, tmpl, cx - 1, cy);
  const sxR = scoreNormalizedPatch(gray, width, height, tmpl, cx + 1, cy);
  const syU = scoreNormalizedPatch(gray, width, height, tmpl, cx, cy - 1);
  const syD = scoreNormalizedPatch(gray, width, height, tmpl, cx, cy + 1);

  let ox = 0;
  let oy = 0;
  if (sxL > -1 && sxR > -1) {
    const denom = 2 * (sxL - 2 * centerScore + sxR);
    if (Math.abs(denom) > 1e-5) ox = Math.max(-0.5, Math.min(0.5, (sxL - sxR) / denom));
  }
  if (syU > -1 && syD > -1) {
    const denom = 2 * (syU - 2 * centerScore + syD);
    if (Math.abs(denom) > 1e-5) oy = Math.max(-0.5, Math.min(0.5, (syU - syD) / denom));
  }
  return { ox, oy };
}

/**
 * Lightweight iterative single-window Lucas-Kanade optical flow proposal.
 * Tracks fast barbell translation across consecutive grayscale frames.
 */
export function estimateLKFlow(prevGray, currGray, width, height, cx, cy, winRadius = 14, maxStep = 28, maxIters = 5) {
  if (!prevGray || !currGray || !Number.isFinite(cx) || !Number.isFinite(cy)) {
    return { valid: false, x: null, y: null, dx: 0, dy: 0 };
  }
  const r = Math.max(6, Math.min(24, Math.round(winRadius)));
  if (cx < r + 2 || cx >= width - r - 2 || cy < r + 2 || cy >= height - r - 2) {
    return { valid: false, x: null, y: null, dx: 0, dy: 0 };
  }

  let gxx = 0;
  let gyy = 0;
  let gxy = 0;
  const px0 = Math.round(cx);
  const py0 = Math.round(cy);

  const ixBuf = [];
  const iyBuf = [];
  const pVals = [];
  const coords = [];

  for (let dy = -r; dy <= r; dy += 2) {
    const py = py0 + dy;
    const row = py * width;
    for (let dx = -r; dx <= r; dx += 2) {
      const px = px0 + dx;
      const ix = 0.5 * (prevGray[row + px + 1] - prevGray[row + px - 1]);
      const iy = 0.5 * (prevGray[(py + 1) * width + px] - prevGray[(py - 1) * width + px]);
      gxx += ix * ix;
      gyy += iy * iy;
      gxy += ix * iy;
      ixBuf.push(ix);
      iyBuf.push(iy);
      pVals.push(prevGray[row + px]);
      coords.push([px, py]);
    }
  }

  const det = gxx * gyy - gxy * gxy;
  if (det < 1e3) {
    return { valid: false, x: null, y: null, dx: 0, dy: 0 };
  }

  let ux = 0;
  let uy = 0;
  const sampleBilinear = (img, sx, sy) => {
    const x0 = Math.floor(sx);
    const y0 = Math.floor(sy);
    if (x0 < 0 || y0 < 0 || x0 >= width - 1 || y0 >= height - 1) return null;
    const fx = sx - x0;
    const fy = sy - y0;
    const row0 = y0 * width + x0;
    const row1 = row0 + width;
    return (
      img[row0] * (1 - fx) * (1 - fy) +
      img[row0 + 1] * fx * (1 - fy) +
      img[row1] * (1 - fx) * fy +
      img[row1 + 1] * fx * fy
    );
  };

  for (let iter = 0; iter < maxIters; iter++) {
    let bx = 0;
    let by = 0;
    let validCnt = 0;
    for (let k = 0; k < coords.length; k++) {
      const val = sampleBilinear(currGray, coords[k][0] + ux, coords[k][1] + uy);
      if (val === null) continue;
      const it = pVals[k] - val;
      bx += it * ixBuf[k];
      by += it * iyBuf[k];
      validCnt++;
    }
    if (validCnt < coords.length * 0.6) {
      return { valid: false, x: null, y: null, dx: 0, dy: 0 };
    }
    const dux = (gyy * bx - gxy * by) / det;
    const duy = (gxx * by - gxy * bx) / det;
    if (!Number.isFinite(dux) || !Number.isFinite(duy)) {
      return { valid: false, x: null, y: null, dx: 0, dy: 0 };
    }
    ux += dux;
    uy += duy;
    if (Math.hypot(ux, uy) > maxStep) {
      return { valid: false, x: null, y: null, dx: 0, dy: 0 };
    }
    if (Math.hypot(dux, duy) < 0.08) break;
  }

  const nx = cx + ux;
  const ny = cy + uy;
  if (nx < r || nx >= width - r || ny < r || ny >= height - r) {
    return { valid: false, x: null, y: null, dx: 0, dy: 0 };
  }
  return { valid: true, x: nx, y: ny, dx: ux, dy: uy };
}

/**
 * Bounded radial-symmetry refinement (capped strictly at <= 2.0px shift)
 * so the tracked anchor stays centered on concentric barbell plate rings
 * rather than drifting toward logos or rim highlights.
 */
export function refinePlateCenter(gray, width, height, cx, cy, ringRadius = 14) {
  if (!gray || !Number.isFinite(cx) || !Number.isFinite(cy)) return { x: cx, y: cy, shifted: 0 };
  const r = Math.max(6, Math.min(30, Math.round(ringRadius)));
  if (cx < r + 4 || cx >= width - r - 4 || cy < r + 4 || cy >= height - r - 4) {
    return { x: cx, y: cy, shifted: 0 };
  }

  const angles = 12;
  const cosT = new Float32Array(angles);
  const sinT = new Float32Array(angles);
  for (let a = 0; a < angles; a++) {
    const th = (a * Math.PI * 2) / angles;
    cosT[a] = Math.cos(th);
    sinT[a] = Math.sin(th);
  }
  const radii = [Math.max(4, Math.round(r * 0.45)), Math.max(6, Math.round(r * 0.85))];

  const symScore = (px, py) => {
    let total = 0;
    let strong = 0;
    for (const rad of radii) {
      for (let a = 0; a < angles; a++) {
        const sx = Math.round(px + cosT[a] * rad);
        const sy = Math.round(py + sinT[a] * rad);
        if (sx <= 0 || sx >= width - 1 || sy <= 0 || sy >= height - 1) continue;
        const gx = gray[sy * width + sx + 1] - gray[sy * width + sx - 1];
        const gy = gray[(sy + 1) * width + sx] - gray[(sy - 1) * width + sx];
        const mag = Math.hypot(gx, gy);
        if (mag > 6) {
          const align = Math.abs(gx * cosT[a] + gy * sinT[a]) / mag;
          total += mag * align;
          if (align > 0.7) strong++;
        }
      }
    }
    return strong >= angles * 0.9 ? total : 0;
  };

  const baseScore = symScore(cx, cy);
  if (baseScore <= 0) return { x: cx, y: cy, shifted: 0 };

  let bestScore = baseScore;
  let bestX = cx;
  let bestY = cy;
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      if (dx === 0 && dy === 0) continue;
      if (Math.hypot(dx, dy) > 2.01) continue;
      const sc = symScore(cx + dx, cy + dy);
      if (sc > bestScore * 1.12) {
        bestScore = sc;
        bestX = cx + dx;
        bestY = cy + dy;
      }
    }
  }
  const shifted = Math.hypot(bestX - cx, bestY - cy);
  return { x: bestX, y: bestY, shifted };
}

function extractDownsampledPatch(gray, width, height, cx, cy, halfRadius) {
  const step = 2;
  const side = Math.floor(halfRadius / step) * 2 + 1; // samples -half..+half by 2
  const r2 = Math.floor(halfRadius / step) * step;
  if (cx - r2 < 0 || cx + r2 >= width || cy - r2 < 0 || cy + r2 >= height) return null;
  const data = new Float32Array(side * side);
  let sum = 0;
  let k = 0;
  for (let dy = -r2; dy <= r2; dy += step) {
    const row = (cy + dy) * width;
    for (let dx = -r2; dx <= r2; dx += step) {
      const v = gray[row + cx + dx];
      data[k++] = v;
      sum += v;
    }
  }
  const mean = sum / k;
  let sq = 0;
  for (let i = 0; i < k; i++) {
    const d = data[i] - mean;
    data[i] = d;
    sq += d * d;
  }
  const std = Math.sqrt(sq / k);
  if (std < 4.0) return null;
  const norm = Math.sqrt(sq);
  for (let i = 0; i < k; i++) data[i] /= norm;
  return { data, r2, step, side, std };
}

function scoreDownsampledPatch(gray, width, height, tmpl, cx, cy) {
  if (!tmpl) return null;
  const { data, r2, step } = tmpl;
  if (cx - r2 < 0 || cx + r2 >= width || cy - r2 < 0 || cy + r2 >= height) return null;
  const n = data.length;
  let sum = 0;
  let k = 0;
  for (let dy = -r2; dy <= r2; dy += step) {
    const row = (cy + dy) * width;
    for (let dx = -r2; dx <= r2; dx += step) {
      sum += gray[row + cx + dx];
      k++;
    }
  }
  const mean = sum / n;
  let dot = 0;
  let sq = 0;
  k = 0;
  for (let dy = -r2; dy <= r2; dy += step) {
    const row = (cy + dy) * width;
    for (let dx = -r2; dx <= r2; dx += step) {
      const v = gray[row + cx + dx] - mean;
      dot += v * data[k++];
      sq += v * v;
    }
  }
  if (sq < n * 9) return 0; // flat background patch
  return dot / Math.sqrt(sq);
}

export class ZNCCTracker {
  constructor(options = {}) {
    this.patchRadius = options.patchRadius ?? 18;
    this.effectivePatchRadius = this.patchRadius;
    this.searchRadius = options.searchRadius ?? 36;
    this.confidenceThreshold = options.confidenceThreshold ?? 0.58;
    this.reacquireThreshold = options.reacquireThreshold ?? 0.68;
    this.adaptiveUpdateThreshold = options.adaptiveUpdateThreshold ?? 0.82;
    this.horizontalCorridorRatio = Math.max(0.15, Math.min(0.75, options.horizontalCorridorRatio ?? 0.28));
    this.satelliteRadius = Math.max(6, Math.round(this.patchRadius * 0.45));
    this.anchorTemplate = null;
    this.adaptiveTemplate = null;
    this.anchorRadial = null;
    this.contextTemplate = null;
    this.pendingReacquire = null;
    this.satellites = [];
    this.kalman = new Kalman2D();
    this.prevGray = null;
    this.prevRoiMeta = null;
    this.plateRadiusHint = options.plateRadiusHint ?? null;
    this.hybridMode = options.hybridMode !== undefined ? Boolean(options.hybridMode) : true;
    this.plateModel = null;
    this.lastX = null;
    this.lastY = null;
    this.lastValidX = null;
    this.lastValidY = null;
    this.lastWinX = null;
    this.lastWinY = null;
    this.velX = 0;
    this.velY = 0;
    this.lostStreak = 0;
    this.initialized = false;
    this.initError = null;
    this.initRecovered = false;
    this.anchorX = null;
    this.anchorY = null;
    this.anchorWinX = null;
    this.anchorWinY = null;
    this.anchorOffsetX = 0;
    this.anchorOffsetY = 0;
  }

  init(gray, width, height, x, y, options = {}) {
    if (options.patchRadius) this.patchRadius = Math.max(8, Math.min(48, Math.round(options.patchRadius)));
    if (options.searchRadius) this.searchRadius = Math.max(12, Math.min(120, Math.round(options.searchRadius)));
    if (options.confidenceThreshold !== undefined) this.confidenceThreshold = options.confidenceThreshold;
    if (options.reacquireThreshold !== undefined) this.reacquireThreshold = options.reacquireThreshold;
    if (options.plateRadiusHint !== undefined) this.plateRadiusHint = options.plateRadiusHint;
    if (options.hybridMode !== undefined) this.hybridMode = Boolean(options.hybridMode);

    this.initialized = false;
    this.initError = null;
    this.initRecovered = false;
    this.anchorTemplate = null;
    this.adaptiveTemplate = null;
    this.anchorRadial = null;
    this.contextTemplate = null;
    this.pendingReacquire = null;
    this.plateModel = null;
    this.satellites = [];
    this.prevGray = null;
    this.prevRoiMeta = null;
    this.kalman.reset();

    if (!gray || !Number.isFinite(x) || !Number.isFinite(y) || width <= 0 || height <= 0) {
      this.initError = 'invalid_input';
      return false;
    }

    // Strictly reject genuinely out-of-frame target points
    if (x < 0 || x >= width || y < 0 || y >= height) {
      this.initError = 'flat_or_oob';
      return false;
    }

    // Boundary-clamped asymmetric anchor patch: supports points near image borders (e.g. X=636.68 / 640)
    const effR = Math.max(6, Math.min(this.patchRadius, Math.floor((width - 2) / 2), Math.floor((height - 2) / 2)));
    if (effR < 6 || width < effR * 2 + 2 || height < effR * 2 + 2) {
      this.initError = 'flat_or_oob';
      return false;
    }
    this.effectivePatchRadius = effR;
    this.satelliteRadius = Math.max(6, Math.round(effR * 0.45));

    const winCx = Number.isFinite(options._winCx)
      ? Math.max(effR, Math.min(width - effR - 1, Math.round(options._winCx)))
      : Math.max(effR, Math.min(width - effR - 1, Math.round(x)));
    const winCy = Number.isFinite(options._winCy)
      ? Math.max(effR, Math.min(height - effR - 1, Math.round(options._winCy)))
      : Math.max(effR, Math.min(height - effR - 1, Math.round(y)));

    const patch = extractNormalizedPatch(gray, width, height, winCx, winCy, effR);
    if (!patch || patch.flat || patch.std < 5.0) {
      this.initError = 'flat_or_oob';
      return false;
    }

    this.anchorTemplate = patch;
    this.adaptiveTemplate = { ...patch, data: new Float32Array(patch.data) };
    this.anchorRadial = extractRadialDescriptor(gray, width, height, winCx, winCy, effR);
    this.contextTemplate = extractDownsampledPatch(gray, width, height, winCx, winCy, effR * 2);

    // Build geometric plate ellipse model for hybrid identity re-detection
    if (this.hybridMode) {
      const ell = detectPlateEllipseAtPoint(gray, width, height, x, y, {
        minR: Math.max(12, Math.round(effR * 0.85)),
        maxR: this.plateRadiusHint ? Math.round(this.plateRadiusHint * 1.45) : Math.floor(Math.min(width, height) * 0.32),
      });
      if (ell && ell.score >= 0.35) {
        const modelRad = Math.max(effR, Math.round((ell.rx + ell.ry) * 0.5));
        this.plateModel = {
          rx: ell.rx,
          ry: ell.ry,
          majorPx: ell.majorPx,
          minorPx: ell.minorPx,
          aspectRatio: ell.aspectRatio,
          obliquityDeg: ell.obliquityDeg,
          score: ell.score,
          radialDesc: extractRadialDescriptor(gray, width, height, x, y, Math.min(modelRad, Math.floor(Math.min(width, height) * 0.45))),
          offsetX: x - ell.x,
          offsetY: y - ell.y,
        };
      }
    }

    // 4 satellite sub-patches at diagonal offsets for occlusion & rotation backup
    const off = Math.round(effR * 0.65);
    const offsets = [
      [-off, -off],
      [off, -off],
      [-off, off],
      [off, off],
    ];
    for (const [ox, oy] of offsets) {
      const sat = extractNormalizedPatch(gray, width, height, winCx + ox, winCy + oy, this.satelliteRadius);
      if (sat && !sat.flat) {
        this.satellites.push({ ox, oy, tmpl: sat });
      }
    }

    this.anchorX = x;
    this.anchorY = y;
    this.anchorWinX = winCx;
    this.anchorWinY = winCy;
    this.anchorOffsetX = x - winCx;
    this.anchorOffsetY = y - winCy;
    this.resetToAnchor();
    this.prevGray = new Float32Array(gray);
    this.prevRoiMeta = { roiX: 0, roiY: 0, roiW: width, roiH: height };
    this.initialized = true;
    return true;
  }

  /**
   * Attempts standard boundary-clamped init; if the exact point is locally flat
   * inside a textured frame, scans concentric offsets nearby for the highest-texture
   * patch and preserves anchorOffset so reported coords still track the user's exact target.
   */
  initWithLocalRecovery(gray, width, height, x, y, options = {}) {
    if (this.init(gray, width, height, x, y, options)) {
      return true;
    }
    if (!gray || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x >= width || y < 0 || y >= height) {
      return false;
    }

    // Check global frame variance first so genuinely blank frames still fail cleanly (T19)
    let gSum = 0;
    let gSq = 0;
    let gCnt = 0;
    const step = Math.max(4, Math.round(Math.min(width, height) / 32));
    for (let sy = step; sy < height; sy += step) {
      const row = sy * width;
      for (let sx = step; sx < width; sx += step) {
        const v = gray[row + sx];
        gSum += v;
        gSq += v * v;
        gCnt++;
      }
    }
    if (gCnt < 4) return false;
    const gMean = gSum / gCnt;
    const gStd = Math.sqrt(Math.max(0, gSq / gCnt - gMean * gMean));
    if (gStd < 4.5) return false;

    const effR = Math.max(6, Math.min(this.patchRadius, Math.floor((width - 2) / 2), Math.floor((height - 2) / 2)));
    const maxRad = Math.min(32, this.searchRadius);
    let bestStd = 6.9;
    let bestCx = null;
    let bestCy = null;

    for (let rad = 6; rad <= maxRad; rad += 4) {
      const samples = 12;
      for (let k = 0; k < samples; k++) {
        const a = (k * Math.PI * 2) / samples;
        const cx = Math.max(effR, Math.min(width - effR - 1, Math.round(x + Math.cos(a) * rad)));
        const cy = Math.max(effR, Math.min(height - effR - 1, Math.round(y + Math.sin(a) * rad)));
        const p = extractNormalizedPatch(gray, width, height, cx, cy, effR);
        if (p && !p.flat && p.std > bestStd) {
          bestStd = p.std;
          bestCx = cx;
          bestCy = cy;
        }
      }
    }

    if (bestCx !== null && bestCy !== null) {
      const ok = this.init(gray, width, height, x, y, { ...options, _winCx: bestCx, _winCy: bestCy });
      if (ok) {
        this.initRecovered = true;
        return true;
      }
    }
    return false;
  }

  resetToAnchor() {
    if (!this.anchorTemplate || this.anchorX === null || this.anchorY === null) return;
    this.adaptiveTemplate = { ...this.anchorTemplate, data: new Float32Array(this.anchorTemplate.data) };
    const winX = this.anchorWinX ?? this.anchorX;
    const winY = this.anchorWinY ?? this.anchorY;
    this.kalman.init(winX, winY);
    this.prevGray = null;
    this.prevRoiMeta = null;
    this.lastX = this.anchorX;
    this.lastY = this.anchorY;
    this.lastValidX = this.anchorX;
    this.lastValidY = this.anchorY;
    this.lastWinX = winX;
    this.lastWinY = winY;
    this.velX = 0;
    this.velY = 0;
    this.lostStreak = 0;
    this.pendingReacquire = null;
  }

  getRecommendedROI(fullW, fullH) {
    const r = this.effectivePatchRadius || this.patchRadius;
    const sr = this.searchRadius;
    const pad = sr + r + 10;
    const cx = this.lastWinX ?? this.lastValidX ?? fullW / 2;
    const cy = this.lastWinY ?? this.lastValidY ?? fullH / 2;
    const roiX = Math.max(0, Math.floor(cx - pad));
    const roiY = Math.max(0, Math.floor(cy - pad));
    const roiX2 = Math.min(fullW, Math.ceil(cx + pad));
    const roiY2 = Math.min(fullH, Math.ceil(cy + pad));
    return { roiX, roiY, roiW: Math.max(r * 2 + 4, roiX2 - roiX), roiH: Math.max(r * 2 + 4, roiY2 - roiY) };
  }

  _scoreCandidate(gray, width, height, cx, cy, useAdaptive = true) {
    const anchorScore = scoreNormalizedPatch(gray, width, height, this.anchorTemplate, cx, cy);
    if (anchorScore < -0.5) {
      return { combined: -1, anchorScore: -1, adaptiveScore: -1, radialScore: 0, satScore: -1 };
    }
    const adaptiveScore = useAdaptive && this.adaptiveTemplate
      ? scoreNormalizedPatch(gray, width, height, this.adaptiveTemplate, cx, cy)
      : anchorScore;

    const bestTmpl = Math.max(anchorScore, adaptiveScore);
    const radial = extractRadialDescriptor(gray, width, height, cx, cy, this.effectivePatchRadius);
    const radialScore = compareRadialDescriptors(this.anchorRadial, radial);

    // Use radial descriptor to protect against rotating plates (where raw ZNCC drops slightly)
    let combined = 0.72 * bestTmpl + 0.28 * radialScore;
    if (bestTmpl < 0.38) {
      // Never accept a radial-only match when pixel template disagrees sharply
      combined = Math.min(combined, bestTmpl + 0.12);
    }

    return { combined, anchorScore, adaptiveScore, radialScore, satScore: null };
  }

  _satelliteConsensus(gray, width, height, cx, cy) {
    if (this.satellites.length === 0) return null;
    let sum = 0;
    let valid = 0;
    for (const sat of this.satellites) {
      const s = scoreNormalizedPatch(gray, width, height, sat.tmpl, cx + sat.ox, cy + sat.oy);
      if (s > 0.2) {
        sum += s;
        valid++;
      }
    }
    if (valid === 0) return 0;
    return sum / this.satellites.length;
  }

  /**
   * Fast sub-frame ROI tracking entry point. Avoids transferring/converting the entire 640×1138 frame
   * when tracking is locked onto the barbell.
   */
  trackFrameROI(roiGray, roiX, roiY, roiW, roiH, fullW, fullH, frameIdx = 0) {
    if (!this.initialized || !this.anchorTemplate) {
      return { frameIdx, x: null, y: null, tracked: false, confidence: 0, status: 'uninitialized' };
    }
    return this._trackInternal(roiGray, roiW, roiH, roiX, roiY, fullW, fullH, frameIdx, true);
  }

  trackFrame(gray, width, height, frameIdx = 0) {
    if (!this.initialized || !this.anchorTemplate) {
      return { frameIdx, x: null, y: null, tracked: false, confidence: 0, status: 'uninitialized' };
    }
    return this._trackInternal(gray, width, height, 0, 0, width, height, frameIdx, false);
  }

  _trackInternal(gray, bufW, bufH, offX, offY, fullW, fullH, frameIdx, isSubRoi) {
    const r = this.effectivePatchRadius || this.patchRadius;
    const isLost = this.lostStreak > 0;
    const diag = Math.hypot(fullW, fullH);

    // Kalman constant-velocity prediction on template window center
    let predWinX = this.lastWinX ?? (fullW / 2);
    let predWinY = this.lastWinY ?? (fullH / 2);
    if (!isLost && this.kalman.initialized) {
      const kp = this.kalman.predict(1);
      if (kp && Number.isFinite(kp.x) && Number.isFinite(kp.y)) {
        const dx = Math.max(-this.searchRadius * 0.75, Math.min(this.searchRadius * 0.75, kp.x - predWinX));
        const dy = Math.max(-this.searchRadius * 0.75, Math.min(this.searchRadius * 0.75, kp.y - predWinY));
        predWinX += dx;
        predWinY += dy;
      }
    }
    const minBoundX = offX === 0 ? 0 : r;
    const maxBoundX = offX + bufW >= fullW ? bufW - 1 : bufW - r - 1;
    const minBoundY = offY === 0 ? 0 : r;
    const maxBoundY = offY + bufH >= fullH ? bufH - 1 : bufH - r - 1;
    const localBaseX = Math.max(minBoundX, Math.min(maxBoundX, Math.round(predWinX - offX)));
    const localBaseY = Math.max(minBoundY, Math.min(maxBoundY, Math.round(predWinY - offY)));

    // Lightweight Lucas-Kanade optical flow proposal (only when prevGray shares same coordinate layout)
    let lkProp = { valid: false, x: null, y: null };
    const prevMeta = this.prevRoiMeta;
    if (!isLost && this.prevGray && prevMeta && this.lastWinX !== null && this.lastWinY !== null) {
      const sameBuf = prevMeta.roiX === offX && prevMeta.roiY === offY && prevMeta.roiW === bufW && prevMeta.roiH === bufH;
      if (sameBuf) {
        lkProp = estimateLKFlow(
          this.prevGray,
          gray,
          bufW,
          bufH,
          this.lastWinX - offX,
          this.lastWinY - offY,
          Math.min(16, r),
          this.searchRadius
        );
      }
    }

    let bestScore = -1;
    let bestAnchor = -1;
    let bestRadial = 0;
    let bestX = localBaseX;
    let bestY = localBaseY;
    let fastAccepted = false;
    let bestEval = null;
    let finalX = localBaseX;
    let finalY = localBaseY;

    // Fast LK short-circuit: when optical flow + local 3px polish locks strongly, skip full grid scan (~10x faster)
    if (!isLost) {
      const seedX = lkProp.valid
        ? Math.max(minBoundX, Math.min(maxBoundX, Math.round(lkProp.x)))
        : localBaseX;
      const seedY = lkProp.valid
        ? Math.max(minBoundY, Math.min(maxBoundY, Math.round(lkProp.y)))
        : localBaseY;
      let fastEval = this._scoreCandidate(gray, bufW, bufH, seedX, seedY, true);
      let fx = seedX;
      let fy = seedY;
      if (fastEval.anchorScore >= 0.55) {
        for (let dy = -3; dy <= 3; dy++) {
          for (let dx = -3; dx <= 3; dx++) {
            const cx = seedX + dx;
            const cy = seedY + dy;
            if (cx < minBoundX || cx > maxBoundX || cy < minBoundY || cy > maxBoundY) continue;
            const ev = this._scoreCandidate(gray, bufW, bufH, cx, cy, true);
            if (ev.combined > fastEval.combined) {
              fastEval = ev;
              fx = cx;
              fy = cy;
            }
          }
        }
      }
      if (fastEval.anchorScore >= 0.80 && fastEval.combined >= Math.max(0.76, this.confidenceThreshold + 0.14)) {
        bestEval = fastEval;
        bestScore = Math.max(fastEval.anchorScore, fastEval.adaptiveScore);
        bestAnchor = fastEval.anchorScore;
        finalX = fx;
        finalY = fy;
        fastAccepted = true;
      }
    }

    if (!fastAccepted) {
      const reacqRadius = Math.min(
        Math.max(fullW, fullH) * 0.26,
        this.searchRadius * (1.45 + Math.min(5, this.lostStreak) * 0.25)
      );
      const activeRadius = isLost
        ? Math.round(Math.min(reacqRadius, Math.max(bufW, bufH)))
        : this.searchRadius;
      const coarseStep = isLost ? 4 : 2;

      const minX = Math.max(minBoundX, localBaseX - activeRadius);
      const maxX = Math.min(maxBoundX, localBaseX + activeRadius);
      const minY = Math.max(minBoundY, localBaseY - activeRadius);
      const maxY = Math.min(maxBoundY, localBaseY + activeRadius);

      for (let y = minY; y <= maxY; y += coarseStep) {
        for (let x = minX; x <= maxX; x += coarseStep) {
          const res = scoreNormalizedPatch(gray, bufW, bufH, this.anchorTemplate, x, y);
          const adapt = !isLost && this.adaptiveTemplate
            ? scoreNormalizedPatch(gray, bufW, bufH, this.adaptiveTemplate, x, y)
            : res;
          const tmplMax = Math.max(res, adapt);
          if (tmplMax > bestScore) {
            bestScore = tmplMax;
            bestAnchor = res;
            bestX = x;
            bestY = y;
          }
        }
      }

      if (lkProp.valid) {
        const lx = Math.max(minBoundX, Math.min(maxBoundX, Math.round(lkProp.x)));
        const ly = Math.max(minBoundY, Math.min(maxBoundY, Math.round(lkProp.y)));
        const lRes = scoreNormalizedPatch(gray, bufW, bufH, this.anchorTemplate, lx, ly);
        const lAdapt = this.adaptiveTemplate
          ? scoreNormalizedPatch(gray, bufW, bufH, this.adaptiveTemplate, lx, ly)
          : lRes;
        const lMax = Math.max(lRes, lAdapt);
        if (lMax > bestScore) {
          bestScore = lMax;
          bestAnchor = lRes;
          bestX = lx;
          bestY = ly;
        }
      }

      // Bounded expanding reacquire scan every 2 lost frames against ORIGINAL anchor only (clamped to horizontal corridor)
      if (isLost && !isSubRoi && this.lostStreak % 2 === 0 && bestScore < this.reacquireThreshold) {
        const scanStep = 6;
        const winRefX = this.lastWinX ?? this.anchorWinX ?? (localBaseX + offX);
        const winRefY = this.lastWinY ?? this.anchorWinY ?? (localBaseY + offY);
        const corrRef = this.anchorWinX ?? this.anchorX;
        const corrHalf = fullW * this.horizontalCorridorRatio;
        let expX0 = Math.max(minBoundX, Math.round(winRefX - offX - reacqRadius));
        let expX1 = Math.min(maxBoundX, Math.round(winRefX - offX + reacqRadius));
        if (corrRef !== null) {
          expX0 = Math.max(expX0, Math.round(corrRef - corrHalf - offX));
          expX1 = Math.min(expX1, Math.round(corrRef + corrHalf - offX));
        }
        const expY0 = Math.max(minBoundY, Math.round(winRefY - offY - reacqRadius));
        const expY1 = Math.min(maxBoundY, Math.round(winRefY - offY + reacqRadius));
        if (expX1 >= expX0) {
          for (let y = expY0; y <= expY1; y += scanStep) {
            for (let x = expX0; x <= expX1; x += scanStep) {
              const res = scoreNormalizedPatch(gray, bufW, bufH, this.anchorTemplate, x, y);
              if (res > bestScore) {
                bestScore = res;
                bestAnchor = res;
                bestX = x;
                bestY = y;
              }
            }
          }
        }
        // After 4 lost frames, also sweep the vertical anchor column so a lost barbell re-locks along its true lift path
        if (this.lostStreak >= 4 && corrRef !== null) {
          const colX0 = Math.max(minBoundX, Math.round(corrRef - this.searchRadius - offX));
          const colX1 = Math.min(maxBoundX, Math.round(corrRef + this.searchRadius - offX));
          for (let y = minBoundY; y <= maxBoundY; y += scanStep) {
            for (let x = colX0; x <= colX1; x += scanStep) {
              const res = scoreNormalizedPatch(gray, bufW, bufH, this.anchorTemplate, x, y);
              if (res > bestScore) {
                bestScore = res;
                bestAnchor = res;
                bestX = x;
                bestY = y;
              }
            }
          }
        }
      }

      const refX = bestX;
      const refY = bestY;
      const refineRad = isLost ? 4 : 2;
      bestEval = this._scoreCandidate(gray, bufW, bufH, refX, refY, !isLost);
      finalX = refX;
      finalY = refY;

      for (let dy = -refineRad; dy <= refineRad; dy++) {
        for (let dx = -refineRad; dx <= refineRad; dx++) {
          const cx = refX + dx;
          const cy = refY + dy;
          if (cx < minBoundX || cx > maxBoundX || cy < minBoundY || cy > maxBoundY) continue;
          const ev = this._scoreCandidate(gray, bufW, bufH, cx, cy, !isLost);
          if (ev.combined > bestEval.combined) {
            bestEval = ev;
            finalX = cx;
            finalY = cy;
          }
        }
      }
    }

    bestAnchor = bestEval.anchorScore;
    bestRadial = bestEval.radialScore;
    const satScore = this._satelliteConsensus(gray, bufW, bufH, finalX, finalY);

    let confidence = bestEval.combined;
    if (satScore !== null && !isLost && bestAnchor >= 0.42 && satScore > bestEval.combined) {
      confidence = 0.78 * bestEval.combined + 0.22 * satScore;
    }

    const candGlobalX = finalX + offX;
    const candGlobalY = finalY + offY;
    const maxStepPx = Math.min(Math.max(this.searchRadius * 1.05, 44), diag * 0.06);
    const stepFromLast = (this.lastWinX !== null && this.lastWinY !== null)
      ? Math.hypot(candGlobalX - this.lastWinX, candGlobalY - this.lastWinY)
      : 0;
    const spatialStepFail = !isLost && stepFromLast > maxStepPx && bestAnchor < 0.88;

    const corridorRefX = this.anchorWinX ?? this.anchorX;
    const corridorLimitX = fullW * this.horizontalCorridorRatio;
    const outsideCorridor = corridorRefX !== null && Math.abs(candGlobalX - corridorRefX) > corridorLimitX;

    let ctxScore = null;
    if (this.contextTemplate && (isLost || confidence < 0.82 || outsideCorridor)) {
      ctxScore = scoreDownsampledPatch(gray, bufW, bufH, this.contextTemplate, finalX, finalY);
    }

    const corridorFail =
      outsideCorridor &&
      !(bestAnchor >= 0.86 && bestRadial >= 0.82 && (ctxScore === null || ctxScore >= 0.45));

    const contextMismatch = Boolean(
      ctxScore !== null && ctxScore < 0.32 && bestAnchor < 0.84
    );

    const requiredThreshold = isLost ? this.reacquireThreshold : this.confidenceThreshold;
    const passesAnchorCheck = isLost ? bestAnchor >= Math.max(0.55, this.reacquireThreshold - 0.12) : bestAnchor >= 0.36;
    const passesZncc = passesAnchorCheck && !spatialStepFail && !corridorFail && !contextMismatch && confidence >= requiredThreshold;

    // Hybrid Plate-Identity Re-Detection (Method D): runs ONLY when ZNCC FAILS (never overrides a passing ZNCC match!)
    let hybridEllipseHit = null;
    if (this.hybridMode && this.plateModel && !passesZncc) {
      const pm = this.plateModel;
      const basePredX = Math.max(0, Math.min(fullW - 1, predWinX - offX + this.anchorOffsetX));
      const basePredY = Math.max(0, Math.min(fullH - 1, predWinY - offY + this.anchorOffsetY));
      const sRad = Math.min(Math.round(this.searchRadius * 1.35), 56, Math.max(bufW, bufH));
      const searchBox = {
        x0: Math.max(0, Math.floor(basePredX - sRad)),
        y0: Math.max(0, Math.floor(basePredY - sRad)),
        x1: Math.min(bufW - 1, Math.ceil(basePredX + sRad)),
        y1: Math.min(bufH - 1, Math.ceil(basePredY + sRad)),
      };
      const cands = detectPlateEllipses(gray, bufW, bufH, {
        expectedRx: pm.rx,
        expectedRy: pm.ry,
        searchBox,
        maxCandidates: 4,
      });
      const maxJumpPx = Math.min(this.searchRadius * 1.35, 56);
      const modelRad = Math.max(r, Math.round((pm.rx + pm.ry) * 0.5));
      const minCandAnchor = isLost ? 0.54 : 0.48;
      let bestHybrid = null;
      for (const cand of cands) {
        if (cand.rimConsensus < 0.48) continue;
        const dist = Math.hypot(cand.x - basePredX, cand.y - basePredY);
        if (dist > maxJumpPx) continue;
        const candRad = extractRadialDescriptor(gray, bufW, bufH, cand.x, cand.y, Math.min(modelRad, Math.floor(Math.min(bufW, bufH) * 0.45)));
        const radSim = pm.radialDesc ? compareRadialDescriptors(pm.radialDesc, candRad) : 0.6;
        if (radSim < 0.62) continue;

        const candWinX = Math.max(0, Math.min(bufW - 1, Math.round(cand.x + (pm.offsetX || 0) - this.anchorOffsetX)));
        const candWinY = Math.max(0, Math.min(bufH - 1, Math.round(cand.y + (pm.offsetY || 0) - this.anchorOffsetY)));
        const candAnchor = scoreNormalizedPatch(gray, bufW, bufH, this.anchorTemplate, candWinX, candWinY);
        const strongLocalRim = dist <= 26 && cand.rimConsensus >= 0.68 && radSim >= 0.72;
        if (!strongLocalRim) {
          if (candAnchor < minCandAnchor) continue;
          const candCtx = this.contextTemplate
            ? scoreDownsampledPatch(gray, bufW, bufH, this.contextTemplate, candWinX, candWinY)
            : null;
          if (candCtx !== null && candCtx < 0.34 && candAnchor < 0.82) continue;
        }
        if (
          corridorRefX !== null &&
          Math.abs(cand.x + offX - corridorRefX) > corridorLimitX &&
          !(candAnchor >= 0.86 && radSim >= 0.82)
        ) {
          continue;
        }
        // Motion-continuity + rim + radial identity fused score
        const contBonus = Math.max(0, 1 - dist / Math.max(24, maxJumpPx));
        const hScore = 0.45 * cand.score + 0.35 * radSim + 0.20 * contBonus;
        if (!bestHybrid || hScore > bestHybrid.hScore) {
          bestHybrid = { ...cand, radSim, hScore, candAnchor };
        }
      }
      if (bestHybrid && bestHybrid.hScore >= 0.60) {
        hybridEllipseHit = bestHybrid;
      }
    }

    if (!hybridEllipseHit && !passesZncc) {
      this.lostStreak++;
      this.velX *= 0.4;
      this.velY *= 0.4;
      if (this.kalman.initialized) {
        this.kalman.vx *= 0.4;
        this.kalman.vy *= 0.4;
      }
      const failureStage = spatialStepFail || corridorFail
        ? 'spatial_gate'
        : contextMismatch
          ? 'context_mismatch'
          : (!passesAnchorCheck ? 'low_anchor' : 'low_confidence');
      return {
        frameIdx,
        x: null,
        y: null,
        tracked: false,
        confidence: Math.max(0, Math.min(1, confidence)),
        anchorScore: Math.max(0, bestAnchor),
        radialScore: bestRadial,
        ellipseScore: 0,
        trackerMethodUsed: 'lost',
        failureStage,
        status: 'lost',
      };
    }

    let globalWinX;
    let globalWinY;
    let reportX;
    let reportY;
    let trackerMethodUsed;
    let outConfidence;
    let ellipseScore = 0;

    if (hybridEllipseHit) {
      ellipseScore = hybridEllipseHit.score;
      reportX = Math.max(0, Math.min(fullW - 1, hybridEllipseHit.x + offX + (this.plateModel?.offsetX || 0)));
      reportY = Math.max(0, Math.min(fullH - 1, hybridEllipseHit.y + offY + (this.plateModel?.offsetY || 0)));
      globalWinX = reportX - this.anchorOffsetX;
      globalWinY = reportY - this.anchorOffsetY;
      outConfidence = Math.max(0, Math.min(1, Math.max(confidence, hybridEllipseHit.hScore)));
      trackerMethodUsed = isLost ? 'reacquired_ellipse' : 'hybrid_ellipse';
    } else {
      // Parabolic sub-pixel refinement
      const refTmpl = bestEval.adaptiveScore > bestEval.anchorScore && !isLost
        ? this.adaptiveTemplate
        : this.anchorTemplate;
      const refCenterScore = Math.max(bestEval.anchorScore, bestEval.adaptiveScore);
      const { ox, oy } = subPixelOffset(gray, bufW, bufH, refTmpl, finalX, finalY, refCenterScore);
      let subWinX = finalX + ox;
      let subWinY = finalY + oy;

      // Bounded radial-symmetry plate center refinement (<= 2.0px) when anchor match is strong & centered
      if (bestAnchor >= 0.72 && bestRadial >= 0.78 && Math.abs(this.anchorOffsetX) < 1 && Math.abs(this.anchorOffsetY) < 1) {
        const sym = refinePlateCenter(gray, bufW, bufH, subWinX, subWinY, this.plateRadiusHint || r);
        if (sym.shifted > 0 && sym.shifted <= 2.01) {
          const symScore = scoreNormalizedPatch(gray, bufW, bufH, this.anchorTemplate, Math.round(sym.x), Math.round(sym.y));
          if (symScore >= bestAnchor - 0.04) {
            subWinX = sym.x;
            subWinY = sym.y;
          }
        }
      }

      globalWinX = subWinX + offX;
      globalWinY = subWinY + offY;
      reportX = Math.max(0, Math.min(fullW - 1, globalWinX + this.anchorOffsetX));
      reportY = Math.max(0, Math.min(fullH - 1, globalWinY + this.anchorOffsetY));
      outConfidence = Math.max(0, Math.min(1, confidence));
      trackerMethodUsed = fastAccepted ? 'lk_fast' : (isSubRoi ? 'zncc_roi' : 'zncc_full');
    }

    // 2-frame spatial confirmation for large reacquire jumps (supports both forward & backward frameIdx walks!)
    const refJumpX = this.lastWinX ?? this.anchorWinX ?? globalWinX;
    const refJumpY = this.lastWinY ?? this.anchorWinY ?? globalWinY;
    const reacqDist = Math.hypot(globalWinX - refJumpX, globalWinY - refJumpY);
    if (isLost && reacqDist > Math.max(this.searchRadius * 1.1, 45)) {
      const prev = this.pendingReacquire;
      const frameDelta = prev ? Math.abs(frameIdx - prev.frameIdx) : 0;
      const confirms =
        prev &&
        frameDelta >= 1 &&
        frameDelta <= 3 &&
        Math.hypot(globalWinX - prev.x, globalWinY - prev.y) <= Math.max(24, this.searchRadius * 0.55);
      if (!confirms) {
        this.pendingReacquire = { x: globalWinX, y: globalWinY, frameIdx };
        this.lostStreak++;
        this.velX *= 0.4;
        this.velY *= 0.4;
        if (this.kalman.initialized) {
          this.kalman.vx *= 0.4;
          this.kalman.vy *= 0.4;
        }
        return {
          frameIdx,
          x: null,
          y: null,
          tracked: false,
          confidence: Math.max(0, Math.min(1, outConfidence)),
          anchorScore: Math.max(0, hybridEllipseHit ? hybridEllipseHit.candAnchor : bestAnchor),
          radialScore: hybridEllipseHit ? hybridEllipseHit.radSim : bestRadial,
          ellipseScore,
          trackerMethodUsed: 'lost',
          failureStage: 'reacquire_unconfirmed',
          status: 'lost',
        };
      }
    }
    this.pendingReacquire = null;

    // Update Kalman + legacy velocity tracker on window center
    if (!isLost && this.lastWinX !== null && this.lastWinY !== null) {
      this.velX = 0.55 * this.velX + 0.45 * (globalWinX - this.lastWinX);
      this.velY = 0.55 * this.velY + 0.45 * (globalWinY - this.lastWinY);
      const rScale = outConfidence >= 0.85 ? 0.6 : outConfidence >= 0.72 ? 1.0 : 2.2;
      this.kalman.update(globalWinX, globalWinY, rScale);
    } else {
      this.velX = 0;
      this.velY = 0;
      this.kalman.init(globalWinX, globalWinY);
    }

    const status = isLost ? 'reacquired' : 'tracked';
    this.lostStreak = 0;
    this.lastWinX = globalWinX;
    this.lastWinY = globalWinY;
    this.lastX = reportX;
    this.lastY = reportY;
    this.lastValidX = reportX;
    this.lastValidY = reportY;
    this.prevGray = new Float32Array(gray);
    this.prevRoiMeta = { roiX: offX, roiY: offY, roiW: bufW, roiH: bufH };

    // Conservative adaptive template blend (only on strong anchor + radial agreement; NEVER from hybrid ellipse!)
    if (
      !hybridEllipseHit &&
      this.adaptiveTemplate &&
      outConfidence >= this.adaptiveUpdateThreshold &&
      bestAnchor >= 0.72 &&
      bestRadial >= 0.78
    ) {
      const subWinX = globalWinX - offX;
      const subWinY = globalWinY - offY;
      const currPatch = extractNormalizedPatch(gray, bufW, bufH, Math.round(subWinX), Math.round(subWinY), r);
      if (currPatch && !currPatch.flat) {
        const alpha = 0.08;
        const aData = this.adaptiveTemplate.data;
        let sq = 0;
        for (let i = 0; i < aData.length; i++) {
          const v = (1 - alpha) * aData[i] + alpha * currPatch.data[i];
          aData[i] = v;
          sq += v * v;
        }
        const nrm = Math.sqrt(sq);
        if (nrm > 1e-4) {
          for (let i = 0; i < aData.length; i++) aData[i] /= nrm;
        }
      }
    }

    return {
      frameIdx,
      x: reportX,
      y: reportY,
      tracked: true,
      confidence: outConfidence,
      anchorScore: Math.max(0, bestAnchor),
      radialScore: hybridEllipseHit ? hybridEllipseHit.radSim : bestRadial,
      ellipseScore,
      trackerMethodUsed,
      failureStage: null,
      usedLK: Boolean(lkProp.valid),
      usedFastPath: fastAccepted,
      usedROI: Boolean(isSubRoi),
      status,
    };
  }
}

/**
 * Lightweight circular barbell plate candidate detector using gradient ring voting.
 * Intended as an optional one-tap helper alongside manual selection.
 */
export function detectPlateCandidates(gray, width, height, maxCandidates = 3) {
  const minR = Math.round(Math.min(width, height) * 0.08);
  const maxR = Math.round(Math.min(width, height) * 0.24);
  const stepR = Math.max(4, Math.round((maxR - minR) / 6));

  // Coarse Sobel gradient magnitude
  const step = 2;
  const gw = Math.floor(width / step);
  const gh = Math.floor(height / step);
  const mag = new Float32Array(gw * gh);
  const gxArr = new Float32Array(gw * gh);
  const gyArr = new Float32Array(gw * gh);
  let maxMag = 0;

  for (let y = 1; y < gh - 1; y++) {
    const sy = y * step;
    for (let x = 1; x < gw - 1; x++) {
      const sx = x * step;
      const gx =
        gray[sy * width + Math.min(width - 1, sx + step)] -
        gray[sy * width + Math.max(0, sx - step)];
      const gy =
        gray[Math.min(height - 1, sy + step) * width + sx] -
        gray[Math.max(0, sy - step) * width + sx];
      const m = Math.hypot(gx, gy);
      const idx = y * gw + x;
      mag[idx] = m;
      gxArr[idx] = gx;
      gyArr[idx] = gy;
      if (m > maxMag) maxMag = m;
    }
  }
  if (maxMag < 10) return [];

  const thresh = maxMag * 0.28;
  const candidates = [];
  const angles = 16;
  const cosTable = new Float32Array(angles);
  const sinTable = new Float32Array(angles);
  for (let a = 0; a < angles; a++) {
    const th = (a * Math.PI * 2) / angles;
    cosTable[a] = Math.cos(th);
    sinTable[a] = Math.sin(th);
  }

  for (let rPx = minR; rPx <= maxR; rPx += stepR) {
    const rG = rPx / step;
    const cStep = Math.max(3, Math.round(rG * 0.35));
    for (let cy = Math.round(rG + 2); cy < gh - rG - 2; cy += cStep) {
      for (let cx = Math.round(rG + 2); cx < gw - rG - 2; cx += cStep) {
        let hits = 0;
        let radialAlign = 0;
        for (let a = 0; a < angles; a++) {
          const ex = Math.round(cx + cosTable[a] * rG);
          const ey = Math.round(cy + sinTable[a] * rG);
          const idx = ey * gw + ex;
          const m = mag[idx];
          if (m >= thresh) {
            // Check gradient aligns radially (circle edge)
            const dot = Math.abs(gxArr[idx] * cosTable[a] + gyArr[idx] * sinTable[a]) / (m + 1e-6);
            if (dot > 0.6) {
              hits++;
              radialAlign += dot;
            }
          }
        }
        const score = (hits / angles) * (hits > 0 ? radialAlign / hits : 0);
        if (hits >= 8 && score >= 0.42) {
          candidates.push({
            x: cx * step,
            y: cy * step,
            radius: rPx,
            score: Math.min(1, score),
          });
        }
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const selected = [];
  for (const c of candidates) {
    if (selected.every((s) => Math.hypot(s.x - c.x, s.y - c.y) > Math.max(s.radius, c.radius) * 0.9)) {
      selected.push(c);
      if (selected.length >= maxCandidates) break;
    }
  }
  return selected;
}

/**
 * Summarizes lost-tracking frames and contiguous lost intervals.
 */
export function summarizeLostSegments(frames) {
  const lostSegments = [];
  let lostFrameCount = 0;
  let start = -1;

  for (let i = 0; i < frames.length; i++) {
    const isLost = !frames[i] || !frames[i].tracked;
    if (isLost) {
      lostFrameCount++;
      if (start === -1) start = i;
    } else if (start !== -1) {
      lostSegments.push({ startFrame: start, endFrame: i - 1, count: i - start });
      start = -1;
    }
  }
  if (start !== -1) {
    lostSegments.push({
      startFrame: start,
      endFrame: frames.length - 1,
      count: frames.length - start,
    });
  }
  return { lostFrameCount, lostSegments };
}

/**
 * Detects an elliptical (or circular) barbell plate rim around (cx, cy) using 36 radial gradient rays.
 * Supports edge-clipped plates as long as >= 12 rays stay inside frame bounds.
 */
export function detectPlateEllipseAtPoint(gray, width, height, cx, cy, opts = {}) {
  if (!gray || !Number.isFinite(cx) || !Number.isFinite(cy)) return null;
  const loR = Math.max(8, Math.round(opts.minR ?? 14));
  const hiR = Math.min(Math.round(opts.maxR ?? Math.min(width, height) * 0.36), Math.max(loR + 4, Math.floor(Math.min(width, height) * 0.45)));
  if (hiR <= loR) return null;

  const numAngles = 36;
  const rayRadii = new Array(numAngles).fill(null);
  const rayGrads = new Float32Array(numAngles);
  const cosT = new Float32Array(numAngles);
  const sinT = new Float32Array(numAngles);
  let visibleRays = 0;
  let strongRays = 0;

  for (let a = 0; a < numAngles; a++) {
    const th = (a * Math.PI * 2) / numAngles;
    const c = Math.cos(th);
    const s = Math.sin(th);
    cosT[a] = c;
    sinT[a] = s;

    let maxInRay = hiR;
    const stepCheck = Math.max(0.001, Math.abs(c));
    if (c > 0.01) maxInRay = Math.min(maxInRay, Math.floor((width - 3 - cx) / c));
    else if (c < -0.01) maxInRay = Math.min(maxInRay, Math.floor((2 - cx) / c));
    if (s > 0.01) maxInRay = Math.min(maxInRay, Math.floor((height - 3 - cy) / s));
    else if (s < -0.01) maxInRay = Math.min(maxInRay, Math.floor((2 - cy) / s));
    void stepCheck;
    if (maxInRay < loR + 2) continue;

    visibleRays++;
    let bestG = 0;
    const candidates = [];
    for (let r = loR; r <= maxInRay; r += 1) {
      const ixIn = Math.round(cx + c * (r - 2));
      const iyIn = Math.round(cy + s * (r - 2));
      const ixOut = Math.round(cx + c * (r + 2));
      const iyOut = Math.round(cy + s * (r + 2));
      if (ixIn < 0 || ixIn >= width || iyIn < 0 || iyIn >= height) continue;
      if (ixOut < 0 || ixOut >= width || iyOut < 0 || iyOut >= height) continue;
      const g = Math.abs(gray[iyOut * width + ixOut] - gray[iyIn * width + ixIn]);
      if (g > bestG) bestG = g;
      if (g >= 18) candidates.push({ r, g });
    }

    if (candidates.length > 0 && bestG >= 18) {
      // Pick the outermost strong rim edge (>= 62% of ray peak) to avoid inner hub holes
      let chosen = candidates[candidates.length - 1];
      for (let i = candidates.length - 1; i >= 0; i--) {
        if (candidates[i].g >= bestG * 0.62) {
          chosen = candidates[i];
          break;
        }
      }
      rayRadii[a] = chosen.r;
      rayGrads[a] = chosen.g;
      strongRays++;
    }
  }

  if (visibleRays < 12 || strongRays < 8) return null;

  // Compute refined center from opposing visible rim pairs (median offset)
  const dxOffs = [];
  const dyOffs = [];
  for (let a = 0; a < numAngles / 2; a++) {
    const b = a + numAngles / 2;
    if (rayRadii[a] !== null && rayRadii[b] !== null) {
      const diff = (rayRadii[a] - rayRadii[b]) * 0.5;
      dxOffs.push(diff * cosT[a]);
      dyOffs.push(diff * sinT[a]);
    }
  }
  const med = (arr) => {
    if (!arr.length) return 0;
    const s = [...arr].sort((x, y) => x - y);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) * 0.5;
  };
  const maxShift = Math.max(8, Math.round(hiR * 0.25));
  const shiftX = Math.max(-maxShift, Math.min(maxShift, med(dxOffs)));
  const shiftY = Math.max(-maxShift, Math.min(maxShift, med(dyOffs)));
  const refX = Math.max(0, Math.min(width - 1, cx + shiftX));
  const refY = Math.max(0, Math.min(height - 1, cy + shiftY));

  // Estimate axis-aligned half-axes (rx, ry) via robust least-squares on (dx^2, dy^2) -> x^2/rx^2 + y^2/ry^2 = 1
  const hRadii = [];
  const vRadii = [];
  for (let a = 0; a < numAngles; a++) {
    if (rayRadii[a] === null) continue;
    const px = cx + cosT[a] * rayRadii[a] - refX;
    const py = cy + sinT[a] * rayRadii[a] - refY;
    const ac = Math.abs(cosT[a]);
    const as = Math.abs(sinT[a]);
    if (ac >= 0.72) hRadii.push(Math.hypot(px, py) / ac * Math.min(1, ac + 0.0) || Math.abs(px));
    if (as >= 0.72) vRadii.push(Math.abs(py));
  }
  // Better direct projection using angle buckets near 0/180 and 90/270 deg
  const hDirect = [];
  const vDirect = [];
  for (let a = 0; a < numAngles; a++) {
    if (rayRadii[a] === null) continue;
    const px = Math.abs(cx + cosT[a] * rayRadii[a] - refX);
    const py = Math.abs(cy + sinT[a] * rayRadii[a] - refY);
    if (Math.abs(sinT[a]) <= 0.42 && px >= loR * 0.4) hDirect.push(px);
    if (Math.abs(cosT[a]) <= 0.42 && py >= loR * 0.4) vDirect.push(py);
  }
  const allRadii = rayRadii.filter((v) => v !== null);
  const medAll = med(allRadii);
  const rx = hDirect.length >= 2 ? med(hDirect) : medAll;
  const ry = vDirect.length >= 2 ? med(vDirect) : medAll;
  void hRadii;
  void vRadii;

  if (!Number.isFinite(rx) || !Number.isFinite(ry) || rx < 6 || ry < 6) return null;

  // Verify ellipse fit residuals across strong rays
  let inliers = 0;
  let gradSum = 0;
  for (let a = 0; a < numAngles; a++) {
    if (rayRadii[a] === null) continue;
    const px = cx + cosT[a] * rayRadii[a] - refX;
    const py = cy + sinT[a] * rayRadii[a] - refY;
    const normR = Math.hypot(px / rx, py / ry);
    if (Math.abs(normR - 1) <= 0.22) {
      inliers++;
      gradSum += rayGrads[a];
    }
  }
  if (inliers < 8) return null;

  const majorPx = Math.max(rx, ry) * 2;
  const minorPx = Math.min(rx, ry) * 2;
  const aspectRatio = Math.max(0.25, Math.min(1, minorPx / Math.max(1, majorPx)));
  const obliquityDeg = (Math.acos(aspectRatio) * 180) / Math.PI;
  const rimConsensus = inliers / Math.max(1, visibleRays);
  const meanGrad = gradSum / Math.max(1, inliers);
  const score = Math.max(0, Math.min(1, rimConsensus * 0.68 + Math.min(1, meanGrad / 70) * 0.32));

  return {
    x: refX,
    y: refY,
    rx,
    ry,
    majorPx,
    minorPx,
    aspectRatio,
    obliquityDeg: Math.round(obliquityDeg * 10) / 10,
    rimConsensus,
    hits: inliers,
    visibleRays,
    score,
  };
}

/**
 * Method B: Standalone / re-detection elliptical barbell plate detector using Sobel gradient voting.
 * Supports optional expected (expectedRx, expectedRy) matching (±25%) and sub-frame searchBox.
 */
export function detectPlateEllipses(gray, width, height, opts = {}) {
  if (!gray || width < 32 || height < 32) return [];
  const maxCandidates = opts.maxCandidates ?? 4;
  const step = opts.step ?? 2;
  const sb = opts.searchBox || { x0: 0, y0: 0, x1: width - 1, y1: height - 1 };
  const bx0 = Math.max(2, Math.floor(sb.x0));
  const by0 = Math.max(2, Math.floor(sb.y0));
  const bx1 = Math.min(width - 3, Math.ceil(sb.x1));
  const by1 = Math.min(height - 3, Math.ceil(sb.y1));

  // Build expected (rx, ry) scale pairs
  const scales = [];
  if (Number.isFinite(opts.expectedRx) && Number.isFinite(opts.expectedRy) && opts.expectedRx >= 8 && opts.expectedRy >= 8) {
    for (const f of [0.85, 1.0, 1.15]) {
      scales.push({ rx: opts.expectedRx * f, ry: opts.expectedRy * f });
    }
  } else {
    const baseMin = Math.round(Math.min(width, height) * 0.08);
    const baseMax = Math.round(Math.min(width, height) * 0.24);
    const baseStep = Math.max(6, Math.round((baseMax - baseMin) / 4));
    for (let r = baseMin; r <= baseMax; r += baseStep) {
      scales.push({ rx: r, ry: r });
      scales.push({ rx: Math.max(8, r * 0.71), ry: r }); // ~45° horizontal foreshortening candidate
    }
  }

  const angles = 20;
  const cosT = new Float32Array(angles);
  const sinT = new Float32Array(angles);
  for (let a = 0; a < angles; a++) {
    const th = (a * Math.PI * 2) / angles;
    cosT[a] = Math.cos(th);
    sinT[a] = Math.sin(th);
  }

  const candidates = [];
  const sampleStep = Math.max(step, Math.round(Math.min(bx1 - bx0, by1 - by0) / 36));

  for (const sc of scales) {
    const rx = sc.rx;
    const ry = sc.ry;
    const cStep = Math.max(3, Math.min(sampleStep * 2, Math.round(Math.min(rx, ry) * 0.28)));
    for (let cy = by0; cy <= by1; cy += cStep) {
      for (let cx = bx0; cx <= bx1; cx += cStep) {
        let visible = 0;
        let hits = 0;
        let gradSum = 0;
        for (let a = 0; a < angles; a++) {
          const ex = cx + cosT[a] * rx;
          const ey = cy + sinT[a] * ry;
          const nx = cosT[a] / rx;
          const ny = sinT[a] / ry;
          const nMag = Math.hypot(nx, ny) || 1;
          const ux = nx / nMag;
          const uy = ny / nMag;

          const ixIn = Math.round(ex - ux * 2);
          const iyIn = Math.round(ey - uy * 2);
          const ixOut = Math.round(ex + ux * 2);
          const iyOut = Math.round(ey + uy * 2);
          if (ixIn < 0 || ixIn >= width || iyIn < 0 || iyIn >= height) continue;
          if (ixOut < 0 || ixOut >= width || iyOut < 0 || iyOut >= height) continue;

          visible++;
          const g = Math.abs(gray[iyOut * width + ixOut] - gray[iyIn * width + ixIn]);
          if (g >= 18) {
            hits++;
            gradSum += g;
          }
        }
        if (visible < 8 || hits < 6) continue;
        const rimConsensus = hits / visible;
        if (rimConsensus < 0.42) continue;
        const meanGrad = gradSum / hits;
        const score = Math.max(0, Math.min(1, rimConsensus * 0.70 + Math.min(1, meanGrad / 75) * 0.30));
        candidates.push({
          x: cx,
          y: cy,
          rx,
          ry,
          majorPx: Math.max(rx, ry) * 2,
          minorPx: Math.min(rx, ry) * 2,
          rimConsensus,
          hits,
          visible,
          score,
        });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const selected = [];
  for (const c of candidates) {
    const minDist = Math.max(c.rx, c.ry) * 0.75;
    if (selected.every((s) => Math.hypot(s.x - c.x, s.y - c.y) > Math.max(minDist, Math.max(s.rx, s.ry) * 0.75))) {
      // Refine center locally around top NMS hits via fast 1px ellipse check
      const refined = detectPlateEllipseAtPoint(gray, width, height, c.x, c.y, {
        minR: Math.max(8, Math.round(Math.min(c.rx, c.ry) * 0.75)),
        maxR: Math.round(Math.max(c.rx, c.ry) * 1.28),
      });
      if (refined && refined.rimConsensus >= 0.42) {
        selected.push(refined);
      } else {
        selected.push(c);
      }
      if (selected.length >= maxCandidates) break;
    }
  }
  return selected;
}

/**
 * Post-tracking anti-teleport filter.
 * Auto-resolves refIdx (anchor_init frame or options.refIdx), checks jumps bidirectionally outward,
 * rejects off-corridor hijacked segments (Pass 1b), and demotes isolated 1-2 frame low-conf islands.
 */
export function filterBarbellTeleportOutliers(frames, width = 640, height = 480, options = {}) {
  if (!Array.isArray(frames) || frames.length < 2) {
    return { rejectedCount: 0, rejectedIndices: [] };
  }
  const diag = Math.hypot(width || 640, height || 480);
  const singleFrameJumpMax = Math.max(55, diag * 0.13);
  const islandDistThresh = diag * 0.12;
  const clusterRad = Math.max(40, diag * 0.06);

  const getXY = (f) => {
    if (!f || !f.tracked) return null;
    const x = Number.isFinite(f.rawX) ? f.rawX : f.x;
    const y = Number.isFinite(f.rawY) ? f.rawY : f.y;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x, y };
  };

  const demote = (f, idx, rejectedSet) => {
    f.tracked = false;
    f.rawX = null;
    f.rawY = null;
    f.x = null;
    f.y = null;
    if ('stabX' in f) f.stabX = null;
    if ('stabY' in f) f.stabY = null;
    f.status = 'lost';
    f.trackerMethodUsed = 'lost';
    f.failureStage = 'teleport_rejected';
    rejectedSet.add(idx);
  };

  const median = (arr) => {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) * 0.5;
  };

  // Auto-resolve anchor reference frame index
  let refIdx = -1;
  if (Number.isInteger(options.refIdx) && options.refIdx >= 0 && options.refIdx < frames.length && getXY(frames[options.refIdx])) {
    refIdx = options.refIdx;
  } else {
    refIdx = frames.findIndex((f) => f?.trackerMethodUsed === 'anchor_init' && getXY(f));
    if (refIdx === -1) {
      refIdx = frames.findIndex((f) => Boolean(getXY(f)));
    }
  }
  const refPt = refIdx >= 0 ? getXY(frames[refIdx]) : null;

  const rejectedSet = new Set();

  // Pass 1: bidirectional outward jump validation from refIdx
  const runDirection = (step) => {
    if (refIdx < 0 || !refPt) return;
    let lastValidIdx = refIdx;
    let lastX = refPt.x;
    let lastY = refPt.y;
    for (let i = refIdx + step; i >= 0 && i < frames.length; i += step) {
      const f = frames[i];
      const pt = getXY(f);
      if (!pt) continue;
      if (f.status === 'manual_override') {
        lastValidIdx = i;
        lastX = pt.x;
        lastY = pt.y;
        continue;
      }
      const frameGap = Math.max(1, Math.abs(i - lastValidIdx));
      const jumpPx = Math.hypot(pt.x - lastX, pt.y - lastY);
      const maxAllowedJump = singleFrameJumpMax * Math.min(2.2, 1 + 0.35 * (frameGap - 1));
      const lowConfJump = (f.confidence ?? 0) < 0.72 && jumpPx > islandDistThresh;
      if (jumpPx > maxAllowedJump || lowConfJump) {
        let runLen = 0;
        let prevPt = pt;
        for (let j = i; j >= 0 && j < frames.length && runLen < 3; j += step) {
          const fj = frames[j];
          const pj = getXY(fj);
          if (!pj) break;
          const confJ = fj.confidence ?? 0;
          if (fj.status !== 'manual_override' && confJ < 0.80) break;
          if (j !== i && Math.hypot(pj.x - prevPt.x, pj.y - prevPt.y) > clusterRad) break;
          runLen++;
          prevPt = pj;
        }
        if (runLen < 3) {
          demote(f, i, rejectedSet);
          continue;
        }
      }
      lastValidIdx = i;
      lastX = pt.x;
      lastY = pt.y;
    }
  };
  runDirection(1);
  runDirection(-1);

  // Pass 1b: reject off-corridor hijacked segments (e.g. stationary bench/rack post) not anchored at refIdx
  if (refPt) {
    const corridorPx = Number.isFinite(options.maxHorizontalFromAnchorPx)
      ? options.maxHorizontalFromAnchorPx
      : (width || 640) * 0.28;
    let si = 0;
    while (si < frames.length) {
      if (!getXY(frames[si])) { si++; continue; }
      let se = si;
      while (se + 1 < frames.length && getXY(frames[se + 1])) se++;
      const containsRef = refIdx >= si && refIdx <= se;
      let containsManual = false;
      const dxs = [];
      const xs = [];
      const ys = [];
      let anchorSum = 0;
      let anchorN = 0;
      for (let k = si; k <= se; k++) {
        const fk = frames[k];
        if (fk.status === 'manual_override') containsManual = true;
        const pk = getXY(fk);
        if (!pk) continue;
        dxs.push(Math.abs(pk.x - refPt.x));
        xs.push(pk.x);
        ys.push(pk.y);
        if (Number.isFinite(fk.anchorScore)) {
          anchorSum += fk.anchorScore;
          anchorN++;
        } else if (Number.isFinite(fk.confidence)) {
          anchorSum += fk.confidence;
          anchorN++;
        }
      }
      if (!containsRef && !containsManual && dxs.length > 0) {
        const medianDx = median(dxs);
        const meanAnchor = anchorN > 0 ? anchorSum / anchorN : 0;
        const rangeX = Math.max(...xs) - Math.min(...xs);
        const rangeY = Math.max(...ys) - Math.min(...ys);
        const genuinelyTrackedMove = meanAnchor >= 0.86 && (rangeY >= 20 || rangeX >= 20);
        if (medianDx > corridorPx && !genuinelyTrackedMove) {
          for (let k = si; k <= se; k++) demote(frames[k], k, rejectedSet);
        }
      }
      si = se + 1;
    }
  }

  // Pass 2: reject isolated 1-2 frame low-confidence (< 0.72) islands far (> diag * 0.12) from neighbors
  let i = 0;
  while (i < frames.length) {
    const pt = getXY(frames[i]);
    if (!pt) { i++; continue; }
    let end = i;
    while (end + 1 < frames.length && getXY(frames[end + 1])) end++;
    const segLen = end - i + 1;
    if (segLen <= 2) {
      let allLowConf = true;
      for (let k = i; k <= end; k++) {
        if (frames[k].status === 'manual_override' || (frames[k].confidence ?? 0) >= 0.72) {
          allLowConf = false;
          break;
        }
      }
      if (allLowConf) {
        let prevPt = null;
        for (let p = i - 1; p >= 0; p--) {
          const pp = getXY(frames[p]);
          if (pp) { prevPt = pp; break; }
        }
        let nextPt = null;
        for (let n = end + 1; n < frames.length; n++) {
          const np = getXY(frames[n]);
          if (np) { nextPt = np; break; }
        }
        const farPrev = prevPt ? Math.hypot(pt.x - prevPt.x, pt.y - prevPt.y) > islandDistThresh : false;
        const farNext = nextPt ? Math.hypot(pt.x - nextPt.x, pt.y - nextPt.y) > islandDistThresh : false;
        if ((prevPt && nextPt && farPrev && farNext) || (prevPt && !nextPt && farPrev) || (!prevPt && nextPt && farNext)) {
          for (let k = i; k <= end; k++) demote(frames[k], k, rejectedSet);
        }
      }
    }
    i = end + 1;
  }

  const rejectedIndices = Array.from(rejectedSet).sort((a, b) => a - b);
  return { rejectedCount: rejectedIndices.length, rejectedIndices };
}

/**
 * Summarizes per-frame tracker diagnostics (method breakdown, failure stages, mean confidence).
 */
export function summarizeTrackerDiagnostics(frames) {
  const counts = {
    lk_fast: 0,
    zncc_roi: 0,
    zncc_full: 0,
    hybrid_ellipse: 0,
    reacquired_ellipse: 0,
    manual_override: 0,
    lost: 0,
    init_failed: 0,
    other: 0,
  };
  const failureStages = {
    init_failed: 0,
    low_anchor: 0,
    low_confidence: 0,
    spatial_gate: 0,
    context_mismatch: 0,
    reacquire_unconfirmed: 0,
    teleport_rejected: 0,
  };
  let confSum = 0;
  let confN = 0;
  let ellSum = 0;
  let ellN = 0;
  let tracked = 0;

  for (const f of frames || []) {
    if (!f) continue;
    const m = f.trackerMethodUsed || (f.status === 'init_failed' ? 'init_failed' : (f.status === 'manual_override' ? 'manual_override' : (!f.tracked ? 'lost' : 'other')));
    if (counts[m] !== undefined) counts[m]++;
    else counts.other++;

    if (f.tracked) {
      tracked++;
      if (Number.isFinite(f.confidence)) { confSum += f.confidence; confN++; }
    } else {
      const stage = f.failureStage || (f.status === 'init_failed' ? 'init_failed' : 'low_confidence');
      if (failureStages[stage] !== undefined) failureStages[stage]++;
    }
    if (Number.isFinite(f.ellipseScore) && f.ellipseScore > 0) {
      ellSum += f.ellipseScore;
      ellN++;
    }
  }

  return {
    totalFrames: (frames || []).length,
    trackedFrames: tracked,
    counts,
    failureStages,
    teleportRejectedFrames: failureStages.teleport_rejected,
    meanTrackedConfidence: confN > 0 ? Math.round((confSum / confN) * 1000) / 1000 : null,
    meanEllipseScore: ellN > 0 ? Math.round((ellSum / ellN) * 1000) / 1000 : null,
  };
}

/**
 * Semi-automatic plate calibration: scans radial edge gradient energy around a user-tapped
 * plate center (cx, cy) to estimate the outer bumper plate radius and diameter in pixels.
 * V7.0: Also detects elliptical obliquity so 45° oblique plates report their un-foreshortened major axis.
 */
export function estimatePlateRadiusAtPoint(gray, width, height, cx, cy, minR = 16, maxR = null) {
  if (!gray || !Number.isFinite(cx) || !Number.isFinite(cy)) return null;
  const maxAllowed = Math.floor(Math.min(cx, cy, width - 1 - cx, height - 1 - cy) - 2);
  const hiR = Math.min(maxR ?? Math.floor(Math.min(width, height) * 0.36), maxAllowed);
  const loR = Math.max(8, Math.round(minR));
  if (hiR <= loR) return null;

  const numAngles = 36;
  const cosT = new Float32Array(numAngles);
  const sinT = new Float32Array(numAngles);
  for (let a = 0; a < numAngles; a++) {
    const th = (a * Math.PI * 2) / numAngles;
    cosT[a] = Math.cos(th);
    sinT[a] = Math.sin(th);
  }

  // Evaluate radial edge strength (preferring strong outer edge rings)
  let best = { radius: null, score: 0, hits: 0 };
  const scores = [];
  for (let r = loR; r <= hiR; r++) {
    let sumGrad = 0;
    let strongCount = 0;
    for (let a = 0; a < numAngles; a++) {
      const ixIn = Math.round(cx + cosT[a] * (r - 2));
      const iyIn = Math.round(cy + sinT[a] * (r - 2));
      const ixOut = Math.round(cx + cosT[a] * (r + 2));
      const iyOut = Math.round(cy + sinT[a] * (r + 2));
      if (ixIn < 0 || ixIn >= width || iyIn < 0 || iyIn >= height) continue;
      if (ixOut < 0 || ixOut >= width || iyOut < 0 || iyOut >= height) continue;
      const g = Math.abs(gray[iyOut * width + ixOut] - gray[iyIn * width + ixIn]);
      sumGrad += g;
      if (g >= 18) strongCount++;
    }
    const avg = sumGrad / numAngles;
    const consensus = strongCount / numAngles;
    const score = avg * (0.4 + 0.6 * consensus);
    scores.push({ r, score, avg, hits: strongCount });
  }

  if (!scores.length) return null;
  const peakScore = Math.max(...scores.map((s) => s.score));
  if (peakScore < 10) return null;

  // Prefer the outermost strong ring (>= 72% of peak) so inner hub rings aren't mistaken for the plate rim
  for (let i = scores.length - 1; i >= 0; i--) {
    if (scores[i].score >= peakScore * 0.72 && scores[i].hits >= 14) {
      best = {
        radius: scores[i].r,
        diameterPx: scores[i].r * 2,
        score: Math.min(1, scores[i].score / 80),
        hits: scores[i].hits,
      };
      break;
    }
  }
  if (!best.radius) {
    const top = scores.reduce((a, b) => (b.score > a.score ? b : a));
    if (top.hits < 10) return null;
    best = {
      radius: top.r,
      diameterPx: top.r * 2,
      score: Math.min(1, top.score / 80),
      hits: top.hits,
    };
  }

  // Augment with elliptical geometry for oblique camera compensation
  const ell = detectPlateEllipseAtPoint(gray, width, height, cx, cy, { minR: loR, maxR: hiR });
  if (ell) {
    best.rx = ell.rx;
    best.ry = ell.ry;
    best.majorPx = ell.majorPx;
    best.minorPx = ell.minorPx;
    best.aspectRatio = ell.aspectRatio;
    best.obliquityDeg = ell.obliquityDeg;
    best.rimConsensus = ell.rimConsensus;
    if (ell.aspectRatio < 0.92 && ell.rimConsensus >= 0.45) {
      best.diameterPx = ell.majorPx;
      best.radius = ell.majorPx * 0.5;
    }
  } else {
    best.rx = best.radius;
    best.ry = best.radius;
    best.majorPx = best.diameterPx;
    best.minorPx = best.diameterPx;
    best.aspectRatio = 1;
    best.obliquityDeg = 0;
  }
  return best;
}
