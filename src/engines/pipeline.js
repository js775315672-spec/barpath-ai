/**
 * Unified Analysis Pipeline Orchestrator.
 * Guarantees rawFrames immutability across repeated recomputations (D01, T12).
 */

import { rotatePoint, scaleCalibrationForWidth } from './calibration.js';
import { getExerciseProfile, evaluateExerciseSpecifics } from './exerciseProfiles.js';
import { smoothPoseAngles, summarizePoseMetrics } from './poseAI.js';
import { analyzeBarPath } from './barpath.js';
import { computeKinematics, computeVBTMetrics, segmentReps } from './vbt.js';
import { analyzeBiomechanics } from './biomechanics.js';
import { analyzeStickingPoints } from './stickingPoint.js';
import { summarizeLostSegments } from './tracker.js';
import { recommendNextSet } from './recommender.js';

function clonePose(pose) {
  if (!pose) return null;
  return {
    ...pose,
    angles: pose.angles ? { ...pose.angles } : null,
    rawAngles: pose.rawAngles ? { ...pose.rawAngles } : (pose.angles ? { ...pose.angles } : null),
    joints: pose.joints ? { ...pose.joints } : null,
  };
}

export function runPostProcessing(rawFrames, options = {}) {
  const {
    exerciseId = 'deadlift',
    calibration = null,
    loadKg = null,
    tiltDeg = 0,
    width = 640,
    height = 480,
    manualBoundaries = null,
    personalProfile = null,
    stabilizationEnabled = true,
    railAxis = null,
    timingQuality = 'exact',
    isDemoVideo = false,
    subjective = null,
  } = options;

  const exerciseConfig = getExerciseProfile(exerciseId);
  const cx = width / 2;
  const cy = height / 2;
  const effectiveCalibration = scaleCalibrationForWidth(calibration, width);
  const effectiveRailAxis =
    railAxis?.pA && railAxis?.pB
      ? {
          pA: {
            x: Number.isFinite(railAxis.pA.u) ? railAxis.pA.u * width : railAxis.pA.x,
            y: Number.isFinite(railAxis.pA.v) ? railAxis.pA.v * height : railAxis.pA.y,
          },
          pB: {
            x: Number.isFinite(railAxis.pB.u) ? railAxis.pB.u * width : railAxis.pB.x,
            y: Number.isFinite(railAxis.pB.v) ? railAxis.pB.v * height : railAxis.pB.y,
          },
        }
      : railAxis;

  // Deep-clone pose & angles so rawFrames stays 100% immutable across runs (D01 / T12)
  const frames = rawFrames.map((f, idx) => {
    const clonedPose = clonePose(f.pose);
    const base = { ...f, frameIdx: idx, pose: clonedPose };
    if (!f.tracked || !Number.isFinite(f.rawX) || !Number.isFinite(f.rawY)) {
      return { ...base, x: null, y: null, stabX: null, stabY: null, tracked: false };
    }
    const sx = stabilizationEnabled ? f.rawX - (f.camTotalDx || 0) : f.rawX;
    const sy = stabilizationEnabled ? f.rawY - (f.camTotalDy || 0) : f.rawY;
    const rot = rotatePoint(sx, sy, tiltDeg, cx, cy);
    return {
      ...base,
      x: f.rawX,
      y: f.rawY,
      stabX: rot.x,
      stabY: rot.y,
      tracked: true,
    };
  });

  // Compute smoothed angles into separate array WITHOUT modifying raw pose.angles
  const smoothedArr = smoothPoseAngles(frames);
  for (let i = 0; i < frames.length; i++) {
    frames[i].smoothedAngles = smoothedArr[i];
    if (frames[i].pose && smoothedArr[i]) {
      frames[i].pose.angles = smoothedArr[i];
    }
  }
  const poseSummary = summarizePoseMetrics(frames);

  const lostSummary = summarizeLostSegments(frames);

  const kinematics = computeKinematics(frames, effectiveCalibration, { railAxis: effectiveRailAxis });

  const rawReps = segmentReps(frames, exerciseConfig, kinematics, manualBoundaries, { railAxis: effectiveRailAxis });

  const vbt = computeVBTMetrics(
    frames,
    rawReps,
    effectiveCalibration,
    loadKg,
    exerciseConfig,
    personalProfile,
    { kinematics, railAxis: effectiveRailAxis }
  );

  const barpath = analyzeBarPath(frames, vbt.reps, effectiveCalibration, { railAxis: effectiveRailAxis });

  const biomechanics = analyzeBiomechanics(frames, vbt.reps, effectiveCalibration, loadKg, {
    tiltDeg,
    width,
    height,
    stabilizationEnabled,
    exerciseConfig,
  });

  const sticking = analyzeStickingPoints(frames, vbt.reps, vbt.kinematics, effectiveCalibration, exerciseId);

  const exerciseEval = evaluateExerciseSpecifics(
    exerciseId,
    frames,
    vbt.reps,
    poseSummary,
    biomechanics.summary,
    effectiveCalibration,
    { railAxis: effectiveRailAxis }
  );

  for (let i = 0; i < frames.length; i++) {
    frames[i].vyMs = vbt.kinematics.vyMs[i];
    frames[i].vyPxS = vbt.kinematics.vyPxS[i];
    frames[i].vSpeedMs = vbt.kinematics.vSpeedMs[i];
    frames[i].accMs2 = vbt.kinematics.accMs2[i];
    frames[i].heightCm = vbt.kinematics.heightCm[i];
    frames[i].isGrinding = sticking.allGrindingFrameSet.has(i);
    frames[i].bio = biomechanics.perFrame[i];
  }

  const partialAnalysis = {
    exerciseId,
    exerciseConfig,
    loadKg,
    calibration: effectiveCalibration,
    tiltDeg,
    stabilizationEnabled,
    railAxis: effectiveRailAxis,
    timingQuality,
    isDemoVideo,
    width,
    height,
    frames,
    lostSummary,
    poseSummary,
    vbt,
    barpath,
    biomechanics,
    sticking,
    exerciseEval,
    analyzedAt: new Date().toISOString(),
  };

  partialAnalysis.recommendation = recommendNextSet(partialAnalysis, personalProfile, exerciseConfig, subjective);
  return partialAnalysis;
}
