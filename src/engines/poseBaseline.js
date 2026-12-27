/**
 * Personal Pose Baseline & Same-ROM Posture Comparison Engine.
 * - Compares actual posture at identical relative ROM checkpoints (0, 25, 50, 75, 100%)
 *   against the user's OWN past successful reps (never enforces one universal ideal form).
 * - Falls back cleanly to rep 1 of the current set when no prior history exists (>= 2 reps).
 * - Normalizes joint positions by torso length so the reference skeleton projects onto live frames.
 * - Explicitly discloses 2D single-view limitations.
 */

import { computeMean } from './signal.js';

export const ROM_CHECKPOINTS = [0, 25, 50, 75, 100];

const ANGLE_KEYS = ['hip', 'knee', 'ankle', 'trunkLean', 'elbow', 'shoulder', 'forearmVerticalDeg'];
const JOINT_KEYS = ['shoulder', 'elbow', 'wrist', 'hip', 'knee', 'ankle'];
const DISCLAIMER_KO =
  '단일 측면 2D 영상 기반 개인 기준 대비 추정값이며, 개인 신체 분절 비율에 따라 효율적 자세가 다릅니다. 실제 3D 관절 내부 부하·근활성도와 다릅니다.';

function normalizeJointsForTorso(joints, anchorKey) {
  if (!joints) return null;
  const anchor = joints[anchorKey] || joints.hip || joints.shoulder;
  if (!anchor || !Number.isFinite(anchor.x) || !Number.isFinite(anchor.y)) return null;
  const sh = joints.shoulder;
  const hp = joints.hip;
  const rawTorso = sh && hp && Number.isFinite(sh.x) && Number.isFinite(hp.x)
    ? Math.hypot(sh.x - hp.x, sh.y - hp.y)
    : NaN;
  const torsoLen = Number.isFinite(rawTorso) && rawTorso >= 16 ? rawTorso : null;
  if (!torsoLen) return null;

  const out = {};
  for (const k of JOINT_KEYS) {
    const pt = joints[k];
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      out[k] = {
        nx: Math.round(((pt.x - anchor.x) / torsoLen) * 1000) / 1000,
        ny: Math.round(((pt.y - anchor.y) / torsoLen) * 1000) / 1000,
      };
    }
  }
  return Object.keys(out).length >= 2 ? out : null;
}

/**
 * Extracts per-rep posture checkpoints at 0, 25, 50, 75, 100% concentric ROM.
 */
export function extractRepPoseProfiles(frames, reps = [], kinematics = null, exerciseConfig = null) {
  const isUpper = exerciseConfig?.bodyRegion === 'upper';
  const anchorKey = isUpper ? 'shoulder' : 'hip';
  const smoothUp = kinematics?.smoothUpPx || [];
  const profiles = [];

  for (const rep of reps) {
    if (rep?.isIncomplete) continue;
    const cStart = rep.concentricStartFrame;
    const cEnd = rep.concentricEndFrame;
    if (cStart === null || cEnd === null || cEnd - cStart < 2) continue;

    // Collect valid pose frames inside this rep's concentric window
    const validIdx = [];
    for (let i = Math.max(0, cStart); i <= Math.min(frames.length - 1, cEnd); i++) {
      if (frames[i]?.pose?.valid && frames[i]?.pose?.angles) validIdx.push(i);
    }
    if (validIdx.length < 2) continue;

    const ys = [];
    for (let i = cStart; i <= cEnd; i++) {
      const y = smoothUp[i];
      if (Number.isFinite(y)) ys.push(y);
    }
    const minY = ys.length > 0 ? Math.min(...ys) : 0;
    const maxY = ys.length > 0 ? Math.max(...ys) : 1;
    const romPx = Math.max(1, maxY - minY);

    const checkpoints = {};
    for (const pct of ROM_CHECKPOINTS) {
      let bestIdx = -1;
      let bestScore = Infinity;
      for (const fi of validIdx) {
        const y = smoothUp[fi];
        const relPct = Number.isFinite(y)
          ? Math.max(0, Math.min(100, ((y - minY) / romPx) * 100))
          : ((fi - cStart) / Math.max(1, cEnd - cStart)) * 100;
        const diff = Math.abs(relPct - pct);
        if (diff < bestScore) {
          bestScore = diff;
          bestIdx = fi;
        }
      }
      if (bestIdx >= 0 && bestScore <= 22) {
        const f = frames[bestIdx];
        const angSrc = f.smoothedAngles ?? f.pose.angles;
        const angles = {};
        for (const k of ANGLE_KEYS) {
          if (Number.isFinite(angSrc?.[k])) {
            angles[k] = Math.round(angSrc[k] * 10) / 10;
          }
        }
        checkpoints[pct] = {
          romPct: pct,
          frameIdx: bestIdx,
          timeSec: Number.isFinite(f.time) ? f.time : null,
          angles,
          normJoints: normalizeJointsForTorso(f.pose.joints, anchorKey),
        };
      }
    }

    if (Object.keys(checkpoints).length >= 2) {
      profiles.push({
        repIndex: rep.repIndex,
        anchorKey,
        checkpoints,
      });
    }
  }

  return profiles;
}

/**
 * Aggregates personal baseline posture across eligible active sessions for one exercise.
 */
export function buildPersonalPoseBaseline(sessions = [], exerciseId, options = {}) {
  const excludeId = options.excludeSessionId || null;
  const relevant = sessions.filter(
    (s) =>
      !s.isDemo &&
      s.learningEligible !== false &&
      (!excludeId || s.id !== excludeId) &&
      s.exerciseId === exerciseId &&
      s.tier !== 'archive' &&
      s.poseProfile?.checkpoints
  );
  if (relevant.length === 0) return null;

  const checkpoints = {};
  for (const pct of ROM_CHECKPOINTS) {
    const angleBuckets = {};
    const jointBuckets = {};
    for (const s of relevant) {
      const cp = s.poseProfile.checkpoints[pct] ?? s.poseProfile.checkpoints[String(pct)];
      if (!cp) continue;
      for (const k of ANGLE_KEYS) {
        if (Number.isFinite(cp.angles?.[k])) {
          if (!angleBuckets[k]) angleBuckets[k] = [];
          angleBuckets[k].push(cp.angles[k]);
        }
      }
      if (cp.normJoints) {
        for (const jk of JOINT_KEYS) {
          const jv = cp.normJoints[jk];
          if (jv && Number.isFinite(jv.nx) && Number.isFinite(jv.ny)) {
            if (!jointBuckets[jk]) jointBuckets[jk] = { xs: [], ys: [] };
            jointBuckets[jk].xs.push(jv.nx);
            jointBuckets[jk].ys.push(jv.ny);
          }
        }
      }
    }
    const angles = {};
    for (const [k, vs] of Object.entries(angleBuckets)) {
      const m = computeMean(vs);
      if (Number.isFinite(m)) angles[k] = Math.round(m * 10) / 10;
    }
    const normJoints = {};
    for (const [jk, b] of Object.entries(jointBuckets)) {
      const mx = computeMean(b.xs);
      const my = computeMean(b.ys);
      if (Number.isFinite(mx) && Number.isFinite(my)) {
        normJoints[jk] = { nx: Math.round(mx * 1000) / 1000, ny: Math.round(my * 1000) / 1000 };
      }
    }
    if (Object.keys(angles).length > 0 || Object.keys(normJoints).length > 0) {
      checkpoints[pct] = {
        romPct: pct,
        angles,
        normJoints: Object.keys(normJoints).length >= 2 ? normJoints : null,
      };
    }
  }

  if (Object.keys(checkpoints).length < 2) return null;
  return {
    source: 'personal_history',
    sessionCount: relevant.length,
    anchorKey: relevant[0].poseProfile.anchorKey || 'hip',
    checkpoints,
  };
}

const JOINT_LABELS_KO = {
  hip: '고관절',
  knee: '무릎',
  ankle: '발목',
  trunkLean: '몸통 기울기',
  elbow: '팔꿈치',
  shoulder: '어깨',
  forearmVerticalDeg: '전완 수직오차',
};

/**
 * Compares the current set's posture checkpoints against personal history (or intra-set rep 1 fallback).
 */
export function comparePoseToBaseline(currentProfiles = [], personalBaseline = null, exerciseConfig = null) {
  const isUpper = exerciseConfig?.bodyRegion === 'upper';
  const compareKeys = isUpper
    ? ['elbow', 'shoulder', 'forearmVerticalDeg', 'trunkLean']
    : ['hip', 'knee', 'ankle', 'trunkLean'];

  if (!Array.isArray(currentProfiles) || currentProfiles.length === 0) {
    return {
      available: false,
      source: null,
      reasonKo: '유효한 관절 AI 자세 체크포인트가 부족합니다.',
      disclaimerKo: DISCLAIMER_KO,
    };
  }

  let baseline = null;
  let source = null;
  let actualProfile = null;
  let actualLabelKo = '';
  let baselineLabelKo = '';

  if (personalBaseline?.checkpoints && Object.keys(personalBaseline.checkpoints).length >= 2) {
    baseline = personalBaseline;
    source = 'personal_history';
    baselineLabelKo = `과거 성공 기록 (${personalBaseline.sessionCount}세션 평균)`;
    actualProfile = currentProfiles[currentProfiles.length - 1];
    actualLabelKo = `현재 세트 (${actualProfile.repIndex}회)`;
  } else if (currentProfiles.length >= 2) {
    baseline = {
      source: 'intra_set_first_rep',
      sessionCount: 1,
      anchorKey: currentProfiles[0].anchorKey,
      checkpoints: currentProfiles[0].checkpoints,
    };
    source = 'intra_set_first_rep';
    baselineLabelKo = `현재 세트 첫 반복 (${currentProfiles[0].repIndex}회)`;
    actualProfile = currentProfiles[currentProfiles.length - 1];
    actualLabelKo = `현재 세트 마지막 반복 (${actualProfile.repIndex}회)`;
  } else {
    return {
      available: false,
      source: null,
      reasonKo: '기준 비교를 위해 과거 기록 또는 현재 세트 내 2회 이상의 유효 반복 관절 데이터가 필요합니다.',
      disclaimerKo: DISCLAIMER_KO,
    };
  }

  const rows = [];
  const absDeltas = [];
  let maxDrift = null;

  for (const pct of ROM_CHECKPOINTS) {
    const bCp = baseline.checkpoints[pct] ?? baseline.checkpoints[String(pct)];
    const aCp = actualProfile.checkpoints[pct] ?? actualProfile.checkpoints[String(pct)];
    if (!bCp && !aCp) continue;
    const metrics = {};
    for (const k of compareKeys) {
      const bv = Number.isFinite(bCp?.angles?.[k]) ? bCp.angles[k] : null;
      const av = Number.isFinite(aCp?.angles?.[k]) ? aCp.angles[k] : null;
      const delta = bv !== null && av !== null ? Math.round((av - bv) * 10) / 10 : null;
      metrics[k] = { labelKo: JOINT_LABELS_KO[k] || k, baseline: bv, actual: av, delta };
      if (delta !== null) {
        absDeltas.push(Math.abs(delta));
        if (!maxDrift || Math.abs(delta) > Math.abs(maxDrift.deltaDeg)) {
          maxDrift = {
            romPct: pct,
            jointKey: k,
            jointLabelKo: JOINT_LABELS_KO[k] || k,
            deltaDeg: delta,
            baselineDeg: bv,
            actualDeg: av,
          };
        }
      }
    }
    rows.push({
      romPct: pct,
      frameIdx: aCp?.frameIdx ?? null,
      metrics,
      baselineCheckpoint: bCp || null,
    });
  }

  const meanAbsDriftDeg = absDeltas.length > 0 ? computeMean(absDeltas) : null;
  const stabilityScore = meanAbsDriftDeg !== null
    ? Math.max(0, Math.min(100, Math.round(100 - meanAbsDriftDeg * 3.5)))
    : null;

  return {
    available: rows.length > 0,
    source,
    baselineLabelKo,
    actualLabelKo,
    anchorKey: baseline.anchorKey || (isUpper ? 'shoulder' : 'hip'),
    compareKeys,
    compareLabelsKo: compareKeys.map((k) => JOINT_LABELS_KO[k] || k),
    rows,
    maxDrift,
    meanAbsDriftDeg: meanAbsDriftDeg !== null ? Math.round(meanAbsDriftDeg * 10) / 10 : null,
    stabilityScore,
    baselineCheckpoints: baseline.checkpoints,
    disclaimerKo: DISCLAIMER_KO,
  };
}

/**
 * Projects torso-normalized baseline joint coordinates onto a live frame's anchor & torso scale
 * so canvasRenderer can draw an aligned ghost reference skeleton.
 */
export function projectBaselineSkeletonToFrame(baselineCheckpoint, liveFrame, exerciseConfig = null) {
  const norm = baselineCheckpoint?.normJoints;
  const liveJoints = liveFrame?.pose?.valid ? liveFrame?.pose?.joints : null;
  if (!norm || !liveJoints) return null;

  const isUpper = exerciseConfig?.bodyRegion === 'upper';
  const anchorKey = isUpper ? 'shoulder' : 'hip';
  const anchor = liveJoints[anchorKey] || liveJoints.hip || liveJoints.shoulder;
  const sh = liveJoints.shoulder;
  const hp = liveJoints.hip;
  if (!anchor || !sh || !hp || !Number.isFinite(anchor.x) || !Number.isFinite(sh.x) || !Number.isFinite(hp.x)) {
    return null;
  }
  const torsoLen = Math.hypot(sh.x - hp.x, sh.y - hp.y);
  if (!Number.isFinite(torsoLen) || torsoLen < 16) return null;

  const projected = {};
  for (const [k, nv] of Object.entries(norm)) {
    if (nv && Number.isFinite(nv.nx) && Number.isFinite(nv.ny)) {
      projected[k] = {
        x: anchor.x + nv.nx * torsoLen,
        y: anchor.y + nv.ny * torsoLen,
      };
    }
  }
  return Object.keys(projected).length >= 2 ? projected : null;
}

/**
 * Phase-aware same-ROM comparison adapted from BARPATH Pose Lab v1.
 * Matches only frames with the same motion direction (angular velocity sign)
 * and measured angle within tolDeg. Never matches across unmeasured gaps.
 */
export function matchRepPhaseROM(repAFrames = [], repBFrames = [], angleKey = 'knee', tolDeg = 3) {
  const out = [];
  const angleKeys = ['knee', 'hip', 'ankle', 'trunkLean', 'elbow', 'shoulder', 'forearmVerticalDeg'];
  for (const f of repAFrames) {
    const v = (f?.smoothedAngles ?? f?.pose?.angles)?.[angleKey];
    const s = f?.pose?.omegaDegSec?.[angleKey];
    if (!Number.isFinite(v) || !Number.isFinite(s) || Math.abs(s) < 1) continue;
    let best = null;
    let bestDiff = Infinity;
    for (const g of repBFrames) {
      const w = (g?.smoothedAngles ?? g?.pose?.angles)?.[angleKey];
      const q = g?.pose?.omegaDegSec?.[angleKey];
      if (!Number.isFinite(w) || !Number.isFinite(q) || Math.abs(q) < 1) continue;
      if (q * s <= 0) continue;
      const diff = Math.abs(w - v);
      if (diff <= tolDeg && diff < bestDiff) {
        bestDiff = diff;
        best = g;
      }
    }
    if (best) {
      const delta = {};
      for (const k of angleKeys) {
        const aVal = (f?.smoothedAngles ?? f?.pose?.angles)?.[k];
        const bVal = (best?.smoothedAngles ?? best?.pose?.angles)?.[k];
        delta[k] = Number.isFinite(aVal) && Number.isFinite(bVal) ? Math.round((aVal - bVal) * 100) / 100 : null;
      }
      out.push({
        timeA: f.time,
        timeB: best.time,
        frameIdxA: f.frameIdx,
        frameIdxB: best.frameIdx,
        angleKey,
        angle: Math.round(v * 100) / 100,
        errorDeg: Math.round(bestDiff * 100) / 100,
        delta,
      });
    }
  }
  return out;
}

