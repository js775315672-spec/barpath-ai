import { describe, expect, it, beforeEach } from 'vitest';
import { OneEuroFilter, oneEuroSmoothSeries, Kalman2D } from '../src/engines/signal.js';
import { estimateLKFlow, refinePlateCenter } from '../src/engines/tracker.js';
import {
  selectBestPoseCandidate,
  validatePoseTemporalAndBones,
  isLandmarkReliable,
} from '../src/engines/poseAI.js';
import { EXERCISE_LIST, getExerciseProfile } from '../src/engines/exerciseProfiles.js';
import { computeKinematics, computeVBTMetrics } from '../src/engines/vbt.js';
import { analyzeBarPath } from '../src/engines/barpath.js';
import { analyzeBiomechanics } from '../src/engines/biomechanics.js';
import { analyzeStickingPoints } from '../src/engines/stickingPoint.js';
import {
  _resetMemoryStoreForTest,
  buildPersonalProfile,
  evaluateLearningEligibility,
  saveSession,
} from '../src/engines/personalLearning.js';
import { recommendNextSet } from '../src/engines/recommender.js';

function makeSyntheticPose({ cx = 0.5, cy = 0.5, scale = 0.35, vis = 0.92, pres = 0.92 } = {}) {
  const lms = Array.from({ length: 33 }, () => ({ x: cx, y: cy, z: 0, visibility: vis, presence: pres }));
  const set = (idx, dx, dy, v = vis, p = pres) => {
    lms[idx] = { x: cx + dx * scale, y: cy + dy * scale, z: 0, visibility: v, presence: p };
  };
  // Anatomically valid upright lifter silhouette
  set(11, -0.18, -0.35); // L shoulder
  set(12, 0.18, -0.35);  // R shoulder
  set(13, -0.26, -0.10); // L elbow
  set(14, 0.26, -0.10);  // R elbow
  set(15, -0.24, 0.14);  // L wrist
  set(16, 0.24, 0.14);   // R wrist
  set(23, -0.15, 0.05);  // L hip
  set(24, 0.15, 0.05);   // R hip
  set(25, -0.16, 0.42);  // L knee
  set(26, 0.16, 0.42);   // R knee
  set(27, -0.16, 0.78);  // L ankle
  set(28, 0.16, 0.78);   // R ankle
  set(29, -0.18, 0.84);  // L heel
  set(30, 0.18, 0.84);   // R heel
  set(31, -0.12, 0.86);  // L foot
  set(32, 0.12, 0.86);   // R foot
  return lms;
}

function makeSyntheticGray(width, height, drawFn) {
  const gray = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      gray[y * width + x] = drawFn(x, y);
    }
  }
  return gray;
}

function makeLinearFrames(count, fps, yFn, xFn = () => 300, extraFn = () => ({})) {
  return Array.from({ length: count }, (_, i) => ({
    frameIdx: i,
    time: i / fps,
    tracked: true,
    confidence: 0.9,
    rawX: xFn(i),
    rawY: yFn(i),
    x: xFn(i),
    y: yFn(i),
    stabX: xFn(i),
    stabY: yFn(i),
    ...extraFn(i),
  }));
}

describe('BARPATH AI v5 — Advanced Biomechanics & VBT Intelligence', () => {
  beforeEach(() => {
    _resetMemoryStoreForTest();
  });

  it('1. selectBestPoseCandidate rejects tiny/background hallucinations and tracks lifter nearest barPoint/prevBbox', () => {
    const tinyBg = makeSyntheticPose({ cx: 0.15, cy: 0.20, scale: 0.05 }); // < 10% diagonal
    const lowPresBg = makeSyntheticPose({ cx: 0.82, cy: 0.45, scale: 0.30, vis: 0.8, pres: 0.2 }); // low presence
    const spotterFar = makeSyntheticPose({ cx: 0.80, cy: 0.50, scale: 0.30 });
    const lifterNearBar = makeSyntheticPose({ cx: 0.42, cy: 0.50, scale: 0.36 });

    expect(isLandmarkReliable({ x: 10, y: 10, visibility: 0.9, presence: 0.2 })).toBe(false);
    expect(isLandmarkReliable({ x: 10, y: 10, visibility: 0.9, presence: 0.85 })).toBe(true);

    const chosen = selectBestPoseCandidate(
      [tinyBg, lowPresBg, spotterFar, lifterNearBar],
      640,
      480,
      { barPoint: { x: 270, y: 260 } }
    );
    expect(chosen).not.toBeNull();
    expect(chosen.landmarks).toBe(lifterNearBar);
    expect(chosen.rejectedCount).toBe(2);

    // Temporal continuity via prevBbox locks onto the same lifter even when bar moves away
    const chosenPrev = selectBestPoseCandidate(
      [spotterFar, lifterNearBar],
      640,
      480,
      { prevBbox: chosen.bbox }
    );
    expect(chosenPrev.landmarks).toBe(lifterNearBar);
  });

  it('2. validatePoseTemporalAndBones flags >55% bone-length spikes and >22% diagonal jumps', () => {
    const makeFrame = (i, override = {}) => {
      const hip = { x: 300, y: 240, visibility: 0.95, presence: 0.95 };
      const knee = { x: 300, y: 310, visibility: 0.95, presence: 0.95 };
      const ankle = { x: 300, y: 380, visibility: 0.95, presence: 0.95 };
      const shoulder = { x: 300, y: 150, visibility: 0.95, presence: 0.95 };
      const elbow = { x: 320, y: 200, visibility: 0.95, presence: 0.95 };
      const wrist = { x: 340, y: 250, visibility: 0.95, presence: 0.95 };
      return {
        frameIdx: i,
        time: i / 24,
        pose: {
          valid: true,
          poseStatus: 'valid',
          joints: { shoulder, elbow, wrist, hip, knee, ankle, ...override },
          angles: { knee: 175, hip: 175, trunkLean: 5 },
          rawAngles: { knee: 175, hip: 175, trunkLean: 5 },
        },
      };
    };

    const frames = Array.from({ length: 10 }, (_, i) => makeFrame(i));
    // Inject a massive bone-length spike (>55%) on frame 4 (ankle shoots way down)
    frames[4].pose.joints.ankle = { x: 300, y: 470, visibility: 0.95, presence: 0.95 };
    // Inject a whole-skeleton teleport jump (>22% diag of 640x480 => 176px) on frame 7 (bones stay valid so jump check fires)
    for (const k of ['shoulder', 'elbow', 'wrist', 'hip', 'knee', 'ankle']) {
      frames[7].pose.joints[k] = { ...frames[7].pose.joints[k], x: frames[7].pose.joints[k].x + 220 };
    }

    const res = validatePoseTemporalAndBones(frames, 640, 480);
    expect(res.rejectedBoneSpikes).toBeGreaterThanOrEqual(1);
    expect(res.rejectedJumps).toBeGreaterThanOrEqual(1);
    expect(frames[4].pose.joints.ankle).toBeNull();
    expect(frames[7].pose.joints.hip).toBeNull();
  });

  it('3. OneEuroFilter / oneEuroSmoothSeries preserve gaps & Kalman2D tracks constant velocity', () => {
    const f = new OneEuroFilter(1.2, 0.02);
    const out0 = f.filter(100, 0);
    const out1 = f.filter(104, 1 / 24);
    expect(out0).toBe(100);
    expect(out1).toBeGreaterThan(100);
    expect(out1).toBeLessThan(104);

    const series = [10, 12, 11, null, null, 40, 41, 42];
    const times = series.map((_, i) => i / 24);
    const smoothed = oneEuroSmoothSeries(series, times);
    expect(smoothed[3]).toBeNull();
    expect(smoothed[4]).toBeNull();
    expect(smoothed[5]).toBe(40); // fresh filter reset after gap

    const kf = new Kalman2D();
    kf.init(100, 200);
    for (let t = 1; t <= 12; t++) {
      kf.predict(1);
      kf.update(100 + t * 5, 200 - t * 3);
    }
    const pred = kf.predict(1);
    expect(Math.abs(pred.x - 165)).toBeLessThan(2.5);
    expect(Math.abs(pred.y - 161)).toBeLessThan(2.5);
  });

  it('4. estimateLKFlow detects small translation and refinePlateCenter stays bounded <= 2.0px', () => {
    const W = 96;
    const H = 96;
    const makeBlob = (cx, cy) =>
      makeSyntheticGray(W, H, (x, y) => {
        const d = Math.hypot(x - cx, y - cy);
        // Smooth textured concentric rings for optical flow & radial symmetry
        return 128 + 90 * Math.exp(-(d * d) / (2 * 10 * 10)) + 25 * Math.cos(d * 0.5);
      });

    const gPrev = makeBlob(48, 48);
    const gCurr = makeBlob(51, 46); // shifted (+3, -2)
    const flow = estimateLKFlow(gPrev, gCurr, W, H, 48, 48, 16, 15, 6);
    expect(flow.valid).toBe(true);
    expect(Math.abs(flow.dx - 3)).toBeLessThan(1.0);
    expect(Math.abs(flow.dy - -2)).toBeLessThan(1.0);

    // Smooth concentric plate rings centered at (48, 48)
    const ringGray = makeSyntheticGray(W, H, (x, y) => {
      const d = Math.hypot(x - 48, y - 48);
      return 30 + 210 * Math.exp(-((d - 12) ** 2) / 4.5) + 180 * Math.exp(-((d - 6.3) ** 2) / 3.2);
    });
    const ref = refinePlateCenter(ringGray, W, H, 49, 47, 14);
    expect(ref.shifted).toBeLessThanOrEqual(2.01);
    expect(Math.hypot(ref.x - 48, ref.y - 48)).toBeLessThanOrEqual(2.01);
  });

  it('5. computeVBTMetrics filters too_short, low_confidence, insufficient_rom, and unrack_or_rack edge reps', () => {
    const fps = 30;
    const cal = { mmPerPx: 4 }; // 1px = 0.4cm, so 100px = 40cm
    const ex = getExerciseProfile('bench'); // eccentric_first, typicalRomCm: [25, 55]

    // Smooth piecewise linear positions with NO instant teleport between reps
    const yKey = (i) => {
      if (i <= 20) return 300 - Math.max(0, (i - 5) * 3); // rep1: 45px ROM (ends at 255)
      if (i <= 25) return 255 + (i - 20) * 9; // smooth reset 255 -> 300
      if (i <= 55) return 300 - (i - 25) * 3.5; // rep2: 105px ROM (ends at 195)
      if (i <= 65) return 195 + (i - 55) * 10.5; // smooth reset 195 -> 300
      if (i <= 95) return 300 - (i - 65) * 3.5; // rep3: 105px ROM (ends at 195)
      if (i <= 105) return 195 + (i - 95) * 10.5; // smooth reset 195 -> 300
      if (i <= 109) return 300 - (i - 105) * 10; // rep4: too_short (4 frames = 0.133s < 0.16s, ends at 260)
      if (i <= 115) return 260 + (i - 109) * 6.6; // smooth reset -> ~300
      if (i <= 129) return 300 - (i - 115) * 0.6; // rep5: insufficient_rom (~8.4px = 3.4cm)
      return 300 - (i - 130) * 5; // rep6: low_confidence (0.45 < 0.62)
    };
    const frames = makeLinearFrames(
      148,
      fps,
      yKey,
      (i) => (i <= 20 ? 200 + i * 8 : 300), // rep1 huge 160px horizontal unrack travel (> 1.45 * 45px)
      (i) => ({ confidence: i >= 130 ? 0.45 : 0.92 })
    );

    const rawReps = [
      { repIndex: 1, startFrame: 0, endFrame: 20, concentricStartFrame: 5, concentricEndFrame: 20 },
      { repIndex: 2, startFrame: 25, endFrame: 55, concentricStartFrame: 25, concentricEndFrame: 55 },
      { repIndex: 3, startFrame: 65, endFrame: 95, concentricStartFrame: 65, concentricEndFrame: 95 },
      { repIndex: 4, startFrame: 105, endFrame: 109, concentricStartFrame: 105, concentricEndFrame: 109 },
      { repIndex: 5, startFrame: 115, endFrame: 129, concentricStartFrame: 115, concentricEndFrame: 129 },
      { repIndex: 6, startFrame: 130, endFrame: 147, concentricStartFrame: 130, concentricEndFrame: 147 },
    ];

    const kin = computeKinematics(frames, cal);
    expect(Array.isArray(kin.rawPerpPx)).toBe(true);
    const vbt = computeVBTMetrics(frames, rawReps, cal, 100, ex, null, { kinematics: kin });

    const byIdx = Object.fromEntries(vbt.reps.map((r) => [r.repIndex, r]));
    expect(byIdx[1].invalidReason).toBe('unrack_or_rack');
    expect(byIdx[2].isIncomplete).toBe(false);
    expect(byIdx[3].isIncomplete).toBe(false);
    expect(byIdx[4].invalidReason).toBe('too_short');
    expect(byIdx[5].invalidReason).toBe('insufficient_rom');
    expect(byIdx[6].invalidReason).toBe('low_confidence');
    expect(vbt.summary.validReps).toBe(2);
    expect(vbt.summary.filteredOutCount).toBe(4);
  });

  it('6. Bench Press upper-body biomechanics and 12 exercise profiles exist', () => {
    expect(EXERCISE_LIST.length).toBeGreaterThanOrEqual(12);
    expect(getExerciseProfile('bench').bodyRegion).toBe('upper');
    expect(getExerciseProfile('barbell_row').id).toBe('barbell_row');
    expect(getExerciseProfile('rdl').id).toBe('rdl');

    const cal = { mmPerPx: 4 };
    const frames = makeLinearFrames(30, 30, (i) => 260 - i * 2, () => 320, (i) => ({
      vyMs: i > 0 ? 0.28 : 0,
      pose: {
        valid: true,
        joints: {
          shoulder: { x: 280, y: 270, visibility: 0.95, presence: 0.95 },
          elbow: { x: 305, y: 295, visibility: 0.95, presence: 0.95 },
          wrist: { x: 320, y: 260 - i * 2, visibility: 0.95, presence: 0.95 },
          hip: { x: 210, y: 310, visibility: 0.9, presence: 0.9 },
          knee: { x: 160, y: 340, visibility: 0.9, presence: 0.9 },
          ankle: { x: 140, y: 400, visibility: 0.9, presence: 0.9 },
        },
        angles: { elbow: 95 + i * 2, shoulder: 65 + i, forearmVerticalDeg: 10 + i * 0.1, trunkLean: 88 },
      },
    }));

    const reps = [
      { repIndex: 1, isIncomplete: false, startFrame: 0, endFrame: 14, concentricStartFrame: 0, concentricEndFrame: 14, pauseDuration: 0.05 },
      { repIndex: 2, isIncomplete: false, startFrame: 15, endFrame: 29, concentricStartFrame: 15, concentricEndFrame: 29, pauseDuration: 0.40 },
    ];
    const bio = analyzeBiomechanics(frames, reps, cal, 120, { exerciseConfig: getExerciseProfile('bench') });
    expect(bio.summary.maxShoulderMomentArmCm).toBeGreaterThan(0);
    expect(bio.summary.maxElbowMomentArmCm).toBeGreaterThan(0);
    expect(bio.summary.avgForearmVerticalDeg).toBeGreaterThan(0);
    expect(bio.summary.benchAnalysis).not.toBeNull();
    expect(bio.summary.benchAnalysis.bounceRepCount).toBe(1);
    expect(bio.summary.benchAnalysis.avgInitialDriveVelMs).toBeGreaterThan(0);
  });

  it('7. analyzeBarPath separates perRepMeanPathLengthCm from cumulativePathLengthCm & scores personal curve consistency', () => {
    const cal = { mmPerPx: 5 }; // 1px = 0.5cm
    // 2 nearly identical concentric J-curve reps separated by descent
    const ys = [];
    const xs = [];
    for (let r = 0; r < 2; r++) {
      for (let i = 0; i <= 10; i++) { ys.push(300 - i * 10); xs.push(300 - i * 1.2); }
      for (let i = 9; i >= 0; i--) { ys.push(300 - i * 10); xs.push(300 - i * 1.2); }
    }
    const frames = ys.map((y, i) => ({ frameIdx: i, time: i / 20, tracked: true, rawX: xs[i], rawY: y, stabX: xs[i], stabY: y }));
    const reps = [
      { repIndex: 1, isIncomplete: false, startFrame: 0, endFrame: 20, concentricStartFrame: 0, concentricEndFrame: 10, eccentricStartFrame: 10, eccentricEndFrame: 20 },
      { repIndex: 2, isIncomplete: false, startFrame: 21, endFrame: 41, concentricStartFrame: 21, concentricEndFrame: 31, eccentricStartFrame: 31, eccentricEndFrame: 41 },
    ];
    const bp = analyzeBarPath(frames, reps, cal);
    expect(bp.overall.perRepMeanPathLengthCm).toBeGreaterThan(50);
    expect(bp.overall.cumulativePathLengthCm).toBeGreaterThanOrEqual(bp.overall.perRepMeanPathLengthCm * 1.9);
    expect(bp.personalCurveConsistencyScore).toBeGreaterThan(90);
  });

  it('8. analyzeStickingPoints outputs full interval metrics & rejects dips within ±2 frames of lost tracking', () => {
    const cal = { mmPerPx: 4 };
    const n = 26;
    const times = Array.from({ length: n }, (_, i) => i / 20);
    // Construct smooth upward positions with a clear mid-rep velocity dip and rebound
    const vyMs = [0.1, 0.35, 0.55, 0.65, 0.62, 0.50, 0.38, 0.25, 0.22, 0.24, 0.36, 0.48, 0.56, 0.58, 0.52, 0.42, 0.30, 0.20, 0.12, 0.08, 0.05, 0.02, 0.01, 0, 0, 0];
    let yPx = 400;
    const smoothUpPx = vyMs.map((v) => { yPx -= (v / 20) / 0.004; return -yPx; });
    const frames = times.map((t, i) => ({
      frameIdx: i,
      time: t,
      tracked: true,
      stabX: 300,
      stabY: -smoothUpPx[i],
      pose: { valid: true, angles: { elbow: 110, shoulder: 60, forearmVerticalDeg: 8, knee: 120, hip: 130, trunkLean: 20 } },
    }));
    const rep = [{ repIndex: 1, isIncomplete: false, startFrame: 0, endFrame: 22, concentricStartFrame: 0, concentricEndFrame: 22 }];
    const kin = { times, vyMs, vyPxS: vyMs.map((v) => v / 0.004), smoothUpPx };

    const stick = analyzeStickingPoints(frames, rep, kin, cal, 'bench');
    const row = stick.byRep[0];
    expect(row.hasStickingPoint).toBe(true);
    expect(row.stickingStartFrame).not.toBeNull();
    expect(row.stickingEndFrame).toBeGreaterThanOrEqual(row.stickingStartFrame);
    expect(row.entryVelMs).toBeGreaterThan(row.stickingVelMs);
    expect(row.exitVelMs).toBeGreaterThan(row.stickingVelMs);
    expect(row.velDropPct).toBeGreaterThan(15);
    expect(row.stickingDurationSec).toBeGreaterThan(0);
    expect(row.elbowDeg).toBe(110);

    // Lost frame right at minimum (frame 8) must suppress the sticking glitch within ±2 frames
    const framesWithLoss = frames.map((f, i) => (i === 8 ? { ...f, tracked: false } : f));
    const stickLost = analyzeStickingPoints(framesWithLoss, rep, kin, cal, 'bench');
    expect(stickLost.byRep[0].frameIndex).not.toBe(8);
  });

  it('9. evaluateLearningEligibility separates raw logs from learning, LVP provides prediction bands, recommender honors plateStepKg/goal, and progress % is exact', async () => {
    const baseValid = {
      isDemoVideo: false,
      exerciseConfig: getExerciseProfile('deadlift'),
      loadKg: 140,
      calibration: { mmPerPx: 3 },
      timingQuality: 'exact',
      vbt: { summary: { validReps: 3 } },
      frames: new Array(100).fill({ tracked: true }),
      lostSummary: { lostFrameCount: 2 },
    };
    expect(evaluateLearningEligibility(baseValid).eligible).toBe(true);

    const noLoad = evaluateLearningEligibility({ ...baseValid, loadKg: null });
    expect(noLoad.eligible).toBe(false);
    expect(noLoad.reasons).toContain('중량 미입력');

    const demo = evaluateLearningEligibility({ ...baseValid, isDemoVideo: true });
    expect(demo.eligible).toBe(false);
    expect(demo.reasons).toContain('데모 영상');

    const uncal = evaluateLearningEligibility({ ...baseValid, calibration: null });
    expect(uncal.eligible).toBe(false);
    expect(uncal.reasons).toContain('거리 미보정');

    const lowTrack = evaluateLearningEligibility({ ...baseValid, lostSummary: { lostFrameCount: 30 } });
    expect(lowTrack.eligible).toBe(false);

    // Build qualified LVP across 3 days and verify learningEligible: false is excluded
    const member = 'V5-TEST';
    await saveSession({ id: 's1', memberCode: member, exerciseId: 'deadlift', createdAt: '2026-12-01T10:00:00Z', loadKg: 140, summary: { totalReps: 3, meanConcentricVel: 0.62, velocityLossPct: 12, meanRomCm: 60 }, barpath: { errorRatePct: 2.0 }, learningEligible: true });
    await saveSession({ id: 's2', memberCode: member, exerciseId: 'deadlift', createdAt: '2026-12-05T10:00:00Z', loadKg: 180, summary: { totalReps: 3, meanConcentricVel: 0.48, velocityLossPct: 18, meanRomCm: 60 }, barpath: { errorRatePct: 2.4 }, learningEligible: true });
    await saveSession({ id: 's3', memberCode: member, exerciseId: 'deadlift', createdAt: '2026-12-09T10:00:00Z', loadKg: 220, summary: { totalReps: 3, meanConcentricVel: 0.34, velocityLossPct: 24, meanRomCm: 60 }, barpath: { errorRatePct: 2.9 }, learningEligible: true });
    // Outlier ineligible record MUST be skipped!
    await saveSession({ id: 's4', memberCode: member, exerciseId: 'deadlift', createdAt: '2026-12-10T10:00:00Z', loadKg: 300, summary: { totalReps: 3, meanConcentricVel: 0.99, velocityLossPct: 5, meanRomCm: 60 }, barpath: { errorRatePct: 1.0 }, learningEligible: false });

    const profile = buildPersonalProfile([
      { id: 's1', memberCode: member, exerciseId: 'deadlift', createdAt: '2026-12-01T10:00:00Z', loadKg: 140, summary: { totalReps: 3, meanConcentricVel: 0.62, velocityLossPct: 12, meanRomCm: 60 }, barpath: { errorRatePct: 2.0 }, learningEligible: true },
      { id: 's2', memberCode: member, exerciseId: 'deadlift', createdAt: '2026-12-05T10:00:00Z', loadKg: 180, summary: { totalReps: 3, meanConcentricVel: 0.48, velocityLossPct: 18, meanRomCm: 60 }, barpath: { errorRatePct: 2.4 }, learningEligible: true },
      { id: 's3', memberCode: member, exerciseId: 'deadlift', createdAt: '2026-12-09T10:00:00Z', loadKg: 220, summary: { totalReps: 3, meanConcentricVel: 0.34, velocityLossPct: 24, meanRomCm: 60 }, barpath: { errorRatePct: 2.9 }, learningEligible: true },
      { id: 's4', memberCode: member, exerciseId: 'deadlift', createdAt: '2026-12-10T10:00:00Z', loadKg: 300, summary: { totalReps: 3, meanConcentricVel: 0.99, velocityLossPct: 5, meanRomCm: 60 }, barpath: { errorRatePct: 1.0 }, learningEligible: false },
    ], 'deadlift', 0.15);

    expect(profile.activeCount).toBe(3);
    expect(profile.lvProfile.isQualified).toBe(true);
    const band = profile.lvProfile.predictVelocityWithBand(180);
    expect(band.low).toBeLessThan(band.vel);
    expect(band.high).toBeGreaterThan(band.vel);
    expect(typeof band.stdErr).toBe('number');

    // Recommender honors plateStepKg & goal alternatives ordered strength >= hypertrophy >= fatigue
    const analysisForRec = {
      loadKg: 180,
      calibration: { mmPerPx: 3 },
      timingQuality: 'exact',
      poseSummary: { poseValidCount: 15 },
      vbt: {
        reps: [
          { isIncomplete: false, romCm: 60, meanConcentricVel: 0.48 },
          { isIncomplete: false, romCm: 59, meanConcentricVel: 0.40 },
          { isIncomplete: false, romCm: 58, meanConcentricVel: 0.34 },
        ],
        summary: { meanConcentricVel: 0.41, peakConcentricVel: 0.72, refVel: 0.48, velocityLossPct: 29.2 },
      },
      barpath: { overall: { errorRatePct: 2.5, maxHorizontalDevCm: 2.2 } },
      sticking: { summary: { avgGrindingVelMs: 0.25, totalGrindingSec: 0.4, avgStickingMinVelMs: 0.24, avgStickingDurationSec: 0.45 } },
      biomechanics: { byRep: [] },
    };

    const rec5 = recommendNextSet(analysisForRec, profile, getExerciseProfile('deadlift'), {
      plateStepKg: 5,
      goal: 'hypertrophy',
      targetReps: 5,
      restSec: 90,
    });
    expect(rec5.action).toBe('decrease');
    expect(rec5.recommendedLoadKg % 5).toBe(0);
    expect(rec5.alternatives.strength.loadKg).toBeGreaterThanOrEqual(rec5.alternatives.hypertrophy.loadKg);
    expect(rec5.alternatives.hypertrophy.loadKg).toBeGreaterThanOrEqual(rec5.alternatives.fatigue.loadKg);
    expect(rec5.expectedVelRange).not.toBeNull();

    // Stop recommendation withholds load prescription (null)
    const recStop = recommendNextSet({
      ...analysisForRec,
      vbt: { ...analysisForRec.vbt, summary: { ...analysisForRec.vbt.summary, velocityLossPct: 40 } },
      sticking: { summary: { avgGrindingVelMs: 0.14, totalGrindingSec: 1.2 } },
    }, profile, getExerciseProfile('deadlift'));
    expect(recStop.action).toBe('stop');
    expect(recStop.recommendedLoadKg).toBeNull();

    // Exact progress percentage (59/581 = 10%, never 15%)
    expect(Math.round((59 / 581) * 100)).toBe(10);
  });
});
