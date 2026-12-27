/**
 * Google MediaPipe Pose Landmarker Engine (33 body landmarks).
 * Audit-compliant rules (D01-D03, T10, T12, T29):
 * - NEVER mutates raw pose.angles in place during smoothing.
 * - Strictly separates poseStatus: disabled / model_unavailable / skipped / valid / not_detected.
 * - Does NOT silently substitute ankle for midFoot when heel or foot is occluded.
 */

import { PoseLandmarker } from '@mediapipe/tasks-vision';
import { computeMean, computeMedian, oneEuroSmoothSeries, savitzkyGolaySmooth } from './signal.js';
import {
  computeTorsoRgbHistogram,
  histogramSimilarity,
  makePoseThumbnail,
  trackJointOpticalFlow,
  warpCanvasForPose,
} from './poseFlow.js';

export const POSE_CONNECTIONS = [
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
  [11, 23], [12, 24], [23, 24],
  [23, 25], [25, 27], [24, 26], [26, 28],
  [27, 29], [29, 31], [27, 31], [28, 30], [30, 32], [28, 32],
  [15, 19], [16, 20],
];

const LM = {
  L_SHOULDER: 11, R_SHOULDER: 12,
  L_ELBOW: 13, R_ELBOW: 14,
  L_WRIST: 15, R_WRIST: 16,
  L_INDEX: 19, R_INDEX: 20,
  L_HIP: 23, R_HIP: 24,
  L_KNEE: 25, R_KNEE: 26,
  L_ANKLE: 27, R_ANKLE: 28,
  L_HEEL: 29, R_HEEL: 30,
  L_FOOT: 31, R_FOOT: 32,
};

const CORE_LM_IDS = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];
const VIS_THRESH = 0.42;
const PRES_THRESH = 0.38;
const CAND_VIS_THRESH = 0.35;
const CAND_PRES_THRESH = 0.35;

export function isLandmarkReliable(pt, thresh = VIS_THRESH) {
  if (!pt || pt.occluded || pt.rejected) return false;
  if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return false;
  if (pt.visibility !== undefined && pt.visibility < thresh) return false;
  if (pt.presence !== undefined && pt.presence < Math.min(thresh, PRES_THRESH)) return false;
  return true;
}

function angleDeg(a, b, c, minSegPx = 1e-5) {
  if (!isLandmarkReliable(a) || !isLandmarkReliable(b) || !isLandmarkReliable(c)) return null;
  const abx = a.x - b.x;
  const aby = a.y - b.y;
  const cbx = c.x - b.x;
  const cby = c.y - b.y;
  const magA = Math.hypot(abx, aby);
  const magC = Math.hypot(cbx, cby);
  if (Math.min(magA, magC) < minSegPx) return null;
  const cos = Math.max(-1, Math.min(1, (abx * cbx + aby * cby) / (magA * magC)));
  return (Math.acos(cos) * 180) / Math.PI;
}

function angleFromVerticalDeg(top, bottom) {
  if (!isLandmarkReliable(top) || !isLandmarkReliable(bottom)) return null;
  const dx = top.x - bottom.x;
  const dy = bottom.y - top.y;
  if (Math.hypot(dx, dy) < 1e-5) return null;
  return (Math.atan2(Math.abs(dx), Math.max(1e-5, Math.abs(dy))) * 180) / Math.PI;
}

function computeNormBbox(landmarks, visThresh = CAND_VIS_THRESH, presThresh = CAND_PRES_THRESH) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let count = 0;
  for (const id of CORE_LM_IDS) {
    const l = landmarks[id];
    if (!l) continue;
    const vis = l.visibility ?? 1;
    const pres = l.presence ?? 1;
    if (vis < visThresh || pres < presThresh) continue;
    if (!Number.isFinite(l.x) || !Number.isFinite(l.y)) continue;
    if (l.x < -0.08 || l.x > 1.08 || l.y < -0.08 || l.y > 1.08) continue;
    minX = Math.min(minX, l.x);
    minY = Math.min(minY, l.y);
    maxX = Math.max(maxX, l.x);
    maxY = Math.max(maxY, l.y);
    count++;
  }
  if (count === 0) return null;
  const w = Math.max(0, maxX - minX);
  const h = Math.max(0, maxY - minY);
  return { minX, minY, maxX, maxY, w, h, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, count };
}

function bboxIoU(a, b) {
  if (!a || !b) return 0;
  const ix0 = Math.max(a.minX, b.minX);
  const iy0 = Math.max(a.minY, b.minY);
  const ix1 = Math.min(a.maxX, b.maxX);
  const iy1 = Math.min(a.maxY, b.maxY);
  if (ix1 <= ix0 || iy1 <= iy0) return 0;
  const inter = (ix1 - ix0) * (iy1 - iy0);
  const areaA = Math.max(1e-6, a.w * a.h);
  const areaB = Math.max(1e-6, b.w * b.h);
  return inter / (areaA + areaB - inter);
}

/**
 * Athlete Identity Tracker adapted from BARPATH Pose Lab v1.
 * Uses torso 64-bin RGB histogram similarity, spatial displacement, scale consistency,
 * optional manual seed/ROI lock, and abstains on ambiguous close-scoring swaps.
 */
export class AthleteIdentityTracker {
  constructor(width = 640, height = 480, seedPx = null, manualRoiNorm = null) {
    this.width = width > 0 ? width : 640;
    this.height = height > 0 ? height : 480;
    this.diag = Math.hypot(this.width, this.height);
    this.seed = seedPx && Number.isFinite(seedPx.x) && Number.isFinite(seedPx.y) ? seedPx : null;
    this.manualRoi = manualRoiNorm && Number.isFinite(manualRoiNorm.minX) && Number.isFinite(manualRoiNorm.maxX)
      ? {
          x: manualRoiNorm.minX * this.width,
          y: manualRoiNorm.minY * this.height,
          w: Math.max(1, (manualRoiNorm.maxX - manualRoiNorm.minX) * this.width),
          h: Math.max(1, (manualRoiNorm.maxY - manualRoiNorm.minY) * this.height),
        }
      : null;
    this.reference = null;
    this.lock = null;
  }

  _center(b) {
    return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  }

  _inside(pt, box, pad = 0) {
    return pt.x >= box.x - pad && pt.x <= box.x + box.w + pad && pt.y >= box.y - pad && pt.y <= box.y + box.h + pad;
  }

  choose(boxes, thumb = null) {
    if (!Array.isArray(boxes) || boxes.length === 0) return null;
    const rated = [];
    const fallbackCenter = this.seed || (this.manualRoi ? this._center(this.manualRoi) : { x: this.width / 2, y: this.height / 2 });

    for (const b of boxes) {
      if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y) || !Number.isFinite(b.w) || !Number.isFinite(b.h)) continue;
      const a = this.lock;
      const feature = thumb ? computeTorsoRgbHistogram(b, thumb) : null;
      const bc = this._center(b);
      const d = a ? Math.hypot(this._center(a).x - bc.x, this._center(a).y - bc.y) / this.diag : 0;

      if (!a && this.seed && !this._inside(this.seed, b, 0.04 * this.diag)) continue;
      if (!a && this.manualRoi && !this._inside(bc, this.manualRoi, 0.08 * this.diag)) continue;

      const match = a && this.reference && feature ? histogramSimilarity(this.reference, feature) : 1;
      const area = Math.max(1, b.w * b.h);
      const lockArea = a ? Math.max(1, a.w * a.h) : area;

      if (a && (d > 0.32 || match < 0.17 || (d > 0.15 && match < 0.40) || area < lockArea * 0.16)) {
        continue;
      }

      const rawScore = Number.isFinite(b.score) ? b.score : 0.7;
      const centerDist = Math.hypot(bc.x - fallbackCenter.x, bc.y - fallbackCenter.y) / this.diag;
      const score = a
        ? 0.28 * rawScore + 0.44 * match + 0.28 * Math.max(0, 1 - d * 3)
        : rawScore * Math.sqrt(area) * Math.max(0.1, 1 - 0.5 * centerDist);
      rated.push({ b, score, feature, match, d });
    }

    rated.sort((x, y) => y.score - x.score);
    if (rated.length === 0) return null;

    if (this.lock && rated.length > 1) {
      const c0 = this._center(rated[0].b);
      const c1 = this._center(rated[1].b);
      const sep = Math.hypot(c0.x - c1.x, c0.y - c1.y);
      if (rated[0].score - rated[1].score < 0.045 && sep > 0.07 * this.diag) {
        return { ambiguous: true, candidates: rated.slice(0, 2) };
      }
    }
    return rated[0];
  }

  accept(item) {
    if (!item?.b) return;
    if (!this.reference && item.feature) this.reference = item.feature;
    this.lock = item.b;
  }
}

/**
 * Estimates camera viewing angle from pixel shoulder-width vs torso-length ratio.
 */
export function estimateCameraViewAngle(landmarks, width = 1, height = 1) {
  if (!Array.isArray(landmarks) || landmarks.length < 33) {
    return { viewAngle: 'unknown', labelKo: '미확인', angle2DReliable: false, noteKo: '관절 데이터 부족' };
  }
  const safeW = width > 0 ? width : 1;
  const safeH = height > 0 ? height : 1;
  const ls = landmarks[LM.L_SHOULDER];
  const rs = landmarks[LM.R_SHOULDER];
  const lh = landmarks[LM.L_HIP];
  const rh = landmarks[LM.R_HIP];
  const ok = (p) => p && Number.isFinite(p.x) && Number.isFinite(p.y) && (p.visibility ?? 1) >= 0.35 && (p.presence ?? 1) >= 0.35;

  if (!ok(ls) || !ok(rs) || (!ok(lh) && !ok(rh))) {
    return { viewAngle: 'unknown', labelKo: '미확인', angle2DReliable: false, noteKo: '어깨·골반 양측 관측 부족' };
  }
  const shoulderW = Math.hypot((ls.x - rs.x) * safeW, (ls.y - rs.y) * safeH);
  const midSx = (ls.x + rs.x) * 0.5;
  const midSy = (ls.y + rs.y) * 0.5;
  const midHx = ok(lh) && ok(rh) ? (lh.x + rh.x) * 0.5 : (ok(lh) ? lh.x : rh.x);
  const midHy = ok(lh) && ok(rh) ? (lh.y + rh.y) * 0.5 : (ok(lh) ? lh.y : rh.y);
  const torsoLen = Math.hypot((midSx - midHx) * safeW, (midSy - midHy) * safeH);
  if (torsoLen < 1e-4) {
    return { viewAngle: 'unknown', labelKo: '미확인', angle2DReliable: false, noteKo: '몸통 길이 부족' };
  }
  const ratio = shoulderW / torsoLen;
  if (ratio <= 0.32) {
    return { viewAngle: 'side_90', labelKo: '측면 ~90°', angle2DReliable: true, ratio: Math.round(ratio * 100) / 100, noteKo: '시상면 2D 관절각 분석에 적합' };
  }
  if (ratio <= 0.58) {
    return { viewAngle: 'oblique_45', labelKo: '사선 ~45°', angle2DReliable: false, ratio: Math.round(ratio * 100) / 100, noteKo: '원근 단축으로 2D 관절각 참고용 해석 필요' };
  }
  return { viewAngle: 'front_0', labelKo: '정면 ~0°', angle2DReliable: false, ratio: Math.round(ratio * 100) / 100, noteKo: '좌우 비대칭 분석에 유리 (굴곡각 측정 한계)' };
}

/**
 * Selects the true lifter pose from multi-pose detections and rejects
 * background rack/spotter hallucinations.
 * V7.0: True pixel aspect-ratio limb checks, relaxed oblique ratio bounds, partial upper-body support,
 * optional manualLifterRoi lock, and decoupled barbell proximity (ignored when barTracked === false).
 */
export function selectBestPoseCandidate(poses, width = 1, height = 1, context = {}) {
  if (!Array.isArray(poses) || poses.length === 0) return null;
  const safeW = width > 1 ? width : 1;
  const safeH = height > 1 ? height : 1;
  const diagPx = Math.hypot(safeW, safeH);
  const prevBbox = context.prevBbox || null;
  const manualRoi = context.manualLifterRoi || null;
  const bodyRegion = context.bodyRegion || (context.preferUpper ? 'upper' : 'lower');
  const useBarHint =
    context.barTracked !== false &&
    (context.barConfidence ?? 1) >= 0.78 &&
    context.barPoint &&
    Number.isFinite(context.barPoint.x) &&
    Number.isFinite(context.barPoint.y) &&
    safeW > 0 &&
    safeH > 0;
  const barPtNorm = useBarHint
    ? { x: context.barPoint.x / safeW, y: context.barPoint.y / safeH }
    : null;

  let best = null;
  let rejectedCount = 0;

  for (const lms of poses) {
    if (!Array.isArray(lms) || lms.length < 33) {
      rejectedCount++;
      continue;
    }
    const bbox = computeNormBbox(lms, CAND_VIS_THRESH, CAND_PRES_THRESH);
    const hasUpperAnchor =
      ((lms[LM.L_SHOULDER]?.visibility ?? 0) >= CAND_VIS_THRESH && (lms[LM.L_ELBOW]?.visibility ?? 0) >= CAND_VIS_THRESH) ||
      ((lms[LM.R_SHOULDER]?.visibility ?? 0) >= CAND_VIS_THRESH && (lms[LM.R_ELBOW]?.visibility ?? 0) >= CAND_VIS_THRESH) ||
      ((lms[LM.L_SHOULDER]?.visibility ?? 0) >= CAND_VIS_THRESH && (lms[LM.L_WRIST]?.visibility ?? 0) >= CAND_VIS_THRESH) ||
      ((lms[LM.R_SHOULDER]?.visibility ?? 0) >= CAND_VIS_THRESH && (lms[LM.R_WRIST]?.visibility ?? 0) >= CAND_VIS_THRESH);
    const minCountOk = bbox && (bbox.count >= 3 || (bodyRegion === 'upper' && bbox.count >= 2 && hasUpperAnchor));
    if (!minCountOk) {
      rejectedCount++;
      continue;
    }
    // Reject tiny background/rack/mirror hallucinations (< 13% of frame diagonal in real pixel aspect ratio)
    const spanDiagPx = Math.hypot(bbox.w * safeW, bbox.h * safeH);
    const spanDiagNorm = Math.hypot(bbox.w, bbox.h);
    if (spanDiagPx / Math.max(1, diagPx) < 0.13) {
      rejectedCount++;
      continue;
    }

    // Aspect-ratio-aware anatomical limb ratio sanity check (only reject if >= 2 independent pairs fail)
    const segLen = (i, j) => {
      const a = lms[i];
      const b = lms[j];
      if (!a || !b) return null;
      if ((a.visibility ?? 1) < CAND_VIS_THRESH || (b.visibility ?? 1) < CAND_VIS_THRESH) return null;
      if ((a.presence ?? 1) < CAND_PRES_THRESH || (b.presence ?? 1) < CAND_PRES_THRESH) return null;
      return Math.hypot((a.x - b.x) * safeW, (a.y - b.y) * safeH);
    };
    const isPairBad = (la, lb) => {
      if (la === null || lb === null || la < 1e-3 || lb < 1e-3) return false;
      const ratio = la / lb;
      return ratio < 0.18 || ratio > 5.5;
    };
    const badPairs =
      (isPairBad(segLen(LM.L_SHOULDER, LM.L_ELBOW), segLen(LM.L_ELBOW, LM.L_WRIST)) ? 1 : 0) +
      (isPairBad(segLen(LM.R_SHOULDER, LM.R_ELBOW), segLen(LM.R_ELBOW, LM.R_WRIST)) ? 1 : 0) +
      (isPairBad(segLen(LM.L_HIP, LM.L_KNEE), segLen(LM.L_KNEE, LM.L_ANKLE)) ? 1 : 0) +
      (isPairBad(segLen(LM.R_HIP, LM.R_KNEE), segLen(LM.R_KNEE, LM.R_ANKLE)) ? 1 : 0);
    if (badPairs >= 2) {
      rejectedCount++;
      continue;
    }

    // Rank by manual ROI lock, temporal continuity (prevBbox), high-confidence barbell proximity, and foreground scale
    let score = 0;
    if (manualRoi && Number.isFinite(manualRoi.minX) && Number.isFinite(manualRoi.maxX)) {
      const roiObj = {
        minX: manualRoi.minX,
        minY: manualRoi.minY,
        maxX: manualRoi.maxX,
        maxY: manualRoi.maxY,
        w: Math.max(0.01, manualRoi.maxX - manualRoi.minX),
        h: Math.max(0.01, manualRoi.maxY - manualRoi.minY),
      };
      const roiIou = bboxIoU(bbox, roiObj);
      const inside = bbox.cx >= roiObj.minX && bbox.cx <= roiObj.maxX && bbox.cy >= roiObj.minY && bbox.cy <= roiObj.maxY;
      if (inside || roiIou > 0.1) score += 4.0 + roiIou * 2.5;
      else score -= 2.0;
    }
    if (prevBbox) {
      const iou = bboxIoU(bbox, prevBbox);
      const centDist = Math.hypot(bbox.cx - prevBbox.cx, bbox.cy - prevBbox.cy);
      score += iou * 3.0 + Math.max(0, 1 - centDist * 1.5) * 1.8;
    }
    if (barPtNorm) {
      let minBarDist = Math.hypot(bbox.cx - barPtNorm.x, bbox.cy - barPtNorm.y);
      for (const hid of [LM.L_WRIST, LM.R_WRIST, LM.L_SHOULDER, LM.R_SHOULDER, LM.L_HIP, LM.R_HIP]) {
        const hl = lms[hid];
        if (!hl || (hl.visibility ?? 1) < CAND_VIS_THRESH) continue;
        minBarDist = Math.min(minBarDist, Math.hypot(hl.x - barPtNorm.x, hl.y - barPtNorm.y));
      }
      score += Math.max(0, 1 - minBarDist * 1.2) * 0.55;
    }
    // Mean core reliability & foreground scale bonus
    let visSum = 0;
    for (const id of CORE_LM_IDS) visSum += Math.min(lms[id]?.visibility ?? 1, lms[id]?.presence ?? 1);
    const meanRel = visSum / CORE_LM_IDS.length;
    score += Math.min(1.5, spanDiagNorm * 1.5) + meanRel * 1.2;

    if (!best || score > best.score) {
      best = { landmarks: lms, bbox, score };
    }
  }

  if (!best) return null;
  return { ...best, rejectedCount };
}

export function extractJointMetrics(landmarks, width = 1, height = 1, sideMode = 'auto', options = {}) {
  if (!landmarks || landmarks.length < 33) {
    return { valid: false, poseStatus: 'not_detected', side: null, confidence: 0, joints: null, jointStatus: null, angles: null, landmarks: null, cameraView: null };
  }

  const occ = options.barOcclusionZone || null;
  const pts = landmarks.map((l) => {
    const px = l.x * width;
    const py = l.y * height;
    const vis = l.visibility ?? 1;
    const pres = l.presence ?? 1;
    const inBarOcc = Boolean(
      occ &&
      Number.isFinite(occ.x) &&
      Number.isFinite(occ.y) &&
      Number.isFinite(occ.radius) &&
      Math.hypot(px - occ.x, py - occ.y) <= occ.radius * 0.9 &&
      vis < 0.65
    );
    return {
      x: px,
      y: py,
      z: l.z ?? 0,
      visibility: vis,
      presence: pres,
      occluded: inBarOcc,
      rejected: false,
    };
  });

  const leftIds = [LM.L_SHOULDER, LM.L_ELBOW, LM.L_WRIST, LM.L_HIP, LM.L_KNEE, LM.L_ANKLE];
  const rightIds = [LM.R_SHOULDER, LM.R_ELBOW, LM.R_WRIST, LM.R_HIP, LM.R_KNEE, LM.R_ANKLE];
  const upperIds = [LM.L_SHOULDER, LM.L_ELBOW, LM.L_WRIST, LM.R_SHOULDER, LM.R_ELBOW, LM.R_WRIST];
  const relOf = (p) => Math.min(p.visibility, p.presence);
  const leftVis = leftIds.reduce((s, id) => s + relOf(pts[id]), 0) / leftIds.length;
  const rightVis = rightIds.reduce((s, id) => s + relOf(pts[id]), 0) / rightIds.length;
  const upperLeftVis = (relOf(pts[LM.L_SHOULDER]) + relOf(pts[LM.L_ELBOW]) + relOf(pts[LM.L_WRIST])) / 3;
  const upperRightVis = (relOf(pts[LM.R_SHOULDER]) + relOf(pts[LM.R_ELBOW]) + relOf(pts[LM.R_WRIST])) / 3;
  const lowerLeftVis = (relOf(pts[LM.L_SHOULDER]) + relOf(pts[LM.L_HIP]) + relOf(pts[LM.L_KNEE]) + relOf(pts[LM.L_ANKLE])) / 4;
  const lowerRightVis = (relOf(pts[LM.R_SHOULDER]) + relOf(pts[LM.R_HIP]) + relOf(pts[LM.R_KNEE]) + relOf(pts[LM.R_ANKLE])) / 4;

  const bodyRegion = options.bodyRegion || (options.preferUpper ? 'upper' : 'lower');
  const prevSide = options.prevSide === 'left' || options.prevSide === 'right' ? options.prevSide : null;

  const lSideMetric = bodyRegion === 'upper' ? upperLeftVis : (bodyRegion === 'lower' ? lowerLeftVis : leftVis);
  const rSideMetric = bodyRegion === 'upper' ? upperRightVis : (bodyRegion === 'lower' ? lowerRightVis : rightVis);

  let side = 'left';
  if (sideMode === 'right') side = 'right';
  else if (sideMode === 'left') side = 'left';
  else if (prevSide) {
    // Side hysteresis: only flip sides when opposite side exceeds current side by >= 0.14
    if (prevSide === 'left') {
      side = rSideMetric >= lSideMetric + 0.14 ? 'right' : 'left';
    } else {
      side = lSideMetric >= rSideMetric + 0.14 ? 'left' : 'right';
    }
  } else {
    side = rSideMetric > lSideMetric ? 'right' : 'left';
  }

  const pick = (l, r) => (side === 'right' ? pts[r] : pts[l]);
  const shoulder = pick(LM.L_SHOULDER, LM.R_SHOULDER);
  const elbow = pick(LM.L_ELBOW, LM.R_ELBOW);
  const wrist = pick(LM.L_WRIST, LM.R_WRIST);
  const index = pick(LM.L_INDEX, LM.R_INDEX);
  const hip = pick(LM.L_HIP, LM.R_HIP);
  const knee = pick(LM.L_KNEE, LM.R_KNEE);
  const ankle = pick(LM.L_ANKLE, LM.R_ANKLE);
  const heel = pick(LM.L_HEEL, LM.R_HEEL);
  const foot = pick(LM.L_FOOT, LM.R_FOOT);

  // Per-joint explicit observation state (never drop entire frame just because 1 joint is occluded)
  const statusOf = (p) => {
    if (!p) return 'undetected';
    if (isLandmarkReliable(p)) return 'observed';
    if (p.occluded || ((p.visibility ?? 0) >= 0.18 && (p.visibility ?? 0) < VIS_THRESH && (p.presence ?? 0) >= 0.35)) {
      return 'occluded';
    }
    return 'undetected';
  };

  // D03: Strictly do NOT substitute ankle for midFoot when heel/toe visibility is low
  const midFoot = isLandmarkReliable(heel) && isLandmarkReliable(foot)
    ? { x: (heel.x + foot.x) / 2, y: (heel.y + foot.y) / 2, visibility: Math.min(heel.visibility, foot.visibility), presence: Math.min(heel.presence, foot.presence) }
    : null;

  const minSegPx = width >= 32 && height >= 32 ? 0.025 * Math.min(width, height) : 1e-5;
  const lKnee = angleDeg(pts[LM.L_HIP], pts[LM.L_KNEE], pts[LM.L_ANKLE], minSegPx);
  const rKnee = angleDeg(pts[LM.R_HIP], pts[LM.R_KNEE], pts[LM.R_ANKLE], minSegPx);
  const lHip = angleDeg(pts[LM.L_SHOULDER], pts[LM.L_HIP], pts[LM.L_KNEE], minSegPx);
  const rHip = angleDeg(pts[LM.R_SHOULDER], pts[LM.R_HIP], pts[LM.R_KNEE], minSegPx);
  const lShoulder = angleDeg(pts[LM.L_ELBOW], pts[LM.L_SHOULDER], pts[LM.L_HIP], minSegPx);
  const rShoulder = angleDeg(pts[LM.R_ELBOW], pts[LM.R_SHOULDER], pts[LM.R_HIP], minSegPx);
  const lElbow = angleDeg(pts[LM.L_SHOULDER], pts[LM.L_ELBOW], pts[LM.L_WRIST], minSegPx);
  const rElbow = angleDeg(pts[LM.R_SHOULDER], pts[LM.R_ELBOW], pts[LM.R_WRIST], minSegPx);

  const pelvisTiltPx = isLandmarkReliable(pts[LM.L_HIP]) && isLandmarkReliable(pts[LM.R_HIP])
    ? pts[LM.L_HIP].y - pts[LM.R_HIP].y
    : null;

  const angles = {
    shoulder: angleDeg(elbow, shoulder, hip, minSegPx),
    elbow: angleDeg(shoulder, elbow, wrist, minSegPx),
    wristAlign: angleDeg(elbow, wrist, index, minSegPx),
    upperArmDeg: angleFromVerticalDeg(shoulder, elbow),
    forearmVerticalDeg: angleFromVerticalDeg(wrist, elbow),
    trunkLean: angleFromVerticalDeg(shoulder, hip),
    hip: angleDeg(shoulder, hip, knee, minSegPx),
    knee: angleDeg(hip, knee, ankle, minSegPx),
    shinInclination: angleFromVerticalDeg(knee, ankle),
    ankle: angleDeg(knee, ankle, foot, minSegPx),
    pelvisTiltPx,
    leftElbow: lElbow,
    rightElbow: rElbow,
    leftShoulder: lShoulder,
    rightShoulder: rShoulder,
    kneeAsymmetry: lKnee !== null && rKnee !== null ? Math.abs(lKnee - rKnee) : null,
    hipAsymmetry: lHip !== null && rHip !== null ? Math.abs(lHip - rHip) : null,
    shoulderAsymmetry: lShoulder !== null && rShoulder !== null ? Math.abs(lShoulder - rShoulder) : null,
    elbowAsymmetry: lElbow !== null && rElbow !== null ? Math.abs(lElbow - rElbow) : null,
  };

  const upperConf = upperIds.reduce((s, id) => s + relOf(pts[id]), 0) / upperIds.length;
  const sideConf = side === 'right' ? rightVis : leftVis;
  const regionConf = side === 'right' ? rSideMetric : lSideMetric;
  const conf = Math.max(sideConf, regionConf, upperConf >= VIS_THRESH ? upperConf : 0);
  const reliableCoreCount = CORE_LM_IDS.filter((id) => isLandmarkReliable(pts[id])).length;
  const regionReliableCount = bodyRegion === 'upper'
    ? [shoulder, elbow, wrist].filter((p) => isLandmarkReliable(p)).length
    : (bodyRegion === 'lower'
      ? [shoulder, hip, knee, ankle].filter((p) => isLandmarkReliable(p)).length
      : reliableCoreCount);
  const isValid = conf >= 0.38 && (reliableCoreCount >= 2 || regionReliableCount >= 2);

  const jointStatus = {
    shoulder: statusOf(shoulder),
    elbow: statusOf(elbow),
    wrist: statusOf(wrist),
    hip: statusOf(hip),
    knee: statusOf(knee),
    ankle: statusOf(ankle),
    heel: statusOf(heel),
    foot: statusOf(foot),
  };

  const bbox = computeNormBbox(landmarks);
  const cameraView = estimateCameraViewAngle(landmarks, width, height);
  const poseOut = {
    valid: isValid,
    poseStatus: isValid ? 'valid' : 'not_detected',
    side,
    confidence: conf,
    bbox,
    landmarks: pts,
    jointStatus,
    cameraView,
    joints: {
      shoulder: isLandmarkReliable(shoulder) ? shoulder : null,
      elbow: isLandmarkReliable(elbow) ? elbow : null,
      wrist: isLandmarkReliable(wrist) ? wrist : null,
      hip: isLandmarkReliable(hip) ? hip : null,
      knee: isLandmarkReliable(knee) ? knee : null,
      ankle: isLandmarkReliable(ankle) ? ankle : null,
      heel: isLandmarkReliable(heel) ? heel : null,
      foot: isLandmarkReliable(foot) ? foot : null,
      midFoot,
    },
    angles,
  };
  applyAnatomicalLimbGuards(poseOut, { bodyRegion });
  return poseOut;
}

/**
 * Rejects anatomically impossible distraction joints (e.g. hip-height foot/heel/ankle or
 * upward-snapped elbow/wrist on a hinged deadlift torso pointing to a background person).
 */
export function applyAnatomicalLimbGuards(pose, options = {}) {
  if (!pose || !pose.joints) return 0;
  const joints = pose.joints;
  const status = pose.jointStatus || (pose.jointStatus = {});
  const angles = pose.angles || (pose.angles = {});
  const lms = Array.isArray(pose.landmarks) && pose.landmarks.length >= 33 ? pose.landmarks : null;
  const bodyRegion = options.bodyRegion || 'lower';
  const isRight = pose.side === 'right';
  let rejected = 0;

  const sh = joints.shoulder;
  const hip = joints.hip;
  const shOk = sh && Number.isFinite(sh.x) && Number.isFinite(sh.y);
  const hipOk = hip && Number.isFinite(hip.x) && Number.isFinite(hip.y);
  const torsoLen = (shOk && hipOk) ? Math.hypot(sh.x - hip.x, sh.y - hip.y) : 0;

  const rejectLm = (lmIdx) => {
    if (lms && lms[lmIdx] && !lms[lmIdx].manual) {
      lms[lmIdx].rejected = true;
    }
  };

  // 1. Hip-height foot/heel/ankle guard (blocks low-confidence background/glute hallucinations)
  if (shOk && hipOk) {
    const minLowerY = hip.y + Math.max(20, torsoLen * 0.25);
    const lowerMap = [
      { key: 'foot', lms: isRight ? [LM.R_FOOT] : [LM.L_FOOT], depAngles: ['ankle'] },
      { key: 'heel', lms: isRight ? [LM.R_HEEL] : [LM.L_HEEL], depAngles: [] },
      { key: 'ankle', lms: isRight ? [LM.R_ANKLE] : [LM.L_ANKLE], depAngles: ['ankle', 'knee', 'shinInclination'] },
    ];
    for (const item of lowerMap) {
      const pt = joints[item.key];
      if (!pt || pt.manual || !Number.isFinite(pt.y)) continue;
      if (pt.y < minLowerY && (pt.visibility ?? 1) < 0.72) {
        pt.rejected = true;
        joints[item.key] = null;
        status[item.key] = 'unreliable';
        item.lms.forEach(rejectLm);
        for (const ak of item.depAngles) {
          angles[ak] = null;
          if (pose.rawAngles) pose.rawAngles[ak] = null;
        }
        rejected++;
      }
    }
    // Also reject any raw lower landmark sitting at hip height with low visibility so skeleton renderer skips it
    if (lms) {
      for (const lid of [LM.L_ANKLE, LM.R_ANKLE, LM.L_HEEL, LM.R_HEEL, LM.L_FOOT, LM.R_FOOT]) {
        const lp = lms[lid];
        if (!lp || lp.manual || lp.rejected || !Number.isFinite(lp.y)) continue;
        if (lp.y < minLowerY && (lp.visibility ?? 1) < 0.72) {
          lp.rejected = true;
        }
      }
    }
    if (!joints.ankle && !joints.heel && !joints.foot) {
      joints.midFoot = null;
    }
  }

  // 2. Hinged lower-body lift upward-arm distraction guard (e.g. deadlift setup arm snapping to person behind lifter)
  const trunkLean = angles.trunkLean ?? (shOk && hipOk ? angleFromVerticalDeg(sh, hip) : null);
  if (bodyRegion === 'lower' && shOk && Number.isFinite(trunkLean) && trunkLean > 45) {
    const el = joints.elbow;
    const wr = joints.wrist;
    const elSideIdx = isRight ? LM.R_ELBOW : LM.L_ELBOW;
    const wrSideIdx = isRight ? LM.R_WRIST : LM.L_WRIST;
    if (el && !el.manual && Number.isFinite(el.y) && el.y < sh.y - 12 && (el.visibility ?? 1) < 0.75) {
      el.rejected = true;
      joints.elbow = null;
      status.elbow = 'unreliable';
      rejectLm(elSideIdx);
      if (wr && !wr.manual && Number.isFinite(wr.y) && wr.y < sh.y - 12) {
        wr.rejected = true;
        joints.wrist = null;
        status.wrist = 'unreliable';
        rejectLm(wrSideIdx);
      }
      for (const ak of ['elbow', 'shoulder', 'upperArmDeg', 'forearmVerticalDeg', 'wristAlign']) {
        angles[ak] = null;
        if (pose.rawAngles) pose.rawAngles[ak] = null;
      }
      rejected++;
    }
    // Also clean matching raw elbow/wrist landmark if pointing above shoulder with low visibility
    if (lms) {
      const shL = lms[LM.L_SHOULDER];
      const shR = lms[LM.R_SHOULDER];
      const checkArmLm = (shLm, elId, wrId) => {
        if (!shLm || !Number.isFinite(shLm.y)) return;
        const elLm = lms[elId];
        if (elLm && !elLm.manual && !elLm.rejected && elLm.y < shLm.y - 12 && (elLm.visibility ?? 1) < 0.75) {
          elLm.rejected = true;
          const wrLm = lms[wrId];
          if (wrLm && !wrLm.manual && wrLm.y < shLm.y - 12) wrLm.rejected = true;
        }
      };
      checkArmLm(shL, LM.L_ELBOW, LM.L_WRIST);
      checkArmLm(shR, LM.R_ELBOW, LM.R_WRIST);
    }
  }

  return rejected;
}

/**
 * Validates bone-length stability and detects single-frame teleport jumps across valid pose frames.
 * Operates on cloned frames passed from pipeline.js so rawFrames stays immutable.
 */
export function validatePoseTemporalAndBones(frames, width = 640, height = 480, options = {}) {
  for (const f of frames) {
    if (f?.pose?.valid) {
      applyAnatomicalLimbGuards(f.pose, options);
    }
  }
  const diag = Math.hypot(width || 640, height || 480);
  const segDefs = [
    { key: 'upperArm', a: 'shoulder', b: 'elbow', angleKeys: ['elbow', 'shoulder', 'upperArmDeg'] },
    { key: 'forearm', a: 'elbow', b: 'wrist', angleKeys: ['elbow', 'forearmVerticalDeg', 'wristAlign'] },
    { key: 'thigh', a: 'hip', b: 'knee', angleKeys: ['hip', 'knee'] },
    { key: 'shin', a: 'knee', b: 'ankle', angleKeys: ['knee', 'ankle', 'shinInclination'] },
    { key: 'torso', a: 'shoulder', b: 'hip', angleKeys: ['trunkLean', 'hip', 'shoulder'] },
  ];

  // 1. Collect per-segment median bone lengths
  const medLengths = {};
  const segCounts = {};
  for (const def of segDefs) {
    const lens = [];
    for (const f of frames) {
      if (!f?.pose?.valid || !f.pose.joints) continue;
      const ja = f.pose.joints[def.a];
      const jb = f.pose.joints[def.b];
      if (isLandmarkReliable(ja) && isLandmarkReliable(jb)) {
        lens.push(Math.hypot(ja.x - jb.x, ja.y - jb.y));
      }
    }
    segCounts[def.key] = lens.length;
    medLengths[def.key] = lens.length >= 3 ? computeMedian(lens) : null;
  }

  let rejectedBoneSpikes = 0;
  let rejectedJumps = 0;
  let rejectedSideSwaps = 0;
  let prevJoints = null;
  let prevLandmarks = null;
  let prevTime = null;

  const bilateralPairs = [
    { key: 'shoulder', l: LM.L_SHOULDER, r: LM.R_SHOULDER, angleKeys: ['shoulder', 'upperArmDeg', 'trunkLean', 'leftShoulder', 'rightShoulder', 'shoulderAsymmetry'] },
    { key: 'elbow', l: LM.L_ELBOW, r: LM.R_ELBOW, angleKeys: ['elbow', 'shoulder', 'upperArmDeg', 'forearmVerticalDeg', 'leftElbow', 'rightElbow', 'elbowAsymmetry'] },
    { key: 'wrist', l: LM.L_WRIST, r: LM.R_WRIST, angleKeys: ['elbow', 'forearmVerticalDeg', 'wristAlign', 'leftElbow', 'rightElbow', 'elbowAsymmetry'] },
    { key: 'hip', l: LM.L_HIP, r: LM.R_HIP, angleKeys: ['hip', 'trunkLean', 'knee', 'hipAsymmetry'] },
    { key: 'knee', l: LM.L_KNEE, r: LM.R_KNEE, angleKeys: ['knee', 'hip', 'shinInclination', 'kneeAsymmetry'] },
    { key: 'ankle', l: LM.L_ANKLE, r: LM.R_ANKLE, angleKeys: ['ankle', 'knee', 'shinInclination'] },
  ];

  for (let i = 0; i < frames.length; i++) {
    const p = frames[i]?.pose;
    if (!p?.valid || !p.joints) continue;
    const currTime = Number.isFinite(frames[i]?.time) ? frames[i].time : null;
    const dt = prevTime !== null && currTime !== null ? currTime - prevTime : null;

    // 1b. Simultaneous bilateral Left/Right swap guard (Pose Lab v1 adapted)
    if (prevLandmarks && Array.isArray(p.landmarks) && p.landmarks.length >= 33 && (dt === null || (dt > 0 && dt < 0.26))) {
      for (const pair of bilateralPairs) {
        const pl = prevLandmarks[pair.l];
        const pr = prevLandmarks[pair.r];
        const cl = p.landmarks[pair.l];
        const cr = p.landmarks[pair.r];
        if (!isLandmarkReliable(pl) || !isLandmarkReliable(pr) || !isLandmarkReliable(cl) || !isLandmarkReliable(cr)) continue;
        const dLL = Math.hypot(cl.x - pl.x, cl.y - pl.y);
        const dLR = Math.hypot(cl.x - pr.x, cl.y - pr.y);
        const dRL = Math.hypot(cr.x - pl.x, cr.y - pl.y);
        const dRR = Math.hypot(cr.x - pr.x, cr.y - pr.y);
        const swapLR = dLL > 0.07 * diag && dLR < dLL * 0.24 && dRL < dLL * 0.33;
        const swapRL = dRR > 0.07 * diag && dRL < dRR * 0.24 && dLR < dRR * 0.33;
        if (swapLR || swapRL) {
          rejectedSideSwaps++;
          cl.rejected = true;
          cr.rejected = true;
          p.joints[pair.key] = null;
          if (p.jointStatus) p.jointStatus[pair.key] = 'side_ambiguous';
          if (p.angles) {
            for (const ak of pair.angleKeys) p.angles[ak] = null;
          }
          if (p.rawAngles) {
            for (const ak of pair.angleKeys) p.rawAngles[ak] = null;
          }
          p.warnings = Array.isArray(p.warnings) ? [...p.warnings, 'side-ambiguous'] : ['side-ambiguous'];
        }
      }
    }

    // 2. Reject bone-length spikes (> 55% deviation from median length)
    for (const def of segDefs) {
      const med = medLengths[def.key];
      if (!med || med < 4) continue;
      const ja = p.joints[def.a];
      const jb = p.joints[def.b];
      if (!isLandmarkReliable(ja) || !isLandmarkReliable(jb)) continue;
      const len = Math.hypot(ja.x - jb.x, ja.y - jb.y);
      if (Math.abs(len - med) / med > 0.55) {
        rejectedBoneSpikes++;
        p.joints[def.b] = null;
        if (p.jointStatus) p.jointStatus[def.b] = 'rejected_outlier';
        if (p.angles) {
          for (const ak of def.angleKeys) p.angles[ak] = null;
        }
        if (p.rawAngles) {
          for (const ak of def.angleKeys) p.rawAngles[ak] = null;
        }
      }
    }

    // 3. Reject single-frame teleport jumps (> 22% of frame diagonal)
    if (prevJoints) {
      for (const jKey of ['shoulder', 'elbow', 'wrist', 'hip', 'knee', 'ankle']) {
        const curr = p.joints[jKey];
        const prev = prevJoints[jKey];
        if (isLandmarkReliable(curr) && isLandmarkReliable(prev)) {
          if (Math.hypot(curr.x - prev.x, curr.y - prev.y) > diag * 0.22) {
            rejectedJumps++;
            p.joints[jKey] = null;
            if (p.jointStatus) p.jointStatus[jKey] = 'rejected_outlier';
            if (p.angles) {
              if (jKey === 'elbow' || jKey === 'wrist' || jKey === 'shoulder') {
                p.angles.elbow = null;
                p.angles.forearmVerticalDeg = null;
              }
              if (jKey === 'knee' || jKey === 'ankle' || jKey === 'hip') {
                p.angles.knee = null;
              }
            }
          }
        }
      }
    }

    // If too few reliable joints remain, mark frame pose invalid so UI never renders ghost bones
    const validJointsCount = ['shoulder', 'elbow', 'wrist', 'hip', 'knee', 'ankle'].filter((k) => Boolean(p.joints[k])).length;
    if (validJointsCount < 2) {
      p.valid = false;
      p.poseStatus = 'not_detected';
    } else {
      prevJoints = { ...p.joints };
      prevLandmarks = Array.isArray(p.landmarks) ? p.landmarks.map((l) => (l ? { ...l } : l)) : null;
      prevTime = currTime;
    }
  }

  return { rejectedBoneSpikes, rejectedJumps, rejectedSideSwaps, medLengths };
}

/**
 * Computes PTS-gated 2D joint angular velocities (deg/s).
 * Strictly breaks across gaps > 260ms, <= 1ms, or side switches (never fabricates across gaps).
 */
export function computePoseAngularVelocities(frames) {
  const keys = ['knee', 'hip', 'elbow', 'shoulder', 'ankle', 'trunkLean'];
  let prevFrame = null;
  for (const f of frames) {
    const p = f?.pose;
    if (!p?.valid || !p.angles) {
      if (p) p.omegaDegSec = Object.fromEntries(keys.map((k) => [k, null]));
      continue;
    }
    const omega = {};
    const dt = prevFrame && Number.isFinite(f.time) && Number.isFinite(prevFrame.time)
      ? f.time - prevFrame.time
      : null;
    const canDiff = Boolean(prevFrame && dt !== null && dt > 0.001 && dt <= 0.26 && prevFrame.pose.side === p.side);
    for (const k of keys) {
      const curr = p.angles[k] ?? p.rawAngles?.[k];
      const prev = prevFrame?.pose?.angles?.[k] ?? prevFrame?.pose?.rawAngles?.[k];
      if (canDiff && Number.isFinite(curr) && Number.isFinite(prev)) {
        omega[k] = Math.round(((curr - prev) / dt) * 100) / 100;
      } else {
        omega[k] = null;
      }
    }
    p.omegaDegSec = omega;
    prevFrame = f;
  }
}

function isInsideFrame(pt, width, height) {
  return Boolean(pt && Number.isFinite(pt.x) && Number.isFinite(pt.y) && pt.x >= 0 && pt.x <= width && pt.y >= 0 && pt.y <= height);
}

/**
 * Confidence-gated linear interpolation ONLY for short skipped/missing pose gaps
 * bracketed by two valid pose frames on the same side.
 * NEVER fabricates occluded or out-of-frame joints, and preserves rawPoseStatus for honest stats.
 */
export function interpolateShortPoseGaps(frames, width = 640, height = 480, maxGapFrames = 4, maxGapSec = 0.25) {
  if (!Array.isArray(frames) || frames.length < 3) return { interpolatedFrames: 0 };
  let interpolatedFrames = 0;
  let i = 0;

  while (i < frames.length) {
    if (frames[i]?.pose?.valid) {
      i++;
      continue;
    }
    const gapStart = i;
    while (i < frames.length && !frames[i]?.pose?.valid) i++;
    const gapEnd = i - 1;
    const gapLen = gapEnd - gapStart + 1;
    if (gapStart === 0 || i >= frames.length) continue;
    if (gapLen > maxGapFrames) continue;

    const pA = frames[gapStart - 1]?.pose;
    const pB = frames[i]?.pose;
    if (!pA?.valid || !pB?.valid || pA.side !== pB.side) continue;
    const tA = Number.isFinite(frames[gapStart - 1]?.time) ? frames[gapStart - 1].time : null;
    const tB = Number.isFinite(frames[i]?.time) ? frames[i].time : null;
    if (tA !== null && tB !== null && tB - tA > maxGapSec) continue;

    for (let k = gapStart; k <= gapEnd; k++) {
      const f = frames[k];
      const rawSt = f?.pose?.rawPoseStatus ?? f?.pose?.poseStatus ?? 'not_detected';
      // Do NOT interpolate disabled or model_unavailable frames; only skipped or short <=2 not_detected gaps
      if (rawSt === 'disabled' || rawSt === 'model_unavailable') continue;
      if (rawSt === 'not_detected' && gapLen > 2) continue;

      const tk = Number.isFinite(f?.time) ? f.time : null;
      const alpha = (tA !== null && tB !== null && tk !== null && tB > tA)
        ? Math.max(0, Math.min(1, (tk - tA) / (tB - tA)))
        : (k - (gapStart - 1)) / (i - (gapStart - 1));

      const joints = {};
      const jointStatus = {};
      for (const key of ['shoulder', 'elbow', 'wrist', 'hip', 'knee', 'ankle', 'heel', 'foot', 'midFoot']) {
        const ja = pA.joints?.[key];
        const jb = pB.joints?.[key];
        if (isLandmarkReliable(ja) && isLandmarkReliable(jb) && isInsideFrame(ja, width, height) && isInsideFrame(jb, width, height)) {
          joints[key] = {
            x: ja.x + (jb.x - ja.x) * alpha,
            y: ja.y + (jb.y - ja.y) * alpha,
            visibility: Math.min(ja.visibility ?? 1, jb.visibility ?? 1),
            presence: Math.min(ja.presence ?? 1, jb.presence ?? 1),
            interpolated: true,
          };
          jointStatus[key] = 'interpolated';
        } else {
          joints[key] = null;
          jointStatus[key] = 'undetected';
        }
      }

      let landmarks = null;
      if (Array.isArray(pA.landmarks) && Array.isArray(pB.landmarks) && pA.landmarks.length === pB.landmarks.length) {
        landmarks = pA.landmarks.map((la, idx) => {
          const lb = pB.landmarks[idx];
          if (isLandmarkReliable(la) && isLandmarkReliable(lb) && isInsideFrame(la, width, height) && isInsideFrame(lb, width, height)) {
            return {
              x: la.x + (lb.x - la.x) * alpha,
              y: la.y + (lb.y - la.y) * alpha,
              z: (la.z ?? 0) + ((lb.z ?? 0) - (la.z ?? 0)) * alpha,
              visibility: Math.min(la.visibility ?? 1, lb.visibility ?? 1),
              presence: Math.min(la.presence ?? 1, lb.presence ?? 1),
              occluded: false,
              rejected: false,
              interpolated: true,
            };
          }
          return { ...(la || {}), x: 0, y: 0, visibility: 0, presence: 0, occluded: true, rejected: true };
        });
      }

      const ang = (a, b, c) => (a && b && c ? angleDeg(a, b, c) : null);
      const vAng = (t, b) => (t && b ? angleFromVerticalDeg(t, b) : null);
      const lerpAng = (key, computed) => {
        const va = pA.rawAngles?.[key] ?? pA.angles?.[key];
        const vb = pB.rawAngles?.[key] ?? pB.angles?.[key];
        if (Number.isFinite(va) && Number.isFinite(vb)) return va + (vb - va) * alpha;
        return Number.isFinite(computed) ? computed : null;
      };
      const angles = {
        shoulder: lerpAng('shoulder', ang(joints.elbow, joints.shoulder, joints.hip)),
        elbow: lerpAng('elbow', ang(joints.shoulder, joints.elbow, joints.wrist)),
        wristAlign: lerpAng('wristAlign', null),
        upperArmDeg: lerpAng('upperArmDeg', vAng(joints.shoulder, joints.elbow)),
        forearmVerticalDeg: lerpAng('forearmVerticalDeg', vAng(joints.wrist, joints.elbow)),
        trunkLean: lerpAng('trunkLean', vAng(joints.shoulder, joints.hip)),
        hip: lerpAng('hip', ang(joints.shoulder, joints.hip, joints.knee)),
        knee: lerpAng('knee', ang(joints.hip, joints.knee, joints.ankle)),
        shinInclination: lerpAng('shinInclination', vAng(joints.knee, joints.ankle)),
        ankle: lerpAng('ankle', ang(joints.knee, joints.ankle, joints.foot)),
        pelvisTiltPx: null,
        leftElbow: null,
        rightElbow: null,
        leftShoulder: null,
        rightShoulder: null,
        kneeAsymmetry: null,
        hipAsymmetry: null,
        shoulderAsymmetry: null,
        elbowAsymmetry: null,
      };

      f.pose = {
        valid: true,
        poseStatus: 'valid',
        rawPoseStatus: rawSt,
        interpolated: true,
        side: pA.side,
        confidence: Math.min(pA.confidence ?? 0.6, pB.confidence ?? 0.6) * 0.9,
        joints,
        jointStatus,
        cameraView: pA.cameraView || pB.cameraView || null,
        landmarks,
        angles,
        rawAngles: { ...angles },
      };
      interpolatedFrames++;
    }
  }

  return { interpolatedFrames };
}

/**
 * D01 / T12: Computes smoothed joint angles WITHOUT mutating caller's raw pose.angles!
 * Uses One Euro Filter when timestamps are available, else Savitzky-Golay smoothing.
 */
export function smoothPoseAngles(frames, times = null) {
  const keys = ['shoulder', 'elbow', 'upperArmDeg', 'forearmVerticalDeg', 'trunkLean', 'hip', 'knee', 'shinInclination', 'ankle'];
  const smoothedByFrame = frames.map((f) => (f?.pose?.angles ? { ...f.pose.angles } : null));

  const validIndices = [];
  for (let i = 0; i < frames.length; i++) {
    if (frames[i]?.pose?.valid && frames[i]?.pose?.angles) {
      validIndices.push(i);
    }
  }

  if (validIndices.length === 0) return smoothedByFrame;
  const compactTimes = times
    ? validIndices.map((idx) => (Number.isFinite(times[idx]) ? times[idx] : frames[idx].time ?? idx / 24))
    : validIndices.map((idx) => (Number.isFinite(frames[idx].time) ? frames[idx].time : null));
  const useOneEuro = compactTimes.every((t) => Number.isFinite(t));

  for (const key of keys) {
    const compacted = validIndices.map((idx) => frames[idx].pose.rawAngles?.[key] ?? frames[idx].pose.angles[key] ?? null);
    const sm = useOneEuro
      ? oneEuroSmoothSeries(compacted, compactTimes, { minCutoff: 1.4, beta: 0.02, dCutoff: 1.0 })
      : savitzkyGolaySmooth(compacted, 5);
    for (let k = 0; k < validIndices.length; k++) {
      const fi = validIndices[k];
      if (smoothedByFrame[fi]) {
        smoothedByFrame[fi][key] = sm[k];
      }
    }
  }

  return smoothedByFrame;
}

function resolvePoseStatus(frame) {
  const p = frame?.pose;
  if (!p) return 'disabled';
  if (p.rawPoseStatus) return p.rawPoseStatus;
  if (p.poseStatus) return p.poseStatus;
  if (p.valid) return 'valid';
  // Backward-compatibility: empty pose without landmarks & 0 confidence => disabled (T29)
  if (!p.landmarks && (!p.confidence || p.confidence === 0)) return 'disabled';
  return 'not_detected';
}

export function summarizePoseMetrics(frames) {
  const collect = (key) => frames
    .map((f) => (f?.smoothedAngles ?? f?.pose?.angles)?.[key])
    .filter((v) => typeof v === 'number' && Number.isFinite(v));

  const minMax = (arr) => (arr.length === 0 ? { min: null, max: null, rom: null } : {
    min: Math.min(...arr),
    max: Math.max(...arr),
    rom: Math.max(...arr) - Math.min(...arr),
  });

  const knee = minMax(collect('knee'));
  const hip = minMax(collect('hip'));
  const trunk = minMax(collect('trunkLean'));
  const elbow = minMax(collect('elbow'));
  const shoulder = minMax(collect('shoulder'));
  const ankle = minMax(collect('ankle'));
  const upperArm = minMax(collect('upperArmDeg'));
  const forearmVert = minMax(collect('forearmVerticalDeg'));

  let poseValidCount = 0;
  let poseSkippedCount = 0;
  let poseDisabledCount = 0;
  let poseUnavailableCount = 0;
  let poseFailureCount = 0;
  const viewVotes = { side_90: 0, oblique_45: 0, front_0: 0 };
  let lastViewObj = null;

  for (const f of frames) {
    const st = resolvePoseStatus(f);
    if (st === 'valid') {
      poseValidCount++;
      const cv = f?.pose?.cameraView;
      if (cv && viewVotes[cv.viewAngle] !== undefined) {
        viewVotes[cv.viewAngle]++;
        lastViewObj = cv;
      }
    } else if (st === 'skipped') poseSkippedCount++;
    else if (st === 'disabled') poseDisabledCount++;
    else if (st === 'model_unavailable') poseUnavailableCount++;
    else poseFailureCount++;
  }

  let cameraView = null;
  const topView = Object.entries(viewVotes).sort((a, b) => b[1] - a[1])[0];
  if (topView && topView[1] > 0) {
    const map = {
      side_90: { viewAngle: 'side_90', labelKo: '측면 ~90°', angle2DReliable: true, noteKo: '시상면 2D 관절각 분석에 적합' },
      oblique_45: { viewAngle: 'oblique_45', labelKo: '사선 ~45°', angle2DReliable: false, noteKo: '원근 단축으로 2D 관절각 참고용 해석 필요' },
      front_0: { viewAngle: 'front_0', labelKo: '정면 ~0°', angle2DReliable: false, noteKo: '좌우 비대칭 분석에 유리 (굴곡각 측정 한계)' },
    };
    cameraView = { ...map[topView[0]], ratio: lastViewObj?.ratio ?? null, votes: viewVotes };
  }

  const poseAttemptedCount = poseValidCount + poseFailureCount;

  return {
    poseValidCount,
    poseAttemptedCount,
    poseSkippedCount,
    poseDisabledCount,
    poseUnavailableCount,
    poseFailureCount,
    cameraView,
    minKneeDeg: knee.min,
    maxKneeDeg: knee.max,
    kneeRomDeg: knee.rom,
    minHipDeg: hip.min,
    maxHipDeg: hip.max,
    hipRomDeg: hip.rom,
    minTrunkLeanDeg: trunk.min,
    maxTrunkLeanDeg: trunk.max,
    trunkRomDeg: trunk.rom,
    minElbowDeg: elbow.min,
    maxElbowDeg: elbow.max,
    elbowRomDeg: elbow.rom,
    minShoulderDeg: shoulder.min,
    maxShoulderDeg: shoulder.max,
    shoulderRomDeg: shoulder.rom,
    minAnkleDeg: ankle.min,
    maxAnkleDeg: ankle.max,
    ankleRomDeg: ankle.rom,
    minUpperArmDeg: upperArm.min,
    maxUpperArmDeg: upperArm.max,
    avgForearmVerticalDeg: computeMean(collect('forearmVerticalDeg')),
    maxForearmVerticalDeg: forearmVert.max,
    avgKneeAsymmetryDeg: computeMean(collect('kneeAsymmetry')),
    avgHipAsymmetryDeg: computeMean(collect('hipAsymmetry')),
    avgShoulderAsymmetryDeg: computeMean(collect('shoulderAsymmetry')),
    avgElbowAsymmetryDeg: computeMean(collect('elbowAsymmetry')),
  };
}

export function computeManualAngle(p1, vertex, p2) {
  if (!p1 || !vertex || !p2) return null;
  return angleDeg(p1, vertex, p2);
}

const CHUNK_BASE = './mediapipe-chunks';
const SUPPORTED_MP_VERSION = '0.10.35';

/**
 * Standard minimal WebAssembly SIMD validation probe.
 */
async function detectWasmSimd() {
  try {
    const simdProbe = new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
    ]);
    return await WebAssembly.validate(simdProbe);
  } catch {
    return false;
  }
}

async function sha256Hex(buffer) {
  if (typeof crypto === 'undefined' || !crypto.subtle) return null;
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function evictFromCaches(url) {
  if (typeof caches === 'undefined') return;
  try {
    const keys = await caches.keys();
    for (const k of keys) {
      if (k.startsWith('barpath-ai-')) {
        const cache = await caches.open(k);
        await cache.delete(url);
      }
    }
  } catch {
    // ignore
  }
}

async function fetchVerifiedChunk(url, expectedBytes, expectedSha256) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`파일 요청 실패 (${res.status}): ${url}`);
  }
  const buf = await res.arrayBuffer();
  if (Number.isFinite(expectedBytes) && buf.byteLength !== expectedBytes) {
    await evictFromCaches(url);
    throw new Error(`파일 크기 불일치 (${buf.byteLength} / ${expectedBytes} bytes): ${url}`);
  }
  if (expectedSha256) {
    const actualHash = await sha256Hex(buf);
    if (actualHash && actualHash !== expectedSha256) {
      await evictFromCaches(url);
      throw new Error(`SHA-256 무결성 불일치: ${url}`);
    }
  }
  return new Uint8Array(buf);
}

export async function reassembleVerifiedAsset(entry, baseUrl = CHUNK_BASE) {
  if (!entry || !Array.isArray(entry.parts) || entry.parts.length === 0) {
    throw new Error('유효하지 않은 MediaPipe 매니페스트 항목');
  }
  const chunks = [];
  let total = 0;
  for (const part of entry.parts) {
    const url = `${baseUrl}/${part.file}`;
    const bytes = await fetchVerifiedChunk(url, part.bytes, part.sha256);
    chunks.push(bytes);
    total += bytes.byteLength;
  }
  if (Number.isFinite(entry.totalBytes) && total !== entry.totalBytes) {
    throw new Error(`재조립 크기 불일치 (${total} / ${entry.totalBytes} bytes)`);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  if (entry.sha256) {
    const fullHash = await sha256Hex(merged.buffer);
    if (fullHash && fullHash !== entry.sha256) {
      throw new Error(`재조립 바이너리 SHA-256 불일치 (${entry.sha256.slice(0, 8)}...)`);
    }
  }
  return merged;
}

export class PoseAIEngine {
  constructor() {
    this.landmarker = null;
    this.available = false;
    this.delegate = null;
    this.simdMode = null;
    this.modelVersion = null;
    this.integrityOk = false;
    this.statusCode = 'idle'; // 'idle' | 'loading' | 'ready' | 'failed'
    this.statusLabelKo = '관절 AI 대기';
    this.error = null;
    this.loading = false;
    this._wasmBlobUrl = null;
    this._cachedVision = null;
    this._cachedModelBytes = null;
    this._runningMode = 'IMAGE';
    this._lastVideoTsMs = -1;
    this._needsVideoReset = false;
    this._roiConsecutiveMisses = 0;
    this._lastLifterBbox = null;
    this._lastSide = null;
    this._roiCanvas = null;
    this._warpCanvas = null;
    this._thumbCanvas = null;
    this._rescueLandmarker = null;
    this._identity = null;
    this._prevThumb = null;
    this._prevValidPose = null;
    this._prevValidTime = null;
    this.enableRotationRescue = true;
    this._consecutiveRescueMisses = 0;
    this._rescueCooldown = 0;
    this._lastSuccessRescueDeg = null;
    this.diagnostics = this._createEmptyDiagnostics('IMAGE');
  }

  _createEmptyDiagnostics(mode = this._runningMode) {
    return {
      runningMode: mode,
      rawFramesAttempted: 0,
      rawModelDetectedFrames: 0,
      rawModelZeroFrames: 0,
      droppedByCandidateFilterFrames: 0,
      droppedByJointThresholdFrames: 0,
      droppedByIdConflictFrames: 0,
      rotationRescueAttempts: 0,
      rotationRescueHits: 0,
      flowEstimatedJoints: 0,
      validFrames: 0,
      videoFallbackToImage: false,
      lastError: null,
    };
  }

  resetTrackingState() {
    this._lastLifterBbox = null;
    this._lastSide = null;
    this._roiConsecutiveMisses = 0;
    this._identity = null;
    this._prevThumb = null;
    this._prevValidPose = null;
    this._prevValidTime = null;
    this._consecutiveRescueMisses = 0;
    this._rescueCooldown = 0;
    this._lastSuccessRescueDeg = null;
    if (this._runningMode === 'VIDEO' && this._lastVideoTsMs >= 0) {
      this._needsVideoReset = true;
    }
    this._lastVideoTsMs = -1;
    this.diagnostics = this._createEmptyDiagnostics(this._runningMode);
  }

  getDiagnostics() {
    return { ...this.diagnostics, runningMode: this._runningMode };
  }

  getStatusInfo() {
    return {
      statusCode: this.statusCode,
      statusLabelKo: this.statusLabelKo,
      available: this.available,
      delegate: this.delegate,
      simdMode: this.simdMode,
      runningMode: this._runningMode,
      modelVersion: this.modelVersion,
      modelTier: 'lite',
      modelNameKo: 'Pose Landmarker Lite (오프라인 내장)',
      integrityOk: this.integrityOk,
      error: this.error,
    };
  }

  async _createLandmarkerInstance(vision, modelBytes, delegate, runningMode) {
    return PoseLandmarker.createFromOptions(vision, {
      baseOptions: {
        modelAssetBuffer: modelBytes,
        delegate,
      },
      runningMode,
      numPoses: 3,
      minPoseDetectionConfidence: 0.38,
      minPosePresenceConfidence: 0.38,
      minTrackingConfidence: 0.38,
    });
  }

  async setRunningMode(mode = 'VIDEO') {
    const target = mode === 'VIDEO' ? 'VIDEO' : 'IMAGE';
    if (!this.available || !this.landmarker) {
      this._runningMode = target;
      this.diagnostics.runningMode = target;
      return false;
    }
    if (this._runningMode === target && !this._needsVideoReset) {
      return true;
    }
    // Prefer switching via cached buffers when resetting VIDEO graph timestamps cleanly
    if (this._cachedVision && this._cachedModelBytes && this.delegate) {
      try {
        try { this.landmarker.close(); } catch { /* ignore */ }
        this.landmarker = await this._createLandmarkerInstance(
          this._cachedVision,
          this._cachedModelBytes,
          this.delegate,
          target
        );
        this._runningMode = target;
        this._lastVideoTsMs = -1;
        this._needsVideoReset = false;
        this.diagnostics.runningMode = target;
        this.statusLabelKo = `활성 (${this.delegate} · ${this.simdMode} · ${target})`;
        return true;
      } catch (err) {
        this.diagnostics.lastError = err?.message || String(err);
      }
    }
    // Fallback: try setOptions if supported
    if (typeof this.landmarker.setOptions === 'function') {
      try {
        await this.landmarker.setOptions({ runningMode: target });
        this._runningMode = target;
        this._lastVideoTsMs = -1;
        this._needsVideoReset = false;
        this.diagnostics.runningMode = target;
        this.statusLabelKo = `활성 (${this.delegate} · ${this.simdMode} · ${target})`;
        return true;
      } catch (err) {
        this.diagnostics.lastError = err?.message || String(err);
      }
    }
    return false;
  }

  async _loadFromChunks(useSimd, onStatus) {
    onStatus?.('관절 AI 매니페스트 확인 중…');
    const manRes = await fetch(`${CHUNK_BASE}/manifest.json`, { cache: 'no-cache' });
    if (!manRes.ok) {
      throw new Error(`manifest.json 로드 실패 (${manRes.status})`);
    }
    const manifest = await manRes.json();
    if (!manifest?.assets) {
      throw new Error('manifest.json 형식이 올바르지 않습니다.');
    }
    if (manifest.packageVersion !== SUPPORTED_MP_VERSION) {
      throw new Error(`MediaPipe 버전 불일치 (번들 ${manifest.packageVersion} / 앱 ${SUPPORTED_MP_VERSION})`);
    }
    this.modelVersion = manifest.packageVersion;

    const jsKey = useSimd ? 'vision_wasm_internal.js' : 'vision_wasm_nosimd_internal.js';
    const wasmKey = useSimd ? 'vision_wasm_internal.wasm' : 'vision_wasm_nosimd_internal.wasm';
    const modelKey = 'pose_landmarker_lite.task';
    const modeLabel = useSimd ? 'SIMD' : 'non-SIMD';

    // Verify loader JS integrity (small ~315KB file loaded directly via URL)
    onStatus?.(`관절 AI 로더(${modeLabel}) 무결성 검증 중…`);
    await reassembleVerifiedAsset(manifest.assets[jsKey], CHUNK_BASE);

    // Reassemble & verify WASM chunks (each <= 2MB)
    onStatus?.(`WASM(${modeLabel}) 분할 파일 검증·재조립 중…`);
    const wasmBytes = await reassembleVerifiedAsset(manifest.assets[wasmKey], CHUNK_BASE);

    // Reassemble & verify model chunks (each <= 2MB)
    onStatus?.('관절 모델 검증·재조립 중…');
    const modelBytes = await reassembleVerifiedAsset(manifest.assets[modelKey], CHUNK_BASE);

    this.integrityOk = true;
    if (this._wasmBlobUrl) {
      URL.revokeObjectURL(this._wasmBlobUrl);
      this._wasmBlobUrl = null;
    }
    const wasmBlob = new Blob([wasmBytes], { type: 'application/wasm' });
    this._wasmBlobUrl = URL.createObjectURL(wasmBlob);

    return {
      vision: {
        wasmLoaderPath: `${CHUNK_BASE}/${jsKey}`,
        wasmBinaryPath: this._wasmBlobUrl,
      },
      modelBytes,
      simdMode: modeLabel,
    };
  }

  async init(onStatus = null, options = {}) {
    const desiredMode = options.runningMode === 'VIDEO' ? 'VIDEO' : (this._runningMode || 'IMAGE');
    if (this.available && this.landmarker) {
      if (options.runningMode && (this._runningMode !== desiredMode || this._needsVideoReset)) {
        await this.setRunningMode(desiredMode);
      }
      return true;
    }
    if (this.loading) return false;
    this.loading = true;
    this.error = null;
    this.integrityOk = false;
    this.statusCode = 'loading';
    this.statusLabelKo = '관절 AI 로딩 중…';

    const hasSimd = await detectWasmSimd();
    const simdCandidates = hasSimd ? [true, false] : [false];

    try {
      for (const useSimd of simdCandidates) {
        try {
          const { vision, modelBytes, simdMode } = await this._loadFromChunks(useSimd, onStatus);
          for (const delegate of ['GPU', 'CPU']) {
            try {
              onStatus?.(`관절 AI 초기화 중 (${delegate} · ${simdMode} · ${desiredMode})…`);
              this.landmarker = await this._createLandmarkerInstance(vision, modelBytes, delegate, desiredMode);
              this._cachedVision = vision;
              this._cachedModelBytes = modelBytes;
              this._runningMode = desiredMode;
              this._lastVideoTsMs = -1;
              this._needsVideoReset = false;
              this.delegate = delegate;
              this.simdMode = simdMode;
              this.available = true;
              this.loading = false;
              this.statusCode = 'ready';
              this.diagnostics = this._createEmptyDiagnostics(desiredMode);
              this.statusLabelKo = `활성 (${delegate} · ${simdMode} · ${desiredMode})`;
              return true;
            } catch (err) {
              this.error = err?.message || String(err);
            }
          }
        } catch (err) {
          this.error = err?.message || String(err);
        }
      }

      // If chunk load somehow isn't present in a bare test environment, leave unavailable honestly
      this.available = false;
      this.loading = false;
      this.statusCode = 'failed';
      this.statusLabelKo = `초기화 실패 (${this.error ? this.error.slice(0, 32) : '알 수 없음'})`;
      return false;
    } catch (err) {
      this.error = err?.message || String(err);
      this.available = false;
      this.loading = false;
      this.statusCode = 'failed';
      this.statusLabelKo = `초기화 실패 (${this.error.slice(0, 32)})`;
      return false;
    }
  }

  _ensureCanvas(key, w, h) {
    if (!this[key]) {
      if (typeof OffscreenCanvas !== 'undefined') this[key] = new OffscreenCanvas(w, h);
      else if (typeof document !== 'undefined') this[key] = document.createElement('canvas');
      else return null;
    }
    this[key].width = w;
    this[key].height = h;
    return this[key];
  }

  _runOnRoi(canvas, width, height, prevBbox) {
    if (!prevBbox || (typeof OffscreenCanvas === 'undefined' && typeof document === 'undefined')) return null;
    const srcW = canvas.width || width;
    const srcH = canvas.height || height;
    const padX = Math.max(0.10, prevBbox.w * 0.35);
    const padY = Math.max(0.10, prevBbox.h * 0.30);
    const rx0 = Math.max(0, (prevBbox.minX - padX) * srcW);
    const ry0 = Math.max(0, (prevBbox.minY - padY) * srcH);
    const rx1 = Math.min(srcW, (prevBbox.maxX + padX) * srcW);
    const ry1 = Math.min(srcH, (prevBbox.maxY + padY) * srcH);
    const rw = rx1 - rx0;
    const rh = ry1 - ry0;
    if (rw < 80 || rh < 80 || (rw >= srcW * 0.90 && rh >= srcH * 0.90)) return null;

    const rc = this._ensureCanvas('_roiCanvas', Math.ceil(rw), Math.ceil(rh));
    const rCtx = rc?.getContext?.('2d', { willReadFrequently: true, alpha: false });
    if (!rCtx) return null;

    if (typeof rCtx.setTransform === 'function' && typeof rCtx.resetTransform === 'function' && rCtx.canvas) {
      // Aspect-preserving square affine crop with black padding + exact analytical inverse
      const targetSize = Math.min(512, Math.max(256, Math.ceil(Math.max(rw, rh))));
      rc.width = targetSize;
      rc.height = targetSize;
      const inv = warpCanvasForPose(rCtx, canvas, { x: rx0, y: ry0, w: rw, h: rh }, 0);
      const res = this.landmarker.detect(rc);
      if (!res?.landmarks?.length) return null;
      return res.landmarks.map((pose) =>
        pose.map((lm) => {
          const mapped = inv(lm);
          return {
            ...lm,
            x: mapped.x / srcW,
            y: mapped.y / srcH,
          };
        })
      );
    }

    // Minimal canvas fallback (preserves exact source dimension clipping)
    const ix0 = Math.floor(rx0);
    const iy0 = Math.floor(ry0);
    const iw = Math.min(srcW - ix0, Math.ceil(rw));
    const ih = Math.min(srcH - iy0, Math.ceil(rh));
    rc.width = iw;
    rc.height = ih;
    rCtx.drawImage(canvas, ix0, iy0, iw, ih, 0, 0, iw, ih);
    const res = this.landmarker.detect(rc);
    if (!res?.landmarks?.length) return null;
    return res.landmarks.map((pose) =>
      pose.map((lm) => ({
        ...lm,
        x: (ix0 + lm.x * iw) / srcW,
        y: (iy0 + lm.y * ih) / srcH,
      }))
    );
  }

  async ensureRescueLandmarker() {
    if (this._rescueLandmarker) return this._rescueLandmarker;
    if (!this._cachedVision || !this._cachedModelBytes) return null;
    try {
      this._rescueLandmarker = await this._createLandmarkerInstance(
        this._cachedVision,
        this._cachedModelBytes,
        this.delegate || 'CPU',
        'IMAGE'
      );
      return this._rescueLandmarker;
    } catch (err) {
      this.diagnostics.lastError = err?.message || String(err);
      return null;
    }
  }

  _canAttemptRotationRescue() {
    if (this._rescueCooldown > 0) {
      this._rescueCooldown--;
      return false;
    }
    return true;
  }

  _runRotationRescue(canvas, width, height, exerciseId, selCtx, lmHandle) {
    if (!lmHandle || typeof lmHandle.detect !== 'function') return null;
    const srcW = canvas.width || width;
    const srcH = canvas.height || height;
    const supine = ['bench', 'leg_press', 'hack_squat'].includes(exerciseId);
    const baseAngles = supine ? [-90, 90] : [-25, 25];
    const angles = this._lastSuccessRescueDeg !== null && baseAngles.includes(this._lastSuccessRescueDeg)
      ? [this._lastSuccessRescueDeg, ...baseAngles.filter((a) => a !== this._lastSuccessRescueDeg)]
      : baseAngles;
    const side = Math.min(512, Math.max(256, Math.max(srcW, srcH)));
    const wc = this._ensureCanvas('_warpCanvas', side, side);
    const wCtx = wc?.getContext?.('2d', { willReadFrequently: true, alpha: false });
    if (!wCtx) return null;

    for (const deg of angles) {
      this.diagnostics.rotationRescueAttempts++;
      const inv = warpCanvasForPose(wCtx, canvas, { x: 0, y: 0, w: srcW, h: srcH }, deg);
      const res = lmHandle.detect(wc);
      const poses = res?.landmarks || [];
      if (poses.length === 0) continue;
      const mappedPoses = poses.map((pose) =>
        pose.map((lm) => {
          const mp = inv(lm);
          return { ...lm, x: mp.x / srcW, y: mp.y / srcH };
        })
      );
      const picked = selectBestPoseCandidate(mappedPoses, width, height, selCtx);
      if (picked) {
        this.diagnostics.rotationRescueHits++;
        this._consecutiveRescueMisses = 0;
        this._rescueCooldown = 0;
        this._lastSuccessRescueDeg = deg;
        return { chosen: picked, rotationRescueDeg: deg, rawPoseCount: poses.length };
      }
    }
    this._consecutiveRescueMisses++;
    if (this._consecutiveRescueMisses >= 2) {
      this._rescueCooldown = 14;
    }
    return null;
  }

  _computeFlowFallback(currThumb, currTimeSec, idConflict) {
    if (idConflict || !currThumb || !this._prevThumb || !this._prevValidPose?.joints) return null;
    const dt = Number.isFinite(currTimeSec) && Number.isFinite(this._prevValidTime)
      ? currTimeSec - this._prevValidTime
      : Infinity;
    if (!(dt > 0 && dt <= 0.18)) return null;

    const flowJoints = {};
    let count = 0;
    for (const jKey of ['shoulder', 'elbow', 'wrist', 'hip', 'knee', 'ankle']) {
      const prevPt = this._prevValidPose.joints[jKey];
      if (!prevPt || !isLandmarkReliable(prevPt)) continue;
      const est = trackJointOpticalFlow(this._prevThumb, currThumb, prevPt);
      if (est) {
        flowJoints[jKey] = est;
        count++;
      }
    }
    if (count > 0) this.diagnostics.flowEstimatedJoints += count;
    return count > 0 ? flowJoints : null;
  }

  _finalizePoseResult(chosen, width, height, sideMode, context, rawPoseCount, rotationRescueDeg, thumb, currTimeSec) {
    const metrics = extractJointMetrics(chosen.landmarks, width, height, sideMode, {
      barOcclusionZone: context.barOcclusionZone || null,
      preferUpper: Boolean(context.preferUpper),
      bodyRegion: context.bodyRegion || (context.preferUpper ? 'upper' : 'lower'),
      prevSide: context.prevSide || this._lastSide,
    });

    const flowJoints = {};
    const dt = Number.isFinite(currTimeSec) && Number.isFinite(this._prevValidTime)
      ? currTimeSec - this._prevValidTime
      : Infinity;
    if (metrics.valid && thumb && this._prevThumb && this._prevValidPose?.joints && dt > 0 && dt <= 0.18) {
      for (const jKey of ['shoulder', 'elbow', 'wrist', 'hip', 'knee', 'ankle']) {
        if (metrics.joints?.[jKey]) continue;
        const prevPt = this._prevValidPose.joints[jKey];
        if (!prevPt || !isLandmarkReliable(prevPt)) continue;
        const est = trackJointOpticalFlow(this._prevThumb, thumb, prevPt);
        if (est) {
          flowJoints[jKey] = est;
          if (metrics.jointStatus) metrics.jointStatus[jKey] = 'flow_estimated';
          this.diagnostics.flowEstimatedJoints++;
        }
      }
    }

    if (metrics.valid && metrics.bbox) {
      this._lastLifterBbox = metrics.bbox;
      if (metrics.side) this._lastSide = metrics.side;
      this._prevValidPose = { joints: metrics.joints, side: metrics.side };
      this._prevValidTime = Number.isFinite(currTimeSec) ? currTimeSec : this._prevValidTime;
      this.diagnostics.validFrames++;
    } else {
      this.diagnostics.droppedByJointThresholdFrames++;
    }

    return {
      ...metrics,
      athleteId: metrics.valid ? 'A1' : null,
      rotationRescueDeg,
      flowJoints: Object.keys(flowJoints).length > 0 ? flowJoints : null,
      lifterBbox: chosen.bbox,
      rejectedCandidates: chosen.rejectedCount || 0,
      rawPoseCount,
      dropReason: metrics.valid ? null : 'joint_threshold',
    };
  }

  _filterByIdentity(poses, chosen, width, height, context, thumb) {
    if (!this._identity) {
      if (context.manualLifterSeed || context.manualLifterRoi || poses.length > 1) {
        this._identity = new AthleteIdentityTracker(
          width,
          height,
          context.manualLifterSeed || null,
          context.manualLifterRoi || null
        );
      }
    }
    if (!this._identity || !Array.isArray(poses) || poses.length === 0) {
      return { chosen, idConflict: false };
    }
    const items = [];
    for (const lms of poses) {
      const bb = computeNormBbox(lms, CAND_VIS_THRESH, CAND_PRES_THRESH);
      if (!bb) continue;
      items.push({
        x: bb.minX * width,
        y: bb.minY * height,
        w: Math.max(1, bb.w * width),
        h: Math.max(1, bb.h * height),
        score: Math.min(1, bb.count / 12),
        _lms: lms,
        _bb: bb,
      });
    }
    if (items.length === 0) return { chosen, idConflict: false };
    const picked = this._identity.choose(items, thumb);
    if (picked?.ambiguous) {
      return { chosen: null, idConflict: true };
    }
    if (!picked) {
      // Only enforce hard rejection when user explicitly seeded/locked ROI or multiple people exist
      if (this._identity.seed || this._identity.manualRoi || poses.length > 1) {
        return { chosen: null, idConflict: true };
      }
      return { chosen, idConflict: false };
    }
    this._identity.accept(picked);
    return {
      chosen: { landmarks: picked.b._lms, bbox: picked.b._bb, score: picked.score, rejectedCount: Math.max(0, poses.length - 1) },
      idConflict: false,
    };
  }

  detect(canvas, width, height, sideMode = 'auto', context = {}) {
    if (!this.available || !this.landmarker) {
      return { valid: false, poseStatus: 'model_unavailable', side: null, confidence: 0, joints: null, jointStatus: null, angles: null, landmarks: null, rawPoseCount: 0, dropReason: 'model_unavailable' };
    }
    this.diagnostics.rawFramesAttempted++;
    const currTimeSec = Number.isFinite(context.timestampMs) ? context.timestampMs / 1000 : null;
    const allowRescue = context.enableRotationRescue !== undefined ? Boolean(context.enableRotationRescue) : this.enableRotationRescue;
    const thumb = makePoseThumbnail(canvas, 384, this._thumbCanvas, width);

    try {
      const prevBbox = context.prevBbox || this._lastLifterBbox;
      const selCtx = { ...context, prevBbox };
      let chosen = null;
      let rawPoseCount = 0;
      let posesFound = [];
      let rotationRescueDeg = 0;
      let idConflict = false;

      if (this._runningMode === 'VIDEO' && typeof this.landmarker.detectForVideo === 'function') {
        const rawTs = Number.isFinite(context.timestampMs) ? Math.round(context.timestampMs) : (this._lastVideoTsMs + 33);
        const tsMs = Math.max(this._lastVideoTsMs + 1, rawTs);
        const result = this.landmarker.detectForVideo(canvas, tsMs);
        this._lastVideoTsMs = tsMs;
        posesFound = result?.landmarks || [];
        rawPoseCount = posesFound.length;
        if (rawPoseCount > 0) {
          this.diagnostics.rawModelDetectedFrames++;
          chosen = selectBestPoseCandidate(posesFound, width, height, selCtx);
        } else {
          this.diagnostics.rawModelZeroFrames++;
        }
      } else {
        if (prevBbox) {
          const roiPoses = this._runOnRoi(canvas, width, height, prevBbox);
          if (roiPoses && roiPoses.length > 0) {
            posesFound = roiPoses;
            rawPoseCount = roiPoses.length;
            chosen = selectBestPoseCandidate(roiPoses, width, height, selCtx);
          }
          if (!chosen) {
            this._roiConsecutiveMisses++;
            if (this._roiConsecutiveMisses >= 2) {
              this._lastLifterBbox = null;
              this._roiConsecutiveMisses = 0;
            }
          } else {
            this._roiConsecutiveMisses = 0;
          }
        }
        if (!chosen) {
          const result = this.landmarker.detect(canvas);
          const poses = result?.landmarks || [];
          if (poses.length > 0) posesFound = poses;
          rawPoseCount = Math.max(rawPoseCount, poses.length);
          if (poses.length > 0) {
            chosen = selectBestPoseCandidate(poses, width, height, selCtx);
          }
        }
        if (rawPoseCount > 0) this.diagnostics.rawModelDetectedFrames++;
        else this.diagnostics.rawModelZeroFrames++;
      }

      if (chosen && posesFound.length > 0) {
        const idRes = this._filterByIdentity(posesFound, chosen, width, height, context, thumb);
        chosen = idRes.chosen;
        idConflict = idRes.idConflict;
      }

      // Reset rescue cooldown whenever primary upright detection succeeds
      if (chosen && !idConflict) {
        this._consecutiveRescueMisses = 0;
        this._rescueCooldown = 0;
      }

      // Sync rotation rescue in IMAGE mode (or when rescue handle is already cached in VIDEO mode)
      const rescueEligible = !chosen && !idConflict && allowRescue && this._canAttemptRotationRescue();
      if (rescueEligible) {
        const lmHandle = this._runningMode === 'IMAGE' ? this.landmarker : this._rescueLandmarker;
        if (lmHandle) {
          const rescued = this._runRotationRescue(canvas, width, height, context.exerciseId, selCtx, lmHandle);
          if (rescued) {
            chosen = rescued.chosen;
            rotationRescueDeg = rescued.rotationRescueDeg;
            rawPoseCount = Math.max(rawPoseCount, rescued.rawPoseCount);
          }
        }
      }

      if (!chosen) {
        const dropReason = idConflict ? 'id_conflict' : (rawPoseCount > 0 ? 'candidate_filter' : 'model_zero_poses');
        if (idConflict) this.diagnostics.droppedByIdConflictFrames++;
        else if (dropReason === 'candidate_filter') this.diagnostics.droppedByCandidateFilterFrames++;
        const flowJoints = this._computeFlowFallback(thumb, currTimeSec, idConflict);
        this._prevThumb = thumb;
        return {
          valid: false,
          poseStatus: 'not_detected',
          athleteId: null,
          side: null,
          confidence: 0,
          joints: null,
          jointStatus: null,
          flowJoints,
          angles: null,
          landmarks: null,
          rotationRescueDeg: 0,
          rawPoseCount,
          dropReason,
          needsRotationRescue: rescueEligible && this._runningMode === 'VIDEO' && !this._rescueLandmarker,
        };
      }

      const out = this._finalizePoseResult(chosen, width, height, sideMode, context, rawPoseCount, rotationRescueDeg, thumb, currTimeSec);
      this._prevThumb = thumb;
      return out;
    } catch (err) {
      this.diagnostics.lastError = err?.message || String(err);
      this.diagnostics.rawModelZeroFrames++;
      this._prevThumb = thumb;
      return {
        valid: false,
        poseStatus: 'not_detected',
        side: null,
        confidence: 0,
        joints: null,
        jointStatus: null,
        angles: null,
        landmarks: null,
        rawPoseCount: 0,
        dropReason: 'exception',
      };
    }
  }

  /**
   * Async wrapper for VIDEO mode callers: performs synchronous detect() and lazily
   * spawns an IMAGE-mode rescue handle ONLY on a miss so VIDEO graph timestamps remain clean.
   */
  async detectWithRescue(canvas, width, height, sideMode = 'auto', context = {}) {
    const first = this.detect(canvas, width, height, sideMode, context);
    if (first?.valid || !first?.needsRotationRescue) return first;
    const lmHandle = await this.ensureRescueLandmarker();
    if (!lmHandle) return first;

    const currTimeSec = Number.isFinite(context.timestampMs) ? context.timestampMs / 1000 : null;
    const selCtx = { ...context, prevBbox: context.prevBbox || this._lastLifterBbox };
    const rescued = this._runRotationRescue(canvas, width, height, context.exerciseId, selCtx, lmHandle);
    if (!rescued) return first;

    if (first.dropReason === 'candidate_filter' && this.diagnostics.droppedByCandidateFilterFrames > 0) {
      this.diagnostics.droppedByCandidateFilterFrames--;
    }
    const thumb = this._prevThumb || makePoseThumbnail(canvas, 384, this._thumbCanvas, width);
    return this._finalizePoseResult(
      rescued.chosen,
      width,
      height,
      sideMode,
      context,
      Math.max(first.rawPoseCount || 0, rescued.rawPoseCount || 0),
      rescued.rotationRescueDeg,
      thumb,
      currTimeSec
    );
  }

  dispose() {
    try {
      this.landmarker?.close();
    } catch {
      // ignore
    }
    try {
      this._rescueLandmarker?.close();
    } catch {
      // ignore
    }
    if (this._wasmBlobUrl) {
      URL.revokeObjectURL(this._wasmBlobUrl);
      this._wasmBlobUrl = null;
    }
    this.landmarker = null;
    this._rescueLandmarker = null;
    this._cachedVision = null;
    this._cachedModelBytes = null;
    this._lastVideoTsMs = -1;
    this._needsVideoReset = false;
    this._identity = null;
    this._prevThumb = null;
    this._prevValidPose = null;
    this._prevValidTime = null;
    this._consecutiveRescueMisses = 0;
    this._rescueCooldown = 0;
    this._lastSuccessRescueDeg = null;
    this.available = false;
    this._lastLifterBbox = null;
    this._roiCanvas = null;
    this._warpCanvas = null;
    this._thumbCanvas = null;
    this.statusCode = 'idle';
    this.statusLabelKo = '관절 AI 대기';
  }
}

/**
 * Non-destructive export adapter emitting BARPATH Pose Lab v1 compatible schema (`barpath.pose/1`).
 * Does NOT alter BARPATH AI internal storage or analysis objects.
 */
export function toPoseLabSchema(analysis) {
  const width = analysis?.width || 640;
  const height = analysis?.height || 480;
  const framesSrc = Array.isArray(analysis?.frames) ? analysis.frames : [];
  const lmMap = {
    LS: LM.L_SHOULDER, RS: LM.R_SHOULDER,
    LE: LM.L_ELBOW, RE: LM.R_ELBOW,
    LW: LM.L_WRIST, RW: LM.R_WRIST,
    LH: LM.L_HIP, RH: LM.R_HIP,
    LK: LM.L_KNEE, RK: LM.R_KNEE,
    LA: LM.L_ANKLE, RA: LM.R_ANKLE,
    LF: LM.L_FOOT, RF: LM.R_FOOT,
  };
  const sideKeyMap = {
    shoulder: ['LS', 'RS'],
    elbow: ['LE', 'RE'],
    wrist: ['LW', 'RW'],
    hip: ['LH', 'RH'],
    knee: ['LK', 'RK'],
    ankle: ['LA', 'RA'],
    foot: ['LF', 'RF'],
  };

  const frames = framesSrc.map((f, idx) => {
    const p = f?.pose;
    const t = Number.isFinite(f?.time) ? f.time : idx / 24;
    const joints = {};
    let directCount = 0;
    let flowCount = 0;

    for (const [code, lmId] of Object.entries(lmMap)) {
      const lm = p?.landmarks?.[lmId];
      const baseName = Object.entries(sideKeyMap).find(([, pair]) => pair.includes(code))?.[0];
      const isActiveSide = baseName && ((code.startsWith('L') && p?.side === 'left') || (code.startsWith('R') && p?.side === 'right'));
      const jSt = isActiveSide ? p?.jointStatus?.[baseName] : null;
      const flowPt = isActiveSide ? p?.flowJoints?.[baseName] : null;

      if (jSt === 'manual_hidden') {
        joints[code] = { t, x: null, y: null, u: null, v: null, confidence: null, visibility: null, occlusion: 'manual-hidden', direct: false, estimated: false, interpolated: false, manual: true, source: 'hidden', reason: 'user', reliable: false };
      } else if (isActiveSide && p?.joints?.[baseName]?.manual) {
        const mp = p.joints[baseName];
        joints[code] = { t, x: Math.round(mp.x * 1000) / 1000, y: Math.round(mp.y * 1000) / 1000, u: mp.x / width, v: mp.y / height, confidence: 1, visibility: 1, occlusion: 'visible', direct: false, estimated: false, interpolated: false, manual: true, source: 'manual', reason: 'user', reliable: true };
      } else if (lm && isLandmarkReliable(lm) && !p?.interpolated) {
        directCount++;
        joints[code] = { t, x: Math.round(lm.x * 1000) / 1000, y: Math.round(lm.y * 1000) / 1000, u: lm.x / width, v: lm.y / height, confidence: Math.round(Math.min(lm.visibility ?? 1, lm.presence ?? 1) * 1000) / 1000, visibility: lm.visibility ?? null, occlusion: 'unknown', direct: true, estimated: false, interpolated: false, manual: false, source: 'model', reason: null, reliable: true };
      } else if (flowPt) {
        flowCount++;
        joints[code] = { t, x: Math.round(flowPt.x * 1000) / 1000, y: Math.round(flowPt.y * 1000) / 1000, u: flowPt.x / width, v: flowPt.y / height, confidence: Math.round((flowPt.confidence ?? 0) * 1000) / 1000, visibility: null, occlusion: 'suspected', direct: false, estimated: true, interpolated: false, manual: false, source: 'flow', reason: 'occlusion_bridge', reliable: false };
      } else {
        joints[code] = { t, x: null, y: null, u: null, v: null, confidence: null, visibility: lm?.visibility ?? null, occlusion: jSt === 'occluded' ? 'suspected' : 'unknown', direct: false, estimated: false, interpolated: false, manual: false, source: 'missing', reason: jSt || 'no-pose', reliable: false };
      }
    }

    return {
      index: f?.frameIdx ?? idx,
      t,
      athleteId: p?.athleteId || (p?.valid ? 'A1' : null),
      status: p?.valid ? (directCount >= 6 ? 'tracked' : 'partial') : (flowCount > 0 ? 'estimated' : 'lost'),
      directCount,
      flowCount,
      rotationRescueDeg: p?.rotationRescueDeg || 0,
      joints,
      metrics: {
        space: 'display-2D',
        angles3D: null,
        angles2D: p?.angles ? { ...p.angles } : {},
        omegaDegSec: p?.omegaDegSec ? { ...p.omegaDegSec } : {},
      },
      warnings: Array.isArray(p?.warnings) ? [...p.warnings] : [],
    };
  });

  return {
    schema: 'barpath.pose/1',
    appVersion: '7.2.1',
    exercise: analysis?.exerciseId || 'custom',
    model: 'mediapipe-pose-lite',
    track: { width, height, rotation: 0 },
    timeline: frames.map((f) => f.t),
    frames,
    diagnostics: {
      pose: analysis?.poseDiagnostics || null,
      tracker: analysis?.trackerDiagnostics || null,
      cameraView: analysis?.poseSummary?.cameraView || null,
    },
    warnings: [],
  };
}
