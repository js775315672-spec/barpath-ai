import { describe, expect, it } from 'vitest';
import {
  computeTorsoRgbHistogram,
  histogramSimilarity,
  trackJointOpticalFlow,
  warpCanvasForPose,
} from '../src/engines/poseFlow.js';
import {
  AthleteIdentityTracker,
  computePoseAngularVelocities,
  extractJointMetrics,
  toPoseLabSchema,
  validatePoseTemporalAndBones,
} from '../src/engines/poseAI.js';
import { matchRepPhaseROM } from '../src/engines/poseBaseline.js';
import { runPostProcessing } from '../src/engines/pipeline.js';

function makeBaseLandmarks() {
  const lms = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 0.1, presence: 0.1 }));
  // Right-facing side lifter (640x480 logical coordinates)
  const set = (id, x, y, vis = 0.95) => {
    lms[id] = { x: x / 640, y: y / 480, z: 0, visibility: vis, presence: vis };
  };
  set(11, 300, 140); // LS
  set(12, 330, 140); // RS
  set(13, 300, 210); // LE
  set(14, 330, 210); // RE
  set(15, 360, 210); // LW (90 deg elbow!)
  set(16, 390, 210); // RW
  set(23, 300, 260); // LH
  set(24, 330, 260); // RH
  set(25, 300, 340); // LK
  set(26, 330, 340); // RK
  set(27, 300, 420); // LA
  set(28, 330, 420); // RA
  set(29, 290, 435); // L heel
  set(30, 320, 435); // R heel
  set(31, 325, 435); // L foot
  set(32, 355, 435); // R foot
  return lms;
}

describe('BARPATH AI v7.1 — Selective Pose Lab v1 Integration', () => {
  it('1. Affine ROI warp analytical inverse matches < 1e-5px across -90, 0, 30, 90, 180 deg', () => {
    for (const deg of [-90, 0, 30, 90, 180]) {
      let capturedTransform = null;
      const ctx = {
        canvas: { width: 192, height: 256 },
        resetTransform() {},
        fillRect() {},
        drawImage() {},
        setTransform(...args) { capturedTransform = args; },
      };
      const inv = warpCanvasForPose(ctx, {}, { x: -60, y: 230, w: 311, h: 512 }, deg);
      const [a, b, c, d, e, f] = capturedTransform;
      const sx = 111;
      const sy = 358;
      const out = inv({ x: (a * sx + c * sy + e) / 192, y: (b * sx + d * sy + f) / 256 });
      expect(Math.hypot(out.x - sx, out.y - sy)).toBeLessThan(1e-5);
    }
  });

  it('2. AthleteIdentityTracker respects manual seed, torso RGB histogram, distant rejection & ambiguity abstention', () => {
    const w = 100;
    const h = 100;
    const rgb = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (x < 40) {
          // Red torso region on left
          rgb[i] = 220; rgb[i + 1] = 30; rgb[i + 2] = 30; rgb[i + 3] = 255;
        } else {
          // Blue torso region on right
          rgb[i] = 30; rgb[i + 1] = 40; rgb[i + 2] = 220; rgb[i + 3] = 255;
        }
      }
    }
    const thumb = { w, h, k: 1, rgb };
    const id = new AthleteIdentityTracker(w, h, { x: 12, y: 40 });
    const leftBox = { x: 4, y: 10, w: 22, h: 60, score: 0.6 };
    const rightBox = { x: 52, y: 5, w: 38, h: 80, score: 0.99 };

    // Histogram sanity
    const hL = computeTorsoRgbHistogram(leftBox, thumb);
    const hR = computeTorsoRgbHistogram(rightBox, thumb);
    expect(histogramSimilarity(hL, hL)).toBeCloseTo(1, 5);
    expect(histogramSimilarity(hL, hR)).toBeLessThan(0.1);

    // Seed picks left athlete over larger higher-score right distractor
    const first = id.choose([leftBox, rightBox], thumb);
    expect(first?.b).toBe(leftBox);
    id.accept(first);

    // Distant blue distractor alone is rejected
    expect(id.choose([rightBox], thumb)).toBeNull();
    // Same left athlete with matching red histogram stays locked
    const second = id.choose([{ x: 6, y: 12, w: 22, h: 60, score: 0.7 }, rightBox], thumb);
    expect(second?.b?.x).toBe(6);

    // Ambiguity abstention when two identical-color candidates are equidistant & far apart
    const uniformThumb = { w, h, k: 1, rgb: new Uint8ClampedArray(w * h * 4).fill(180) };
    const idAmb = new AthleteIdentityTracker(w, h);
    const lockCenter = { x: 40, y: 20, w: 20, h: 50, score: 0.8 };
    const pInit = idAmb.choose([lockCenter], uniformThumb);
    idAmb.accept(pInit);
    const candA = { x: 25, y: 20, w: 20, h: 50, score: 0.8 };
    const candB = { x: 55, y: 20, w: 20, h: 50, score: 0.8 };
    const amb = idAmb.choose([candA, candB], uniformThumb);
    expect(amb?.ambiguous).toBe(true);
  });

  it('3. Bilateral L/R swap guard rejects simultaneous crossed shoulders/wrists', () => {
    const lms0 = makeBaseLandmarks();
    // Give wider L/R separation (> 0.07 * diag = ~56px)
    lms0[15] = { x: 220 / 640, y: 210 / 480, z: 0, visibility: 0.95, presence: 0.95 };
    lms0[16] = { x: 420 / 640, y: 210 / 480, z: 0, visibility: 0.95, presence: 0.95 };
    const lms1 = lms0.map((l) => ({ ...l }));
    // Swap LW and RW simultaneously!
    const tmp = lms1[15];
    lms1[15] = { ...lms1[16] };
    lms1[16] = { ...tmp };

    const p0 = extractJointMetrics(lms0, 640, 480, 'left');
    const p1 = extractJointMetrics(lms1, 640, 480, 'left');
    const frames = [
      { time: 0.0, pose: p0 },
      { time: 0.05, pose: p1 },
    ];
    const sanity = validatePoseTemporalAndBones(frames, 640, 480);
    expect(sanity.rejectedSideSwaps).toBeGreaterThanOrEqual(1);
    expect(frames[1].pose.jointStatus.wrist).toBe('side_ambiguous');
    expect(frames[1].pose.angles.elbow).toBeNull();
  });

  it('4. Short-segment 2D foreshortening guard & PTS-gated omegaDegSec', () => {
    const lmsShort = makeBaseLandmarks();
    // Collapse forearm to 4px (< 0.025 * 480 = 12px)
    lmsShort[15] = { x: 302 / 640, y: 212 / 480, z: 0, visibility: 0.95, presence: 0.95 };
    const mShort = extractJointMetrics(lmsShort, 640, 480, 'left');
    expect(mShort.angles.elbow).toBeNull();

    // omegaDegSec strictly computes across dt <= 0.26 and breaks across gap > 0.26
    const frames = [
      { time: 1.0, pose: { valid: true, side: 'left', angles: { elbow: 90 } } },
      { time: 1.1, pose: { valid: true, side: 'left', angles: { elbow: 95 } } },
      { time: 1.5, pose: { valid: true, side: 'left', angles: { elbow: 110 } } }, // 0.4s gap!
    ];
    computePoseAngularVelocities(frames);
    expect(frames[0].pose.omegaDegSec.elbow).toBeNull();
    expect(frames[1].pose.omegaDegSec.elbow).toBeCloseTo(50, 1);
    expect(frames[2].pose.omegaDegSec.elbow).toBeNull();
  });

  it('5. Bidirectional sparse optical flow recovers translation, abstains on flat patches & stays marked unreliable', () => {
    const w = 80;
    const h = 80;
    const A = new Uint8Array(w * h);
    const B = new Uint8Array(w * h);
    for (let i = 0; i < w * h - 163; i++) {
      const val = (i * i * 7 + i * 3 + Math.floor(i / 11) * 137) % 251;
      A[i] = val;
      B[i + 163] = val; // dx=+3, dy=+2
    }
    const v = trackJointOpticalFlow({ data: A, w, h, k: 1 }, { data: B, w, h, k: 1 }, { x: 40, y: 30, visibility: 0.9 });
    expect(v).not.toBeNull();
    expect(v.x).toBe(43);
    expect(v.y).toBe(32);
    expect(v.source).toBe('flow');
    expect(v.reliable).toBe(false);
    expect(v.estimated).toBe(true);

    const flat = { data: new Uint8Array(70 * 70), w: 70, h: 70, k: 1 };
    expect(trackJointOpticalFlow(flat, flat, { x: 30, y: 30, visibility: 0.9 })).toBeNull();
  });

  it('6. Manual hidden occlusion nulls dependent angles while preserving rawFrames immutability', () => {
    const lms = makeBaseLandmarks();
    const rawPose = extractJointMetrics(lms, 640, 480, 'left');
    expect(rawPose.angles.elbow).toBeCloseTo(90, 1);

    const rawFrames = [
      { frameIdx: 0, time: 0.0, tracked: true, rawX: 300, rawY: 300, confidence: 0.95, pose: rawPose },
      { frameIdx: 1, time: 0.05, tracked: true, rawX: 300, rawY: 290, confidence: 0.95, pose: extractJointMetrics(lms, 640, 480, 'left') },
    ];
    const hiddenRes = runPostProcessing(rawFrames, {
      exerciseId: 'bench',
      width: 640,
      height: 480,
      manualPoseOverrides: { 0: { elbow: { hidden: true } } },
    });
    expect(hiddenRes.frames[0].pose.jointStatus.elbow).toBe('manual_hidden');
    expect(hiddenRes.frames[0].pose.joints.elbow).toBeNull();
    expect(hiddenRes.frames[0].pose.angles.elbow).toBeNull();
    // rawFrames remains untouched!
    expect(rawFrames[0].pose.joints.elbow).not.toBeNull();
    expect(rawFrames[0].pose.angles.elbow).toBeCloseTo(90, 1);

    // Undo / remove override restores angle cleanly
    const restored = runPostProcessing(rawFrames, { exerciseId: 'bench', width: 640, height: 480 });
    expect(restored.frames[0].pose.angles.elbow).toBeCloseTo(90, 1);
  });

  it('7. matchRepPhaseROM matches same phase direction only & toPoseLabSchema exports barpath.pose/1', () => {
    const repA = [
      { frameIdx: 0, time: 0.0, pose: { angles: { knee: 100, hip: 80 }, omegaDegSec: { knee: 25 } } },
    ];
    const repBSame = [
      { frameIdx: 10, time: 1.0, pose: { angles: { knee: 101.5, hip: 82 }, omegaDegSec: { knee: 30 } } },
    ];
    const repBOpp = [
      { frameIdx: 10, time: 1.0, pose: { angles: { knee: 101.5, hip: 82 }, omegaDegSec: { knee: -30 } } },
    ];
    const matched = matchRepPhaseROM(repA, repBSame, 'knee', 3);
    expect(matched.length).toBe(1);
    expect(matched[0].delta.hip).toBe(-2);
    expect(matchRepPhaseROM(repA, repBOpp, 'knee', 3).length).toBe(0);

    const lms = makeBaseLandmarks();
    const p0 = extractJointMetrics(lms, 640, 480, 'left');
    p0.omegaDegSec = { elbow: 15 };
    p0.flowJoints = { wrist: { x: 355, y: 215, confidence: 0.5, source: 'flow', reliable: false } };
    const schemaOut = toPoseLabSchema({
      exerciseId: 'bench',
      width: 640,
      height: 480,
      frames: [{ frameIdx: 0, time: 0.0, pose: p0 }],
    });
    expect(schemaOut.schema).toBe('barpath.pose/1');
    expect(['7.1.0', '7.2.0', '7.2.1', '8.0.0']).toContain(schemaOut.appVersion);
    expect(schemaOut.frames[0].joints.LE.direct).toBe(true);
    expect(schemaOut.frames[0].joints.LE.reliable).toBe(true);
    expect(schemaOut.frames[0].metrics.angles3D).toBeNull();
  });

  it('8. Rotation-rescue circuit breaker throttles repeated empty frames and caches last successful angle', async () => {
    const { PoseAIEngine } = await import('../src/engines/poseAI.js');
    const engine = new PoseAIEngine();
    engine.available = true;
    engine._runningMode = 'IMAGE';
    engine.enableRotationRescue = true;

    const fakeCtx = {
      canvas: { width: 512, height: 512 },
      resetTransform() {},
      fillRect() {},
      drawImage() {},
      setTransform() {},
    };
    const fakeCanvas = { width: 512, height: 512, getContext: () => fakeCtx };
    engine._warpCanvas = fakeCanvas;
    engine.landmarker = { detect: () => ({ landmarks: [] }) };

    for (let i = 0; i < 20; i++) {
      engine.detect(fakeCanvas, 640, 480, 'auto', { exerciseId: 'bench', timestampMs: i * 50 });
    }
    // 20 frames * 2 angles = 40 without circuit breaker; with 2-miss / 14-frame cooldown <= 8!
    expect(engine.diagnostics.rotationRescueAttempts).toBeLessThanOrEqual(8);

    // Verify preferred angle cache: first angle (-90) misses, second (+90) succeeds -> caches +90!
    engine.resetTrackingState();
    const lms = makeBaseLandmarks();
    let callIdx = 0;
    engine.landmarker = {
      detect: () => {
        callIdx++;
        // Call 1 (-90): miss; Call 2 (+90): hit; Call 3 (preferred +90): hit!
        return callIdx === 1 ? { landmarks: [] } : { landmarks: [lms] };
      },
    };
    const r1 = engine._runRotationRescue(fakeCanvas, 640, 480, 'bench', {}, engine.landmarker);
    expect(r1?.rotationRescueDeg).toBe(90);
    expect(engine._lastSuccessRescueDeg).toBe(90);

    // Next miss tries +90 FIRST (only 1 inference call!)
    const beforeAttempts = engine.diagnostics.rotationRescueAttempts;
    const r2 = engine._runRotationRescue(fakeCanvas, 640, 480, 'bench', {}, engine.landmarker);
    expect(r2?.rotationRescueDeg).toBe(90);
    expect(engine.diagnostics.rotationRescueAttempts - beforeAttempts).toBe(1);
  });
});
