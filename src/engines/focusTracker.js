/**
 * FocusBarbellTracker (v8.0 · MAX CORE)
 *
 * Clean ES-module adaptation of BARPATH_Tracking_Engine_MAX core/bar.js (BPBar.Tracker),
 * hardened with v7.2.1 horizontalCorridorRatio anti-teleport guard, ROI stride safety,
 * bidirectional pending confirmation, and local-texture init recovery.
 *
 * Key properties:
 * - Circular visible-support template (no square corners, no edge clamping distortion).
 * - Contrast + brightness penalized ZNCC score to reject flat or shifted lighting decoys.
 * - Peak-margin ambiguity guard (runner-up outside 7px radius).
 * - Adaptive patch radius r = clamp(round(R * 0.14), 6, 15).
 * - 8 satellite verification patches + 2r wide context + optional 'multi' rotation/scale variants.
 * - 2-frame pending confirmation on reacquisition (bidirectional |frameIdx - pending.frameIdx| <= 2).
 * - Explicit 7-state FSM (DETECTED, TRACKED, REACQUIRED, OCCLUDED, LOST, MANUALLY_CORRECTED).
 * - Zero external dependencies, pure JS, full-frame and ROI API compatible with ZNCCTracker.
 */

export const BAR_STATES = {
  DETECTED: 'DETECTED',
  TRACKED: 'TRACKED',
  REACQUIRED: 'REACQUIRED',
  OCCLUDED: 'OCCLUDED',
  LOST: 'LOST',
  MANUALLY_CORRECTED: 'MANUALLY_CORRECTED',
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * Builds a circular visible-support normalized patch with contrast/brightness stats.
 * Stores dx/dy arrays alongside full-frame offsets so both full-frame and ROI scoring
 * operate identically without out-of-bounds reads.
 */
export function buildCircularPatch(gray, w, h, x, y, r, step = 1, scale = 1, angle = 0) {
  const rx = Math.round(x);
  const ry = Math.round(y);
  let left = 0;
  let right = 0;
  let top = 0;
  let bottom = 0;
  let m = 0;
  const vals = [];
  const dxs = [];
  const dys = [];
  const offs = [];
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);
  const r2 = r * r;

  for (let v = -r; v <= r; v += step) {
    for (let u = -r; u <= r; u += step) {
      if (u * u + v * v > r2) continue;
      const sx = rx + u;
      const sy = ry + v;
      if (sx < 0 || sx >= w || sy < 0 || sy >= h) continue;

      const dx = Math.round(scale * (u * cosA - v * sinA));
      const dy = Math.round(scale * (v * cosA + u * sinA));
      if (dx < left) left = dx;
      if (dx > right) right = dx;
      if (dy < top) top = dy;
      if (dy > bottom) bottom = dy;

      const z = gray[sy * w + sx];
      vals.push(z);
      m += z;
      dxs.push(dx);
      dys.push(dy);
      offs.push(dy * w + dx);
    }
  }

  const n = vals.length;
  if (n < 15) return null;
  m /= n;
  let q = 0;
  for (let i = 0; i < n; i++) {
    const d = vals[i] - m;
    vals[i] = d;
    q += d * d;
  }
  const norm = Math.sqrt(q);
  const sd = Math.sqrt(q / n);
  if (!Number.isFinite(sd) || sd < 3.3) return null;
  const invNorm = 1 / norm;
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = vals[i] * invNorm;

  return {
    dx: Int16Array.from(dxs),
    dy: Int16Array.from(dys),
    off: Int32Array.from(offs),
    a,
    m,
    sd,
    norm,
    left,
    right,
    top,
    bottom,
    x0: -left,
    x1: w - right,
    y0: -top,
    y1: h - bottom,
    w,
    h,
    scale,
    angle,
  };
}

/**
 * Computes contrast + brightness penalized ZNCC over the visible in-bounds subset
 * of a circular patch when its center slides near frame/ROI boundaries.
 */
function scoreBorderSubset(readPixel, p, x, y, checkBounds) {
  if (!p || x < 0 || x >= p.w || y < 0 || y >= p.h) return -1;
  const A = p.a;
  const DX = p.dx;
  const DY = p.dy;
  const n = A.length;
  const minVis = Math.max(15, Math.floor(n * 0.42));
  const norm = p.norm;
  const pm = p.m;

  let nVis = 0;
  let sumG = 0;
  let sumG2 = 0;
  let sumT = 0;
  let sumT2 = 0;
  let sumGT = 0;
  for (let i = 0; i < n; i++) {
    const gx = x + DX[i];
    const gy = y + DY[i];
    if (!checkBounds(gx, gy)) continue;
    const gv = readPixel(gx, gy);
    const tv = pm + A[i] * norm;
    nVis++;
    sumG += gv;
    sumG2 += gv * gv;
    sumT += tv;
    sumT2 += tv * tv;
    sumGT += gv * tv;
  }
  if (nVis < minVis) return -1;
  const varG = sumG2 - (sumG * sumG) / nVis;
  const varT = sumT2 - (sumT * sumT) / nVis;
  if (varG < 9 * nVis || varT < 9 * nVis) return -1;
  const cov = sumGT - (sumG * sumT) / nVis;
  const corr = Math.min(1, cov / Math.sqrt(varG * varT));
  const sdG = Math.sqrt(varG / nVis);
  const sdT = Math.sqrt(varT / nVis);
  const meanG = sumG / nVis;
  const meanT = sumT / nVis;
  return corr
    - 0.09 * Math.min(2, Math.abs(Math.log(sdG / sdT)))
    - Math.min(0.18, Math.abs(meanG - meanT) / 330);
}

/**
 * Contrast + brightness penalized ZNCC score for full-frame grayscale array.
 * Uses the zero-overhead interior fast path and partial-overlap subset scoring at image edges.
 */
export function scoreCircularPatch(gray, p, x, y) {
  if (!p) return -1;
  if (x >= p.x0 && x < p.x1 && y >= p.y0 && y < p.y1) {
    const j = y * p.w + x;
    const O = p.off;
    const A = p.a;
    const n = A.length;
    let s = 0;
    let q = 0;
    let z = 0;
    for (let i = 0; i < n; i++) {
      const v = gray[j + O[i]];
      s += v;
      q += v * v;
      z += A[i] * v;
    }
    q -= (s * s) / n;
    if (q < 9 * n) return -1;
    const candSd = Math.sqrt(q / n);
    const corr = Math.min(1, z / Math.sqrt(q));
    return corr
      - 0.09 * Math.min(2, Math.abs(Math.log(candSd / p.sd)))
      - Math.min(0.18, Math.abs(s / n - p.m) / 330);
  }
  if (x >= 0 && x < p.w && y >= 0 && y < p.h) {
    return scoreBorderSubset(
      (gx, gy) => gray[gy * p.w + gx],
      p,
      x,
      y,
      (gx, gy) => gx >= 0 && gx < p.w && gy >= 0 && gy < p.h
    );
  }
  return -1;
}

/**
 * Computes ROI-strided offsets for a circular patch (cached per roiW).
 */
function getRoiOffsets(p, roiW) {
  if (p._roiWCache === roiW && p._roiOffCache) return p._roiOffCache;
  const n = p.dx.length;
  const out = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = p.dy[i] * roiW + p.dx[i];
  }
  p._roiWCache = roiW;
  p._roiOffCache = out;
  return out;
}

/**
 * Contrast + brightness penalized ZNCC score inside an ROI buffer (full-frame coordinates x, y).
 * Uses fast path when fully inside ROI+frame; falls back to border subset scoring near edges.
 */
export function scoreCircularPatchROI(roiGray, roiX, roiY, roiW, roiH, p, x, y, roiOff = null) {
  if (!p || x < 0 || x >= p.w || y < 0 || y >= p.h) return -1;
  const lx = x - roiX;
  const ly = y - roiY;
  if (lx < 0 || lx >= roiW || ly < 0 || ly >= roiH) return -1;
  if (
    x >= p.x0 && x < p.x1 && y >= p.y0 && y < p.y1 &&
    lx + p.left >= 0 && lx + p.right < roiW && ly + p.top >= 0 && ly + p.bottom < roiH
  ) {
    const j = ly * roiW + lx;
    const O = roiOff || getRoiOffsets(p, roiW);
    const A = p.a;
    const n = A.length;
    let s = 0;
    let q = 0;
    let z = 0;
    for (let i = 0; i < n; i++) {
      const v = roiGray[j + O[i]];
      s += v;
      q += v * v;
      z += A[i] * v;
    }
    q -= (s * s) / n;
    if (q < 9 * n) return -1;
    const candSd = Math.sqrt(q / n);
    const corr = Math.min(1, z / Math.sqrt(q));
    return corr
      - 0.09 * Math.min(2, Math.abs(Math.log(candSd / p.sd)))
      - Math.min(0.18, Math.abs(s / n - p.m) / 330);
  }
  const roiX1 = roiX + roiW;
  const roiY1 = roiY + roiH;
  return scoreBorderSubset(
    (gx, gy) => roiGray[(gy - roiY) * roiW + (gx - roiX)],
    p,
    x,
    y,
    (gx, gy) => gx >= 0 && gx < p.w && gy >= 0 && gy < p.h && gx >= roiX && gx < roiX1 && gy >= roiY && gy < roiY1
  );
}

/**
 * Searches around (X, Y) within radius r with coarse step + 1px refinement and peak-margin tracking.
 * Runner-up peak is tracked strictly outside 7px Euclidean distance (d^2 > 49).
 */
export function seekCircularPatch(scoreFn, p, X, Y, r, step = 2) {
  let x = 0;
  let y = 0;
  let s = -1;
  let runner = -1;
  const rx = Math.round(X);
  const ry = Math.round(Y);
  for (let j = -r; j <= r; j += step) {
    const cy = ry + j;
    for (let i = -r; i <= r; i += step) {
      const cx = rx + i;
      const v = scoreFn(p, cx, cy);
      if (v > s) {
        if (s > -1 && (x - cx) * (x - cx) + (y - cy) * (y - cy) > 49) {
          runner = s;
        }
        s = v;
        x = cx;
        y = cy;
      } else if (v > runner && (x - cx) * (x - cx) + (y - cy) * (y - cy) > 49) {
        runner = v;
      }
    }
  }
  if (step > 1 && s > -0.95) {
    const x0 = x;
    const y0 = y;
    for (let j = y0 - step + 1; j <= y0 + step - 1; j++) {
      for (let i = x0 - step + 1; i <= x0 + step - 1; i++) {
        const v = scoreFn(p, i, j);
        if (v > s) {
          x = i;
          y = j;
          s = v;
        }
      }
    }
  }
  return { s, x, y, margin: s - runner, p };
}

/**
 * 1D parabolic subpixel peak refinement along X and Y independently.
 */
export function refineSubpixel(scoreFn, best) {
  const { s, x, y, p } = best;
  const delta = (l, r) => {
    if (l <= -0.99 || r <= -0.99) return 0;
    const denom = 2 * s - l - r;
    if (denom < 0.0001) return 0;
    return clamp(0.5 * (r - l) / denom, -0.5, 0.5);
  };
  return [
    x + delta(scoreFn(p, x - 1, y), scoreFn(p, x + 1, y)),
    y + delta(scoreFn(p, x, y - 1), scoreFn(p, x, y + 1)),
  ];
}

const SATELLITE_DIRS = [
  [-1, 0], [0, -1], [0, 1], [1, 0],
  [-1, -1], [1, 1], [-1, 1], [1, -1],
];

const MULTI_VARIANTS = [
  [1, 0.21], [1, -0.21],
  [1, 0.43], [1, -0.43],
  [1.13, 0], [0.87, 0],
];

export class FocusBarbellTracker {
  constructor(options = {}) {
    this.mode = options.mode === 'multi' ? 'multi' : 'focus';
    this.id = options.id || 'bar-1';
    this.plateRadiusHint = Number.isFinite(options.plateRadiusHint) && options.plateRadiusHint > 0
      ? options.plateRadiusHint
      : null;
    this.horizontalCorridorRatio = Number.isFinite(options.horizontalCorridorRatio)
      ? options.horizontalCorridorRatio
      : 0.26;
    this.confidenceThreshold = Number.isFinite(options.confidenceThreshold)
      ? options.confidenceThreshold
      : 0.56;

    // API-compatible fields read by videoEngine.js
    this.initialized = false;
    this.initRecovered = false;
    this.lostStreak = 0;
    this.lastValidX = null;
    this.lastValidY = null;
    this.plateModel = null;

    this.w = 0;
    this.h = 0;
    this.x = null;
    this.y = null;
    this.anchorX = null;
    this.anchorY = null;
    this.rx = 0;
    this.ry = 0;
    this.vx = 0;
    this.vy = 0;
    this.gap = 0;
    this.R = 0;
    this.r = 8;
    this.seed = null;
    this.core = null;
    this.wide = null;
    this.active = null;
    this.side = [];
    this.variants = [];
    this.pending = null;
    this.corridorHalfW = Infinity;
    this.lastValidFrameIdx = null;
  }

  init(gray, width, height, x, y, manual = false) {
    if (!gray || !Number.isFinite(x) || !Number.isFinite(y)) return false;
    if (width <= 0 || height <= 0 || gray.length !== width * height) return false;
    if (x < 0 || y < 0 || x >= width || y >= height) return false;

    this.w = width;
    this.h = height;
    this.anchorX = x;
    this.anchorY = y;
    this.x = x;
    this.y = y;
    this.rx = x - Math.round(x);
    this.ry = y - Math.round(y);
    this.vx = 0;
    this.vy = 0;
    this.gap = 0;
    this.lostStreak = 0;
    this.pending = null;
    this.initRecovered = false;
    this.lastValidFrameIdx = null;
    this.variants = [];

    this.R = this.plateRadiusHint ? this.plateRadiusHint : Math.min(width, height) * 0.17;
    this.r = clamp(Math.round(this.R * 0.14), 6, 15);
    this.corridorHalfW = this.horizontalCorridorRatio > 0 && this.horizontalCorridorRatio < 0.99
      ? Math.max(48, Math.round(width * this.horizontalCorridorRatio))
      : Infinity;

    // Preserve a compact seed copy only when multi rotation/scale variants may be requested
    this.seed = this.mode === 'multi' ? Float32Array.from(gray) : null;

    const desc = (dx, dy, rad, step) => buildCircularPatch(gray, width, height, x + dx, y + dy, rad, step);
    this.core = desc(0, 0, this.r, 1);
    this.wide = desc(0, 0, 2 * this.r, 2);
    this.active = this.core || this.wide;

    this.side = [];
    for (const [u, v] of SATELLITE_DIRS) {
      const dx = u * this.r * 2;
      const dy = v * this.r * 2;
      if (x + dx < 0 || x + dx >= width || y + dy < 0 || y + dy >= height) continue;
      const p = desc(dx, dy, this.r, 2);
      if (p && p.sd > 5) {
        this.side.push({ dx, dy, p });
      }
    }

    if (!this.active) {
      this.initialized = false;
      this.lastValidX = null;
      this.lastValidY = null;
      return false;
    }

    this.initialized = true;
    this.lastValidX = x;
    this.lastValidY = y;
    this._initBarState = manual ? BAR_STATES.MANUALLY_CORRECTED : BAR_STATES.DETECTED;
    return true;
  }

  /**
   * Attempts anchor init at (x, y); if the exact pixel is flat (e.g. uniform plate paint),
   * probes rings at radii [4, 8, 12] across 8 angles inside image bounds for strongest texture.
   */
  initWithLocalRecovery(gray, width, height, x, y) {
    if (this.init(gray, width, height, x, y)) {
      return true;
    }
    if (!gray || width <= 0 || height <= 0 || gray.length !== width * height) return false;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;

    const R = this.plateRadiusHint ? this.plateRadiusHint : Math.min(width, height) * 0.17;
    const rad = clamp(Math.round(R * 0.14), 6, 15);
    let best = null;
    for (const ringR of [4, 8, 12]) {
      for (let a = 0; a < 8; a++) {
        const theta = (a * Math.PI) / 4;
        const cx = clamp(x + Math.cos(theta) * ringR, 0, width - 1);
        const cy = clamp(y + Math.sin(theta) * ringR, 0, height - 1);
        const cand = buildCircularPatch(gray, width, height, cx, cy, rad, 1);
        if (cand && (!best || cand.sd > best.sd)) {
          best = { cx, cy, sd: cand.sd };
        }
      }
    }
    if (!best) return false;
    const ok = this.init(gray, width, height, best.cx, best.cy);
    if (ok) {
      this.initRecovered = true;
      // Keep original user target coordinate reference for diagnostics if needed
      return true;
    }
    return false;
  }

  resetToAnchor() {
    if (!this.initialized || this.anchorX === null || this.anchorY === null) return;
    this.x = this.anchorX;
    this.y = this.anchorY;
    this.rx = this.anchorX - Math.round(this.anchorX);
    this.ry = this.anchorY - Math.round(this.anchorY);
    this.vx = 0;
    this.vy = 0;
    this.gap = 0;
    this.lostStreak = 0;
    this.pending = null;
    this.active = this.core || this.wide;
    this.lastValidX = this.anchorX;
    this.lastValidY = this.anchorY;
    this.lastValidFrameIdx = null;
  }

  getRecommendedROI(width, height) {
    if (!this.initialized || this.lostStreak > 0 || this.x === null || this.y === null) {
      return null;
    }
    const predX = this.x - this.rx + this.vx;
    const predY = this.y - this.ry + this.vy;
    // Covers r=30 fallback seek + 2r wide context / satellite footprint cleanly
    const margin = Math.max(44, 3 * this.r + 34);
    const roiX = Math.max(0, Math.floor(predX - margin));
    const roiY = Math.max(0, Math.floor(predY - margin));
    const roiX1 = Math.min(width, Math.ceil(predX + margin + 1));
    const roiY1 = Math.min(height, Math.ceil(predY + margin + 1));
    const roiW = roiX1 - roiX;
    const roiH = roiY1 - roiY;
    if (roiW < 24 || roiH < 24) return null;
    if (roiW * roiH >= width * height * 0.65) return null;
    return { roiX, roiY, roiW, roiH };
  }

  _miss(frameIdx, reason, score = 0, margin = 0) {
    this.gap++;
    this.lostStreak = this.gap;
    this.vx *= 0.7;
    this.vy *= 0.7;
    if (reason !== 'pending') this.pending = null;
    const barState = reason === 'occlusion' && this.gap <= 6
      ? BAR_STATES.OCCLUDED
      : BAR_STATES.LOST;
    return {
      frameIdx,
      x: null,
      y: null,
      tracked: false,
      confidence: 0,
      anchorScore: Number.isFinite(score) ? score : 0,
      radialScore: 0,
      ellipseScore: 0,
      margin: Number.isFinite(margin) ? margin : 0,
      support: 0,
      trackerMethodUsed: 'lost',
      failureStage: reason,
      status: barState === BAR_STATES.OCCLUDED ? 'occluded' : 'lost',
      barState,
    };
  }

  _ensureMultiVariants() {
    if (this.variants.length || !this.seed || !this.core) return;
    for (const [scale, angle] of MULTI_VARIANTS) {
      const vp = buildCircularPatch(
        this.seed,
        this.w,
        this.h,
        this.anchorX,
        this.anchorY,
        this.r,
        1,
        scale,
        angle
      );
      if (vp) this.variants.push(vp);
    }
  }

  _step(frameIdx, scoreFn, width, height) {
    if (!this.initialized || !this.active) {
      return this._miss(frameIdx, 'invalid_seed', 0, 0);
    }
    const X = this.x - this.rx + this.vx;
    const Y = this.y - this.ry + this.vy;
    const searchR = this.gap ? Math.min(75, 18 + this.gap * 6) : 8;

    let best = seekCircularPatch(scoreFn, this.active, X, Y, searchR, this.gap ? 3 : 2);
    if (!this.gap && best.s < 0.68) {
      best = seekCircularPatch(scoreFn, this.active, X, Y, 30, 2);
    }
    if (this.core && this.active !== this.core) {
      const coreCand = seekCircularPatch(scoreFn, this.core, X, Y, searchR, 2);
      if (coreCand.s > best.s - 0.02) best = coreCand;
    }

    if (this.mode === 'multi' && this.core && best.s < 0.68) {
      this._ensureMultiVariants();
      const varR = Math.min(24, searchR + 5);
      for (const vp of this.variants) {
        const vc = seekCircularPatch(scoreFn, vp, X, Y, varR, 2);
        if (vc.s > best.s + 0.035) best = vc;
      }
    }

    let support = 0;
    let checkSum = 0;
    const wideScore = this.wide ? scoreFn(this.wide, best.x, best.y) : -1;
    if (this.mode === 'multi' || best.s < 0.71 || this.gap) {
      const cosA = Math.cos(best.p.angle);
      const sinA = Math.sin(best.p.angle);
      const sc = best.p.scale;
      for (const { dx, dy, p } of this.side) {
        const vx = Math.round(sc * (dx * cosA - dy * sinA));
        const vy = Math.round(sc * (dx * sinA + dy * cosA));
        const u = seekCircularPatch(scoreFn, p, best.x + vx, best.y + vy, 2, 2);
        if (u.s > 0.58) support++;
        checkSum += Math.max(0, u.s);
      }
    }

    const cutoff = this.gap ? 0.70 : (support >= 2 || wideScore > 0.62 ? 0.48 : 0.59);
    if (
      best.s < cutoff ||
      (this.gap && best.margin < 0.045 && support < 2) ||
      (best.s < 0.66 && best.margin < 0.025 && support < 1)
    ) {
      const reason = best.s > 0.2 ? 'ambiguous' : 'occlusion';
      return this._miss(frameIdx, reason, best.s, best.margin);
    }

    const [xx, yy] = refineSubpixel(scoreFn, best);
    const x = xx + this.rx;
    const y = yy + this.ry;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= width || y >= height) {
      return this._miss(frameIdx, 'boundary', best.s, best.margin);
    }

    // Horizontal corridor anti-teleport guard (prevents drifting onto stationary rack plates)
    if (Number.isFinite(this.corridorHalfW) && Math.abs(x - this.anchorX) > this.corridorHalfW) {
      return this._miss(frameIdx, 'corridor_rejected', best.s, best.margin);
    }

    const priorGap = this.gap;
    if (priorGap && support === 0 && wideScore < 0.54 && best.s < 0.88) {
      return this._miss(frameIdx, 'unconfirmed', best.s, best.margin);
    }

    // Bidirectional 2-frame pending confirmation after a tracking gap
    if (priorGap) {
      const samePos = this.pending && Math.hypot(this.pending.x - x, this.pending.y - y) <= 24;
      const closeTime = this.pending && (
        !Number.isFinite(frameIdx) ||
        !Number.isFinite(this.pending.frameIdx) ||
        Math.abs(frameIdx - this.pending.frameIdx) <= 2
      );
      if (!samePos || !closeTime) {
        this.pending = { x, y, frameIdx };
        return this._miss(frameIdx, 'pending', best.s, best.margin);
      }
    }

    this.pending = null;
    this.vx = priorGap ? 0 : clamp(0.72 * (x - this.x) + 0.28 * this.vx, -24, 24);
    this.vy = priorGap ? 0 : clamp(0.72 * (y - this.y) + 0.28 * this.vy, -24, 24);
    this.x = x;
    this.y = y;
    this.active = best.p;
    this.gap = 0;
    this.lostStreak = 0;
    this.lastValidX = x;
    this.lastValidY = y;
    this.lastValidFrameIdx = frameIdx;

    const sideAvg = this.side.length ? checkSum / this.side.length : 0;
    const rawConf = clamp(0.83 * best.s + 0.17 * Math.max(0, wideScore, sideAvg), 0, 1);
    const confidence = priorGap ? Math.min(0.76, rawConf) : rawConf;
    const barState = priorGap ? BAR_STATES.REACQUIRED : BAR_STATES.TRACKED;

    return {
      frameIdx,
      x,
      y,
      tracked: true,
      confidence,
      anchorScore: best.s,
      radialScore: this.side.length ? support / this.side.length : 0,
      ellipseScore: 0,
      margin: best.margin,
      support,
      radius: this.R * best.p.scale,
      angle: best.p.angle,
      trackerMethodUsed: this.mode === 'multi' ? 'focus_multi' : 'focus_zncc',
      failureStage: null,
      status: priorGap ? 'reacquired' : 'tracked',
      barState,
    };
  }

  trackFrame(gray, width, height, frameIdx = null) {
    if (!gray || width !== this.w || height !== this.h || gray.length !== width * height) {
      return this._miss(frameIdx, 'size_mismatch', 0, 0);
    }
    return this._step(frameIdx, (p, cx, cy) => scoreCircularPatch(gray, p, cx, cy), width, height);
  }

  trackFrameROI(roiGray, roiX, roiY, roiW, roiH, fullW, fullH, frameIdx = null) {
    if (!roiGray || fullW !== this.w || fullH !== this.h || roiGray.length !== roiW * roiH) {
      return this._miss(frameIdx, 'size_mismatch', 0, 0);
    }
    return this._step(
      frameIdx,
      (p, cx, cy) => scoreCircularPatchROI(roiGray, roiX, roiY, roiW, roiH, p, cx, cy),
      fullW,
      fullH
    );
  }
}
