import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { estimatePlateRadiusAtPoint } from '../src/engines/tracker.js';
import { reassembleVerifiedAsset } from '../src/engines/poseAI.js';
import { recommendNextSet } from '../src/engines/recommender.js';
import { getExerciseProfile } from '../src/engines/exerciseProfiles.js';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('v3 MediaPipe chunk integrity & 4MB limit guarantee', () => {
  it('ensures NO file inside dist/ exceeds 4MB (prevents proxy truncation)', () => {
    const distDir = path.resolve(process.cwd(), 'dist');
    const maxBytes = 4 * 1024 * 1024;
    const oversized = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else {
          const st = fs.statSync(full);
          if (st.size >= maxBytes) oversized.push({ file: path.relative(distDir, full), bytes: st.size });
        }
      }
    };
    walk(distDir);
    expect(oversized).toEqual([]);
  });

  it('manifest.json matches exact byte-for-byte SHA-256 of node_modules MediaPipe WASM (SIMD & non-SIMD)', () => {
    const manifestPath = path.resolve(process.cwd(), 'dist/mediapipe-chunks/manifest.json');
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    const pkgVer = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'node_modules/@mediapipe/tasks-vision/package.json'), 'utf-8')).version;
    expect(manifest.packageVersion).toBe(pkgVer);

    for (const wasmName of ['vision_wasm_internal.wasm', 'vision_wasm_nosimd_internal.wasm']) {
      const entry = manifest.assets[wasmName];
      const chunks = entry.parts.map((p) => fs.readFileSync(path.resolve(process.cwd(), 'dist/mediapipe-chunks', p.file)));
      const merged = Buffer.concat(chunks);
      const orig = fs.readFileSync(path.resolve(process.cwd(), 'node_modules/@mediapipe/tasks-vision/wasm', wasmName));
      expect(merged.byteLength).toBe(orig.byteLength);
      expect(sha256(merged)).toBe(sha256(orig));
      expect(entry.sha256).toBe(sha256(orig));
    }
  });

  it('reassembleVerifiedAsset rejects truncated chunk response', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    try {
      await expect(
        reassembleVerifiedAsset({
          totalBytes: 10,
          sha256: 'deadbeef',
          parts: [{ file: 'fake.wasm.part0', bytes: 10, sha256: 'deadbeef' }],
        }, './mediapipe-chunks')
      ).rejects.toThrow(/크기 불일치/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('dist/sw.js blocks caching a truncated MediaPipe chunk (returns 502)', async () => {
    const swPath = path.resolve(process.cwd(), 'dist/sw.js');
    const code = fs.readFileSync(swPath, 'utf-8');
    const listeners = {};
    const putCalls = [];
    const mockCaches = {
      open: async () => ({
        put: async (req) => putCalls.push(String(req?.url || req)),
        delete: async () => true,
        addAll: async () => {},
      }),
      match: async () => undefined,
      keys: async () => [],
      delete: async () => true,
    };
    const mockSelf = {
      location: { origin: 'http://localhost:4173' },
      addEventListener: (name, fn) => { listeners[name] = fn; },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    };
    const mockFetch = async () => new Response(new Uint8Array(1024), { status: 200 });
    const fn = new Function('self', 'caches', 'fetch', 'URL', 'Response', code);
    fn(mockSelf, mockCaches, mockFetch, URL, Response);

    let responded = null;
    listeners.fetch({
      request: {
        method: 'GET',
        mode: 'cors',
        url: 'http://localhost:4173/mediapipe-chunks/vision_wasm_internal.wasm.part0',
        headers: new Map(),
      },
      respondWith: (p) => { responded = p; },
    });
    const res = await responded;
    expect(res.status).toBe(502);
    expect(putCalls.length).toBe(0);
  });

  it('dist/sw.js blocks caching a SAME-SIZE byte-tampered MediaPipe chunk via SHA-256 (returns 502)', async () => {
    const manifest = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'dist/mediapipe-chunks/manifest.json'), 'utf-8'));
    const part0 = manifest.assets['vision_wasm_internal.wasm'].parts[0];
    const tampered = new Uint8Array(fs.readFileSync(path.resolve(process.cwd(), 'dist/mediapipe-chunks', part0.file)));
    tampered[0] ^= 0xff; // exact same byteLength, flipped first byte!

    const swCode = fs.readFileSync(path.resolve(process.cwd(), 'dist/sw.js'), 'utf-8');
    const listeners = {};
    const putCalls = [];
    const mockCaches = {
      open: async () => ({
        put: async (req) => putCalls.push(String(req?.url || req)),
        delete: async () => true,
        addAll: async () => {},
      }),
      match: async () => undefined,
      keys: async () => [],
      delete: async () => true,
    };
    const { webcrypto } = await import('node:crypto');
    const mockSelf = {
      location: { origin: 'http://localhost:4173' },
      addEventListener: (name, fn) => { listeners[name] = fn; },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
      crypto: webcrypto,
    };
    const mockFetch = async () => new Response(tampered, { status: 200 });
    const fn = new Function('self', 'caches', 'fetch', 'URL', 'Response', 'crypto', swCode);
    fn(mockSelf, mockCaches, mockFetch, URL, Response, webcrypto);

    let responded = null;
    listeners.fetch({
      request: {
        method: 'GET',
        mode: 'cors',
        url: `http://localhost:4173/mediapipe-chunks/${part0.file}`,
        headers: new Map(),
      },
      respondWith: (p) => { responded = p; },
    });
    const res = await responded;
    expect(res.status).toBe(502);
    expect(putCalls.length).toBe(0);
    expect(await res.text()).toContain('hash_mismatch');
  });
});

describe('v3 semi-auto plate calibration & AI reliability gating', () => {
  it('estimatePlateRadiusAtPoint accurately finds outer bumper plate rim', () => {
    const w = 320;
    const h = 240;
    const cx = 160;
    const cy = 140;
    const outerR = 54;
    const gray = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const d = Math.hypot(x - cx, y - cy);
        let v = 180; // bright background
        if (d <= outerR) v = 30; // dark bumper plate
        if (d <= 12) v = 150; // inner steel hub
        gray[y * w + x] = v;
      }
    }
    const est = estimatePlateRadiusAtPoint(gray, w, h, cx, cy);
    expect(est).not.toBeNull();
    expect(Math.abs(est.radius - outerR)).toBeLessThanOrEqual(3);
  });

  it('recommender marks 2-rep unprofiled set without Pose AI as low reliability and respects subjective fatigue', () => {
    const ex = getExerciseProfile('deadlift');
    const baseAnalysis = {
      isDemoVideo: false,
      loadKg: 180,
      calibration: { mmPerPx: 4.17 },
      timingQuality: 'exact',
      frames: new Array(60).fill({ tracked: true }),
      lostSummary: { lostFrameCount: 0 },
      poseSummary: { poseValidCount: 0, poseAttemptedCount: 0 },
      barpath: { overall: { errorRatePct: 2.5, maxHorizontalDevCm: 1.8 } },
      sticking: { summary: { avgGrindingVelMs: null, totalGrindingSec: 0 } },
      biomechanics: { byRep: [] },
      vbt: {
        summary: { meanConcentricVel: 0.55, peakConcentricVel: 0.90, refVel: 0.58, velocityLossPct: 10 },
        reps: [
          { isIncomplete: false, meanConcentricVel: 0.58, romCm: 60 },
          { isIncomplete: false, meanConcentricVel: 0.52, romCm: 60 },
        ],
      },
    };
    const rec = recommendNextSet(baseAnalysis, null, ex, null);
    expect(rec.reliabilityTier).toBe('low');
    expect(rec.action).toBe('maintain'); // withheld 'increase' because low reliability!

    const recStop = recommendNextSet(
      {
        ...baseAnalysis,
        vbt: {
          ...baseAnalysis.vbt,
          summary: { ...baseAnalysis.vbt.summary, velocityLossPct: 32 },
        },
      },
      null,
      ex,
      { rpe: 9.5, rir: 0, condition: 'fatigued' }
    );
    expect(recStop.action).toBe('stop');
    expect(recStop.recommendedLoadKg).toBeNull();
  });
});
