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
    const joints = f?.pose?.valid ? f?.pose?.joints : null;

    if (!barPt || !joints) {
      return {
        barX: barPt?.x ?? null,
        hipMomentArmPx: null,
        kneeMomentArmPx: null,
        ankleMomentArmPx: null,
        shoulderMomentArmPx: null,
        elbowMomentArmPx: null,
        midFootOffsetPx: null,
        hipMomentArmCm: null,
        kneeMomentArmCm: null,
        ankleMomentArmCm: null,
        shoulderMomentArmCm: null,
        elbowMomentArmCm: null,
        midFootOffsetCm: null,
        hipExternalMomentNm: null,
        kneeExternalMomentNm: null,
        shoulderExternalMomentNm: null,
        elbowExternalMomentNm: null,
        angVel: { elbow: null, shoulder: null, knee: null, hip: null },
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
    const shoulderPx = dxPx(joints.shoulder);
    const elbowPx = dxPx(joints.elbow);
    const midFootPx = dxPx(joints.midFoot);

    const hipCm = hipPx !== null ? toRealWorldCm(Math.abs(hipPx), calibration) : null;
    const kneeCm = kneePx !== null ? toRealWorldCm(Math.abs(kneePx), calibration) : null;
    const ankleCm = anklePx !== null ? toRealWorldCm(Math.abs(anklePx), calibration) : null;
    const shoulderCm = shoulderPx !== null ? toRealWorldCm(Math.abs(shoulderPx), calibration) : null;
    const elbowCm = elbowPx !== null ? toRealWorldCm(Math.abs(elbowPx), calibration) : null;
    const midFootCm = midFootPx !== null ? toRealWorldCm(midFootPx, calibration) : null;

    const hipNm = canComputeTorque && hipCm !== null ? loadKg * G * (hipCm / 100) : null;
    const kneeNm = canComputeTorque && kneeCm !== null ? loadKg * G * (kneeCm / 100) : null;
    const shoulderNm = canComputeTorque && shoulderCm !== null ? loadKg * G * (shoulderCm / 100) : null;
    const elbowNm = canComputeTorque && elbowCm !== null ? loadKg * G * (elbowCm / 100) : null;

    return {
      barX: barPt.x,
      hipMomentArmPx: hipPx !== null ? Math.abs(hipPx) : null,
      kneeMomentArmPx: kneePx !== null ? Math.abs(kneePx) : null,
      ankleMomentArmPx: anklePx !== null ? Math.abs(anklePx) : null,
      shoulderMomentArmPx: shoulderPx !== null ? Math.abs(shoulderPx) : null,
      elbowMomentArmPx: elbowPx !== null ? Math.abs(elbowPx) : null,
      midFootOffsetPx: midFootPx,
      hipMomentArmCm: hipCm,
      kneeMomentArmCm: kneeCm,
      ankleMomentArmCm: ankleCm,
      shoulderMomentArmCm: shoulderCm,
      elbowMomentArmCm: elbowCm,
      midFootOffsetCm: midFootCm,
      hipExternalMomentNm: hipNm,
      kneeExternalMomentNm: kneeNm,
      shoulderExternalMomentNm: shoulderNm,
      elbowExternalMomentNm: elbowNm,
      angVel: { elbow: null, shoulder: null, knee: null, hip: null },
      isReferenceEstimate: true,
    };
  });

  // Compacted angular velocities for knee, hip, elbow, shoulder (D02 / T11)
  const buildCompactedVel = (key) => {
    const idxs = [];
    const ts = [];
    const vals = [];
    for (let i = 0; i < frames.length; i++) {
      const a = frames[i]?.smoothedAngles ?? frames[i]?.pose?.angles;
      if (frames[i]?.pose?.valid && a && Number.isFinite(a[key])) {
        idxs.push(i);
        ts.push(times[i]);
        vals.push(a[key]);
      }
    }
    const cVel = centralDifferenceVelocity(vals, ts);
    const out = new Array(frames.length).fill(null);
    for (let k = 0; k < idxs.length; k++) {
      out[idxs[k]] = cVel[k];
      if (perFrame[idxs[k]]?.angVel) {
        perFrame[idxs[k]].angVel[key] = cVel[k];
      }
    }
    return out;
  };

  const kneeAngVel = buildCompactedVel('knee');
  const hipAngVel = buildCompactedVel('hip');
  const elbowAngVel = buildCompactedVel('elbow');
  buildCompactedVel('shoulder');

  const isBench = exerciseConfig?.id === 'bench';
  const touchXs = [];
  const lockoutXs = [];
  const benchRepDetails = [];

  const byRep = reps.map((rep) => {
    const cStart = rep.concentricStartFrame ?? rep.startFrame;
    const cEnd = rep.concentricEndFrame ?? rep.endFrame;
    const hipArms = [];
    const kneeArms = [];
    const shoulderArms = [];
    const elbowArms = [];
    const hipTorques = [];
    const shoulderTorques = [];
    const trunks = [];
    const forearms = [];
    const elbowVels = [];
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
      if (bio.shoulderMomentArmCm !== null) shoulderArms.push(bio.shoulderMomentArmCm);
      if (bio.elbowMomentArmCm !== null) elbowArms.push(bio.elbowMomentArmCm);
      if (bio.hipExternalMomentNm !== null) hipTorques.push(bio.hipExternalMomentNm);
      if (bio.shoulderExternalMomentNm !== null) shoulderTorques.push(bio.shoulderExternalMomentNm);
      const ang = frames[i]?.smoothedAngles ?? frames[i]?.pose?.angles;
      if (Number.isFinite(ang?.trunkLean)) trunks.push(ang.trunkLean);
      if (Number.isFinite(ang?.forearmVerticalDeg)) forearms.push(ang.forearmVerticalDeg);
      if (Number.isFinite(elbowAngVel[i])) elbowVels.push(elbowAngVel[i]);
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

    if (isBench && cEnd > cStart) {
      const touchPt = frames[cStart]?.tracked ? (frames[cStart].stabX ?? frames[cStart].x) : null;
      const lockPt = frames[cEnd]?.tracked ? (frames[cEnd].stabX ?? frames[cEnd].x) : null;
      if (Number.isFinite(touchPt)) touchXs.push(touchPt);
      if (Number.isFinite(lockPt)) lockoutXs.push(lockPt);

      const span = Math.max(1, cEnd - cStart);
      const sliceVel = (f0, f1) => {
        const vs = [];
        for (let k = f0; k <= f1; k++) {
          if (frames[k]?.tracked && Number.isFinite(frames[k].vyMs)) vs.push(frames[k].vyMs);
        }
        return computeMean(vs);
      };
      const initEnd = Math.min(cEnd, cStart + Math.max(1, Math.round(span * 0.30)));
      const midStart = initEnd;
      const midEnd = Math.min(cEnd, cStart + Math.max(2, Math.round(span * 0.72)));
      const lockStart = midEnd;
      const pauseSec = Number.isFinite(rep.pauseDuration) ? rep.pauseDuration : 0;
      benchRepDetails.push({
        repIndex: rep.repIndex,
        initialDriveVelMs: sliceVel(cStart, initEnd),
        midVelMs: sliceVel(midStart, midEnd),
        preLockoutVelMs: sliceVel(lockStart, cEnd),
        pauseDurationSec: pauseSec,
        isTouchAndGoBounce: pauseSec < 0.10,
      });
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
      maxShoulderMomentArmCm: shoulderArms.length > 0 ? Math.max(...shoulderArms) : null,
      maxElbowMomentArmCm: elbowArms.length > 0 ? Math.max(...elbowArms) : null,
      maxHipExternalMomentNm: hipTorques.length > 0 ? Math.max(...hipTorques) : null,
      maxShoulderExternalMomentNm: shoulderTorques.length > 0 ? Math.max(...shoulderTorques) : null,
      avgForearmVerticalDeg: computeMean(forearms),
      peakElbowAngVelDegS: elbowVels.length > 0 ? Math.max(...elbowVels.map(Math.abs)) : null,
      trunkLeanChangeDeg,
      maxTrunkLeanDeg: trunks.length > 0 ? Math.max(...trunks) : null,
      kneeHipTimingLagMs,
      pathLeverageCorr,
    };
  });

  const allHipArms = perFrame.map((b) => b.hipMomentArmCm).filter((v) => v !== null);
  const allKneeArms = perFrame.map((b) => b.kneeMomentArmCm).filter((v) => v !== null);
  const allAnkleArms = perFrame.map((b) => b.ankleMomentArmCm).filter((v) => v !== null);
  const allShoulderArms = perFrame.map((b) => b.shoulderMomentArmCm).filter((v) => v !== null);
  const allElbowArms = perFrame.map((b) => b.elbowMomentArmCm).filter((v) => v !== null);
  const allMidFoot = perFrame.map((b) => b.midFootOffsetCm).filter((v) => v !== null);
  const allHipNm = perFrame.map((b) => b.hipExternalMomentNm).filter((v) => v !== null);
  const allKneeNm = perFrame.map((b) => b.kneeExternalMomentNm).filter((v) => v !== null);
  const allShoulderNm = perFrame.map((b) => b.shoulderExternalMomentNm).filter((v) => v !== null);
  const allElbowNm = perFrame.map((b) => b.elbowExternalMomentNm).filter((v) => v !== null);
  const allForearmDeg = frames
    .filter((f) => f?.pose?.valid)
    .map((f) => (f.smoothedAngles ?? f.pose.angles)?.forearmVerticalDeg)
    .filter((v) => Number.isFinite(v));

  let benchAnalysis = null;
  if (isBench && benchRepDetails.length > 0) {
    const spreadCm = (arr) => {
      if (arr.length < 2) return null;
      const spanPx = Math.max(...arr) - Math.min(...arr);
      return toRealWorldCm(spanPx, calibration);
    };
    benchAnalysis = {
      touchSpreadCm: spreadCm(touchXs),
      lockoutSpreadCm: spreadCm(lockoutXs),
      avgInitialDriveVelMs: computeMean(benchRepDetails.map((r) => r.initialDriveVelMs)),
      avgMidVelMs: computeMean(benchRepDetails.map((r) => r.midVelMs)),
      avgPreLockoutVelMs: computeMean(benchRepDetails.map((r) => r.preLockoutVelMs)),
      avgPauseDurationSec: computeMean(benchRepDetails.map((r) => r.pauseDurationSec)),
      bounceRepCount: benchRepDetails.filter((r) => r.isTouchAndGoBounce).length,
      byRep: benchRepDetails,
    };
  }

  return {
    perFrame,
    byRep,
    summary: {
      maxHipMomentArmCm: allHipArms.length > 0 ? Math.max(...allHipArms) : null,
      meanHipMomentArmCm: computeMean(allHipArms),
      maxKneeMomentArmCm: allKneeArms.length > 0 ? Math.max(...allKneeArms) : null,
      meanAnkleMomentArmCm: computeMean(allAnkleArms),
      maxShoulderMomentArmCm: allShoulderArms.length > 0 ? Math.max(...allShoulderArms) : null,
      maxElbowMomentArmCm: allElbowArms.length > 0 ? Math.max(...allElbowArms) : null,
      meanMidFootOffsetCm: computeMean(allMidFoot),
      maxHipExternalMomentNm: allHipNm.length > 0 ? Math.max(...allHipNm) : null,
      maxKneeExternalMomentNm: allKneeNm.length > 0 ? Math.max(...allKneeNm) : null,
      maxShoulderExternalMomentNm: allShoulderNm.length > 0 ? Math.max(...allShoulderNm) : null,
      maxElbowExternalMomentNm: allElbowNm.length > 0 ? Math.max(...allElbowNm) : null,
      avgForearmVerticalDeg: computeMean(allForearmDeg),
      avgKneeHipLagMs: computeMean(byRep.map((r) => r.kneeHipTimingLagMs)),
      benchAnalysis,
      isReferenceEstimate: true,
      disclaimerKo: '외부 모멘트(M = m·g·d)는 2D 중력 좌표계 기반 바벨 중량 기여분 참고 추정값이며 실제 3D 관절 토크·근장력·근활성도와 다릅니다.',
    },
  };
}
