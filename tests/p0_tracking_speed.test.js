import { describe, expect, it } from 'vitest';
import { ZNCCTracker } from '../src/engines/tracker.js';
import { estimateRailAxisFromTrajectory } from '../src/engines/vbt.js';
import { extractJointMetrics, interpolateShortPoseGaps, summarizePoseMetrics } from '../src/engines/poseAI.js';
import { parseMp4VideoSamplesFromBuffer } from '../src/engines/mp4Demuxer.js';
import { analyzeVideoFrames } from '../src/engines/videoEngine.js';

function drawTexturedEdgeSled(width, height, sledX, sledY, plateR = 30) {
  const gray = new Float32Array(width * height);
  // Subtle gym wall gradient + vertical rack strips
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      gray[row + x] = 35 + ((x % 40 < 4) ? 28 : 0) + ((y % 60 < 3) ? 14 : 0);
    }
  }
  // Textured bumper plate centered at (sledX, sledY) — even when sledX is 636.68 near right edge!
  const x0 = Math.max(0, Math.floor(sledX - plateR - 2));
  const x1 = Math.min(width - 1, Math.ceil(sledX + plateR + 2));
  const y0 = Math.max(0, Math.floor(sledY - plateR - 2));
  const y1 = Math.min(height - 1, Math.ceil(sledY + plateR + 2));
  for (let y = y0; y <= y1; y++) {
    const row = y * width;
    for (let x = x0; x <= x1; x++) {
      const dx = x - sledX;
      const dy = y - sledY;
      const d = Math.hypot(dx, dy);
      if (d <= plateR) {
        let v = 180;
        if (d > plateR * 0.65 && d < plateR * 0.80) v = 45;
        else if (d < plateR * 0.30) v = 25;
        // High-contrast radial spokes so template carries unmistakable texture
        const ang = Math.atan2(dy, dx);
        if (Math.sin(ang * 4) > 0.7 && d > plateR * 0.32 && d < plateR * 0.64) v = 240;
        gray[row + x] = v;
      }
    }
  }
  return gray;
}

describe('P0 Edge Tracking & Fast ROI Tracker', () => {
  it('tracks target point X=636.68, Y=551.05 on 640x1138 frame (3.32px from right edge!) across 45° motion', () => {
    const W = 640;
    const H = 1138;
    const startX = 636.68;
    const startY = 551.05;
    const tracker = new ZNCCTracker({ patchRadius: 18, searchRadius: 38 });
    const f0 = drawTexturedEdgeSled(W, H, startX, startY, 34);
    expect(tracker.init(f0, W, H, startX, startY)).toBe(true);
    expect(tracker.initialized).toBe(true);
    expect(tracker.anchorOffsetX).toBeGreaterThan(10); // window safely clamped inside right border

    let tracked = 1;
    let maxErr = 0;
    const total = 30;
    for (let i = 1; i < total; i++) {
      const t = i / (total - 1);
      // Diagonal 45° motion up-left and back down-right
      const d = 80 * Math.sin(t * Math.PI);
      const gx = startX - d * 0.7071;
      const gy = startY - d * 0.7071;
      const frame = drawTexturedEdgeSled(W, H, gx, gy, 34);
      const res = tracker.trackFrame(frame, W, H, i);
      if (res.tracked) {
        tracked++;
        const err = Math.hypot(res.x - gx, res.y - gy);
        if (err > maxErr) maxErr = err;
      }
    }
    expect(tracked / total).toBeGreaterThanOrEqual(0.95);
    expect(maxErr).toBeLessThanOrEqual(2.5);
  });

  it('tracks accurately using trackFrameROI sub-frame buffer', () => {
    const W = 640;
    const H = 480;
    let cx = 320;
    let cy = 300;
    const tracker = new ZNCCTracker({ patchRadius: 18, searchRadius: 34 });
    const f0 = drawTexturedEdgeSled(W, H, cx, cy, 32);
    expect(tracker.init(f0, W, H, cx, cy)).toBe(true);

    for (let i = 1; i <= 10; i++) {
      cx += 4;
      cy -= 6;
      const full = drawTexturedEdgeSled(W, H, cx, cy, 32);
      const roi = tracker.getRecommendedROI(W, H);
      const roiGray = new Float32Array(roi.roiW * roi.roiH);
      for (let y = 0; y < roi.roiH; y++) {
        const srcRow = (roi.roiY + y) * W + roi.roiX;
        roiGray.set(full.subarray(srcRow, srcRow + roi.roiW), y * roi.roiW);
      }
      const res = tracker.trackFrameROI(roiGray, roi.roiX, roi.roiY, roi.roiW, roi.roiH, W, H, i);
      expect(res.tracked).toBe(true);
      expect(res.usedROI).toBe(true);
      expect(Math.hypot(res.x - cx, res.y - cy)).toBeLessThanOrEqual(2.0);
    }
  });

  it('initWithLocalRecovery recovers locally flat spot inside textured frame, but rejects truly blank frame', () => {
    const W = 240;
    const H = 240;
    // Flat blank image MUST fail (preserves T19)
    const blank = new Float32Array(W * H).fill(110);
    const tBlank = new ZNCCTracker({ patchRadius: 16 });
    expect(tBlank.initWithLocalRecovery(blank, W, H, 120, 120)).toBe(false);

    // Textured object shifted 24px away from a flat click inside frame -> recovers cleanly
    const scene = drawTexturedEdgeSled(W, H, 144, 120, 26);
    const tRec = new ZNCCTracker({ patchRadius: 16, searchRadius: 36 });
    expect(tRec.initWithLocalRecovery(scene, W, H, 120, 120)).toBe(true);
    expect(tRec.anchorX).toBe(120);
    expect(tRec.anchorY).toBe(120);

    // Truly out-of-frame MUST fail
    const tOob = new ZNCCTracker({ patchRadius: 16 });
    expect(tOob.initWithLocalRecovery(scene, W, H, 245, 120)).toBe(false);
  });

  it('early-aborts analyzeVideoFrames within <= 7 probes on un-trackable flat video instead of running all 60 frames', async () => {
    let seekCount = 0;
    const flatRgba = new Uint8ClampedArray(640 * 480 * 4).fill(100);
    const mockVideo = {
      videoWidth: 640,
      videoHeight: 480,
      duration: 3.0,
      readyState: 4,
      currentTime: 0,
      addEventListener(ev, fn) {
        if (ev === 'seeked') {
          seekCount++;
          setTimeout(fn, 0);
        }
      },
      removeEventListener() {},
    };
    const mockCreateCanvas = (w, h) => ({
      canvas: { width: w, height: h },
      ctx: {
        drawImage() {},
        clearRect() {},
        save() {},
        restore() {},
        translate() {},
        rotate() {},
        getImageData: (_x, _y, rw, rh) => ({
          data: flatRgba.subarray(0, rw * rh * 4),
        }),
      },
    });
    const res = await analyzeVideoFrames(mockVideo, {
      targetPoint: { x: 320, y: 240 },
      fps: 20, // 60 frames total
      enablePoseAI: false,
      createCanvas: mockCreateCanvas,
    });
    expect(res.initFailed).toBe(true);
    expect(res.earlyStopped).toBe(true);
    expect(res.frames.length).toBeLessThanOrEqual(7);
    expect(seekCount).toBeLessThanOrEqual(9);
  });
});

describe('P1 Auto-Rail PCA Detection', () => {
  it('estimates 30°, 45°, and 60° linear sled rails accurately within ±1.5°', () => {
    for (const deg of [30, 45, 60]) {
      const rad = (deg * Math.PI) / 180;
      const ux = Math.cos(rad);
      const uy = -Math.sin(rad);
      const frames = Array.from({ length: 40 }, (_, i) => {
        const s = 120 * Math.sin((i / 39) * Math.PI * 2);
        return { frameIdx: i, tracked: true, rawX: 300 + ux * s, rawY: 500 + uy * s };
      });
      const axis = estimateRailAxisFromTrajectory(frames);
      expect(axis).not.toBeNull();
      expect(axis.isAutoDetected).toBe(true);
      expect(axis.linearity).toBeGreaterThan(0.99);
      expect(Math.abs(axis.angleDeg - deg)).toBeLessThan(1.5);
    }
  });

  it('rejects circular non-linear motion and too-short trajectories', () => {
    const circle = Array.from({ length: 30 }, (_, i) => {
      const a = (i / 30) * Math.PI * 2;
      return { frameIdx: i, tracked: true, rawX: 300 + Math.cos(a) * 60, rawY: 300 + Math.sin(a) * 60 };
    });
    expect(estimateRailAxisFromTrajectory(circle)).toBeNull();
    expect(estimateRailAxisFromTrajectory(circle.slice(0, 8))).toBeNull();
  });
});

describe('P2 Pose AI Lower-Body Occlusion, Hysteresis & Short-Gap Interpolation', () => {
  function makeLm(vis, pres = vis, x = 0.5, y = 0.5) {
    return { x, y, z: 0, visibility: vis, presence: pres };
  }
  function makeHackSquatPose(armVis, leftLowerVis, rightLowerVis) {
    const lms = Array.from({ length: 33 }, () => makeLm(0.1, 0.1, 0.5, 0.5));
    // Left side
    lms[11] = makeLm(leftLowerVis, leftLowerVis, 0.45, 0.25); // shoulder
    lms[13] = makeLm(armVis, armVis, 0.44, 0.35);
    lms[15] = makeLm(armVis, armVis, 0.43, 0.42);
    lms[23] = makeLm(leftLowerVis, leftLowerVis, 0.48, 0.50); // hip
    lms[25] = makeLm(leftLowerVis, leftLowerVis, 0.58, 0.68); // knee
    lms[27] = makeLm(leftLowerVis, leftLowerVis, 0.52, 0.88); // ankle
    // Right side
    lms[12] = makeLm(rightLowerVis, rightLowerVis, 0.45, 0.25);
    lms[14] = makeLm(armVis, armVis, 0.44, 0.35);
    lms[16] = makeLm(armVis, armVis, 0.43, 0.42);
    lms[24] = makeLm(rightLowerVis, rightLowerVis, 0.48, 0.50);
    lms[26] = makeLm(rightLowerVis, rightLowerVis, 0.58, 0.68);
    lms[28] = makeLm(rightLowerVis, rightLowerVis, 0.52, 0.88);
    return lms;
  }

  it('keeps Hack Squat pose valid even when arms are occluded behind shoulder pads, and applies side hysteresis', () => {
    const occludedArms = makeHackSquatPose(0.15, 0.80, 0.88);
    const m1 = extractJointMetrics(occludedArms, 640, 1138, 'auto', { bodyRegion: 'lower', prevSide: 'left' });
    expect(m1.valid).toBe(true);
    // Difference is only 0.08 (< 0.14 hysteresis), so side MUST remain 'left' without flickering
    expect(m1.side).toBe('left');
    expect(m1.joints.hip).not.toBeNull();
    expect(m1.joints.knee).not.toBeNull();
    expect(m1.joints.ankle).not.toBeNull();
    expect(m1.joints.elbow).toBeNull(); // occluded elbow stays null!

    // Larger gap (0.20 >= 0.14) cleanly switches to right
    const clearlyRight = makeHackSquatPose(0.15, 0.68, 0.88);
    const m2 = extractJointMetrics(clearlyRight, 640, 1138, 'auto', { bodyRegion: 'lower', prevSide: 'left' });
    expect(m2.side).toBe('right');
  });

  it('interpolates short skipped pose gaps on same side while preserving rawPoseStatus stats honestly', () => {
    const mkValid = (t, kneeY) => ({
      time: t,
      pose: {
        valid: true,
        poseStatus: 'valid',
        side: 'right',
        confidence: 0.9,
        joints: {
          shoulder: { x: 200, y: 200, visibility: 0.9, presence: 0.9 },
          hip: { x: 200, y: 340, visibility: 0.9, presence: 0.9 },
          knee: { x: 260, y: kneeY, visibility: 0.9, presence: 0.9 },
          ankle: { x: 220, y: 520, visibility: 0.9, presence: 0.9 },
        },
        angles: { knee: 120 },
      },
    });
    const frames = [
      mkValid(0.0, 420),
      { time: 0.05, pose: { valid: false, poseStatus: 'skipped', side: null, confidence: 0, joints: null, angles: null } },
      { time: 0.10, pose: { valid: false, poseStatus: 'skipped', side: null, confidence: 0, joints: null, angles: null } },
      mkValid(0.15, 450),
      { time: 0.20, pose: { valid: false, poseStatus: 'disabled', side: null, confidence: 0, joints: null, angles: null } },
      mkValid(0.25, 450),
    ];

    const res = interpolateShortPoseGaps(frames, 640, 640);
    expect(res.interpolatedFrames).toBe(2);
    expect(frames[1].pose.valid).toBe(true);
    expect(frames[1].pose.interpolated).toBe(true);
    expect(frames[1].pose.joints.knee.y).toBeCloseTo(430, 1);
    expect(frames[2].pose.joints.knee.y).toBeCloseTo(440, 1);
    // Disabled frame MUST NOT be interpolated
    expect(frames[4].pose.valid).toBe(false);

    // Honest summarizePoseMetrics still counts the 2 interpolated frames under skipped via rawPoseStatus
    const summary = summarizePoseMetrics(frames);
    expect(summary.poseSkippedCount).toBe(2);
    expect(summary.poseDisabledCount).toBe(1);
    expect(summary.poseValidCount).toBe(3);
  });
});

describe('mp4Demuxer sample table parser', () => {
  function box(type, parts) {
    const list = parts.map((p) => (p instanceof Uint8Array ? p : new Uint8Array(p)));
    const len = list.reduce((a, b) => a + b.byteLength, 0);
    const out = new Uint8Array(8 + len);
    new DataView(out.buffer).setUint32(0, out.byteLength, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    let o = 8;
    for (const p of list) { out.set(p, o); o += p.byteLength; }
    return out;
  }
  const u32 = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0, false); return b; };
  const u16 = (v) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v & 0xffff, false); return b; };
  const i32 = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v | 0, false); return b; };
  const fcc = (s) => new Uint8Array([s.charCodeAt(0), s.charCodeAt(1), s.charCodeAt(2), s.charCodeAt(3)]);

  it('parses avcC codec string, tkhd 90° rotation, sample offsets, sizes, and keyframes', () => {
    // 90° rotation matrix: a=0, b=1 (0x00010000)
    const tkhdMat = new Uint8Array(36);
    new DataView(tkhdMat.buffer).setInt32(0, 0, false);
    new DataView(tkhdMat.buffer).setInt32(4, 65536, false);
    const tkhd = box('tkhd', [new Uint8Array(40), tkhdMat, new Uint8Array(8)]);
    const mdhd = box('mdhd', [new Uint8Array(12), u32(30000), u32(3000), new Uint8Array(4)]);
    const hdlr = box('hdlr', [new Uint8Array(8), fcc('vide'), new Uint8Array(12)]);
    const avcC = box('avcC', [new Uint8Array([1, 0x4d, 0x00, 0x28, 0xff, 0xe1, 0x00, 0x00])]);
    const avc1 = box('avc1', [
      new Uint8Array(24),
      u16(1080), u16(1920),
      new Uint8Array(50),
      avcC,
    ]);
    const stsd = box('stsd', [new Uint8Array(4), u32(1), avc1]);
    const stts = box('stts', [new Uint8Array(4), u32(1), u32(3), u32(1000)]);
    const stsc = box('stsc', [new Uint8Array(4), u32(1), u32(1), u32(3), u32(1)]);
    const stsz = box('stsz', [new Uint8Array(4), u32(0), u32(3), u32(100), u32(50), u32(40)]);
    const stco = box('stco', [new Uint8Array(4), u32(1), u32(512)]);
    const stss = box('stss', [new Uint8Array(4), u32(1), u32(1)]);
    const stbl = box('stbl', [stsd, stts, stsc, stsz, stco, stss]);
    const moov = box('moov', [box('trak', [tkhd, box('mdia', [mdhd, hdlr, box('minf', [stbl])])])]);

    const parsed = parseMp4VideoSamplesFromBuffer(moov.buffer);
    expect(parsed).not.toBeNull();
    expect(parsed.codec).toBe('avc1.4d0028');
    expect(parsed.width).toBe(1080);
    expect(parsed.height).toBe(1920);
    expect(parsed.tkhdRotationDeg).toBe(90);
    expect(parsed.samples.length).toBe(3);
    expect(parsed.samples[0]).toMatchObject({ offset: 512, size: 100, ptsUs: 0, isKey: true });
    expect(parsed.samples[1]).toMatchObject({ offset: 612, size: 50, isKey: false });
    expect(parsed.samples[2]).toMatchObject({ offset: 662, size: 40, isKey: false });
    void i32;
  });
});
