/**
 * Video Input, Rotation, Trim, Camera Capture & Deterministic Analysis Loop Engine.
 */

import { BackgroundStabilizer } from './calibration.js';
import { FocusBarbellTracker } from './focusTracker.js';
import { ZNCCTracker, extractGrayscale, extractGrayscaleROI, summarizeTrackerDiagnostics } from './tracker.js';
import { decodeMp4SequentialFrames } from './mp4Demuxer.js';

function createBarbellTracker(engineName, opts) {
  const name = engineName === 'zncc_v7' ? 'zncc_v7' : (engineName === 'multi' ? 'multi' : 'focus');
  if (name === 'zncc_v7') {
    return new ZNCCTracker({
      patchRadius: opts.patchRadius,
      searchRadius: opts.searchRadius,
      confidenceThreshold: opts.confidenceThreshold,
      reacquireThreshold: Math.min(0.75, opts.confidenceThreshold + 0.1),
      horizontalCorridorRatio: opts.horizontalCorridorRatio,
      plateRadiusHint: opts.plateRadiusHint,
      hybridMode: opts.hybridMode,
    });
  }
  return new FocusBarbellTracker({
    mode: name === 'multi' ? 'multi' : 'focus',
    plateRadiusHint: opts.plateRadiusHint,
    horizontalCorridorRatio: opts.horizontalCorridorRatio,
    confidenceThreshold: opts.confidenceThreshold,
  });
}

function resolveBarState(res) {
  if (res?.barState) return res.barState;
  if (res?.tracked) return res.status === 'reacquired' ? 'REACQUIRED' : 'TRACKED';
  return res?.status === 'occluded' ? 'OCCLUDED' : 'LOST';
}

/**
 * Computes rotated canvas dimensions for 0, 90, 180, 270 degree rotation.
 */
export function getRotatedDimensions(videoW, videoH, rotationDeg = 0) {
  const norm = ((rotationDeg % 360) + 360) % 360;
  if (norm === 90 || norm === 270) {
    return { width: videoH, height: videoW, rotation: norm };
  }
  return { width: videoW, height: videoH, rotation: norm };
}

/**
 * Draws a video frame onto ctx with exact rotation compensation.
 */
export function drawVideoFrameRotated(ctx, video, width, height, rotationDeg = 0) {
  const norm = ((rotationDeg % 360) + 360) % 360;
  ctx.save();
  ctx.clearRect(0, 0, width, height);
  ctx.translate(width / 2, height / 2);
  ctx.rotate((norm * Math.PI) / 180);
  if (norm === 90 || norm === 270) {
    ctx.drawImage(video, -height / 2, -width / 2, height, width);
  } else {
    ctx.drawImage(video, -width / 2, -height / 2, width, height);
  }
  ctx.restore();
}

/**
 * Computes a normalized 32x32 grayscale luminance signature for orientation cross-checks.
 */
export function computeFrameSignature32(ctx, sourceObj, rotDeg = 0) {
  if (!ctx || !sourceObj) return null;
  try {
    drawVideoFrameRotated(ctx, sourceObj, 32, 32, rotDeg);
    const img = ctx.getImageData(0, 0, 32, 32);
    const d = img?.data;
    if (!d || d.length < 32 * 32 * 4) return null;
    const n = 32 * 32;
    const sig = new Float32Array(n);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const lum = 0.299 * d[o] + 0.587 * d[o + 1] + 0.114 * d[o + 2];
      sig[i] = lum;
      sum += lum;
    }
    const mean = sum / n;
    let sq = 0;
    for (let i = 0; i < n; i++) {
      const v = sig[i] - mean;
      sig[i] = v;
      sq += v * v;
    }
    const std = Math.sqrt(sq / n);
    if (!Number.isFinite(std) || std < 1.5) return null;
    const inv = 1 / Math.sqrt(sq);
    for (let i = 0; i < n; i++) sig[i] *= inv;
    return sig;
  } catch {
    return null;
  }
}

/**
 * Dot-product Pearson correlation between two normalized 32x32 signatures.
 */
export function correlateSignatures(sigA, sigB) {
  if (!sigA || !sigB || sigA.length !== sigB.length || sigA.length === 0) return 0;
  let dot = 0;
  for (let i = 0; i < sigA.length; i++) dot += sigA[i] * sigB[i];
  return Number.isFinite(dot) ? dot : 0;
}

/**
 * Verifies WebCodecs VideoFrame orientation against a <video> 32x32 reference signature.
 * Tests initialRot first, then +180/+90/+270 if correlation < 0.78.
 */
export function resolveVerifiedWebCodecsRotation(vf, refSig, initialRot = 0, scratchCtx = null) {
  const normInit = ((Math.round(initialRot || 0) % 360) + 360) % 360;
  if (!vf || !refSig || !scratchCtx) {
    return { ok: true, rotation: normInit, corr: null, skipped: true };
  }
  const candidates = [
    normInit,
    (normInit + 180) % 360,
    (normInit + 90) % 360,
    (normInit + 270) % 360,
  ].filter((v, idx, arr) => arr.indexOf(v) === idx);

  let bestRot = normInit;
  let bestCorr = -1;
  for (const cand of candidates) {
    const sig = computeFrameSignature32(scratchCtx, vf, cand);
    const corr = correlateSignatures(sig, refSig);
    if (corr > bestCorr) {
      bestCorr = corr;
      bestRot = cand;
    }
    if (cand === normInit && corr >= 0.78) {
      return { ok: true, rotation: normInit, corr: Math.round(corr * 1000) / 1000, skipped: false };
    }
  }
  const rounded = Math.round(bestCorr * 1000) / 1000;
  if (bestCorr >= 0.78) {
    return { ok: true, rotation: bestRot, corr: rounded, skipped: false };
  }
  return { ok: false, rotation: normInit, corr: rounded, skipped: false };
}

/**
 * Creates a fresh isolated offscreen analysis canvas (never shared with display/overlay layers).
 */
export function createAnalysisCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(Number.isFinite(width) ? width : 1));
  canvas.height = Math.max(1, Math.round(Number.isFinite(height) ? height : 1));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  return { canvas, ctx };
}

/**
 * Returns true if the error is a browser Canvas SecurityError / cross-origin taint block.
 */
export function isCanvasTaintError(error) {
  if (!error) return false;
  if (error.name === 'SecurityError') return true;
  const msg = String(error.message || error);
  return /tainted|cross-origin|insecure/i.test(msg);
}

/**
 * Classifies video pixel readback errors into structured Korean diagnostics without hiding raw cause.
 */
export function classifyPixelAccessError(error, context = {}) {
  const sourceType = context.sourceType || 'unknown';
  const pageProtocol = context.pageProtocol !== undefined
    ? context.pageProtocol
    : (typeof window !== 'undefined' ? (window.location?.protocol || '') : '');
  const pageOrigin = context.pageOrigin !== undefined
    ? context.pageOrigin
    : (typeof window !== 'undefined' ? (window.origin || '') : '');
  const recoveryAttempted = Boolean(context.recoveryAttempted);
  const rawMessage = typeof error === 'string' ? error : (error?.message || String(error || ''));

  if (error === 'FRAME_NOT_READY' || error?.reason === 'FRAME_NOT_READY') {
    return {
      code: 'FRAME_NOT_READY',
      recoverable: true,
      retryAllowed: true,
      titleKo: '영상 프레임 디코딩 대기 중',
      messageKo: '현재 영상 프레임 디코딩이 아직 완료되지 않았습니다.',
      hintKo: '잠시 기다린 뒤 다시 분석을 시도하거나 재생 슬라이더를 이동해 프레임을 불러오세요.',
      rawMessage: rawMessage || 'FRAME_NOT_READY',
    };
  }

  if (pageProtocol === 'file:' || pageOrigin === 'null') {
    return {
      code: 'FILE_PROTOCOL_ORIGIN',
      recoverable: false,
      retryAllowed: false,
      titleKo: '로컬 파일 보안 제한 (file://)',
      messageKo: 'file:// 경로로 직접 연 페이지에서는 브라우저 보안 정책 때문에 영상 픽셀을 읽을 수 없습니다.',
      hintKo: 'HTTPS 웹 주소(GitHub Pages) 또는 로컬 HTTP 서버를 통해 앱을 연 뒤 다시 시도하세요.',
      rawMessage,
    };
  }

  if (isCanvasTaintError(error) && sourceType === 'remote_url') {
    return {
      code: 'CORS_TAINTED_REMOTE',
      recoverable: false,
      retryAllowed: false,
      titleKo: '외부 영상 CORS 접근 차단',
      messageKo: '외부 URL 영상 서버가 CORS(Access-Control-Allow-Origin) 픽셀 접근을 허용하지 않아 분석이 차단되었습니다.',
      hintKo: '외부 링크 대신 기기 갤러리에 저장된 로컬 MP4 영상을 직접 선택해 주세요.',
      rawMessage,
    };
  }

  if (isCanvasTaintError(error)) {
    return {
      code: 'CANVAS_TAINTED_LOCAL',
      recoverable: !recoveryAttempted,
      retryAllowed: false,
      titleKo: 'Canvas 픽셀 접근 보안 차단',
      messageKo: '브라우저·코덱 보안 제한으로 Canvas에서 영상 픽셀을 읽을 수 없습니다 (SecurityError).',
      hintKo: recoveryAttempted
        ? '메모리 복구 재시도 후에도 차단되었습니다. Chrome 브라우저에서 표준 MP4(H.264) 파일로 다시 선택해 주세요.'
        : '앱이 메모리 Blob으로 안전 복구를 시도합니다. 계속 실패하면 표준 MP4(H.264) 파일로 다시 선택해 주세요.',
      rawMessage,
    };
  }

  return {
    code: 'RUNTIME_READ_ERROR',
    recoverable: false,
    retryAllowed: true,
    titleKo: '영상 프레임 읽기 오류',
    messageKo: rawMessage ? `영상 픽셀 읽기 오류: ${rawMessage}` : '영상 프레임을 읽는 중 알 수 없는 오류가 발생했습니다.',
    hintKo: '영상을 다시 불러오거나 다른 형식(MP4 H.264)으로 변환 후 시도해 주세요.',
    rawMessage,
  };
}

/**
 * Creates a clean HTMLVideoElement configured BEFORE src assignment.
 * - Remote HTTP(S) URLs strictly set crossOrigin = 'anonymous' BEFORE src.
 * - Local File/Blob URLs leave crossOrigin unset so blob: never hits CORS negotiation quirks.
 */
export function prepareVideoElement(options = {}) {
  const { isRemoteUrl = false, src = null, preload = 'auto' } = options;
  const video = document.createElement('video');
  video.preload = preload;
  video.playsInline = true;
  video.muted = true;
  video.setAttribute?.('playsinline', '');
  video.setAttribute?.('webkit-playsinline', '');
  if (isRemoteUrl) {
    video.crossOrigin = 'anonymous';
  }
  if (src) {
    video.src = src;
  }
  return video;
}

/**
 * Detaches media source and releases mobile hardware decoders (MediaCodec).
 */
export function releaseVideoElement(video) {
  if (!video) return;
  try {
    video.pause?.();
  } catch {
    // ignore
  }
  video.onloadedmetadata = null;
  video.onerror = null;
  video.onseeked = null;
  try {
    if (typeof video.removeAttribute === 'function') {
      video.removeAttribute('src');
    } else {
      video.src = '';
    }
    video.load?.();
  } catch {
    // ignore
  }
}

/**
 * Waits until the video element has decoded current frame data (readyState >= 2 && videoWidth > 0).
 * Node unit-test mocks without readyState/videoWidth resolve immediately.
 */
export function waitForDecodedFrame(video, timeoutMs = 2500) {
  if (!video) return Promise.resolve({ ok: false, readyState: 0 });
  const hasReady = () => (video.readyState === undefined || video.readyState >= 2)
    && (video.videoWidth === undefined || (video.videoWidth > 0 && video.videoHeight > 0));
  if (hasReady()) {
    return Promise.resolve({ ok: true, readyState: video.readyState ?? 4 });
  }
  if (typeof video.addEventListener !== 'function') {
    return Promise.resolve({ ok: false, readyState: video.readyState ?? 0 });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeEventListener('loadeddata', onCheck);
      video.removeEventListener('canplay', onCheck);
      video.removeEventListener('seeked', onCheck);
      video.removeEventListener('error', onErr);
      resolve({ ok: ok && hasReady(), readyState: video.readyState ?? 0 });
    };
    const onCheck = () => {
      if (hasReady()) finish(true);
    };
    const onErr = () => finish(false);
    const timer = setTimeout(() => finish(hasReady()), timeoutMs);
    video.addEventListener('loadeddata', onCheck);
    video.addEventListener('canplay', onCheck);
    video.addEventListener('seeked', onCheck);
    video.addEventListener('error', onErr);
  });
}

/**
 * Seeks HTMLVideoElement safely and waits for frame decode.
 */
export function seekVideo(video, targetTimeSec, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : targetTimeSec;
    const clamped = Math.max(0, Math.min(dur, targetTimeSec));
    if (Math.abs((video.currentTime || 0) - clamped) < 0.002 && (video.readyState === undefined || video.readyState >= 2)) {
      resolve({ ok: true, timedOut: false, actualTime: Number.isFinite(video.currentTime) ? video.currentTime : clamped });
      return;
    }
    let done = false;
    const finish = async (timedOut) => {
      if (done) return;
      done = true;
      video.removeEventListener?.('seeked', onSeeked);
      clearTimeout(timer);
      if (video.readyState !== undefined && video.readyState < 2) {
        await waitForDecodedFrame(video, 500);
      }
      const actualTime = Number.isFinite(video.currentTime) ? video.currentTime : clamped;
      resolve({ ok: !timedOut, timedOut, actualTime });
    };
    const onSeeked = () => { finish(false); };
    const timer = setTimeout(() => { finish(true); }, timeoutMs);
    video.addEventListener?.('seeked', onSeeked, { once: true });
    video.currentTime = clamped;
  });
}

/**
 * Preflight pixel readback test on a brand-new isolated 2x2 canvas.
 * Never touches display or overlay canvases.
 */
export function validatePixelAccess(video, options = {}) {
  if (!video) {
    return { ok: false, reason: 'FRAME_NOT_READY', message: '비디오 요소가 없습니다.', isSecurityError: false };
  }
  const readyOk = (video.readyState === undefined || video.readyState >= 2)
    && (video.videoWidth === undefined || (video.videoWidth > 0 && video.videoHeight > 0));
  if (!readyOk) {
    return {
      ok: false,
      reason: 'FRAME_NOT_READY',
      message: '영상 프레임 디코딩이 완료되지 않았습니다.',
      isSecurityError: false,
    };
  }
  const makeCanvas = options.createCanvas || createAnalysisCanvas;
  try {
    const { ctx } = makeCanvas(2, 2);
    if (!ctx) {
      return { ok: false, reason: 'NO_CONTEXT', message: '2D Canvas 컨텍스트를 생성할 수 없습니다.', isSecurityError: false };
    }
    drawVideoFrameRotated(ctx, video, 2, 2, options.rotationDeg || 0);
    ctx.getImageData(0, 0, 1, 1);
    return { ok: true, reason: null, message: null, isSecurityError: false };
  } catch (err) {
    return {
      ok: false,
      reason: err?.name || 'Error',
      message: err?.message || String(err),
      isSecurityError: isCanvasTaintError(err),
    };
  }
}

/**
 * Verifies whether a remote HTTP(S) video URL exposes CORS headers for anonymous pixel readback.
 * Never uses any proxy or sends user credentials.
 */
export async function checkRemoteVideoCORS(url, timeoutMs = 5000) {
  let parsed;
  try {
    const base = typeof window !== 'undefined' ? window.location.href : 'http://localhost/';
    parsed = new URL(url, base);
  } catch {
    return { ok: false, sameOrigin: false, reason: 'INVALID_URL', message: '올바른 영상 URL이 아닙니다.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, sameOrigin: false, reason: 'UNSUPPORTED_PROTOCOL', message: `지원하지 않는 프로토콜입니다: ${parsed.protocol}` };
  }
  const pageOrigin = typeof window !== 'undefined' ? window.location?.origin : null;
  if (pageOrigin && parsed.origin === pageOrigin) {
    return { ok: true, sameOrigin: true };
  }
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    let res = await fetch(parsed.href, {
      method: 'HEAD',
      mode: 'cors',
      credentials: 'omit',
      signal: ctrl?.signal,
    });
    if (res.status === 405) {
      res = await fetch(parsed.href, {
        method: 'GET',
        headers: { Range: 'bytes=0-0' },
        mode: 'cors',
        credentials: 'omit',
        signal: ctrl?.signal,
      });
    }
    if (res.ok || res.status === 206) {
      return { ok: true, sameOrigin: false };
    }
    return {
      ok: false,
      sameOrigin: false,
      reason: 'CORS_BLOCKED',
      message: `원격 서버 응답 오류 (HTTP ${res.status})`,
    };
  } catch (err) {
    return {
      ok: false,
      sameOrigin: false,
      reason: 'CORS_BLOCKED',
      message: err?.message || 'CORS 정책으로 외부 영상 접근이 차단되었습니다.',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Copies a local File/Blob into a pure in-memory Blob (zero network) to bypass
 * problematic Android content:// or virtual picker URI backing when supported.
 */
export async function materializeSafeLocalBlob(fileOrBlob, maxInMemoryBytes = 250 * 1024 * 1024) {
  if (!fileOrBlob || typeof fileOrBlob.arrayBuffer !== 'function') {
    return { ok: false, reason: 'INVALID_BLOB' };
  }
  const size = Number(fileOrBlob.size || 0);
  if (size <= 0) {
    return { ok: false, reason: 'EMPTY_BLOB' };
  }
  if (size > maxInMemoryBytes) {
    return { ok: false, reason: 'TOO_LARGE_FOR_MEMORY' };
  }
  try {
    const buf = await fileOrBlob.arrayBuffer();
    const blob = new Blob([buf], { type: fileOrBlob.type || 'video/mp4' });
    return { ok: true, blob, size: buf.byteLength };
  } catch (err) {
    return { ok: false, reason: 'READ_FAILED', message: err?.message || String(err) };
  }
}

/**
 * Extracts grayscale pixels from video onto a fresh isolated analysis canvas.
 * Never touches display/overlay canvases and returns structured Korean error on SecurityError.
 */
export function extractFrameGrayscaleSafe(video, width, height, rotationDeg = 0, options = {}) {
  const readyOk = video
    && (video.readyState === undefined || video.readyState >= 2)
    && (video.videoWidth === undefined || (video.videoWidth > 0 && video.videoHeight > 0));
  if (!readyOk) {
    return {
      ok: false,
      error: classifyPixelAccessError('FRAME_NOT_READY', options),
    };
  }
  const makeCanvas = options.createCanvas || createAnalysisCanvas;
  try {
    const { ctx } = makeCanvas(width, height);
    if (!ctx) {
      return {
        ok: false,
        error: classifyPixelAccessError(new Error('2D Canvas 컨텍스트를 생성할 수 없습니다.'), options),
      };
    }
    drawVideoFrameRotated(ctx, video, width, height, rotationDeg);
    const imgData = ctx.getImageData(0, 0, width, height);
    return { ok: true, gray: extractGrayscale(imgData.data, width, height), imageData: imgData };
  } catch (err) {
    return {
      ok: false,
      error: classifyPixelAccessError(err, options),
    };
  }
}

/**
 * Resolves a target point into analysis-canvas pixels ONCE without double-scaling (A01).
 */
export function resolveTargetToAnalysisPx(targetPoint, width, height, scale) {
  if (!targetPoint) return { tx: NaN, ty: NaN };
  if (Number.isFinite(targetPoint.u) && Number.isFinite(targetPoint.v)) {
    return { tx: targetPoint.u * width, ty: targetPoint.v * height };
  }
  if (targetPoint.coordSpace === 'source') {
    return { tx: targetPoint.x * scale, ty: targetPoint.y * scale };
  }
  // Default: targetPoint.x / targetPoint.y are ALREADY in analysis-canvas pixels
  return { tx: targetPoint.x, ty: targetPoint.y };
}

/**
 * Runs deterministic frame-by-frame analysis over [trimStart, trimEnd].
 * Supports:
 * - Normalized (u,v) or single-scale analysis-canvas coordinates (no double scaling)
 * - Strict trim & duration validation
 * - Bidirectional tracking from targetPoint.timeSec reference frame
 * - Strict tracker init validation (rejects flat/OOB frames)
 * - Explicit seek status / duplicate detection / poseStatus separation
 */
export async function analyzeVideoFrames(video, options) {
  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const tStartTotal = nowMs();

  const {
    targetPoint,
    rotationDeg = 0,
    trimStart = 0,
    trimEnd = null,
    fps = 24,
    maxAnalysisWidth = 640,
    patchRadius = 18,
    searchRadius = 38,
    confidenceThreshold = 0.56,
    enableStabilization = true,
    enablePoseAI = true,
    poseEngine = null,
    sideMode = 'auto',
    bodyRegion = null,
    durationSec = null,
    sourceType = 'local_blob',
    sourceFile = null,
    progressive = false,
    onBarbellReady = null,
    pageProtocol,
    pageOrigin,
    recoveryAttempted = false,
    createCanvas = createAnalysisCanvas,
    onProgress = () => {},
    signal = { cancelled: false },
  } = options;

  const vw = video.videoWidth || 640;
  const vh = video.videoHeight || 480;
  const rot = getRotatedDimensions(vw, vh, rotationDeg);
  const scale = rot.width > maxAnalysisWidth ? maxAnalysisWidth / rot.width : 1;
  const width = Math.round(rot.width * scale);
  const height = Math.round(rot.height * scale);
  const safeFps = Math.max(10, Math.min(60, Number.isFinite(fps) ? fps : 24));

  // Strict duration & trim range validation (B01, T20) — never default invalid duration to 10s
  const rawDuration = Number.isFinite(video.duration) && video.duration > 0
    ? video.duration
    : (Number.isFinite(durationSec) && durationSec > 0 ? durationSec : null);
  if (rawDuration === null) {
    return {
      cancelled: false,
      error: 'invalid_duration',
      errorMessage: '영상 길이를 확정할 수 없습니다.',
      frames: [],
      width,
      height,
      scale,
      fps: safeFps,
      poseReady: false,
      timingQuality: 'invalid',
    };
  }

  const startSec = Number.isFinite(trimStart) ? trimStart : 0;
  const endSec = trimEnd !== null && trimEnd !== undefined && Number.isFinite(trimEnd)
    ? trimEnd
    : rawDuration;

  if (startSec < 0 || endSec > rawDuration + 1e-3 || startSec >= endSec) {
    return {
      cancelled: false,
      error: 'invalid_trim_range',
      errorMessage: `유효하지 않은 분석 구간입니다 (${startSec.toFixed(2)}s ~ ${endSec.toFixed(2)}s / 전체 ${rawDuration.toFixed(2)}s).`,
      frames: [],
      width,
      height,
      scale,
      fps: safeFps,
      poseReady: false,
      timingQuality: 'invalid',
    };
  }

  const clampedEnd = Math.min(rawDuration, endSec);
  const dt = 1 / safeFps;
  const timestamps = [];
  for (let t = startSec; t <= clampedEnd - 0.001; t += dt) {
    timestamps.push(t);
  }
  if (timestamps.length === 0) {
    return {
      cancelled: false,
      error: 'invalid_trim_range',
      errorMessage: '분석할 프레임이 없습니다.',
      frames: [],
      width,
      height,
      scale,
      fps: safeFps,
      poseReady: false,
      timingQuality: 'invalid',
    };
  }

  const total = timestamps.length;
  let refIdx = 0;
  if (targetPoint && Number.isFinite(targetPoint.timeSec)) {
    let bestDiff = Infinity;
    for (let i = 0; i < total; i++) {
      const d = Math.abs(timestamps[i] - targetPoint.timeSec);
      if (d < bestDiff) {
        bestDiff = d;
        refIdx = i;
      }
    }
  }

  // Step 0: Preflight decoded-frame & pixel readback security check BEFORE decoding or AI!
  const tPreflight = nowMs();
  await seekVideo(video, timestamps[refIdx]);
  await waitForDecodedFrame(video, 2500);
  const preflight = validatePixelAccess(video, { rotationDeg: rot.rotation, createCanvas });
  if (!preflight.ok) {
    const classified = classifyPixelAccessError(
      preflight.isSecurityError ? { name: preflight.reason, message: preflight.message } : preflight.reason,
      { sourceType, pageProtocol, pageOrigin, recoveryAttempted }
    );
    return {
      cancelled: false,
      error: classified.code,
      errorName: preflight.reason,
      errorTitle: classified.titleKo,
      errorMessage: classified.messageKo,
      errorHint: classified.hintKo,
      rawError: preflight.message,
      recoverable: classified.recoverable,
      retryAllowed: classified.retryAllowed,
      frames: [],
      partialFrames: [],
      width,
      height,
      scale,
      fps: safeFps,
      poseReady: false,
      timingQuality: 'invalid',
    };
  }
  const preflightMs = nowMs() - tPreflight;

  let { canvas, ctx } = createCanvas(width, height);

  const { tx, ty } = resolveTargetToAnalysisPx(targetPoint, width, height, scale);
  const adjPatch = Math.max(8, Math.min(48, Math.round(patchRadius)));
  const adjSearch = Math.max(12, Math.min(120, Math.round(searchRadius)));
  const poseStride = options.poseStride ?? (safeFps >= 20 ? 2 : 1);
  const preferUpper = Boolean(options.preferUpper);
  const effBodyRegion = bodyRegion || (preferUpper ? 'upper' : 'lower');
  const plateRadiusPx = Number.isFinite(options.plateRadiusPx) ? options.plateRadiusPx : null;
  const poseRunningMode = options.poseRunningMode === 'IMAGE' ? 'IMAGE' : 'VIDEO';
  const manualLifterRoi = options.manualLifterRoi || null;
  const manualLifterSeed = options.manualLifterSeed || null;
  const exerciseId = options.exerciseId || 'custom';
  const enableRotationRescue = options.enableRotationRescue !== undefined ? Boolean(options.enableRotationRescue) : true;
  if (poseEngine && 'enableRotationRescue' in poseEngine) {
    poseEngine.enableRotationRescue = enableRotationRescue;
  }

  const trackerEngine = options.trackerEngine === 'zncc_v7'
    ? 'zncc_v7'
    : (options.trackerEngine === 'multi' ? 'multi' : 'focus');
  const tracker = createBarbellTracker(trackerEngine, {
    patchRadius: adjPatch,
    searchRadius: adjSearch,
    confidenceThreshold,
    horizontalCorridorRatio: options.requiresRailAxis ? 0.50 : 0.26,
    plateRadiusHint: plateRadiusPx,
    hybridMode: options.hybridMode !== undefined ? Boolean(options.hybridMode) : true,
  });
  const stabilizer = new BackgroundStabilizer({
    patchRadius: Math.max(8, Math.round(12)),
    searchRadius: Math.max(12, Math.round(18)),
  });

  const makeEmptyPose = (status) => ({
    valid: false,
    poseStatus: status,
    side: null,
    confidence: 0,
    joints: null,
    jointStatus: null,
    angles: null,
    landmarks: null,
  });

  // Timing & telemetry counters
  let decoderType = 'video_seek';
  let roiHits = 0;
  let fullFrameReads = 0;
  let timeoutCount = 0;
  let duplicateCount = 0;
  let prevActualTime = null;
  let earlyStopped = false;
  let barbellAbandoned = false;
  let poseInitMs = 0;
  let poseMs = 0;
  let poseModelWasWarm = Boolean(poseEngine?.available && poseEngine?.landmarker);
  let poseReady = poseModelWasWarm;
  let lastPoseBbox = null;

  const readPixelsSafe = async (sourceObj, doFull, roiBox = null, overrideRotDeg = rot.rotation) => {
    try {
      drawVideoFrameRotated(ctx, sourceObj, width, height, overrideRotDeg);
      if (!doFull && roiBox) {
        const img = ctx.getImageData(roiBox.roiX, roiBox.roiY, roiBox.roiW, roiBox.roiH);
        roiHits++;
        return { gray: extractGrayscaleROI(img.data, roiBox.roiW, roiBox.roiH), isRoi: true, roiBox };
      }
      const img = ctx.getImageData(0, 0, width, height);
      fullFrameReads++;
      return { gray: extractGrayscale(img.data, width, height), isRoi: false, roiBox: null };
    } catch (err) {
      if (isCanvasTaintError(err)) {
        ({ canvas, ctx } = createCanvas(width, height));
        const recheck = validatePixelAccess(video, { rotationDeg: rot.rotation, createCanvas });
        if (recheck.ok) {
          try {
            drawVideoFrameRotated(ctx, sourceObj, width, height, overrideRotDeg);
            const img = ctx.getImageData(0, 0, width, height);
            fullFrameReads++;
            return { gray: extractGrayscale(img.data, width, height), isRoi: false, roiBox: null };
          } catch (retryErr) {
            const classified = classifyPixelAccessError(retryErr, { sourceType, pageProtocol, pageOrigin, recoveryAttempted });
            throw { __barpathPixelError: true, classified, rawError: retryErr?.message || String(retryErr), errorName: retryErr?.name || 'SecurityError' };
          }
        }
        const classified = classifyPixelAccessError(
          recheck.isSecurityError ? { name: recheck.reason, message: recheck.message } : recheck.reason,
          { sourceType, pageProtocol, pageOrigin, recoveryAttempted }
        );
        throw { __barpathPixelError: true, classified, rawError: recheck.message || err?.message || String(err), errorName: recheck.reason || err?.name || 'SecurityError' };
      }
      throw err;
    }
  };

  const runPoseOnCanvas = async (barHint, targetCanvas = canvas, extraCtx = {}) => {
    const barTracked = extraCtx.barTracked !== undefined
      ? Boolean(extraCtx.barTracked)
      : Boolean(barHint && Number.isFinite(barHint.x) && Number.isFinite(barHint.y));
    const barPoint = barTracked && barHint && Number.isFinite(barHint.x) && Number.isFinite(barHint.y)
      ? barHint
      : null;
    const barConfidence = Number.isFinite(extraCtx.barConfidence)
      ? extraCtx.barConfidence
      : (barTracked ? 1 : 0);
    const poseCtx = {
      barPoint,
      barTracked,
      barConfidence,
      prevBbox: lastPoseBbox,
      manualLifterRoi,
      manualLifterSeed,
      exerciseId,
      enableRotationRescue,
      preferUpper,
      bodyRegion: effBodyRegion,
      timestampMs: extraCtx.timestampMs,
      barOcclusionZone: barPoint && plateRadiusPx ? { x: barPoint.x, y: barPoint.y, radius: plateRadiusPx } : null,
    };
    const det = typeof poseEngine.detectWithRescue === 'function'
      ? await poseEngine.detectWithRescue(targetCanvas, width, height, sideMode, poseCtx)
      : poseEngine.detect(targetCanvas, width, height, sideMode, poseCtx);
    if (det?.valid && det.bbox) lastPoseBbox = det.bbox;
    return { ...det, poseStatus: det?.valid ? 'valid' : 'not_detected' };
  };

  // Single-pass shared decoder cache (P0-03): stores compact downscaled snapshots during Phase 1
  // so Phase 2 Pose AI never re-decodes the MP4 or seeks <video> a second time.
  const useSinglePassPoseCache = Boolean(progressive && enablePoseAI && poseEngine && typeof document !== 'undefined');
  const poseW = Math.min(width, 256);
  const poseH = Math.max(64, Math.round((height / Math.max(1, width)) * poseW));
  const maxPoseCache = poseStride <= 2 ? 160 : 96;
  const cacheStep = Math.max(poseStride, Math.ceil(total / maxPoseCache));
  const poseFrameCache = useSinglePassPoseCache ? new Map() : null;
  let poseTmpCanvas = null;
  let poseTmpCtx = null;
  let poseDecoderType = 'none';
  if (useSinglePassPoseCache) {
    poseTmpCanvas = document.createElement('canvas');
    poseTmpCanvas.width = poseW;
    poseTmpCanvas.height = poseH;
    poseTmpCtx = poseTmpCanvas.getContext('2d');
  }
  const cachePoseFrameIfNeeded = async (i, sourceObj, effRotDeg) => {
    if (!poseFrameCache || !poseTmpCtx) return;
    if (!(i === 0 || i === total - 1 || i % cacheStep === 0)) return;
    if (poseFrameCache.size >= maxPoseCache + 2) return;
    try {
      drawVideoFrameRotated(poseTmpCtx, sourceObj, poseW, poseH, effRotDeg);
      if (typeof createImageBitmap === 'function') {
        const bmp = await createImageBitmap(poseTmpCanvas);
        poseFrameCache.set(i, { kind: 'bitmap', data: bmp });
      } else {
        const c = document.createElement('canvas');
        c.width = poseW;
        c.height = poseH;
        const cCtx = c.getContext('2d');
        if (cCtx) {
          cCtx.drawImage(poseTmpCanvas, 0, 0);
          poseFrameCache.set(i, { kind: 'canvas', data: c });
        }
      }
    } catch {
      // Skip snapshot cleanly if browser blocks bitmap capture
    }
  };
  const disposePoseFrameCache = () => {
    if (!poseFrameCache) return;
    for (const entry of poseFrameCache.values()) {
      if (entry?.kind === 'bitmap' && typeof entry.data?.close === 'function') {
        try { entry.data.close(); } catch { /* ignore */ }
      }
    }
    poseFrameCache.clear();
  };

  // In non-progressive mode, initialize Pose AI up front as before
  if (!progressive && enablePoseAI && poseEngine) {
    const tPi = nowMs();
    onProgress({ phase: 'pose_init', pct: 0, framePct: 0, message: poseModelWasWarm ? '관절 AI 준비됨 (재사용)' : '관절 AI 모델 준비 중…' });
    poseReady = await poseEngine.init((message) => {
      onProgress({ phase: 'pose_init', pct: 0, framePct: 0, message });
    }, { runningMode: poseRunningMode });
    if (poseReady && typeof poseEngine.setRunningMode === 'function') {
      await poseEngine.setRunningMode(poseRunningMode);
    }
    poseEngine.resetTrackingState?.();
    poseInitMs = nowMs() - tPi;
  }

  const frames = new Array(total);
  const tBarbellStart = nowMs();
  let trackerInitOk = false;
  let consecutiveInitFails = 0;
  const MAX_INIT_PROBES = 6;
  const doPoseInPhase1 = !progressive && enablePoseAI && poseEngine && poseReady;
  const initPoseStatus = enablePoseAI
    ? (progressive ? 'skipped' : (poseReady ? 'skipped' : 'model_unavailable'))
    : 'disabled';

  const makePixelErrorReturn = (err) => {
    const c = err.classified;
    return {
      cancelled: false,
      error: c.code,
      errorName: err.errorName,
      errorTitle: c.titleKo,
      errorMessage: c.messageKo,
      errorHint: c.hintKo,
      rawError: err.rawError,
      recoverable: c.recoverable,
      retryAllowed: c.retryAllowed,
      frames: [],
      partialFrames: frames.filter(Boolean),
      width,
      height,
      scale,
      fps: safeFps,
      poseReady,
      timingQuality: 'invalid',
    };
  };

  const trackSingleStep = (i, pxRes, reqT, actualTime, seekTimedOut, isDuplicateFrame, poseObj) => {
    let trackRes;
    let camDx = 0;
    let camDy = 0;
    let camTotalDx = 0;
    let camTotalDy = 0;

    if (!trackerInitOk) {
      if (barbellAbandoned) {
        trackRes = {
          frameIdx: i,
          x: null,
          y: null,
          tracked: false,
          confidence: 0,
          anchorScore: 0,
          radialScore: 0,
          ellipseScore: 0,
          trackerMethodUsed: 'init_failed',
          failureStage: 'init_failed',
          status: 'init_failed',
        };
      } else {
        // Initial anchor attempt with local-texture recovery (clamped safely at image edges!)
        trackerInitOk = tracker.initWithLocalRecovery(pxRes.gray, width, height, tx, ty);
        if (trackerInitOk) {
          if (enableStabilization) stabilizer.init(pxRes.gray, width, height, tx, ty);
          trackRes = {
            frameIdx: i,
            x: tx,
            y: ty,
            tracked: true,
            confidence: tracker.initRecovered ? 0.88 : 1.0,
            anchorScore: 1.0,
            radialScore: 1.0,
            ellipseScore: tracker.plateModel?.score ?? 0,
            trackerMethodUsed: tracker.initRecovered ? 'init_recovered' : 'anchor_init',
            failureStage: null,
            initRecovered: Boolean(tracker.initRecovered),
            status: 'tracked',
          };
        } else {
          consecutiveInitFails++;
          if (consecutiveInitFails >= MAX_INIT_PROBES) barbellAbandoned = true;
          trackRes = {
            frameIdx: i,
            x: null,
            y: null,
            tracked: false,
            confidence: 0,
            anchorScore: 0,
            radialScore: 0,
            ellipseScore: 0,
            trackerMethodUsed: 'init_failed',
            failureStage: 'init_failed',
            status: 'init_failed',
          };
        }
      }
    } else {
      if (enableStabilization && stabilizer.initialized && !pxRes.isRoi) {
        const stab = stabilizer.estimate(pxRes.gray, width, height);
        camDx = stab.camDx;
        camDy = stab.camDy;
        camTotalDx = stab.totalDx;
        camTotalDy = stab.totalDy;
      }
      trackRes = pxRes.isRoi && pxRes.roiBox
        ? tracker.trackFrameROI(pxRes.gray, pxRes.roiBox.roiX, pxRes.roiBox.roiY, pxRes.roiBox.roiW, pxRes.roiBox.roiH, width, height, i)
        : tracker.trackFrame(pxRes.gray, width, height, i);
    }

    frames[i] = {
      frameIdx: i,
      time: reqT,
      requestedTime: reqT,
      actualTime,
      seekTimedOut,
      isDuplicateFrame,
      rawX: trackRes.tracked ? trackRes.x : null,
      rawY: trackRes.tracked ? trackRes.y : null,
      x: trackRes.tracked ? trackRes.x : null,
      y: trackRes.tracked ? trackRes.y : null,
      tracked: trackRes.tracked,
      confidence: trackRes.confidence,
      anchorScore: trackRes.anchorScore ?? trackRes.confidence,
      ellipseScore: trackRes.ellipseScore ?? 0,
      trackerMethodUsed: trackRes.trackerMethodUsed || (trackRes.tracked ? 'zncc_roi' : 'lost'),
      failureStage: trackRes.failureStage ?? null,
      margin: trackRes.margin ?? null,
      status: trackRes.status,
      barState: resolveBarState(trackRes),
      camDx,
      camDy,
      camTotalDx,
      camTotalDy,
      pose: poseObj,
    };
    return trackRes;
  };

  // === TIER 1: WebCodecs zero-seek sequential MP4 decoding (refIdx 0..420 & local MP4) ===
  let usedWebCodecsPhase1 = false;
  let wcGrayCache = null;
  let wcOrientationVerified = false;
  let wcOrientationDeg = null;
  let wcOrientationCorr = null;
  let wcOrientationFailed = false;
  let verifiedWcRot = null;
  if (
    refIdx >= 0 &&
    refIdx <= 420 &&
    sourceFile &&
    typeof sourceFile.slice === 'function' &&
    typeof VideoDecoder !== 'undefined' &&
    typeof EncodedVideoChunk !== 'undefined'
  ) {
    try {
      let sigCtx = null;
      let refSig = null;
      if (typeof document !== 'undefined' && video && video.readyState >= 2) {
        const sc = document.createElement('canvas');
        sc.width = 32;
        sc.height = 32;
        sigCtx = sc.getContext('2d', { willReadFrequently: true });
        try {
          if (timestamps.length > 0 && Math.abs((video.currentTime || 0) - timestamps[0]) > 0.08) {
            await seekVideo(video, timestamps[0]);
            if (video.readyState !== undefined && video.readyState < 2) await waitForDecodedFrame(video, 400);
          }
          refSig = computeFrameSignature32(sigCtx, video, rot.rotation);
        } catch {
          refSig = null;
        }
      }

      if (refIdx > 0) wcGrayCache = new Array(refIdx);
      const wcRes = await decodeMp4SequentialFrames(
        sourceFile,
        timestamps,
        async (i, vf, ptsSec, wcTkhdRot = 0) => {
          if (signal.cancelled) return false;
          const reqT = timestamps[i];
          const isDup = prevActualTime !== null && Math.abs(ptsSec - prevActualTime) < 1e-4;
          if (isDup) duplicateCount++;
          prevActualTime = ptsSec;

          const vfRot = Number.isFinite(vf?.rotation) ? ((vf.rotation % 360) + 360) % 360 : 0;
          const dimsDiffer = vw > 0 && vh > 0 && (vf.displayWidth !== vw || vf.displayHeight !== vh);
          const tkhdApplied = wcTkhdRot && (wcTkhdRot === 180 || dimsDiffer);
          const initialEffRot = (rot.rotation + (tkhdApplied ? wcTkhdRot : vfRot)) % 360;

          if (i === 0 && verifiedWcRot === null && refSig && sigCtx) {
            const check = resolveVerifiedWebCodecsRotation(vf, refSig, initialEffRot, sigCtx);
            wcOrientationCorr = check.corr;
            if (!check.ok) {
              wcOrientationFailed = true;
              wcOrientationVerified = false;
              return false;
            }
            verifiedWcRot = check.rotation;
            wcOrientationDeg = check.rotation;
            wcOrientationVerified = !check.skipped;
          }
          const effRot = verifiedWcRot !== null ? verifiedWcRot : initialEffRot;
          const wantPoseNow = doPoseInPhase1 && (i % poseStride === 0);

          if (i < refIdx && wcGrayCache) {
            const pxRes = await readPixelsSafe(vf, true, null, effRot);
            await cachePoseFrameIfNeeded(i, vf, effRot);
            let poseObj = makeEmptyPose(initPoseStatus);
            if (wantPoseNow) {
              const tp = nowMs();
              poseObj = await runPoseOnCanvas(null, canvas, { barTracked: false, barConfidence: 0, timestampMs: Math.round(reqT * 1000) });
              poseMs += nowMs() - tp;
            }
            wcGrayCache[i] = { gray: pxRes.gray, reqT, actualTime: ptsSec, seekTimedOut: false, isDuplicateFrame: isDup, pose: poseObj };
            if (i === 0 || i % 6 === 0) {
              const pct = Math.min(progressive && enablePoseAI ? 60 : 99, Math.round(((i + 1) / total) * (progressive && enablePoseAI ? 60 : 100)));
              onProgress({
                phase: 'analyzing',
                pct,
                framePct: Math.round(((i + 1) / total) * 100),
                frameIdx: i,
                total,
                message: `고속 프레임 준비 ${i + 1}/${total} (${Math.round(((i + 1) / total) * 100)}%)`,
              });
            }
            return true;
          }

          const useRoi = trackerInitOk && tracker.lostStreak === 0 && !wantPoseNow && !enableStabilization;
          const roiBox = useRoi ? tracker.getRecommendedROI(width, height) : null;
          const pxRes = await readPixelsSafe(vf, !useRoi, roiBox, effRot);
          await cachePoseFrameIfNeeded(i, vf, effRot);

          let poseObj = makeEmptyPose(initPoseStatus);
          if (wantPoseNow) {
            const tp = nowMs();
            const hasTracked = tracker.lastValidX !== null && tracker.lostStreak === 0;
            const bh = hasTracked ? { x: tracker.lastValidX, y: tracker.lastValidY } : null;
            const prevConf = i > 0 ? (frames[i - 1]?.confidence ?? 0) : 0;
            poseObj = await runPoseOnCanvas(bh, canvas, { barTracked: hasTracked, barConfidence: prevConf, timestampMs: Math.round(reqT * 1000) });
            poseMs += nowMs() - tp;
          }

          const trackRes = trackSingleStep(i, pxRes, reqT, ptsSec, false, isDup, poseObj);
          const pct = Math.min(progressive && enablePoseAI ? 60 : 99, Math.round(((i + 1) / total) * (progressive && enablePoseAI ? 60 : 100)));
          if (i === refIdx || i === total - 1 || i % 4 === 0) {
            onProgress({
              phase: 'analyzing',
              pct,
              framePct: Math.round(((i + 1) / total) * 100),
              frameIdx: i,
              total,
              status: trackRes.status,
              message: `고속 바벨 추적 ${i + 1}/${total} (${Math.round(((i + 1) / total) * 100)}%)`,
            });
          }

          // Early abort if anchor fails AND Pose AI is off (never waste 750+ frames; keep decoding for Pose AI!)
          if (!trackerInitOk && consecutiveInitFails >= MAX_INIT_PROBES) {
            barbellAbandoned = true;
            if (!enablePoseAI) {
              earlyStopped = true;
              return false;
            }
          }
          return true;
        },
        { signal }
      );

      if (!wcOrientationFailed && wcRes.supported && (wcRes.delivered > 0 || wcRes.earlyStopped || wcRes.cancelled)) {
        usedWebCodecsPhase1 = true;
        decoderType = 'webcodecs';
        if (wcRes.cancelled) {
          wcGrayCache = null;
          return { cancelled: true, frames: frames.filter(Boolean), width, height, scale, fps: safeFps, poseReady, refIdx };
        }
        // Track backward from refIdx - 1 -> 0 using the cached WebCodecs grayscale frames
        if (wcGrayCache) {
          if (trackerInitOk) tracker.resetToAnchor();
          let backCamTotalDx = 0;
          let backCamTotalDy = 0;
          for (let i = refIdx - 1; i >= 0; i--) {
            const fd = wcGrayCache[i];
            if (!fd) continue;
            let trackRes;
            let camDx = 0;
            let camDy = 0;
            if (!trackerInitOk) {
              trackRes = { frameIdx: i, x: null, y: null, tracked: false, confidence: 0, anchorScore: 0, status: 'init_failed' };
            } else {
              if (enableStabilization && stabilizer.initialized) {
                const stab = stabilizer.estimate(fd.gray, width, height);
                camDx = stab.camDx;
                camDy = stab.camDy;
                backCamTotalDx = stab.totalDx;
                backCamTotalDy = stab.totalDy;
              }
              trackRes = tracker.trackFrame(fd.gray, width, height, i);
            }
            frames[i] = {
              frameIdx: i,
              time: fd.reqT,
              requestedTime: fd.reqT,
              actualTime: fd.actualTime,
              seekTimedOut: fd.seekTimedOut,
              isDuplicateFrame: fd.isDuplicateFrame,
              rawX: trackRes.tracked ? trackRes.x : null,
              rawY: trackRes.tracked ? trackRes.y : null,
              x: trackRes.tracked ? trackRes.x : null,
              y: trackRes.tracked ? trackRes.y : null,
              tracked: trackRes.tracked,
              confidence: trackRes.confidence,
              anchorScore: trackRes.anchorScore ?? trackRes.confidence,
              ellipseScore: trackRes.ellipseScore ?? 0,
              trackerMethodUsed: trackRes.trackerMethodUsed || (trackRes.tracked ? 'zncc_full' : 'lost'),
              failureStage: trackRes.failureStage ?? null,
              margin: trackRes.margin ?? null,
              status: trackRes.status,
              barState: resolveBarState(trackRes),
              camDx,
              camDy,
              camTotalDx: backCamTotalDx,
              camTotalDy: backCamTotalDy,
              pose: fd.pose,
            };
          }
          wcGrayCache = null;
        }
      } else {
        wcGrayCache = null;
      }
    } catch (err) {
      wcGrayCache = null;
      if (err && err.__barpathPixelError) return makePixelErrorReturn(err);
      // Otherwise fall back cleanly to <video> decoder
      usedWebCodecsPhase1 = false;
    }
  }

  // === TIER 2: Compatible <video> seek decoder fallback (WebM, remote URLs, or mid-clip refIdx) ===
  const grayCache = !usedWebCodecsPhase1 && refIdx > 0 ? new Array(refIdx) : null;
  if (!usedWebCodecsPhase1) {
    decoderType = 'video_seek';
    try {
      if (grayCache) {
        for (let i = 0; i < refIdx; i++) {
          if (signal.cancelled) {
            return { cancelled: true, frames: [], width, height, scale, fps: safeFps, poseReady, refIdx };
          }
          const reqT = timestamps[i];
          const seekRes = await seekVideo(video, reqT);
          if (video.readyState !== undefined && video.readyState < 2) await waitForDecodedFrame(video, 400);
          const actualTime = Number.isFinite(seekRes.actualTime) ? seekRes.actualTime : reqT;
          const isDup = prevActualTime !== null && Math.abs(actualTime - prevActualTime) < 1e-4;
          if (seekRes.timedOut) timeoutCount++;
          if (isDup) duplicateCount++;
          prevActualTime = actualTime;
          const pxRes = await readPixelsSafe(video, true, null);
          await cachePoseFrameIfNeeded(i, video, rot.rotation);
          let poseObj = makeEmptyPose(initPoseStatus);
          if (doPoseInPhase1 && (i % poseStride === 0)) {
            const tp = nowMs();
            poseObj = await runPoseOnCanvas(null, canvas, { barTracked: false, barConfidence: 0, timestampMs: Math.round(reqT * 1000) });
            poseMs += nowMs() - tp;
          }
          grayCache[i] = { gray: pxRes.gray, reqT, actualTime, seekTimedOut: seekRes.timedOut, isDuplicateFrame: isDup, pose: poseObj };
          if (i % 3 === 0) {
            onProgress({ phase: 'analyzing', pct: Math.round(((i + 1) / total) * 100), framePct: Math.round(((i + 1) / total) * 100), frameIdx: i, total, message: `프레임 준비 ${i + 1}/${total}` });
            await new Promise((r) => setTimeout(r, 0));
          }
        }
      }

      let processed = refIdx;
      for (let i = refIdx; i < total; i++) {
        if (signal.cancelled) {
          disposePoseFrameCache();
          return { cancelled: true, frames: frames.filter(Boolean), width, height, scale, fps: safeFps, poseReady, refIdx };
        }
        const reqT = timestamps[i];
        const seekRes = await seekVideo(video, reqT);
        if (video.readyState !== undefined && video.readyState < 2) await waitForDecodedFrame(video, 400);
        const actualTime = Number.isFinite(seekRes.actualTime) ? seekRes.actualTime : reqT;
        const isDup = prevActualTime !== null && Math.abs(actualTime - prevActualTime) < 1e-4;
        if (seekRes.timedOut) timeoutCount++;
        if (isDup) duplicateCount++;
        prevActualTime = actualTime;

        const wantPoseNow = doPoseInPhase1 && (i % poseStride === 0);
        const useRoi = trackerInitOk && tracker.lostStreak === 0 && !wantPoseNow && !enableStabilization;
        const roiBox = useRoi ? tracker.getRecommendedROI(width, height) : null;
        const pxRes = await readPixelsSafe(video, !useRoi, roiBox);
        await cachePoseFrameIfNeeded(i, video, rot.rotation);

        let poseObj = makeEmptyPose(initPoseStatus);
        if (wantPoseNow) {
          const tp = nowMs();
          const hasTracked = tracker.lastValidX !== null && tracker.lostStreak === 0;
          const bh = hasTracked ? { x: tracker.lastValidX, y: tracker.lastValidY } : null;
          const prevConf = i > 0 ? (frames[i - 1]?.confidence ?? 0) : 0;
          poseObj = await runPoseOnCanvas(bh, canvas, { barTracked: hasTracked, barConfidence: prevConf, timestampMs: Math.round(reqT * 1000) });
          poseMs += nowMs() - tp;
        }

        const trackRes = trackSingleStep(i, pxRes, reqT, actualTime, seekRes.timedOut, isDup, poseObj);
        processed++;
        const framePct = Math.round((processed / total) * 100);
        if (i === refIdx || i === total - 1 || i % 2 === 0) {
          onProgress({
            phase: 'analyzing',
            pct: progressive && enablePoseAI ? Math.min(60, Math.round(framePct * 0.6)) : framePct,
            framePct,
            frameIdx: i,
            total,
            status: trackRes.status,
            message: `분석 중 ${processed}/${total} (${framePct}%)`,
          });
        }

        if (!trackerInitOk && consecutiveInitFails >= MAX_INIT_PROBES) {
          barbellAbandoned = true;
          if (!enablePoseAI) {
            earlyStopped = true;
            break;
          }
        }
        if (i % 3 === 0) await new Promise((r) => setTimeout(r, 0));
      }
    } catch (err) {
      if (err && err.__barpathPixelError) return makePixelErrorReturn(err);
      throw err;
    }

    // Track backward from refIdx - 1 -> 0 using the original anchor
    if (grayCache) {
      if (trackerInitOk) tracker.resetToAnchor();
      let backCamTotalDx = 0;
      let backCamTotalDy = 0;
      for (let i = refIdx - 1; i >= 0; i--) {
        const fd = grayCache[i];
        let trackRes;
        let camDx = 0;
        let camDy = 0;
        if (!trackerInitOk) {
          trackRes = { frameIdx: i, x: null, y: null, tracked: false, confidence: 0, anchorScore: 0, status: 'init_failed' };
        } else {
          if (enableStabilization && stabilizer.initialized) {
            const stab = stabilizer.estimate(fd.gray, width, height);
            camDx = stab.camDx;
            camDy = stab.camDy;
            backCamTotalDx = stab.totalDx;
            backCamTotalDy = stab.totalDy;
          }
          trackRes = tracker.trackFrame(fd.gray, width, height, i);
        }
        frames[i] = {
          frameIdx: i,
          time: fd.reqT,
          requestedTime: fd.reqT,
          actualTime: fd.actualTime,
          seekTimedOut: fd.seekTimedOut,
          isDuplicateFrame: fd.isDuplicateFrame,
          rawX: trackRes.tracked ? trackRes.x : null,
          rawY: trackRes.tracked ? trackRes.y : null,
          x: trackRes.tracked ? trackRes.x : null,
          y: trackRes.tracked ? trackRes.y : null,
          tracked: trackRes.tracked,
          confidence: trackRes.confidence,
          anchorScore: trackRes.anchorScore ?? trackRes.confidence,
          ellipseScore: trackRes.ellipseScore ?? 0,
          trackerMethodUsed: trackRes.trackerMethodUsed || (trackRes.tracked ? 'zncc_full' : 'lost'),
          failureStage: trackRes.failureStage ?? null,
          margin: trackRes.margin ?? null,
          status: trackRes.status,
          barState: resolveBarState(trackRes),
          camDx,
          camDy,
          camTotalDx: backCamTotalDx,
          camTotalDy: backCamTotalDy,
          pose: fd.pose,
        };
      }
    }
  }

  // Always drop unfilled sparse slots (e.g., early stop or last target timestamp past final MP4 frame PTS)
  const compactFrames = frames.filter(Boolean);
  const barbellMs = nowMs() - tBarbellStart;
  const timingQuality = timeoutCount > 0 || duplicateCount > Math.max(2, total * 0.1)
    ? 'approximate'
    : 'exact';

  // Fire Phase 1 callback IMMEDIATELY before running Phase 2 Pose AI!
  if (progressive && typeof onBarbellReady === 'function' && !signal.cancelled) {
    onBarbellReady({
      frames: compactFrames.map((f) => ({ ...f })),
      width,
      height,
      scale,
      fps: safeFps,
      refIdx,
      timingQuality,
      initFailed: !trackerInitOk,
      earlyStopped,
      barbellMs,
      decoderType,
    });
  }

  // === PHASE 2 (Progressive Independent Adaptive Pose AI Pass — COMPLETELY decoupled from barbell success!) ===
  if (progressive && enablePoseAI && poseEngine && !signal.cancelled) {
    const tPi = nowMs();
    poseModelWasWarm = Boolean(poseEngine?.available && poseEngine?.landmarker);
    onProgress({
      phase: 'pose_init',
      pct: 62,
      framePct: 100,
      message: `${trackerInitOk ? `바벨 완료 (${(barbellMs / 1000).toFixed(1)}초)` : '바벨 초기화 실패(관절 독립 실행)'} · ${poseModelWasWarm ? '관절 AI 준비됨…' : '관절 AI 모델 로딩 중…'}`,
    });
    poseReady = await poseEngine.init((message) => {
      onProgress({ phase: 'pose_init', pct: 64, framePct: 100, message });
    }, { runningMode: poseRunningMode });
    if (poseReady && typeof poseEngine.setRunningMode === 'function') {
      await poseEngine.setRunningMode(poseRunningMode);
    }
    poseEngine.resetTrackingState?.();
    if (poseReady && typeof poseEngine.setRunningMode === 'function' && poseRunningMode === 'VIDEO') {
      await poseEngine.setRunningMode('VIDEO');
    }
    poseInitMs = nowMs() - tPi;

    if (poseReady && !signal.cancelled) {
      const tPose = nowMs();
      try {
        if (poseFrameCache && poseFrameCache.size > 0 && poseTmpCtx) {
          poseDecoderType = 'single_pass_cache';
          const cachedIndices = Array.from(poseFrameCache.keys()).sort((a, b) => a - b);
          // Optional adaptive thinning: skip stationary middle frames while preserving start/end/active frames
          const selected = [];
          for (let ci = 0; ci < cachedIndices.length; ci++) {
            const fIdx = cachedIndices[ci];
            const f = compactFrames[fIdx];
            if (!f) continue;
            const prev = fIdx > 0 ? compactFrames[fIdx - 1] : null;
            const speedPx = f?.tracked && prev?.tracked && Number.isFinite(f.rawY) && Number.isFinite(prev.rawY)
              ? Math.hypot(f.rawX - prev.rawX, f.rawY - prev.rawY)
              : 0;
            const isEdge = ci === 0 || ci === cachedIndices.length - 1;
            const isLowConf = f?.tracked && (f.confidence ?? 1) < 0.72;
            if (isEdge || speedPx > 1.2 || isLowConf || !trackerInitOk || ci % 2 === 0) {
              selected.push(fIdx);
            }
          }
          for (let k = 0; k < selected.length; k++) {
            if (signal.cancelled) break;
            const fIdx = selected[k];
            const f = compactFrames[fIdx];
            const entry = poseFrameCache.get(fIdx);
            if (!entry || !f) continue;
            let srcCanvas = poseTmpCanvas;
            if (entry.kind === 'bitmap') {
              poseTmpCtx.clearRect(0, 0, poseW, poseH);
              poseTmpCtx.drawImage(entry.data, 0, 0, poseW, poseH);
            } else {
              srcCanvas = entry.data;
            }
            const barTracked = Boolean(f?.tracked && Number.isFinite(f.rawX) && Number.isFinite(f.rawY));
            const bh = barTracked ? { x: f.rawX, y: f.rawY } : null;
            f.pose = await runPoseOnCanvas(bh, srcCanvas, {
              barTracked,
              barConfidence: f?.confidence ?? 0,
              timestampMs: Math.round((Number.isFinite(f.time) ? f.time : k / safeFps) * 1000),
            });
            if (entry.kind === 'bitmap' && typeof entry.data?.close === 'function') {
              try { entry.data.close(); } catch { /* ignore */ }
            }
            poseFrameCache.delete(fIdx);
            const pct = Math.min(99, 65 + Math.round(((k + 1) / selected.length) * 34));
            if (k === 0 || k === selected.length - 1 || k % 3 === 0) {
              onProgress({
                phase: 'pose',
                pct,
                framePct: 100,
                message: `관절 AI 단일패스 보강 ${k + 1}/${selected.length} (${pct}%)`,
              });
            }
            if (k % 2 === 0) await new Promise((r) => setTimeout(r, 0));
          }
        } else {
          // Adaptive keyframe selection fallback (when pose cache unavailable)
          const poseIndices = [];
          for (let i = 0; i < compactFrames.length; i++) {
            const f = compactFrames[i];
            const prev = i > 0 ? compactFrames[i - 1] : null;
            const speedPx = f?.tracked && prev?.tracked && Number.isFinite(f.rawY) && Number.isFinite(prev.rawY)
              ? Math.hypot(f.rawX - prev.rawX, f.rawY - prev.rawY)
              : 0;
            const isActive = speedPx > 1.5;
            const isLowConf = f?.tracked && (f.confidence ?? 1) < 0.72;
            const activeStride = Math.max(1, Math.floor(poseStride));
            const idleStride = activeStride * 2;
            const effStride = isLowConf ? Math.max(2, Math.floor(activeStride / 2)) : (isActive || !trackerInitOk ? activeStride : idleStride);
            if (i === 0 || i === compactFrames.length - 1 || i % effStride === 0) {
              poseIndices.push(i);
            }
          }
          const targetTimesPose = poseIndices.map((idx) => compactFrames[idx].time);

          const processPoseFrame = async (k, sourceObj, overrideRotDeg = rot.rotation) => {
            const fIdx = poseIndices[k];
            const f = compactFrames[fIdx];
            drawVideoFrameRotated(ctx, sourceObj, width, height, overrideRotDeg);
            const barTracked = Boolean(f?.tracked && Number.isFinite(f.rawX) && Number.isFinite(f.rawY));
            const bh = barTracked ? { x: f.rawX, y: f.rawY } : null;
            f.pose = await runPoseOnCanvas(bh, canvas, {
              barTracked,
              barConfidence: f?.confidence ?? 0,
              timestampMs: Math.round((Number.isFinite(f.time) ? f.time : k / safeFps) * 1000),
            });
            const pct = Math.min(99, 65 + Math.round(((k + 1) / poseIndices.length) * 34));
            if (k === 0 || k === poseIndices.length - 1 || k % 3 === 0) {
              onProgress({
                phase: 'pose',
                pct,
                framePct: 100,
                message: `관절 AI 보강 ${k + 1}/${poseIndices.length} (${pct}%)`,
              });
            }
          };

          let usedWcPose = false;
          if (decoderType === 'webcodecs' && sourceFile) {
            try {
              const wcPose = await decodeMp4SequentialFrames(
                sourceFile,
                targetTimesPose,
                async (k, vf, _ptsSec, wcTkhdRot = 0) => {
                  if (signal.cancelled) return false;
                  const vfRot = Number.isFinite(vf?.rotation) ? ((vf.rotation % 360) + 360) % 360 : 0;
                  const dimsDiffer = vw > 0 && vh > 0 && (vf.displayWidth !== vw || vf.displayHeight !== vh);
                  const tkhdApplied = wcTkhdRot && (wcTkhdRot === 180 || dimsDiffer);
                  const fallbackRot = (rot.rotation + (tkhdApplied ? wcTkhdRot : vfRot)) % 360;
                  const effRot = verifiedWcRot !== null ? verifiedWcRot : fallbackRot;
                  await processPoseFrame(k, vf, effRot);
                  return true;
                },
                { signal }
              );
              usedWcPose = Boolean(wcPose.supported && wcPose.delivered > 0);
              if (usedWcPose) poseDecoderType = 'webcodecs_redecode';
            } catch {
              usedWcPose = false;
            }
          }
          if (!usedWcPose) {
            poseDecoderType = 'video_seek_redecode';
            for (let k = 0; k < poseIndices.length; k++) {
              if (signal.cancelled) break;
              const fIdx = poseIndices[k];
              await seekVideo(video, compactFrames[fIdx].time);
              if (video.readyState !== undefined && video.readyState < 2) await waitForDecodedFrame(video, 400);
              await processPoseFrame(k, video);
              if (k % 2 === 0) await new Promise((r) => setTimeout(r, 0));
            }
          }
        }
      } finally {
        disposePoseFrameCache();
      }
      poseMs = nowMs() - tPose;
    } else if (!poseReady) {
      disposePoseFrameCache();
      for (const f of compactFrames) {
        f.pose = makeEmptyPose('model_unavailable');
      }
    }
  } else {
    disposePoseFrameCache();
  }

  const totalMs = nowMs() - tStartTotal;
  const poseDiagnostics = poseEngine?.getDiagnostics?.() || null;
  const trackerDiagnostics = summarizeTrackerDiagnostics(compactFrames);

  return {
    cancelled: Boolean(signal.cancelled),
    frames: compactFrames,
    width,
    height,
    scale,
    fps: safeFps,
    poseReady,
    startSec,
    endSec: clampedEnd,
    refIdx,
    initFailed: !trackerInitOk,
    initRecovered: Boolean(tracker.initRecovered),
    initError: trackerInitOk ? null : tracker.initError,
    earlyStopped,
    timingQuality,
    timeoutCount,
    duplicateCount,
    poseDiagnostics,
    trackerDiagnostics,
    benchTiming: {
      trackerEngine,
      decoderType,
      poseDecoderType,
      poseRunningMode: poseEngine?.getStatusInfo?.()?.runningMode || poseRunningMode,
      poseInputWidth: useSinglePassPoseCache ? poseW : width,
      wcOrientationVerified,
      wcOrientationDeg,
      wcOrientationCorr,
      preflightMs: Math.round(preflightMs),
      barbellMs: Math.round(barbellMs),
      poseInitMs: Math.round(poseInitMs),
      poseMs: Math.round(poseMs),
      totalMs: Math.round(totalMs),
      roiHits,
      fullFrameReads,
      poseModelWasWarm,
      earlyStopped,
    },
  };
}

/**
 * Bidirectional partial re-tracking around a manually corrected frame center.
 * Stops early when re-tracked positions converge cleanly within 3px of existing high-confidence frames.
 */
export async function retrackFromCorrectedFrame(video, existingFrames, frameIdx, correctedPoint, options = {}) {
  if (!video || !Array.isArray(existingFrames) || !existingFrames[frameIdx] || !correctedPoint) {
    return existingFrames;
  }
  const width = options.width || video.videoWidth || 640;
  const height = options.height || video.videoHeight || 480;
  const rotationDeg = options.rotationDeg || 0;
  const windowFrames = Math.max(4, Math.round(options.windowFrames ?? 24));
  const makeCanvas = options.createCanvas || createAnalysisCanvas;
  const { ctx } = makeCanvas(width, height);

  const readGrayAt = async (idx) => {
    const t = existingFrames[idx]?.time ?? 0;
    await seekVideo(video, t);
    if (video.readyState !== undefined && video.readyState < 2) await waitForDecodedFrame(video, 400);
    drawVideoFrameRotated(ctx, video, width, height, rotationDeg);
    const img = ctx.getImageData(0, 0, width, height);
    return extractGrayscale(img.data, width, height);
  };

  const out = existingFrames.map((f) => (f ? { ...f } : f));
  const anchorGray = await readGrayAt(frameIdx);
  const trackerEngine = options.trackerEngine === 'zncc_v7'
    ? 'zncc_v7'
    : (options.trackerEngine === 'multi' ? 'multi' : 'focus');
  const tracker = createBarbellTracker(trackerEngine, {
    patchRadius: options.patchRadius ?? 18,
    searchRadius: options.searchRadius ?? 42,
    confidenceThreshold: options.confidenceThreshold ?? 0.56,
    horizontalCorridorRatio: options.requiresRailAxis ? 0.50 : 0.26,
    plateRadiusHint: Number.isFinite(options.plateRadiusPx) ? options.plateRadiusPx : null,
    hybridMode: options.hybridMode !== undefined ? Boolean(options.hybridMode) : true,
  });

  const cx = Math.max(0, Math.min(width - 1, correctedPoint.x));
  const cy = Math.max(0, Math.min(height - 1, correctedPoint.y));
  const ok = tracker.initWithLocalRecovery(anchorGray, width, height, cx, cy);

  out[frameIdx] = {
    ...out[frameIdx],
    rawX: cx,
    rawY: cy,
    x: cx,
    y: cy,
    tracked: true,
    confidence: 1.0,
    anchorScore: 1.0,
    status: 'manual_override',
    barState: 'MANUALLY_CORRECTED',
    trackerMethodUsed: 'manual_override',
    failureStage: null,
  };
  if (!ok) return out;

  const convergeThresh = 3.0;
  const applyStep = (i, res) => {
    out[i] = {
      ...out[i],
      rawX: res.tracked ? res.x : null,
      rawY: res.tracked ? res.y : null,
      x: res.tracked ? res.x : null,
      y: res.tracked ? res.y : null,
      tracked: res.tracked,
      confidence: res.confidence,
      anchorScore: res.anchorScore ?? res.confidence,
      ellipseScore: res.ellipseScore ?? 0,
      trackerMethodUsed: res.trackerMethodUsed || (res.tracked ? 'zncc_roi' : 'lost'),
      failureStage: res.failureStage ?? null,
      margin: res.margin ?? null,
      status: res.status,
      barState: resolveBarState(res),
    };
  };

  // Forward pass
  let convStreak = 0;
  const fEnd = Math.min(out.length - 1, frameIdx + windowFrames);
  for (let i = frameIdx + 1; i <= fEnd; i++) {
    const prev = out[i];
    const g = await readGrayAt(i);
    const res = tracker.trackFrame(g, width, height, i);
    applyStep(i, res);
    if (res.tracked && prev?.tracked && (prev.confidence ?? 0) >= 0.80 && Number.isFinite(prev.rawX) && Math.hypot(res.x - prev.rawX, res.y - prev.rawY) <= convergeThresh) {
      convStreak++;
      if (convStreak >= 3) break;
    } else {
      convStreak = 0;
    }
  }

  // Backward pass
  tracker.resetToAnchor();
  convStreak = 0;
  const bStart = Math.max(0, frameIdx - windowFrames);
  for (let i = frameIdx - 1; i >= bStart; i--) {
    const prev = out[i];
    const g = await readGrayAt(i);
    const res = tracker.trackFrame(g, width, height, i);
    applyStep(i, res);
    if (res.tracked && prev?.tracked && (prev.confidence ?? 0) >= 0.80 && Number.isFinite(prev.rawX) && Math.hypot(res.x - prev.rawX, res.y - prev.rawY) <= convergeThresh) {
      convStreak++;
      if (convStreak >= 3) break;
    } else {
      convStreak = 0;
    }
  }

  return out;
}

/**
 * Picks the best supported MediaRecorder MIME type for camera or canvas video capture.
 */
export function pickSupportedVideoMimeType() {
  if (typeof MediaRecorder === 'undefined') return { mimeType: '', ext: 'webm' };
  const candidates = [
    { mimeType: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' },
    { mimeType: 'video/mp4', ext: 'mp4' },
    { mimeType: 'video/webm;codecs=vp9', ext: 'webm' },
    { mimeType: 'video/webm;codecs=vp8', ext: 'webm' },
    { mimeType: 'video/webm', ext: 'webm' },
  ];
  for (const c of candidates) {
    if (MediaRecorder.isTypeSupported(c.mimeType)) return c;
  }
  return { mimeType: '', ext: 'webm' };
}
