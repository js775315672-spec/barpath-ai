/**
 * Signal processing utilities that strictly preserve null/lost tracking gaps.
 * Never bridges or interpolates across invalid frames.
 */

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * Splits an array into contiguous valid [start, end] index runs (inclusive).
 */
export function getValidRuns(values) {
  const runs = [];
  let start = -1;
  for (let i = 0; i < values.length; i++) {
    if (isFiniteNum(values[i])) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      runs.push([start, i - 1]);
      start = -1;
    }
  }
  if (start !== -1) runs.push([start, values.length - 1]);
  return runs;
}

/**
 * Moving median filter applied independently on each contiguous valid run.
 */
export function movingMedianFilter(values, windowSize = 3) {
  const n = values.length;
  const out = new Array(n).fill(null);
  const w = Math.max(1, windowSize % 2 === 1 ? windowSize : windowSize + 1);
  const half = Math.floor(w / 2);

  for (const [start, end] of getValidRuns(values)) {
    for (let i = start; i <= end; i++) {
      const slice = [];
      const lo = Math.max(start, i - half);
      const hi = Math.min(end, i + half);
      for (let j = lo; j <= hi; j++) slice.push(values[j]);
      slice.sort((a, b) => a - b);
      out[i] = slice[Math.floor(slice.length / 2)];
    }
  }
  return out;
}

// Quadratic Savitzky-Golay coefficients for common odd window sizes
const SG_COEFFS = {
  5: { norm: 35, c: [-3, 12, 17, 12, -3] },
  7: { norm: 21, c: [-2, 3, 6, 7, 6, 3, -2] },
  9: { norm: 231, c: [-21, 14, 39, 54, 59, 54, 39, 14, -21] },
  11: { norm: 429, c: [-36, 9, 44, 69, 84, 89, 84, 69, 44, 9, -36] },
};

/**
 * Savitzky-Golay quadratic smoothing operating strictly on contiguous valid runs.
 * Preserves null gaps so lost frames are never bridged with fabricated data.
 */
export function savitzkyGolaySmooth(values, windowSize = 7) {
  const n = values.length;
  const out = new Array(n).fill(null);
  const chosenW = SG_COEFFS[windowSize] ? windowSize : 7;
  const { norm, c } = SG_COEFFS[chosenW];
  const half = Math.floor(chosenW / 2);

  for (const [start, end] of getValidRuns(values)) {
    const len = end - start + 1;
    if (len < chosenW) {
      // Short valid run: fall back to mild 3-point weighted average within run
      for (let i = start; i <= end; i++) {
        if (i > start && i < end) {
          out[i] = 0.25 * values[i - 1] + 0.5 * values[i] + 0.25 * values[i + 1];
        } else {
          out[i] = values[i];
        }
      }
      continue;
    }

    for (let i = start; i <= end; i++) {
      if (i - half < start || i + half > end) {
        // Edge of run: mild 3-point smooth or raw value
        if (i > start && i < end) {
          out[i] = 0.25 * values[i - 1] + 0.5 * values[i] + 0.25 * values[i + 1];
        } else {
          out[i] = values[i];
        }
      } else {
        let sum = 0;
        for (let k = -half; k <= half; k++) {
          sum += c[k + half] * values[i + k];
        }
        out[i] = sum / norm;
      }
    }
  }
  return out;
}

/**
 * Variable-dt central difference velocity.
 * Outputs null if current frame is invalid, both neighbors are invalid, or dt <= 0.
 * Never differentiates across a lost-frame gap.
 */
export function centralDifferenceVelocity(positions, times) {
  const n = positions.length;
  const out = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const curr = positions[i];
    const tCurr = times[i];
    if (!isFiniteNum(curr) || !isFiniteNum(tCurr)) continue;

    const hasPrev = i > 0 && isFiniteNum(positions[i - 1]) && isFiniteNum(times[i - 1]);
    const hasNext = i < n - 1 && isFiniteNum(positions[i + 1]) && isFiniteNum(times[i + 1]);

    if (hasPrev && hasNext) {
      const dt = times[i + 1] - times[i - 1];
      if (dt > 1e-6) {
        out[i] = (positions[i + 1] - positions[i - 1]) / dt;
      }
    } else if (hasNext) {
      const dt = times[i + 1] - tCurr;
      if (dt > 1e-6) {
        out[i] = (positions[i + 1] - curr) / dt;
      }
    } else if (hasPrev) {
      const dt = tCurr - times[i - 1];
      if (dt > 1e-6) {
        out[i] = (curr - positions[i - 1]) / dt;
      }
    }
  }
  return out;
}

/**
 * Variable-dt acceleration derived from velocity array (preserves null gaps).
 */
export function computeAcceleration(velocities, times) {
  return centralDifferenceVelocity(velocities, times);
}

/**
 * Root Mean Square of finite values in an array. Returns null if no valid values.
 */
export function computeRms(values) {
  let sumSq = 0;
  let count = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (isFiniteNum(v)) {
      sumSq += v * v;
      count++;
    }
  }
  if (count === 0) return null;
  return Math.sqrt(sumSq / count);
}

export function computeMean(values) {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < values.length; i++) {
    if (isFiniteNum(values[i])) {
      sum += values[i];
      count++;
    }
  }
  return count === 0 ? null : sum / count;
}

export function computeMedian(values) {
  const valid = values.filter(isFiniteNum).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 === 1 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
}

/**
 * Pearson correlation between paired arrays (ignores pairs containing null/NaN).
 */
export function pearsonCorrelation(xs, ys) {
  const pairs = [];
  const len = Math.min(xs.length, ys.length);
  for (let i = 0; i < len; i++) {
    if (isFiniteNum(xs[i]) && isFiniteNum(ys[i])) {
      pairs.push([xs[i], ys[i]]);
    }
  }
  if (pairs.length < 3) return null;
  const mx = pairs.reduce((s, p) => s + p[0], 0) / pairs.length;
  const my = pairs.reduce((s, p) => s + p[1], 0) / pairs.length;
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (const [x, y] of pairs) {
    const dx = x - mx;
    const dy = y - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const denom = Math.sqrt(dx2 * dy2);
  if (denom < 1e-12) return null;
  return num / denom;
}

/**
 * One Euro Filter (Casiez et al., CHI 2012) for low-latency jitter suppression
 * that stays responsive during fast barbell/joint movement.
 */
export class OneEuroFilter {
  constructor(minCutoff = 1.2, beta = 0.015, dCutoff = 1.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.xPrev = null;
    this.dxPrev = 0;
    this.tPrev = null;
  }

  _alpha(cutoff, dt) {
    const tau = 1.0 / (2.0 * Math.PI * Math.max(1e-4, cutoff));
    return 1.0 / (1.0 + tau / Math.max(1e-5, dt));
  }

  reset() {
    this.xPrev = null;
    this.dxPrev = 0;
    this.tPrev = null;
  }

  filter(x, t) {
    if (!isFiniteNum(x)) return null;
    if (this.xPrev === null || this.tPrev === null || !isFiniteNum(t)) {
      this.xPrev = x;
      this.dxPrev = 0;
      this.tPrev = isFiniteNum(t) ? t : 0;
      return x;
    }
    const dt = t - this.tPrev;
    if (dt <= 1e-5) return this.xPrev;

    const dx = (x - this.xPrev) / dt;
    const aD = this._alpha(this.dCutoff, dt);
    const dxHat = aD * dx + (1 - aD) * this.dxPrev;

    const cutoff = this.minCutoff + this.beta * Math.abs(dxHat);
    const aX = this._alpha(cutoff, dt);
    const xHat = aX * x + (1 - aX) * this.xPrev;

    this.xPrev = xHat;
    this.dxPrev = dxHat;
    this.tPrev = t;
    return xHat;
  }
}

/**
 * Applies OneEuroFilter strictly inside each contiguous valid run (never bridges null gaps).
 */
export function oneEuroSmoothSeries(values, times = null, opts = {}) {
  const n = values.length;
  const out = new Array(n).fill(null);
  const { minCutoff = 1.2, beta = 0.015, dCutoff = 1.0 } = opts;

  for (const [start, end] of getValidRuns(values)) {
    const filt = new OneEuroFilter(minCutoff, beta, dCutoff);
    for (let i = start; i <= end; i++) {
      const t = times && isFiniteNum(times[i]) ? times[i] : i / 24;
      out[i] = filt.filter(values[i], t);
    }
  }
  return out;
}

/**
 * Lightweight 2D constant-velocity Kalman Filter ([x, y, vx, vy]).
 * Uses exact decoupled 2x2 covariance propagation for X and Y for stability and speed.
 */
export class Kalman2D {
  constructor(options = {}) {
    this.processNoisePos = options.processNoisePos ?? 0.35;
    this.processNoiseVel = options.processNoiseVel ?? 1.8;
    this.measurementNoise = options.measurementNoise ?? 1.2;
    this.initialized = false;
    this.reset();
  }

  reset() {
    this.x = 0;
    this.y = 0;
    this.vx = 0;
    this.vy = 0;
    // 2x2 covariances [p00, p01, p11] for X and Y
    this.px00 = 10; this.px01 = 0; this.px11 = 25;
    this.py00 = 10; this.py01 = 0; this.py11 = 25;
    this.initialized = false;
  }

  init(x, y) {
    if (!isFiniteNum(x) || !isFiniteNum(y)) return false;
    this.reset();
    this.x = x;
    this.y = y;
    this.initialized = true;
    return true;
  }

  predict(dt = 1) {
    if (!this.initialized) return null;
    const d = Math.max(0.1, Math.min(5, dt));
    this.x += this.vx * d;
    this.y += this.vy * d;

    const qp = this.processNoisePos * d;
    const qv = this.processNoiseVel * d;

    const prop = (p00, p01, p11) => {
      const np00 = p00 + 2 * d * p01 + d * d * p11 + qp;
      const np01 = p01 + d * p11;
      const np11 = p11 + qv;
      return [np00, np01, np11];
    };
    [this.px00, this.px01, this.px11] = prop(this.px00, this.px01, this.px11);
    [this.py00, this.py01, this.py11] = prop(this.py00, this.py01, this.py11);

    return this.getState();
  }

  update(mx, my, rScale = 1) {
    if (!this.initialized) {
      this.init(mx, my);
      return this.getState();
    }
    if (!isFiniteNum(mx) || !isFiniteNum(my)) return this.getState();
    const R = Math.max(0.05, this.measurementNoise * rScale);

    const upd = (pos, vel, p00, p01, p11, m) => {
      const innov = m - pos;
      const s = p00 + R;
      const k0 = p00 / s;
      const k1 = p01 / s;
      const nPos = pos + k0 * innov;
      const nVel = vel + k1 * innov;
      const np00 = (1 - k0) * p00;
      const np01 = (1 - k0) * p01;
      const np11 = Math.max(0.01, p11 - k1 * p01);
      return [nPos, nVel, np00, np01, np11];
    };

    [this.x, this.vx, this.px00, this.px01, this.px11] = upd(this.x, this.vx, this.px00, this.px01, this.px11, mx);
    [this.y, this.vy, this.py00, this.py01, this.py11] = upd(this.y, this.vy, this.py00, this.py01, this.py11, my);
    return this.getState();
  }

  getState() {
    return { x: this.x, y: this.y, vx: this.vx, vy: this.vy };
  }
}

/**
 * Weighted local quadratic regression on physical timestamps (PTS).
 * Adapted from BARPATH_Tracking_Engine_MAX core/motion.js smooth().
 * Fits position, velocity, and acceleration jointly using time-radius scaling z = (t - t_i)/h
 * for numerical stability on small VFR frame intervals. Strictly segments across null values
 * and gaps > maxGapSec so lost frames are NEVER bridged.
 */
export function localQuadraticKinematics(values, times, confidences = null, options = {}) {
  const n = Array.isArray(values) ? values.length : 0;
  const s = new Array(n).fill(null);
  const v = new Array(n).fill(null);
  const a = new Array(n).fill(null);
  if (n === 0) return { s, v, a };

  const windowSec = Number.isFinite(options.windowSec) && options.windowSec > 0
    ? Math.max(0.018, Math.min(0.3, options.windowSec))
    : 0.085;
  const maxGapSec = Number.isFinite(options.maxGapSec) && options.maxGapSec > 0
    ? options.maxGapSec
    : 0.10;
  const minPoints = Number.isFinite(options.minPoints) && options.minPoints >= 3
    ? Math.round(options.minPoints)
    : 5;

  // Build contiguous valid runs respecting BOTH null gaps and time gaps > maxGapSec
  const runs = [];
  let cur = null;
  for (let i = 0; i < n; i++) {
    const val = values[i];
    const t = times?.[i];
    if (isFiniteNum(val) && isFiniteNum(t)) {
      if (!cur) {
        cur = [i];
      } else {
        const prevIdx = cur[cur.length - 1];
        if (t - times[prevIdx] > maxGapSec + 1e-4) {
          runs.push(cur);
          cur = [i];
        } else {
          cur.push(i);
        }
      }
    } else if (cur) {
      runs.push(cur);
      cur = null;
    }
  }
  if (cur) runs.push(cur);

  for (const run of runs) {
    const m = run.length;
    if (m === 1) {
      const idx = run[0];
      s[idx] = values[idx];
      continue;
    }
    if (m === 2) {
      const i0 = run[0];
      const i1 = run[1];
      s[i0] = values[i0];
      s[i1] = values[i1];
      const dt = times[i1] - times[i0];
      if (dt > 1e-6) {
        const slope = (values[i1] - values[i0]) / dt;
        v[i0] = slope;
        v[i1] = slope;
      }
      continue;
    }

    const minimum = Math.min(m, minPoints);
    for (let i = 0; i < m; i++) {
      const idx = run[i];
      const tCur = times[idx];
      const rawCur = values[idx];

      let L = i;
      let H = i;
      while (L > 0 && tCur - times[run[L - 1]] <= windowSec && i - L < 30) L--;
      while (H < m - 1 && times[run[H + 1]] - tCur <= windowSec && H - i < 30) H++;
      while (H - L + 1 < minimum) {
        if (H === m - 1 || (L > 0 && tCur - times[run[L - 1]] < times[run[H + 1]] - tCur)) {
          L--;
        } else {
          H++;
        }
      }

      const h = Math.max(0.0001, tCur - times[run[L]], times[run[H]] - tCur);
      let sw = 0;
      let sx = 0;
      let sxx = 0;
      let sxxx = 0;
      let sxxxx = 0;
      let sy = 0;
      let sxy = 0;
      let sxxy = 0;
      for (let p = L; p <= H; p++) {
        const pidx = run[p];
        const z = (times[pidx] - tCur) / h;
        const zz = z * z;
        const dy = values[pidx] - rawCur;
        const rawConf = confidences ? confidences[pidx] : 1.0;
        const conf = isFiniteNum(rawConf) ? Math.max(0.05, Math.min(1, rawConf)) : 1.0;
        const w = (1 - 0.42 * zz) * (0.25 + 0.75 * conf);
        sw += w;
        sx += w * z;
        sxx += w * zz;
        sxxx += w * zz * z;
        sxxxx += w * zz * zz;
        sy += w * dy;
        sxy += w * dy * z;
        sxxy += w * dy * zz;
      }

      const A = sxx - (sx * sx) / sw;
      const B = sxxx - (sx * sxx) / sw;
      const C = sxxxx - (sxx * sxx) / sw;
      const U = sxy - (sx * sy) / sw;
      const V = sxxy - (sxx * sy) / sw;
      const det = A * C - B * B;

      if (H - L >= 2 && det > 1e-10) {
        const b = (C * U - B * V) / det;
        const c = (A * V - B * U) / det;
        s[idx] = rawCur + (sy - b * sx - c * sxx) / sw;
        v[idx] = b / h;
        a[idx] = (2 * c) / (h * h);
      } else {
        s[idx] = rawCur;
        const jIdx = run[Math.max(0, i - 1)];
        const kIdx = run[Math.min(m - 1, i + 1)];
        const dt = times[kIdx] - times[jIdx];
        v[idx] = dt > 1e-6 ? (values[kIdx] - values[jIdx]) / dt : null;
        a[idx] = null;
      }
    }
  }

  return { s, v, a };
}
