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
