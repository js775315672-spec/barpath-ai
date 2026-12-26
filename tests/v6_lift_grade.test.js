import { describe, expect, it } from 'vitest';
import { ZNCCTracker } from '../src/engines/tracker.js';
import { analyzeStickingPoints } from '../src/engines/stickingPoint.js';
import { computeKinematics, computeVBTMetrics } from '../src/engines/vbt.js';
import {
  buildPersonalPoseBaseline,
  comparePoseToBaseline,
  extractRepPoseProfiles,
  projectBaselineSkeletonToFrame,
} from '../src/engines/poseBaseline.js';
import { computePerformanceScores } from '../src/engines/performanceScore.js';
import { calculatePlateLoading } from '../src/engines/plateCalculator.js';
import { runPostProcessing } from '../src/engines/pipeline.js';
import { buildPersonalProfile } from '../src/engines/personalLearning.js';
import { getExerciseProfile } from '../src/engines/exerciseProfiles.js';

function renderTexturedPlateFrame(width, height, px, py, radius = 32) {
  const gray = new Float32Array(width * height);
  // Subtle gym rack vertical bars for realistic textured background
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      gray[row + x] = 28 + ((x % 60 < 5) ? 20 : 0) + ((y % 80 < 3) ? 8 : 0);
    }
  }
  const r2 = radius * radius;
  const x0 = Math.max(0, Math.floor(px - radius - 2));
  const x1 = Math.min(width - 1, Math.ceil(px + radius + 2));
  const y0 = Math.max(0, Math.floor(py - radius - 2));
  const y1 = Math.min(height - 1, Math.ceil(py + radius + 2));
  for (let y = y0; y <= y1; y++) {
    const dy = y - py;
    const row = y * width;
    for (let x = x0; x <= x1; x++) {
      const dx = x - px;
      const d2 = dx * dx + dy * dy;
      if (d2 <= r2) {
        const d = Math.sqrt(d2) / radius;
        let v = 175;
        if (Math.abs(d - 0.68) < 0.08) v = 245;
        else if (d < 0.25) v = 15;
        else if (Math.abs(dx) < 5 && d > 0.26 && d < 0.60) v = 240;
        else if (Math.abs(dy) < 5 && d > 0.26 && d < 0.60) v = 240;
        gray[row + x] = v;
      }
    }
  }
  return gray;
}

describe('v6 LIFT APP-grade P0 border tracking, 8-phase, baseline, scores & plate calc', () => {
  it('tracks interior-anchored template smoothly all the way to right border (X=636.68/640) via partial-overlap ZNCC', () => {
    const W = 480;
    const H = 480;
    const startX = 335;
    const startY = 240;
    const tracker = new ZNCCTracker({ patchRadius: 18, searchRadius: 42, confidenceThreshold: 0.56 });

    const f0 = renderTexturedPlateFrame(W, H, startX, startY, 38);
    expect(tracker.init(f0, W, H, startX, startY)).toBe(true);

    // Move plate from interior (335) right to x=477 (3px from right edge!) and back to 335
    const xs = [];
    for (let x = 335; x <= 477; x += 6) xs.push(x);
    for (let x = 471; x >= 335; x -= 6) xs.push(x);

    const errs = [];
    for (let i = 0; i < xs.length; i++) {
      const gx = xs[i];
      const frame = renderTexturedPlateFrame(W, H, gx, startY, 38);
      const res = tracker.trackFrame(frame, W, H, i + 1);
      expect(res.tracked).toBe(true);
      errs.push(Math.hypot(res.x - gx, res.y - startY));
    }
    const rmse = Math.sqrt(errs.reduce((s, e) => s + e * e, 0) / errs.length);
    expect(rmse).toBeLessThanOrEqual(3.0);
  });

  it('produces 8-phase lift breakdown with sticking dip + peakEccentricVel + perFramePhase', () => {
    // Build a 1-rep deadlift with deliberate mid-concentric sticking dip & eccentric lowering
    const fps = 30;
    const cal = { mmPerPx: 5.0, calibrated: true, method: 'plate' };
    const exCfg = getExerciseProfile('deadlift');
    // Heights in cm (start 0 -> fast rise -> dip/grind -> rebound -> lockout 60 -> lower back to 0)
    const upCm = [0, 0, 2, 6, 12, 19, 25, 29, 31, 32, 33, 35, 39, 45, 52, 57, 59, 60, 60, 60];
    const downCm = [59, 55, 48, 39, 29, 19, 10, 3, 0, 0];
    const heightsCm = [...upCm, ...downCm];
    const baseY = 400;
    const frames = heightsCm.map((hCm, i) => {
      const y = baseY - (hCm * 10) / cal.mmPerPx;
      return {
        frameIdx: i,
        time: i / fps,
        rawX: 300,
        rawY: y,
        x: 300,
        y,
        stabX: 300,
        stabY: y,
        tracked: true,
        confidence: 0.95,
        pose: { valid: false, angles: null, joints: null },
      };
    });
    const kin = computeKinematics(frames, cal);
    const reps = [{
      repIndex: 1,
      startFrame: 0,
      endFrame: frames.length - 1,
      concentricStartFrame: 1,
      concentricEndFrame: 17,
      eccentricStartFrame: 20,
      eccentricEndFrame: 28,
      pauseDuration: 0.06,
      eccentricDuration: 8 / fps,
      isIncomplete: false,
    }];
    const vbt = computeVBTMetrics(frames, reps, cal, 200, exCfg, null, { kinematics: kin });
    expect(vbt.reps[0].peakEccentricVel).toBeGreaterThan(0.5);

    const stick = analyzeStickingPoints(frames, vbt.reps, kin, cal, 'deadlift');
    expect(stick.byRep[0].hasStickingPoint).toBe(true);
    const ph = stick.byRep[0].phases;
    expect(ph).toBeTruthy();
    expect(ph.initialAccel.peakAccMs2).toBeGreaterThan(0);
    expect(ph.firstPeak.velMs).toBeGreaterThan(0);
    expect(ph.sticking).toBeTruthy();
    expect(ph.reAccel).toBeTruthy();
    expect(ph.lockout).toBeTruthy();
    expect(ph.eccentric.peakVelMs).toBeGreaterThan(0.5);
    expect(ph.transition.isBounce).toBe(true);
    expect(stick.perFramePhase.length).toBe(frames.length);
    expect(stick.perFramePhase.some((p) => p.code === 'sticking')).toBe(true);
    expect(stick.perFramePhase.some((p) => p.code === 'eccentric')).toBe(true);
  });

  it('extracts personal pose baseline, compares same-ROM checkpoints, falls back to rep 1, and projects skeleton', () => {
    const makePoseFrame = (idx, t, y, kneeDeg, hipDeg, trunkDeg) => ({
      frameIdx: idx,
      time: t,
      rawX: 300,
      rawY: y,
      x: 300,
      y,
      stabX: 300,
      stabY: y,
      tracked: true,
      confidence: 0.95,
      pose: {
        valid: true,
        angles: { knee: kneeDeg, hip: hipDeg, ankle: 95, trunkLean: trunkDeg },
        joints: {
          shoulder: { x: 290, y: 180 },
          elbow: { x: 295, y: 240 },
          wrist: { x: 300, y: 295 },
          hip: { x: 250, y: 270 },
          knee: { x: 280, y: 340 },
          ankle: { x: 265, y: 410 },
        },
      },
    });
    const frames = [
      makePoseFrame(0, 0.0, 400, 90, 75, 45),
      makePoseFrame(1, 0.2, 360, 115, 100, 38),
      makePoseFrame(2, 0.4, 320, 140, 130, 28),
      makePoseFrame(3, 0.6, 280, 170, 172, 10),
      makePoseFrame(4, 0.8, 400, 88, 72, 48),
      makePoseFrame(5, 1.0, 360, 108, 92, 44),
      makePoseFrame(6, 1.2, 320, 132, 118, 36),
      makePoseFrame(7, 1.4, 280, 168, 168, 14),
    ];
    const exCfg = getExerciseProfile('deadlift');
    const kin = computeKinematics(frames, { mmPerPx: 5, calibrated: true });
    const reps = [
      { repIndex: 1, concentricStartFrame: 0, concentricEndFrame: 3, isIncomplete: false },
      { repIndex: 2, concentricStartFrame: 4, concentricEndFrame: 7, isIncomplete: false },
    ];
    const profiles = extractRepPoseProfiles(frames, reps, kin, exCfg);
    expect(profiles.length).toBe(2);

    // Intra-set fallback when no personal history exists
    const intra = comparePoseToBaseline(profiles, null, exCfg);
    expect(intra.available).toBe(true);
    expect(intra.source).toBe('intra_set_first_rep');
    expect(intra.disclaimerKo).toContain('2D');
    expect(intra.maxDrift).toBeTruthy();

    // Cross-session aggregation
    const hist = buildPersonalPoseBaseline([
      { id: 's1', exerciseId: 'deadlift', tier: 'active', isDemo: false, learningEligible: true, poseProfile: profiles[0] },
      { id: 'demo', exerciseId: 'deadlift', tier: 'active', isDemo: true, learningEligible: false, poseProfile: profiles[1] },
    ], 'deadlift');
    expect(hist.sessionCount).toBe(1);
    const vsHist = comparePoseToBaseline(profiles, hist, exCfg);
    expect(vsHist.source).toBe('personal_history');

    // Projection scales onto live frame torso length
    const proj = projectBaselineSkeletonToFrame(hist.checkpoints[50], frames[2], exCfg);
    expect(proj.shoulder).toBeTruthy();
    expect(proj.knee).toBeTruthy();
  });

  it('computes transparent MOVE/DIFF/PWR/STR scores and strictly withholds when uncalibrated or machine', () => {
    const baseFrames = [];
    for (let i = 0; i < 60; i++) {
      const t = i / 24;
      const y = 380 - 110 * (0.5 - 0.5 * Math.cos(t * Math.PI * 1.6));
      baseFrames.push({
        frameIdx: i,
        time: t,
        rawX: 320 + Math.sin(t * 2) * 3,
        rawY: y,
        tracked: true,
        confidence: 0.96,
        pose: { valid: false, angles: null, joints: null },
      });
    }
    const full = runPostProcessing(baseFrames, {
      exerciseId: 'deadlift',
      calibration: { mmPerPx: 4.5, calibrated: true, method: 'plate' },
      loadKg: 180,
      width: 640,
      height: 480,
    });
    expect(full.performanceScores.cards.map((c) => c.key)).toEqual(['MOVE', 'DIFF', 'PWR', 'STR']);
    for (const c of full.performanceScores.cards) {
      expect(c.status).toBe('computed');
      expect(c.score).toBeGreaterThanOrEqual(0);
      expect(c.score).toBeLessThanOrEqual(100);
      expect(c.formulaKo.length).toBeGreaterThan(5);
    }

    const uncal = runPostProcessing(baseFrames, { exerciseId: 'deadlift', calibration: null, loadKg: 180 });
    expect(uncal.performanceScores.cards.find((c) => c.key === 'DIFF').status).toBe('withheld');
    expect(uncal.performanceScores.cards.find((c) => c.key === 'PWR').status).toBe('withheld');
    expect(uncal.performanceScores.cards.find((c) => c.key === 'STR').status).toBe('withheld');

    const mach = runPostProcessing(baseFrames, {
      exerciseId: 'hack_squat',
      calibration: { mmPerPx: 4.5, calibrated: true },
      loadKg: 180,
      autoDetectRailAxis: true,
    });
    expect(mach.performanceScores.cards.find((c) => c.key === 'PWR').status).toBe('withheld');
    expect(mach.performanceScores.cards.find((c) => c.key === 'STR').status).toBe('withheld');
  });

  it('calculates per-side IPF plate loading accurately (260kg, 15kg bar, 0kg machine, remainder)', () => {
    const p260 = calculatePlateLoading(260, { barKg: 20 });
    expect(p260.valid).toBe(true);
    expect(p260.perSideKg).toBe(120);
    expect(p260.remainderKg).toBe(0);
    expect(p260.perSidePlates[0]).toMatchObject({ kg: 25, count: 4 });
    expect(p260.perSidePlates[1]).toMatchObject({ kg: 20, count: 1 });

    const p15 = calculatePlateLoading(95, { barKg: 15 });
    expect(p15.perSideKg).toBe(40);
    expect(p15.perSidePlates).toMatchObject([{ kg: 25, count: 1 }, { kg: 15, count: 1 }]);

    const pMach = calculatePlateLoading(160, { barKg: 20, isMachinePerSide: true });
    expect(pMach.barKg).toBe(0);
    expect(pMach.perSideKg).toBe(80);

    const pRem = calculatePlateLoading(101, { barKg: 20 });
    expect(pRem.achievableKg).toBe(100);
    expect(pRem.remainderKg).toBe(1);
  });

  it('exposes e1rmHistory and recurringStickingJoint in buildPersonalProfile', () => {
    const profile = buildPersonalProfile([
      {
        id: 'a', exerciseId: 'deadlift', tier: 'active', createdAt: '2026-12-01T10:00:00Z', loadKg: 180,
        summary: { meanConcentricVel: 0.48, estimatedE1RM: 225, meanRomCm: 58, velocityLossPct: 22 },
        sticking: { avgStickingRomPct: 48, avgKneeDeg: 112 },
      },
      {
        id: 'b', exerciseId: 'deadlift', tier: 'active', createdAt: '2026-12-10T10:00:00Z', loadKg: 180,
        summary: { meanConcentricVel: 0.52, estimatedE1RM: 235, meanRomCm: 59, velocityLossPct: 19 },
        sticking: { avgStickingRomPct: 50, avgKneeDeg: 116 },
      },
    ], 'deadlift');
    expect(profile.e1rmHistory).toHaveLength(2);
    expect(profile.e1rmHistory[1].e1rm).toBe(235);
    expect(profile.recurringStickingJoint.avgRomPct).toBe(49);
    expect(profile.recurringStickingJoint.avgKneeDeg).toBe(114);
  });
});
