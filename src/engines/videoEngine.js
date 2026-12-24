/**
 * Video Input, Rotation, Trim, Camera Capture & Deterministic Analysis Loop Engine.
 */

import { BackgroundStabilizer } from './calibration.js';
import { ZNCCTracker, extractGrayscale } from './tracker.js';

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
 * Seeks HTMLVideoElement safely and waits for frame decode.
 */
export function seekVideo(video, targetTimeSec, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : targetTimeSec;
    const clamped = Math.max(0, Math.min(dur, targetTimeSec));
    if (Math.abs((video.currentTime || 0) - clamped) < 0.002 && (video.readyState === undefined || video.readyState >= 2)) {
      resolve({ ok: true, timedOut: false, actualTime: Number.isFinite(video.currentTime) ? video.currentTime : clamped });
      return;
    }
    let done = false;
    const finish = (timedOut) => {
      if (done) return;
      done = true;
      video.removeEventListener?.('seeked', onSeeked);
      clearTimeout(timer);
      const actualTime = Number.isFinite(video.currentTime) ? video.currentTime : clamped;
      resolve({ ok: !timedOut, timedOut, actualTime });
    };
    const onSeeked = () => finish(false);
    const timer = setTimeout(() => finish(true), timeoutMs);
    video.addEventListener?.('seeked', onSeeked, { once: true });
    video.currentTime = clamped;
  });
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
    durationSec = null,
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

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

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

  // Single-scale target resolution (fixes A01 double-scaling bug)
  const { tx, ty } = resolveTargetToAnalysisPx(targetPoint, width, height, scale);
  // patchRadius / searchRadius are already specified in analysis-canvas px
  const adjPatch = Math.max(8, Math.min(48, Math.round(patchRadius)));
  const adjSearch = Math.max(12, Math.min(120, Math.round(searchRadius)));

  // Initialize MediaPipe pose AI gracefully (never blocks or aborts barbell analysis)
  let poseReady = false;
  if (enablePoseAI && poseEngine) {
    onProgress({ phase: 'pose_init', pct: 0, framePct: 0, message: '관절 AI 모델 준비 중…' });
    poseReady = await poseEngine.init((message) => {
      onProgress({ phase: 'pose_init', pct: 0, framePct: 0, message });
    });
    poseEngine.resetTrackingState?.();
  }

  const poseStride = options.poseStride ?? (safeFps >= 20 ? 2 : 1);
  const preferUpper = Boolean(options.preferUpper);
  const plateRadiusPx = Number.isFinite(options.plateRadiusPx) ? options.plateRadiusPx : null;
  const total = timestamps.length;

  // Choose reference frame index closest to targetPoint.timeSec (default 0)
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

  const tracker = new ZNCCTracker({
    patchRadius: adjPatch,
    searchRadius: adjSearch,
    confidenceThreshold,
    reacquireThreshold: Math.min(0.75, confidenceThreshold + 0.1),
    plateRadiusHint: plateRadiusPx,
  });
  const stabilizer = new BackgroundStabilizer({
    patchRadius: Math.max(8, Math.round(12)),
    searchRadius: Math.max(12, Math.round(18)),
  });

  // Helper to read one frame (grayscale + optional pose)
  const frames = new Array(total);
  const grayCache = refIdx > 0 ? new Array(refIdx) : null;
  let timeoutCount = 0;
  let duplicateCount = 0;
  let prevActualTime = null;
  let lastPoseBbox = null;

  const readFrameData = async (i, barHint = null) => {
    const reqT = timestamps[i];
    const seekRes = await seekVideo(video, reqT);
    const actualTime = Number.isFinite(seekRes.actualTime) ? seekRes.actualTime : reqT;
    const isDuplicateFrame = prevActualTime !== null && Math.abs(actualTime - prevActualTime) < 1e-4;
    if (seekRes.timedOut) timeoutCount++;
    if (isDuplicateFrame) duplicateCount++;
    prevActualTime = actualTime;

    drawVideoFrameRotated(ctx, video, width, height, rot.rotation);
    const imgData = ctx.getImageData(0, 0, width, height);
    const gray = extractGrayscale(imgData.data, width, height);

    let pose;
    if (!enablePoseAI) {
      pose = { valid: false, poseStatus: 'disabled', side: null, confidence: 0, joints: null, angles: null, landmarks: null };
    } else if (!poseReady || !poseEngine) {
      pose = { valid: false, poseStatus: 'model_unavailable', side: null, confidence: 0, joints: null, angles: null, landmarks: null };
    } else if (i % poseStride !== 0) {
      pose = { valid: false, poseStatus: 'skipped', side: null, confidence: 0, joints: null, angles: null, landmarks: null };
    } else {
      const barPoint = barHint && Number.isFinite(barHint.x) && Number.isFinite(barHint.y)
        ? barHint
        : (Number.isFinite(tx) && Number.isFinite(ty) ? { x: tx, y: ty } : null);
      const det = poseEngine.detect(canvas, width, height, sideMode, {
        barPoint,
        prevBbox: lastPoseBbox,
        preferUpper,
        barOcclusionZone: barPoint && plateRadiusPx ? { x: barPoint.x, y: barPoint.y, radius: plateRadiusPx } : null,
      });
      if (det?.valid && det.bbox) lastPoseBbox = det.bbox;
      pose = {
        ...det,
        poseStatus: det?.valid ? 'valid' : 'not_detected',
      };
    }

    return { gray, reqT, actualTime, seekTimedOut: seekRes.timedOut, isDuplicateFrame, pose };
  };

  // Pre-capture frames before refIdx if tracking started mid-clip
  if (grayCache) {
    for (let i = 0; i < refIdx; i++) {
      if (signal.cancelled) {
        return { cancelled: true, frames: [], width, height, scale, fps: safeFps, poseReady, refIdx };
      }
      grayCache[i] = await readFrameData(i, { x: tx, y: ty });
      const framePct = Math.round(((i + 1) / total) * 100);
      if (i % 3 === 0) {
        onProgress({ phase: 'analyzing', pct: framePct, framePct, frameIdx: i, total, message: `프레임 준비 ${i + 1}/${total} (${framePct}%)` });
        await new Promise((r) => setTimeout(r, 0));
      }
    }
  }

  // Track forward from refIdx -> total - 1
  let trackerInitOk = false;
  let processed = refIdx;

  for (let i = refIdx; i < total; i++) {
    if (signal.cancelled) {
      return { cancelled: true, frames: frames.filter(Boolean), width, height, scale, fps: safeFps, poseReady, refIdx };
    }
    const barHint = tracker.lastValidX !== null && tracker.lastValidY !== null
      ? { x: tracker.lastValidX, y: tracker.lastValidY }
      : { x: tx, y: ty };
    const fd = await readFrameData(i, barHint);
    let trackRes;
    let camDx = 0;
    let camDy = 0;
    let camTotalDx = 0;
    let camTotalDy = 0;

    if (i === refIdx) {
      trackerInitOk = tracker.init(fd.gray, width, height, tx, ty);
      if (enableStabilization && trackerInitOk) {
        stabilizer.init(fd.gray, width, height, tx, ty);
      }
      if (trackerInitOk) {
        trackRes = {
          frameIdx: i,
          x: tx,
          y: ty,
          tracked: true,
          confidence: 1.0,
          anchorScore: 1.0,
          radialScore: 1.0,
          status: 'tracked',
        };
      } else {
        trackRes = {
          frameIdx: i,
          x: null,
          y: null,
          tracked: false,
          confidence: 0,
          anchorScore: 0,
          radialScore: 0,
          status: 'init_failed',
        };
      }
    } else if (!trackerInitOk) {
      trackRes = {
        frameIdx: i,
        x: null,
        y: null,
        tracked: false,
        confidence: 0,
        anchorScore: 0,
        radialScore: 0,
        status: 'init_failed',
      };
    } else {
      if (enableStabilization && stabilizer.initialized) {
        const stab = stabilizer.estimate(fd.gray, width, height);
        camDx = stab.camDx;
        camDy = stab.camDy;
        camTotalDx = stab.totalDx;
        camTotalDy = stab.totalDy;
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
      status: trackRes.status,
      camDx,
      camDy,
      camTotalDx,
      camTotalDy,
      pose: fd.pose,
    };

    processed++;
    const framePct = Math.round((processed / total) * 100);
    if (i === refIdx || i === total - 1 || i % 2 === 0) {
      onProgress({
        phase: 'analyzing',
        pct: framePct,
        framePct,
        frameIdx: i,
        total,
        status: trackRes.status,
        message: `분석 중 ${processed}/${total} (${framePct}%)`,
      });
    }
    if (i % 3 === 0) await new Promise((r) => setTimeout(r, 0));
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
        status: trackRes.status,
        camDx,
        camDy,
        camTotalDx: backCamTotalDx,
        camTotalDy: backCamTotalDy,
        pose: fd.pose,
      };
    }
  }

  const timingQuality = timeoutCount > 0 || duplicateCount > Math.max(2, total * 0.1)
    ? 'approximate'
    : 'exact';

  return {
    cancelled: false,
    frames,
    width,
    height,
    scale,
    fps: safeFps,
    poseReady,
    startSec,
    endSec: clampedEnd,
    refIdx,
    initFailed: !trackerInitOk,
    initError: trackerInitOk ? null : tracker.initError,
    timingQuality,
    timeoutCount,
    duplicateCount,
  };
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
