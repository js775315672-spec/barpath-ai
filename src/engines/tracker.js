/**
 * Object Tracking Engine (Manual Anchor ZNCC + Radial Ring Rotation Descriptor + Satellite Consensus).
 *
 * Key rules:
 * - Preserves the initial anchor template untouched as ground truth.
 * - Handles plate rotation, mild illumination/scale shifts, fast movement, and brief occlusion.
 * - On tracking failure, NEVER jumps to an unrelated object and NEVER bridges gaps with fake lines.
 * - Records lost frames explicitly and widens search to re-acquire the ORIGINAL anchor.
 */

export function extractGrayscale(rgba, width, height) {
  const n = width * height;
  const gray = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    gray[i] = 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2];
  }
  return gray;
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
  if (x0 < 0 || y0 < 0 || x0 + size > width || y0 + size > height) return -1;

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

export class ZNCCTracker {
  constructor(options = {}) {
    this.patchRadius = options.patchRadius ?? 18;
    this.searchRadius = options.searchRadius ?? 36;
    this.confidenceThreshold = options.confidenceThreshold ?? 0.58;
    this.reacquireThreshold = options.reacquireThreshold ?? 0.68;
    this.adaptiveUpdateThreshold = options.adaptiveUpdateThreshold ?? 0.82;
    this.satelliteRadius = Math.max(6, Math.round(this.patchRadius * 0.45));
    this.anchorTemplate = null;
    this.adaptiveTemplate = null;
    this.anchorRadial = null;
    this.satellites = [];
    this.lastX = null;
    this.lastY = null;
    this.lastValidX = null;
    this.lastValidY = null;
    this.velX = 0;
    this.velY = 0;
    this.lostStreak = 0;
    this.initialized = false;
    this.initError = null;
    this.anchorX = null;
    this.anchorY = null;
  }

  init(gray, width, height, x, y, options = {}) {
    if (options.patchRadius) this.patchRadius = Math.max(8, Math.min(48, Math.round(options.patchRadius)));
    if (options.searchRadius) this.searchRadius = Math.max(12, Math.min(120, Math.round(options.searchRadius)));
    if (options.confidenceThreshold !== undefined) this.confidenceThreshold = options.confidenceThreshold;
    if (options.reacquireThreshold !== undefined) this.reacquireThreshold = options.reacquireThreshold;
    this.satelliteRadius = Math.max(6, Math.round(this.patchRadius * 0.45));

    this.initialized = false;
    this.initError = null;
    this.anchorTemplate = null;
    this.adaptiveTemplate = null;
    this.anchorRadial = null;
    this.satellites = [];

    if (!gray || !Number.isFinite(x) || !Number.isFinite(y) || width <= 0 || height <= 0) {
      this.initError = 'invalid_input';
      return false;
    }

    const r = this.patchRadius;
    if (x < r || x > width - r - 1 || y < r || y > height - r - 1) {
      this.initError = 'flat_or_oob';
      return false;
    }

    const cx = Math.round(x);
    const cy = Math.round(y);
    const patch = extractNormalizedPatch(gray, width, height, cx, cy, r);
    if (!patch || patch.flat || patch.std < 5.0) {
      this.initError = 'flat_or_oob';
      return false;
    }

    this.anchorTemplate = patch;
    this.adaptiveTemplate = { ...patch, data: new Float32Array(patch.data) };
    this.anchorRadial = extractRadialDescriptor(gray, width, height, cx, cy, r);

    // 4 satellite sub-patches at diagonal offsets for occlusion & rotation backup
    const off = Math.round(r * 0.65);
    const offsets = [
      [-off, -off],
      [off, -off],
      [-off, off],
      [off, off],
    ];
    for (const [ox, oy] of offsets) {
      const sat = extractNormalizedPatch(gray, width, height, cx + ox, cy + oy, this.satelliteRadius);
      if (sat && !sat.flat) {
        this.satellites.push({ ox, oy, tmpl: sat });
      }
    }

    this.anchorX = x;
    this.anchorY = y;
    this.resetToAnchor();
    this.initialized = true;
    return true;
  }

  resetToAnchor() {
    if (!this.anchorTemplate || this.anchorX === null || this.anchorY === null) return;
    this.adaptiveTemplate = { ...this.anchorTemplate, data: new Float32Array(this.anchorTemplate.data) };
    this.lastX = this.anchorX;
    this.lastY = this.anchorY;
    this.lastValidX = this.anchorX;
    this.lastValidY = this.anchorY;
    this.velX = 0;
    this.velY = 0;
    this.lostStreak = 0;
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
    const radial = extractRadialDescriptor(gray, width, height, cx, cy, this.patchRadius);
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

  trackFrame(gray, width, height, frameIdx = 0) {
    if (!this.initialized || !this.anchorTemplate) {
      return { frameIdx, x: null, y: null, tracked: false, confidence: 0, status: 'uninitialized' };
    }

    const r = this.patchRadius;
    const isLost = this.lostStreak > 0;

    // Velocity-predicted search center (damped while lost)
    const predDamp = isLost ? 0.0 : 0.65;
    const baseX = Math.max(r, Math.min(width - r - 1, Math.round((this.lastValidX ?? width / 2) + this.velX * predDamp)));
    const baseY = Math.max(r, Math.min(height - r - 1, Math.round((this.lastValidY ?? height / 2) + this.velY * predDamp)));

    const activeRadius = isLost
      ? Math.min(Math.round(this.searchRadius * 2.2), Math.max(width, height))
      : this.searchRadius;
    const coarseStep = isLost ? 4 : 2;

    let bestScore = -1;
    let bestAnchor = -1;
    let bestRadial = 0;
    let bestX = baseX;
    let bestY = baseY;

    const minX = Math.max(r, baseX - activeRadius);
    const maxX = Math.min(width - r - 1, baseX + activeRadius);
    const minY = Math.max(r, baseY - activeRadius);
    const maxY = Math.min(height - r - 1, baseY + activeRadius);

    // Coarse search (while lost, strictly compare against ORIGINAL anchorTemplate!)
    for (let y = minY; y <= maxY; y += coarseStep) {
      for (let x = minX; x <= maxX; x += coarseStep) {
        const res = scoreNormalizedPatch(gray, width, height, this.anchorTemplate, x, y);
        const adapt = !isLost && this.adaptiveTemplate
          ? scoreNormalizedPatch(gray, width, height, this.adaptiveTemplate, x, y)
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

    // Periodic full-frame coarse scan when lost for 3+ frames
    if (isLost && this.lostStreak % 3 === 0 && bestScore < this.reacquireThreshold) {
      const scanStep = 8;
      for (let y = r; y < height - r; y += scanStep) {
        for (let x = r; x < width - r; x += scanStep) {
          const res = scoreNormalizedPatch(gray, width, height, this.anchorTemplate, x, y);
          if (res > bestScore) {
            bestScore = res;
            bestAnchor = res;
            bestX = x;
            bestY = y;
          }
        }
      }
    }

    // Fine 1px refinement around best coarse location
    const refX = bestX;
    const refY = bestY;
    const refineRad = isLost ? 4 : 2;
    let bestEval = this._scoreCandidate(gray, width, height, refX, refY, !isLost);
    let finalX = refX;
    let finalY = refY;

    for (let dy = -refineRad; dy <= refineRad; dy++) {
      for (let dx = -refineRad; dx <= refineRad; dx++) {
        const cx = refX + dx;
        const cy = refY + dy;
        if (cx < r || cx >= width - r || cy < r || cy >= height - r) continue;
        const ev = this._scoreCandidate(gray, width, height, cx, cy, !isLost);
        if (ev.combined > bestEval.combined) {
          bestEval = ev;
          finalX = cx;
          finalY = cy;
        }
      }
    }

    bestAnchor = bestEval.anchorScore;
    bestRadial = bestEval.radialScore;
    const satScore = this._satelliteConsensus(gray, width, height, finalX, finalY);

    // Combine final confidence (satellite consensus adds partial-occlusion resilience)
    let confidence = bestEval.combined;
    if (satScore !== null && !isLost && bestAnchor >= 0.42 && satScore > bestEval.combined) {
      confidence = 0.78 * bestEval.combined + 0.22 * satScore;
    }

    // Distinguish target from wrong object when anchor disagrees sharply
    const requiredThreshold = isLost ? this.reacquireThreshold : this.confidenceThreshold;
    const passesAnchorCheck = isLost ? bestAnchor >= Math.max(0.55, this.reacquireThreshold - 0.12) : bestAnchor >= 0.36;

    if (!passesAnchorCheck || confidence < requiredThreshold) {
      this.lostStreak++;
      this.velX *= 0.4;
      this.velY *= 0.4;
      return {
        frameIdx,
        x: null,
        y: null,
        tracked: false,
        confidence: Math.max(0, Math.min(1, confidence)),
        anchorScore: Math.max(0, bestAnchor),
        radialScore: bestRadial,
        status: 'lost',
      };
    }

    // Parabolic sub-pixel refinement
    const refTmpl = bestEval.adaptiveScore > bestEval.anchorScore && !isLost
      ? this.adaptiveTemplate
      : this.anchorTemplate;
    const refCenterScore = Math.max(bestEval.anchorScore, bestEval.adaptiveScore);
    const { ox, oy } = subPixelOffset(gray, width, height, refTmpl, finalX, finalY, refCenterScore);
    const subX = finalX + ox;
    const subY = finalY + oy;

    // Velocity update (reject extreme velocity spike on reacquisition)
    if (!isLost && this.lastValidX !== null && this.lastValidY !== null) {
      this.velX = 0.55 * this.velX + 0.45 * (subX - this.lastValidX);
      this.velY = 0.55 * this.velY + 0.45 * (subY - this.lastValidY);
    } else {
      this.velX = 0;
      this.velY = 0;
    }

    const status = isLost ? 'reacquired' : 'tracked';
    this.lostStreak = 0;
    this.lastX = subX;
    this.lastY = subY;
    this.lastValidX = subX;
    this.lastValidY = subY;

    // Conservative adaptive template blend (only on strong anchor + radial agreement)
    if (
      this.adaptiveTemplate &&
      confidence >= this.adaptiveUpdateThreshold &&
      bestAnchor >= 0.72 &&
      bestRadial >= 0.78
    ) {
      const currPatch = extractNormalizedPatch(gray, width, height, Math.round(subX), Math.round(subY), this.patchRadius);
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
      x: subX,
      y: subY,
      tracked: true,
      confidence: Math.max(0, Math.min(1, confidence)),
      anchorScore: Math.max(0, bestAnchor),
      radialScore: bestRadial,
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
 * Semi-automatic plate calibration: scans radial edge gradient energy around a user-tapped
 * plate center (cx, cy) to estimate the outer bumper plate radius and diameter in pixels.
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

  // Prefer the outermost strong ring (>= 70% of peak) so inner hub rings aren't mistaken for the plate rim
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
  return best;
}
