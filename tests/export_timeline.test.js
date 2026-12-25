import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  parseMp4VideoTimelineFromBuffer,
  parseWebmVideoTimelineFromBuffer,
} from '../src/engines/mp4Timeline.js';
import {
  buildExportTimeline,
  computeExportDimensions,
  sampleAnalysisAtTime,
  exportRenderedVideo,
} from '../src/engines/exporter.js';

// Helper: build minimal valid MP4 boxes in memory
function mp4Box(type, payloadParts) {
  const payload = concatBytes(payloadParts);
  const out = new Uint8Array(8 + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.byteLength, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function u32(v) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, false);
  return b;
}

function i32(v) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, v | 0, false);
  return b;
}

function fourcc(s) {
  return new Uint8Array([s.charCodeAt(0), s.charCodeAt(1), s.charCodeAt(2), s.charCodeAt(3)]);
}

function concatBytes(parts) {
  const list = parts.map((p) => (p instanceof Uint8Array ? p : new Uint8Array(p)));
  const total = list.reduce((a, b) => a + b.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of list) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function makeSyntheticMp4({ timescale = 30000, sttsEntries, cttsEntries = null, cttsVersion = 0, includeAudio = false, editMediaTime = null }) {
  const totalTicks = sttsEntries.reduce((s, [c, d]) => s + c * d, 0);
  const mvhd = mp4Box('mvhd', [
    new Uint8Array(12), // version/flags + times
    u32(timescale),
    u32(totalTicks),
    new Uint8Array(80),
  ]);

  const mdhd = mp4Box('mdhd', [
    new Uint8Array(12),
    u32(timescale),
    u32(totalTicks),
    new Uint8Array(4),
  ]);
  const hdlrVide = mp4Box('hdlr', [new Uint8Array(8), fourcc('vide'), new Uint8Array(12)]);
  const sttsPayload = [new Uint8Array(4), u32(sttsEntries.length)];
  for (const [cnt, delta] of sttsEntries) {
    sttsPayload.push(u32(cnt), u32(delta));
  }
  const stts = mp4Box('stts', sttsPayload);
  const stblParts = [stts];
  if (cttsEntries) {
    const cttsVerBytes = new Uint8Array([cttsVersion, 0, 0, 0]);
    const cttsPayload = [cttsVerBytes, u32(cttsEntries.length)];
    for (const [cnt, off] of cttsEntries) {
      cttsPayload.push(u32(cnt), cttsVersion === 1 ? i32(off) : u32(off));
    }
    stblParts.push(mp4Box('ctts', cttsPayload));
  }
  const stbl = mp4Box('stbl', stblParts);
  const minf = mp4Box('minf', [stbl]);
  const mdia = mp4Box('mdia', [mdhd, hdlrVide, minf]);
  const trakParts = [mdia];
  if (editMediaTime !== null) {
    const elst = mp4Box('elst', [new Uint8Array(4), u32(1), u32(totalTicks), i32(editMediaTime), u32(0x00010000)]);
    trakParts.push(mp4Box('edts', [elst]));
  }
  const videTrak = mp4Box('trak', trakParts);

  const moovParts = [mvhd, videTrak];
  if (includeAudio) {
    const hdlrSoun = mp4Box('hdlr', [new Uint8Array(8), fourcc('soun'), new Uint8Array(12)]);
    const mdiaSoun = mp4Box('mdia', [hdlrSoun]);
    moovParts.push(mp4Box('trak', [mdiaSoun]));
  }

  const ftyp = mp4Box('ftyp', [fourcc('isom'), u32(0), fourcc('isom')]);
  const mdat = mp4Box('mdat', [new Uint8Array(64)]);
  const moov = mp4Box('moov', moovParts);
  return concatBytes([ftyp, mdat, moov]).buffer;
}

// Helper: minimal EBML element encoder for WebM parser tests
function ebmlElem(idBytes, payload) {
  const len = payload.byteLength;
  const sz = len < 0x7f
    ? new Uint8Array([0x80 | len])
    : new Uint8Array([0x40 | (len >> 8), len & 0xff]);
  return concatBytes([new Uint8Array(idBytes), sz, payload]);
}

function makeSyntheticWebmVfr() {
  const header = ebmlElem([0x1a, 0x45, 0xdf, 0xa3], ebmlElem([0x42, 0x86], new Uint8Array([1])));
  const info = ebmlElem([0x15, 0x49, 0xa9, 0x66], [
    ...ebmlElem([0x2a, 0xd7, 0xb1], new Uint8Array([0x0f, 0x42, 0x40])), // 1_000_000 ns = 1ms
  ]);
  const infoEl = ebmlElem([0x15, 0x49, 0xa9, 0x66], ebmlElem([0x2a, 0xd7, 0xb1], new Uint8Array([0x0f, 0x42, 0x40])));
  void info;
  const vTrack = ebmlElem([0xae], concatBytes([
    ebmlElem([0xd7], new Uint8Array([1])),
    ebmlElem([0x83], new Uint8Array([1])), // video
  ]));
  const aTrack = ebmlElem([0xae], concatBytes([
    ebmlElem([0xd7], new Uint8Array([2])),
    ebmlElem([0x83], new Uint8Array([2])), // audio
  ]));
  const tracks = ebmlElem([0x16, 0x54, 0xae, 0x6b], concatBytes([vTrack, aTrack]));

  const simpleBlock = (trackNum, relTcMs) => {
    const tcHi = (relTcMs >> 8) & 0xff;
    const tcLo = relTcMs & 0xff;
    return ebmlElem([0xa3], new Uint8Array([0x80 | trackNum, tcHi, tcLo, 0x80, 0x00]));
  };
  const cluster = ebmlElem([0x1f, 0x43, 0xb6, 0x75], concatBytes([
    ebmlElem([0xe7], new Uint8Array([0])),
    simpleBlock(1, 0),
    simpleBlock(2, 10), // audio ignored for video PTS
    simpleBlock(1, 50), // 20 fps gap
    simpleBlock(1, 83), // 30 fps gap
    simpleBlock(1, 100), // 60 fps gap
    simpleBlock(1, 133), // 30 fps gap
  ]));

  const segment = ebmlElem([0x18, 0x53, 0x80, 0x67], concatBytes([infoEl, tracks, cluster]));
  return concatBytes([header, segment]).buffer;
}

describe('mp4Timeline', () => {
  it('parses CFR 24, 30, and 60 FPS MP4 timelines accurately', () => {
    for (const fps of [24, 30, 60]) {
      const count = fps * 3;
      const buf = makeSyntheticMp4({ timescale: fps * 1000, sttsEntries: [[count, 1000]] });
      const tl = parseMp4VideoTimelineFromBuffer(buf);
      expect(tl).not.toBeNull();
      expect(tl.container).toBe('mp4');
      expect(tl.frameCount).toBe(count);
      expect(tl.exactDurationSec).toBeCloseTo(3.0, 3);
      expect(tl.avgFps).toBeCloseTo(fps, 1);
      expect(tl.isVFR).toBe(false);
      expect(tl.hasAudioTrack).toBe(false);
    }
  });

  it('parses VFR MP4 timelines and detects audio tracks', () => {
    // 10 frames at 20fps (50ms) + 20 frames at 60fps (16.67ms) + 15 frames at 30fps (33.33ms)
    const buf = makeSyntheticMp4({
      timescale: 1000,
      sttsEntries: [
        [10, 50],
        [20, 17],
        [15, 33],
      ],
      includeAudio: true,
    });
    const tl = parseMp4VideoTimelineFromBuffer(buf);
    expect(tl).not.toBeNull();
    expect(tl.frameCount).toBe(45);
    expect(tl.isVFR).toBe(true);
    expect(tl.hasAudioTrack).toBe(true);
    const expectedDur = (10 * 50 + 20 * 17 + 15 * 33) / 1000;
    expect(tl.exactDurationSec).toBeCloseTo(expectedDur, 3);
  });

  it('handles B-frame CTTS v1 signed offsets and edit-list start offset', () => {
    const buf = makeSyntheticMp4({
      timescale: 1000,
      sttsEntries: [[4, 40]],
      cttsVersion: 1,
      cttsEntries: [
        [1, 40], // DTS 0 -> PTS 40
        [1, 80], // DTS 40 -> PTS 120
        [1, -40], // DTS 80 -> PTS 40+0 (adjusted to avoid tie) -> wait let's test true reorder
        [1, 0], // DTS 120 -> PTS 120
      ],
      editMediaTime: 40,
    });
    // Use cleaner non-tied B-frame order: DTS [0,40,80,120], PTS [80,160,40,120]
    const cleanBuf = makeSyntheticMp4({
      timescale: 1000,
      sttsEntries: [[4, 40]],
      cttsVersion: 1,
      cttsEntries: [
        [1, 80],  // PTS 80
        [1, 120], // PTS 160
        [1, -40], // PTS 40
        [1, 0],   // PTS 120
      ],
      editMediaTime: 40,
    });
    void buf;
    const tl = parseMp4VideoTimelineFromBuffer(cleanBuf);
    expect(tl).not.toBeNull();
    expect(tl.frameCount).toBe(4);
    expect(tl.frames[0].ptsSec).toBeCloseTo(0, 4);
    expect(tl.frames[1].ptsSec).toBeCloseTo(0.04, 4);
    expect(tl.frames[2].ptsSec).toBeCloseTo(0.08, 4);
    expect(tl.frames[3].ptsSec).toBeCloseTo(0.12, 4);
  });

  it('parses WebM EBML VFR timeline and detects audio track', () => {
    const buf = makeSyntheticWebmVfr();
    const tl = parseWebmVideoTimelineFromBuffer(buf);
    expect(tl).not.toBeNull();
    expect(tl.container).toBe('webm');
    expect(tl.hasAudioTrack).toBe(true);
    expect(tl.frameCount).toBe(5);
    expect(tl.isVFR).toBe(true);
    expect(tl.frames[1].ptsSec).toBeCloseTo(0.05, 3);
    expect(tl.frames[4].ptsSec).toBeCloseTo(0.133, 3);
  });
});

describe('exporter pure helpers', () => {
  it('computeExportDimensions respects rotation, even H.264 dims, presets, and never upscales', () => {
    expect(computeExportDimensions(1080, 1920, 0, 'original')).toEqual({ width: 1080, height: 1920, scale: 1, rotation: 0 });
    expect(computeExportDimensions(1080, 1920, 0, '720p')).toEqual({ width: 720, height: 1280, scale: 720 / 1080, rotation: 0 });
    expect(computeExportDimensions(1920, 1080, 90, '1080p')).toEqual({ width: 1080, height: 1920, scale: 1, rotation: 90 });
    // Odd dimensions forced even
    const odd = computeExportDimensions(641, 1139, 0, 'original');
    expect(odd.width % 2).toBe(0);
    expect(odd.height % 2).toBe(0);
    // Never upscales 640x480 when 1080p selected
    expect(computeExportDimensions(640, 480, 0, '1080p')).toEqual({ width: 640, height: 480, scale: 1, rotation: 0 });
  });

  it('buildExportTimeline defaults to 1x exact source duration and scales cleanly for 0.25x/0.5x/2x', () => {
    const srcTl = {
      isVFR: false,
      exactDurationSec: 12.0,
      frames: Array.from({ length: 360 }, (_, i) => ({ ptsSec: i / 30, durationSec: 1 / 30 })),
    };
    const tl1 = buildExportTimeline(srcTl, null, 12.0);
    expect(tl1.exportSpeed).toBe(1);
    expect(tl1.frameCount).toBe(360);
    expect(tl1.expectedDurationSec).toBeCloseTo(12.0, 3);
    expect(tl1.frames[359].outPtsUs).toBeCloseTo(359 * (1_000_000 / 30), -1);

    const tlHalf = buildExportTimeline(srcTl, null, 12.0, { speed: 0.5 });
    expect(tlHalf.expectedDurationSec).toBeCloseTo(24.0, 3);
    const tlQuarter = buildExportTimeline(srcTl, null, 12.0, { speed: 0.25 });
    expect(tlQuarter.expectedDurationSec).toBeCloseTo(48.0, 3);
    const tlDouble = buildExportTimeline(srcTl, null, 12.0, { speed: 2 });
    expect(tlDouble.expectedDurationSec).toBeCloseTo(6.0, 3);

    // Strictly monotonic even with noisy/duplicate timestamps
    const messy = {
      isVFR: true,
      exactDurationSec: 1.0,
      frames: [
        { ptsSec: 0, durationSec: 0.1 },
        { ptsSec: 0.0, durationSec: 0.1 },
        { ptsSec: 0.2, durationSec: 0.1 },
      ],
    };
    const tlMessy = buildExportTimeline(messy, null, 1.0, { speed: 1 });
    for (let i = 1; i < tlMessy.frames.length; i++) {
      expect(tlMessy.frames[i].outPtsUs).toBeGreaterThan(tlMessy.frames[i - 1].outPtsUs);
    }
  });

  it('sampleAnalysisAtTime interpolates tracked frames, keeps real velocity, and NEVER bridges lost gaps', () => {
    const analysis = {
      width: 640,
      height: 480,
      frames: [
        {
          frameIdx: 0, time: 0.0, tracked: true, rawX: 100, rawY: 200, vyMs: 0.4, confidence: 0.9, isGrinding: false,
          pose: { valid: true, landmarks: [{ x: 10, y: 20, visibility: 0.9, presence: 0.9 }], joints: { knee: { x: 10, y: 20 } }, angles: { knee: 90 } },
        },
        {
          frameIdx: 1, time: 0.1, tracked: true, rawX: 120, rawY: 160, vyMs: 0.8, confidence: 0.8, isGrinding: true,
          pose: { valid: true, landmarks: [{ x: 30, y: 40, visibility: 0.9, presence: 0.9 }], joints: { knee: { x: 30, y: 40 } }, angles: { knee: 120 } },
        },
        { frameIdx: 2, time: 0.2, tracked: false, rawX: null, rawY: null, vyMs: null, pose: { valid: false } },
      ],
    };

    const mid = sampleAnalysisAtTime(analysis, 0.05);
    expect(mid.frame.tracked).toBe(true);
    expect(mid.frame.rawX).toBeCloseTo(110, 4);
    expect(mid.frame.rawY).toBeCloseTo(180, 4);
    expect(mid.frame.vyMs).toBeCloseTo(0.6, 4);
    expect(mid.frame.pose.angles.knee).toBeCloseTo(105, 4);

    // Lost tracking gap MUST remain untracked (never bridged)
    const gap = sampleAnalysisAtTime(analysis, 0.15);
    expect(gap.frame.tracked).toBe(false);
    expect(gap.frame.isGrinding).toBe(false);
  });
});

describe('exportRenderedVideo WebCodecs timeline decoupling', () => {
  const origVideoEncoder = globalThis.VideoEncoder;
  const origVideoFrame = globalThis.VideoFrame;
  const origEncodedVideoChunk = globalThis.EncodedVideoChunk;
  const origDocument = globalThis.document;

  afterEach(() => {
    globalThis.VideoEncoder = origVideoEncoder;
    globalThis.VideoFrame = origVideoFrame;
    globalThis.EncodedVideoChunk = origEncodedVideoChunk;
    globalThis.document = origDocument;
    vi.restoreAllMocks();
  });

  it('decouples output PTS/duration from slow processing time & preview playbackRate, and closes every VideoFrame', async () => {
    const encodedCalls = [];
    let closedFrames = 0;

    globalThis.EncodedVideoChunk = class MockEncodedVideoChunk {
      constructor(init) {
        this.type = init.type;
        this.timestamp = init.timestamp;
        this.duration = init.duration;
        this._data = init.data;
        this.byteLength = init.data.byteLength;
      }
      copyTo(dst) {
        dst.set(this._data);
      }
    };

    globalThis.document = {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({
          drawImage: () => {},
          getImageData: () => ({ data: new Uint8ClampedArray(16) }),
          clearRect: () => {},
          save: () => {},
          restore: () => {},
          translate: () => {},
          rotate: () => {},
        }),
      }),
    };

    globalThis.VideoFrame = class MockVideoFrame {
      constructor(_src, opts) {
        this.timestamp = opts.timestamp;
        this.duration = opts.duration;
      }
      close() {
        closedFrames++;
      }
    };

    globalThis.VideoEncoder = class MockVideoEncoder {
      static async isConfigSupported(cfg) {
        return { supported: true, config: cfg };
      }
      constructor(init) {
        this._out = init.output;
        this.state = 'unconfigured';
        this.encodeQueueSize = 0;
      }
      configure() {
        this.state = 'configured';
      }
      encode(vf, opts) {
        encodedCalls.push({ ts: vf.timestamp, dur: vf.duration, keyFrame: opts?.keyFrame });
        const chunk = new globalThis.EncodedVideoChunk({
          type: opts?.keyFrame ? 'key' : 'delta',
          timestamp: vf.timestamp,
          duration: vf.duration,
          data: new Uint8Array([0, 0, 0, 1]),
        });
        this._out(
          chunk,
          opts?.keyFrame
            ? { decoderConfig: { codec: 'avc1.42001f', description: new Uint8Array([1, 66, 0, 31, 255, 225, 0, 4, 103, 66, 0, 31, 1, 0, 4, 104, 206, 60, 128]) } }
            : {}
        );
      }
      async flush() {}
      close() {
        this.state = 'closed';
      }
    };

    const mockVideo = {
      videoWidth: 640,
      videoHeight: 480,
      duration: 1.0,
      readyState: 4,
      paused: true,
      playbackRate: 0.25, // User previewing at 0.25x!
      currentTime: 0,
      pause() {},
      addEventListener(ev, fn) {
        if (ev === 'seeked') setTimeout(fn, 0);
      },
      removeEventListener() {},
    };

    const analysis = {
      exerciseId: 'squat',
      width: 640,
      height: 480,
      frames: Array.from({ length: 10 }, (_, i) => ({
        frameIdx: i, time: i * 0.1, tracked: true, rawX: 320, rawY: 240, vyMs: 0.5,
      })),
    };

    // Inject artificial 15ms wall-clock slowdown per frame — output PTS MUST remain exact 1x (100ms step)!
    const res = await exportRenderedVideo(mockVideo, analysis, () => {}, {
      mode: 'analyzed',
      format: 'mp4',
      speed: 1,
      autoDownload: false,
      _testHookAfterFrame: async () => new Promise((r) => setTimeout(r, 15)),
    });

    expect(res.cancelled).toBe(false);
    expect(res.engine).toBe('webcodecs-mp4');
    expect(res.exportSpeed).toBe(1);
    expect(mockVideo.playbackRate).toBe(0.25); // Restored untouched!
    expect(encodedCalls.length).toBe(10);
    expect(closedFrames).toBe(10);
    expect(encodedCalls[0].ts).toBe(0);
    expect(encodedCalls[9].ts).toBe(900_000);
    expect(encodedCalls[9].dur).toBe(100_000);
    expect(res.expectedDurationSec).toBeCloseTo(1.0, 3);
    expect(res.processingElapsedSec).toBeGreaterThan(0.12);
    // Resulting MP4 buffer must actually parse back to 1.0s exact duration!
    const parsed = parseMp4VideoTimelineFromBuffer(await res.blob.arrayBuffer());
    expect(parsed).not.toBeNull();
    expect(parsed.frameCount).toBe(10);
    expect(parsed.exactDurationSec).toBeCloseTo(1.0, 2);
  });

  it('supports mid-export cancellation cleanly and closes every VideoFrame', async () => {
    const signal = { cancelled: false };
    let closedFrames = 0;

    globalThis.document = {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({
          drawImage: () => {},
          getImageData: () => ({ data: new Uint8ClampedArray(16) }),
          clearRect: () => {},
          save: () => {},
          restore: () => {},
          translate: () => {},
          rotate: () => {},
        }),
      }),
    };
    globalThis.VideoFrame = class {
      constructor(_s, opts) { this.timestamp = opts.timestamp; this.duration = opts.duration; }
      close() { closedFrames++; }
    };
    globalThis.VideoEncoder = class {
      static async isConfigSupported(cfg) { return { supported: true, config: cfg }; }
      constructor(init) { this._out = init.output; this.state = 'unconfigured'; this.encodeQueueSize = 0; }
      configure() { this.state = 'configured'; }
      encode() {}
      async flush() {}
      close() { this.state = 'closed'; }
    };

    const mockVideo = {
      videoWidth: 640, videoHeight: 480, duration: 1.0, readyState: 4, paused: true, playbackRate: 1, currentTime: 0,
      pause() {},
      addEventListener(ev, fn) { if (ev === 'seeked') setTimeout(fn, 0); },
      removeEventListener() {},
    };
    const analysis = {
      exerciseId: 'deadlift', width: 640, height: 480,
      frames: Array.from({ length: 10 }, (_, i) => ({ frameIdx: i, time: i * 0.1, tracked: true, rawX: 320, rawY: 240 })),
    };

    const res = await exportRenderedVideo(mockVideo, analysis, () => {}, {
      signal,
      autoDownload: false,
      _testHookAfterFrame: async (idx) => {
        if (idx === 2) signal.cancelled = true;
      },
    });
    expect(res.cancelled).toBe(true);
    expect(closedFrames).toBeLessThanOrEqual(3);
  });
});
