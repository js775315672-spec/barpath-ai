/**
 * Biomechanics & Leverage Analysis Engine (D02-D03, T11).
 * - Transforms BOTH barbell coordinates AND joint coordinates into the SAME
 *   stabilized gravity coordinate frame (applying -camTotalDx/-camTotalDy and tiltDeg).
 * - Computes knee/hip angular velocities on COMPACTED valid pose samples so
 *   strided pose inference yields accurate timing lags (0ms when simultaneous).
 * - Withholds external torque estimates on unverified machines/non-load modes.
 */

import { rotatePoint, toRealWorldCm } from './calibration.js';
import { centralDifferenceVelocity, computeMean, pearsonCorrelation } from './signal.js';

const G = 9.80665;

function transformToGravityFrame(pt, frame, tiltDeg, cx, cy, stabilizationEnabled) {
  if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
  const sx = stabilizationEnabled ? pt.x - (frame.camTotalDx || 0) : pt.x;
  const sy = stabilizationEnabled ? pt.y - (frame.camTotalDy || 0) : pt.y;
  return rotatePoint(sx, sy, tiltDeg, cx, cy);
}

export function analyzeBiomechanics(frames, reps = [], calibration = null, loadKg = null, options = {}) {
  const {
    tiltDeg = 0,
    width = 640,
    height = 480,
    stabilizationEnabled = true,
    exerciseConfig = null,
  } = options;

  const canComputeTorque = Boolean(
    (!exerciseConfig || exerciseConfig.supportsLoadRecommendation) &&
    Number.isFinite(loadKg) &&
    loadKg > 0
  );
  const cx = width / 2;
  const cy = height / 2;
  const times = frames.map((f, i) => (Number.isFinite(f.time) ? f.time : i / 30));

  const perFrame = frames.map((f) => {
    const barValid = f?.tracked && Number.isFinite(f.stabX ?? f.rawX ?? f.x);
    const barPt = barValid
      ? (Number.isFinite(f.stabX) && Number.isFinite(f.stabY)
        ? { x: f.stabX, y: f.stabY }
        : transformToGravityFrame({ x: f.rawX ?? f.x, y: f.rawY ?? f.y }, f, tiltDeg, cx, cy, stabilizationEnabled))
      : null;
    const joints = f?.pose?.joints;

    if (!barPt || !joints) {
      return {
        barX: barPt?.x ?? null,
        hipMomentArmPx: null,
        kneeMomentArmPx: null,
        ankleMomentArmPx: null,
        midFootOffsetPx: null,
        hipMomentArmCm: null,
        kneeMomentArmCm: null,
        ankleMomentArmCm: null,
        midFootOffsetCm: null,
        hipExternalMomentNm: null,
        kneeExternalMomentNm: null,
        isReferenceEstimate: true,
      };
    }

    const dxPx = (joint) => {
      if (!joint || !Number.isFinite(joint.x) || !Number.isFinite(joint.y)) return null;
      const gPt = transformToGravityFrame(joint, f, tiltDeg, cx, cy, stabilizationEnabled);
      return gPt && Number.isFinite(gPt.x) ? barPt.x - gPt.x : null;
    };

    const hipPx = dxPx(joints.hip);
    const kneePx = dxPx(joints.knee);
    const anklePx = dxPx(joints.ankle);
    const midFootPx = dxPx(joints.midFoot);

    const hipCm = hipPx !== null ? toRealWorldCm(Math.abs(hipPx), calibration) : null;
    const kneeCm = kneePx !== null ? toRealWorldCm(Math.abs(kneePx), calibration) : null;
    const ankleCm = anklePx !== null ? toRealWorldCm(Math.abs(anklePx), calibration) : null;
    const midFootCm = midFootPx !== null ? toRealWorldCm(midFootPx, calibration) : null;

    const hipNm = canComputeTorque && hipCm !== null ? loadKg * G * (hipCm / 100) : null;
    const kneeNm = canComputeTorque && kneeCm !== null ? loadKg * G * (kneeCm / 100) : null;

    return {
      barX: barPt.x,
      hipMomentArmPx: hipPx !== null ? Math.abs(hipPx) : null,
      kneeMomentArmPx: kneePx !== null ? Math.abs(kneePx) : null,
      ankleMomentArmPx: anklePx !== null ? Math.abs(anklePx) : null,
      midFootOffsetPx: midFootPx,
      hipMomentArmCm: hipCm,
      kneeMomentArmCm: kneeCm,
      ankleMomentArmCm: ankleCm,
      midFootOffsetCm: midFootCm,
      hipExternalMomentNm: hipNm,
      kneeExternalMomentNm: kneeNm,
      isReferenceEstimate: true,
    };
  });

  // D02 / T11: Compute knee & hip angular velocities on COMPACTED valid pose samples
  const validPoseIndices = [];
  const validPoseTimes = [];
  const validKnee = [];
  const validHip = [];

  for (let i = 0; i < frames.length; i++) {
    const a = frames[i]?.smoothedAngles ?? frames[i]?.pose?.angles;
    if (frames[i]?.pose?.valid && a && Number.isFinite(a.knee) && Number.isFinite(a.hip)) {
      validPoseIndices.push(i);
      validPoseTimes.push(times[i]);
      validKnee.push(a.knee);
      validHip.push(a.hip);
    }
  }

  const compactKneeVel = centralDifferenceVelocity(validKnee, validPoseTimes);
  const compactHipVel = centralDifferenceVelocity(validHip, validPoseTimes);

  const kneeAngVel = new Array(frames.length).fill(null);
  const hipAngVel = new Array(frames.length).fill(null);
  for (let k = 0; k < validPoseIndices.length; k++) {
    kneeAngVel[validPoseIndices[k]] = compactKneeVel[k];
    hipAngVel[validPoseIndices[k]] = compactHipVel[k];
  }

  const byRep = reps.map((rep) => {
    const cStart = rep.concentricStartFrame ?? rep.startFrame;
    const cEnd = rep.concentricEndFrame ?? rep.endFrame;
    const hipArms = [];
    const kneeArms = [];
    const hipTorques = [];
    const trunks = [];
    const barXs = [];
    const armSeries = [];

    let peakKneeVel = -Infinity;
    let peakKneeIdx = -1;
    let peakHipVel = -Infinity;
    let peakHipIdx = -1;

    for (let i = Math.max(0, cStart); i <= Math.min(frames.length - 1, cEnd); i++) {
      const bio = perFrame[i];
      if (bio.hipMomentArmCm !== null) hipArms.push(bio.hipMomentArmCm);
      if (bio.kneeMomentArmCm !== null) kneeArms.push(bio.kneeMomentArmCm);
      if (bio.hipExternalMomentNm !== null) hipTorques.push(bio.hipExternalMomentNm);
      const t = (frames[i]?.smoothedAngles ?? frames[i]?.pose?.angles)?.trunkLean;
      if (Number.isFinite(t)) trunks.push(t);
      if (Number.isFinite(bio.barX) && bio.hipMomentArmCm !== null) {
        barXs.push(Math.abs(bio.barX - (perFrame[cStart]?.barX ?? bio.barX)));
        armSeries.push(bio.hipMomentArmCm);
      }
      if (kneeAngVel[i] !== null && kneeAngVel[i] > peakKneeVel) {
        peakKneeVel = kneeAngVel[i];
        peakKneeIdx = i;
      }
      if (hipAngVel[i] !== null && hipAngVel[i] > peakHipVel) {
        peakHipVel = hipAngVel[i];
        peakHipIdx = i;
      }
    }

    const kneeHipTimingLagMs = peakKneeIdx >= 0 && peakHipIdx >= 0
      ? (times[peakKneeIdx] - times[peakHipIdx]) * 1000
      : null;

    const trunkLeanChangeDeg = trunks.length >= 2 ? trunks[trunks.length - 1] - trunks[0] : null;
    const pathLeverageCorr = pearsonCorrelation(barXs, armSeries);

    return {
      repIndex: rep.repIndex,
      maxHipMomentArmCm: hipArms.length > 0 ? Math.max(...hipArms) : null,
      meanHipMomentArmCm: computeMean(hipArms),
      maxKneeMomentArmCm: kneeArms.length > 0 ? Math.max(...kneeArms) : null,
      maxHipExternalMomentNm: hipTorques.length > 0 ? Math.max(...hipTorques) : null,
      trunkLeanChangeDeg,
      maxTrunkLeanDeg: trunks.length > 0 ? Math.max(...trunks) : null,
      kneeHipTimingLagMs,
      pathLeverageCorr,
    };
  });

  const allHipArms = perFrame.map((b) => b.hipMomentArmCm).filter((v) => v !== null);
  const allKneeArms = perFrame.map((b) => b.kneeMomentArmCm).filter((v) => v !== null);
  const allAnkleArms = perFrame.map((b) => b.ankleMomentArmCm).filter((v) => v !== null);
  const allMidFoot = perFrame.map((b) => b.midFootOffsetCm).filter((v) => v !== null);
  const allHipNm = perFrame.map((b) => b.hipExternalMomentNm).filter((v) => v !== null);
  const allKneeNm = perFrame.map((b) => b.kneeExternalMomentNm).filter((v) => v !== null);

  return {
    perFrame,
    byRep,
    summary: {
      maxHipMomentArmCm: allHipArms.length > 0 ? Math.max(...allHipArms) : null,
      meanHipMomentArmCm: computeMean(allHipArms),
      maxKneeMomentArmCm: allKneeArms.length > 0 ? Math.max(...allKneeArms) : null,
      meanAnkleMomentArmCm: computeMean(allAnkleArms),
      meanMidFootOffsetCm: computeMean(allMidFoot),
      maxHipExternalMomentNm: allHipNm.length > 0 ? Math.max(...allHipNm) : null,
      maxKneeExternalMomentNm: allKneeNm.length > 0 ? Math.max(...allKneeNm) : null,
      avgKneeHipLagMs: computeMean(byRep.map((r) => r.kneeHipTimingLagMs)),
      isReferenceEstimate: true,
      disclaimerKo: '외부 모멘트(M = m·g·d)는 2D 중력 좌표계 기반 바벨 중량 기여분 참고 추정값이며 실제 관절 내부 부하·근장력·척추 압박력과 다릅니다.',
    },
  };
}
