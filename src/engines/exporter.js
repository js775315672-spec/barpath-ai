/**
 * Export Engine (v2.1 — Exact PTS / VFR Timeline Preservation via WebCodecs + MP4/WebM Muxer):
 * - Completely decouples source video timeline, analysis processing time, preview playbackRate, and output duration.
 * - Default export speed is always 1x original speed.
 * - Reuses saved frame-level analysis data (never re-runs tracker or MediaPipe Pose AI during export).
 * - Preserves VFR frame spacing & exact Presentation Timestamps (PTS) via mp4-muxer / webm-muxer.
 * - Optional audio preservation & speed-synced resampling via OfflineAudioContext + AudioEncoder.
 * - Resolution presets: original, 1080p, 720p (never upscales, enforces even dims for H.264).
 * - Also provides PNG snapshot, frame CSV, rep CSV, session JSON, and project JSON exports.
 */

import { Muxer as Mp4Muxer, ArrayBufferTarget as Mp4ArrayBufferTarget } from 'mp4-muxer';
import { Muxer as WebmMuxer, ArrayBufferTarget as WebmArrayBufferTarget } from 'webm-muxer';
import { fmtNum } from '../utils/format.js';
import {
  pickSupportedVideoMimeType,
  drawVideoFrameRotated,
  seekVideo,
  waitForDecodedFrame,
  getRotatedDimensions,
  createAnalysisCanvas,
  validatePixelAccess,
  classifyPixelAccessError,
} from './videoEngine.js';

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 500);
}

export function buildFrameCSV(analysis) {
  const header = [
    'frame_idx',
    'time_sec',
    'tracked',
    'status',
    'confidence',
    'raw_x_px',
    'raw_y_px',
    'stab_x_px',
    'stab_y_px',
    'height_cm',
    'vy_ms',
    'speed_ms',
    'acc_ms2',
    'is_grinding',
    'knee_deg',
    'hip_deg',
    'trunk_lean_deg',
    'elbow_deg',
    'shoulder_deg',
    'ankle_deg',
    'hip_moment_arm_cm',
    'knee_moment_arm_cm',
    'hip_ext_torque_nm_ref',
  ].join(',');

  const rows = analysis.frames.map((f) => [
    f.frameIdx,
    fmtNum(f.time, 4),
    f.tracked ? 1 : 0,
    f.status || '',
    fmtNum(f.confidence, 3),
    f.rawX !== null ? f.rawX.toFixed(2) : '',
    f.rawY !== null ? f.rawY.toFixed(2) : '',
    f.stabX !== null ? f.stabX.toFixed(2) : '',
    f.stabY !== null ? f.stabY.toFixed(2) : '',
    f.heightCm !== null ? f.heightCm.toFixed(2) : '',
    f.vyMs !== null ? f.vyMs.toFixed(4) : '',
    f.vSpeedMs !== null ? f.vSpeedMs.toFixed(4) : '',
    f.accMs2 !== null ? f.accMs2.toFixed(3) : '',
    f.isGrinding ? 1 : 0,
    f.pose?.angles?.knee !== null && f.pose?.angles?.knee !== undefined ? f.pose.angles.knee.toFixed(1) : '',
    f.pose?.angles?.hip !== null && f.pose?.angles?.hip !== undefined ? f.pose.angles.hip.toFixed(1) : '',
    f.pose?.angles?.trunkLean !== null && f.pose?.angles?.trunkLean !== undefined ? f.pose.angles.trunkLean.toFixed(1) : '',
    f.pose?.angles?.elbow !== null && f.pose?.angles?.elbow !== undefined ? f.pose.angles.elbow.toFixed(1) : '',
    f.pose?.angles?.shoulder !== null && f.pose?.angles?.shoulder !== undefined ? f.pose.angles.shoulder.toFixed(1) : '',
    f.pose?.angles?.ankle !== null && f.pose?.angles?.ankle !== undefined ? f.pose.angles.ankle.toFixed(1) : '',
    f.bio?.hipMomentArmCm !== null && f.bio?.hipMomentArmCm !== undefined ? f.bio.hipMomentArmCm.toFixed(2) : '',
    f.bio?.kneeMomentArmCm !== null && f.bio?.kneeMomentArmCm !== undefined ? f.bio.kneeMomentArmCm.toFixed(2) : '',
    f.bio?.hipExternalMomentNm !== null && f.bio?.hipExternalMomentNm !== undefined ? f.bio.hipExternalMomentNm.toFixed(1) : '',
  ].join(','));

  return '\uFEFF' + [header, ...rows].join('\n');
}

export function buildRepCSV(analysis) {
  const header = [
    'rep',
    'start_frame',
    'end_frame',
    'duration_sec',
    'conc_duration_sec',
    'ecc_duration_sec',
    'pause_sec',
    'rest_sec',
    'rom_cm',
    'mean_conc_vel_ms',
    'peak_conc_vel_ms',
    'min_conc_vel_ms',
    'peak90_vel_ms',
    'mean_ecc_vel_ms',
    'vel_loss_pct',
    'mean_power_w',
    'barpath_error_pct',
    'max_horiz_dev_cm',
    'sticking_rom_pct',
    'grinding_vel_ms',
    'grinding_sec',
    'sticking_knee_deg',
    'sticking_hip_deg',
    'sticking_trunk_deg',
    'max_hip_moment_arm_cm',
    'incomplete',
  ].join(',');

  const reps = analysis.vbt?.reps || [];
  const rows = reps.map((r, i) => {
    const bp = analysis.barpath?.byRep?.[i] || {};
    const st = analysis.sticking?.byRep?.[i] || {};
    const bio = analysis.biomechanics?.byRep?.[i] || {};
    const v = (val, d = 2) => (typeof val === 'number' && Number.isFinite(val) ? val.toFixed(d) : '');
    return [
      r.repIndex,
      r.startFrame,
      r.endFrame,
      v(r.durationSec, 2),
      v(r.concentricDuration, 2),
      v(r.eccentricDuration, 2),
      v(r.pauseDuration, 2),
      v(r.restTimeSec, 2),
      v(r.romCm, 1),
      v(r.meanConcentricVel, 3),
      v(r.peakConcentricVel, 3),
      v(r.minConcentricVel, 3),
      v(r.peak90Vel, 3),
      v(r.meanEccentricVel, 3),
      v(r.velocityLossPct, 1),
      v(r.meanPowerW, 0),
      v(bp.errorRatePct, 2),
      v(bp.maxHorizontalDevCm, 1),
      v(st.relativeRomPct, 1),
      v(st.grindingMeanVelMs, 3),
      v(st.grindingDurationSec, 2),
      v(st.kneeDeg, 1),
      v(st.hipDeg, 1),
      v(st.trunkDeg, 1),
      v(bio.maxHipMomentArmCm, 1),
      r.isIncomplete ? 1 : 0,
    ].join(',');
  });

  return '\uFEFF' + [header, ...rows].join('\n');
}

export function exportFrameCSV(analysis) {
  const csv = buildFrameCSV(analysis);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  triggerDownload(blob, `barpath_frames_${analysis.exerciseId}_${Date.now()}.csv`);
  return csv;
}

export function exportRepCSV(analysis) {
  const csv = buildRepCSV(analysis);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  triggerDownload(blob, `barpath_reps_${analysis.exerciseId}_${Date.now()}.csv`);
  return csv;
}

export function exportSessionJSON(analysis, memberCode = 'ME-01') {
  const payload = {
    app: 'BARPATH AI',
    type: 'session_export',
    exportedAt: new Date().toISOString(),
    memberCode,
    exerciseId: analysis.exerciseId,
    loadKg: analysis.loadKg,
    calibration: analysis.calibration,
    summary: analysis.vbt?.summary,
    lostSummary: analysis.lostSummary,
    barpath: {
      overall: analysis.barpath?.overall,
      consistencyScore: analysis.barpath?.consistencyScore,
      byRep: analysis.barpath?.byRep,
    },
    reps: analysis.vbt?.reps,
    sticking: {
      summary: analysis.sticking?.summary,
      byRep: analysis.sticking?.byRep,
    },
    biomechanics: {
      summary: analysis.biomechanics?.summary,
      byRep: analysis.biomechanics?.byRep,
    },
    poseSummary: analysis.poseSummary,
    recommendation: analysis.recommendation,
    frames: analysis.frames.map((f) => ({
      frameIdx: f.frameIdx,
      time: f.time,
      tracked: f.tracked,
      confidence: f.confidence,
      rawX: f.rawX,
      rawY: f.rawY,
      stabX: f.stabX,
      stabY: f.stabY,
      heightCm: f.heightCm,
      vyMs: f.vyMs,
      isGrinding: f.isGrinding,
      angles: f.pose?.angles ?? null,
    })),
  };
  const json = JSON.stringify(payload, null, 2);
  triggerDownload(new Blob([json], { type: 'application/json' }), `barpath_session_${analysis.exerciseId}_${Date.now()}.json`);
  return json;
}

export function exportProjectJSON(state) {
  const payload = {
    app: 'BARPATH AI',
    type: 'project_state',
    version: 3,
    savedAt: new Date().toISOString(),
    videoMeta: {
      videoId: state.videoId || null,
      videoName: state.videoName || '',
      duration: state.duration || 0,
      videoW: state.videoW || 0,
      videoH: state.videoH || 0,
      isDemoVideo: Boolean(state.isDemoVideo),
    },
    settings: {
      memberCode: state.memberCode,
      exerciseId: state.exerciseId,
      loadKg: state.loadKg,
      rotationDeg: state.rotationDeg,
      tiltDeg: state.tiltDeg,
      trimStart: state.trimStart,
      trimEnd: state.trimEnd,
      calibration: state.calibration,
      targetPoint: state.targetPoint,
      railAxis: state.railAxis || null,
      overlays: state.overlays,
      barbellLock: state.barbellLock,
      lockZoom: state.lockZoom,
      blurMargins: state.blurMargins,
      stabilizationEnabled: state.stabilizationEnabled,
      poseAIEnabled: state.poseAIEnabled,
      sideMode: state.sideMode,
      manualBoundaries: state.manualBoundaries,
      fps: state.fps,
    },
    rawFrames: state.rawFrames || [],
    width: state.analysisWidth,
    height: state.analysisHeight,
    fps: state.fps,
    timingQuality: state.timingQuality || 'exact',
  };
  const json = JSON.stringify(payload);
  triggerDownload(new Blob([json], { type: 'application/json' }), `barpath_project_${state.exerciseId}_${Date.now()}.json`);
  return json;
}

export function exportCanvasPNG(canvas, label = 'snapshot') {
  return new Promise((resolve) => {
    if (!canvas || canvas.width === 0 || canvas.height === 0) {
      resolve(false);
      return;
    }
    canvas.toBlob((blob) => {
      if (blob && blob.size > 0) {
        triggerDownload(blob, `barpath_${label}_${Date.now()}.png`);
        resolve(true);
      } else {
        resolve(false);
      }
    }, 'image/png');
  });
}

// ---------------------------------------------------------------------------
// Exact Timeline / Resolution / Interpolation Helpers (Pure & Unit-Testable)
// ---------------------------------------------------------------------------

/**
 * Computes H.264-compatible even export dimensions honoring rotation and resolution cap.
 * Never upscales smaller videos.
 */
export function computeExportDimensions(videoW, videoH, rotationDeg = 0, resolutionPreset = 'original') {
  const safeW = Math.max(2, Number.isFinite(videoW) && videoW > 0 ? videoW : 640);
  const safeH = Math.max(2, Number.isFinite(videoH) && videoH > 0 ? videoH : 480);
  const rot = getRotatedDimensions(safeW, safeH, rotationDeg);
  let w = rot.width;
  let h = rot.height;

  const isPortrait = h > w;
  let maxLong = Infinity;
  let maxShort = Infinity;
  if (resolutionPreset === '1080p') {
    maxLong = 1920;
    maxShort = 1080;
  } else if (resolutionPreset === '720p') {
    maxLong = 1280;
    maxShort = 720;
  }

  const curLong = isPortrait ? h : w;
  const curShort = isPortrait ? w : h;
  const scale = Math.min(1, maxLong / curLong, maxShort / curShort);
  w = Math.max(2, Math.floor((w * scale) / 2) * 2);
  h = Math.max(2, Math.floor((h * scale) / 2) * 2);

  return { width: w, height: h, scale, rotation: rot.rotation };
}

function normalizeExportSpeed(speed) {
  const n = Number(speed);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.max(0.1, Math.min(4, n));
}

/**
 * Builds the exact export presentation timeline (PTS & durations in microseconds).
 * Strictly decouples export speed from preview playbackRate and processing time.
 */
export function buildExportTimeline(sourceTimeline, analysis, durationSec, options = {}) {
  const exportSpeed = normalizeExportSpeed(options.speed ?? 1);
  const trimOnly = Boolean(options.trimOnly);
  const trimStart = Number.isFinite(options.trimStart) ? Math.max(0, options.trimStart) : 0;
  const trimEnd = Number.isFinite(options.trimEnd) && options.trimEnd > trimStart ? options.trimEnd : null;

  let source = 'uniform';
  let rawEntries = [];
  let totalSourceDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  let isVFR = false;

  if (sourceTimeline && Array.isArray(sourceTimeline.frames) && sourceTimeline.frames.length >= 2) {
    source = 'container';
    isVFR = Boolean(sourceTimeline.isVFR);
    rawEntries = sourceTimeline.frames.map((f, i) => ({
      sourceIdx: i,
      ptsSec: Number.isFinite(f.ptsSec) ? f.ptsSec : 0,
      durationSec: Number.isFinite(f.durationSec) && f.durationSec > 0 ? f.durationSec : null,
    }));
    if (Number.isFinite(sourceTimeline.exactDurationSec) && sourceTimeline.exactDurationSec > 0) {
      totalSourceDuration = sourceTimeline.exactDurationSec;
    }
  } else if (analysis && Array.isArray(analysis.frames) && analysis.frames.length >= 2) {
    source = 'analysis';
    const af = analysis.frames;
    const firstT = Number.isFinite(af[0].time) ? af[0].time : 0;
    const lastT = Number.isFinite(af[af.length - 1].time) ? af[af.length - 1].time : firstT;
    const estStep = af.length > 1 ? Math.max(0.001, (lastT - firstT) / (af.length - 1)) : 1 / 30;
    const fullDur = Math.max(totalSourceDuration, lastT + estStep);

    // If analysis covers a trimmed range and full export is requested, prepend/append synthetic frames at estStep
    if (!trimOnly && firstT > estStep * 1.5) {
      for (let t = 0; t < firstT - estStep * 0.5; t += estStep) {
        rawEntries.push({ sourceIdx: -1, ptsSec: t, durationSec: estStep });
      }
    }
    for (let i = 0; i < af.length; i++) {
      rawEntries.push({
        sourceIdx: i,
        ptsSec: Number.isFinite(af[i].time) ? af[i].time : i * estStep,
        durationSec: null,
      });
    }
    if (!trimOnly && fullDur - lastT > estStep * 1.5) {
      for (let t = lastT + estStep; t < fullDur - 0.001; t += estStep) {
        rawEntries.push({ sourceIdx: -1, ptsSec: t, durationSec: estStep });
      }
    }
    totalSourceDuration = fullDur;
  } else {
    const fps = Math.max(10, Math.min(60, Number.isFinite(options.fallbackFps) ? options.fallbackFps : 30));
    const step = 1 / fps;
    const dur = totalSourceDuration > 0 ? totalSourceDuration : 1;
    const count = Math.max(1, Math.round(dur * fps));
    for (let i = 0; i < count; i++) {
      rawEntries.push({ sourceIdx: i, ptsSec: i * step, durationSec: step });
    }
    totalSourceDuration = count * step;
  }

  // Sanitize monotonic timestamps and clamp wild deltas
  const sanitized = [];
  for (let i = 0; i < rawEntries.length; i++) {
    const e = rawEntries[i];
    let pts = Math.max(0, Number.isFinite(e.ptsSec) ? e.ptsSec : 0);
    if (i > 0 && pts <= sanitized[i - 1].ptsSec) {
      pts = sanitized[i - 1].ptsSec + 0.001;
    }
    sanitized.push({
      ptsSec: pts,
      hintDurationSec: Number.isFinite(e.durationSec) ? e.durationSec : null,
    });
  }

  const deltas = [];
  for (let i = 0; i < sanitized.length - 1; i++) {
    let d = sanitized[i + 1].ptsSec - sanitized[i].ptsSec;
    if (!Number.isFinite(d) || d < 0.001 || d > 2.0) {
      d = sanitized[i].hintDurationSec && sanitized[i].hintDurationSec >= 0.001 && sanitized[i].hintDurationSec <= 2.0
        ? sanitized[i].hintDurationSec
        : 1 / 30;
    }
    sanitized[i].durationSec = d;
    deltas.push(d);
  }
  const medDelta = deltas.length > 0
    ? [...deltas].sort((a, b) => a - b)[Math.floor(deltas.length / 2)]
    : 1 / 30;
  if (sanitized.length > 0) {
    const last = sanitized[sanitized.length - 1];
    const hint = last.hintDurationSec;
    const tailGap = totalSourceDuration - last.ptsSec;
    if (hint && hint >= 0.001 && hint <= 2.0) {
      last.durationSec = hint;
    } else if (tailGap >= 0.001 && tailGap <= Math.max(2.0, medDelta * 4)) {
      last.durationSec = tailGap;
    } else {
      last.durationSec = medDelta;
    }
  }

  // Optional trim slice (default trimOnly=false exports full 0..duration)
  let selected = sanitized;
  if (trimOnly && sanitized.length > 0) {
    const tEnd = trimEnd !== null ? trimEnd : totalSourceDuration;
    const sliced = sanitized.filter((f) => f.ptsSec >= trimStart - 0.001 && f.ptsSec <= tEnd + 0.001);
    if (sliced.length >= 1) selected = sliced;
  }

  const basePts = selected.length > 0 ? selected[0].ptsSec : 0;
  const lastSelected = selected[selected.length - 1];
  const sourceSpanSec = selected.length > 0
    ? Math.max(0.001, (lastSelected.ptsSec - basePts) + lastSelected.durationSec)
    : 0;

  let prevOutPtsUs = -1;
  const frames = selected.map((f, idx) => {
    let outPtsUs = Math.round(((f.ptsSec - basePts) / exportSpeed) * 1_000_000);
    if (outPtsUs <= prevOutPtsUs) {
      outPtsUs = prevOutPtsUs + 1000;
    }
    prevOutPtsUs = outPtsUs;
    const outDurationUs = Math.max(1000, Math.round((f.durationSec / exportSpeed) * 1_000_000));
    return {
      exportIdx: idx,
      sourceTimeSec: f.ptsSec,
      sourceDurationSec: f.durationSec,
      outPtsUs,
      outDurationUs,
    };
  });

  const expectedDurationSec = sourceSpanSec / exportSpeed;
  const avgFps = sourceSpanSec > 0 ? frames.length / sourceSpanSec : 30;

  return {
    frames,
    frameCount: frames.length,
    sourceDurationSec: sourceSpanSec,
    expectedDurationSec,
    exportSpeed,
    avgFps,
    isVFR,
    source,
  };
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function lerpNullable(a, b, t) {
  const aOk = typeof a === 'number' && Number.isFinite(a);
  const bOk = typeof b === 'number' && Number.isFinite(b);
  if (aOk && bOk) return lerp(a, b, t);
  if (aOk && t <= 0.5) return a;
  if (bOk && t > 0.5) return b;
  return null;
}

function interpolatePose(poseA, poseB, t, distToA, distToB) {
  const aValid = Boolean(poseA?.valid);
  const bValid = Boolean(poseB?.valid);
  if (!aValid && !bValid) return { valid: false };
  if (aValid && !bValid) return distToA <= 0.08 ? poseA : { valid: false };
  if (!aValid && bValid) return distToB <= 0.08 ? poseB : { valid: false };

  const landmarks = Array.isArray(poseA.landmarks) && Array.isArray(poseB.landmarks) && poseA.landmarks.length === poseB.landmarks.length
    ? poseA.landmarks.map((pa, idx) => {
        const pb = poseB.landmarks[idx];
        if (!pa || !pb) return t <= 0.5 ? pa : pb;
        if (pa.occluded || pb.occluded || pa.rejected || pb.rejected) {
          return t <= 0.5 ? pa : pb;
        }
        return {
          ...pa,
          x: lerp(pa.x, pb.x, t),
          y: lerp(pa.y, pb.y, t),
          z: lerpNullable(pa.z, pb.z, t) ?? pa.z,
          visibility: lerpNullable(pa.visibility, pb.visibility, t) ?? pa.visibility,
          presence: lerpNullable(pa.presence, pb.presence, t) ?? pa.presence,
        };
      })
    : (t <= 0.5 ? poseA.landmarks : poseB.landmarks);

  let joints = t <= 0.5 ? poseA.joints : poseB.joints;
  if (poseA.joints && poseB.joints) {
    joints = {};
    const keys = new Set([...Object.keys(poseA.joints), ...Object.keys(poseB.joints)]);
    for (const k of keys) {
      const ja = poseA.joints[k];
      const jb = poseB.joints[k];
      if (ja && jb && Number.isFinite(ja.x) && Number.isFinite(jb.x)) {
        joints[k] = {
          ...ja,
          x: lerp(ja.x, jb.x, t),
          y: lerp(ja.y, jb.y, t),
        };
      } else {
        joints[k] = t <= 0.5 ? (ja ?? null) : (jb ?? null);
      }
    }
  }

  let angles = t <= 0.5 ? poseA.angles : poseB.angles;
  if (poseA.angles && poseB.angles) {
    angles = {};
    const keys = new Set([...Object.keys(poseA.angles), ...Object.keys(poseB.angles)]);
    for (const k of keys) {
      angles[k] = lerpNullable(poseA.angles[k], poseB.angles[k], t);
    }
  }

  return {
    ...poseA,
    valid: true,
    landmarks,
    joints,
    angles,
  };
}

/**
 * Samples saved analysis data at an arbitrary source timestamp without re-running AI.
 * Never bridges lost-tracking gaps and preserves exact real physical velocities.
 */
export function sampleAnalysisAtTime(analysis, timeSec) {
  const frames = analysis?.frames;
  if (!Array.isArray(frames) || frames.length === 0) {
    return { frame: null, frameIdx: 0, lastValidAnchor: null };
  }

  // Binary search for bracketing frames [lo, hi]
  let lo = 0;
  let hi = frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((frames[mid].time ?? 0) < timeSec) lo = mid + 1;
    else hi = mid;
  }

  const idxB = lo;
  const idxA = Math.max(0, lo - 1);
  const fA = frames[idxA];
  const fB = frames[idxB];
  const tA = Number.isFinite(fA?.time) ? fA.time : 0;
  const tB = Number.isFinite(fB?.time) ? fB.time : tA;
  const distToA = Math.abs(timeSec - tA);
  const distToB = Math.abs(tB - timeSec);
  const nearestIdx = distToA <= distToB ? idxA : idxB;

  // Last valid anchor up to nearestIdx (for barbell-lock hold on lost frames)
  let lastValidAnchor = null;
  for (let k = nearestIdx; k >= 0; k--) {
    const fk = frames[k];
    if (fk?.tracked && Number.isFinite(fk.rawX) && Number.isFinite(fk.rawY)) {
      lastValidAnchor = { x: fk.rawX, y: fk.rawY };
      break;
    }
  }

  const firstTime = frames[0].time ?? 0;
  const lastTime = frames[frames.length - 1].time ?? firstTime;
  if (timeSec < firstTime - 0.08 || timeSec > lastTime + 0.08) {
    return { frame: null, frameIdx: nearestIdx, lastValidAnchor };
  }

  if (idxA === idxB || Math.abs(tB - tA) < 1e-5) {
    const snap = frames[nearestIdx];
    return { frame: snap, frameIdx: nearestIdx, lastValidAnchor };
  }

  const alpha = Math.max(0, Math.min(1, (timeSec - tA) / (tB - tA)));
  const bothTracked = Boolean(fA.tracked && fB.tracked && Number.isFinite(fA.rawX) && Number.isFinite(fB.rawX));
  const nearFrame = alpha <= 0.5 ? fA : fB;

  let sampled;
  if (bothTracked) {
    let bio = nearFrame.bio || null;
    if (fA.bio && fB.bio) {
      bio = {
        ...nearFrame.bio,
        hipMomentArmCm: lerpNullable(fA.bio.hipMomentArmCm, fB.bio.hipMomentArmCm, alpha),
        kneeMomentArmCm: lerpNullable(fA.bio.kneeMomentArmCm, fB.bio.kneeMomentArmCm, alpha),
        shoulderMomentArmCm: lerpNullable(fA.bio.shoulderMomentArmCm, fB.bio.shoulderMomentArmCm, alpha),
        hipExternalMomentNm: lerpNullable(fA.bio.hipExternalMomentNm, fB.bio.hipExternalMomentNm, alpha),
      };
    }
    sampled = {
      ...nearFrame,
      time: timeSec,
      tracked: true,
      rawX: lerp(fA.rawX, fB.rawX, alpha),
      rawY: lerp(fA.rawY, fB.rawY, alpha),
      stabX: lerpNullable(fA.stabX, fB.stabX, alpha),
      stabY: lerpNullable(fA.stabY, fB.stabY, alpha),
      vyMs: lerpNullable(fA.vyMs, fB.vyMs, alpha),
      vyPxS: lerpNullable(fA.vyPxS, fB.vyPxS, alpha),
      vSpeedMs: lerpNullable(fA.vSpeedMs, fB.vSpeedMs, alpha),
      heightCm: lerpNullable(fA.heightCm, fB.heightCm, alpha),
      confidence: lerpNullable(fA.confidence, fB.confidence, alpha) ?? nearFrame.confidence,
      isGrinding: Boolean(
        (fA.isGrinding && distToA <= 0.08) || (fB.isGrinding && distToB <= 0.08)
      ),
      pose: interpolatePose(fA.pose, fB.pose, alpha, distToA, distToB),
      bio,
    };
  } else {
    // NEVER bridge across lost-tracking gap
    sampled = {
      ...nearFrame,
      time: timeSec,
      tracked: false,
      isGrinding: false,
      pose: interpolatePose(fA.pose, fB.pose, alpha, distToA, distToB),
    };
  }

  return { frame: sampled, frameIdx: nearestIdx, lastValidAnchor };
}

/**
 * Selects the best supported WebCodecs VideoEncoder config for the requested format and dimensions.
 */
export async function selectVideoEncoderConfig(width, height, avgFps = 30, format = 'mp4', preferredAccel = null) {
  if (typeof VideoEncoder === 'undefined' || typeof VideoEncoder.isConfigSupported !== 'function') {
    return null;
  }

  const fps = Math.max(15, Math.min(120, Math.round(Number.isFinite(avgFps) ? avgFps : 30)));
  const pixels = width * height;
  const bitrate = Math.max(1_500_000, Math.min(20_000_000, Math.round(pixels * Math.min(60, Math.max(24, fps)) * 0.14)));

  let codecEntries;
  if (format === 'webm') {
    codecEntries = [
      { codec: 'vp09.00.10.08', muxerCodec: 'V_VP9', mime: 'video/webm;codecs=vp9' },
      { codec: 'vp8', muxerCodec: 'V_VP8', mime: 'video/webm;codecs=vp8' },
    ];
  } else {
    let avcCandidates;
    if (pixels <= 1280 * 720) {
      avcCandidates = ['avc1.42001f', 'avc1.4d001f', 'avc1.64001f', 'avc1.42E01E'];
    } else if (pixels <= 1920 * 1088) {
      avcCandidates = ['avc1.640028', 'avc1.4d0028', 'avc1.64002a', 'avc1.420028', 'avc1.4d001f'];
    } else {
      avcCandidates = ['avc1.640033', 'avc1.640034', 'avc1.4d0033', 'avc1.64002a', 'avc1.640028'];
    }
    codecEntries = [
      ...avcCandidates.map((c) => ({ codec: c, muxerCodec: 'avc', mime: `video/mp4;codecs=${c}`, isAvc: true })),
      { codec: 'vp09.00.10.08', muxerCodec: 'vp9', mime: 'video/mp4;codecs=vp09.00.10.08', isAvc: false },
    ];
  }

  const accelOrder = preferredAccel
    ? [preferredAccel]
    : ['prefer-hardware', 'no-preference', 'prefer-software'];

  for (const accel of accelOrder) {
    for (const entry of codecEntries) {
      const cfg = {
        codec: entry.codec,
        width,
        height,
        bitrate,
        framerate: fps,
        hardwareAcceleration: accel,
        latencyMode: 'quality',
      };
      if (entry.isAvc) {
        cfg.avc = { format: 'avc' };
      }
      try {
        const res = await VideoEncoder.isConfigSupported(cfg);
        if (res && res.supported) {
          return {
            config: res.config || cfg,
            muxerCodec: entry.muxerCodec,
            codec: entry.codec,
            mime: entry.mime,
            accel,
            bitrate,
          };
        }
      } catch {
        // try next codec/accel
      }
    }
  }
  return null;
}

/**
 * Decodes, speed-scales (via OfflineAudioContext), and encodes source audio track if supported.
 * Never fails the video export — returns structured status when unavailable or silent.
 */
export async function encodeAudioForExport(sourceFileOrBlob, options = {}) {
  const {
    format = 'mp4',
    exportSpeed = 1,
    expectedDurationSec = 1,
    sourceOffsetSec = 0,
    signal = { cancelled: false },
  } = options;

  if (!sourceFileOrBlob) return { audioStatus: 'no_source', chunks: [] };
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') {
    return { audioStatus: 'encoder_unsupported', chunks: [] };
  }
  const AudioCtx = typeof AudioContext !== 'undefined' ? AudioContext : (typeof webkitAudioContext !== 'undefined' ? webkitAudioContext : null);
  const OfflineCtx = typeof OfflineAudioContext !== 'undefined' ? OfflineAudioContext : (typeof webkitOfflineAudioContext !== 'undefined' ? webkitOfflineAudioContext : null);
  if (!AudioCtx || !OfflineCtx) {
    return { audioStatus: 'decoder_unsupported', chunks: [] };
  }

  let decodeCtx = null;
  let audioBuffer = null;
  try {
    const ab = await sourceFileOrBlob.arrayBuffer();
    decodeCtx = new AudioCtx();
    audioBuffer = await decodeCtx.decodeAudioData(ab);
  } catch {
    return { audioStatus: 'no_audio_track', chunks: [] };
  } finally {
    try { await decodeCtx?.close?.(); } catch { /* ignore */ }
  }

  if (!audioBuffer || audioBuffer.numberOfChannels === 0 || audioBuffer.length === 0) {
    return { audioStatus: 'no_audio_track', chunks: [] };
  }

  const numberOfChannels = Math.min(2, audioBuffer.numberOfChannels);
  const candidates = format === 'webm'
    ? [{ codec: 'opus', muxerCodec: 'A_OPUS', sampleRate: 48000, bitrate: 128_000 }]
    : [
        { codec: 'mp4a.40.2', muxerCodec: 'aac', sampleRate: audioBuffer.sampleRate === 44100 ? 44100 : 48000, bitrate: 128_000 },
        { codec: 'opus', muxerCodec: 'opus', sampleRate: 48000, bitrate: 128_000 },
      ];

  let chosen = null;
  for (const c of candidates) {
    try {
      const sup = await AudioEncoder.isConfigSupported({
        codec: c.codec,
        numberOfChannels,
        sampleRate: c.sampleRate,
        bitrate: c.bitrate,
      });
      if (sup && sup.supported) {
        chosen = { ...c, config: sup.config || c };
        break;
      }
    } catch {
      // try next audio codec
    }
  }
  if (!chosen) return { audioStatus: 'codec_unsupported', chunks: [] };

  // Render resampled & speed-synced audio buffer matching video duration
  const targetSamples = Math.max(1024, Math.ceil(expectedDurationSec * chosen.sampleRate));
  let rendered;
  try {
    const offCtx = new OfflineCtx(numberOfChannels, targetSamples, chosen.sampleRate);
    const srcNode = offCtx.createBufferSource();
    srcNode.buffer = audioBuffer;
    srcNode.playbackRate.value = exportSpeed;
    srcNode.connect(offCtx.destination);
    const safeOffset = Math.max(0, Math.min(audioBuffer.duration - 0.01, sourceOffsetSec));
    srcNode.start(0, safeOffset);
    rendered = await offCtx.startRendering();
  } catch {
    return { audioStatus: 'resample_failed', chunks: [] };
  }

  const chunks = [];
  let encoderError = null;
  const encoder = new AudioEncoder({
    output: (chunk, meta) => {
      chunks.push({ chunk, meta });
    },
    error: (err) => {
      encoderError = err;
    },
  });

  try {
    encoder.configure({
      codec: chosen.codec,
      numberOfChannels,
      sampleRate: chosen.sampleRate,
      bitrate: chosen.bitrate,
    });

    const chunkSize = 1024;
    const totalFrames = rendered.length;
    const planar = new Float32Array(chunkSize * numberOfChannels);

    for (let offset = 0; offset < totalFrames; offset += chunkSize) {
      if (signal.cancelled) break;
      if (encoderError) throw encoderError;
      const frames = Math.min(chunkSize, totalFrames - offset);
      const buf = frames === chunkSize ? planar : new Float32Array(frames * numberOfChannels);
      for (let ch = 0; ch < numberOfChannels; ch++) {
        const chData = rendered.getChannelData(ch);
        buf.set(chData.subarray(offset, offset + frames), ch * frames);
      }
      const timestampUs = Math.round((offset / chosen.sampleRate) * 1_000_000);
      const ad = new AudioData({
        format: 'f32-planar',
        sampleRate: chosen.sampleRate,
        numberOfFrames: frames,
        numberOfChannels,
        timestamp: timestampUs,
        data: buf,
      });
      encoder.encode(ad);
      ad.close();
    }

    await encoder.flush();
    if (encoderError) throw encoderError;
    return {
      audioStatus: 'encoded',
      chunks,
      muxerCodec: chosen.muxerCodec,
      codec: chosen.codec,
      numberOfChannels,
      sampleRate: chosen.sampleRate,
    };
  } catch (err) {
    return { audioStatus: 'encode_error', error: err?.message || String(err), chunks: [] };
  } finally {
    try { if (encoder.state !== 'closed') encoder.close(); } catch { /* ignore */ }
  }
}

async function encodeWithWebCodecs(video, analysis, renderFrameFn, timeline, dims, format, options) {
  const {
    rotationDeg = 0,
    includeAudio = false,
    sourceFile = null,
    overlays = null,
    showWatermark = false,
    mode = 'analyzed',
    signal = { cancelled: false },
    onProgress = () => {},
    preferredAccel = null,
    _testHookAfterFrame = null,
  } = options;

  const selected = await selectVideoEncoderConfig(dims.width, dims.height, timeline.avgFps, format, preferredAccel);
  if (!selected) {
    throw new Error('NO_WEBCODECS_CONFIG');
  }

  // Optionally prepare audio track BEFORE muxer creation so header tracks are declared up front
  let audioRes = { audioStatus: 'disabled', chunks: [] };
  if (includeAudio && sourceFile) {
    onProgress({ phase: 'audio', pct: 2, current: 0, total: timeline.frameCount, message: '오디오 트랙 동기화 인코딩 중…', engine: `webcodecs-${format}` });
    audioRes = await encodeAudioForExport(sourceFile, {
      format,
      exportSpeed: timeline.exportSpeed,
      expectedDurationSec: timeline.expectedDurationSec,
      sourceOffsetSec: timeline.frames[0]?.sourceTimeSec ?? 0,
      signal,
    });
    if (signal.cancelled) return { cancelled: true, engine: `webcodecs-${format}` };
  }

  const hasAudio = audioRes.audioStatus === 'encoded' && audioRes.chunks.length > 0;
  let muxer;
  let target;
  if (format === 'webm') {
    target = new WebmArrayBufferTarget();
    const muxCfg = {
      target,
      video: {
        codec: selected.muxerCodec,
        width: dims.width,
        height: dims.height,
        frameRate: Math.round(timeline.avgFps),
      },
      firstTimestampBehavior: 'offset',
    };
    if (hasAudio) {
      muxCfg.audio = {
        codec: audioRes.muxerCodec,
        numberOfChannels: audioRes.numberOfChannels,
        sampleRate: audioRes.sampleRate,
      };
    }
    muxer = new WebmMuxer(muxCfg);
  } else {
    target = new Mp4ArrayBufferTarget();
    const muxCfg = {
      target,
      video: {
        codec: selected.muxerCodec,
        width: dims.width,
        height: dims.height,
      },
      fastStart: 'in-memory',
      firstTimestampBehavior: 'offset',
    };
    if (hasAudio) {
      muxCfg.audio = {
        codec: audioRes.muxerCodec,
        numberOfChannels: audioRes.numberOfChannels,
        sampleRate: audioRes.sampleRate,
      };
    }
    muxer = new Mp4Muxer(muxCfg);
  }

  const { canvas: srcCanvas, ctx: srcCtx } = createAnalysisCanvas(dims.width, dims.height);
  const { canvas: outCanvas, ctx: outCtx } = createAnalysisCanvas(dims.width, dims.height);
  const videoChunks = [];
  let encoderError = null;
  let encodedVideoChunks = 0;

  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      encodedVideoChunks++;
      videoChunks.push({ chunk, meta });
      muxer.addVideoChunk(chunk, meta);
    },
    error: (err) => {
      encoderError = err;
    },
  });

  const startMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const rawDuration = Number.isFinite(video.duration) && video.duration > 0
    ? video.duration
    : timeline.sourceDurationSec;

  try {
    encoder.configure(selected.config);

    let lastKeyPtsUs = -Infinity;
    const keyIntervalUs = 2_000_000;
    const frames = timeline.frames;

    for (let i = 0; i < frames.length; i++) {
      if (signal.cancelled) {
        return { cancelled: true, engine: `webcodecs-${format}`, encodedFrames: i };
      }
      if (encoderError) throw encoderError;

      const entry = frames[i];
      const seekT = Math.min(Math.max(0, entry.sourceTimeSec), Math.max(0, rawDuration - 0.001));
      await seekVideo(video, seekT);
      if (video.readyState !== undefined && video.readyState < 2) {
        await waitForDecodedFrame(video, 1000);
      }

      drawVideoFrameRotated(srcCtx, video, dims.width, dims.height, rotationDeg);
      const sampled = sampleAnalysisAtTime(analysis, entry.sourceTimeSec);

      renderFrameFn(
        outCtx,
        srcCanvas,
        dims.width,
        dims.height,
        sampled.frameIdx,
        sampled.lastValidAnchor,
        mode === 'locked',
        {
          sampledFrame: sampled.frame,
          effectiveFrameIdx: sampled.frameIdx,
          overlayOverrides: overlays,
          showWatermark,
        }
      );

      if (typeof _testHookAfterFrame === 'function') {
        await _testHookAfterFrame(i, entry);
      }

      const vf = new VideoFrame(outCanvas, {
        timestamp: entry.outPtsUs,
        duration: entry.outDurationUs,
      });

      const keyFrame = i === 0 || (entry.outPtsUs - lastKeyPtsUs) >= keyIntervalUs;
      if (keyFrame) lastKeyPtsUs = entry.outPtsUs;

      // Backpressure to avoid excessive RAM usage on mobile devices
      while (encoder.encodeQueueSize > 4 && !signal.cancelled && !encoderError) {
        await new Promise((r) => setTimeout(r, 8));
      }
      if (signal.cancelled) {
        vf.close();
        return { cancelled: true, engine: `webcodecs-${format}`, encodedFrames: i };
      }
      if (encoderError) {
        vf.close();
        throw encoderError;
      }

      try {
        encoder.encode(vf, { keyFrame });
      } finally {
        vf.close();
      }

      const elapsedSec = ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startMs) / 1000;
      const done = i + 1;
      const etaSec = done > 1 ? ((elapsedSec / done) * (frames.length - done)) : null;
      const pct = Math.min(99, Math.round((done / frames.length) * 100));
      onProgress({
        phase: 'encoding',
        pct,
        current: done,
        total: frames.length,
        elapsedSec,
        etaSec,
        engine: `webcodecs-${format}`,
        codec: selected.codec,
        message: `프레임 인코딩 ${done}/${frames.length} (${pct}%)`,
      });
    }

    await encoder.flush();
    if (encoderError) throw encoderError;

    if (hasAudio) {
      for (const ac of audioRes.chunks) {
        muxer.addAudioChunk(ac.chunk, ac.meta);
      }
    }

    muxer.finalize();
    const buffer = target.buffer;
    const mimeType = format === 'webm' ? 'video/webm' : 'video/mp4';
    const ext = format === 'webm' ? 'webm' : 'mp4';
    const blob = new Blob([buffer], { type: mimeType });
    const elapsedSec = ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startMs) / 1000;

    return {
      cancelled: false,
      blob,
      ext,
      mimeType,
      engine: `webcodecs-${format}`,
      codec: selected.codec,
      accel: selected.accel,
      bitrate: selected.bitrate,
      width: dims.width,
      height: dims.height,
      frameCount: timeline.frameCount,
      encodedVideoChunks,
      sourceDurationSec: timeline.sourceDurationSec,
      expectedDurationSec: timeline.expectedDurationSec,
      exportSpeed: timeline.exportSpeed,
      avgFps: timeline.avgFps,
      isVFR: timeline.isVFR,
      timelineSource: timeline.source,
      audioStatus: audioRes.audioStatus,
      hasAudio,
      processingElapsedSec: elapsedSec,
    };
  } catch (err) {
    err.__encodedVideoChunks = encodedVideoChunks;
    throw err;
  } finally {
    try { if (encoder.state !== 'closed') encoder.close(); } catch { /* ignore */ }
    srcCanvas.width = 0;
    srcCanvas.height = 0;
    outCanvas.width = 0;
    outCanvas.height = 0;
  }
}

/**
 * Fallback exporter ONLY when WebCodecs VideoEncoder is completely unavailable.
 * Plays video in real time at exportSpeed so MediaRecorder wall-clock timestamps match true playback speed
 * (NEVER uses the old slow seek-inside-MediaRecorder loop).
 */
async function encodeWithRealtimeMediaRecorder(video, analysis, renderFrameFn, timeline, dims, options) {
  const {
    rotationDeg = 0,
    overlays = null,
    showWatermark = false,
    mode = 'analyzed',
    signal = { cancelled: false },
    onProgress = () => {},
  } = options;

  const { mimeType, ext } = pickSupportedVideoMimeType();
  const { canvas: srcCanvas, ctx: srcCtx } = createAnalysisCanvas(dims.width, dims.height);
  const { canvas: outCanvas, ctx: outCtx } = createAnalysisCanvas(dims.width, dims.height);

  const captureFps = Math.max(24, Math.min(60, Math.round(timeline.avgFps * timeline.exportSpeed)));
  const stream = outCanvas.captureStream(captureFps);
  stream.getAudioTracks().forEach((t) => stream.stop());

  const recorderOpts = mimeType ? { mimeType, videoBitsPerSecond: 3_000_000 } : { videoBitsPerSecond: 3_000_000 };
  const recorder = new MediaRecorder(stream, recorderOpts);
  const chunks = [];
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  const startMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const startT = timeline.frames[0]?.sourceTimeSec ?? 0;
  const endT = startT + timeline.sourceDurationSec;

  const stopPromise = new Promise((resolve) => {
    recorder.onstop = () => {
      const blob = new Blob(chunks, { type: mimeType || 'video/webm' });
      resolve(blob);
    };
  });

  try {
    await seekVideo(video, startT);
    await waitForDecodedFrame(video, 1000);
    video.playbackRate = timeline.exportSpeed;

    const renderNow = () => {
      drawVideoFrameRotated(srcCtx, video, dims.width, dims.height, rotationDeg);
      const sampled = sampleAnalysisAtTime(analysis, video.currentTime);
      renderFrameFn(
        outCtx,
        srcCanvas,
        dims.width,
        dims.height,
        sampled.frameIdx,
        sampled.lastValidAnchor,
        mode === 'locked',
        {
          sampledFrame: sampled.frame,
          effectiveFrameIdx: sampled.frameIdx,
          overlayOverrides: overlays,
          showWatermark,
        }
      );
    };

    renderNow();
    recorder.start();
    await video.play();

    await new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        try { video.pause(); } catch { /* ignore */ }
        resolve();
      };
      const tick = () => {
        if (finished) return;
        if (signal.cancelled || video.ended || video.currentTime >= endT - 0.01) {
          renderNow();
          done();
          return;
        }
        renderNow();
        const prog = Math.min(1, Math.max(0, (video.currentTime - startT) / Math.max(0.001, timeline.sourceDurationSec)));
        onProgress({
          phase: 'encoding',
          pct: Math.min(99, Math.round(prog * 100)),
          current: Math.round(prog * timeline.frameCount),
          total: timeline.frameCount,
          engine: 'mediarecorder-realtime',
          message: `실시간 호환 저장 ${Math.round(prog * 100)}%`,
        });
        if (typeof video.requestVideoFrameCallback === 'function') {
          video.requestVideoFrameCallback(tick);
        } else {
          requestAnimationFrame(tick);
        }
      };
      if (typeof video.requestVideoFrameCallback === 'function') {
        video.requestVideoFrameCallback(tick);
      } else {
        requestAnimationFrame(tick);
      }
    });

    if (recorder.state !== 'inactive') recorder.stop();
    const blob = await stopPromise;
    if (signal.cancelled) return { cancelled: true, engine: 'mediarecorder-realtime' };

    const elapsedSec = ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startMs) / 1000;
    return {
      cancelled: false,
      blob,
      ext,
      mimeType: mimeType || 'video/webm',
      engine: 'mediarecorder-realtime',
      codec: mimeType || 'webm',
      width: dims.width,
      height: dims.height,
      frameCount: timeline.frameCount,
      sourceDurationSec: timeline.sourceDurationSec,
      expectedDurationSec: timeline.expectedDurationSec,
      exportSpeed: timeline.exportSpeed,
      avgFps: timeline.avgFps,
      isVFR: timeline.isVFR,
      timelineSource: timeline.source,
      audioStatus: 'fallback_silent',
      hasAudio: false,
      processingElapsedSec: elapsedSec,
    };
  } finally {
    stream.getTracks().forEach((t) => t.stop());
    srcCanvas.width = 0;
    srcCanvas.height = 0;
    outCanvas.width = 0;
    outCanvas.height = 0;
  }
}

/**
 * Exports analyzed or barbell-locked video with exact source PTS preservation.
 * Default speed is ALWAYS 1x original speed regardless of preview playbackRate.
 * Never aborts on lost tracking frames or missing pose data.
 */
export async function exportRenderedVideo(video, analysis, renderFrameFn, options = {}) {
  const {
    mode = 'analyzed', // 'analyzed' | 'locked'
    format = 'mp4', // 'mp4' | 'webm'
    speed = 1, // strictly independent of video.playbackRate!
    resolution = 'original', // 'original' | '1080p' | '720p'
    includeAudio = false,
    overlays = null,
    showWatermark = false,
    trimOnly = false,
    trimStart = 0,
    trimEnd = null,
    rotationDeg = 0,
    sourceTimeline = null,
    sourceFile = null,
    autoDownload = true,
    signal = { cancelled: false },
    onProgress = () => {},
    _testHookAfterFrame = null,
  } = options;

  if (!video || !analysis) {
    throw new Error('내보낼 영상 또는 분석 데이터가 없습니다.');
  }

  const origTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
  const origRate = Number.isFinite(video.playbackRate) ? video.playbackRate : 1;
  const wasPaused = video.paused;
  try { video.pause(); } catch { /* ignore */ }

  try {
    // Step 0: Preflight pixel-access check BEFORE configuring VideoEncoder
    const preflight = validatePixelAccess(video, { rotationDeg });
    if (!preflight.ok) {
      const info = classifyPixelAccessError(
        preflight.isSecurityError ? { name: preflight.reason, message: preflight.message } : preflight.reason,
        { sourceType: 'local_blob' }
      );
      const err = new Error(info.messageKo || '영상 픽셀에 접근할 수 없습니다.');
      err.code = info.code;
      throw err;
    }

    const rawDuration = Number.isFinite(sourceTimeline?.exactDurationSec) && sourceTimeline.exactDurationSec > 0
      ? sourceTimeline.exactDurationSec
      : (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0);

    const dims = computeExportDimensions(
      video.videoWidth || analysis.width || 640,
      video.videoHeight || analysis.height || 480,
      rotationDeg,
      resolution
    );

    const timeline = buildExportTimeline(sourceTimeline, analysis, rawDuration, {
      speed,
      trimOnly,
      trimStart,
      trimEnd,
      fallbackFps: sourceTimeline?.avgFps || options.fps || 30,
    });

    if (timeline.frameCount === 0) {
      throw new Error('내보낼 프레임이 없습니다.');
    }

    const hasWebCodecs = typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';
    let result;

    if (hasWebCodecs) {
      try {
        result = await encodeWithWebCodecs(video, analysis, renderFrameFn, timeline, dims, format, {
          rotationDeg: dims.rotation,
          includeAudio,
          sourceFile,
          overlays,
          showWatermark,
          mode,
          signal,
          onProgress,
          _testHookAfterFrame,
        });
      } catch (err) {
        if (signal.cancelled) return { cancelled: true };
        // Automatic software fallback if hardware encoder failed before producing any chunks
        if ((err.__encodedVideoChunks ?? 0) === 0 && err.message !== 'NO_WEBCODECS_CONFIG') {
          onProgress({ phase: 'encoding', pct: 0, current: 0, total: timeline.frameCount, message: '소프트웨어 인코더로 전환 중…' });
          try {
            result = await encodeWithWebCodecs(video, analysis, renderFrameFn, timeline, dims, format, {
              rotationDeg: dims.rotation,
              includeAudio,
              sourceFile,
              overlays,
              showWatermark,
              mode,
              signal,
              onProgress,
              preferredAccel: 'prefer-software',
              _testHookAfterFrame,
            });
          } catch (swErr) {
            if (swErr.message === 'NO_WEBCODECS_CONFIG' && typeof MediaRecorder !== 'undefined') {
              result = await encodeWithRealtimeMediaRecorder(video, analysis, renderFrameFn, timeline, dims, {
                rotationDeg: dims.rotation, overlays, showWatermark, mode, signal, onProgress,
              });
            } else {
              throw swErr;
            }
          }
        } else if (err.message === 'NO_WEBCODECS_CONFIG' && typeof MediaRecorder !== 'undefined') {
          result = await encodeWithRealtimeMediaRecorder(video, analysis, renderFrameFn, timeline, dims, {
            rotationDeg: dims.rotation, overlays, showWatermark, mode, signal, onProgress,
          });
        } else {
          throw err;
        }
      }
    } else if (typeof MediaRecorder !== 'undefined') {
      result = await encodeWithRealtimeMediaRecorder(video, analysis, renderFrameFn, timeline, dims, {
        rotationDeg: dims.rotation, overlays, showWatermark, mode, signal, onProgress,
      });
    } else {
      throw new Error('이 브라우저는 영상 인코딩(WebCodecs / MediaRecorder)을 지원하지 않습니다.');
    }

    if (result.cancelled) {
      return result;
    }

    const speedTag = Math.abs(timeline.exportSpeed - 1) > 0.01 ? `_${timeline.exportSpeed}x` : '';
    const filename = `barpath_${mode}_${analysis.exerciseId}${speedTag}_${Date.now()}.${result.ext}`;
    if (autoDownload && result.blob) {
      triggerDownload(result.blob, filename);
    }

    onProgress({
      phase: 'done',
      pct: 100,
      current: timeline.frameCount,
      total: timeline.frameCount,
      engine: result.engine,
      message: `저장 완료 (${timeline.expectedDurationSec.toFixed(2)}초 · ${timeline.exportSpeed}x)`,
    });

    return { ...result, filename };
  } finally {
    try {
      video.playbackRate = origRate;
      if (Number.isFinite(origTime)) video.currentTime = origTime;
      if (!wasPaused) video.play?.().catch(() => {});
    } catch {
      // ignore restore errors
    }
  }
}
