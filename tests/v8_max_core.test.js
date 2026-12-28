import { describe, expect, it } from 'vitest';
import { BAR_STATES, FocusBarbellTracker } from '../src/engines/focusTracker.js';
import { localQuadraticKinematics } from '../src/engines/signal.js';
import { computeKinematics } from '../src/engines/vbt.js';
import { recommendNextSet } from '../src/engines/recommender.js';
import {
  computePlanarHomography,
  rectifyPlanarPoint,
  undistortPoint,
  validateEllipseChords,
} from '../src/engines/calibration.js';

function drawSyntheticScene(w, h, px, py, opts = {}) {
  const g = new Float32Array(w * h);
  const bgVal = opts.bg ?? 48;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // Subtle textured gym background so background isn't perfectly flat
      g[y * w + x] = bgVal + ((x * 3 + y * 5) % 9) - 4;
    }
  }
  const drawPlate = (cx, cy, radius = 38, angle = 0) => {
    const x0 = Math.max(0, Math.floor(cx - radius - 2));
    const x1 = Math.min(w - 1, Math.ceil(cx + radius + 2));
    const y0 = Math.max(0, Math.floor(cy - radius - 2));
    const y1 = Math.min(h - 1, Math.ceil(cy + radius + 2));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const dy = y - cy;
        const d = Math.hypot(dx, dy);
        if (d > radius) continue;
        // Distinct barbell sleeve hub + spokes + rim texture
        let v = 86;
        if (d < 8) v = 228;
        else if (d < 15) v = 35;
        else if (d < 31) {
          const theta = Math.atan2(dy, dx) - angle;
          const spoke = Math.cos(theta * 4);
          v = 95 + 55 * (spoke > 0.35 ? 1 : -0.4);
          if (Math.abs(d - 22) < 2) v += 30;
        } else {
          v = 190;
        }
        g[y * w + x] = Math.max(0, Math.min(255, v));
      }
    }
  };

  if (opts.decoys) {
    for (const [dx, dy, r] of opts.decoys) drawPlate(dx, dy, r ?? 38, 0);
  }
  if (!opts.occlude) {
    drawPlate(px, py, opts.plateRadius ?? 38, opts.angle ?? 0);
  } else {
    // Paint an opaque dark occluder over the plate
    const r = (opts.plateRadius ?? 38) + 6;
    for (let y = Math.max(0, Math.floor(py - r)); y < Math.min(h, Math.ceil(py + r)); y++) {
      for (let x = Math.max(0, Math.floor(px - r)); x < Math.min(w, Math.ceil(px + r)); x++) {
        g[y * w + x] = 28;
      }
    }
  }
  return g;
}

function cropROI(gray, w, roi) {
  const out = new Float32Array(roi.roiW * roi.roiH);
  for (let y = 0; y < roi.roiH; y++) {
    const srcStart = (roi.roiY + y) * w + roi.roiX;
    out.set(gray.subarray(srcStart, srcStart + roi.roiW), y * roi.roiW);
  }
  return out;
}

function makeNoisyVFR(fps, jitterFrames, noisePx, seed = 73) {
  let rng = seed >>> 0;
  const rand = () => {
    rng = (Math.imul(1664525, rng) + 1013904223) >>> 0;
    return rng / 0xffffffff - 0.5;
  };
  const dur = 6.0;
  const n = Math.round(dur * fps) + 1;
  const mmPerPx = 2.5;
  const frames = [];
  const trueVels = [];
  for (let i = 0; i < n; i++) {
    const t = (i + (i % fps ? jitterFrames * rand() : 0)) / fps;
    const theta = t * Math.PI;
    const yPx = 360 - 90 * (1 - Math.cos(theta)) + noisePx * rand();
    const xPx = 240 + noisePx * rand();
    frames.push({
      frameIdx: i,
      time: t,
      tracked: true,
      confidence: 0.95,
      x: xPx,
      y: yPx,
      stabX: xPx,
      stabY: yPx,
    });
    trueVels.push(0.225 * Math.PI * Math.sin(theta));
  }
  return { frames, trueVels, cal: { mmPerPx } };
}

describe('BARPATH AI v8.0 MAX CORE', () => {
  it('FocusBarbellTracker achieves subpixel accuracy and matches ROI vs full-frame', () => {
    const w = 320;
    const h = 320;
    const trFull = new FocusBarbellTracker({ mode: 'focus', plateRadiusHint: 38 });
    const trRoi = new FocusBarbellTracker({ mode: 'focus', plateRadiusHint: 38 });

    const g0 = drawSyntheticScene(w, h, 140, 220);
    expect(trFull.init(g0, w, h, 140, 220)).toBe(true);
    expect(trRoi.init(g0, w, h, 140, 220)).toBe(true);

    let sqErr = 0;
    let count = 0;
    const t0 = performance.now();
    for (let i = 1; i <= 24; i++) {
      const tx = 140 + Math.sin(i * 0.2) * 3.5;
      const ty = 220 - i * 4.2;
      const g = drawSyntheticScene(w, h, tx, ty);
      const rf = trFull.trackFrame(g, w, h, i);
      const roi = trRoi.getRecommendedROI(w, h);
      const rr = roi
        ? trRoi.trackFrameROI(cropROI(g, w, roi), roi.roiX, roi.roiY, roi.roiW, roi.roiH, w, h, i)
        : trRoi.trackFrame(g, w, h, i);

      expect(rf.tracked).toBe(true);
      expect(rf.barState).toBe(BAR_STATES.TRACKED);
      expect(rr.tracked).toBe(true);
      expect(Math.hypot(rf.x - rr.x, rf.y - rr.y)).toBeLessThan(0.05);

      sqErr += (rf.x - tx) ** 2 + (rf.y - ty) ** 2;
      count++;
    }
    const elapsedMs = performance.now() - t0;
    const rmse = Math.sqrt(sqErr / count);
    expect(rmse).toBeLessThan(1.0);
    expect(elapsedMs / count).toBeLessThan(5.0);
  });

  it('FocusBarbellTracker runs 7-state FSM cleanly across occlusion and 2-frame reacquire', () => {
    const w = 320;
    const h = 320;
    const tr = new FocusBarbellTracker({ mode: 'focus', plateRadiusHint: 38 });
    expect(tr.init(drawSyntheticScene(w, h, 160, 180), w, h, 160, 180)).toBe(true);

    const t1 = tr.trackFrame(drawSyntheticScene(w, h, 160, 174), w, h, 1);
    expect(t1.barState).toBe(BAR_STATES.TRACKED);

    // Occlusion frames -> OCCLUDED
    const occ1 = tr.trackFrame(drawSyntheticScene(w, h, 160, 168, { occlude: true }), w, h, 2);
    expect(occ1.tracked).toBe(false);
    expect(occ1.barState).toBe(BAR_STATES.OCCLUDED);

    // Reappear: frame 3 is pending confirmation, frame 4 confirms REACQUIRED
    const p1 = tr.trackFrame(drawSyntheticScene(w, h, 160, 162), w, h, 3);
    expect(p1.tracked).toBe(false);
    expect(p1.failureStage).toBe('pending');

    const p2 = tr.trackFrame(drawSyntheticScene(w, h, 160, 158), w, h, 4);
    expect(p2.tracked).toBe(true);
    expect(p2.barState).toBe(BAR_STATES.REACQUIRED);
    expect(Math.hypot(p2.x - 160, p2.y - 158)).toBeLessThan(1.5);
  });

  it('FocusBarbellTracker blocks teleport to stationary rack decoy via horizontal corridor', () => {
    const w = 400;
    const h = 300;
    const tr = new FocusBarbellTracker({
      mode: 'focus',
      plateRadiusHint: 38,
      horizontalCorridorRatio: 0.22,
    });
    const g0 = drawSyntheticScene(w, h, 120, 160, { decoys: [[310, 160, 38]] });
    expect(tr.init(g0, w, h, 120, 160)).toBe(true);

    // Hide real plate & keep identical decoy far outside corridor
    const gOccluded = drawSyntheticScene(w, h, 120, 160, { occlude: true, decoys: [[310, 160, 38]] });
    for (let i = 1; i <= 8; i++) {
      const res = tr.trackFrame(gOccluded, w, h, i);
      expect(res.tracked).toBe(false);
    }
  });

  it('FocusBarbellTracker tracks near-edge anchors using visible circular support and supports backward reset', () => {
    const w = 320;
    const h = 320;
    const tr = new FocusBarbellTracker({ mode: 'multi', plateRadiusHint: 38 });
    const gAnchor = drawSyntheticScene(w, h, 314, 180);
    expect(tr.init(gAnchor, w, h, 314, 180)).toBe(true);

    const gNext = drawSyntheticScene(w, h, 314, 174);
    const fwd = tr.trackFrame(gNext, w, h, 10);
    expect(fwd.tracked).toBe(true);
    expect(Math.hypot(fwd.x - 314, fwd.y - 174)).toBeLessThan(1.5);

    // Backward pass via resetToAnchor
    tr.resetToAnchor();
    const gPrev = drawSyntheticScene(w, h, 314, 186);
    const bwd = tr.trackFrame(gPrev, w, h, 8);
    expect(bwd.tracked).toBe(true);
    expect(Math.hypot(bwd.x - 314, bwd.y - 186)).toBeLessThan(1.5);
  });

  it('FocusBarbellTracker tracks interior-anchored plate smoothly right up to 3.32px from right border (full & ROI)', () => {
    const w = 320;
    const h = 320;
    const trFull = new FocusBarbellTracker({ mode: 'focus', plateRadiusHint: 100, horizontalCorridorRatio: 0.5 });
    const trRoi = new FocusBarbellTracker({ mode: 'focus', plateRadiusHint: 100, horizontalCorridorRatio: 0.5 });
    const xStart = 260;
    const xEnd = w - 3.32; // 316.68
    const g0 = drawSyntheticScene(w, h, xStart, 180, { plateRadius: 38 });
    expect(trFull.init(g0, w, h, xStart, 180)).toBe(true);
    expect(trRoi.init(g0, w, h, xStart, 180)).toBe(true);

    let sqErrFull = 0;
    let sqErrRoi = 0;
    const steps = 16;
    for (let i = 1; i <= steps; i++) {
      const tx = xStart + ((xEnd - xStart) * i) / steps;
      const ty = 180 - i * 3.0;
      const g = drawSyntheticScene(w, h, tx, ty, { plateRadius: 38 });
      const rf = trFull.trackFrame(g, w, h, i);
      const roi = trRoi.getRecommendedROI(w, h);
      const rr = roi
        ? trRoi.trackFrameROI(cropROI(g, w, roi), roi.roiX, roi.roiY, roi.roiW, roi.roiH, w, h, i)
        : trRoi.trackFrame(g, w, h, i);
      expect(rf.tracked).toBe(true);
      expect(rr.tracked).toBe(true);
      sqErrFull += (rf.x - tx) ** 2 + (rf.y - ty) ** 2;
      sqErrRoi += (rr.x - tx) ** 2 + (rr.y - ty) ** 2;
    }
    expect(Math.sqrt(sqErrFull / steps)).toBeLessThan(2.0);
    expect(Math.sqrt(sqErrRoi / steps)).toBeLessThan(2.0);
  });

  it('localQuadraticKinematics achieves low MAE on 30fps/60fps noisy VFR and never bridges gaps', () => {
    for (const fps of [30, 60]) {
      const { frames, trueVels, cal } = makeNoisyVFR(fps, 0.6, 2.0, 73);
      const kin = computeKinematics(frames, cal);
      const mPerPx = cal.mmPerPx / 1000;
      const interior = frames
        .slice(5, -5)
        .map((f, idx) => {
          const i = idx + 5;
          const cdV = ((-frames[i + 1].y) - (-frames[i - 1].y)) * mPerPx / (frames[i + 1].time - frames[i - 1].time);
          return { t: f.time, pred: kin.vyMs[i], cdV, truth: trueVels[i] };
        })
        .filter((r) => Number.isFinite(r.pred) && Number.isFinite(r.cdV));
      const velMAE = interior.reduce((s, r) => s + Math.abs(r.pred - r.truth), 0) / interior.length;
      const cdMAE = interior.reduce((s, r) => s + Math.abs(r.cdV - r.truth), 0) / interior.length;
      const peakPred = Math.max(...interior.filter((r) => r.t <= 1.0).map((r) => r.pred));
      const peakTrue = 0.225 * Math.PI;
      expect(velMAE).toBeLessThan(0.015);
      expect(velMAE).toBeLessThan(cdMAE * 0.45);
      expect(Math.abs(peakPred - peakTrue)).toBeLessThan(0.018);
    }

    // Gap preservation test
    const vals = [0, 1, 2, 3, null, null, null, 10, 11, 12, 13];
    const times = vals.map((_, i) => i * 0.033);
    const out = localQuadraticKinematics(vals, times);
    expect(out.s[4]).toBeNull();
    expect(out.v[4]).toBeNull();
    expect(out.a[4]).toBeNull();
    expect(out.s[5]).toBeNull();
    expect(out.s[6]).toBeNull();
    expect(out.v[0]).not.toBeNull();
    expect(out.v[10]).not.toBeNull();
  });

  it('recommender blocks weight increase when mean tracked confidence is 0.65 (even with 0 missing frames)', () => {
    const frames = Array.from({ length: 90 }, (_, i) => ({
      frameIdx: i,
      time: i / 30,
      tracked: true,
      confidence: 0.65,
    }));
    const mkRep = (repNumber, s, e, vel) => ({
      repNumber,
      isIncomplete: false,
      concentricStartFrame: s,
      concentricEndFrame: e,
      concentricCoverageRatio: 1,
      meanConcentricConf: 0.65,
      meanConcentricVel: vel,
      romCm: 50,
    });
    const analysis = {
      isDemoVideo: false,
      loadKg: 100,
      calibration: { mmPerPx: 4 },
      timingQuality: 'exact',
      frames,
      lostSummary: { lostFrameCount: 0 },
      vbt: {
        summary: { meanConcentricVel: 0.49, peakConcentricVel: 0.85, refVel: 0.51, velocityLossPct: 6 },
        reps: [mkRep(1, 5, 25, 0.51), mkRep(2, 35, 55, 0.49), mkRep(3, 65, 85, 0.48)],
      },
      barpath: { overall: { errorRatePct: 3 } },
      sticking: { summary: {} },
    };
    const rec = recommendNextSet(analysis, { activeCount: 5, lvProfile: { isQualified: true } }, { supportsLoadRecommendation: true });
    expect(rec.action).toBe('insufficient');
    expect(rec.recommendedLoadKg).toBeNull();
  });

  it('calibration planar homography, Brown-Conrady undistort, and ellipse chord checks work cleanly', () => {
    const lens = { fx: 900, fy: 900, cx: 320, cy: 240, k1: -0.18, k2: 0.04, k3: 0, p1: 0, p2: 0 };
    const pt = undistortPoint(480, 340, lens);
    expect(pt).not.toBeNull();
    // Re-apply forward distortion and verify round-trip accuracy < 0.001px
    const u = (pt.x - lens.cx) / lens.fx;
    const v = (pt.y - lens.cy) / lens.fy;
    const r2 = u * u + v * v;
    const f = 1 + r2 * (lens.k1 + r2 * lens.k2);
    expect(Math.hypot(u * f * lens.fx + lens.cx - 480, v * f * lens.fy + lens.cy - 340)).toBeLessThan(0.001);
    expect(undistortPoint(100, 100, { fx: 10, fy: 10, cx: 0, cy: 0, k1: -50 })).toBeNull();

    // Planar homography: skewed quad -> 400x400 rectangle
    const corners = [
      { x: 120, y: 100 },
      { x: 460, y: 120 },
      { x: 500, y: 420 },
      { x: 90, y: 400 },
    ];
    const plane = computePlanarHomography(corners, 400, 400);
    expect(plane).not.toBeNull();
    expect(rectifyPlanarPoint(corners[0], plane).x).toBeCloseTo(0, 3);
    expect(rectifyPlanarPoint(corners[2], plane).x).toBeCloseTo(400, 3);
    expect(rectifyPlanarPoint(corners[2], plane).y).toBeCloseTo(400, 3);

    // Ellipse chords: valid orthogonal pair vs misaligned pair
    const ok = validateEllipseChords(
      { x: 100, y: 100 }, { x: 100, y: 300 },
      { x: 40, y: 200 }, { x: 160, y: 200 }
    );
    expect(ok.consistent).toBe(true);
    expect(ok.aspect).toBeCloseTo(0.6, 3);

    const bad = validateEllipseChords(
      { x: 100, y: 100 }, { x: 100, y: 300 },
      { x: 40, y: 170 }, { x: 160, y: 240 }
    );
    expect(bad.consistent).toBe(false);
  });
});
