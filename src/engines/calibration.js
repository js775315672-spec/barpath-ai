/**
 * Distance calibration, tilt correction, and background camera translation stabilization.
 */

import { computeMedian } from './signal.js';

export function calibrateByPlateDiameter(pxDiameter, plateDiameterMm = 450, refDims = null) {
  if (!Number.isFinite(pxDiameter) || pxDiameter < 8 || !Number.isFinite(plateDiameterMm) || plateDiameterMm <= 0) {
    return null;
  }
  const cal = {
    mmPerPx: plateDiameterMm / pxDiameter,
    method: 'plate',
    referenceMm: plateDiameterMm,
    referencePx: pxDiameter,
    warning: '원판과 추적점 깊이가 다르거나 카메라 각도가 크면 오차가 발생할 수 있습니다.',
  };
  if (Number.isFinite(refDims?.width) && refDims.width > 0) {
    cal.refWidth = refDims.width;
    cal.refHeight = Number.isFinite(refDims.height) && refDims.height > 0 ? refDims.height : null;
  }
  return cal;
}

export function calibrateByPlateEllipse(majorPx, minorPx, plateDiameterMm = 450, refDims = null) {
  if (
    !Number.isFinite(majorPx) || majorPx < 8 ||
    !Number.isFinite(minorPx) || minorPx < 4 ||
    !Number.isFinite(plateDiameterMm) || plateDiameterMm <= 0
  ) {
    return null;
  }
  const maj = Math.max(majorPx, minorPx);
  const min = Math.min(majorPx, minorPx);
  const aspectRatio = Math.max(0.25, Math.min(1, min / maj));
  const obliquityDeg = (Math.acos(aspectRatio) * 180) / Math.PI;
  const naiveHorizontalErrorPct = aspectRatio > 0.25 ? ((1 / aspectRatio) - 1) * 100 : null;
  const viewAngle = obliquityDeg <= 15 ? 'side_90' : obliquityDeg <= 55 ? 'oblique_45' : 'front_0';
  const perspectiveUncertaintyPct = Math.round(Math.max(2, obliquityDeg * 0.28) * 10) / 10;
  const confidenceLevel = obliquityDeg <= 20 ? 'high' : obliquityDeg <= 45 ? 'moderate' : 'low';
  const warning = obliquityDeg > 20
    ? `사선 촬영 추정 (${obliquityDeg.toFixed(0)}°): 타원 장축 기준으로 보정해 수평 단축 오차(약 +${(naiveHorizontalErrorPct ?? 0).toFixed(1)}%)를 줄였습니다. 다만 바벨 이동 중 카메라 거리(깊이) 변화가 있으면 ±${perspectiveUncertaintyPct}% 수준의 불확실성이 남습니다.`
    : '원판과 추적점 깊이가 다르거나 카메라 각도가 크면 오차가 발생할 수 있습니다.';

  const cal = {
    mmPerPx: plateDiameterMm / maj,
    method: 'plate_ellipse',
    referenceMm: plateDiameterMm,
    referencePx: maj,
    majorPx: maj,
    minorPx: min,
    aspectRatio,
    obliquityDeg: Math.round(obliquityDeg * 10) / 10,
    naiveHorizontalErrorPct: naiveHorizontalErrorPct !== null ? Math.round(naiveHorizontalErrorPct * 10) / 10 : null,
    viewAngle,
    perspectiveUncertaintyPct,
    confidenceLevel,
    warning,
  };
  if (Number.isFinite(refDims?.width) && refDims.width > 0) {
    cal.refWidth = refDims.width;
    cal.refHeight = Number.isFinite(refDims.height) && refDims.height > 0 ? refDims.height : null;
  }
  return cal;
}

export function calibrateByTwoPoints(p1, p2, realDistanceMm, refDims = null) {
  if (
    !p1 || !p2 ||
    !Number.isFinite(p1.x) || !Number.isFinite(p1.y) ||
    !Number.isFinite(p2.x) || !Number.isFinite(p2.y) ||
    !Number.isFinite(realDistanceMm) || realDistanceMm <= 0
  ) {
    return null;
  }
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const pxDist = Math.hypot(dx, dy);
  if (!Number.isFinite(pxDist) || pxDist < 8) return null;
  const cal = {
    mmPerPx: realDistanceMm / pxDist,
    method: 'two_point',
    referenceMm: realDistanceMm,
    referencePx: pxDist,
    p1: { x: p1.x, y: p1.y },
    p2: { x: p2.x, y: p2.y },
    warning: '두 지점이 측정 평면(바벨 면)과 같은 깊이에 있을 때 가장 정확합니다.',
  };
  if (Number.isFinite(refDims?.width) && refDims.width > 0) {
    cal.refWidth = refDims.width;
    cal.refHeight = Number.isFinite(refDims.height) && refDims.height > 0 ? refDims.height : null;
  }
  return cal;
}

/**
 * Scales calibration mmPerPx from its recorded reference width to targetWidth
 * so Fast Preview (480px) and Precision (640px) report identical real-world distances.
 */
export function scaleCalibrationForWidth(calibration, targetWidth) {
  if (
    !calibration ||
    !Number.isFinite(calibration.mmPerPx) ||
    calibration.mmPerPx <= 0 ||
    !Number.isFinite(calibration.refWidth) ||
    calibration.refWidth <= 0 ||
    !Number.isFinite(targetWidth) ||
    targetWidth <= 0
  ) {
    return calibration;
  }
  const factor = calibration.refWidth / targetWidth;
  if (Math.abs(factor - 1) < 1e-6) return calibration;
  return {
    ...calibration,
    mmPerPx: calibration.mmPerPx * factor,
    referencePx: Number.isFinite(calibration.referencePx)
      ? calibration.referencePx / factor
      : calibration.referencePx,
    majorPx: Number.isFinite(calibration.majorPx)
      ? calibration.majorPx / factor
      : calibration.majorPx,
    minorPx: Number.isFinite(calibration.minorPx)
      ? calibration.minorPx / factor
      : calibration.minorPx,
    refWidth: targetWidth,
    refHeight: Number.isFinite(calibration.refHeight)
      ? Math.round(calibration.refHeight / factor)
      : calibration.refHeight,
  };
}

/**
 * Converts pixels to meters. Strictly returns null if calibration is missing.
 */
export function toRealWorldMeters(pxVal, calibration) {
  if (!Number.isFinite(pxVal) || !calibration || !Number.isFinite(calibration.mmPerPx) || calibration.mmPerPx <= 0) {
    return null;
  }
  return (pxVal * calibration.mmPerPx) / 1000;
}

export function toRealWorldCm(pxVal, calibration) {
  const m = toRealWorldMeters(pxVal, calibration);
  return m === null ? null : m * 100;
}

/**
 * Rotates a point around (cx, cy) to compensate for camera tilt (degrees).
 */
export function rotatePoint(x, y, tiltDeg, cx, cy) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { x: null, y: null };
  if (!Number.isFinite(tiltDeg) || Math.abs(tiltDeg) < 1e-4) return { x, y };
  const rad = (-tiltDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = x - cx;
  const dy = y - cy;
  return {
    x: cx + dx * cos - dy * sin,
    y: cy + dx * sin + dy * cos,
  };
}

function patchZNCC(gray, w, h, tmpl, tw, th, cx, cy) {
  const halfW = Math.floor(tw / 2);
  const halfH = Math.floor(th / 2);
  const x0 = Math.round(cx) - halfW;
  const y0 = Math.round(cy) - halfH;
  if (x0 < 0 || y0 < 0 || x0 + tw > w || y0 + th > h) return -1;

  let sum = 0;
  const n = tw * th;
  for (let dy = 0; dy < th; dy++) {
    const rowOffset = (y0 + dy) * w + x0;
    for (let dx = 0; dx < tw; dx++) {
      sum += gray[rowOffset + dx];
    }
  }
  const mean = sum / n;
  let num = 0;
  let denom = 0;
  let tIdx = 0;
  for (let dy = 0; dy < th; dy++) {
    const rowOffset = (y0 + dy) * w + x0;
    for (let dx = 0; dx < tw; dx++) {
      const d = gray[rowOffset + dx] - mean;
      const t = tmpl[tIdx++];
      num += d * t;
      denom += d * d;
    }
  }
  if (denom < 1e-3) return -1;
  return num / Math.sqrt(denom);
}

function patchCornerness(gray, width, height, cx, cy, r) {
  const x0 = cx - r;
  const y0 = cy - r;
  const size = r * 2 + 1;
  if (x0 < 1 || y0 < 1 || x0 + size >= width - 1 || y0 + size >= height - 1) {
    return { meanGx: 0, meanGy: 0, score: 0 };
  }
  let sumGx = 0;
  let sumGy = 0;
  let count = 0;
  for (let dy = 0; dy < size; dy += 2) {
    const row = (y0 + dy) * width;
    for (let dx = 0; dx < size; dx += 2) {
      const idx = row + x0 + dx;
      sumGx += Math.abs(gray[idx + 1] - gray[idx - 1]);
      sumGy += Math.abs(gray[idx + width] - gray[idx - width]);
      count++;
    }
  }
  const meanGx = count > 0 ? sumGx / count : 0;
  const meanGy = count > 0 ? sumGy / count : 0;
  return { meanGx, meanGy, score: Math.min(meanGx, meanGy) };
}

/**
 * Estimates per-frame camera translation using 4 background 2D corner patches
 * matched directly against immutable frame-0 anchor templates (drift-free).
 */
export class BackgroundStabilizer {
  constructor({ patchRadius = 12, searchRadius = 16, minScore = 0.72, maxStepPx = 8, maxAnchorMadPx = 4 } = {}) {
    this.patchRadius = patchRadius;
    this.searchRadius = searchRadius;
    this.minScore = minScore;
    this.maxStepPx = maxStepPx;
    this.maxAnchorMadPx = maxAnchorMadPx;
    this.anchors = [];
    this.totalDx = 0;
    this.totalDy = 0;
    this.initialized = false;
  }

  init(gray, width, height, targetX = null, targetY = null) {
    this.anchors = [];
    this.totalDx = 0;
    this.totalDy = 0;
    const r = this.patchRadius;
    const size = r * 2 + 1;
    const marginX = Math.max(r + this.searchRadius + 4, Math.round(width * 0.08));
    const marginY = Math.max(r + this.searchRadius + 4, Math.round(height * 0.08));

    const regions = [
      { x: marginX, y: marginY },
      { x: width - marginX, y: marginY },
      { x: marginX, y: height - marginY },
      { x: width - marginX, y: height - marginY },
      { x: Math.round(width * 0.5), y: marginY },
    ];

    const minTargetDist = Math.min(width, height) * 0.25;
    const scanOff = 24;
    const scanStep = 8;

    for (const reg of regions) {
      let best = null;
      for (let oy = -scanOff; oy <= scanOff; oy += scanStep) {
        for (let ox = -scanOff; ox <= scanOff; ox += scanStep) {
          const cx = reg.x + ox;
          const cy = reg.y + oy;
          if (cx - r < 1 || cy - r < 1 || cx + r >= width - 1 || cy + r >= height - 1) continue;
          if (targetX !== null && targetY !== null && Math.hypot(cx - targetX, cy - targetY) < minTargetDist) {
            continue;
          }
          const c = patchCornerness(gray, width, height, cx, cy, r);
          // Require true 2D gradient texture on both axes (reject 1D lines / aperture problem)
          if (c.meanGx >= 4.0 && c.meanGy >= 4.0) {
            if (!best || c.score > best.score) {
              best = { x: cx, y: cy, score: c.score };
            }
          }
        }
      }
      if (!best) continue;

      const x0 = best.x - r;
      const y0 = best.y - r;
      const raw = new Float32Array(size * size);
      let sum = 0;
      let idx = 0;
      for (let dy = 0; dy < size; dy++) {
        for (let dx = 0; dx < size; dx++) {
          const val = gray[(y0 + dy) * width + (x0 + dx)];
          raw[idx++] = val;
          sum += val;
        }
      }
      const mean = sum / raw.length;
      let sq = 0;
      for (let i = 0; i < raw.length; i++) {
        raw[i] -= mean;
        sq += raw[i] * raw[i];
      }
      const std = Math.sqrt(sq / raw.length);
      if (std < 6.0) continue;
      const norm = Math.sqrt(sq);
      for (let i = 0; i < raw.length; i++) raw[i] /= norm;

      this.anchors.push({
        baseX: best.x,
        baseY: best.y,
        tmpl: raw,
        size,
      });
    }
    this.initialized = this.anchors.length >= 2;
    return this.initialized;
  }

  estimate(gray, width, height) {
    if (!this.initialized || this.anchors.length === 0) {
      return { camDx: 0, camDy: 0, totalDx: 0, totalDy: 0, validPatches: 0 };
    }
    const absDxs = [];
    const absDys = [];
    const sr = this.searchRadius;

    for (const a of this.anchors) {
      const predX = Math.round(a.baseX + this.totalDx);
      const predY = Math.round(a.baseY + this.totalDy);
      let bestScore = -1;
      let bestX = predX;
      let bestY = predY;

      for (let dy = -sr; dy <= sr; dy += 2) {
        for (let dx = -sr; dx <= sr; dx += 2) {
          const score = patchZNCC(gray, width, height, a.tmpl, a.size, a.size, predX + dx, predY + dy);
          if (score > bestScore) {
            bestScore = score;
            bestX = predX + dx;
            bestY = predY + dy;
          }
        }
      }
      // 1px refine
      const rx = bestX;
      const ry = bestY;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const score = patchZNCC(gray, width, height, a.tmpl, a.size, a.size, rx + dx, ry + dy);
          if (score > bestScore) {
            bestScore = score;
            bestX = rx + dx;
            bestY = ry + dy;
          }
        }
      }

      if (bestScore >= this.minScore) {
        absDxs.push(bestX - a.baseX);
        absDys.push(bestY - a.baseY);
      }
    }

    if (absDxs.length >= 2) {
      const medAbsDx = computeMedian(absDxs) || 0;
      const medAbsDy = computeMedian(absDys) || 0;
      const madX = computeMedian(absDxs.map((v) => Math.abs(v - medAbsDx))) || 0;
      const madY = computeMedian(absDys.map((v) => Math.abs(v - medAbsDy))) || 0;

      const stepDx = medAbsDx - this.totalDx;
      const stepDy = medAbsDy - this.totalDy;

      if (
        madX <= this.maxAnchorMadPx &&
        madY <= this.maxAnchorMadPx &&
        Math.abs(stepDx) <= this.maxStepPx &&
        Math.abs(stepDy) <= this.maxStepPx
      ) {
        this.totalDx = medAbsDx;
        this.totalDy = medAbsDy;
        return {
          camDx: stepDx,
          camDy: stepDy,
          totalDx: this.totalDx,
          totalDy: this.totalDy,
          validPatches: absDxs.length,
        };
      }
    }

    return {
      camDx: 0,
      camDy: 0,
      totalDx: this.totalDx,
      totalDy: this.totalDy,
      validPatches: absDxs.length,
    };
  }
}

/**
 * Inverts known Brown-Conrady lens distortion via fixed-point iteration.
 * Returns { x, y } unchanged when lens is null/undefined; returns null if unstable or invalid.
 */
export function undistortPoint(x, y, lens = null) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (!lens) return { x, y };
  const { fx, fy, cx, cy, k1 = 0, k2 = 0, k3 = 0, p1 = 0, p2 = 0 } = lens;
  if (
    !Number.isFinite(fx) || fx <= 0 ||
    !Number.isFinite(fy) || fy <= 0 ||
    ![cx, cy, k1, k2, k3, p1, p2].every(Number.isFinite)
  ) {
    return null;
  }
  const u = (x - cx) / fx;
  const v = (y - cy) / fy;
  let a = u;
  let b = v;
  for (let i = 0; i < 20; i++) {
    const r = a * a + b * b;
    const f = 1 + r * (k1 + r * (k2 + k3 * r));
    if (!Number.isFinite(f) || f < 0.1) return null;
    const s = (u - 2 * p1 * a * b - p2 * (r + 2 * a * a)) / f;
    const t = (v - p1 * (r + 2 * b * b) - 2 * p2 * a * b) / f;
    if (Math.hypot(a - s, b - t) < 1e-9) {
      return { x: s * fx + cx, y: t * fy + cy };
    }
    a = s;
    b = t;
  }
  return null;
}

/**
 * Builds an image-to-plane 3x3 homography from 4 ordered coplanar corners and known plane dimensions.
 * Adapted from BARPATH_Tracking_Engine_MAX core/motion.js planarReference().
 */
export function computePlanarHomography(corners, widthPx, heightPx, lens = null) {
  if (
    !Array.isArray(corners) || corners.length !== 4 ||
    !Number.isFinite(widthPx) || widthPx <= 0 ||
    !Number.isFinite(heightPx) || heightPx <= 0
  ) {
    return null;
  }
  const p = corners.map((c) => (c && Number.isFinite(c.x) && Number.isFinite(c.y) ? undistortPoint(c.x, c.y, lens) : null));
  if (p.some((z) => !z)) return null;

  const matrix = [];
  let orientation = 0;
  for (let i = 0; i < 4; i++) {
    const { x, y } = p[i];
    const b = p[(i + 1) % 4];
    const c = p[(i + 2) % 4];
    const cross = (b.x - x) * (c.y - b.y) - (b.y - y) * (c.x - b.x);
    if (Math.abs(cross) < 16 || Math.hypot(b.x - x, b.y - y) < 4 || orientation * cross < 0) {
      return null;
    }
    orientation = Math.sign(cross);
    const u = i === 1 || i === 2 ? widthPx : 0;
    const v = i >= 2 ? heightPx : 0;
    matrix.push(
      [x, y, 1, 0, 0, 0, -u * x, -u * y, u],
      [0, 0, 0, x, y, 1, -v * x, -v * y, v]
    );
  }

  for (let i = 0; i < 8; i++) {
    let best = i;
    for (let j = i + 1; j < 8; j++) {
      if (Math.abs(matrix[j][i]) > Math.abs(matrix[best][i])) best = j;
    }
    [matrix[best], matrix[i]] = [matrix[i], matrix[best]];
    const div = matrix[i][i];
    if (Math.abs(div) < 1e-9) return null;
    for (let j = i; j <= 8; j++) matrix[i][j] /= div;
    for (let k = 0; k < 8; k++) {
      if (k !== i) {
        const f = matrix[k][i];
        for (let j = i; j <= 8; j++) matrix[k][j] -= f * matrix[i][j];
      }
    }
  }
  const H = matrix.map((r) => r[8]).concat(1);
  if (!H.every(Number.isFinite)) return null;
  return { H, widthPx, heightPx };
}

/**
 * Projects an image point into the rectified reference plane defined by computePlanarHomography().
 */
export function rectifyPlanarPoint(pt, plane) {
  if (!plane || !pt) return pt;
  const { H, widthPx: w, heightPx: h } = plane;
  if (
    !Array.isArray(H) || H.length !== 9 || !H.every(Number.isFinite) ||
    !Number.isFinite(w) || w <= 0 || !Number.isFinite(h) || h <= 0 ||
    !Number.isFinite(pt.x) || !Number.isFinite(pt.y)
  ) {
    return null;
  }
  const z = pt.x * H[6] + pt.y * H[7] + H[8];
  if (!Number.isFinite(z) || Math.abs(z) < 1e-9) return null;
  const x = (pt.x * H[0] + pt.y * H[1] + H[2]) / z;
  const y = (pt.x * H[3] + pt.y * H[4] + H[5]) / z;
  return x >= -1e-5 && x <= w + 1e-5 && y >= -1e-5 && y <= h + 1e-5 ? { x, y } : null;
}

/**
 * Validates an oblique circular plate ellipse via two orthogonal chord pairs (major & minor).
 */
export function validateEllipseChords(majorA, majorB, minorA, minorB, lens = null) {
  const axisFrom = (a, b) => {
    if (!a || !b || ![a.x, a.y, b.x, b.y].every(Number.isFinite)) return null;
    const p = undistortPoint(a.x, a.y, lens);
    const q = undistortPoint(b.x, b.y, lens);
    if (!p || !q) return null;
    const len = Math.hypot(q.x - p.x, q.y - p.y);
    if (len < 4) return null;
    return { axis: [(q.x - p.x) / len, (q.y - p.y) / len], lengthPx: len };
  };
  const u = axisFrom(majorA, majorB);
  const v = axisFrom(minorA, minorB);
  if (!u || !v || u.lengthPx < 20 || v.lengthPx > u.lengthPx) return null;
  const dot = Math.abs(u.axis[0] * v.axis[0] + u.axis[1] * v.axis[1]);
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const cMaj = mid(majorA, majorB);
  const cMin = mid(minorA, minorB);
  const offsetPx = Math.hypot(cMaj.x - cMin.x, cMaj.y - cMin.y);
  return {
    diameterPx: u.lengthPx,
    minorPx: v.lengthPx,
    aspect: v.lengthPx / u.lengthPx,
    offsetPx,
    centre: mid(cMaj, cMin),
    consistent: dot < 0.18 && offsetPx < u.lengthPx * 0.06,
  };
}

