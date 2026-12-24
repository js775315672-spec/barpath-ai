import { describe, it, expect } from 'vitest';
import {
  savitzkyGolaySmooth,
  movingMedianFilter,
  centralDifferenceVelocity,
  computeAcceleration,
  computeRms,
} from '../src/engines/signal.js';
import {
  calibrateByPlateDiameter,
  calibrateByTwoPoints,
  rotatePoint,
  toRealWorldMeters,
  toRealWorldCm,
  scaleCalibrationForWidth,
  BackgroundStabilizer,
} from '../src/engines/calibration.js';
import { runPostProcessing } from '../src/engines/pipeline.js';
import { ZNCCTracker, summarizeLostSegments, detectPlateCandidates } from '../src/engines/tracker.js';

function createSyntheticScene(w, h, targetX, targetY, { brightness = 0, angleRad = 0, occlude = false, distractor = false, camDx = 0, camDy = 0 } = {}) {
  const gray = new Float32Array(w * h);
  // Subtle grid background texture + strong corner markers for stabilizer
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const gx = x - camDx;
      const gy = y - camDy;
      let val = 28 + ((Math.floor(gx / 24) + Math.floor(gy / 24)) % 2) * 8;
      // Corner markers
      const inCorner = (
        (Math.abs(gx - 28) < 10 && Math.abs(gy - 28) < 10) ||
        (Math.abs(gx - (w - 28)) < 10 && Math.abs(gy - 28) < 10) ||
        (Math.abs(gx - 28) < 10 && Math.abs(gy - (h - 28)) < 10) ||
        (Math.abs(gx - (w - 28)) < 10 && Math.abs(gy - (h - 28)) < 10)
      );
      if (inCorner) {
        val = ((Math.floor(gx / 4) + Math.floor(gy / 4)) % 2) ? 190 : 40;
      }
      gray[y * w + x] = Math.max(0, Math.min(255, val + brightness));
    }
  }

  // Optional distractor object far away (different pattern)
  if (distractor) {
    for (let dy = -16; dy <= 16; dy++) {
      for (let dx = -16; dx <= 16; dx++) {
        const x = Math.round(60 + dx);
        const y = Math.round(60 + dy);
        if (x >= 0 && x < w && y >= 0 && y < h) {
          gray[y * w + x] = ((dx + dy) % 6 === 0) ? 230 : 20;
        }
      }
    }
  }

  // Draw distinct textured barbell plate at (targetX, targetY)
  if (!occlude) {
    for (let dy = -22; dy <= 22; dy++) {
      for (let dx = -22; dx <= 22; dx++) {
        const d = Math.hypot(dx, dy);
        if (d > 22) continue;
        const x = Math.round(targetX + dx);
        const y = Math.round(targetY + dy);
        if (x < 0 || x >= w || y < 0 || y >= h) continue;
        // Concentric rings + rotated spoke
        const ang = Math.atan2(dy, dx) - angleRad;
        let v = 35;
        if (d < 5) v = 235;
        else if (d < 9) v = 135;
        else if (d > 15 && d < 19) v = 200;
        if (d >= 9 && d <= 15 && Math.abs(Math.sin(ang * 2)) < 0.25) v = 175;
        gray[y * w + x] = Math.max(0, Math.min(255, v + brightness));
      }
    }
  }

  return gray;
}

describe('signal.js', () => {
  it('preserves null gaps during smoothing without bridging', () => {
    const raw = [0, 1, 2, 3, 4, 5, 6, null, null, 10, 11, 12, 13, 14, 15, 16];
    const sm = savitzkyGolaySmooth(raw, 5);
    expect(sm[7]).toBeNull();
    expect(sm[8]).toBeNull();
    expect(sm[3]).toBeCloseTo(3, 1);
    expect(sm[12]).toBeCloseTo(13, 1);
  });

  it('rejects spikes with movingMedianFilter while preserving nulls', () => {
    const raw = [10, 10, 99, 10, 10, null, 20, 20, 20];
    const out = movingMedianFilter(raw, 3);
    expect(out[2]).toBe(10);
    expect(out[5]).toBeNull();
  });

  it('computes variable-dt central difference velocity and preserves gaps', () => {
    const pos = [0, 1, 3, null, 10, 12];
    const times = [0, 0.5, 1.0, 1.5, 2.0, 2.5];
    const vel = centralDifferenceVelocity(pos, times);
    expect(vel[1]).toBeCloseTo(3, 4); // (3-0)/(1.0-0)
    expect(vel[3]).toBeNull();
    expect(vel[4]).toBeCloseTo(4, 4); // forward diff (12-10)/0.5
    const acc = computeAcceleration(vel, times);
    expect(acc[3]).toBeNull();
  });

  it('computes RMS accurately ignoring nulls', () => {
    expect(computeRms([3, -4, null, 5])).toBeCloseTo(Math.sqrt(50 / 3), 5);
    expect(computeRms([null, NaN])).toBeNull();
  });
});

describe('calibration.js', () => {
  it('calibrates 450mm plate and two-point distances accurately', () => {
    const cal = calibrateByPlateDiameter(150, 450);
    expect(cal.mmPerPx).toBeCloseTo(3, 5);
    expect(toRealWorldMeters(100, cal)).toBeCloseTo(0.3, 5);
    expect(toRealWorldMeters(100, null)).toBeNull();

    const cal2 = calibrateByTwoPoints({ x: 0, y: 0 }, { x: 30, y: 40 }, 1000);
    expect(cal2.mmPerPx).toBeCloseTo(20, 5);
  });

  it('compensates tilt rotation around center', () => {
    const p = rotatePoint(110, 100, 90, 100, 100);
    expect(p.x).toBeCloseTo(100, 3);
    expect(p.y).toBeCloseTo(90, 3);
  });

  it('estimates camera background translation via BackgroundStabilizer', () => {
    const w = 240;
    const h = 180;
    const f0 = createSyntheticScene(w, h, 120, 90, { camDx: 0, camDy: 0 });
    const f1 = createSyntheticScene(w, h, 124, 93, { camDx: 4, camDy: 3 });
    const stab = new BackgroundStabilizer({ patchRadius: 10, searchRadius: 12 });
    expect(stab.init(f0, w, h, 120, 90)).toBe(true);
    const est = stab.estimate(f1, w, h);
    expect(est.camDx).toBeCloseTo(4, 0);
    expect(est.camDy).toBeCloseTo(3, 0);
  });

  it('maintains zero cumulative drift over 20 oscillating frames in BackgroundStabilizer', () => {
    const w = 240;
    const h = 180;
    const f0 = createSyntheticScene(w, h, 120, 90, { camDx: 0, camDy: 0 });
    const stab = new BackgroundStabilizer({ patchRadius: 10, searchRadius: 12 });
    expect(stab.init(f0, w, h, 120, 90)).toBe(true);
    for (let i = 1; i <= 20; i++) {
      const trueDx = Math.round(Math.sin(i * 0.65) * 4);
      const trueDy = Math.round(Math.cos(i * 0.5) * 3);
      const frame = createSyntheticScene(w, h, 120 + trueDx, 90 + trueDy, { camDx: trueDx, camDy: trueDy });
      const est = stab.estimate(frame, w, h);
      expect(Math.abs(est.totalDx - trueDx)).toBeLessThanOrEqual(2);
      expect(Math.abs(est.totalDy - trueDy)).toBeLessThanOrEqual(2);
    }
  });

  it('scales calibration and preserves identical real-world ROM across 640px and 480px widths', () => {
    const cal640 = calibrateByPlateDiameter(108, 450, { width: 640, height: 480 });
    expect(cal640.refWidth).toBe(640);
    const cal480 = scaleCalibrationForWidth(cal640, 480);
    expect(cal480.refWidth).toBe(480);
    expect(toRealWorldCm(108 * 0.75, cal480)).toBeCloseTo(45.0, 5);

    const makeFrames = (scale) => {
      const frames = [];
      const fps = 24;
      for (let i = 0; i < 60; i++) {
        let lift = 0;
        if (i >= 6 && i <= 30) lift = (i - 6) / 24;
        else if (i > 30 && i <= 36) lift = 1;
        else if (i > 36 && i <= 54) lift = Math.max(0, 1 - (i - 36) / 18);
        frames.push({
          time: i / fps,
          rawX: 332 * scale,
          rawY: (384 - lift * 144) * scale,
          tracked: true,
          confidence: 0.99,
          camTotalDx: 0,
          camTotalDy: 0,
          pose: null,
        });
      }
      return frames;
    };

    const res640 = runPostProcessing(makeFrames(1.0), {
      exerciseId: 'deadlift',
      calibration: cal640,
      width: 640,
      height: 480,
      stabilizationEnabled: false,
    });
    const res480 = runPostProcessing(makeFrames(0.75), {
      exerciseId: 'deadlift',
      calibration: cal640,
      width: 480,
      height: 360,
      stabilizationEnabled: false,
    });
    expect(res640.vbt.summary.totalReps).toBe(1);
    expect(res480.vbt.summary.totalReps).toBe(1);
    expect(res480.vbt.summary.meanRomCm).toBeCloseTo(res640.vbt.summary.meanRomCm, 1);
  });
});

describe('tracker.js', () => {
  it('tracks target across movement, mild rotation, and brightness shifts', () => {
    const w = 240;
    const h = 180;
    const tracker = new ZNCCTracker({ patchRadius: 16, searchRadius: 30 });
    const f0 = createSyntheticScene(w, h, 120, 120);
    expect(tracker.init(f0, w, h, 120, 120)).toBe(true);

    const positions = [
      { x: 122, y: 112, bright: 12, ang: 0.1 },
      { x: 125, y: 100, bright: -15, ang: 0.25 },
      { x: 123, y: 88, bright: 20, ang: 0.4 },
    ];
    positions.forEach((p, idx) => {
      const gray = createSyntheticScene(w, h, p.x, p.y, { brightness: p.bright, angleRad: p.ang });
      const res = tracker.trackFrame(gray, w, h, idx + 1);
      expect(res.tracked).toBe(true);
      expect(Math.abs(res.x - p.x)).toBeLessThan(2.5);
      expect(Math.abs(res.y - p.y)).toBeLessThan(2.5);
    });
  });

  it('reports lost status during occlusion without snapping to distractor and reacquires original anchor', () => {
    const w = 240;
    const h = 180;
    const tracker = new ZNCCTracker({ patchRadius: 16, searchRadius: 28, confidenceThreshold: 0.58, reacquireThreshold: 0.68 });
    const f0 = createSyntheticScene(w, h, 130, 110, { distractor: true });
    tracker.init(f0, w, h, 130, 110);

    // Full occlusion -> MUST report lost, NOT jump to distractor at (60, 60)
    const occ = createSyntheticScene(w, h, 130, 110, { occlude: true, distractor: true });
    const rLost = tracker.trackFrame(occ, w, h, 1);
    expect(rLost.tracked).toBe(false);
    expect(rLost.x).toBeNull();
    expect(rLost.status).toBe('lost');

    // Reappear near shifted position -> MUST reacquire original target
    const back = createSyntheticScene(w, h, 138, 96, { distractor: true });
    const rBack = tracker.trackFrame(back, w, h, 2);
    expect(rBack.tracked).toBe(true);
    expect(rBack.status).toBe('reacquired');
    expect(Math.abs(rBack.x - 138)).toBeLessThan(2.5);
    expect(Math.abs(rBack.y - 96)).toBeLessThan(2.5);
  });

  it('summarizes lost segments and detects plate candidates', () => {
    const frames = [
      { tracked: true },
      { tracked: false },
      { tracked: false },
      { tracked: true },
      { tracked: false },
    ];
    const sum = summarizeLostSegments(frames);
    expect(sum.lostFrameCount).toBe(3);
    expect(sum.lostSegments).toEqual([
      { startFrame: 1, endFrame: 2, count: 2 },
      { startFrame: 4, endFrame: 4, count: 1 },
    ]);

    const gray = createSyntheticScene(240, 180, 120, 95);
    const cands = detectPlateCandidates(gray, 240, 180, 3);
    expect(Array.isArray(cands)).toBe(true);
    expect(cands.length).toBeGreaterThan(0);
    expect(Math.hypot(cands[0].x - 120, cands[0].y - 95)).toBeLessThan(15);
  });
});
