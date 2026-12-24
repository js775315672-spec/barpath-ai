/**
 * Google MediaPipe Pose Landmarker Engine (33 body landmarks).
 * Audit-compliant rules (D01-D03, T10, T12, T29):
 * - NEVER mutates raw pose.angles in place during smoothing.
 * - Strictly separates poseStatus: disabled / model_unavailable / skipped / valid / not_detected.
 * - Does NOT silently substitute ankle for midFoot when heel or foot is occluded.
 */

import { PoseLandmarker } from '@mediapipe/tasks-vision';
import { computeMean, savitzkyGolaySmooth } from './signal.js';

export const POSE_CONNECTIONS = [
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
  [11, 23], [12, 24], [23, 24],
  [23, 25], [25, 27], [24, 26], [26, 28],
  [27, 29], [29, 31], [27, 31], [28, 30], [30, 32], [28, 32],
  [15, 19], [16, 20],
];

const LM = {
  L_SHOULDER: 11, R_SHOULDER: 12,
  L_ELBOW: 13, R_ELBOW: 14,
  L_WRIST: 15, R_WRIST: 16,
  L_INDEX: 19, R_INDEX: 20,
  L_HIP: 23, R_HIP: 24,
  L_KNEE: 25, R_KNEE: 26,
  L_ANKLE: 27, R_ANKLE: 28,
  L_HEEL: 29, R_HEEL: 30,
  L_FOOT: 31, R_FOOT: 32,
};

const VIS_THRESH = 0.5;

function angleDeg(a, b, c) {
  if (!a || !b || !c) return null;
  if (
    (a.visibility !== undefined && a.visibility < VIS_THRESH) ||
    (b.visibility !== undefined && b.visibility < VIS_THRESH) ||
    (c.visibility !== undefined && c.visibility < VIS_THRESH)
  ) {
    return null;
  }
  const abx = a.x - b.x;
  const aby = a.y - b.y;
  const cbx = c.x - b.x;
  const cby = c.y - b.y;
  const magA = Math.hypot(abx, aby);
  const magC = Math.hypot(cbx, cby);
  if (magA < 1e-5 || magC < 1e-5) return null;
  const cos = Math.max(-1, Math.min(1, (abx * cbx + aby * cby) / (magA * magC)));
  return (Math.acos(cos) * 180) / Math.PI;
}

function angleFromVerticalDeg(top, bottom) {
  if (!top || !bottom) return null;
  if (
    (top.visibility !== undefined && top.visibility < VIS_THRESH) ||
    (bottom.visibility !== undefined && bottom.visibility < VIS_THRESH)
  ) {
    return null;
  }
  const dx = top.x - bottom.x;
  const dy = bottom.y - top.y;
  if (Math.hypot(dx, dy) < 1e-5) return null;
  return (Math.atan2(Math.abs(dx), Math.max(1e-5, Math.abs(dy))) * 180) / Math.PI;
}

export function extractJointMetrics(landmarks, width = 1, height = 1, sideMode = 'auto') {
  if (!landmarks || landmarks.length < 33) {
    return { valid: false, poseStatus: 'not_detected', side: null, confidence: 0, joints: null, angles: null };
  }

  const pts = landmarks.map((l) => ({
    x: l.x * width,
    y: l.y * height,
    z: l.z ?? 0,
    visibility: l.visibility ?? 1,
  }));

  const leftIds = [LM.L_SHOULDER, LM.L_ELBOW, LM.L_WRIST, LM.L_HIP, LM.L_KNEE, LM.L_ANKLE];
  const rightIds = [LM.R_SHOULDER, LM.R_ELBOW, LM.R_WRIST, LM.R_HIP, LM.R_KNEE, LM.R_ANKLE];
  const leftVis = leftIds.reduce((s, id) => s + pts[id].visibility, 0) / leftIds.length;
  const rightVis = rightIds.reduce((s, id) => s + pts[id].visibility, 0) / rightIds.length;

  let side = 'left';
  if (sideMode === 'right') side = 'right';
  else if (sideMode === 'left') side = 'left';
  else side = rightVis > leftVis ? 'right' : 'left';

  const pick = (l, r) => (side === 'right' ? pts[r] : pts[l]);
  const shoulder = pick(LM.L_SHOULDER, LM.R_SHOULDER);
  const elbow = pick(LM.L_ELBOW, LM.R_ELBOW);
  const wrist = pick(LM.L_WRIST, LM.R_WRIST);
  const index = pick(LM.L_INDEX, LM.R_INDEX);
  const hip = pick(LM.L_HIP, LM.R_HIP);
  const knee = pick(LM.L_KNEE, LM.R_KNEE);
  const ankle = pick(LM.L_ANKLE, LM.R_ANKLE);
  const heel = pick(LM.L_HEEL, LM.R_HEEL);
  const foot = pick(LM.L_FOOT, LM.R_FOOT);

  // D03: Strictly do NOT substitute ankle for midFoot when heel/toe visibility is low
  const midFoot = heel.visibility >= VIS_THRESH && foot.visibility >= VIS_THRESH
    ? { x: (heel.x + foot.x) / 2, y: (heel.y + foot.y) / 2, visibility: Math.min(heel.visibility, foot.visibility) }
    : null;

  const lKnee = angleDeg(pts[LM.L_HIP], pts[LM.L_KNEE], pts[LM.L_ANKLE]);
  const rKnee = angleDeg(pts[LM.R_HIP], pts[LM.R_KNEE], pts[LM.R_ANKLE]);
  const lHip = angleDeg(pts[LM.L_SHOULDER], pts[LM.L_HIP], pts[LM.L_KNEE]);
  const rHip = angleDeg(pts[LM.R_SHOULDER], pts[LM.R_HIP], pts[LM.R_KNEE]);
  const lShoulder = angleDeg(pts[LM.L_ELBOW], pts[LM.L_SHOULDER], pts[LM.L_HIP]);
  const rShoulder = angleDeg(pts[LM.R_ELBOW], pts[LM.R_SHOULDER], pts[LM.R_HIP]);

  const pelvisTiltPx = pts[LM.L_HIP].visibility >= VIS_THRESH && pts[LM.R_HIP].visibility >= VIS_THRESH
    ? pts[LM.L_HIP].y - pts[LM.R_HIP].y
    : null;

  const angles = {
    shoulder: angleDeg(elbow, shoulder, hip),
    elbow: angleDeg(shoulder, elbow, wrist),
    wristAlign: angleDeg(elbow, wrist, index),
    trunkLean: angleFromVerticalDeg(shoulder, hip),
    hip: angleDeg(shoulder, hip, knee),
    knee: angleDeg(hip, knee, ankle),
    shinInclination: angleFromVerticalDeg(knee, ankle),
    ankle: angleDeg(knee, ankle, foot),
    pelvisTiltPx,
    kneeAsymmetry: lKnee !== null && rKnee !== null ? Math.abs(lKnee - rKnee) : null,
    hipAsymmetry: lHip !== null && rHip !== null ? Math.abs(lHip - rHip) : null,
    shoulderAsymmetry: lShoulder !== null && rShoulder !== null ? Math.abs(lShoulder - rShoulder) : null,
  };

  const conf = side === 'right' ? rightVis : leftVis;
  const isValid = conf >= VIS_THRESH;

  return {
    valid: isValid,
    poseStatus: isValid ? 'valid' : 'not_detected',
    side,
    confidence: conf,
    landmarks: pts,
    joints: {
      shoulder: shoulder.visibility >= VIS_THRESH ? shoulder : null,
      elbow: elbow.visibility >= VIS_THRESH ? elbow : null,
      wrist: wrist.visibility >= VIS_THRESH ? wrist : null,
      hip: hip.visibility >= VIS_THRESH ? hip : null,
      knee: knee.visibility >= VIS_THRESH ? knee : null,
      ankle: ankle.visibility >= VIS_THRESH ? ankle : null,
      heel: heel.visibility >= VIS_THRESH ? heel : null,
      foot: foot.visibility >= VIS_THRESH ? foot : null,
      midFoot,
    },
    angles,
  };
}

/**
 * D01 / T12: Computes smoothed joint angles WITHOUT mutating caller's raw pose.angles!
 * Reads strictly from compacted observed valid pose frames so strided inference stays smooth.
 * Returns a new array of smoothed angle objects aligned to frames[].
 */
export function smoothPoseAngles(frames) {
  const keys = ['shoulder', 'elbow', 'trunkLean', 'hip', 'knee', 'shinInclination', 'ankle'];
  const smoothedByFrame = frames.map((f) => (f?.pose?.angles ? { ...f.pose.angles } : null));

  // Compact indices where pose is valid so stride-2 frames are smoothed cleanly
  const validIndices = [];
  for (let i = 0; i < frames.length; i++) {
    if (frames[i]?.pose?.valid && frames[i]?.pose?.angles) {
      validIndices.push(i);
    }
  }

  if (validIndices.length === 0) return smoothedByFrame;

  for (const key of keys) {
    const compacted = validIndices.map((idx) => frames[idx].pose.rawAngles?.[key] ?? frames[idx].pose.angles[key] ?? null);
    const sm = savitzkyGolaySmooth(compacted, 5);
    for (let k = 0; k < validIndices.length; k++) {
      const fi = validIndices[k];
      if (smoothedByFrame[fi]) {
        smoothedByFrame[fi][key] = sm[k];
      }
    }
  }

  return smoothedByFrame;
}

function resolvePoseStatus(frame) {
  const p = frame?.pose;
  if (!p) return 'disabled';
  if (p.poseStatus) return p.poseStatus;
  if (p.valid) return 'valid';
  // Backward-compatibility: empty pose without landmarks & 0 confidence => disabled (T29)
  if (!p.landmarks && (!p.confidence || p.confidence === 0)) return 'disabled';
  return 'not_detected';
}

export function summarizePoseMetrics(frames) {
  const collect = (key) => frames
    .map((f) => (f?.smoothedAngles ?? f?.pose?.angles)?.[key])
    .filter((v) => typeof v === 'number' && Number.isFinite(v));

  const minMax = (arr) => (arr.length === 0 ? { min: null, max: null, rom: null } : {
    min: Math.min(...arr),
    max: Math.max(...arr),
    rom: Math.max(...arr) - Math.min(...arr),
  });

  const knee = minMax(collect('knee'));
  const hip = minMax(collect('hip'));
  const trunk = minMax(collect('trunkLean'));
  const elbow = minMax(collect('elbow'));
  const shoulder = minMax(collect('shoulder'));
  const ankle = minMax(collect('ankle'));

  let poseValidCount = 0;
  let poseSkippedCount = 0;
  let poseDisabledCount = 0;
  let poseUnavailableCount = 0;
  let poseFailureCount = 0;

  for (const f of frames) {
    const st = resolvePoseStatus(f);
    if (st === 'valid') poseValidCount++;
    else if (st === 'skipped') poseSkippedCount++;
    else if (st === 'disabled') poseDisabledCount++;
    else if (st === 'model_unavailable') poseUnavailableCount++;
    else poseFailureCount++;
  }

  const poseAttemptedCount = poseValidCount + poseFailureCount;

  return {
    poseValidCount,
    poseAttemptedCount,
    poseSkippedCount,
    poseDisabledCount,
    poseUnavailableCount,
    poseFailureCount,
    minKneeDeg: knee.min,
    maxKneeDeg: knee.max,
    kneeRomDeg: knee.rom,
    minHipDeg: hip.min,
    maxHipDeg: hip.max,
    hipRomDeg: hip.rom,
    minTrunkLeanDeg: trunk.min,
    maxTrunkLeanDeg: trunk.max,
    trunkRomDeg: trunk.rom,
    minElbowDeg: elbow.min,
    maxElbowDeg: elbow.max,
    elbowRomDeg: elbow.rom,
    minShoulderDeg: shoulder.min,
    maxShoulderDeg: shoulder.max,
    minAnkleDeg: ankle.min,
    maxAnkleDeg: ankle.max,
    avgKneeAsymmetryDeg: computeMean(collect('kneeAsymmetry')),
    avgHipAsymmetryDeg: computeMean(collect('hipAsymmetry')),
    avgShoulderAsymmetryDeg: computeMean(collect('shoulderAsymmetry')),
  };
}

export function computeManualAngle(p1, vertex, p2) {
  if (!p1 || !vertex || !p2) return null;
  return angleDeg(p1, vertex, p2);
}

const CHUNK_BASE = './mediapipe-chunks';
const SUPPORTED_MP_VERSION = '0.10.35';

/**
 * Standard minimal WebAssembly SIMD validation probe.
 */
async function detectWasmSimd() {
  try {
    const simdProbe = new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
    ]);
    return await WebAssembly.validate(simdProbe);
  } catch {
    return false;
  }
}

async function sha256Hex(buffer) {
  if (typeof crypto === 'undefined' || !crypto.subtle) return null;
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function evictFromCaches(url) {
  if (typeof caches === 'undefined') return;
  try {
    const keys = await caches.keys();
    for (const k of keys) {
      if (k.startsWith('barpath-ai-')) {
        const cache = await caches.open(k);
        await cache.delete(url);
      }
    }
  } catch {
    // ignore
  }
}

async function fetchVerifiedChunk(url, expectedBytes, expectedSha256) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`파일 요청 실패 (${res.status}): ${url}`);
  }
  const buf = await res.arrayBuffer();
  if (Number.isFinite(expectedBytes) && buf.byteLength !== expectedBytes) {
    await evictFromCaches(url);
    throw new Error(`파일 크기 불일치 (${buf.byteLength} / ${expectedBytes} bytes): ${url}`);
  }
  if (expectedSha256) {
    const actualHash = await sha256Hex(buf);
    if (actualHash && actualHash !== expectedSha256) {
      await evictFromCaches(url);
      throw new Error(`SHA-256 무결성 불일치: ${url}`);
    }
  }
  return new Uint8Array(buf);
}

export async function reassembleVerifiedAsset(entry, baseUrl = CHUNK_BASE) {
  if (!entry || !Array.isArray(entry.parts) || entry.parts.length === 0) {
    throw new Error('유효하지 않은 MediaPipe 매니페스트 항목');
  }
  const chunks = [];
  let total = 0;
  for (const part of entry.parts) {
    const url = `${baseUrl}/${part.file}`;
    const bytes = await fetchVerifiedChunk(url, part.bytes, part.sha256);
    chunks.push(bytes);
    total += bytes.byteLength;
  }
  if (Number.isFinite(entry.totalBytes) && total !== entry.totalBytes) {
    throw new Error(`재조립 크기 불일치 (${total} / ${entry.totalBytes} bytes)`);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  if (entry.sha256) {
    const fullHash = await sha256Hex(merged.buffer);
    if (fullHash && fullHash !== entry.sha256) {
      throw new Error(`재조립 바이너리 SHA-256 불일치 (${entry.sha256.slice(0, 8)}...)`);
    }
  }
  return merged;
}

export class PoseAIEngine {
  constructor() {
    this.landmarker = null;
    this.available = false;
    this.delegate = null;
    this.simdMode = null;
    this.modelVersion = null;
    this.integrityOk = false;
    this.statusCode = 'idle'; // 'idle' | 'loading' | 'ready' | 'failed'
    this.statusLabelKo = '관절 AI 대기';
    this.error = null;
    this.loading = false;
    this._wasmBlobUrl = null;
  }

  getStatusInfo() {
    return {
      statusCode: this.statusCode,
      statusLabelKo: this.statusLabelKo,
      available: this.available,
      delegate: this.delegate,
      simdMode: this.simdMode,
      modelVersion: this.modelVersion,
      integrityOk: this.integrityOk,
      error: this.error,
    };
  }

  async _loadFromChunks(useSimd, onStatus) {
    onStatus?.('관절 AI 매니페스트 확인 중…');
    const manRes = await fetch(`${CHUNK_BASE}/manifest.json`, { cache: 'no-cache' });
    if (!manRes.ok) {
      throw new Error(`manifest.json 로드 실패 (${manRes.status})`);
    }
    const manifest = await manRes.json();
    if (!manifest?.assets) {
      throw new Error('manifest.json 형식이 올바르지 않습니다.');
    }
    if (manifest.packageVersion !== SUPPORTED_MP_VERSION) {
      throw new Error(`MediaPipe 버전 불일치 (번들 ${manifest.packageVersion} / 앱 ${SUPPORTED_MP_VERSION})`);
    }
    this.modelVersion = manifest.packageVersion;

    const jsKey = useSimd ? 'vision_wasm_internal.js' : 'vision_wasm_nosimd_internal.js';
    const wasmKey = useSimd ? 'vision_wasm_internal.wasm' : 'vision_wasm_nosimd_internal.wasm';
    const modelKey = 'pose_landmarker_lite.task';
    const modeLabel = useSimd ? 'SIMD' : 'non-SIMD';

    // Verify loader JS integrity (small ~315KB file loaded directly via URL)
    onStatus?.(`관절 AI 로더(${modeLabel}) 무결성 검증 중…`);
    await reassembleVerifiedAsset(manifest.assets[jsKey], CHUNK_BASE);

    // Reassemble & verify WASM chunks (each <= 2MB)
    onStatus?.(`WASM(${modeLabel}) 분할 파일 검증·재조립 중…`);
    const wasmBytes = await reassembleVerifiedAsset(manifest.assets[wasmKey], CHUNK_BASE);

    // Reassemble & verify model chunks (each <= 2MB)
    onStatus?.('관절 모델 검증·재조립 중…');
    const modelBytes = await reassembleVerifiedAsset(manifest.assets[modelKey], CHUNK_BASE);

    this.integrityOk = true;
    if (this._wasmBlobUrl) {
      URL.revokeObjectURL(this._wasmBlobUrl);
      this._wasmBlobUrl = null;
    }
    const wasmBlob = new Blob([wasmBytes], { type: 'application/wasm' });
    this._wasmBlobUrl = URL.createObjectURL(wasmBlob);

    return {
      vision: {
        wasmLoaderPath: `${CHUNK_BASE}/${jsKey}`,
        wasmBinaryPath: this._wasmBlobUrl,
      },
      modelBytes,
      simdMode: modeLabel,
    };
  }

  async init(onStatus = null) {
    if (this.available && this.landmarker) return true;
    if (this.loading) return false;
    this.loading = true;
    this.error = null;
    this.integrityOk = false;
    this.statusCode = 'loading';
    this.statusLabelKo = '관절 AI 로딩 중…';

    const hasSimd = await detectWasmSimd();
    const simdCandidates = hasSimd ? [true, false] : [false];

    try {
      for (const useSimd of simdCandidates) {
        try {
          const { vision, modelBytes, simdMode } = await this._loadFromChunks(useSimd, onStatus);
          for (const delegate of ['GPU', 'CPU']) {
            try {
              onStatus?.(`관절 AI 초기화 중 (${delegate} · ${simdMode})…`);
              this.landmarker = await PoseLandmarker.createFromOptions(vision, {
                baseOptions: {
                  modelAssetBuffer: modelBytes,
                  delegate,
                },
                runningMode: 'IMAGE',
                numPoses: 1,
                minPoseDetectionConfidence: 0.45,
                minPosePresenceConfidence: 0.45,
                minTrackingConfidence: 0.45,
              });
              this.delegate = delegate;
              this.simdMode = simdMode;
              this.available = true;
              this.loading = false;
              this.statusCode = 'ready';
              this.statusLabelKo = `활성 (${delegate} · ${simdMode})`;
              return true;
            } catch (err) {
              this.error = err?.message || String(err);
            }
          }
        } catch (err) {
          this.error = err?.message || String(err);
        }
      }

      // If chunk load somehow isn't present in a bare test environment, leave unavailable honestly
      this.available = false;
      this.loading = false;
      this.statusCode = 'failed';
      this.statusLabelKo = `초기화 실패 (${this.error ? this.error.slice(0, 32) : '알 수 없음'})`;
      return false;
    } catch (err) {
      this.error = err?.message || String(err);
      this.available = false;
      this.loading = false;
      this.statusCode = 'failed';
      this.statusLabelKo = `초기화 실패 (${this.error.slice(0, 32)})`;
      return false;
    }
  }

  detect(canvas, width, height, sideMode = 'auto') {
    if (!this.available || !this.landmarker) {
      return { valid: false, poseStatus: 'model_unavailable', side: null, confidence: 0, joints: null, angles: null, landmarks: null };
    }
    try {
      const result = this.landmarker.detect(canvas);
      const lms = result?.landmarks?.[0];
      if (!lms) {
        return { valid: false, poseStatus: 'not_detected', side: null, confidence: 0, joints: null, angles: null, landmarks: null };
      }
      return extractJointMetrics(lms, width, height, sideMode);
    } catch {
      return { valid: false, poseStatus: 'not_detected', side: null, confidence: 0, joints: null, angles: null, landmarks: null };
    }
  }

  dispose() {
    try {
      this.landmarker?.close();
    } catch {
      // ignore
    }
    if (this._wasmBlobUrl) {
      URL.revokeObjectURL(this._wasmBlobUrl);
      this._wasmBlobUrl = null;
    }
    this.landmarker = null;
    this.available = false;
    this.statusCode = 'idle';
    this.statusLabelKo = '관절 AI 대기';
  }
}
