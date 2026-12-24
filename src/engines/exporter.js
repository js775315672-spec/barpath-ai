/**
 * Export Engine:
 * - Silent MP4/WebM analyzed overlay video (from frame 0 to end, never aborts on lost tracking)
 * - Silent MP4/WebM barbell-locked video (with blurred margins)
 * - PNG snapshot
 * - Frame-level CSV
 * - Rep-level CSV
 * - Session JSON & Project JSON (export + restore)
 */

import { fmtNum } from '../utils/format.js';
import { pickSupportedVideoMimeType, drawVideoFrameRotated, seekVideo } from './videoEngine.js';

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

/**
 * Exports full analyzed or barbell-locked silent video (no audio track).
 * Iterates frame 0..end and never aborts if tracking was lost on any frames.
 */
export async function exportRenderedVideo(video, analysis, renderFrameFn, options = {}) {
  const {
    mode = 'analyzed', // 'analyzed' | 'locked'
    fps = 24,
    rotationDeg = 0,
    onProgress = () => {},
  } = options;

  const { mimeType, ext } = pickSupportedVideoMimeType();
  const width = analysis.width || 640;
  const height = analysis.height || 480;

  const outCanvas = document.createElement('canvas');
  outCanvas.width = width;
  outCanvas.height = height;
  const outCtx = outCanvas.getContext('2d');

  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = width;
  srcCanvas.height = height;
  const srcCtx = srcCanvas.getContext('2d');

  // Strictly video-only stream (no audio track)
  const stream = outCanvas.captureStream(fps);
  stream.getAudioTracks().forEach((t) => stream.stop());

  const recorderOpts = mimeType ? { mimeType, videoBitsPerSecond: 2_800_000 } : { videoBitsPerSecond: 2_800_000 };
  const recorder = new MediaRecorder(stream, recorderOpts);
  const chunks = [];
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  const donePromise = new Promise((resolve) => {
    recorder.onstop = () => {
      const blob = new Blob(chunks, { type: mimeType || 'video/webm' });
      const filename = `barpath_${mode}_${analysis.exerciseId}_${Date.now()}.${ext}`;
      triggerDownload(blob, filename);
      resolve({ blob, filename, ext, mimeType: mimeType || 'video/webm' });
    };
  });

  recorder.start();
  const frames = analysis.frames;
  let lastValidAnchor = null;

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (f.tracked && Number.isFinite(f.rawX) && Number.isFinite(f.rawY)) {
      lastValidAnchor = { x: f.rawX, y: f.rawY };
    }
    await seekVideo(video, f.time);
    drawVideoFrameRotated(srcCtx, video, width, height, rotationDeg);
    renderFrameFn(outCtx, srcCanvas, width, height, i, lastValidAnchor, mode === 'locked');
    onProgress({ pct: Math.round(((i + 1) / frames.length) * 100), current: i + 1, total: frames.length });
    await new Promise((r) => setTimeout(r, Math.max(8, Math.round(1000 / Math.max(20, fps)))));
  }

  recorder.stop();
  return donePromise;
}
