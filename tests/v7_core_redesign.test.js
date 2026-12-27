import { describe, expect, it, vi } from 'vitest';
import {
  ZNCCTracker,
  detectPlateEllipseAtPoint,
  detectPlateEllipses,
  estimatePlateRadiusAtPoint,
  summarizeTrackerDiagnostics,
} from '../src/engines/tracker.js';
import { calibrateByPlateEllipse } from '../src/engines/calibration.js';
import { computeKinematics, segmentReps } from '../src/engines/vbt.js';
import { getExerciseProfile } from '../src/engines/exerciseProfiles.js';
import { recommendNextSet } from '../src/engines/recommender.js';
import {
  PoseAIEngine,
  estimateCameraViewAngle,
  extractJointMetrics,
  selectBestPoseCandidate,
} from '../src/engines/poseAI.js';
import { analyzeVideoFrames } from '../src/engines/videoEngine.js';

function drawEllipticalPlate(gray, W, H, cx, cy, rx, ry, rotRad = 0, brightnessScale = 1.0, glareAngle = null) {
  const x0 = Math.max(0, Math.floor(cx - rx - 3));
  const x1 = Math.min(W - 1, Math.ceil(cx + rx + 3));
  const y0 = Math.max(0, Math.floor(cy - ry - 3));
  const y1 = Math.min(H - 1, Math.ceil(cy + ry + 3));
  const cosR = Math.cos(-rotRad);
  const sinR = Math.sin(-rotRad);

  for (let y = y0; y <= y1; y++) {
    const dy = y - cy;
    const row = y * W;
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx;
      const u = dx / rx;
      const v = dy / ry;
      const d = Math.hypot(u, v);
      if (d <= 1.0) {
        // Rotate local texture coordinates to simulate spinning plate
        const ru = u * cosR - v * sinR;
        const rv = u * sinR + v * cosR;
        let lum = 165;
        if (d > 0.90) lum = 240; // bright bumper rim
        else if (Math.abs(d - 0.68) < 0.08) lum = 232; // inner groove ring
        else if (d < 0.22) lum = 22; // dark sleeve hub
        else if (Math.abs(ru) < 0.14 && d > 0.24 && d < 0.62) lum = 242; // spoke cross
        else if (Math.abs(rv) < 0.14 && d > 0.24 && d < 0.62) lum = 242;
        if (glareAngle !== null) {
          const ang = Math.atan2(v, u);
          const g = Math.max(0, Math.cos(ang - glareAngle));
          lum += g * g * 75;
        }
        gray[row + x] = Math.max(0, Math.min(255, lum * brightnessScale));
      }
    }
  }
}

function makeBaseBg(W, H, bgLevel = 32) {
  const g = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      g[row + x] = bgLevel + ((x % 48 < 3) ? 14 : 0) + ((y % 64 < 2) ? 6 : 0);
    }
  }
  return g;
}

function runTrackerBench(seq, startX, startY, rx, ry, method) {
  const { W, H, frames, gt, distractors = [] } = seq;
  const errs = [];
  let tracked = 0;
  let idSwitches = 0;
  const diag = [];

  if (method === 'B') {
    let prevX = startX;
    let prevY = startY;
    for (let i = 0; i < frames.length; i++) {
      const sb = { x0: Math.max(0, prevX - 55), y0: Math.max(0, prevY - 55), x1: Math.min(W - 1, prevX + 55), y1: Math.min(H - 1, prevY + 55) };
      const cands = detectPlateEllipses(frames[i], W, H, { expectedRx: rx, expectedRy: ry, searchBox: sb, maxCandidates: 3 });
      if (cands.length > 0 && cands[0].rimConsensus >= 0.42) {
        const hit = cands[0];
        const e = Math.hypot(hit.x - gt[i].x, hit.y - gt[i].y);
        if (!gt[i].occluded) {
          errs.push(e);
          tracked++;
          if (distractors.some((d) => Math.hypot(hit.x - d.x, hit.y - d.y) < 22 && e > 25)) idSwitches++;
          prevX = hit.x;
          prevY = hit.y;
        }
        diag.push({ tracked: true, trackerMethodUsed: 'hybrid_ellipse', confidence: hit.score });
      } else {
        diag.push({ tracked: false, trackerMethodUsed: 'lost' });
      }
    }
  } else {
    const hybridMode = method === 'D';
    const tr = new ZNCCTracker({ patchRadius: 18, searchRadius: 42, confidenceThreshold: 0.56, hybridMode });
    const ok = tr.init(frames[0], W, H, startX, startY);
    expect(ok).toBe(true);
    tracked++;
    errs.push(0);
    diag.push({ tracked: true, trackerMethodUsed: 'anchor_init', confidence: 1 });
    for (let i = 1; i < frames.length; i++) {
      const res = tr.trackFrame(frames[i], W, H, i);
      diag.push(res);
      if (res.tracked && !gt[i].occluded) {
        const e = Math.hypot(res.x - gt[i].x, res.y - gt[i].y);
        errs.push(e);
        tracked++;
        if (distractors.some((d) => Math.hypot(res.x - d.x, res.y - d.y) < 22 && e > 25)) idSwitches++;
      }
    }
  }
  const visibleTotal = gt.filter((g) => !g.occluded).length;
  const rmse = errs.length ? Math.sqrt(errs.reduce((s, e) => s + e * e, 0) / errs.length) : 999;
  const diam = Math.max(rx, ry) * 2;
  return {
    trackPct: Math.round((tracked / Math.max(1, visibleTotal)) * 1000) / 10,
    rmsePx: Math.round(rmse * 100) / 100,
    rmsePctDiam: Math.round((rmse / diam) * 1000) / 10,
    idSwitches,
    summary: summarizeTrackerDiagnostics(diag),
  };
}

function makeSyntheticPose({ cx = 0.5, cy = 0.5, scale = 0.35, vis = 0.92, pres = 0.92, shoulderSpread = 0.06 } = {}) {
  const arr = Array.from({ length: 33 }, () => ({ x: cx, y: cy, z: 0, visibility: vis, presence: pres }));
  arr[11] = { x: cx - shoulderSpread, y: cy - scale * 0.42, z: 0, visibility: vis, presence: pres };
  arr[12] = { x: cx + shoulderSpread, y: cy - scale * 0.42, z: 0, visibility: vis, presence: pres };
  arr[13] = { x: cx - shoulderSpread * 1.1, y: cy - scale * 0.14, z: 0, visibility: vis, presence: pres };
  arr[14] = { x: cx + shoulderSpread * 1.1, y: cy - scale * 0.14, z: 0, visibility: vis, presence: pres };
  arr[15] = { x: cx - shoulderSpread * 1.0, y: cy + scale * 0.12, z: 0, visibility: vis, presence: pres };
  arr[16] = { x: cx + shoulderSpread * 1.0, y: cy + scale * 0.12, z: 0, visibility: vis, presence: pres };
  arr[23] = { x: cx - shoulderSpread * 0.7, y: cy + scale * 0.06, z: 0, visibility: vis, presence: pres };
  arr[24] = { x: cx + shoulderSpread * 0.7, y: cy + scale * 0.06, z: 0, visibility: vis, presence: pres };
  arr[25] = { x: cx - shoulderSpread * 0.7, y: cy + scale * 0.34, z: 0, visibility: vis, presence: pres };
  arr[26] = { x: cx + shoulderSpread * 0.7, y: cy + scale * 0.34, z: 0, visibility: vis, presence: pres };
  arr[27] = { x: cx - shoulderSpread * 0.7, y: cy + scale * 0.62, z: 0, visibility: vis, presence: pres };
  arr[28] = { x: cx + shoulderSpread * 0.7, y: cy + scale * 0.62, z: 0, visibility: vis, presence: pres };
  arr[29] = { x: cx - shoulderSpread * 0.7, y: cy + scale * 0.66, z: 0, visibility: vis, presence: pres };
  arr[30] = { x: cx + shoulderSpread * 0.7, y: cy + scale * 0.66, z: 0, visibility: vis, presence: pres };
  arr[31] = { x: cx - shoulderSpread * 0.7 + 0.03, y: cy + scale * 0.66, z: 0, visibility: vis, presence: pres };
  arr[32] = { x: cx + shoulderSpread * 0.7 + 0.03, y: cy + scale * 0.66, z: 0, visibility: vis, presence: pres };
  return arr;
}

describe('BARPATH AI v7.0 — Core Redesign, Benchmarks & VBT-First Architecture', () => {
  it('Benchmark: Method A (ZNCC+OF) vs Method B (Ellipse Rim) vs Method D (Hybrid) across 6 stress cases', () => {
    const W = 360;
    const H = 360;
    const N = 24;
    const baseR = 34;

    const buildSeq = ({ rx = baseR, ry = baseR, spin = false, lighting = false, rack = false, occlusion = false, rightEdge = false }) => {
      const frames = [];
      const gt = [];
      const distractors = rack ? [{ x: 92, y: 115 }, { x: 268, y: 115 }, { x: 268, y: 245 }] : [];
      for (let i = 0; i < N; i++) {
        const g = makeBaseBg(W, H, lighting ? 25 + (i % 6) * 8 : 32);
        for (const d of distractors) {
          drawEllipticalPlate(g, W, H, d.x, d.y, rx, ry, 0, 0.85, null);
        }
        const phase = (i / (N - 1)) * Math.PI * 2;
        const cx = rightEdge ? 290 + Math.sin(phase * 0.5) * 65 : 180 + Math.sin(phase) * 14;
        const cy = 220 - 80 * (0.5 - 0.5 * Math.cos(phase));
        const rot = spin ? (i / (N - 1)) * Math.PI * 2 : 0;
        const bScale = lighting ? 0.55 + 0.75 * (0.5 + 0.5 * Math.sin(phase * 1.8)) : 1.0;
        const glare = lighting ? phase * 1.3 : null;
        const isFullOcc = occlusion && (i >= 9 && i <= 11);
        if (!isFullOcc) {
          drawEllipticalPlate(g, W, H, cx, cy, rx, ry, rot, bScale, glare);
          if (occlusion && (i === 8 || i === 12)) {
            // Partial occlusion covering half the plate center
            for (let yy = Math.max(0, Math.floor(cy - 18)); yy <= Math.min(H - 1, Math.ceil(cy + 18)); yy++) {
              for (let xx = Math.max(0, Math.floor(cx - 18)); xx <= Math.min(W - 1, Math.ceil(cx + 18)); xx++) {
                g[yy * W + xx] = 55;
              }
            }
          }
        }
        frames.push(g);
        gt.push({ x: cx, y: cy, occluded: isFullOcc });
      }
      return { W, H, frames, gt, distractors };
    };

    const cases = {
      spinning_plate: buildSeq({ spin: true }),
      lighting_glare: buildSeq({ lighting: true }),
      oblique_45_ellipse: buildSeq({ rx: Math.round(baseR * 0.7071), ry: baseR }),
      rack_distractors: buildSeq({ rack: true }),
      occlusion_reacquire: buildSeq({ occlusion: true }),
      right_edge_clip: buildSeq({ rightEdge: true }),
    };

    const table = {};
    for (const [name, seq] of Object.entries(cases)) {
      const rx = name === 'oblique_45_ellipse' ? Math.round(baseR * 0.7071) : baseR;
      const mA = runTrackerBench(seq, seq.gt[0].x, seq.gt[0].y, rx, baseR, 'A');
      const mB = runTrackerBench(seq, seq.gt[0].x, seq.gt[0].y, rx, baseR, 'B');
      const mD = runTrackerBench(seq, seq.gt[0].x, seq.gt[0].y, rx, baseR, 'D');
      table[name] = {
        methodA_zncc: { trackPct: mA.trackPct, rmsePx: mA.rmsePx, idSw: mA.idSwitches },
        methodB_ellipse: { trackPct: mB.trackPct, rmsePx: mB.rmsePx, idSw: mB.idSwitches },
        methodD_hybrid: { trackPct: mD.trackPct, rmsePx: mD.rmsePx, rmsePctDiam: mD.rmsePctDiam, idSw: mD.idSwitches },
      };
      // Hybrid Method D must never jump to background rack distractors and must maintain high tracking & low RMSE
      expect(mD.idSwitches).toBe(0);
      expect(mD.trackPct).toBeGreaterThanOrEqual(85);
      expect(mD.rmsePx).toBeLessThanOrEqual(5.0);
    }
    console.log('V7_TRACKER_BENCHMARK_TABLE:', JSON.stringify(table, null, 2));
  });

  it('calibrateByPlateEllipse eliminates +41.4% foreshortening error on 45° oblique plates', () => {
    const W = 400;
    const H = 400;
    const g = makeBaseBg(W, H, 28);
    const ry = 80; // true major diameter = 160px
    const rx = Math.round(ry * Math.SQRT1_2); // 57px (cos 45° foreshortened!)
    drawEllipticalPlate(g, W, H, 200, 200, rx, ry, 0, 1.0, null);

    const ell = detectPlateEllipseAtPoint(g, W, H, 200, 200, { minR: 25, maxR: 120 });
    expect(ell).toBeTruthy();
    expect(ell.aspectRatio).toBeLessThan(0.82);

    const est = estimatePlateRadiusAtPoint(g, W, H, 200, 200, 25, 120);
    expect(est.diameterPx).toBeCloseTo(160, -1); // major axis, NOT ~114px!

    const cal = calibrateByPlateEllipse(est.majorPx, est.minorPx, 450, { width: W, height: H });
    const trueMmPerPx = 450 / 160;
    const errPct = Math.abs(cal.mmPerPx - trueMmPerPx) / trueMmPerPx * 100;
    expect(errPct).toBeLessThan(5);
    expect(cal.obliquityDeg).toBeGreaterThan(35);
    expect(cal.naiveHorizontalErrorPct).toBeGreaterThan(30);
    expect(cal.warning).toContain('사선');
  });

  it('flags eccentric-first unrack/rerack and failed reps cleanly in segmentReps', () => {
    const squat = getExerciseProfile('squat');
    const fps = 30;
    // Build: small walkout (unrack, huge horizontal shift) + 1 clean full rep + 1 failed rep (deep down, shallow up)
    const pts = [];
    const pushSeg = (n, x0, x1, y0, y1) => {
      for (let i = 0; i < n; i++) {
        const a = i / Math.max(1, n - 1);
        pts.push({ x: x0 + (x1 - x0) * a, y: y0 + (y1 - y0) * a });
      }
    };
    pushSeg(8, 220, 220, 160, 160);
    // Unrack/walkout dip (small vertical 45px, huge horizontal 95px) + back up
    pushSeg(10, 220, 315, 160, 205);
    pushSeg(10, 315, 340, 205, 162);
    // Full clean rep (130px drop & rise)
    pushSeg(16, 340, 342, 162, 292);
    pushSeg(16, 342, 340, 292, 162);
    // Failed rep (130px drop, only 40px rise)
    pushSeg(16, 340, 340, 162, 292);
    pushSeg(16, 340, 340, 292, 252);
    pushSeg(8, 340, 340, 252, 252);

    const frames = pts.map((p, i) => ({
      frameIdx: i, time: i / fps, rawX: p.x, rawY: p.y, x: p.x, y: p.y, stabX: p.x, stabY: p.y, tracked: true, confidence: 0.95,
    }));
    const kin = computeKinematics(frames, null);
    const reps = segmentReps(frames, squat, kin);
    expect(reps.length).toBeGreaterThanOrEqual(2);
    const valid = reps.filter((r) => !r.isIncomplete);
    expect(valid.length).toBe(1);
    expect(reps.some((r) => r.invalidReason === 'unrack_or_rerack' || r.invalidReason === 'partial_rom')).toBe(true);
  });

  it('VBT-first recommender hits high reliability without Pose AI and handles single-rep heavy sets while preserving T05', () => {
    const deadlift = getExerciseProfile('deadlift');
    const makeFrames = (n) => Array.from({ length: n }, (_, i) => ({ frameIdx: i, time: i / 30, tracked: true, confidence: 0.96 }));
    const makeRep = (idx, s, e, v) => ({
      repIndex: idx, startFrame: s, endFrame: e, concentricStartFrame: s, concentricEndFrame: e,
      meanConcentricVel: v, peakConcentricVel: v * 1.4, romCm: 56, concentricCoverageRatio: 0.98, meanConcentricConf: 0.95, isIncomplete: false,
    });
    const fakeLV = { isQualified: true, predictVelocity: () => 0.42, predictVelocityWithBand: () => ({ vel: 0.42, low: 0.39, high: 0.45 }) };

    // Clean 3-rep VBT-only set (poseValidCount = 0) with qualified LVP => HIGH reliability!
    const vbtOnlyRec = recommendNextSet({
      exerciseId: 'deadlift',
      loadKg: 180,
      calibration: { mmPerPx: 4.5 },
      timingQuality: 'exact',
      frames: makeFrames(100),
      lostSummary: { lostFrameCount: 0 },
      poseSummary: { poseValidCount: 0, poseAttemptedCount: 0 },
      barpath: { overall: { errorRatePct: 1.8 } },
      vbt: {
        summary: { validReps: 3, meanConcentricVel: 0.47, peakConcentricVel: 0.72, refVel: 0.49, lastRepMeanVel: 0.45, velocityLossPct: 8.2, romRetentionPct: 98 },
        reps: [makeRep(1, 5, 25, 0.49), makeRep(2, 35, 55, 0.47), makeRep(3, 65, 85, 0.45)],
      },
    }, { activeCount: 5, lvProfile: fakeLV }, deadlift, { goal: 'strength' });
    expect(vbtOnlyRec.reliabilityTier).toBe('high');
    expect(vbtOnlyRec.vbtOnly).toBe(true);
    expect(vbtOnlyRec.action).toBe('increase');

    // Single-rep with targetReps: 1 => allowed with singleRepMode === true & velocityLossPct === null
    const singleRec = recommendNextSet({
      exerciseId: 'deadlift',
      loadKg: 220,
      calibration: { mmPerPx: 4.5 },
      timingQuality: 'exact',
      frames: makeFrames(60),
      lostSummary: { lostFrameCount: 0 },
      poseSummary: { poseValidCount: 0, poseAttemptedCount: 0 },
      barpath: { overall: { errorRatePct: 2.0 } },
      vbt: {
        summary: { validReps: 1, meanConcentricVel: 0.28, peakConcentricVel: 0.45, velocityLossPct: null },
        reps: [makeRep(1, 10, 40, 0.28)],
      },
    }, { activeCount: 5, lvProfile: { isQualified: true, predictVelocity: () => 0.34, predictVelocityWithBand: () => ({ vel: 0.34, low: 0.31, high: 0.37 }) } }, deadlift, { goal: 'strength', targetReps: 1 });
    expect(singleRec.singleRepMode).toBe(true);
    expect(singleRec.factorScores.velocityLossPct).toBeNull();
    expect(singleRec.action).toBe('decrease'); // 0.28 vs expected 0.34 (-17.6%)

    // Without targetReps===1 / singleRepSet / expectedVel => stays insufficient (preserves T05!)
    const t05Like = recommendNextSet({
      exerciseId: 'deadlift',
      loadKg: 180,
      calibration: { mmPerPx: 4.5 },
      timingQuality: 'exact',
      frames: makeFrames(60),
      lostSummary: { lostFrameCount: 0 },
      poseSummary: { poseValidCount: 0, poseAttemptedCount: 0 },
      barpath: { overall: { errorRatePct: 2.0 } },
      vbt: {
        summary: { validReps: 1, meanConcentricVel: 0.42, velocityLossPct: null },
        reps: [makeRep(1, 10, 40, 0.42)],
      },
    }, null, deadlift, { goal: 'hypertrophy' });
    expect(t05Like.action).toBe('insufficient');
  });

  it('Pose AI handles portrait aspect ratio, single-joint occlusion, camera view angle, VIDEO diagnostics & full barbell decoupling', async () => {
    // 1. Portrait 640x1138 oblique skeleton passes aspect-ratio-aware candidate selection
    const pOblique = makeSyntheticPose({ cx: 0.5, cy: 0.5, scale: 0.38, shoulderSpread: 0.045 });
    const chosen = selectBestPoseCandidate([pOblique], 640, 1138, { barTracked: false, barPoint: { x: 10, y: 10 } });
    expect(chosen).not.toBeNull();

    // 2. Elbow occluded behind plate keeps shoulder & wrist observed (doesn't wipe whole frame!)
    const pOcc = makeSyntheticPose({ cx: 0.5, cy: 0.5, scale: 0.38 });
    pOcc[13].visibility = 0.22; // left elbow occluded
    pOcc[13].presence = 0.75;
    pOcc[14].visibility = 0.22; // right elbow occluded
    pOcc[14].presence = 0.75;
    const met = extractJointMetrics(pOcc, 640, 1138, 'left', { bodyRegion: 'upper' });
    expect(met.valid).toBe(true);
    expect(met.jointStatus.shoulder).toBe('observed');
    expect(met.jointStatus.wrist).toBe('observed');
    expect(met.jointStatus.elbow).toBe('occluded');
    expect(met.angles.elbow).toBeNull();

    // 3. Camera view angle estimation
    const sidePose = makeSyntheticPose({ shoulderSpread: 0.015, scale: 0.36 });
    const frontPose = makeSyntheticPose({ shoulderSpread: 0.14, scale: 0.36 });
    expect(estimateCameraViewAngle(sidePose, 640, 640).viewAngle).toBe('side_90');
    expect(estimateCameraViewAngle(frontPose, 640, 640).viewAngle).toBe('front_0');

    // 4. VIDEO mode monotonic timestamps & raw vs filtered diagnostics
    const engine = new PoseAIEngine();
    const seenTs = [];
    engine.available = true;
    engine._runningMode = 'VIDEO';
    let callIdx = 0;
    engine.landmarker = {
      detectForVideo: (_c, ts) => {
        seenTs.push(ts);
        callIdx++;
        if (callIdx === 1) return { landmarks: [makeSyntheticPose({ scale: 0.03 })] }; // tiny -> candidate_filter
        return { landmarks: [sidePose] };
      },
      setOptions: vi.fn(),
      close: vi.fn(),
    };
    const r1 = engine.detect({ width: 256, height: 256 }, 640, 640, 'auto', { timestampMs: 100 });
    const r2 = engine.detect({ width: 256, height: 256 }, 640, 640, 'auto', { timestampMs: 100 }); // duplicate ts -> auto-bumped!
    expect(seenTs[1]).toBeGreaterThan(seenTs[0]);
    expect(r1.dropReason).toBe('candidate_filter');
    expect(r2.valid).toBe(true);
    const diag = engine.getDiagnostics();
    expect(diag.rawModelDetectedFrames).toBe(2);
    expect(diag.droppedByCandidateFilterFrames).toBe(1);
    expect(diag.validFrames).toBe(1);

    // 5. Decoupling: even on a completely blank video (barbell initFailed === true), Phase 2 Pose AI STILL executes!
    const origDoc = globalThis.document;
    const origImageData = globalThis.ImageData;
    const mkCtx = (w, h) => ({
      save() {}, restore() {}, translate() {}, rotate() {}, drawImage() {}, clearRect() {},
      getImageData: (_x, _y, rw, rh) => ({ data: new Uint8ClampedArray(rw * rh * 4), width: rw, height: rh }),
    });
    globalThis.document = {
      createElement: () => ({ width: 320, height: 240, getContext: function () { return mkCtx(this.width, this.height); } }),
    };
    const fakeVideo = {
      videoWidth: 320,
      videoHeight: 240,
      duration: 0.6,
      readyState: 4,
      _t: 0,
      get currentTime() { return this._t; },
      set currentTime(v) {
        this._t = v;
        const cbs = this._listeners.seeked || [];
        this._listeners.seeked = [];
        setTimeout(() => cbs.forEach((fn) => fn()), 0);
      },
      _listeners: {},
      addEventListener(ev, fn) { (this._listeners[ev] ||= []).push(fn); },
      removeEventListener(ev, fn) { this._listeners[ev] = (this._listeners[ev] || []).filter((x) => x !== fn); },
    };
    const spyDetect = vi.spyOn(engine, 'detect').mockReturnValue({ valid: true, poseStatus: 'valid', side: 'left', confidence: 0.9, bbox: { minX: 0.2, minY: 0.2, maxX: 0.8, maxY: 0.8, w: 0.6, h: 0.6, cx: 0.5, cy: 0.5 }, joints: {}, jointStatus: {}, angles: {} });
    engine.init = vi.fn().mockResolvedValue(true);
    engine.setRunningMode = vi.fn().mockResolvedValue(true);
    try {
      const out = await analyzeVideoFrames(fakeVideo, {
        targetPoint: { x: 160, y: 120 },
        fps: 10,
        durationSec: 0.6,
        enablePoseAI: true,
        progressive: true,
        poseEngine: engine,
        poseRunningMode: 'VIDEO',
      });
      expect(out.initFailed).toBe(true);
      expect(out.earlyStopped).toBe(false);
      expect(spyDetect.mock.calls.length).toBeGreaterThan(0);
    } finally {
      globalThis.document = origDoc;
      globalThis.ImageData = origImageData;
    }
  });
});
