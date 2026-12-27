/**
 * Unified Analysis Pipeline Orchestrator.
 * Guarantees rawFrames immutability across repeated recomputations (D01, T12).
 */

import { rotatePoint, scaleCalibrationForWidth } from './calibration.js';
import { getExerciseProfile, evaluateExerciseSpecifics } from './exerciseProfiles.js';
import {
  computePoseAngularVelocities,
  interpolateShortPoseGaps,
  smoothPoseAngles,
  summarizePoseMetrics,
  validatePoseTemporalAndBones,
} from './poseAI.js';
import { analyzeBarPath } from './barpath.js';
import { computeKinematics, computeVBTMetrics, estimateRailAxisFromTrajectory, segmentReps } from './vbt.js';
import { analyzeBiomechanics } from './biomechanics.js';
import { analyzeStickingPoints } from './stickingPoint.js';
import { filterBarbellTeleportOutliers, summarizeLostSegments, summarizeTrackerDiagnostics } from './tracker.js';
import { recommendNextSet } from './recommender.js';
import { evaluateLearningEligibility } from './personalLearning.js';
import { comparePoseToBaseline, extractRepPoseProfiles } from './poseBaseline.js';
import { computePerformanceScores } from './performanceScore.js';

const JOINT_TO_LM_IDS = {
  shoulder: [11, 12],
  elbow: [13, 14],
  wrist: [15, 16],
  hip: [23, 24],
  knee: [25, 26],
  ankle: [27, 28],
  heel: [29, 30],
  foot: [31, 32],
};

const JOINT_DEP_ANGLES = {
  shoulder: ['shoulder', 'elbow', 'upperArmDeg', 'trunkLean', 'hip'],
  elbow: ['elbow', 'shoulder', 'upperArmDeg', 'forearmVerticalDeg', 'wristAlign'],
  wrist: ['elbow', 'forearmVerticalDeg', 'wristAlign'],
  hip: ['hip', 'knee', 'trunkLean', 'shoulder'],
  knee: ['knee', 'hip', 'ankle', 'shinInclination'],
  ankle: ['ankle', 'knee', 'shinInclination'],
  foot: ['ankle'],
  heel: [],
};

function clonePose(pose) {
  if (!pose) return null;
  return {
    ...pose,
    angles: pose.angles ? { ...pose.angles } : null,
    rawAngles: pose.rawAngles ? { ...pose.rawAngles } : (pose.angles ? { ...pose.angles } : null),
    joints: pose.joints
      ? Object.fromEntries(Object.entries(pose.joints).map(([k, v]) => [k, v ? { ...v } : null]))
      : null,
    flowJoints: pose.flowJoints
      ? Object.fromEntries(Object.entries(pose.flowJoints).map(([k, v]) => [k, v ? { ...v } : null]))
      : null,
    jointStatus: pose.jointStatus ? { ...pose.jointStatus } : null,
    cameraView: pose.cameraView ? { ...pose.cameraView } : null,
    warnings: Array.isArray(pose.warnings) ? [...pose.warnings] : undefined,
    landmarks: Array.isArray(pose.landmarks) ? pose.landmarks.map((l) => (l ? { ...l } : l)) : pose.landmarks,
  };
}

function recalcOverrideAngle(a, b, c) {
  if (!a || !b || !c) return null;
  const abx = a.x - b.x; const aby = a.y - b.y;
  const cbx = c.x - b.x; const cby = c.y - b.y;
  const magA = Math.hypot(abx, aby); const magC = Math.hypot(cbx, cby);
  if (magA < 1e-5 || magC < 1e-5) return null;
  const cos = Math.max(-1, Math.min(1, (abx * cbx + aby * cby) / (magA * magC)));
  return (Math.acos(cos) * 180) / Math.PI;
}

export function runPostProcessing(rawFrames, options = {}) {
  const {
    exerciseId = 'deadlift',
    machineId = null,
    calibration = null,
    loadKg = null,
    tiltDeg = 0,
    width = 640,
    height = 480,
    manualBoundaries = null,
    manualPoseOverrides = null,
    personalProfile = null,
    stabilizationEnabled = true,
    railAxis = null,
    autoDetectRailAxis = false,
    timingQuality = 'exact',
    isDemoVideo = false,
    subjective = null,
    poseDiagnostics = null,
    trackerDiagnostics = null,
    refIdx = null,
  } = options;

  const exerciseConfig = getExerciseProfile(exerciseId);
  const cx = width / 2;
  const cy = height / 2;
  const effectiveCalibration = scaleCalibrationForWidth(calibration, width);
  let effectiveRailAxis =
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
    // Apply per-frame manual joint coordinate overrides or manual_hidden occlusions (recomputed without mutating rawFrames)
    const ov = manualPoseOverrides?.[idx];
    if (ov && clonedPose) {
      if (!clonedPose.joints) clonedPose.joints = {};
      if (!clonedPose.jointStatus) clonedPose.jointStatus = {};
      if (!clonedPose.angles) clonedPose.angles = {};
      let hadManualPoint = false;
      for (const [jKey, pt] of Object.entries(ov)) {
        if (pt && pt.hidden === true) {
          clonedPose.joints[jKey] = null;
          clonedPose.jointStatus[jKey] = 'manual_hidden';
          if (clonedPose.flowJoints) delete clonedPose.flowJoints[jKey];
          const lmPair = JOINT_TO_LM_IDS[jKey];
          if (lmPair && Array.isArray(clonedPose.landmarks)) {
            const lmIdx = clonedPose.side === 'right' ? lmPair[1] : lmPair[0];
            if (clonedPose.landmarks[lmIdx]) {
              clonedPose.landmarks[lmIdx].occluded = true;
            }
          }
          for (const ak of (JOINT_DEP_ANGLES[jKey] || [])) {
            clonedPose.angles[ak] = null;
          }
        } else if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
          clonedPose.joints[jKey] = { x: pt.x, y: pt.y, visibility: 1, presence: 1, manual: true };
          clonedPose.jointStatus[jKey] = 'observed';
          hadManualPoint = true;
        }
      }
      const j = clonedPose.joints;
      if (clonedPose.jointStatus.elbow !== 'manual_hidden' && clonedPose.jointStatus.shoulder !== 'manual_hidden' && clonedPose.jointStatus.wrist !== 'manual_hidden' && j.shoulder && j.elbow && j.wrist) {
        clonedPose.angles.elbow = recalcOverrideAngle(j.shoulder, j.elbow, j.wrist);
      }
      if (clonedPose.jointStatus.shoulder !== 'manual_hidden' && clonedPose.jointStatus.elbow !== 'manual_hidden' && clonedPose.jointStatus.hip !== 'manual_hidden' && j.elbow && j.shoulder && j.hip) {
        clonedPose.angles.shoulder = recalcOverrideAngle(j.elbow, j.shoulder, j.hip);
      }
      if (clonedPose.jointStatus.knee !== 'manual_hidden' && clonedPose.jointStatus.hip !== 'manual_hidden' && clonedPose.jointStatus.ankle !== 'manual_hidden' && j.hip && j.knee && j.ankle) {
        clonedPose.angles.knee = recalcOverrideAngle(j.hip, j.knee, j.ankle);
      }
      if (clonedPose.jointStatus.hip !== 'manual_hidden' && clonedPose.jointStatus.shoulder !== 'manual_hidden' && clonedPose.jointStatus.knee !== 'manual_hidden' && j.shoulder && j.hip && j.knee) {
        clonedPose.angles.hip = recalcOverrideAngle(j.shoulder, j.hip, j.knee);
      }
      clonedPose.rawAngles = { ...clonedPose.angles };
      if (hadManualPoint) {
        clonedPose.valid = true;
        clonedPose.poseStatus = 'valid';
      }
    }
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

  // Post-tracking anti-teleport filter: demote physically impossible jumps & off-corridor hijacks before rail/VBT/barpath math
  const teleportFilter = filterBarbellTeleportOutliers(frames, width, height, {
    refIdx,
    maxHorizontalFromAnchorPx: width * (exerciseConfig.requiresRailAxis ? 0.50 : 0.28),
  });

  // Auto-detect linear rail axis via PCA when machine lift lacks manual railAxis
  let railAxisAutoDetected = false;
  if (autoDetectRailAxis && exerciseConfig.requiresRailAxis && !effectiveRailAxis) {
    const autoAxis = estimateRailAxisFromTrajectory(frames);
    if (autoAxis) {
      effectiveRailAxis = autoAxis;
      railAxisAutoDetected = true;
    }
  }

  // Bone-length, anatomical distraction guards, teleport jump & bilateral L/R swap sanity check on cloned frames
  const poseSanity = validatePoseTemporalAndBones(frames, width, height, { bodyRegion: exerciseConfig.bodyRegion });
  // Interpolate ONLY short skipped/missing gaps bracketed by valid poses on the same side
  const poseInterp = interpolateShortPoseGaps(frames, width, height);
  const frameTimes = frames.map((f, idx) => (Number.isFinite(f.time) ? f.time : idx / 24));

  // Compute smoothed angles into separate array WITHOUT modifying raw pose.angles
  const smoothedArr = smoothPoseAngles(frames, frameTimes);
  for (let i = 0; i < frames.length; i++) {
    frames[i].smoothedAngles = smoothedArr[i];
    if (frames[i].pose && smoothedArr[i]) {
      frames[i].pose.angles = smoothedArr[i];
    }
  }
  // PTS-gated angular velocities (deg/s) for phase-aware ROM comparison
  computePoseAngularVelocities(frames);

  const poseSummary = summarizePoseMetrics(frames);
  poseSummary.rejectedBoneSpikes = poseSanity.rejectedBoneSpikes;
  poseSummary.rejectedJumps = poseSanity.rejectedJumps;
  poseSummary.rejectedSideSwaps = poseSanity.rejectedSideSwaps || 0;
  poseSummary.interpolatedPoseFrames = poseInterp.interpolatedFrames;

  const lostSummary = summarizeLostSegments(frames);
  const baseDiag = trackerDiagnostics ? { ...trackerDiagnostics } : summarizeTrackerDiagnostics(frames);
  const resolvedTrackerDiag = {
    ...baseDiag,
    failureStages: {
      ...(baseDiag.failureStages || {}),
      teleport_rejected: Math.max(baseDiag.failureStages?.teleport_rejected || 0, teleportFilter.rejectedCount),
    },
    teleportRejectedFrames: teleportFilter.rejectedCount,
  };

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
  barpath.teleportRejectedFrames = teleportFilter.rejectedCount;

  const biomechanics = analyzeBiomechanics(frames, vbt.reps, effectiveCalibration, loadKg, {
    tiltDeg,
    width,
    height,
    stabilizationEnabled,
    exerciseConfig,
  });

  const sticking = analyzeStickingPoints(frames, vbt.reps, vbt.kinematics, effectiveCalibration, exerciseId, {
    biomechanics,
    personalProfile,
  });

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
    frames[i].liftPhase = sticking.perFramePhase?.[i] || null;
    frames[i].bio = biomechanics.perFrame[i];
  }

  const repPoseProfiles = extractRepPoseProfiles(frames, vbt.reps, vbt.kinematics, exerciseConfig);
  const poseComparison = comparePoseToBaseline(repPoseProfiles, personalProfile?.poseBaseline || null, exerciseConfig);

  const partialAnalysis = {
    exerciseId,
    machineId: typeof machineId === 'string' && machineId.trim() ? machineId.trim() : null,
    exerciseConfig,
    loadKg,
    calibration: effectiveCalibration,
    tiltDeg,
    stabilizationEnabled,
    railAxis: effectiveRailAxis,
    railAxisAutoDetected,
    timingQuality,
    isDemoVideo,
    width,
    height,
    frames,
    lostSummary,
    poseSummary,
    poseDiagnostics,
    trackerDiagnostics: resolvedTrackerDiag,
    vbt,
    barpath,
    biomechanics,
    sticking,
    exerciseEval,
    repPoseProfiles,
    poseComparison,
    analyzedAt: new Date().toISOString(),
  };

  partialAnalysis.performanceScores = computePerformanceScores(partialAnalysis, personalProfile);
  partialAnalysis.learningEligibility = evaluateLearningEligibility(partialAnalysis);
  partialAnalysis.recommendation = recommendNextSet(partialAnalysis, personalProfile, exerciseConfig, subjective);
  return partialAnalysis;
}
