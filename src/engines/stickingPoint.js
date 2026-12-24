/**
 * Sticking Point & Grinding Analysis Engine (C03).
 * - Evaluates strictly within 15%-85% relative ROM (avoids start/lockout deceleration).
 * - Separates local deceleration-rebound sticking points from contiguous grinding runs.
 * - Uses actual per-frame dt across CONTIGUOUS grinding runs only (breaks on gaps/non-positive vel).
 * - Reports poseLagSec when nearest valid pose sample is strided away from sticking frame.
 */

import { toRealWorldCm } from './calibration.js';
import { getStickingPhaseLabel } from './exerciseProfiles.js';
import { computeMean } from './signal.js';

function findNearestValidPose(frames, targetIdx, times) {
  let best = null;
  let bestLag = Infinity;
  for (let d = 0; d <= 3; d++) {
    for (const idx of d === 0 ? [targetIdx] : [targetIdx - d, targetIdx + d]) {
      if (idx < 0 || idx >= frames.length) continue;
      if (frames[idx]?.pose?.valid && frames[idx]?.pose?.angles) {
        const lag = Math.abs((times[idx] ?? 0) - (times[targetIdx] ?? 0));
        if (lag < bestLag) {
          bestLag = lag;
          best = { frame: frames[idx], lagSec: lag };
        }
      }
    }
    if (best) break;
  }
  return best;
}

export function analyzeStickingPoints(frames, reps, kinematics, calibration = null, exerciseId = 'deadlift') {
  const vyMs = kinematics?.vyMs || [];
  const vyPxS = kinematics?.vyPxS || [];
  const times = kinematics?.times || [];
  const hasCal = Boolean(calibration && Number.isFinite(calibration.mmPerPx) && calibration.mmPerPx > 0);
  const velSeries = hasCal ? vyMs : vyPxS;

  const refX = frames.find((f) => f?.tracked)?.stabX ?? frames.find((f) => f?.tracked)?.x ?? null;

  const byRep = reps.map((rep) => {
    const cStart = rep.concentricStartFrame;
    const cEnd = rep.concentricEndFrame;
    if (rep.isIncomplete || cStart === null || cEnd === null || cEnd - cStart < 5) {
      return {
        repIndex: rep.repIndex,
        hasStickingPoint: false,
        frameIndex: null,
        timeSec: null,
        heightCm: null,
        relativeRomPct: null,
        stickingVelMs: null,
        grindingMeanVelMs: null,
        grindingDurationSec: 0,
        grindingFrames: [],
        kneeDeg: null,
        hipDeg: null,
        trunkDeg: null,
        poseLagSec: null,
        horizontalDevCm: null,
        phaseLabel: '—',
        confidence: hasCal ? 'calibrated' : 'relative_only',
      };
    }

    const ys = [];
    for (let i = cStart; i <= cEnd; i++) {
      const y = kinematics.smoothUpPx?.[i];
      if (y !== null && Number.isFinite(y)) ys.push(y);
    }
    const minY = ys.length > 0 ? Math.min(...ys) : 0;
    const maxY = ys.length > 0 ? Math.max(...ys) : 1;
    const romPx = Math.max(1, maxY - minY);

    let winStart = cStart + Math.max(1, Math.floor((cEnd - cStart) * 0.15));
    let winEnd = cEnd - Math.max(1, Math.floor((cEnd - cStart) * 0.15));
    const romIndices = [];
    for (let i = cStart; i <= cEnd; i++) {
      const y = kinematics.smoothUpPx?.[i];
      if (y === null || !Number.isFinite(y)) continue;
      const relPct = ((y - minY) / romPx) * 100;
      if (relPct >= 15 && relPct <= 85) romIndices.push(i);
    }
    if (romIndices.length >= 4) {
      winStart = romIndices[0];
      winEnd = romIndices[romIndices.length - 1];
    }

    let repPeak = -Infinity;
    let firstPeakIdx = -1;
    for (let i = cStart; i <= cEnd; i++) {
      if (!frames[i]?.tracked) continue;
      const v = velSeries[i];
      if (v !== null && v > repPeak) repPeak = v;
    }

    if (!Number.isFinite(repPeak) || repPeak <= 0 || winEnd - winStart < 2) {
      return {
        repIndex: rep.repIndex,
        hasStickingPoint: false,
        frameIndex: null,
        timeSec: null,
        heightCm: null,
        relativeRomPct: null,
        stickingVelMs: null,
        grindingMeanVelMs: null,
        grindingDurationSec: 0,
        grindingFrames: [],
        kneeDeg: null,
        hipDeg: null,
        trunkDeg: null,
        poseLagSec: null,
        horizontalDevCm: null,
        phaseLabel: '—',
        confidence: hasCal ? 'calibrated' : 'relative_only',
      };
    }

    // Find initial peak velocity inside 15%-85% concentric window
    let runningPeak = -Infinity;
    for (let i = winStart; i <= winEnd; i++) {
      if (!frames[i]?.tracked) continue;
      const v = velSeries[i];
      if (v === null) continue;
      if (v > runningPeak) {
        runningPeak = v;
        firstPeakIdx = i;
      } else if (runningPeak >= repPeak * 0.55 && v < runningPeak * 0.85) {
        break;
      }
    }

    // Detect local minimum AFTER initial peak within 15%-85% ROM
    let stickIdx = -1;
    let stickVel = Infinity;
    const searchFrom = firstPeakIdx >= winStart && firstPeakIdx < winEnd - 1 ? firstPeakIdx + 1 : winStart;
    for (let i = searchFrom; i <= winEnd; i++) {
      if (!frames[i]?.tracked) continue;
      const v = velSeries[i];
      if (v === null || v <= 0) continue;
      if (v < stickVel) {
        stickVel = v;
        stickIdx = i;
      }
    }

    // Verify genuine post-minimum rebound
    let postPeak = -Infinity;
    if (stickIdx >= 0 && stickIdx < winEnd) {
      for (let i = stickIdx + 1; i <= Math.min(cEnd - 1, winEnd + 2); i++) {
        if (!frames[i]?.tracked) continue;
        const v = velSeries[i];
        if (v !== null && v > postPeak) postPeak = v;
      }
    }

    // C03: Build CONTIGUOUS low-velocity grinding runs strictly using actual frame dt
    const grindThresh = hasCal ? Math.min(0.30, repPeak * 0.45) : repPeak * 0.45;
    const runs = [];
    let currentRun = [];
    for (let i = winStart; i <= winEnd; i++) {
      const v = frames[i]?.tracked ? velSeries[i] : null;
      const isLow = v !== null && v > 0 && v <= grindThresh;
      if (isLow) {
        currentRun.push(i);
      } else if (currentRun.length > 0) {
        runs.push(currentRun);
        currentRun = [];
      }
    }
    if (currentRun.length > 0) runs.push(currentRun);

    // Pick longest contiguous run with >= 3 samples
    const validRuns = runs.filter((r) => r.length >= 3);
    let longestRun = [];
    let longestDurSec = 0;
    for (const run of validRuns) {
      let dur = 0;
      for (let k = 1; k < run.length; k++) {
        const dt = (times[run[k]] ?? 0) - (times[run[k - 1]] ?? 0);
        if (dt > 0) dur += dt;
      }
      if (dur > longestDurSec || (dur === longestDurSec && run.length > longestRun.length)) {
        longestDurSec = dur;
        longestRun = run;
      }
    }

    const grindingFrames = longestRun;
    const grindingVels = hasCal ? longestRun.map((i) => velSeries[i]).filter((v) => v !== null) : [];
    const hasGrindZone = longestRun.length >= 3;

    const isDipWithRebound =
      stickIdx >= 0 &&
      firstPeakIdx >= 0 &&
      stickVel < runningPeak * 0.80 &&
      postPeak > stickVel * 1.08;
    const hasStickingPoint = isDipWithRebound || hasGrindZone;

    if ((!isDipWithRebound || stickIdx === -1) && hasGrindZone) {
      let minG = Infinity;
      let minGIdx = longestRun[0];
      for (const fi of longestRun) {
        const v = velSeries[fi];
        if (v !== null && v < minG) { minG = v; minGIdx = fi; }
      }
      stickIdx = minGIdx;
      stickVel = velSeries[stickIdx] ?? 0;
    }

    const chosenFrame = hasStickingPoint && stickIdx >= 0 ? frames[stickIdx] : null;
    const nearPose = chosenFrame ? findNearestValidPose(frames, stickIdx, times) : null;

    let relativeRomPct = null;
    let heightCm = null;
    let horizontalDevCm = null;
    let phaseLabel = '없음';
    if (chosenFrame && stickIdx >= 0) {
      const currUp = kinematics.smoothUpPx?.[stickIdx];
      if (currUp !== null && Number.isFinite(currUp)) {
        relativeRomPct = Math.max(0, Math.min(100, ((currUp - minY) / romPx) * 100));
        heightCm = hasCal ? toRealWorldCm(currUp - minY, calibration) : null;
        phaseLabel = getStickingPhaseLabel(exerciseId, relativeRomPct);
      }
      const x = chosenFrame.stabX ?? chosenFrame.x;
      if (refX !== null && Number.isFinite(x)) {
        horizontalDevCm = hasCal ? toRealWorldCm(x - refX, calibration) : null;
      }
    }

    return {
      repIndex: rep.repIndex,
      hasStickingPoint,
      frameIndex: hasStickingPoint ? stickIdx : null,
      timeSec: hasStickingPoint && stickIdx >= 0 ? (times[stickIdx] ?? null) : null,
      heightCm,
      relativeRomPct,
      stickingVelMs: hasStickingPoint && hasCal ? stickVel : null,
      grindingMeanVelMs: grindingVels.length > 0 ? computeMean(grindingVels) : null,
      grindingDurationSec: longestDurSec,
      grindingFrames,
      kneeDeg: nearPose && nearPose.lagSec <= 0.12 ? (nearPose.frame.pose.angles.knee ?? null) : null,
      hipDeg: nearPose && nearPose.lagSec <= 0.12 ? (nearPose.frame.pose.angles.hip ?? null) : null,
      trunkDeg: nearPose && nearPose.lagSec <= 0.12 ? (nearPose.frame.pose.angles.trunkLean ?? null) : null,
      poseLagSec: nearPose ? nearPose.lagSec : null,
      horizontalDevCm,
      phaseLabel,
      confidence: hasCal ? 'calibrated' : 'relative_only',
    };
  });

  const allGrindingFrameSet = new Set();
  for (const r of byRep) {
    for (const fi of r.grindingFrames) allGrindingFrameSet.add(fi);
  }

  const withStick = byRep.filter((r) => r.hasStickingPoint);
  return {
    byRep,
    allGrindingFrameSet,
    summary: {
      repsWithSticking: withStick.length,
      avgStickingRomPct: computeMean(withStick.map((r) => r.relativeRomPct)),
      avgGrindingVelMs: computeMean(byRep.map((r) => r.grindingMeanVelMs)),
      totalGrindingSec: byRep.reduce((s, r) => s + (r.grindingDurationSec || 0), 0),
      worstRep: withStick.length > 0
        ? withStick.reduce((a, b) => ((b.grindingDurationSec || 0) > (a.grindingDurationSec || 0) ? b : a), withStick[0])
        : null,
    },
  };
}
