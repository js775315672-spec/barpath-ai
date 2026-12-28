/**
 * VBT (Velocity-Based Training) & Automatic Rep Segmentation Engine.
 *
 * Audit-compliant rules (B02-B04, C01, T03-T09, T13):
 * - Supports custom Rail Axis projection (A→B) for hack_squat, leg_press, machine.
 * - Strictly requires railAxis when exerciseConfig.requiresRailAxis is true.
 * - Splits extrema detection across contiguous observed runs (never bridges gaps > 0.10s).
 * - Flags reps incomplete when concentric coverage < 95%, max gap > 0.10s, or boundary lost.
 * - Computes true meanConcentricVel = netDisplacement / concentricDuration (separate from meanPositiveVel).
 * - Sets velocityLossPct = null when fewer than 2 valid concentric reps exist (never 0%).
 * - Respects empty manualBoundaries = [] as explicitly 0 reps.
 * - Withholds power/e1RM on unverified machines or non-load exercises.
 */

import {
  computeMean,
  computeMedian,
  localQuadraticKinematics,
  movingMedianFilter,
} from './signal.js';
import { toRealWorldCm } from './calibration.js';

const G = 9.80665;
const MAX_BRIDGE_GAP_SEC = 0.10;
const MIN_CONC_COVERAGE = 0.95;

export function resolveRailAxisUnit(railAxis) {
  if (!railAxis) return null;
  if (Number.isFinite(railAxis.ux) && Number.isFinite(railAxis.uy)) {
    const mag = Math.hypot(railAxis.ux, railAxis.uy);
    if (mag < 1e-6) return null;
    return {
      ax: Number.isFinite(railAxis.pA?.x) ? railAxis.pA.x : 0,
      ay: Number.isFinite(railAxis.pA?.y) ? railAxis.pA.y : 0,
      ux: railAxis.ux / mag,
      uy: railAxis.uy / mag,
    };
  }
  if (railAxis.pA && railAxis.pB) {
    const dx = railAxis.pB.x - railAxis.pA.x;
    const dy = railAxis.pB.y - railAxis.pA.y;
    const mag = Math.hypot(dx, dy);
    if (!Number.isFinite(mag) || mag < 4) return null;
    return {
      ax: railAxis.pA.x,
      ay: railAxis.pA.y,
      ux: dx / mag,
      uy: dy / mag,
    };
  }
  return null;
}

/**
 * Estimates the linear rail axis of a sled machine (e.g. Hack Squat, Leg Press)
 * using 2D covariance PCA over stabilized tracked coordinates.
 * Returns null if fewer than 12 points, span < 24px, or linearity < 0.85.
 */
export function estimateRailAxisFromTrajectory(frames) {
  if (!Array.isArray(frames) || frames.length < 12) return null;
  const pts = [];
  for (const f of frames) {
    if (!f || !f.tracked) continue;
    const x = Number.isFinite(f.stabX) ? f.stabX : (Number.isFinite(f.rawX) ? f.rawX : f.x);
    const y = Number.isFinite(f.stabY) ? f.stabY : (Number.isFinite(f.rawY) ? f.rawY : f.y);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      pts.push({ x, y });
    }
  }
  if (pts.length < 12) return null;

  let mx = 0;
  let my = 0;
  for (const p of pts) { mx += p.x; my += p.y; }
  mx /= pts.length;
  my /= pts.length;

  let cxx = 0;
  let cyy = 0;
  let cxy = 0;
  for (const p of pts) {
    const dx = p.x - mx;
    const dy = p.y - my;
    cxx += dx * dx;
    cyy += dy * dy;
    cxy += dx * dy;
  }
  cxx /= pts.length;
  cyy /= pts.length;
  cxy /= pts.length;

  const trace = cxx + cyy;
  if (trace < 1e-3) return null;
  const diff = cxx - cyy;
  const disc = Math.sqrt(diff * diff + 4 * cxy * cxy);
  const lambda1 = 0.5 * (trace + disc);
  const lambda2 = 0.5 * (trace - disc);
  const linearity = lambda1 / Math.max(1e-6, lambda1 + Math.max(0, lambda2));
  if (linearity < 0.85) return null;

  // Principal eigenvector for lambda1
  let ux = cxy;
  let uy = lambda1 - cxx;
  if (Math.hypot(ux, uy) < 1e-6) {
    ux = cxx >= cyy ? 1 : 0;
    uy = cxx >= cyy ? 0 : 1;
  } else {
    const mag = Math.hypot(ux, uy);
    ux /= mag;
    uy /= mag;
  }

  // Orient upward (negative screen Y) for vertical/inclined lifts, else positive X for horizontal leg press
  if (Math.abs(uy) > 0.15) {
    if (uy > 0) { ux = -ux; uy = -uy; }
  } else if (ux < 0) {
    ux = -ux;
    uy = -uy;
  }

  let minProj = Infinity;
  let maxProj = -Infinity;
  for (const p of pts) {
    const proj = (p.x - mx) * ux + (p.y - my) * uy;
    if (proj < minProj) minProj = proj;
    if (proj > maxProj) maxProj = proj;
  }
  const spanPx = maxProj - minProj;
  if (spanPx < 24) return null;

  const pA = { x: mx + ux * minProj, y: my + uy * minProj };
  const pB = { x: mx + ux * maxProj, y: my + uy * maxProj };
  // Angle from horizontal (positive upward inclination in [0, 90])
  const angleDeg = Math.abs((Math.atan2(-uy, Math.abs(ux)) * 180) / Math.PI);

  return {
    pA,
    pB,
    ux,
    uy,
    angleDeg,
    linearity,
    spanPx,
    isAutoDetected: true,
  };
}

function projectFrame(frame, axisUnit) {
  if (!frame || !frame.tracked) return { s: null, perp: null };
  const x = Number.isFinite(frame.stabX) ? frame.stabX : frame.x;
  const y = Number.isFinite(frame.stabY) ? frame.stabY : frame.y;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { s: null, perp: null };
  if (!axisUnit) {
    // Default vertical up-positive axis: u = (0, -1), perp = (1, 0)
    return { s: -y, perp: x };
  }
  const dx = x - axisUnit.ax;
  const dy = y - axisUnit.ay;
  return {
    s: dx * axisUnit.ux + dy * axisUnit.uy,
    perp: dx * (-axisUnit.uy) + dy * axisUnit.ux,
  };
}

function percentile(sortedArr, p) {
  if (!sortedArr.length) return null;
  const idx = (sortedArr.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedArr[lo];
  return sortedArr[lo] + (sortedArr[hi] - sortedArr[lo]) * (idx - lo);
}

/**
 * Prepares smoothed axial height/velocity/acceleration series.
 */
export function computeKinematics(frames, calibration = null, options = {}) {
  const n = frames.length;
  const times = frames.map((f, i) => (Number.isFinite(f.time) ? f.time : i / 30));
  const axisUnit = resolveRailAxisUnit(options.railAxis || null);

  const rawAxialPx = new Array(n);
  const rawPerpPx = new Array(n);
  for (let i = 0; i < n; i++) {
    const proj = projectFrame(frames[i], axisUnit);
    rawAxialPx[i] = proj.s;
    rawPerpPx[i] = proj.perp;
  }

  // Median-cleaned raw axial positions preserve exact plateau/endpoint ROM (no smoothing shrinkage)
  const medianAxialPx = movingMedianFilter(rawAxialPx, 3);
  const confidences = frames.map((f) => (f && f.tracked && Number.isFinite(f.confidence) ? f.confidence : 1.0));
  const windowSec = Number.isFinite(options.windowSec) ? options.windowSec : 0.085;
  const axialKin = localQuadraticKinematics(rawAxialPx, times, confidences, {
    windowSec,
    maxGapSec: MAX_BRIDGE_GAP_SEC,
  });
  const perpKin = localQuadraticKinematics(rawPerpPx, times, confidences, {
    windowSec,
    maxGapSec: MAX_BRIDGE_GAP_SEC,
  });

  const smoothUpPx = axialKin.s;
  const smoothXPx = perpKin.s;
  const vyPxS = axialKin.v;
  const vxPxS = perpKin.v;
  const accPxS2 = axialKin.a;

  const hasCal = Boolean(calibration && Number.isFinite(calibration.mmPerPx) && calibration.mmPerPx > 0);
  const mPerPx = hasCal ? calibration.mmPerPx / 1000 : null;

  return {
    times,
    axisUnit,
    rawAxialPx,
    rawPerpPx,
    medianAxialPx,
    smoothUpPx,
    smoothXPx,
    vyPxS,
    vxPxS,
    vyMs: vyPxS.map((v) => (hasCal && v !== null ? v * mPerPx : null)),
    vxMs: vxPxS.map((v) => (hasCal && v !== null ? v * mPerPx : null)),
    vSpeedMs: vyPxS.map((vy, i) => {
      if (!hasCal || vy === null || vxPxS[i] === null) return null;
      return Math.hypot(vxPxS[i], vy) * mPerPx;
    }),
    accMs2: accPxS2.map((a) => (hasCal && a !== null ? a * mPerPx : null)),
    heightCm: (() => {
      if (!hasCal) return new Array(n).fill(null);
      const valid = medianAxialPx.filter((v) => v !== null);
      if (valid.length === 0) return new Array(n).fill(null);
      const base = Math.min(...valid);
      return medianAxialPx.map((v) => (v !== null ? (v - base) * mPerPx * 100 : null));
    })(),
  };
}

/**
 * Splits indices into contiguous valid runs separated by gaps > maxGapSec.
 */
function getObservedRuns(frames, values, times, maxGapSec = MAX_BRIDGE_GAP_SEC) {
  const runs = [];
  let start = -1;
  let lastValidIdx = -1;

  for (let i = 0; i < values.length; i++) {
    const valid = Boolean(frames[i]?.tracked) && Number.isFinite(values[i]);
    if (valid) {
      if (start === -1) {
        start = i;
      } else if (lastValidIdx !== -1 && (times[i] - times[lastValidIdx]) > maxGapSec + 1e-4) {
        runs.push([start, lastValidIdx]);
        start = i;
      }
      lastValidIdx = i;
    }
  }
  if (start !== -1 && lastValidIdx !== -1) {
    runs.push([start, lastValidIdx]);
  }
  return runs;
}

/**
 * Evaluates concentric coverage ratio, max contiguous gap duration, and boundary validity.
 */
function evaluateRepCoverage(rep, frames, times) {
  const cStart = rep.concentricStartFrame;
  const cEnd = rep.concentricEndFrame;
  if (cStart === null || cEnd === null || cEnd <= cStart) {
    return { concentricCoverageRatio: 0, maxConcentricGapSec: Infinity, boundariesValid: false };
  }
  const boundariesValid = Boolean(frames[cStart]?.tracked && frames[cEnd]?.tracked);
  let trackedCount = 0;
  let totalCount = 0;
  let maxGapSec = 0;
  let lastTrackedIdx = -1;

  for (let i = cStart; i <= cEnd; i++) {
    totalCount++;
    if (frames[i]?.tracked) {
      trackedCount++;
      if (lastTrackedIdx !== -1 && i - lastTrackedIdx > 1) {
        const gap = Math.max(0, times[i] - times[lastTrackedIdx]);
        if (gap > maxGapSec) maxGapSec = gap;
      }
      lastTrackedIdx = i;
    }
  }
  // Trailing untracked gap up to cEnd
  if (lastTrackedIdx !== -1 && lastTrackedIdx < cEnd) {
    const gap = Math.max(0, times[cEnd] - times[lastTrackedIdx]);
    if (gap > maxGapSec) maxGapSec = gap;
  } else if (lastTrackedIdx === -1) {
    maxGapSec = Math.max(0, times[cEnd] - times[cStart]);
  }

  return {
    concentricCoverageRatio: totalCount > 0 ? trackedCount / totalCount : 0,
    maxConcentricGapSec: maxGapSec,
    boundariesValid,
  };
}

/**
 * Automatic repetition segmentation supporting concentric-first, eccentric-first,
 * custom rail axis, jump (flight time), and cyclic modes.
 * Also strictly honors manualBoundaries = [] as 0 reps (T03).
 */
export function segmentReps(frames, exerciseConfig, kinematics = null, manualBoundaries = null, options = {}) {
  const axisUnit = resolveRailAxisUnit(options.railAxis || kinematics?.axisUnit || null);

  // If exercise requires rail axis and none is configured, withhold auto rep metrics
  if (exerciseConfig?.requiresRailAxis && !axisUnit && !Array.isArray(manualBoundaries)) {
    return [];
  }

  const kin = kinematics || computeKinematics(frames, null, { railAxis: options.railAxis });
  const y = kin.medianAxialPx;
  const vy = kin.vyPxS;
  const times = kin.times;
  const n = frames.length;

  // B04 / T03: Array.isArray handles [] explicitly as 0 reps!
  if (Array.isArray(manualBoundaries)) {
    const validManual = manualBoundaries
      .filter((b) => b && Number.isFinite(b.startFrame) && Number.isFinite(b.endFrame))
      .map((b, idx) => buildRepFromBounds(b, idx + 1, frames, kin, exerciseConfig));
    // Recompute rest times across non-overlapping manual reps
    for (let i = 0; i < validManual.length; i++) {
      validManual[i].restTimeSec = i > 0
        ? Math.max(0, times[validManual[i].startFrame] - times[validManual[i - 1].endFrame])
        : 0;
    }
    return validManual;
  }

  const validY = y.filter((v) => v !== null);
  if (validY.length < 6) return [];

  const minY = Math.min(...validY);
  const maxY = Math.max(...validY);
  const totalRange = maxY - minY;
  if (totalRange < 12) return [];

  const mode = exerciseConfig?.phaseOrder || 'concentric_first';
  const minPeakProminence = Math.max(14, totalRange * 0.30);

  // Jump mode: detect flight intervals above resting baseline
  if (mode === 'jump') {
    const baseline = [...validY].sort((a, b) => a - b)[Math.floor(validY.length * 0.25)];
    const liftThresh = baseline + Math.max(10, totalRange * 0.14);
    const reps = [];
    let i = 0;
    while (i < n) {
      if (y[i] !== null && y[i] > liftThresh) {
        const start = i;
        while (i < n && y[i] !== null && y[i] > liftThresh) i++;
        const end = Math.min(n - 1, i - 1);
        const flightTime = times[end] - times[start];
        if (flightTime >= 0.12 && flightTime <= 1.2) {
          const apex = findExtremum(y, start, end, 'max');
          reps.push({
            repIndex: reps.length + 1,
            startFrame: Math.max(0, start - 3),
            endFrame: Math.min(n - 1, end + 3),
            concentricStartFrame: Math.max(0, start - 3),
            concentricEndFrame: start,
            eccentricStartFrame: end,
            eccentricEndFrame: Math.min(n - 1, end + 3),
            reversalFrame: apex,
            flightTimeSec: flightTime,
            jumpHeightCm: ((G * flightTime * flightTime) / 8) * 100,
            isIncomplete: false,
            invalidReason: null,
            restTimeSec: reps.length > 0 ? Math.max(0, times[start] - times[reps[reps.length - 1].endFrame]) : 0,
            pauseDuration: 0,
            romPx: Math.max(0, (y[apex] ?? 0) - baseline),
          });
        }
      } else {
        i++;
      }
    }
    return reps;
  }

  // B02 / T09: Run extrema detection independently inside each contiguous valid run (never bridge > 0.10s gap)
  const runs = getObservedRuns(frames, y, times, MAX_BRIDGE_GAP_SEC);
  const reps = [];

  for (const [rStart, rEnd] of runs) {
    if (rEnd - rStart < 5) continue;
    const extrema = detectAlternatingExtremaSlice(y, rStart, rEnd, minPeakProminence);
    if (extrema.length < 2) continue;

    if (mode === 'eccentric_first') {
      for (let k = 0; k < extrema.length - 2; k++) {
        const a = extrema[k];
        const b = extrema[k + 1];
        const c = extrema[k + 2];
        if (a.type === 'max' && b.type === 'min' && c.type === 'max') {
          const eccStart = refinePhaseStart(vy, a.idx, b.idx, -1, totalRange);
          const eccEnd = refinePhaseEnd(vy, eccStart, b.idx, -1, totalRange);
          const concStart = refinePhaseStart(vy, b.idx, c.idx, 1, totalRange);
          const concEnd = refinePhaseEnd(vy, concStart, c.idx, 1, totalRange);
          reps.push({
            repIndex: reps.length + 1,
            startFrame: eccStart,
            endFrame: concEnd,
            eccentricStartFrame: eccStart,
            eccentricEndFrame: eccEnd,
            concentricStartFrame: concStart,
            concentricEndFrame: concEnd,
            reversalFrame: b.idx,
            pauseDuration: Math.max(0, times[concStart] - times[eccEnd]),
            romPx: Math.max(0, (y[concEnd] ?? y[c.idx] ?? 0) - (y[concStart] ?? y[b.idx] ?? 0)),
            flightTimeSec: null,
            jumpHeightCm: null,
          });
          k += 1;
        }
      }
    } else {
      for (let k = 0; k < extrema.length - 1; k++) {
        const a = extrema[k];
        const b = extrema[k + 1];
        const c = extrema[k + 2];
        if (a.type === 'min' && b.type === 'max') {
          const concStart = refinePhaseStart(vy, a.idx, b.idx, 1, totalRange);
          const concEnd = refinePhaseEnd(vy, concStart, b.idx, 1, totalRange);
          let eccStart = null;
          let eccEnd = null;
          let endFrame = concEnd;
          if (c && c.type === 'min') {
            eccStart = refinePhaseStart(vy, b.idx, c.idx, -1, totalRange);
            eccEnd = refinePhaseEnd(vy, eccStart, c.idx, -1, totalRange);
            endFrame = eccEnd;
            k += 1;
          }
          const pauseDuration = eccStart !== null ? Math.max(0, times[eccStart] - times[concEnd]) : 0;
          reps.push({
            repIndex: reps.length + 1,
            startFrame: concStart,
            endFrame,
            concentricStartFrame: concStart,
            concentricEndFrame: concEnd,
            eccentricStartFrame: eccStart,
            eccentricEndFrame: eccEnd,
            reversalFrame: b.idx,
            pauseDuration,
            romPx: Math.max(0, (y[concEnd] ?? y[b.idx] ?? 0) - (y[concStart] ?? y[a.idx] ?? 0)),
            flightTimeSec: null,
            jumpHeightCm: null,
          });
        }
      }
    }
  }

  // Flag incomplete, unrack/rerack, and failed reps & compute rest times
  const roms = reps.map((r) => r.romPx).filter((v) => Number.isFinite(v) && v > 0);
  const medRom = computeMedian(roms) || 0;
  const maxRom = roms.length ? Math.max(...roms) : 0;
  const isEccFirst = mode === 'eccentric_first';
  for (let i = 0; i < reps.length; i++) {
    const rep = reps[i];
    const cov = evaluateRepCoverage(rep, frames, times);
    rep.concentricCoverageRatio = cov.concentricCoverageRatio;
    rep.maxConcentricGapSec = cov.maxConcentricGapSec;
    rep.boundariesValid = cov.boundariesValid;

    // Perpendicular span (walkout/rerack horizontal drift) across the rep
    let minPerp = Infinity;
    let maxPerp = -Infinity;
    for (let j = rep.startFrame; j <= rep.endFrame; j++) {
      const pv = kin.rawPerpPx?.[j];
      if (Number.isFinite(pv)) {
        if (pv < minPerp) minPerp = pv;
        if (pv > maxPerp) maxPerp = pv;
      }
    }
    const perpSpanPx = maxPerp > minPerp ? maxPerp - minPerp : 0;
    const eccRomPx = isEccFirst && Number.isFinite(rep.eccentricStartFrame) && Number.isFinite(rep.reversalFrame)
      ? Math.max(0, (y[rep.eccentricStartFrame] ?? 0) - (y[rep.reversalFrame] ?? 0))
      : 0;
    const isEdgeRep = i === 0 || i === reps.length - 1;

    let invalidReason = null;
    if (!cov.boundariesValid) invalidReason = 'boundary_lost';
    else if (cov.concentricCoverageRatio < MIN_CONC_COVERAGE) invalidReason = 'low_coverage';
    else if (cov.maxConcentricGapSec > MAX_BRIDGE_GAP_SEC + 1e-4) invalidReason = 'gap_too_long';
    else if (isEccFirst && reps.length >= 2 && isEdgeRep && maxRom > 0 && rep.romPx < maxRom * 0.68 && perpSpanPx > rep.romPx * 1.15) {
      invalidReason = 'unrack_or_rerack';
    } else if (isEccFirst && eccRomPx >= Math.max(20, maxRom * 0.65) && rep.romPx < eccRomPx * 0.55) {
      invalidReason = 'failed_rep';
    } else if (rep.romPx < 4) invalidReason = 'insufficient_rom';
    else if (medRom > 0 && rep.romPx < medRom * 0.55) invalidReason = 'partial_rom';

    rep.isIncomplete = invalidReason !== null;
    rep.invalidReason = invalidReason;
    rep.restTimeSec = i > 0 ? Math.max(0, times[rep.startFrame] - times[reps[i - 1].endFrame]) : 0;
  }

  return reps;
}

function buildRepFromBounds(b, repIndex, frames, kin, exerciseConfig) {
  const n = frames.length;
  const times = kin.times;
  const start = Math.max(0, Math.min(n - 1, Math.round(b.startFrame)));
  const end = Math.max(start, Math.min(n - 1, Math.round(b.endFrame)));
  const rev = Number.isFinite(b.reversalFrame)
    ? Math.max(start, Math.min(end, Math.round(b.reversalFrame)))
    : Math.round((start + end) / 2);
  const mode = exerciseConfig?.phaseOrder || 'concentric_first';
  const isEccFirst = mode === 'eccentric_first';
  const y = kin.medianAxialPx;

  const cStart = Number.isFinite(b.concentricStartFrame) ? Math.max(start, Math.min(end, b.concentricStartFrame)) : (isEccFirst ? rev : start);
  const cEnd = Number.isFinite(b.concentricEndFrame) ? Math.max(cStart, Math.min(end, b.concentricEndFrame)) : (isEccFirst ? end : rev);
  const eStart = Number.isFinite(b.eccentricStartFrame) ? Math.max(start, Math.min(end, b.eccentricStartFrame)) : (isEccFirst ? start : rev);
  const eEnd = Number.isFinite(b.eccentricEndFrame) ? Math.max(eStart, Math.min(end, b.eccentricEndFrame)) : (isEccFirst ? rev : end);

  const vals = [];
  for (let i = cStart; i <= cEnd; i++) {
    if (y[i] !== null && frames[i]?.tracked) vals.push(y[i]);
  }
  const romPx = vals.length >= 2 ? Math.max(...vals) - Math.min(...vals) : 0;

  const cov = evaluateRepCoverage({ concentricStartFrame: cStart, concentricEndFrame: cEnd }, frames, times);
  let invalidReason = b.isIncomplete ? 'manual_incomplete' : null;
  if (!invalidReason) {
    if (!cov.boundariesValid) invalidReason = 'boundary_lost';
    else if (cov.concentricCoverageRatio < MIN_CONC_COVERAGE) invalidReason = 'low_coverage';
    else if (cov.maxConcentricGapSec > MAX_BRIDGE_GAP_SEC + 1e-4) invalidReason = 'gap_too_long';
    else if (romPx < 4) invalidReason = 'insufficient_rom';
  }

  return {
    repIndex,
    startFrame: start,
    endFrame: end,
    reversalFrame: rev,
    concentricStartFrame: cStart,
    concentricEndFrame: cEnd,
    eccentricStartFrame: eStart,
    eccentricEndFrame: eEnd,
    pauseDuration: Number.isFinite(b.pauseDuration) ? b.pauseDuration : 0,
    romPx,
    flightTimeSec: Number.isFinite(b.flightTimeSec) ? b.flightTimeSec : null,
    jumpHeightCm: Number.isFinite(b.jumpHeightCm) ? b.jumpHeightCm : null,
    concentricCoverageRatio: cov.concentricCoverageRatio,
    maxConcentricGapSec: cov.maxConcentricGapSec,
    boundariesValid: cov.boundariesValid,
    isIncomplete: invalidReason !== null,
    invalidReason,
    restTimeSec: 0,
  };
}

function findExtremum(arr, start, end, type) {
  let idx = start;
  let best = type === 'max' ? -Infinity : Infinity;
  for (let i = start; i <= end; i++) {
    const v = arr[i];
    if (v === null) continue;
    if ((type === 'max' && v > best) || (type === 'min' && v < best)) {
      best = v;
      idx = i;
    }
  }
  return idx;
}

function detectAlternatingExtremaSlice(y, rStart, rEnd, minProminence) {
  const points = [];
  let mode = null;
  let curMin = Infinity;
  let curMinIdx = -1;
  let curMax = -Infinity;
  let curMaxIdx = -1;

  for (let i = rStart; i <= rEnd; i++) {
    const v = y[i];
    if (v === null) continue;

    if (mode === null) {
      if (v < curMin) { curMin = v; curMinIdx = i; }
      if (v > curMax) { curMax = v; curMaxIdx = i; }
      if (curMax - curMin >= minProminence) {
        if (curMinIdx < curMaxIdx) {
          points.push({ type: 'min', idx: curMinIdx, val: curMin });
          mode = 'max';
        } else {
          points.push({ type: 'max', idx: curMaxIdx, val: curMax });
          mode = 'min';
        }
      }
    } else if (mode === 'max') {
      if (v > curMax) {
        curMax = v;
        curMaxIdx = i;
      } else if (curMax - v >= minProminence) {
        points.push({ type: 'max', idx: curMaxIdx, val: curMax });
        mode = 'min';
        curMin = v;
        curMinIdx = i;
      }
    } else if (mode === 'min') {
      if (v < curMin) {
        curMin = v;
        curMinIdx = i;
      } else if (v - curMin >= minProminence) {
        points.push({ type: 'min', idx: curMinIdx, val: curMin });
        mode = 'max';
        curMax = v;
        curMaxIdx = i;
      }
    }
  }

  if (points.length > 0) {
    const last = points[points.length - 1];
    if (mode === 'max' && curMax - last.val >= minProminence) {
      points.push({ type: 'max', idx: curMaxIdx, val: curMax });
    } else if (mode === 'min' && last.val - curMin >= minProminence) {
      points.push({ type: 'min', idx: curMinIdx, val: curMin });
    }
  }

  return points;
}

function refinePhaseStart(vy, startIdx, endIdx, dir, totalRange) {
  let maxAbs = 0;
  for (let i = startIdx; i <= endIdx; i++) {
    const v = vy[i];
    if (v !== null && v * dir > maxAbs) maxAbs = v * dir;
  }
  const thresh = Math.max(totalRange * 0.04, maxAbs * 0.08);
  for (let i = startIdx; i <= endIdx; i++) {
    const v = vy[i];
    if (v !== null && v * dir >= thresh) return Math.max(startIdx, i - 1);
  }
  return startIdx;
}

function refinePhaseEnd(vy, startIdx, endIdx, dir, totalRange) {
  let maxAbs = 0;
  for (let i = startIdx; i <= endIdx; i++) {
    const v = vy[i];
    if (v !== null && v * dir > maxAbs) maxAbs = v * dir;
  }
  const thresh = Math.max(totalRange * 0.04, maxAbs * 0.08);
  for (let i = endIdx; i >= startIdx; i--) {
    const v = vy[i];
    if (v !== null && v * dir >= thresh) return Math.min(endIdx, i + 1);
  }
  return endIdx;
}

/**
 * Computes full VBT metrics per rep and overall set summary.
 */
export function computeVBTMetrics(frames, reps, calibration = null, loadKg = null, exerciseConfig = null, personalProfile = null, options = {}) {
  const kinematics = options.kinematics || computeKinematics(frames, calibration, { railAxis: options.railAxis });
  const times = kinematics.times;
  const hasCal = Boolean(calibration && Number.isFinite(calibration.mmPerPx) && calibration.mmPerPx > 0);
  const axisRequiredMissing = Boolean(exerciseConfig?.requiresRailAxis && !kinematics.axisUnit);
  const canUseLoad = Boolean(exerciseConfig ? exerciseConfig.supportsLoadRecommendation : true);
  const hasLoad = canUseLoad && Number.isFinite(loadKg) && loadKg > 0;
  const mPerPx = hasCal ? calibration.mmPerPx / 1000 : null;

  const preRepRoms = reps.map((rep) => {
    if (Number.isFinite(rep.romPx) && rep.romPx > 0) return rep.romPx;
    const cs = rep.concentricStartFrame;
    const ce = rep.concentricEndFrame;
    if (cs === null || ce === null || ce < cs) return 0;
    const ys = [];
    for (let i = cs; i <= ce; i++) {
      const val = kinematics.medianAxialPx[i];
      if (frames[i]?.tracked && val !== null && Number.isFinite(val)) ys.push(val);
    }
    return ys.length >= 2 ? Math.max(...ys) - Math.min(...ys) : 0;
  }).filter((v) => v > 0);
  const medRomPx = computeMedian(preRepRoms) || 0;

  const enrichedReps = reps.map((rep) => {
    const cStart = rep.concentricStartFrame;
    const cEnd = rep.concentricEndFrame;
    const eStart = rep.eccentricStartFrame;
    const eEnd = rep.eccentricEndFrame;

    // Ensure coverage metrics exist even if reps were passed directly to computeVBTMetrics
    const cov = evaluateRepCoverage(rep, frames, times);
    const concConfs = [];
    if (cStart !== null && cEnd !== null && cEnd >= cStart) {
      for (let i = cStart; i <= cEnd; i++) {
        if (frames[i]?.tracked && Number.isFinite(frames[i].confidence)) concConfs.push(frames[i].confidence);
      }
    }
    const meanConcentricConf = concConfs.length > 0 ? computeMean(concConfs) : null;

    const concVels = [];
    const pureConcVels = [];
    const concAccs = [];
    if (cStart !== null && cEnd !== null && cEnd >= cStart) {
      for (let i = cStart; i <= cEnd; i++) {
        if (!frames[i]?.tracked) continue;
        const v = kinematics.vyMs[i];
        if (v !== null && v > 0) {
          concVels.push(v);
          if (v > 0.05) pureConcVels.push(v);
        }
        const a = kinematics.accMs2[i];
        if (a !== null) concAccs.push(a);
      }
    }

    const eccVels = [];
    if (eStart !== null && eEnd !== null && eEnd >= eStart) {
      for (let i = eStart; i <= eEnd; i++) {
        if (!frames[i]?.tracked) continue;
        const v = kinematics.vyMs[i];
        if (v !== null && v < 0) eccVels.push(Math.abs(v));
      }
    }

    const concentricDuration = cStart !== null && cEnd !== null ? Math.max(0, times[cEnd] - times[cStart]) : null;
    const eccentricDuration = eStart !== null && eEnd !== null ? Math.max(0, times[eEnd] - times[eStart]) : null;

    // Compute exact ROM using median-cleaned (non-shrunk) axial positions
    let romPx = 0;
    let netDispPx = 0;
    let horizSpanPx = 0;
    if (cStart !== null && cEnd !== null && cEnd >= cStart) {
      const ys = [];
      const xs = [];
      for (let i = cStart; i <= cEnd; i++) {
        const val = kinematics.medianAxialPx[i];
        const perp = kinematics.rawPerpPx?.[i];
        if (frames[i]?.tracked && val !== null && Number.isFinite(val)) ys.push(val);
        if (frames[i]?.tracked && perp !== null && Number.isFinite(perp)) xs.push(perp);
      }
      if (ys.length >= 2) romPx = Math.max(...ys) - Math.min(...ys);
      if (xs.length >= 2) horizSpanPx = Math.max(...xs) - Math.min(...xs);
      const yStart = kinematics.medianAxialPx[cStart];
      const yEnd = kinematics.medianAxialPx[cEnd];
      if (yStart !== null && yEnd !== null && Number.isFinite(yStart) && Number.isFinite(yEnd)) {
        netDispPx = Math.max(0, yEnd - yStart);
      } else {
        netDispPx = romPx;
      }
    }

    const romCm = hasCal && !axisRequiredMissing ? toRealWorldCm(romPx, calibration) : null;
    const peakVelRaw = hasCal && !axisRequiredMissing && concVels.length > 0 ? Math.max(...concVels) : null;

    // False-rep sanity gating (prevents 12-rep noise/unrack/glitch inflation)
    const isEdgeRep = rep.repIndex === 1 || rep.repIndex === reps.length;
    const isEccFirst = exerciseConfig?.phaseOrder === 'eccentric_first';
    const isManual = Boolean(rep.isManual);
    let invalidReason = rep.invalidReason || null;

    if (!cov.boundariesValid) invalidReason = 'boundary_lost';
    else if (cov.concentricCoverageRatio < MIN_CONC_COVERAGE) invalidReason = 'low_coverage';
    else if (cov.maxConcentricGapSec > MAX_BRIDGE_GAP_SEC + 1e-4) invalidReason = 'gap_too_long';
    else if (!isManual && meanConcentricConf !== null && meanConcentricConf < 0.62) invalidReason = 'low_confidence';
    else if (!isManual && concentricDuration !== null && concentricDuration < 0.16 && exerciseConfig?.phaseOrder !== 'jump') invalidReason = 'too_short';
    else if (!isManual && peakVelRaw !== null && peakVelRaw > 4.2 && exerciseConfig?.phaseOrder !== 'jump') invalidReason = 'velocity_spike';
    else if (
      !isManual &&
      romCm !== null &&
      Array.isArray(exerciseConfig?.typicalRomCm) &&
      exerciseConfig.supportsLoadRecommendation &&
      romCm < Math.max(8, exerciseConfig.typicalRomCm[0] * 0.35)
    ) {
      invalidReason = 'insufficient_rom';
    } else if (
      !isManual &&
      isEccFirst &&
      isEdgeRep &&
      reps.length >= 2 &&
      romPx > 0 &&
      medRomPx > 0 &&
      horizSpanPx > 1.45 * romPx &&
      romPx < medRomPx * 0.72
    ) {
      invalidReason = 'unrack_or_rack';
    }

    const isIncomplete = Boolean(rep.isIncomplete || invalidReason !== null);

    // B03 / T13: True mean concentric velocity = net displacement (m) / total concentric elapsed time (s)
    // meanPositiveVel is kept separately as mean of positive instantaneous samples.
    const validForVel = !isIncomplete && hasCal && !axisRequiredMissing && concentricDuration !== null && concentricDuration > 0.01 && netDispPx > 2;
    const meanConcentricVel = validForVel ? (netDispPx * mPerPx) / concentricDuration : null;
    const meanPositiveVel = !isIncomplete && hasCal && !axisRequiredMissing ? computeMean(concVels) : null;
    const meanPureMovementVel = !isIncomplete && hasCal && !axisRequiredMissing ? computeMean(pureConcVels) : null;
    const peakConcentricVel = !isIncomplete && hasCal && !axisRequiredMissing && concVels.length > 0 ? Math.max(...concVels) : null;

    let minConcentricVel = null;
    if (!isIncomplete && hasCal && !axisRequiredMissing && cStart !== null && cEnd !== null && cEnd - cStart >= 4) {
      const trim = Math.max(1, Math.floor((cEnd - cStart) * 0.12));
      const midVels = [];
      for (let i = cStart + trim; i <= cEnd - trim; i++) {
        if (frames[i]?.tracked && kinematics.vyMs[i] !== null && kinematics.vyMs[i] > 0.01) {
          midVels.push(kinematics.vyMs[i]);
        }
      }
      if (midVels.length > 0) minConcentricVel = Math.min(...midVels);
    }

    const sortedConcVels = [...concVels].sort((a, b) => a - b);
    const peak90Vel = peakConcentricVel !== null ? peakConcentricVel * 0.9 : null;
    const p90Vel = !isIncomplete && hasCal && !axisRequiredMissing ? percentile(sortedConcVels, 0.9) : null;
    const meanEccentricVel = hasCal && !axisRequiredMissing ? computeMean(eccVels) : null;
    const peakEccentricVel = hasCal && !axisRequiredMissing && eccVels.length > 0 ? Math.max(...eccVels) : null;
    const peakAcc = !isIncomplete && hasCal && !axisRequiredMissing && concAccs.length > 0 ? Math.max(...concAccs) : null;
    const meanPowerW = hasLoad && meanConcentricVel !== null ? loadKg * G * meanConcentricVel : null;
    const peakPowerW = hasLoad && peakConcentricVel !== null ? loadKg * G * peakConcentricVel : null;

    return {
      ...rep,
      concentricCoverageRatio: cov.concentricCoverageRatio,
      maxConcentricGapSec: cov.maxConcentricGapSec,
      boundariesValid: cov.boundariesValid,
      meanConcentricConf,
      isIncomplete,
      invalidReason,
      romPx,
      romCm,
      horizSpanPx,
      durationSec: Math.max(0, times[rep.endFrame] - times[rep.startFrame]),
      concentricDuration,
      eccentricDuration,
      meanConcentricVel,
      meanPositiveVel,
      meanPureMovementVel,
      peakConcentricVel,
      minConcentricVel,
      peak90Vel,
      p90Vel,
      meanEccentricVel,
      peakEccentricVel,
      peakAcc,
      meanPowerW,
      peakPowerW,
      velocityLossPct: null,
    };
  });

  // Velocity loss (%) relative to fastest valid concentric rep
  // B03 / T05: strictly null when fewer than 2 valid concentric reps exist!
  const validConcReps = enrichedReps.filter((r) => !r.isIncomplete && r.meanConcentricVel !== null && r.meanConcentricVel > 0.02);
  let refVel = null;
  if (validConcReps.length >= 2) {
    refVel = Math.max(...validConcReps.map((r) => r.meanConcentricVel));
    for (const r of enrichedReps) {
      if (!r.isIncomplete && r.meanConcentricVel !== null && refVel > 0) {
        r.velocityLossPct = Math.max(0, ((refVel - r.meanConcentricVel) / refVel) * 100);
      }
    }
  } else if (validConcReps.length === 1) {
    refVel = validConcReps[0].meanConcentricVel;
  }

  const firstValid = validConcReps.length > 0 ? validConcReps[0] : null;
  const lastValid = validConcReps.length > 0 ? validConcReps[validConcReps.length - 1] : null;
  const firstRepMeanVel = firstValid ? firstValid.meanConcentricVel : null;
  const lastRepMeanVel = lastValid ? lastValid.meanConcentricVel : null;
  const validRoms = validConcReps.map((r) => r.romCm).filter((v) => Number.isFinite(v) && v > 0);
  const romRetentionPct = validRoms.length >= 2 && validRoms[0] > 0
    ? Math.max(0, Math.min(120, (validRoms[validRoms.length - 1] / validRoms[0]) * 100))
    : null;
  const setMeanVel = validConcReps.length > 0 ? computeMean(validConcReps.map((r) => r.meanConcentricVel)) : null;
  const setMeanPureVel = validConcReps.length > 0 ? computeMean(validConcReps.map((r) => r.meanPureMovementVel)) : null;
  const setPeakVel = validConcReps.length > 0 ? Math.max(...validConcReps.map((r) => r.peakConcentricVel || 0)) : null;
  const setVelocityLossPct = validConcReps.length >= 2 && refVel && lastValid
    ? Math.max(0, ((refVel - lastValid.meanConcentricVel) / refVel) * 100)
    : null;
  const setRomCm = validConcReps.length > 0 ? computeMean(validConcReps.map((r) => r.romCm)) : null;
  const setMeanPowerW = hasLoad && validConcReps.length > 0
    ? computeMean(validConcReps.map((r) => r.meanPowerW))
    : null;
  const filteredOutCount = enrichedReps.filter((r) => r.isIncomplete).length;

  // e1RM estimate (only for supported free-weight lifts with qualified personal LV profile or standard MVT)
  let estimatedE1RM = null;
  let e1RMSource = null;
  const mvt = exerciseConfig?.mvt ?? 0.2;
  if (hasLoad && hasCal && !axisRequiredMissing && refVel !== null && mvt > 0 && refVel > mvt) {
    if (
      personalProfile?.lvProfile?.isQualified &&
      personalProfile.lvProfile.r2 >= 0.65 &&
      personalProfile.lvProfile.slope < -0.0005
    ) {
      const { slope, intercept } = personalProfile.lvProfile;
      const e1 = (mvt - intercept) / slope;
      if (Number.isFinite(e1) && e1 >= loadKg * 0.9 && e1 <= loadKg * 1.65) {
        estimatedE1RM = e1;
        e1RMSource = 'personal_lv_profile';
      }
    }
    if (estimatedE1RM === null) {
      const pct1RM = Math.max(0.45, Math.min(0.99, 1 - (refVel - mvt) * 0.68));
      estimatedE1RM = loadKg / pct1RM;
      e1RMSource = 'mvt_estimate';
    }
  }

  return {
    kinematics,
    reps: enrichedReps,
    summary: {
      totalReps: enrichedReps.length,
      validReps: validConcReps.length,
      filteredOutCount,
      meanConcentricVel: setMeanVel,
      meanPureMovementVel: setMeanPureVel,
      firstRepMeanVel,
      lastRepMeanVel,
      peakConcentricVel: setPeakVel,
      velocityLossPct: setVelocityLossPct,
      velocityLossDenominator: validConcReps.length >= 2 ? 'fastest_valid_rep' : null,
      meanRomCm: setRomCm,
      romRetentionPct,
      meanPowerW: setMeanPowerW,
      estimatedE1RM,
      e1RMSource,
      refVel,
      axisRequiredMissing,
    },
  };
}
