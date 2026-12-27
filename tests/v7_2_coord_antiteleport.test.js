import { describe, expect, it } from 'vitest';
import {
  ZNCCTracker,
  filterBarbellTeleportOutliers,
  summarizeTrackerDiagnostics,
} from '../src/engines/tracker.js';
import { resolveVerifiedWebCodecsRotation } from '../src/engines/videoEngine.js';
import { selectBestPoseCandidate } from '../src/engines/poseAI.js';
import { analyzeBarPath } from '../src/engines/barpath.js';
import { runPostProcessing } from '../src/engines/pipeline.js';

const LM = {
  L_SHOULDER: 11,
  R_SHOULDER: 12,
  L_ELBOW: 13,
  R_ELBOW: 14,
  L_WRIST: 15,
  R_WRIST: 16,
  L_HIP: 23,
  R_HIP: 24,
  L_KNEE: 25,
  R_KNEE: 26,
  L_ANKLE: 27,
  R_ANKLE: 28,
};

function drawPlatePattern(gray, w, h, cx, cy, outerRingVal = 200) {
  for (let dy = -38; dy <= 38; dy++) {
    for (let dx = -38; dx <= 38; dx++) {
      const x = Math.round(cx + dx);
      const y = Math.round(cy + dy);
      if (x < 0 || x >= w || y < 0 || y >= h) continue;
      const dist = Math.hypot(dx, dy);
      if (dist <= 18) {
        // Textured hub inner patch (identical core on both plate & decoy)
        const v = 110 + 70 * Math.sin(dx * 0.45) * Math.cos(dy * 0.45) + (dx > 0 ? 18 : -18);
        gray[y * w + x] = Math.max(0, Math.min(255, v));
      } else if (dist <= 36) {
        // Wider context ring distinguishes real plate from rack decoy
        gray[y * w + x] = outerRingVal + ((dx + dy) % 2 === 0 ? 10 : -10);
      }
    }
  }
}

function makeAsymmetricPattern32() {
  const rgba = new Uint8ClampedArray(32 * 32 * 4);
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      const idx = (y * 32 + x) * 4;
      const lum = Math.max(0, Math.min(255, Math.round(x * 5.2 + y * 2.1 + (x < 12 && y < 10 ? 90 : 0) + (x > 20 && y > 20 ? -60 : 0))));
      rgba[idx] = lum;
      rgba[idx + 1] = lum;
      rgba[idx + 2] = lum;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

function rotateRgba32(src, deg) {
  const out = new Uint8ClampedArray(32 * 32 * 4);
  const norm = ((deg % 360) + 360) % 360;
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      let sx = x;
      let sy = y;
      if (norm === 180) { sx = 31 - x; sy = 31 - y; }
      else if (norm === 90) { sx = y; sy = 31 - x; }
      else if (norm === 270) { sx = 31 - y; sy = x; }
      const si = (sy * 32 + sx) * 4;
      const di = (y * 32 + x) * 4;
      out[di] = src[si];
      out[di + 1] = src[si + 1];
      out[di + 2] = src[si + 2];
      out[di + 3] = 255;
    }
  }
  return out;
}

function makeNormalizedSigFromRgba(rgba) {
  const n = 32 * 32;
  const sig = new Float32Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const lum = 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2];
    sig[i] = lum;
    sum += lum;
  }
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) { sig[i] -= mean; sq += sig[i] * sig[i]; }
  const inv = 1 / Math.sqrt(sq);
  for (let i = 0; i < n; i++) sig[i] *= inv;
  return sig;
}

function makeScratchCtxForSource() {
  let state = { rotDeg: 0, source: null };
  return {
    save() {},
    restore() {},
    clearRect() {},
    translate() {},
    rotate(rad) { state.rotDeg = Math.round((rad * 180) / Math.PI); },
    drawImage(src) { state.source = src; },
    getImageData() {
      const base = state.source?.rgba || makeAsymmetricPattern32();
      const rot = rotateRgba32(base, state.rotDeg);
      return { data: rot };
    },
  };
}

function makePose(cx, cy, scaleH, vis = 0.92) {
  const lms = Array.from({ length: 33 }, () => ({ x: cx, y: cy, z: 0, visibility: 0.1, presence: 0.1 }));
  const set = (id, dx, dy, v = vis) => {
    lms[id] = { x: cx + dx * scaleH, y: cy + dy * scaleH, z: 0, visibility: v, presence: v };
  };
  set(LM.L_SHOULDER, -0.06, -0.32);
  set(LM.R_SHOULDER, 0.06, -0.32);
  set(LM.L_ELBOW, -0.10, -0.18);
  set(LM.R_ELBOW, 0.10, -0.18);
  set(LM.L_WRIST, -0.11, -0.04);
  set(LM.R_WRIST, 0.11, -0.04);
  set(LM.L_HIP, -0.05, 0.0);
  set(LM.R_HIP, 0.05, 0.0);
  set(LM.L_KNEE, -0.05, 0.22);
  set(LM.R_KNEE, 0.05, 0.22);
  set(LM.L_ANKLE, -0.05, 0.44);
  set(LM.R_ANKLE, 0.05, 0.44);
  return lms;
}

describe('BARPATH AI v7.2 — Coordinate Standardization & Anti-Teleport Integrity', () => {
  it('prevents ZNCCTracker from teleporting across the frame to a distant rack-post decoy after occlusion', () => {
    const w = 640;
    const h = 480;
    const frame0 = new Float32Array(w * h).fill(28);
    drawPlatePattern(frame0, w, h, 180, 320, 210);

    const tracker = new ZNCCTracker({ patchRadius: 18, searchRadius: 42, confidenceThreshold: 0.56, hybridMode: true });
    expect(tracker.init(frame0, w, h, 180, 320)).toBe(true);

    // Occluded frames where plate disappears and a distant decoy with identical 18px hub but opposite outer ring appears at x=590
    const occluded = new Float32Array(w * h).fill(28);
    drawPlatePattern(occluded, w, h, 590, 220, 35);

    const r1 = tracker.trackFrame(occluded, w, h, 1);
    const r2 = tracker.trackFrame(occluded, w, h, 2);
    const r3 = tracker.trackFrame(occluded, w, h, 3);
    const r4 = tracker.trackFrame(occluded, w, h, 4);

    for (const r of [r1, r2, r3, r4]) {
      expect(r.tracked).toBe(false);
    }
    const diag = summarizeTrackerDiagnostics([r1, r2, r3, r4]);
    expect(diag.trackedFrames).toBe(0);
    expect(diag.failureStages).toHaveProperty('teleport_rejected');
    expect(diag.failureStages).toHaveProperty('context_mismatch');
    expect(diag.failureStages).toHaveProperty('reacquire_unconfirmed');
    expect(diag.failureStages).toHaveProperty('spatial_gate');
  });

  it('demotes single/double-frame teleports and low-conf islands while keeping sustained tracks and manual overrides', () => {
    const frames = [
      { frameIdx: 0, time: 0.0, tracked: true, rawX: 200, rawY: 400, x: 200, y: 400, confidence: 0.94, status: 'tracked' },
      { frameIdx: 1, time: 0.04, tracked: true, rawX: 201, rawY: 394, x: 201, y: 394, confidence: 0.93, status: 'tracked' },
      // 1-frame spike to rack post
      { frameIdx: 2, time: 0.08, tracked: true, rawX: 590, rawY: 200, x: 590, y: 200, confidence: 0.91, status: 'reacquired' },
      { frameIdx: 3, time: 0.12, tracked: true, rawX: 202, rawY: 386, x: 202, y: 386, confidence: 0.92, status: 'tracked' },
      // 2-frame jump lacking 3-frame confirmation
      { frameIdx: 4, time: 0.16, tracked: true, rawX: 590, rawY: 210, x: 590, y: 210, confidence: 0.88, status: 'reacquired' },
      { frameIdx: 5, time: 0.20, tracked: true, rawX: 592, rawY: 212, x: 592, y: 212, confidence: 0.88, status: 'tracked' },
      { frameIdx: 6, time: 0.24, tracked: false, rawX: null, rawY: null, x: null, y: null, confidence: 0, status: 'lost' },
      // Isolated 1-frame low-conf island surrounded by lost frames
      { frameIdx: 7, time: 0.28, tracked: true, rawX: 500, rawY: 260, x: 500, y: 260, confidence: 0.62, status: 'reacquired' },
      { frameIdx: 8, time: 0.32, tracked: false, rawX: null, rawY: null, x: null, y: null, confidence: 0, status: 'lost' },
      { frameIdx: 9, time: 0.36, tracked: true, rawX: 205, rawY: 372, x: 205, y: 372, confidence: 0.95, status: 'tracked' },
      // Manual override must never be demoted
      { frameIdx: 10, time: 0.40, tracked: true, rawX: 500, rawY: 300, x: 500, y: 300, confidence: 1.0, status: 'manual_override' },
    ];

    const res = filterBarbellTeleportOutliers(frames, 640, 480);
    expect(res.rejectedIndices).toEqual([2, 4, 5, 7]);
    expect(res.rejectedCount).toBe(4);
    for (const idx of [2, 4, 5, 7]) {
      expect(frames[idx].tracked).toBe(false);
      expect(frames[idx].failureStage).toBe('teleport_rejected');
    }
    expect(frames[0].tracked).toBe(true);
    expect(frames[1].tracked).toBe(true);
    expect(frames[3].tracked).toBe(true);
    expect(frames[9].tracked).toBe(true);
    expect(frames[10].tracked).toBe(true);
  });

  it('detects and corrects 180° WebCodecs orientation mismatches and rejects unrelated frames', () => {
    const uprightRgba = makeAsymmetricPattern32();
    const refSig = makeNormalizedSigFromRgba(uprightRgba);
    const scratchCtx = makeScratchCtxForSource();

    // Frame decoded upside-down (pre-rotated 180°); rotating by 180° restores upright correlation ~1.0
    const upsideDownVf = { rgba: rotateRgba32(uprightRgba, 180) };
    const fixed = resolveVerifiedWebCodecsRotation(upsideDownVf, refSig, 0, scratchCtx);
    expect(fixed.ok).toBe(true);
    expect(fixed.rotation).toBe(180);
    expect(fixed.corr).toBeGreaterThanOrEqual(0.95);

    // Unrelated / corrupted frame fails orientation verification across all 4 rotations
    const noiseRgba = new Uint8ClampedArray(32 * 32 * 4);
    for (let i = 0; i < 32 * 32; i++) {
      const v = ((i * 97 + (i % 7) * 53) % 255);
      noiseRgba[i * 4] = v;
      noiseRgba[i * 4 + 1] = v;
      noiseRgba[i * 4 + 2] = v;
      noiseRgba[i * 4 + 3] = 255;
    }
    const bad = resolveVerifiedWebCodecsRotation({ rgba: noiseRgba }, refSig, 0, scratchCtx);
    expect(bad.ok).toBe(false);
    expect(bad.corr).toBeLessThan(0.78);
  });

  it('ignores hijacked low-confidence barbell points and rejects small background figures in selectBestPoseCandidate', () => {
    const lifter = makePose(0.35, 0.55, 0.52, 0.94);
    const mirrorPerson = makePose(0.86, 0.50, 0.30, 0.90);

    // Hijacked barbell near mirrorPerson with low confidence (0.65 < 0.78) must NOT pull pose selection
    const chosen = selectBestPoseCandidate([mirrorPerson, lifter], 640, 1138, {
      barTracked: true,
      barConfidence: 0.65,
      barPoint: { x: 0.86 * 640, y: 0.50 * 1138 },
      bodyRegion: 'lower',
    });
    expect(chosen).not.toBeNull();
    expect(chosen.bbox.cx).toBeCloseTo(0.35, 1);

    // Tiny background figure (~11% diag, below new 13% gate) must be rejected completely
    const tiny = makePose(0.70, 0.40, 0.12, 0.95);
    const rejected = selectBestPoseCandidate([tiny], 640, 1138, { bodyRegion: 'lower' });
    expect(rejected).toBeNull();
  });

  it('suppresses bogus errorRatePct when tracking coverage < 30% and exposes teleportRejectedFrames in pipeline', () => {
    const rawFrames = Array.from({ length: 20 }, (_, i) => {
      if (i < 4) {
        return {
          frameIdx: i,
          time: i * 0.04,
          tracked: true,
          rawX: 220 + i * 2,
          rawY: 420 - i * 18,
          x: 220 + i * 2,
          y: 420 - i * 18,
          confidence: 0.90,
          status: 'tracked',
        };
      }
      if (i === 5) {
        // Injected single-frame rack-post teleport
        return {
          frameIdx: i,
          time: i * 0.04,
          tracked: true,
          rawX: 600,
          rawY: 180,
          x: 600,
          y: 180,
          confidence: 0.88,
          status: 'reacquired',
        };
      }
      return {
        frameIdx: i,
        time: i * 0.04,
        tracked: false,
        rawX: null,
        rawY: null,
        x: null,
        y: null,
        confidence: 0,
        status: 'lost',
      };
    });

    const out = runPostProcessing(rawFrames, {
      exerciseId: 'deadlift',
      width: 640,
      height: 1138,
      stabilizationEnabled: false,
    });
    expect(out.barpath.teleportRejectedFrames).toBe(1);
    expect(out.trackerDiagnostics.teleportRejectedFrames).toBe(1);
    expect(out.barpath.overall.errorRatePct).toBeNull();

    // Direct barpath check as well: 4/20 valid = 20% < 30%
    const bp = analyzeBarPath(rawFrames.slice(0, 20), [], null);
    expect(bp.overall.errorRatePct).toBeNull();
  });

  it('demotes real deadlift JSON stationary rack hijack (590,640) and rejects phantom upward elbow & hip-height foot', () => {
    // Replicates the exact pattern from barpath_project_deadlift_1798351046803.json (refIdx=321)
    const rawFrames = Array.from({ length: 322 }, (_, i) => {
      const t = i / 24;
      if (i <= 198) {
        // Hijacked stationary right-side bench/rack post around (590, 640)
        const base = {
          frameIdx: i,
          time: t,
          tracked: true,
          rawX: 590.0 + (i % 3) * 0.2,
          rawY: 640.4 + (i % 2) * 0.3,
          x: 590.0 + (i % 3) * 0.2,
          y: 640.4 + (i % 2) * 0.3,
          confidence: 0.88,
          anchorScore: 0.72,
          status: 'tracked',
        };
        if (i === 0) {
          const lms = Array.from({ length: 33 }, () => ({ x: 250, y: 600, z: 0, visibility: 0.1, presence: 0.1 }));
          lms[LM.R_SHOULDER] = { x: 305.5, y: 590.5, z: 0, visibility: 0.99, presence: 1, occluded: false, rejected: false };
          lms[LM.R_ELBOW] = { x: 309.2, y: 543.9, z: 0, visibility: 0.59, presence: 1, occluded: false, rejected: false };
          lms[LM.R_WRIST] = { x: 318.4, y: 521.5, z: 0, visibility: 0.71, presence: 1, occluded: false, rejected: false };
          lms[LM.R_HIP] = { x: 194.9, y: 575.0, z: 0, visibility: 0.99, presence: 1, occluded: false, rejected: false };
          lms[32] = { x: 180.5, y: 579.4, z: 0, visibility: 0.49, presence: 1, occluded: false, rejected: false };
          base.pose = {
            valid: true,
            poseStatus: 'valid',
            side: 'right',
            confidence: 0.80,
            landmarks: lms,
            joints: {
              shoulder: { ...lms[LM.R_SHOULDER] },
              elbow: { ...lms[LM.R_ELBOW] },
              wrist: { ...lms[LM.R_WRIST] },
              hip: { ...lms[LM.R_HIP] },
              knee: null,
              ankle: null,
              heel: null,
              foot: { ...lms[32] },
            },
            jointStatus: { shoulder: 'observed', elbow: 'observed', wrist: 'observed', hip: 'observed', foot: 'observed' },
            angles: { trunkLean: 82.0, elbow: 162.3, shoulder: 86.6, upperArmDeg: 4.6, forearmVerticalDeg: 22.3, ankle: 95 },
          };
        }
        return base;
      }
      if (i >= 259 && i <= 261) {
        return {
          frameIdx: i,
          time: t,
          tracked: true,
          rawX: 591.0,
          rawY: 641.2,
          x: 591.0,
          y: 641.2,
          confidence: 0.78,
          anchorScore: 0.70,
          status: 'tracked',
        };
      }
      if (i >= 299 && i <= 321) {
        const y = 803.0 + ((i - 299) / 22) * (914.4 - 803.0);
        return {
          frameIdx: i,
          time: t,
          tracked: true,
          rawX: 382.5 - (i === 321 ? 1.7 : 0),
          rawY: y,
          x: 382.5 - (i === 321 ? 1.7 : 0),
          y,
          confidence: i === 321 ? 1.0 : 0.85,
          anchorScore: i === 321 ? 1.0 : 0.82,
          status: 'tracked',
          trackerMethodUsed: i === 321 ? 'anchor_init' : 'zncc_full',
        };
      }
      return { frameIdx: i, time: t, tracked: false, rawX: null, rawY: null, x: null, y: null, confidence: 0, status: 'lost' };
    });

    const out = runPostProcessing(rawFrames, {
      exerciseId: 'deadlift',
      width: 640,
      height: 1138,
      refIdx: 321,
      stabilizationEnabled: false,
    });

    // ALL stationary rack frames (0..198 and 259..261) must be demoted as teleport_rejected
    for (let i = 0; i <= 198; i++) {
      expect(out.frames[i].tracked).toBe(false);
      expect(out.frames[i].failureStage).toBe('teleport_rejected');
    }
    for (let i = 259; i <= 261; i++) {
      expect(out.frames[i].tracked).toBe(false);
      expect(out.frames[i].failureStage).toBe('teleport_rejected');
    }
    // Real plate frames (299..321) preserved
    const kept = out.frames.filter((f) => f.tracked);
    expect(kept.length).toBe(23);
    for (const f of kept) {
      expect(f.rawX).toBeGreaterThanOrEqual(370);
      expect(f.rawX).toBeLessThanOrEqual(395);
    }
    // Coverage 23/322 = 7.1% < 30% -> errorRatePct suppressed to null
    expect(out.barpath.overall.errorRatePct).toBeNull();
    // Phantom upward elbow (above hinged shoulder) & hip-height foot rejected
    const p0 = out.frames[0].pose;
    expect(p0.joints.elbow).toBeNull();
    expect(p0.joints.wrist).toBeNull();
    expect(p0.joints.foot).toBeNull();
    expect(p0.angles.elbow).toBeNull();
    expect(p0.angles.shoulder).toBeNull();
    expect(p0.landmarks[LM.R_ELBOW].rejected).toBe(true);
    expect(p0.landmarks[LM.R_WRIST].rejected).toBe(true);
    expect(p0.landmarks[32].rejected).toBe(true);
  });

  it('confirms backward 2-frame reacquire (decreasing frameIdx) and never overrides passing ZNCC with hybrid ellipse', () => {
    const w = 640;
    const h = 480;
    const baseFrame = new Float32Array(w * h).fill(30);
    drawPlatePattern(baseFrame, w, h, 300, 320, 210);

    const tracker = new ZNCCTracker({ patchRadius: 18, searchRadius: 42, confidenceThreshold: 0.56, hybridMode: true });
    expect(tracker.init(baseFrame, w, h, 300, 320)).toBe(true);

    // Passing ZNCC on decreasing frameIdx=29 must stay zncc_full / lk_fast (never hybrid_ellipse)
    const passRes = tracker.trackFrame(baseFrame, w, h, 29);
    expect(passRes.tracked).toBe(true);
    expect(['lk_fast', 'zncc_full', 'zncc_roi']).toContain(passRes.trackerMethodUsed);

    // Lose track at frameIdx=28, then reappear 62px away (> max(searchRadius*1.1, 45)=46.2) at frameIdx=27 & 26
    const blank = new Float32Array(w * h).fill(30);
    const lostRes = tracker.trackFrame(blank, w, h, 28);
    expect(lostRes.tracked).toBe(false);

    const shifted = new Float32Array(w * h).fill(30);
    drawPlatePattern(shifted, w, h, 300, 258, 210);
    const r27 = tracker.trackFrame(shifted, w, h, 27);
    expect(r27.tracked).toBe(false);
    expect(r27.failureStage).toBe('reacquire_unconfirmed');

    const r26 = tracker.trackFrame(shifted, w, h, 26);
    expect(r26.tracked).toBe(true);
    expect(r26.status).toBe('reacquired');
    expect(Math.abs(r26.x - 300)).toBeLessThanOrEqual(4);
    expect(Math.abs(r26.y - 258)).toBeLessThanOrEqual(4);
  });

  it('blocks gradual sideways drift beyond horizontalCorridorRatio even when not lost', () => {
    const w = 640;
    const h = 480;
    const frame0 = new Float32Array(w * h).fill(28);
    // Low-contrast-outer template so anchorScore stays below 0.86 once blurred slightly
    drawPlatePattern(frame0, w, h, 200, 300, 205);

    const tracker = new ZNCCTracker({
      patchRadius: 18,
      searchRadius: 42,
      confidenceThreshold: 0.56,
      horizontalCorridorRatio: 0.26, // 166.4px max horizontal drift from x=200
      hybridMode: false,
    });
    expect(tracker.init(frame0, w, h, 200, 300)).toBe(true);

    // Step plate sideways with slight noise/gain shift (keeps anchor < 0.86) past x=367 (> 26% W)
    let hitCorridorGate = false;
    let maxTrackedX = 200;
    for (let step = 1; step <= 8; step++) {
      const tx = 200 + step * 28; // reaches 424 (+224px > 166.4px)
      const f = new Float32Array(w * h).fill(28);
      drawPlatePattern(f, w, h, tx, 300, 120);
      // Gentle lighting gradient across hub keeps anchorScore in ~0.72-0.83 (tracks until corridor gate trips!)
      for (let dy = -18; dy <= 18; dy++) {
        for (let dx = -18; dx <= 18; dx++) {
          const x = tx + dx;
          const y = 300 + dy;
          f[y * w + x] = Math.min(255, Math.max(0, f[y * w + x] + dx * 2.2));
        }
      }
      const res = tracker.trackFrame(f, w, h, step);
      if (res.tracked) maxTrackedX = Math.max(maxTrackedX, res.x);
      if (!res.tracked && res.failureStage === 'spatial_gate') {
        hitCorridorGate = true;
        break;
      }
    }
    expect(hitCorridorGate).toBe(true);
    expect(maxTrackedX).toBeLessThanOrEqual(200 + 640 * 0.26 + 2);
  });
});
