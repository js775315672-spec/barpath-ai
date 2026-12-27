import { describe, expect, it, vi } from 'vitest';
import { recommendNextSet } from '../src/engines/recommender.js';
import { getExerciseProfile } from '../src/engines/exerciseProfiles.js';
import {
  buildPersonalProfile,
  evaluateLearningEligibility,
} from '../src/engines/personalLearning.js';
import { computePerformanceScores } from '../src/engines/performanceScore.js';
import { PoseAIEngine } from '../src/engines/poseAI.js';

function makeFrames(count, trackedMaskFn = () => true) {
  return Array.from({ length: count }, (_, i) => ({
    frameIdx: i,
    time: i / 30,
    tracked: Boolean(trackedMaskFn(i)),
    confidence: trackedMaskFn(i) ? 0.94 : 0,
  }));
}

function makeRep(repIndex, startFrame, endFrame, vel, romCm = 55) {
  return {
    repIndex,
    startFrame,
    endFrame,
    concentricStartFrame: startFrame,
    concentricEndFrame: endFrame,
    meanConcentricVel: vel,
    peakConcentricVel: vel * 1.45,
    romCm,
    concentricCoverageRatio: 0.95,
    meanConcentricConf: 0.92,
    isIncomplete: false,
  };
}

describe('V6.1 P0-01 recommender audit hardening', () => {
  const deadlift = getExerciseProfile('deadlift');

  it('hard-blocks when actual frame tracking is 1% even if lostSummary lies as 0 and summary claims valid reps', () => {
    const frames = makeFrames(100, (i) => i === 0);
    const analysis = {
      exerciseId: 'deadlift',
      loadKg: 180,
      calibration: { mmPerPx: 4.5 },
      timingQuality: 'exact',
      frames,
      lostSummary: { lostFrameCount: 0 }, // stale/inconsistent summary
      vbt: {
        summary: {
          validReps: 3,
          meanConcentricVel: 0.52,
          peakConcentricVel: 0.81,
          refVel: 0.55,
          velocityLossPct: 10,
        },
        reps: [makeRep(1, 0, 20, 0.55), makeRep(2, 25, 45, 0.52), makeRep(3, 50, 70, 0.49)],
      },
      barpath: { overall: {} }, // no form metrics
      poseSummary: { poseValidCount: 0, poseAttemptedCount: 0 },
    };

    const rec = recommendNextSet(analysis, null, deadlift);
    expect(rec.action).toBe('insufficient');
    expect(rec.recommendedLoadKg).toBeNull();
    expect(rec.formScore).toBeNull();
    expect(rec.reliabilityTier).toBe('low');
    expect(rec.reasons.some((r) => r.includes('추적') || r.includes('80%'))).toBe(true);
  });

  it('cross-validates each rep directly against analysis.frames and blocks when < 2 reps survive', () => {
    // 80/100 frames tracked (80% overall), but rep 2 and rep 3 fall mostly inside the 20 lost frames
    const frames = makeFrames(100, (i) => i < 70 || i >= 90);
    const analysis = {
      exerciseId: 'deadlift',
      loadKg: 140,
      calibration: { mmPerPx: 4.5 },
      timingQuality: 'exact',
      frames,
      lostSummary: { lostFrameCount: 20 },
      vbt: {
        summary: { validReps: 3, meanConcentricVel: 0.5, refVel: 0.54, velocityLossPct: 11 },
        reps: [
          makeRep(1, 5, 25, 0.54),
          makeRep(2, 70, 82, 0.50), // 0/13 tracked -> rejected
          makeRep(3, 75, 89, 0.48), // 0/15 tracked -> rejected
        ],
      },
      barpath: { overall: { errorRatePct: 2.0 } },
      poseSummary: { poseValidCount: 10, poseAttemptedCount: 12 },
    };

    const rec = recommendNextSet(analysis, null, deadlift);
    expect(rec.action).toBe('insufficient');
    expect(rec.recommendedLoadKg).toBeNull();
  });

  it('defaults missing timingQuality to unknown (never exact) and blocks load increase', () => {
    const frames = makeFrames(100, () => true);
    const analysis = {
      exerciseId: 'deadlift',
      loadKg: 140,
      calibration: { mmPerPx: 4.5 },
      // timingQuality intentionally omitted!
      frames,
      lostSummary: { lostFrameCount: 0 },
      vbt: {
        summary: {
          validReps: 3,
          meanConcentricVel: 0.65,
          peakConcentricVel: 1.05,
          refVel: 0.68,
          lastRepMeanVel: 0.62,
          velocityLossPct: 8.8,
          romRetentionPct: 98,
        },
        reps: [makeRep(1, 5, 25, 0.68), makeRep(2, 35, 55, 0.65), makeRep(3, 65, 85, 0.62)],
      },
      barpath: { overall: { errorRatePct: 1.8 } },
      poseSummary: { poseValidCount: 20, poseAttemptedCount: 20 },
    };

    const rec = recommendNextSet(analysis, null, deadlift, { goal: 'hypertrophy' });
    expect(rec.action).not.toBe('increase');
    expect(rec.action).toBe('maintain');
    expect(rec.reliabilityReasons.some((r) => r.includes('타임스탬프') || r.includes('시간'))).toBe(true);
  });

  it('returns formScore = null (never fabricated 95) when 0 form factors are measured', () => {
    const analysis = {
      exerciseId: 'deadlift',
      loadKg: 160,
      calibration: { mmPerPx: 4.5 },
      timingQuality: 'exact',
      frames: makeFrames(100, () => true),
      lostSummary: { lostFrameCount: 0 },
      vbt: {
        summary: {
          validReps: 3,
          meanConcentricVel: 0.56,
          refVel: 0.60,
          lastRepMeanVel: 0.52,
          velocityLossPct: 13.3,
          // no romRetentionPct
        },
        reps: [makeRep(1, 5, 25, 0.60, null), makeRep(2, 35, 55, 0.56, null), makeRep(3, 65, 85, 0.52, null)],
      },
      barpath: { overall: {} }, // no errorRatePct or consistencyScore
      poseSummary: { poseValidCount: 0, poseAttemptedCount: 0 },
    };

    const rec = recommendNextSet(analysis, null, deadlift, { goal: 'hypertrophy' });
    expect(rec.formScore).toBeNull();
    // Should NOT increase load without form verification
    expect(rec.action).not.toBe('increase');
  });

  it('preserves exact loadKg on maintain and syncs headline reps with active goal alternative', () => {
    const analysis = {
      exerciseId: 'deadlift',
      loadKg: 181.3,
      calibration: { mmPerPx: 4.5 },
      timingQuality: 'exact',
      frames: makeFrames(100, () => true),
      lostSummary: { lostFrameCount: 0 },
      vbt: {
        summary: {
          validReps: 3,
          meanConcentricVel: 0.45,
          refVel: 0.49,
          lastRepMeanVel: 0.41,
          velocityLossPct: 16.3,
          romRetentionPct: 96,
        },
        reps: [makeRep(1, 5, 25, 0.49), makeRep(2, 35, 55, 0.45), makeRep(3, 65, 85, 0.41)],
      },
      barpath: { overall: { errorRatePct: 2.2 } },
      poseSummary: { poseValidCount: 15, poseAttemptedCount: 15 },
    };

    const rec = recommendNextSet(analysis, null, deadlift, { goal: 'strength', plateStepKg: 5 });
    expect(rec.action).toBe('maintain');
    expect(rec.recommendedLoadKg).toBe(181.3);
    expect(rec.deltaKg).toBe(0);
    expect(rec.recommendedRepsRange).toBe(rec.alternatives.strength.reps);
  });
});

describe('V6.1 P1-03 machine-relative recommendation for hack_squat / leg_press', () => {
  const hack = getExerciseProfile('hack_squat');

  it('keeps hack_squat unsupported without machineId, enables machine_relative with machineId + railAxis', () => {
    expect(hack.supportsLoadRecommendation).toBe(false);
    expect(hack.supportsMachineRelativeRecommendation).toBe(true);

    const baseAnalysis = {
      exerciseId: 'hack_squat',
      loadKg: 120,
      calibration: { mmPerPx: 4.5 },
      timingQuality: 'exact',
      railAxis: { pA: { x: 100, y: 100 }, pB: { x: 200, y: 200 }, angleDeg: 45 },
      frames: makeFrames(100, () => true),
      lostSummary: { lostFrameCount: 0 },
      vbt: {
        summary: {
          validReps: 3,
          meanConcentricVel: 0.65,
          refVel: 0.68,
          lastRepMeanVel: 0.62,
          velocityLossPct: 8.8,
          romRetentionPct: 98,
        },
        reps: [makeRep(1, 5, 25, 0.68), makeRep(2, 35, 55, 0.65), makeRep(3, 65, 85, 0.62)],
      },
      barpath: { overall: { errorRatePct: 1.8 } },
      poseSummary: { poseValidCount: 15, poseAttemptedCount: 15 },
    };

    // Without machineId -> unsupported (backward compat with T06)
    const noId = recommendNextSet(baseAnalysis, null, hack);
    expect(noId.action).toBe('unsupported');

    // Eligibility check
    const eligNoId = evaluateLearningEligibility(
      { exerciseConfig: hack, loadKg: 120, calibration: { mmPerPx: 4.5 }, frames: makeFrames(100), lostSummary: { lostFrameCount: 0 }, vbt: { summary: { validReps: 3 } }, railAxis: baseAnalysis.railAxis }
    );
    expect(eligNoId.eligible).toBe(false);

    const eligWithId = evaluateLearningEligibility(
      { exerciseConfig: hack, machineId: 'HS-01', loadKg: 120, calibration: { mmPerPx: 4.5 }, frames: makeFrames(100), lostSummary: { lostFrameCount: 0 }, vbt: { summary: { validReps: 3 } }, railAxis: baseAnalysis.railAxis }
    );
    expect(eligWithId.eligible).toBe(true);

    // With machineId='HS-01' and < 2 historical records -> blocks 'increase'
    const withIdNoHist = recommendNextSet({ ...baseAnalysis, machineId: 'HS-01' }, { activeCount: 1 }, hack, { goal: 'hypertrophy' });
    expect(withIdNoHist.recommendationMode).toBe('machine_relative');
    expect(withIdNoHist.machineId).toBe('HS-01');
    expect(withIdNoHist.action).not.toBe('increase');

    // History isolation between HS-01 and HS-02 + no free-weight MVT/e1RM
    const sessions = [
      {
        id: 'hs1-a', exerciseId: 'hack_squat', machineId: 'HS-01', loadKg: 100, isDemo: false, learningEligible: true, tier: 'active', createdAt: '2026-12-20T10:00:00Z',
        summary: { validReps: 3, meanConcentricVel: 0.58, firstRepMeanVel: 0.62, lastRepMeanVel: 0.55, velocityLossPct: 11, romRetentionPct: 97 },
      },
      {
        id: 'hs1-b', exerciseId: 'hack_squat', machineId: 'HS-01', loadKg: 120, isDemo: false, learningEligible: true, tier: 'active', createdAt: '2026-12-22T10:00:00Z',
        summary: { validReps: 3, meanConcentricVel: 0.50, firstRepMeanVel: 0.54, lastRepMeanVel: 0.46, velocityLossPct: 14, romRetentionPct: 96 },
      },
      {
        id: 'hs2-a', exerciseId: 'hack_squat', machineId: 'HS-02', loadKg: 200, isDemo: false, learningEligible: true, tier: 'active', createdAt: '2026-12-23T10:00:00Z',
        summary: { validReps: 3, meanConcentricVel: 0.70, firstRepMeanVel: 0.74, lastRepMeanVel: 0.67, velocityLossPct: 9, romRetentionPct: 99 },
      },
    ];
    const profHS1 = buildPersonalProfile(sessions, 'hack_squat', null, { machineId: 'HS-01', isMachineRelative: true });
    expect(profHS1.activeCount).toBe(2);
    expect(profHS1.lvProfile.isMachineRelative).toBe(true);
    expect(profHS1.lvProfile.estimatedE1RM).toBeNull();
    expect(profHS1.lvProfile.mvt).toBeNull();

    const profHS2 = buildPersonalProfile(sessions, 'hack_squat', null, { machineId: 'HS-02', isMachineRelative: true });
    expect(profHS2.activeCount).toBe(1);

    const withHist = recommendNextSet({ ...baseAnalysis, machineId: 'HS-01' }, profHS1, hack, { goal: 'hypertrophy' });
    expect(withHist.recommendationMode).toBe('machine_relative');
    expect(withHist.action).toBe('increase');
    expect(withHist.recommendedLoadKg).toBeGreaterThan(120);
  });
});

describe('V6.1 P2-01 reference scores & bench J-curve, P1-01 Pose ROI downscale', () => {
  it('labels MOVE/DIFF/PWR/STR as reference indices, uses bench J-curve consistency, and omits missing sticking in DIFF', () => {
    const res = computePerformanceScores({
      exerciseId: 'bench',
      exerciseConfig: getExerciseProfile('bench'),
      loadKg: 100,
      calibration: { mmPerPx: 4.5 },
      frames: makeFrames(60, () => true),
      lostSummary: { lostFrameCount: 0 },
      barpath: { consistencyScore: 42, personalCurveConsistencyScore: 91 },
      vbt: {
        summary: {
          validReps: 3,
          romRetentionPct: 98,
          velocityLossPct: 16,
          firstRepMeanVel: 0.55,
          lastRepMeanVel: 0.46,
          refVel: 0.55,
          estimatedE1RM: 125,
          e1RMSource: 'mvt_estimate',
        },
        reps: [makeRep(1, 5, 20, 0.55)],
      },
      sticking: { byRep: [], summary: {} }, // missing sticking!
    });

    expect(res.noteKo).toContain('참고');
    expect(res.noteKo).toContain('W');
    expect(res.noteKo).toContain('1RM');
    const move = res.cards.find((c) => c.key === 'MOVE');
    const diff = res.cards.find((c) => c.key === 'DIFF');
    const pwr = res.cards.find((c) => c.key === 'PWR');
    const str = res.cards.find((c) => c.key === 'STR');
    expect(move.labelKo).toContain('참고');
    expect(move.inputs.some((inp) => inp.label.includes('J-커브'))).toBe(true);
    expect(diff.inputs.some((inp) => inp.label.includes('스티킹'))).toBe(false);
    expect(pwr.labelKo).toContain('참고');
    expect(str.labelKo).toContain('참고');
  });

  it('exposes Lite model metadata and slices _runOnRoi using actual downscaled canvas dimensions', () => {
    const engine = new PoseAIEngine();
    const status = engine.getStatusInfo();
    expect(status.modelTier).toBe('lite');
    expect(status.modelNameKo).toContain('Lite');

    const drawImage = vi.fn();
    const mockRoiCanvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage }),
    };
    const origDoc = globalThis.document;
    globalThis.document = { createElement: () => mockRoiCanvas };
    try {
      engine.landmarker = {
        detect: () => ({ landmarks: [[{ x: 0.5, y: 0.5, z: 0, visibility: 0.9, presence: 0.9 }]] }),
      };
      const downscaledCanvas = { width: 256, height: 144 };
      const prevBbox = { minX: 0.25, minY: 0.20, maxX: 0.55, maxY: 0.70, w: 0.30, h: 0.50 };
      const out = engine._runOnRoi(downscaledCanvas, 640, 360, prevBbox);
      expect(out).toBeTruthy();
      expect(drawImage).toHaveBeenCalledTimes(1);
      const args = drawImage.mock.calls[0];
      // sx, sy, sw, sh must stay within 256x144 (NOT 640x360!)
      expect(args[1] + args[3]).toBeLessThanOrEqual(256);
      expect(args[2] + args[4]).toBeLessThanOrEqual(144);
      // Center of ROI mapped back to normalized [0,1] should match bbox center (~0.40, ~0.45)
      expect(out[0][0].x).toBeCloseTo(0.40, 1);
      expect(out[0][0].y).toBeCloseTo(0.45, 1);
    } finally {
      globalThis.document = origDoc;
    }
  });
});
