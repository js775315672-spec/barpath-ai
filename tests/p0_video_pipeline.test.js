import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  analyzeVideoFrames,
  classifyPixelAccessError,
  createAnalysisCanvas,
  isCanvasTaintError,
  materializeSafeLocalBlob,
  prepareVideoElement,
  releaseVideoElement,
  validatePixelAccess,
} from '../src/engines/videoEngine.js';
import { runPostProcessing } from '../src/engines/pipeline.js';

function makeMockCanvasFactory({ throwAtCall = null, errName = 'SecurityError', errMessage = "Failed to execute 'getImageData' on 'CanvasRenderingContext2D': The canvas has been tainted by cross-origin data." } = {}) {
  let getImgCalls = 0;
  const instances = [];
  const factory = (w, h) => {
    const canvas = { width: Math.round(w), height: Math.round(h), getContext: () => ctx };
    const ctx = {
      save: () => {},
      restore: () => {},
      clearRect: () => {},
      translate: () => {},
      rotate: () => {},
      drawImage: () => {},
      getImageData: (_x, _y, rw, rh) => {
        getImgCalls++;
        if (throwAtCall === 'always' || (typeof throwAtCall === 'number' && getImgCalls >= throwAtCall)) {
          const e = new Error(errMessage);
          e.name = errName;
          throw e;
        }
        const data = new Uint8ClampedArray(Math.max(1, rw) * Math.max(1, rh) * 4);
        for (let i = 0; i < data.length; i += 4) {
          data[i] = (i * 13) % 255;
          data[i + 1] = (i * 7) % 255;
          data[i + 2] = (i * 3) % 255;
          data[i + 3] = 255;
        }
        return { data, width: rw, height: rh };
      },
    };
    instances.push(canvas);
    return { canvas, ctx };
  };
  return { factory, instances, getCalls: () => getImgCalls };
}

function makeMockVideo({ readyState = 4, videoWidth = 320, videoHeight = 240, duration = 1.0 } = {}) {
  return {
    readyState,
    videoWidth,
    videoHeight,
    duration,
    currentTime: 0,
    pause: vi.fn(),
    load: vi.fn(),
    removeAttribute: vi.fn(),
    addEventListener: (_ev, cb) => {
      if (_ev === 'seeked') setTimeout(cb, 0);
    },
    removeEventListener: () => {},
  };
}

describe('BARPATH AI P0 Video Pipeline — Canvas SecurityError & Lifecycle', () => {
  it('1. createAnalysisCanvas produces isolated fresh canvas instances', () => {
    const prevDoc = globalThis.document;
    globalThis.document = {
      createElement: (tag) => {
        if (tag !== 'canvas') return {};
        return {
          width: 0,
          height: 0,
          getContext: (_t, opts) => ({ opts, tag: '2d' }),
        };
      },
    };
    try {
      const a = createAnalysisCanvas(320, 240);
      const b = createAnalysisCanvas(320, 240);
      expect(a.canvas).not.toBe(b.canvas);
      expect(a.ctx.opts).toEqual({ willReadFrequently: true });
      expect(a.canvas.width).toBe(320);
      expect(a.canvas.height).toBe(240);
    } finally {
      globalThis.document = prevDoc;
    }
  });

  it('2. validatePixelAccess checks FRAME_NOT_READY, clean ok, and SecurityError taint without throwing', () => {
    const clean = makeMockCanvasFactory();
    const notReady = makeMockVideo({ readyState: 1, videoWidth: 0, videoHeight: 0 });
    const r1 = validatePixelAccess(notReady, { createCanvas: clean.factory });
    expect(r1.ok).toBe(false);
    expect(r1.reason).toBe('FRAME_NOT_READY');

    const ready = makeMockVideo();
    const r2 = validatePixelAccess(ready, { createCanvas: clean.factory });
    expect(r2.ok).toBe(true);

    const tainted = makeMockCanvasFactory({ throwAtCall: 'always' });
    const r3 = validatePixelAccess(ready, { createCanvas: tainted.factory });
    expect(r3.ok).toBe(false);
    expect(r3.isSecurityError).toBe(true);
    expect(r3.reason).toBe('SecurityError');
    expect(isCanvasTaintError({ name: 'SecurityError', message: 'tainted' })).toBe(true);
  });

  it('3. classifyPixelAccessError maps file://, remote CORS, local taint, and FRAME_NOT_READY accurately', () => {
    const fOrig = classifyPixelAccessError(
      { name: 'SecurityError', message: 'tainted' },
      { pageProtocol: 'file:', pageOrigin: 'null', sourceType: 'local_file' }
    );
    expect(fOrig.code).toBe('FILE_PROTOCOL_ORIGIN');
    expect(fOrig.retryAllowed).toBe(false);

    const rem = classifyPixelAccessError(
      { name: 'SecurityError', message: 'The canvas has been tainted by cross-origin data.' },
      { pageProtocol: 'https:', pageOrigin: 'https://js775315672-spec.github.io', sourceType: 'remote_url' }
    );
    expect(rem.code).toBe('CORS_TAINTED_REMOTE');
    expect(rem.recoverable).toBe(false);
    expect(rem.retryAllowed).toBe(false);

    const loc1 = classifyPixelAccessError(
      { name: 'SecurityError', message: 'The canvas has been tainted by cross-origin data.' },
      { pageProtocol: 'https:', pageOrigin: 'https://js775315672-spec.github.io', sourceType: 'local_file', recoveryAttempted: false }
    );
    expect(loc1.code).toBe('CANVAS_TAINTED_LOCAL');
    expect(loc1.recoverable).toBe(true);
    expect(loc1.retryAllowed).toBe(false);

    const loc2 = classifyPixelAccessError(
      { name: 'SecurityError', message: 'The canvas has been tainted by cross-origin data.' },
      { pageProtocol: 'https:', pageOrigin: 'https://js775315672-spec.github.io', sourceType: 'local_blob', recoveryAttempted: true }
    );
    expect(loc2.recoverable).toBe(false);

    const fr = classifyPixelAccessError('FRAME_NOT_READY', { pageProtocol: 'https:', pageOrigin: 'https://example.com' });
    expect(fr.code).toBe('FRAME_NOT_READY');
    expect(fr.retryAllowed).toBe(true);
  });

  it('4. prepareVideoElement sets crossOrigin BEFORE src only for remote URLs and releaseVideoElement cleans up decoder', () => {
    const prevDoc = globalThis.document;
    const ops = [];
    globalThis.document = {
      createElement: () => {
        const el = {
          setAttribute: (k, v) => ops.push(['attr', k, v]),
          removeAttribute: (k) => ops.push(['rm', k]),
          pause: () => ops.push(['pause']),
          load: () => ops.push(['load']),
        };
        let _cross;
        let _src;
        Object.defineProperty(el, 'crossOrigin', {
          get: () => _cross,
          set: (v) => { _cross = v; ops.push(['crossOrigin', v]); },
        });
        Object.defineProperty(el, 'src', {
          get: () => _src,
          set: (v) => { _src = v; ops.push(['src', v]); },
        });
        return el;
      },
    };
    try {
      ops.length = 0;
      const remoteVid = prepareVideoElement({ isRemoteUrl: true, src: 'https://cdn.example.com/a.mp4' });
      const coIdx = ops.findIndex((o) => o[0] === 'crossOrigin');
      const srcIdx = ops.findIndex((o) => o[0] === 'src');
      expect(coIdx).toBeGreaterThanOrEqual(0);
      expect(srcIdx).toBeGreaterThan(coIdx);
      expect(remoteVid.crossOrigin).toBe('anonymous');

      ops.length = 0;
      const localVid = prepareVideoElement({ isRemoteUrl: false, src: 'blob:https://example.com/123' });
      expect(ops.some((o) => o[0] === 'crossOrigin')).toBe(false);
      expect(localVid.src).toBe('blob:https://example.com/123');

      ops.length = 0;
      releaseVideoElement(localVid);
      expect(ops.some((o) => o[0] === 'pause')).toBe(true);
      expect(ops.some((o) => o[0] === 'rm' && o[1] === 'src')).toBe(true);
      expect(ops.some((o) => o[0] === 'load')).toBe(true);
    } finally {
      globalThis.document = prevDoc;
    }
  });

  it('5. materializeSafeLocalBlob clones into in-memory Blob and rejects empty/oversized inputs', async () => {
    const src = new Blob([new Uint8Array([0, 1, 2, 3, 4, 5])], { type: 'video/mp4' });
    const ok = await materializeSafeLocalBlob(src, 1024);
    expect(ok.ok).toBe(true);
    expect(ok.size).toBe(6);
    expect(ok.blob.type).toBe('video/mp4');

    const empty = await materializeSafeLocalBlob(new Blob([]), 1024);
    expect(empty.ok).toBe(false);
    expect(empty.reason).toBe('EMPTY_BLOB');

    const big = await materializeSafeLocalBlob(src, 3);
    expect(big.ok).toBe(false);
    expect(big.reason).toBe('TOO_LARGE_FOR_MEMORY');
  });

  it('6. analyzeVideoFrames fails fast at preflight BEFORE poseEngine.init() when canvas is tainted', async () => {
    const tainted = makeMockCanvasFactory({ throwAtCall: 'always' });
    const poseInitSpy = vi.fn().mockResolvedValue(true);
    const mockPose = { init: poseInitSpy, resetTrackingState: () => {}, detect: () => ({ valid: false }) };

    const res = await analyzeVideoFrames(makeMockVideo(), {
      targetPoint: { x: 160, y: 120, timeSec: 0 },
      fps: 12,
      enablePoseAI: true,
      poseEngine: mockPose,
      sourceType: 'remote_url',
      pageProtocol: 'https:',
      pageOrigin: 'https://js775315672-spec.github.io',
      createCanvas: tainted.factory,
    });

    expect(poseInitSpy).not.toHaveBeenCalled();
    expect(res.error).toBe('CORS_TAINTED_REMOTE');
    expect(res.retryAllowed).toBe(false);
    expect(res.frames).toEqual([]);
    expect(res.errorMessage).toContain('CORS');
  });

  it('7. analyzeVideoFrames recreates canvas and halts cleanly with partialFrames if taint occurs mid-loop', async () => {
    // Call 1 = preflight (ok), Call 2 = frame 0 (ok), Call 3+ = mid-loop SecurityError!
    const flaky = makeMockCanvasFactory({ throwAtCall: 3 });
    const res = await analyzeVideoFrames(makeMockVideo({ duration: 0.5 }), {
      targetPoint: { x: 160, y: 120, timeSec: 0 },
      fps: 10,
      enablePoseAI: false,
      sourceType: 'local_file',
      pageProtocol: 'https:',
      pageOrigin: 'https://js775315672-spec.github.io',
      createCanvas: flaky.factory,
    });

    expect(res.error).toBe('CANVAS_TAINTED_LOCAL');
    expect(flaky.instances.length).toBeGreaterThanOrEqual(3); // preflight + main + recreated
    expect(Array.isArray(res.partialFrames)).toBe(true);
    expect(res.partialFrames.length).toBeGreaterThanOrEqual(1);
    expect(res.retryAllowed).toBe(false);
  });

  it('8. public/sw.js and vite.config.js bypass non-HTTP(S) schemes and media range/video/audio requests', () => {
    const devSw = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8');
    const viteCfg = fs.readFileSync(path.resolve(process.cwd(), 'vite.config.js'), 'utf-8');
    for (const src of [devSw, viteCfg]) {
      expect(src).toContain("url.protocol !== 'http:' && url.protocol !== 'https:'");
      expect(src).toContain("req.headers.has('range')");
      expect(src).toContain("req.destination === 'video'");
      expect(src).toContain("req.destination === 'audio'");
    }
  });

  it('9. Hack Squat diagonal 45-degree railAxis produces accurate reps and axial ROM', () => {
    const cal = { mmPerPx: 4 }; // 1px = 0.4cm
    const ux = Math.SQRT1_2;
    const uy = -Math.SQRT1_2; // upward-right 45° sled rail
    const pA = { x: 160, y: 380 };
    const pB = { x: 160 + ux * 200, y: 380 + uy * 200 };
    const fps = 24;
    const frames = [];
    // 2 smooth eccentric-first hack squat reps along diagonal sled axis (ROM = 120px = 48cm)
    for (let i = 0; i < 96; i++) {
      const phase = (i % 48) / 48;
      // top -> bottom (0..0.45) -> top (0.45..0.90) -> hold
      let sNorm = 1;
      if (phase < 0.45) sNorm = 1 - phase / 0.45;
      else if (phase < 0.90) sNorm = (phase - 0.45) / 0.45;
      const s = 120 * sNorm;
      const x = pA.x + ux * s;
      const y = pA.y + uy * s;
      frames.push({
        frameIdx: i,
        time: i / fps,
        tracked: true,
        confidence: 0.96,
        rawX: x,
        rawY: y,
        camTotalDx: 0,
        camTotalDy: 0,
        pose: null,
      });
    }
    const analysis = runPostProcessing(frames, {
      exerciseId: 'hack_squat',
      calibration: cal,
      loadKg: 160,
      width: 640,
      height: 480,
      railAxis: { pA, pB },
      stabilizationEnabled: false,
    });
    expect(analysis.vbt.summary.axisRequiredMissing).toBe(false);
    expect(analysis.vbt.summary.validReps).toBe(2);
    expect(analysis.vbt.summary.meanRomCm).toBeGreaterThan(42);
    expect(analysis.vbt.summary.meanRomCm).toBeLessThan(54);
    expect(analysis.vbt.summary.meanConcentricVel).toBeGreaterThan(0.35);
  });
});
