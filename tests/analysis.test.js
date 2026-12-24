import 'fake-indexeddb/auto';
import { describe, it, expect } from 'vitest';
import { analyzeBarPath } from '../src/engines/barpath.js';
import { computeVBTMetrics, segmentReps } from '../src/engines/vbt.js';
import { analyzeBiomechanics } from '../src/engines/biomechanics.js';
import { analyzeStickingPoints } from '../src/engines/stickingPoint.js';
import { getExerciseProfile } from '../src/engines/exerciseProfiles.js';
import { calibrateByPlateDiameter } from '../src/engines/calibration.js';
import { runPostProcessing } from '../src/engines/pipeline.js';
import {
  saveSession,
  getAllSessions,
  buildPersonalProfile,
  exportBackupJSON,
  importBackupJSON,
} from '../src/engines/personalLearning.js';
import { recommendNextSet } from '../src/engines/recommender.js';

function makeDeadliftFrames({ repsCount = 3, withGap = false, addStickingRep = false } = {}) {
  const fps = 24;
  const cal = calibrateByPlateDiameter(100, 450); // 4.5 mm/px => 138px ≈ 62cm
  const frames = [];
  let t = 0;
  let idx = 0;

  const push = (x, y, tracked = true, angles = { knee: 120, hip: 95, trunkLean: 40 }) => {
    frames.push({
      frameIdx: idx++,
      time: t,
      rawX: tracked ? x : null,
      rawY: tracked ? y : null,
      x: tracked ? x : null,
      y: tracked ? y : null,
      stabX: tracked ? x : null,
      stabY: tracked ? y : null,
      tracked,
      confidence: tracked ? 0.95 : 0.1,
      status: tracked ? 'tracked' : 'lost',
      camTotalDx: 0,
      camTotalDy: 0,
      pose: {
        valid: true,
        side: 'right',
        confidence: 0.9,
        joints: {
          hip: { x: x - 50, y: y - 40, visibility: 0.9 },
          knee: { x: x - 20, y: y + 10, visibility: 0.9 },
          ankle: { x: x - 25, y: y + 90, visibility: 0.9 },
          midFoot: { x: x - 10, y: y + 92, visibility: 0.9 },
        },
        angles,
      },
    });
    t += 1 / fps;
  };

  for (let i = 0; i < 6; i++) push(300, 380);

  for (let r = 0; r < repsCount; r++) {
    // Make each rep progressively slower (velocity loss)
    const concFrames = 16 + r * 7;
    const drift = 10 + r * 6;
    const stickThisRep = addStickingRep && r === repsCount - 1;

    for (let i = 0; i <= concFrames; i++) {
      let p = i / concFrames;
      if (stickThisRep) {
        p = Math.max(0, Math.min(1, p - 0.12 * Math.sin(p * Math.PI * 2) * Math.exp(-Math.pow((p - 0.5) / 0.2, 2))));
      }
      const x = 300 + Math.sin(p * Math.PI) * drift;
      const y = 380 - p * 138;
      const lost = withGap && r === 0 && i >= 6 && i <= 7;
      push(x, y, !lost, {
        knee: 110 + p * 65,
        hip: 75 + p * 98,
        trunkLean: Math.max(6, 48 - p * 40 + r * 4),
      });
    }
    for (let i = 0; i < 5; i++) push(300, 242, true, { knee: 175, hip: 173, trunkLean: 8 });
    const eccFrames = 18;
    for (let i = 1; i <= eccFrames; i++) {
      const p = 1 - i / eccFrames;
      push(300 + Math.sin(p * Math.PI) * (drift * 0.6), 380 - p * 138, true, {
        knee: 110 + p * 65,
        hip: 75 + p * 98,
        trunkLean: Math.max(6, 48 - p * 40),
      });
    }
    for (let i = 0; i < 5; i++) push(300, 380);
  }

  return { frames, cal };
}

describe('barpath, vbt, biomechanics, stickingPoint, pipeline', () => {
  it('computes exact RMS/ROM BarPath error rate and ignores lost gaps', () => {
    const { frames, cal } = makeDeadliftFrames({ repsCount: 2, withGap: true });
    const ex = getExerciseProfile('deadlift');
    const reps = segmentReps(frames, ex);
    expect(reps.length).toBeGreaterThanOrEqual(2);

    const bp = analyzeBarPath(frames, reps, cal);
    expect(bp.overall.errorRatePct).toBeGreaterThan(0);
    expect(bp.overall.verticalRomCm).toBeCloseTo(62.1, 0);
    expect(bp.overall.actualPathLengthCm).toBeGreaterThan(0);
  });

  it('returns null m/s and cm when uncalibrated while still detecting reps', () => {
    const { frames } = makeDeadliftFrames({ repsCount: 3 });
    const ex = getExerciseProfile('deadlift');
    const analysis = runPostProcessing(frames, { exerciseId: 'deadlift', calibration: null, loadKg: 200 });
    expect(analysis.vbt.summary.totalReps).toBe(3);
    expect(analysis.vbt.summary.meanConcentricVel).toBeNull();
    expect(analysis.vbt.summary.peakConcentricVel).toBeNull();
    expect(analysis.vbt.summary.meanRomCm).toBeNull();
    expect(analysis.vbt.summary.meanPowerW).toBeNull();
    expect(analysis.exerciseId).toBe(ex.id);
  });

  it('computes progressive velocity loss, biomechanics torque reference, and sticking point', () => {
    const { frames, cal } = makeDeadliftFrames({ repsCount: 3, addStickingRep: true });
    const analysis = runPostProcessing(frames, {
      exerciseId: 'deadlift',
      calibration: cal,
      loadKg: 220,
      width: 640,
      height: 480,
    });

    expect(analysis.vbt.summary.totalReps).toBe(3);
    expect(analysis.vbt.summary.meanConcentricVel).toBeGreaterThan(0.3);
    expect(analysis.vbt.summary.peakConcentricVel).toBeGreaterThan(analysis.vbt.summary.meanConcentricVel);
    expect(analysis.vbt.summary.velocityLossPct).toBeGreaterThan(20);
    expect(analysis.biomechanics.summary.isReferenceEstimate).toBe(true);
    expect(analysis.biomechanics.summary.maxHipExternalMomentNm).toBeGreaterThan(50);

    // Rep 3 intentionally has a mid-pull sticking dip
    expect(analysis.sticking.summary.repsWithSticking).toBeGreaterThan(0);
    expect(analysis.sticking.byRep[2].hasStickingPoint).toBe(true);

    // E01: On 'stop', recommendedLoadKg MUST be null; on 'decrease', <= 220
    expect(['decrease', 'stop']).toContain(analysis.recommendation.action);
    if (analysis.recommendation.action === 'stop') {
      expect(analysis.recommendation.recommendedLoadKg).toBeNull();
    } else {
      expect(analysis.recommendation.recommendedLoadKg).toBeLessThanOrEqual(220);
    }
  });
});

describe('personalLearning & recommender', () => {
  it('stores sessions in IndexedDB, builds LV regression profile, and restores backup JSON', async () => {
    const m = 'TEST-M1';
    await saveSession({
      id: 't1',
      memberCode: m,
      exerciseId: 'deadlift',
      createdAt: new Date(Date.now() - 86400000 * 5).toISOString(),
      loadKg: 140,
      summary: { totalReps: 5, meanConcentricVel: 0.72, velocityLossPct: 12, meanRomCm: 62 },
      barpath: { errorRatePct: 2.1 },
    });
    await saveSession({
      id: 't2',
      memberCode: m,
      exerciseId: 'deadlift',
      createdAt: new Date(Date.now() - 86400000 * 2).toISOString(),
      loadKg: 180,
      summary: { totalReps: 5, meanConcentricVel: 0.52, velocityLossPct: 18, meanRomCm: 61 },
      barpath: { errorRatePct: 2.8 },
    });
    await saveSession({
      id: 't3',
      memberCode: m,
      exerciseId: 'deadlift',
      createdAt: new Date().toISOString(),
      loadKg: 220,
      summary: { totalReps: 3, meanConcentricVel: 0.34, velocityLossPct: 26, meanRomCm: 60 },
      barpath: { errorRatePct: 3.4 },
    });

    const sessions = await getAllSessions(m);
    expect(sessions.length).toBe(3);

    const profile = buildPersonalProfile(sessions, 'deadlift', 0.15);
    expect(profile.activeCount).toBe(3);
    expect(profile.lvProfile.slope).toBeLessThan(0);
    expect(profile.lvProfile.estimatedE1RM).toBeGreaterThan(220);
    expect(profile.lvProfile.r2).toBeGreaterThan(0.95);

    const json = exportBackupJSON(sessions);
    const dupCount = await importBackupJSON(json);
    expect(dupCount).toBe(0);

    // Increase recommendation check when validReps >= 2, fatigue & error are low
    const rec = recommendNextSet(
      {
        loadKg: 180,
        calibration: { mmPerPx: 3 },
        timingQuality: 'exact',
        poseSummary: { poseValidCount: 10 },
        vbt: {
          reps: [
            { isIncomplete: false, romCm: 62, meanConcentricVel: 0.58 },
            { isIncomplete: false, romCm: 61, meanConcentricVel: 0.54 },
          ],
          summary: { meanConcentricVel: 0.56, peakConcentricVel: 0.9, refVel: 0.58, velocityLossPct: 6.9 },
        },
        barpath: { overall: { errorRatePct: 1.8, maxHorizontalDevCm: 1.9 } },
        sticking: { summary: { avgGrindingVelMs: null, totalGrindingSec: 0 } },
        biomechanics: { byRep: [] },
      },
      profile,
      getExerciseProfile('deadlift')
    );
    expect(rec.action).toBe('increase');
    expect(rec.recommendedLoadKg).toBe(185);
  });
});
