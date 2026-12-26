/**
 * Sticking Point & Grinding Analysis Engine (C03).
 * - Evaluates strictly within 15%-85% relative ROM (avoids start/lockout deceleration).
 * - Separates local deceleration-rebound sticking points from contiguous grinding runs.
 * - Uses actual per-frame dt across CONTIGUOUS grinding runs only (breaks on gaps/non-positive vel).
 * - Reports poseLagSec when nearest valid pose sample is strided away from sticking frame.
 */

import { toRealWorldCm } from './calibration.js';
import { getExerciseProfile, getStickingPhaseLabel } from './exerciseProfiles.js';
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
          best = { frame: frames[idx], frameIdx: idx, lagSec: lag };
        }
      }
    }
    if (best) break;
  }
  return best;
}

function isNearLostFrame(frames, idx, margin = 2) {
  const lo = Math.max(0, idx - margin);
  const hi = Math.min(frames.length - 1, idx + margin);
  for (let k = lo; k <= hi; k++) {
    if (!frames[k]?.tracked) return true;
  }
  return false;
}

function emptyStickRow(repIndex, hasCal) {
  return {
    repIndex,
    hasStickingPoint: false,
    frameIndex: null,
    stickingStartFrame: null,
    stickingEndFrame: null,
    stickingDurationSec: 0,
    timeSec: null,
    heightCm: null,
    relativeRomPct: null,
    entryVelMs: null,
    stickingVelMs: null,
    exitVelMs: null,
    velDropPct: null,
    grindingMeanVelMs: null,
    grindingDurationSec: 0,
    grindingFrames: [],
    kneeDeg: null,
    hipDeg: null,
    trunkDeg: null,
    elbowDeg: null,
    shoulderDeg: null,
    forearmVerticalDeg: null,
    primaryAngVelDegS: null,
    primaryMomentArmCm: null,
    vsBaselineRomPct: null,
    poseLagSec: null,
    horizontalDevCm: null,
    phaseLabel: '—',
    confidence: hasCal ? 'calibrated' : 'relative_only',
    phases: null,
  };
}

const PHASE_META = {
  eccentric: { code: 'eccentric', labelKo: '하강', color: '#38bdf8' },
  transition: { code: 'transition', labelKo: '전환', color: '#a78bfa' },
  initial_accel: { code: 'initial_accel', labelKo: '초기 가속', color: '#22c55e' },
  first_peak: { code: 'first_peak', labelKo: '속도 정점', color: '#4ade80' },
  sticking: { code: 'sticking', labelKo: '스티킹', color: '#ef4444' },
  re_accel: { code: 're_accel', labelKo: '재가속', color: '#facc15' },
  lockout: { code: 'lockout', labelKo: '락아웃', color: '#60a5fa' },
  idle: { code: 'idle', labelKo: '대기', color: '#64748b' },
};

export function analyzeStickingPoints(frames, reps, kinematics, calibration = null, exerciseId = 'deadlift', options = {}) {
  const vyMs = kinematics?.vyMs || [];
  const vyPxS = kinematics?.vyPxS || [];
  const accMs2 = kinematics?.accMs2 || [];
  const times = kinematics?.times || [];
  const hasCal = Boolean(calibration && Number.isFinite(calibration.mmPerPx) && calibration.mmPerPx > 0);
  const velSeries = hasCal ? vyMs : vyPxS;
  const exProfile = getExerciseProfile(exerciseId);
  const isUpper = exProfile.bodyRegion === 'upper';
  const bioFrames = options.biomechanics?.perFrame || null;
  const baselineRomPct = Number.isFinite(options.personalProfile?.typicalStickingRomPct)
    ? options.personalProfile.typicalStickingRomPct
    : null;

  const refX = frames.find((f) => f?.tracked)?.stabX ?? frames.find((f) => f?.tracked)?.x ?? null;
  const perFramePhase = new Array(frames.length).fill(null).map(() => ({ ...PHASE_META.idle }));

  const byRep = reps.map((rep) => {
    const cStart = rep.concentricStartFrame;
    const cEnd = rep.concentricEndFrame;
    const eStart = rep.eccentricStartFrame;
    const eEnd = rep.eccentricEndFrame;

    // Paint eccentric & transition frames even for partial reps when valid boundaries exist
    if (eStart !== null && eEnd !== null && eEnd >= eStart) {
      for (let i = Math.max(0, eStart); i <= Math.min(frames.length - 1, eEnd); i++) {
        perFramePhase[i] = { ...PHASE_META.eccentric };
      }
      if (cStart !== null && cStart > eEnd + 1) {
        for (let i = Math.max(0, eEnd + 1); i < Math.min(frames.length, cStart); i++) {
          perFramePhase[i] = { ...PHASE_META.transition };
        }
      }
    }

    if (rep.isIncomplete || cStart === null || cEnd === null || cEnd - cStart < 5) {
      return emptyStickRow(rep.repIndex, hasCal);
    }

    const ys = [];
    for (let i = cStart; i <= cEnd; i++) {
      const y = kinematics.smoothUpPx?.[i];
      if (y !== null && Number.isFinite(y)) ys.push(y);
    }
    const minY = ys.length > 0 ? Math.min(...ys) : 0;
    const maxY = ys.length > 0 ? Math.max(...ys) : 1;
    const romPx = Math.max(1, maxY - minY);
    const romPctAt = (idx) => {
      const y = kinematics.smoothUpPx?.[idx];
      if (y === null || !Number.isFinite(y)) return null;
      return Math.max(0, Math.min(100, ((y - minY) / romPx) * 100));
    };

    let winStart = cStart + Math.max(1, Math.floor((cEnd - cStart) * 0.15));
    let winEnd = cEnd - Math.max(1, Math.floor((cEnd - cStart) * 0.15));
    const romIndices = [];
    for (let i = cStart; i <= cEnd; i++) {
      const relPct = romPctAt(i);
      if (relPct !== null && relPct >= 15 && relPct <= 85) romIndices.push(i);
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
      return emptyStickRow(rep.repIndex, hasCal);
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

    // Detect local minimum AFTER initial peak within 15%-85% ROM, rejecting dips within ±2 frames of lost tracking
    let stickIdx = -1;
    let stickVel = Infinity;
    const searchFrom = firstPeakIdx >= winStart && firstPeakIdx < winEnd - 1 ? firstPeakIdx + 1 : winStart;
    for (let i = searchFrom; i <= winEnd; i++) {
      if (!frames[i]?.tracked || isNearLostFrame(frames, i, 2)) continue;
      const v = velSeries[i];
      if (v === null || v <= 0) continue;
      if (v < stickVel) {
        stickVel = v;
        stickIdx = i;
      }
    }

    // Verify genuine post-minimum rebound (exit velocity)
    let postPeak = -Infinity;
    let postPeakIdx = -1;
    if (stickIdx >= 0 && stickIdx < winEnd) {
      for (let i = stickIdx + 1; i <= Math.min(cEnd - 1, winEnd + 2); i++) {
        if (!frames[i]?.tracked) continue;
        const v = velSeries[i];
        if (v !== null && v > postPeak) {
          postPeak = v;
          postPeakIdx = i;
        }
      }
    }

    // C03: Build CONTIGUOUS low-velocity grinding runs strictly using actual frame dt
    const grindThresh = hasCal ? Math.min(0.30, repPeak * 0.45) : repPeak * 0.45;
    const runs = [];
    let currentRun = [];
    for (let i = winStart; i <= winEnd; i++) {
      const v = frames[i]?.tracked && !isNearLostFrame(frames, i, 1) ? velSeries[i] : null;
      const isLow = v !== null && v > 0 && v <= grindThresh;
      if (isLow) {
        currentRun.push(i);
      } else if (currentRun.length > 0) {
        runs.push(currentRun);
        currentRun = [];
      }
    }
    if (currentRun.length > 0) runs.push(currentRun);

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
      runningPeak > 0 &&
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

    // Sticking interval boundaries [stickingStartFrame .. stickingEndFrame]
    let stickingStartFrame = null;
    let stickingEndFrame = null;
    let stickingDurationSec = 0;
    let entryVelMs = null;
    let exitVelMs = null;
    let velDropPct = null;

    if (hasStickingPoint && stickIdx >= 0) {
      if (isDipWithRebound && firstPeakIdx >= 0 && postPeakIdx > stickIdx) {
        stickingStartFrame = firstPeakIdx;
        stickingEndFrame = postPeakIdx;
        entryVelMs = hasCal ? runningPeak : null;
        exitVelMs = hasCal ? postPeak : null;
        velDropPct = runningPeak > 0 ? Math.max(0, ((runningPeak - stickVel) / runningPeak) * 100) : null;
      } else if (hasGrindZone) {
        stickingStartFrame = longestRun[0];
        stickingEndFrame = longestRun[longestRun.length - 1];
        const preV = stickingStartFrame > cStart ? velSeries[Math.max(cStart, stickingStartFrame - 1)] : null;
        const postV = stickingEndFrame < cEnd ? velSeries[Math.min(cEnd, stickingEndFrame + 1)] : null;
        entryVelMs = hasCal && Number.isFinite(preV) ? preV : null;
        exitVelMs = hasCal && Number.isFinite(postV) ? postV : null;
        velDropPct = Number.isFinite(preV) && preV > 0 ? Math.max(0, ((preV - stickVel) / preV) * 100) : null;
      }
      if (stickingStartFrame !== null && stickingEndFrame !== null && stickingEndFrame > stickingStartFrame) {
        stickingDurationSec = Math.max(0, (times[stickingEndFrame] ?? 0) - (times[stickingStartFrame] ?? 0));
      }
    }

    const chosenFrame = hasStickingPoint && stickIdx >= 0 ? frames[stickIdx] : null;
    const nearPose = chosenFrame ? findNearestValidPose(frames, stickIdx, times) : null;
    const validNearAngles = nearPose && nearPose.lagSec <= 0.12 ? nearPose.frame.pose.angles : null;
    const stickBio = hasStickingPoint && stickIdx >= 0 && bioFrames?.[stickIdx] ? bioFrames[stickIdx] : null;
    const primaryAngVelDegS = validNearAngles && nearPose && bioFrames?.[nearPose.frameIdx]?.angVel
      ? (bioFrames[nearPose.frameIdx].angVel[isUpper ? 'elbow' : 'hip'] ?? null)
      : null;
    const primaryMomentArmCm = stickBio
      ? (isUpper ? (stickBio.shoulderMomentArmCm ?? stickBio.elbowMomentArmCm ?? null) : (stickBio.hipMomentArmCm ?? null))
      : null;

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

    // 8-phase lift breakdown (initialAccel, firstPeak, stickingEntry, sticking, reAccel, lockout, eccentric, transition)
    const maxAccIn = (f0, f1) => {
      if (!hasCal) return null;
      let mx = -Infinity;
      for (let i = Math.max(0, f0); i <= Math.min(accMs2.length - 1, f1); i++) {
        const a = accMs2[i];
        if (frames[i]?.tracked && Number.isFinite(a) && a > mx) mx = a;
      }
      return Number.isFinite(mx) ? mx : null;
    };
    const minAccIn = (f0, f1) => {
      if (!hasCal) return null;
      let mn = Infinity;
      for (let i = Math.max(0, f0); i <= Math.min(accMs2.length - 1, f1); i++) {
        const a = accMs2[i];
        if (frames[i]?.tracked && Number.isFinite(a) && a < mn) mn = a;
      }
      return Number.isFinite(mn) ? mn : null;
    };

    const accelEndFrame = firstPeakIdx >= cStart ? firstPeakIdx : Math.min(cEnd, cStart + Math.max(1, Math.round((cEnd - cStart) * 0.4)));
    let lockoutStartFrame = cEnd;
    const lockSearchFrom = hasStickingPoint && postPeakIdx > stickIdx ? postPeakIdx : accelEndFrame;
    for (let i = Math.max(cStart, lockSearchFrom); i <= cEnd; i++) {
      const rp = romPctAt(i);
      if (rp !== null && rp >= 85) {
        lockoutStartFrame = i;
        break;
      }
    }

    const phases = {
      initialAccel: {
        startFrame: cStart,
        endFrame: accelEndFrame,
        startVelMs: hasCal && Number.isFinite(vyMs[cStart]) ? vyMs[cStart] : null,
        peakAccMs2: maxAccIn(cStart, accelEndFrame),
        durationSec: Math.max(0, (times[accelEndFrame] ?? 0) - (times[cStart] ?? 0)),
        endRomPct: romPctAt(accelEndFrame),
      },
      firstPeak: firstPeakIdx >= cStart
        ? {
            frameIndex: firstPeakIdx,
            timeSec: times[firstPeakIdx] ?? null,
            velMs: hasCal && Number.isFinite(vyMs[firstPeakIdx]) ? vyMs[firstPeakIdx] : null,
            relativeRomPct: romPctAt(firstPeakIdx),
          }
        : null,
      stickingEntry: hasStickingPoint && firstPeakIdx >= cStart && stickIdx > firstPeakIdx
        ? {
            startFrame: firstPeakIdx,
            endFrame: stickIdx,
            entryVelMs: hasCal && Number.isFinite(vyMs[firstPeakIdx]) ? vyMs[firstPeakIdx] : null,
            decelMs2: minAccIn(firstPeakIdx, stickIdx),
            startRomPct: romPctAt(firstPeakIdx),
            endRomPct: romPctAt(stickIdx),
          }
        : null,
      sticking: hasStickingPoint && stickIdx >= 0
        ? {
            startFrame: stickingStartFrame,
            endFrame: stickingEndFrame,
            minFrame: stickIdx,
            minVelMs: hasCal ? stickVel : null,
            durationSec: stickingDurationSec,
            relativeRomPct,
            heightCm,
            phaseLabel,
          }
        : null,
      reAccel: hasStickingPoint && postPeakIdx > stickIdx
        ? {
            startFrame: stickIdx,
            endFrame: postPeakIdx,
            exitVelMs: hasCal && Number.isFinite(vyMs[postPeakIdx]) ? vyMs[postPeakIdx] : null,
            gainVelMs: hasCal && Number.isFinite(postPeak) && Number.isFinite(stickVel) ? Math.max(0, postPeak - stickVel) : null,
            peakAccMs2: maxAccIn(stickIdx, postPeakIdx),
            durationSec: Math.max(0, (times[postPeakIdx] ?? 0) - (times[stickIdx] ?? 0)),
          }
        : null,
      lockout: {
        startFrame: lockoutStartFrame,
        endFrame: cEnd,
        entryVelMs: hasCal && Number.isFinite(vyMs[lockoutStartFrame]) ? vyMs[lockoutStartFrame] : null,
        durationSec: Math.max(0, (times[cEnd] ?? 0) - (times[lockoutStartFrame] ?? 0)),
        startRomPct: romPctAt(lockoutStartFrame),
      },
      eccentric: eStart !== null && eEnd !== null && eEnd >= eStart
        ? {
            startFrame: eStart,
            endFrame: eEnd,
            meanVelMs: rep.meanEccentricVel ?? null,
            peakVelMs: rep.peakEccentricVel ?? null,
            durationSec: rep.eccentricDuration ?? Math.max(0, (times[eEnd] ?? 0) - (times[eStart] ?? 0)),
          }
        : null,
      transition: {
        pauseDurationSec: rep.pauseDuration ?? 0,
        isBounce: (rep.pauseDuration ?? 0) < 0.10,
      },
    };

    // Paint concentric phases in priority order
    for (let i = Math.max(0, cStart); i <= Math.min(frames.length - 1, cEnd); i++) {
      if (i <= accelEndFrame) perFramePhase[i] = { ...PHASE_META.initial_accel };
      else if (i >= lockoutStartFrame) perFramePhase[i] = { ...PHASE_META.lockout };
      else if (hasStickingPoint && postPeakIdx > stickIdx && i > stickIdx && i <= postPeakIdx) perFramePhase[i] = { ...PHASE_META.re_accel };
      else if (hasStickingPoint && stickingStartFrame !== null && stickingEndFrame !== null && i >= stickingStartFrame && i <= stickingEndFrame) perFramePhase[i] = { ...PHASE_META.sticking };
      else perFramePhase[i] = { ...PHASE_META.initial_accel };
    }
    if (firstPeakIdx >= 0 && firstPeakIdx < frames.length) {
      perFramePhase[firstPeakIdx] = { ...PHASE_META.first_peak };
    }
    if (hasStickingPoint && stickIdx >= 0 && stickIdx < frames.length) {
      perFramePhase[stickIdx] = { ...PHASE_META.sticking };
    }

    return {
      repIndex: rep.repIndex,
      hasStickingPoint,
      frameIndex: hasStickingPoint ? stickIdx : null,
      stickingStartFrame,
      stickingEndFrame,
      stickingDurationSec,
      timeSec: hasStickingPoint && stickIdx >= 0 ? (times[stickIdx] ?? null) : null,
      heightCm,
      relativeRomPct,
      entryVelMs,
      stickingVelMs: hasStickingPoint && hasCal ? stickVel : null,
      exitVelMs,
      velDropPct,
      grindingMeanVelMs: grindingVels.length > 0 ? computeMean(grindingVels) : null,
      grindingDurationSec: longestDurSec,
      grindingFrames,
      kneeDeg: validNearAngles?.knee ?? null,
      hipDeg: validNearAngles?.hip ?? null,
      trunkDeg: validNearAngles?.trunkLean ?? null,
      elbowDeg: validNearAngles?.elbow ?? null,
      shoulderDeg: validNearAngles?.shoulder ?? null,
      forearmVerticalDeg: validNearAngles?.forearmVerticalDeg ?? null,
      primaryAngVelDegS,
      primaryMomentArmCm,
      vsBaselineRomPct: relativeRomPct !== null && baselineRomPct !== null ? relativeRomPct - baselineRomPct : null,
      poseLagSec: nearPose ? nearPose.lagSec : null,
      horizontalDevCm,
      phaseLabel,
      confidence: hasCal ? 'calibrated' : 'relative_only',
      phases,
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
    perFramePhase,
    summary: {
      repsWithSticking: withStick.length,
      avgStickingRomPct: computeMean(withStick.map((r) => r.relativeRomPct)),
      avgStickingDurationSec: computeMean(withStick.map((r) => r.stickingDurationSec)),
      avgStickingMinVelMs: computeMean(withStick.map((r) => r.stickingVelMs)),
      avgGrindingVelMs: computeMean(byRep.map((r) => r.grindingMeanVelMs)),
      totalGrindingSec: byRep.reduce((s, r) => s + (r.grindingDurationSec || 0), 0),
      worstRep: withStick.length > 0
        ? withStick.reduce((a, b) => ((b.stickingDurationSec || b.grindingDurationSec || 0) > (a.stickingDurationSec || a.grindingDurationSec || 0) ? b : a), withStick[0])
        : null,
    },
  };
}
