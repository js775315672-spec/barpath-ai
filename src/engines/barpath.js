/**
 * BarPath Trajectory Analysis Engine.
 * Supports vertical gravity axis AND custom Rail Axis (A→B) for machines.
 * Measures lateral deviation perpendicular to the active axis and axial ROM along it.
 * Strictly ignores lost-tracking frames and never connects gaps with fake lines.
 */

import { computeMean, computeRms } from './signal.js';
import { toRealWorldCm } from './calibration.js';
import { resolveRailAxisUnit } from './vbt.js';

function getCoord(frame) {
  if (!frame || !frame.tracked) return null;
  const x = Number.isFinite(frame.stabX) ? frame.stabX : frame.x;
  const y = Number.isFinite(frame.stabY) ? frame.stabY : frame.y;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function analyzeSubset(framesSlice, refOrigin, calibration, axisUnit = null, devThresholdCm = 2.5) {
  const valid = [];
  for (const f of framesSlice) {
    const c = getCoord(f);
    if (c) valid.push({ frameIdx: f.frameIdx, x: c.x, y: c.y });
  }
  if (valid.length < 2) {
    return {
      refX: refOrigin?.x ?? null,
      maxAnteriorPx: null,
      maxPosteriorPx: null,
      maxHorizontalDevPx: null,
      meanHorizontalDevPx: null,
      rmsHorizontalDevPx: null,
      verticalRomPx: null,
      actualPathLengthPx: null,
      maxAnteriorCm: null,
      maxPosteriorCm: null,
      maxHorizontalDevCm: null,
      meanHorizontalDevCm: null,
      rmsHorizontalDevCm: null,
      verticalRomCm: null,
      actualPathLengthCm: null,
      errorRatePct: null,
      deviationFrames: [],
    };
  }

  const origin = refOrigin || { x: valid[0].x, y: valid[0].y };
  let minAxial = Infinity;
  let maxAxial = -Infinity;
  let maxAnteriorPx = 0;
  let maxPosteriorPx = 0;
  const absDevs = [];
  const signedDevs = [];

  for (const pt of valid) {
    let axial;
    let lat;
    if (axisUnit) {
      const dx = pt.x - origin.x;
      const dy = pt.y - origin.y;
      axial = dx * axisUnit.ux + dy * axisUnit.uy;
      lat = dx * (-axisUnit.uy) + dy * axisUnit.ux;
    } else {
      axial = -pt.y;
      lat = pt.x - origin.x;
    }
    signedDevs.push(lat);
    absDevs.push(Math.abs(lat));
    if (lat > maxAnteriorPx) maxAnteriorPx = lat;
    if (lat < -maxPosteriorPx) maxPosteriorPx = -lat;
    if (axial < minAxial) minAxial = axial;
    if (axial > maxAxial) maxAxial = axial;
  }

  // Actual path length ONLY across consecutive tracked frames (never bridging lost gaps)
  let actualPathLengthPx = 0;
  for (let i = 1; i < framesSlice.length; i++) {
    const prev = getCoord(framesSlice[i - 1]);
    const curr = getCoord(framesSlice[i]);
    if (prev && curr) {
      actualPathLengthPx += Math.hypot(curr.x - prev.x, curr.y - prev.y);
    }
  }

  const verticalRomPx = Math.max(0, maxAxial - minAxial);
  const rmsHorizontalDevPx = computeRms(signedDevs);
  const meanHorizontalDevPx = computeMean(absDevs);
  const maxHorizontalDevPx = Math.max(maxAnteriorPx, maxPosteriorPx);

  const errorRatePct = verticalRomPx > 4 && rmsHorizontalDevPx !== null
    ? (rmsHorizontalDevPx / verticalRomPx) * 100
    : null;

  const devThresholdPx = calibration?.mmPerPx
    ? (devThresholdCm * 10) / calibration.mmPerPx
    : Math.max(8, verticalRomPx * 0.045);

  const deviationFrames = [];
  for (let i = 0; i < valid.length; i++) {
    if (absDevs[i] > devThresholdPx) {
      deviationFrames.push(valid[i].frameIdx);
    }
  }

  return {
    refX: origin.x,
    maxAnteriorPx,
    maxPosteriorPx,
    maxHorizontalDevPx,
    meanHorizontalDevPx,
    rmsHorizontalDevPx,
    verticalRomPx,
    actualPathLengthPx,
    maxAnteriorCm: toRealWorldCm(maxAnteriorPx, calibration),
    maxPosteriorCm: toRealWorldCm(maxPosteriorPx, calibration),
    maxHorizontalDevCm: toRealWorldCm(maxHorizontalDevPx, calibration),
    meanHorizontalDevCm: toRealWorldCm(meanHorizontalDevPx, calibration),
    rmsHorizontalDevCm: toRealWorldCm(rmsHorizontalDevPx, calibration),
    verticalRomCm: toRealWorldCm(verticalRomPx, calibration),
    actualPathLengthCm: toRealWorldCm(actualPathLengthPx, calibration),
    errorRatePct,
    deviationFrames,
  };
}

export function analyzeBarPath(frames, reps = [], calibration = null, options = {}) {
  const axisUnit = resolveRailAxisUnit(options.railAxis || null);
  const validCoords = frames.map(getCoord).filter(Boolean);
  if (validCoords.length < 2) {
    return {
      overall: analyzeSubset([], null, calibration, axisUnit),
      byRep: [],
      consistencyScore: null,
      refLineX: null,
      refLineY: null,
    };
  }

  const refOrigin = axisUnit ? { x: axisUnit.ax, y: axisUnit.ay } : validCoords[0];
  const refLineX = refOrigin.x;
  const refLineY = Math.max(...validCoords.map((c) => c.y));
  const overall = analyzeSubset(frames, refOrigin, calibration, axisUnit);

  const byRep = reps.map((rep) => {
    const startIdx = Math.max(0, rep.startFrame);
    const endIdx = Math.min(frames.length - 1, rep.endFrame);
    const slice = frames.slice(startIdx, endIdx + 1);
    const repFirst = slice.map(getCoord).find(Boolean);
    const repOrigin = axisUnit ? refOrigin : (repFirst || refOrigin);
    const stats = analyzeSubset(slice, repOrigin, calibration, axisUnit);

    const concSlice = rep.concentricStartFrame !== null && rep.concentricEndFrame !== null
      ? frames.slice(rep.concentricStartFrame, rep.concentricEndFrame + 1)
      : [];
    const eccSlice = rep.eccentricStartFrame !== null && rep.eccentricEndFrame !== null
      ? frames.slice(rep.eccentricStartFrame, rep.eccentricEndFrame + 1)
      : [];

    const concentricStats = concSlice.length >= 2 ? analyzeSubset(concSlice, repOrigin, calibration, axisUnit) : null;
    const eccentricStats = eccSlice.length >= 2 ? analyzeSubset(eccSlice, repOrigin, calibration, axisUnit) : null;

    return {
      repIndex: rep.repIndex,
      ...stats,
      concentricErrorRatePct: concentricStats?.errorRatePct ?? null,
      eccentricErrorRatePct: eccentricStats?.errorRatePct ?? null,
    };
  });

  let consistencyScore = null;
  const repErrors = byRep.map((r) => r.errorRatePct).filter((v) => Number.isFinite(v));
  if (repErrors.length >= 2) {
    const meanErr = computeMean(repErrors);
    const spread = Math.sqrt(
      repErrors.reduce((s, v) => s + (v - meanErr) ** 2, 0) / repErrors.length
    );
    consistencyScore = Math.max(0, Math.min(100, 100 - spread * 8 - meanErr * 3));
  } else if (repErrors.length === 1) {
    consistencyScore = Math.max(0, Math.min(100, 100 - repErrors[0] * 6));
  }

  return { overall, byRep, consistencyScore, refLineX, refLineY, axisUnit };
}
