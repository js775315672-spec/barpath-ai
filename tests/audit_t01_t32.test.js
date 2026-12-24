import 'fake-indexeddb/auto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { calibrateByPlateDiameter } from '../src/engines/calibration.js';
import { ZNCCTracker } from '../src/engines/tracker.js';
import { resolveTargetToAnalysisPx, analyzeVideoFrames } from '../src/engines/videoEngine.js';
import { runPostProcessing } from '../src/engines/pipeline.js';
import { summarizePoseMetrics } from '../src/engines/poseAI.js';
import { getExerciseProfile } from '../src/engines/exerciseProfiles.js';
import {
  _resetMemoryStoreForTest,
  buildPersonalProfile,
  importBackupJSON,
  getAllSessions,
} from '../src/engines/personalLearning.js';
import { computeVBTMetrics } from '../src/engines/vbt.js';

function makeFrame(idx, time, x, y, extra = {}) {
  const tracked = extra.tracked !== undefined ? extra.tracked : true;
  return {
    frameIdx: idx,
    time,
    rawX: tracked ? x : null,
    rawY: tracked ? y : null,
    x: tracked ? x : null,
    y: tracked ? y : null,
    stabX: tracked ? x : null,
    stabY: tracked ? y : null,
    tracked,
    confidence: tracked ? 0.95 : 0.1,
    status: tracked ? 'tracked' : 'lost',
    camTotalDx: extra.camTotalDx ?? 0,
    camTotalDy: extra.camTotalDy ?? 0,
    pose: extra.pose ?? { valid: false, poseStatus: 'disabled', confidence: 0, joints: null, angles: null, landmarks: null },
  };
}

function makeVerticalReps({
  repsCount = 3,
  romPx = 150,
  fps = 24,
  concFrames = 18,
  eccFrames = 18,
  pauseFrames = 4,
  angleDeg = 90,
  eccentricFirst = false,
  perpOffsetPx = 0,
} = {}) {
  const rad = (angleDeg * Math.PI) / 180;
  const ux = Math.cos(rad);
  const uy = -Math.sin(rad);
  const px = -uy;
  const py = ux;
  const frames = [];
  let idx = 0;
  let t = 0;
  const push = (distPx, lateral = 0) => {
    frames.push(makeFrame(idx++, t, 200 + distPx * ux + lateral * px, 380 + distPx * uy + lateral * py));
    t += 1 / fps;
  };
  if (eccentricFirst) {
    for (let i = 0; i < 4; i++) push(romPx, 0);
    for (let r = 0; r < repsCount; r++) {
      for (let i = 1; i <= eccFrames; i++) push((1 - i / eccFrames) * romPx, Math.sin((i / eccFrames) * Math.PI) * perpOffsetPx);
      for (let i = 0; i < pauseFrames; i++) push(0, 0);
      for (let i = 1; i <= concFrames; i++) push((i / concFrames) * romPx, Math.sin((i / concFrames) * Math.PI) * perpOffsetPx);
      for (let i = 0; i < 4; i++) push(romPx, 0);
    }
  } else {
    for (let i = 0; i < 4; i++) push(0, 0);
    for (let r = 0; r < repsCount; r++) {
      for (let i = 1; i <= concFrames; i++) push((i / concFrames) * romPx, Math.sin((i / concFrames) * Math.PI) * perpOffsetPx);
      for (let i = 0; i < pauseFrames; i++) push(romPx, 0);
      for (let i = 1; i <= eccFrames; i++) push((1 - i / eccFrames) * romPx, Math.sin((i / eccFrames) * Math.PI) * perpOffsetPx);
      for (let i = 0; i < 4; i++) push(0, 0);
    }
  }
  return { frames, ux, uy };
}

function drawTexturedPlateGray(w, h, cx, cy, r = 22) {
  const gray = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      gray[y * w + x] = 28 + ((Math.floor(x / 24) + Math.floor(y / 24)) % 2) * 8;
    }
  }
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const d = Math.hypot(dx, dy);
      if (d > r) continue;
      const x = Math.round(cx + dx);
      const y = Math.round(cy + dy);
      if (x < 0 || x >= w || y < 0 || y >= h) continue;
      let v = 35;
      if (d < 5) v = 235;
      else if (d < 10) v = 140;
      else if (d > r - 6 && d < r - 2) v = 205;
      const ang = Math.atan2(dy, dx);
      if (d >= 10 && d <= r - 6 && Math.abs(Math.sin(ang * 2)) < 0.28) v = 180;
      gray[y * w + x] = v;
    }
  }
  return gray;
}

function run72FrameTrackingTest(origW, origH, cal3) {
  const analysisMaxW = 640;
  const scale = origW > analysisMaxW ? analysisMaxW / origW : 1;
  const w = Math.round(origW * scale);
  const h = Math.round(origH * scale);
  const startX = 320;
  const startY = Math.round(300 * (h / 360));
  const romPx = Math.round(110 * (h / 360));

  const target = resolveTargetToAnalysisPx({ x: startX, y: startY, coordSpace: 'analysis' }, w, h, scale);
  const tracker = new ZNCCTracker({ patchRadius: 16, searchRadius: 32 });
  const f0 = drawTexturedPlateGray(w, h, startX, startY);
  expect(tracker.init(f0, w, h, target.tx, target.ty)).toBe(true);

  const trackedFrames = [];
  let maxErr = 0;
  let lostCount = 0;
  for (let i = 0; i < 72; i++) {
    let lift = 0;
    if (i >= 8 && i <= 32) lift = (i - 8) / 24;
    else if (i > 32 && i <= 40) lift = 1;
    else if (i > 40 && i <= 64) lift = 1 - (i - 40) / 24;
    const trueY = startY - lift * romPx;
    const gray = drawTexturedPlateGray(w, h, startX, trueY);
    const res = i === 0
      ? { tracked: true, x: target.tx, y: target.ty, confidence: 1, status: 'tracked' }
      : tracker.trackFrame(gray, w, h, i);
    if (!res.tracked) {
      lostCount++;
      trackedFrames.push(makeFrame(i, i / 24, null, null, { tracked: false }));
    } else {
      maxErr = Math.max(maxErr, Math.hypot(res.x - startX, res.y - trueY));
      trackedFrames.push(makeFrame(i, i / 24, res.x, res.y, { tracked: true }));
    }
  }
  const analyzed = runPostProcessing(trackedFrames, {
    exerciseId: 'deadlift',
    calibration: cal3,
    width: w,
    height: h,
    stabilizationEnabled: false,
  });
  return { lostCount, maxErr, firstErr: Math.hypot(target.tx - startX, target.ty - startY), reps: analyzed.vbt.summary.totalReps };
}

function createMockSwEnv(swCode) {
  const storedCaches = new Map();
  storedCaches.set('another-app', new Set(['/other.js']));
  storedCaches.set('barpath-ai-core-old', new Set(['./old.js']));
  const deletedKeys = [];
  const addedAssets = [];
  const listeners = {};
  const mockCaches = {
    open: async (name) => {
      if (!storedCaches.has(name)) storedCaches.set(name, new Set());
      return {
        addAll: async (list) => { list.forEach((a) => { storedCaches.get(name).add(a); addedAssets.push(a); }); },
        add: async (a) => { storedCaches.get(name).add(a); addedAssets.push(a); },
        put: async (url) => { addedAssets.push(String(url)); storedCaches.get(name).add(String(url)); },
        match: async () => null,
        delete: async () => true,
      };
    },
    keys: async () => Array.from(storedCaches.keys()),
    delete: async (k) => { deletedKeys.push(k); storedCaches.delete(k); return true; },
    match: async () => null,
  };
  vm.runInNewContext(swCode, {
    caches: mockCaches,
    self: {
      addEventListener: (ev, fn) => { listeners[ev] = fn; },
      skipWaiting: () => Promise.resolve(),
      clients: { claim: () => Promise.resolve() },
      location: { origin: 'http://localhost:4173' },
      crypto: webcrypto,
    },
    crypto: webcrypto,
    URL,
    Response,
    fetch: async () => new Response('ok', { status: 200 }),
  });
  return { storedCaches, deletedKeys, addedAssets, listeners };
}

describe('BARPATH AI Full Audit Matrix (T01–T32 individual cases)', () => {
  const cal3 = calibrateByPlateDiameter(150, 450); // 3 mm/px => 150px = 45cm

  it('T01: vertical 3 reps baseline (3 reps, ROM 45 ± 1 cm)', () => {
    const { frames } = makeVerticalReps({ repsCount: 3, romPx: 150 });
    const res = runPostProcessing(frames, { exerciseId: 'deadlift', calibration: cal3, loadKg: 100 });
    expect(res.vbt.summary.totalReps).toBe(3);
    expect(res.vbt.summary.meanRomCm).toBeGreaterThanOrEqual(44);
    expect(res.vbt.summary.meanRomCm).toBeLessThanOrEqual(46);
  });

  it('T02: uncalibrated withholds cm, m/s, AND recommendation', () => {
    const { frames } = makeVerticalReps({ repsCount: 3, romPx: 150 });
    const res = runPostProcessing(frames, { exerciseId: 'deadlift', calibration: null, loadKg: 180 });
    expect(res.vbt.summary.meanConcentricVel).toBeNull();
    expect(res.vbt.summary.meanRomCm).toBeNull();
    expect(res.recommendation.action).toBe('insufficient');
    expect(res.recommendation.recommendedLoadKg).toBeNull();
  });

  it('T03: manualBoundaries = [] stays 0 reps (does NOT revert to auto-detect)', () => {
    const { frames } = makeVerticalReps({ repsCount: 3, romPx: 150 });
    const res = runPostProcessing(frames, { exerciseId: 'deadlift', calibration: cal3, loadKg: 100, manualBoundaries: [] });
    expect(res.vbt.summary.totalReps).toBe(0);
    expect(res.vbt.reps.length).toBe(0);
  });

  it('T04: pause-only manual boundary yields 0 valid reps and insufficient recommendation', () => {
    const paused = Array.from({ length: 30 }, (_, i) => makeFrame(i, i / 24, 300, 300));
    const res = runPostProcessing(paused, {
      exerciseId: 'deadlift',
      calibration: cal3,
      loadKg: 180,
      manualBoundaries: [{ startFrame: 2, endFrame: 20, reversalFrame: 12 }],
    });
    expect(res.vbt.summary.validReps).toBe(0);
    expect(res.recommendation.action).toBe('insufficient');
    expect(res.recommendation.recommendedLoadKg).toBeNull();
    expect(res.recommendation.formScore).toBeNull();
  });

  it('T05: single valid rep => velocityLossPct null, recommendation insufficient', () => {
    const { frames } = makeVerticalReps({ repsCount: 1, romPx: 150 });
    const res = runPostProcessing(frames, { exerciseId: 'deadlift', calibration: cal3, loadKg: 180 });
    expect(res.vbt.summary.validReps).toBe(1);
    expect(res.vbt.summary.velocityLossPct).toBeNull();
    expect(res.recommendation.action).toBe('insufficient');
    expect(res.recommendation.recommendedLoadKg).toBeNull();
  });

  it('T06: horizontal leg press (0 deg) with railAxis detects 3 reps at 45 ± 1 cm and lateral dev 3 ± 0.5 cm', () => {
    const { frames, ux, uy } = makeVerticalReps({ repsCount: 3, romPx: 150, angleDeg: 0, eccentricFirst: true, perpOffsetPx: 10 });
    const noAxis = runPostProcessing(frames, { exerciseId: 'leg_press', calibration: cal3, loadKg: 200 });
    expect(noAxis.vbt.summary.totalReps).toBe(0);
    const withAxis = runPostProcessing(frames, {
      exerciseId: 'leg_press',
      calibration: cal3,
      loadKg: 200,
      railAxis: { pA: { x: 200, y: 380 }, pB: { x: 200 + ux * 150, y: 380 + uy * 150 } },
    });
    expect(withAxis.vbt.summary.totalReps).toBe(3);
    expect(withAxis.vbt.summary.meanRomCm).toBeGreaterThanOrEqual(44);
    expect(withAxis.vbt.summary.meanRomCm).toBeLessThanOrEqual(46);
    expect(withAxis.barpath.overall.maxHorizontalDevCm).toBeGreaterThanOrEqual(2.5);
    expect(withAxis.barpath.overall.maxHorizontalDevCm).toBeLessThanOrEqual(3.5);
    expect(withAxis.recommendation.action).toBe('unsupported');
  });

  it('T07: inclined rail angles (30/45/60/90 deg) hack squat report full 45 ± 1 cm', () => {
    for (const angleDeg of [30, 45, 60, 90]) {
      const { frames, ux, uy } = makeVerticalReps({ repsCount: 3, romPx: 150, angleDeg, eccentricFirst: true });
      const res = runPostProcessing(frames, {
        exerciseId: 'hack_squat',
        calibration: cal3,
        loadKg: 140,
        railAxis: { pA: { x: 200, y: 380 }, pB: { x: 200 + ux * 150, y: 380 + uy * 150 } },
      });
      expect(res.vbt.summary.totalReps).toBe(3);
      expect(res.vbt.summary.meanRomCm).toBeGreaterThanOrEqual(44);
      expect(res.vbt.summary.meanRomCm).toBeLessThanOrEqual(46);
      expect(res.barpath.overall.errorRatePct).toBeLessThan(1);
    }
  });

  it('T08: 15-frame gap yields exactly 15 null instantaneous velocities', () => {
    const { frames } = makeVerticalReps({ repsCount: 1, romPx: 150, fps: 24, concFrames: 24, eccFrames: 16 });
    for (let i = 5; i <= 19; i++) frames[i] = makeFrame(i, frames[i].time, null, null, { tracked: false });
    const res = runPostProcessing(frames, { exerciseId: 'deadlift', calibration: cal3, loadKg: 100 });
    const nullGapCount = res.frames.slice(5, 20).filter((f) => f.vyMs === null).length;
    expect(nullGapCount).toBe(15);
  });

  it('T09: long occlusion inside concentric phase excludes rep from validReps and recommendation', () => {
    const { frames } = makeVerticalReps({ repsCount: 1, romPx: 150, fps: 24, concFrames: 24, eccFrames: 16 });
    for (let i = 5; i <= 19; i++) frames[i] = makeFrame(i, frames[i].time, null, null, { tracked: false });
    const res = runPostProcessing(frames, { exerciseId: 'deadlift', calibration: cal3, loadKg: 100 });
    expect(res.vbt.summary.validReps).toBe(0);
    expect(res.vbt.summary.meanConcentricVel).toBeNull();
    expect(res.recommendation.action).toBe('insufficient');
  });

  it('T10: strided pose inference (73 valid, 72 skipped) reports 0 failures', () => {
    const strided = Array.from({ length: 145 }, (_, i) =>
      i % 2 === 0
        ? makeFrame(i, i / 24, 300, 300, { pose: { valid: true, poseStatus: 'valid', confidence: 0.9, angles: { knee: 120 } } })
        : makeFrame(i, i / 24, 300, 300, { pose: { valid: false, poseStatus: 'skipped', confidence: 0, angles: null } })
    );
    const s = summarizePoseMetrics(strided);
    expect(s.poseAttemptedCount).toBe(73);
    expect(s.poseValidCount).toBe(73);
    expect(s.poseSkippedCount).toBe(72);
    expect(s.poseFailureCount).toBe(0);
  });

  it('T11: simultaneous knee & hip angle change with stride-2 pose yields 0ms lag (±1 sample)', () => {
    const frames = [];
    const fps = 24;
    for (let i = 0; i < 40; i++) {
      const p = i <= 20 ? i / 20 : 1 - (i - 20) / 20;
      const smooth = p * p * (3 - 2 * p);
      const ang = 90 + smooth * 80;
      frames.push(makeFrame(i, i / fps, 300, 380 - smooth * 150, {
        pose: i % 2 === 0
          ? {
            valid: true,
            poseStatus: 'valid',
            confidence: 0.95,
            joints: { hip: { x: 260, y: 240, visibility: 0.9 }, knee: { x: 290, y: 310, visibility: 0.9 }, ankle: { x: 290, y: 390, visibility: 0.9 }, midFoot: { x: 300, y: 390, visibility: 0.9 } },
            angles: { knee: ang, hip: ang, trunkLean: 30 },
          }
          : { valid: false, poseStatus: 'skipped', confidence: 0, joints: null, angles: null },
      }));
    }
    const res = runPostProcessing(frames, { exerciseId: 'deadlift', calibration: cal3, loadKg: 100 });
    expect(res.biomechanics.summary.avgKneeHipLagMs).not.toBeNull();
    expect(Math.abs(res.biomechanics.summary.avgKneeHipLagMs)).toBeLessThanOrEqual(85);
  });

  it('T12: repeated post-processing NEVER mutates raw pose.angles', () => {
    const frames = Array.from({ length: 25 }, (_, i) => {
      const knee = i === 12 ? 150 : 110;
      return makeFrame(i, i / 24, 300, 380 - (i < 12 ? i * 10 : (24 - i) * 10), {
        pose: { valid: true, poseStatus: 'valid', confidence: 0.9, angles: { knee, hip: 100, trunkLean: 25 } },
      });
    });
    const r1 = runPostProcessing(frames, { exerciseId: 'squat', calibration: cal3, loadKg: 100 });
    const r2 = runPostProcessing(frames, { exerciseId: 'squat', calibration: cal3, loadKg: 120 });
    expect(frames[12].pose.angles.knee).toBe(150);
    expect(r1.poseSummary.maxKneeDeg).toBeCloseTo(r2.poseSummary.maxKneeDeg, 4);
  });

  it('T13: 2s concentric lift of 0.45m with 1s mid-lift pause => mean velocity 0.225 ± 0.02 m/s', () => {
    const fps = 24;
    const frames = [];
    let t = 0;
    let idx = 0;
    const pushY = (y) => { frames.push(makeFrame(idx++, t, 300, y)); t += 1 / fps; };
    for (let i = 0; i < 4; i++) pushY(380);
    for (let i = 1; i <= 12; i++) pushY(380 - (i / 12) * 75);
    for (let i = 0; i < 24; i++) pushY(305);
    for (let i = 1; i <= 12; i++) pushY(305 - (i / 12) * 75);
    for (let i = 0; i < 4; i++) pushY(230);

    const ex = getExerciseProfile('deadlift');
    const reps = [{ startFrame: 3, endFrame: 51, reversalFrame: 51, concentricStartFrame: 3, concentricEndFrame: 51, eccentricStartFrame: null, eccentricEndFrame: null }];
    const vbt = computeVBTMetrics(frames, reps, cal3, 100, ex);
    expect(Math.abs(vbt.reps[0].meanConcentricVel - 0.225)).toBeLessThanOrEqual(0.02);
    expect(vbt.reps[0].meanPositiveVel).toBeGreaterThan(0.32);
    expect(vbt.reps[0].romCm).toBeCloseTo(45, 0);
  });

  it('T14: jump mode never recommends weight increase', () => {
    const { frames } = makeVerticalReps({ repsCount: 3, romPx: 150 });
    const jRes = runPostProcessing(frames, { exerciseId: 'jump', calibration: cal3, loadKg: 180 });
    expect(jRes.recommendation.action).toBe('unsupported');
    expect(jRes.recommendation.recommendedLoadKg).toBeNull();
  });

  it('T15: blank/null load withholds recommendation', () => {
    const { frames } = makeVerticalReps({ repsCount: 3, romPx: 150 });
    const noLoad = runPostProcessing(frames, { exerciseId: 'deadlift', calibration: cal3, loadKg: null });
    expect(noLoad.recommendation.action).toBe('insufficient');
    expect(noLoad.recommendation.recommendedLoadKg).toBeNull();
  });

  it('T16: source width 640 keeps first coordinate (320, 300)', () => {
    const r = resolveTargetToAnalysisPx({ x: 320, y: 300, coordSpace: 'analysis' }, 640, 360, 1);
    expect(r.tx).toBe(320);
    expect(r.ty).toBe(300);
  });

  it('T17: source width 1280 single-scale keeps first coordinate (320, 300)', () => {
    const r = resolveTargetToAnalysisPx({ x: 320, y: 300, coordSpace: 'analysis' }, 640, 360, 0.5);
    expect(r.tx).toBe(320);
    expect(r.ty).toBe(300);
  });

  it('T18: source width 1920/3840 single-scale keeps normalized & analysis coordinates exact', () => {
    for (const origW of [1920, 3840]) {
      const scale = 640 / origW;
      const r1 = resolveTargetToAnalysisPx({ x: 320, y: 300, coordSpace: 'analysis' }, 640, 360, scale);
      expect(r1.tx).toBe(320);
      expect(r1.ty).toBe(300);
      const r2 = resolveTargetToAnalysisPx({ u: 0.5, v: 300 / 360 }, 640, 360, scale);
      expect(r2.tx).toBeCloseTo(320, 3);
      expect(r2.ty).toBeCloseTo(300, 3);
    }
  });

  it('T19: featureless flat first frame MUST fail ZNCCTracker.init', () => {
    const flat = new Float32Array(200 * 200).fill(120);
    const tracker = new ZNCCTracker({ patchRadius: 16 });
    expect(tracker.init(flat, 200, 200, 100, 100)).toBe(false);
    expect(tracker.initialized).toBe(false);
    expect(tracker.initError).toBe('flat_or_oob');
  });

  it('T20: invalid reversed trim range (1.5s -> 1.0s) is rejected immediately', async () => {
    const mockVideo = { videoWidth: 640, videoHeight: 480, duration: 5.0, currentTime: 0, readyState: 2 };
    const res = await analyzeVideoFrames(mockVideo, {
      targetPoint: { x: 320, y: 240 },
      trimStart: 1.5,
      trimEnd: 1.0,
      enablePoseAI: false,
    });
    expect(res.error).toBe('invalid_trim_range');
    expect(res.frames.length).toBe(0);
  });

  it('T21: backup import keeps Member A and Member B isolated when IDs collide', async () => {
    _resetMemoryStoreForTest();
    const backup = JSON.stringify({
      app: 'BARPATH AI',
      schemaVersion: 2,
      sessions: [
        { id: 'dup-1', memberCode: 'MEM-A', exerciseId: 'deadlift', createdAt: '2026-12-20T10:00:00Z', loadKg: 140, summary: { totalReps: 5, meanConcentricVel: 0.6 } },
        { id: 'dup-1', memberCode: 'MEM-B', exerciseId: 'squat', createdAt: '2026-12-21T10:00:00Z', loadKg: 100, summary: { totalReps: 5, meanConcentricVel: 0.55 } },
      ],
    });
    const imported = await importBackupJSON(backup);
    expect(imported).toBe(2);
    expect((await getAllSessions('MEM-A')).length).toBe(1);
    expect((await getAllSessions('MEM-B')).length).toBe(1);
    expect(await importBackupJSON(backup)).toBe(0);
  });

  it('T22: LV regression disqualifies 2 close loads (100kg, 102.5kg)', () => {
    const profile = buildPersonalProfile([
      { id: 'l1', memberCode: 'M', exerciseId: 'deadlift', createdAt: '2026-12-20T10:00:00Z', loadKg: 100, summary: { meanConcentricVel: 0.51 } },
      { id: 'l2', memberCode: 'M', exerciseId: 'deadlift', createdAt: '2026-12-21T10:00:00Z', loadKg: 102.5, summary: { meanConcentricVel: 0.50 } },
    ], 'deadlift', 0.15);
    expect(profile.lvProfile.isQualified).toBe(false);
    expect(profile.lvProfile.estimatedE1RM).toBeNull();
    expect(profile.lvProfile.r2).toBeNull();
  });

  it('T23: dist/sw.js precaches actual hashed JS/CSS bundles', async () => {
    const swPath = path.resolve(process.cwd(), 'dist/sw.js');
    expect(fs.existsSync(swPath)).toBe(true);
    const { addedAssets, listeners } = createMockSwEnv(fs.readFileSync(swPath, 'utf-8'));
    await new Promise((r) => listeners.install({ waitUntil: (p) => p.then(r) }));
    expect(addedAssets.some((a) => a.startsWith('./assets/') && a.endsWith('.js'))).toBe(true);
    expect(addedAssets.some((a) => a.startsWith('./assets/') && a.endsWith('.css'))).toBe(true);
  });

  it('T24: dist/sw.js activation deletes old app cache and preserves unrelated app caches', async () => {
    const swPath = path.resolve(process.cwd(), 'dist/sw.js');
    const { storedCaches, deletedKeys, listeners } = createMockSwEnv(fs.readFileSync(swPath, 'utf-8'));
    await new Promise((r) => listeners.activate({ waitUntil: (p) => p.then(r) }));
    expect(deletedKeys).toContain('barpath-ai-core-old');
    expect(deletedKeys).not.toContain('another-app');
    expect(storedCaches.has('another-app')).toBe(true);
  });

  it('T25: 72-frame textured plate sequence at 640px (0 lost, <=2px error, 1 rep)', () => {
    const r = run72FrameTrackingTest(640, 360, cal3);
    expect(r.lostCount).toBe(0);
    expect(r.firstErr).toBeLessThanOrEqual(2);
    expect(r.maxErr).toBeLessThanOrEqual(2);
    expect(r.reps).toBe(1);
  });

  it('T26: 72-frame textured plate sequence at 1280px (0 lost, <=2px error, 1 rep)', () => {
    const r = run72FrameTrackingTest(1280, 720, cal3);
    expect(r.lostCount).toBe(0);
    expect(r.firstErr).toBeLessThanOrEqual(2);
    expect(r.maxErr).toBeLessThanOrEqual(2);
    expect(r.reps).toBe(1);
  });

  it('T27: 72-frame textured plate sequence at 1920px and 3840px 4K (0 lost, <=2px error, 1 rep)', () => {
    for (const [w, h] of [[1920, 1080], [3840, 2160]]) {
      const r = run72FrameTrackingTest(w, h, cal3);
      expect(r.lostCount).toBe(0);
      expect(r.firstErr).toBeLessThanOrEqual(2);
      expect(r.maxErr).toBeLessThanOrEqual(2);
      expect(r.reps).toBe(1);
    }
  });

  it('T28: camera tremor removal yields 0 px horizontal deviation', () => {
    const frames = makeVerticalReps({ repsCount: 1, romPx: 150 }).frames.map((f, i) => ({
      ...f,
      rawX: f.rawX + (i % 2 === 0 ? 5 : -5),
      camTotalDx: i % 2 === 0 ? 5 : -5,
    }));
    const rStab = runPostProcessing(frames, { exerciseId: 'deadlift', calibration: cal3, stabilizationEnabled: true });
    expect(rStab.barpath.overall.maxHorizontalDevPx).toBeCloseTo(0, 3);
  });

  it('T29: 49 disabled empty poses report 0 attempted and 0 failures', () => {
    const disabled = Array.from({ length: 49 }, (_, i) => makeFrame(i, i / 24, 300, 300));
    const s = summarizePoseMetrics(disabled);
    expect(s.poseAttemptedCount).toBe(0);
    expect(s.poseFailureCount).toBe(0);
    expect(s.poseDisabledCount).toBe(49);
  });

  it('T30: incomplete-only rep excludes from validReps and returns null recommendation', () => {
    const { frames } = makeVerticalReps({ repsCount: 1, romPx: 150, concFrames: 18, eccFrames: 18 });
    for (let i = 4; i <= 14; i++) frames[i] = makeFrame(i, frames[i].time, null, null, { tracked: false });
    const res = runPostProcessing(frames, { exerciseId: 'deadlift', calibration: cal3, loadKg: 180 });
    expect(res.vbt.summary.validReps).toBe(0);
    expect(res.recommendation.action).toBe('insufficient');
    expect(res.recommendation.recommendedLoadKg).toBeNull();
  });

  it('T31: 10 deg tilt correction shifts horizontal deviation > 20 px', () => {
    const frames = makeVerticalReps({ repsCount: 1, romPx: 150 }).frames;
    const rTilt = runPostProcessing(frames, { exerciseId: 'deadlift', calibration: cal3, stabilizationEnabled: true, tiltDeg: 10 });
    expect(rTilt.barpath.overall.maxHorizontalDevPx).toBeGreaterThan(20);
  });

  it('T32: halving mm/px halves computed velocity identically', () => {
    const frames = makeVerticalReps({ repsCount: 1, romPx: 150 }).frames;
    const rBase = runPostProcessing(frames, { exerciseId: 'deadlift', calibration: cal3, stabilizationEnabled: true });
    const calHalf = calibrateByPlateDiameter(300, 450); // 1.5 mm/px
    const rHalf = runPostProcessing(frames, { exerciseId: 'deadlift', calibration: calHalf, stabilizationEnabled: true });
    expect(rHalf.vbt.summary.meanConcentricVel).toBeCloseTo(rBase.vbt.summary.meanConcentricVel / 2, 3);
  });
});
