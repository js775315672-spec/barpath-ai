import './styles/main.css';
import { EXERCISE_LIST, getExerciseProfile } from './engines/exerciseProfiles.js';
import { calibrateByPlateDiameter, calibrateByPlateEllipse, calibrateByTwoPoints, scaleCalibrationForWidth } from './engines/calibration.js';
import { detectPlateCandidates, estimatePlateRadiusAtPoint, extractGrayscale } from './engines/tracker.js';
import { PoseAIEngine, computeManualAngle, toPoseLabSchema } from './engines/poseAI.js';
import {
  analyzeVideoFrames,
  checkRemoteVideoCORS,
  classifyPixelAccessError,
  drawVideoFrameRotated,
  extractFrameGrayscaleSafe,
  getRotatedDimensions,
  materializeSafeLocalBlob,
  pickSupportedVideoMimeType,
  prepareVideoElement,
  releaseVideoElement,
  retrackFromCorrectedFrame,
  seekVideo,
  validatePixelAccess,
  waitForDecodedFrame,
} from './engines/videoEngine.js';
import { runPostProcessing } from './engines/pipeline.js';
import {
  analyzeBackupImport,
  buildPersonalProfile,
  deleteSession,
  exportBackupJSON,
  getAllSessions,
  importBackupJSON,
  saveSession,
  toggleSessionTier,
} from './engines/personalLearning.js';
import {
  buildExportTimeline,
  computeExportDimensions,
  exportCanvasPNG,
  exportFrameCSV,
  exportProjectJSON,
  exportRenderedVideo,
  exportRepCSV,
  exportSessionJSON,
} from './engines/exporter.js';
import { extractSourceVideoTimeline } from './engines/mp4Timeline.js';
import { generateSyntheticDemoVideo } from './utils/demoGenerator.js';
import { escapeHtml, fmtDeg, fmtDistMm, fmtNum, fmtPct, fmtTime, fmtVel } from './utils/format.js';
import { renderOverlayFrame } from './ui/canvasRenderer.js';
import { renderAnalysisTab } from './ui/analysisTab.js';
import { renderHistoryTab } from './ui/historyTab.js';
import { renderAITab } from './ui/aiTab.js';
import { renderMiniSparklineSVG } from './ui/charts.js';
import { calculatePlateLoading } from './engines/plateCalculator.js';

const APP_VERSION = '8.0.0';
const poseEngine = new PoseAIEngine();

const state = {
  activeTab: 'video',
  memberCode: localStorage.getItem('barpath_member_code') || 'ME-01',
  exerciseId: 'deadlift',
  machineId: '',
  poseRunningMode: 'VIDEO',
  enableRotationRescue: true,
  manualLifterRoi: null,
  lifterRoiStart: null,
  lastPoseDiagnostics: null,
  lastTrackerDiagnostics: null,
  loadKg: null,
  videoId: null,
  analysisId: null,
  activeJobId: null,
  timingQuality: 'exact',
  videoFile: null,
  videoName: '',
  videoUrl: null,
  isDemoVideo: false,
  duration: 0,
  videoW: 640,
  videoH: 480,
  analysisWidth: 640,
  analysisHeight: 480,
  rotationDeg: 0,
  tiltDeg: 0,
  fps: 24,
  trimStart: 0,
  trimEnd: null,
  playbackRate: 1,
  isPlaying: false,
  currentFrameIdx: 0,
  currentVideoTime: 0,
  playStopFrame: null,

  toolMode: 'target', // 'target' | 'cal_plate' | 'cal_2pt' | 'angle' | 'rail_axis' | 'none'
  targetPoint: null,
  railAxis: null,
  railPoints: [],
  calPoints: [],
  calTwoPtMm: 1000,
  plateDiameterMm: 450,
  calibration: null,
  plateCandidates: [],
  manualAnglePts: [],
  manualAngleDeg: null,
  loupePos: null,

  analysisMode: 'precision', // 'preview' | 'precision'
  autoSaveEnabled: true,
  toolsOpen: false,
  lastAnalyzeError: null,
  lastAnalysisMeta: null,
  lastRefIdx: null,
  hudPosition: 'tl', // 'tl' | 'tr' | 'bl' | 'br'
  hudOpacity: 0.68,
  offlineStatus: { appReady: false, aiReady: false, aiCachedCount: 0, aiTotalCount: 0, labelKo: '확인 중' },
  poseStatusInfo: poseEngine.getStatusInfo(),
  subjective: {
    rpe: null,
    rir: null,
    condition: null,
    targetReps: null,
    goal: 'hypertrophy',
    restSec: null,
    plateStepKg: 2.5,
  },
  manualPoseOverrides: {},
  manualPoseHistory: [],
  manualPoseJoint: 'elbow',
  backupPreview: null,
  editingSessionId: null,
  tabScrollPos: {},

  trackerEngine: 'focus',
  patchRadius: 18,
  searchRadius: 38,
  stabilizationEnabled: true,
  poseAIEnabled: true,
  sideMode: 'auto',

  barbellLock: false,
  lockZoom: 1.15,
  blurMargins: true,
  compareMode: false,
  compareSplit: 0.5,

  overlays: {
    barpath: true,
    refLines: true,
    skeleton: true,
    jointAngles: true,
    momentArm: true,
    sticking: true,
    plateBox: true,
    baselinePose: false,
    hud: true,
  },

  plateBarKg: 20,
  phaseRepIdx: 0,

  analyzing: false,
  exporting: false,
  exportSignal: { cancelled: false },
  lastExportMeta: null,
  sourceTimeline: null,
  exportOptions: {
    speed: 1,
    resolution: 'original',
    format: 'mp4',
    includeAudio: false,
    showWatermark: false,
    trimOnly: false,
    barbellLock: false,
    overlays: {
      barpath: true,
      skeleton: true,
      jointAngles: true,
      hud: true,
      sticking: true,
      momentArm: true,
      refLines: true,
      plateBox: true,
      baselinePose: false,
    },
  },
  analyzeSignal: { cancelled: false },
  analyzePct: 0,
  analyzeMessage: '',
  trackingCache: new Map(),
  trackingCacheHits: 0,

  rawFrames: null,
  manualBoundaries: null,
  analysis: null,

  sessions: [],
  personalProfile: null,
  historyExerciseFilter: 'deadlift',
  historyTierFilter: 'all',

  chartOpts: {
    showKnee: true,
    showHip: true,
    showTrunk: false,
    showAnkle: false,
    showElbow: true,
    showShoulder: true,
    showForearm: false,
    showAccel: false,
    bpMode: 'all',
    bpRep: 1,
    zoomStart: 0,
    zoomEnd: 100,
  },
  videoSourceType: 'local_file', // 'local_file' | 'local_blob' | 'remote_url'
  pixelAccessStatus: null,
};

let activeVideo = prepareVideoElement({ isRemoteUrl: false });
let videoDisplayCanvas = null;
let videoDisplayCtx = null;
let displayCanvas = null;
let displayCtx = null;
let videoFrameBufCanvas = document.createElement('canvas');
videoFrameBufCanvas.width = 640;
videoFrameBufCanvas.height = 480;
let videoFrameBufCtx = videoFrameBufCanvas.getContext('2d');
const pendingRevokeUrls = new Set();

function safeRevokeObjectUrl(url) {
  if (!url || !String(url).startsWith('blob:')) return;
  if (state.analyzing || state.exporting || url === state.videoUrl) {
    pendingRevokeUrls.add(url);
    return;
  }
  try {
    URL.revokeObjectURL(url);
  } catch {
    // ignore
  }
}

function flushPendingRevokeUrls() {
  if (state.analyzing || state.exporting) return;
  for (const url of Array.from(pendingRevokeUrls)) {
    if (url !== state.videoUrl) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
      pendingRevokeUrls.delete(url);
    }
  }
}

function recreateVideoDisplayCanvases(w = state.analysisWidth, h = state.analysisHeight) {
  const safeW = Math.max(1, Math.round(Number.isFinite(w) ? w : 640));
  const safeH = Math.max(1, Math.round(Number.isFinite(h) ? h : 480));
  // Recreate offscreen display frame buffer (never clears taint via clearRect)
  videoFrameBufCanvas = document.createElement('canvas');
  videoFrameBufCanvas.width = safeW;
  videoFrameBufCanvas.height = safeH;
  videoFrameBufCtx = videoFrameBufCanvas.getContext('2d');

  // Recreate visible video display canvas cleanly in DOM
  const existing = document.getElementById('videoDisplayCanvas');
  if (existing && existing.parentNode) {
    const fresh = document.createElement('canvas');
    fresh.id = 'videoDisplayCanvas';
    fresh.className = 'stage-video-canvas';
    fresh.width = safeW;
    fresh.height = safeH;
    existing.parentNode.replaceChild(fresh, existing);
    videoDisplayCanvas = fresh;
    videoDisplayCtx = fresh.getContext('2d');
  } else if (existing) {
    existing.width = safeW;
    existing.height = safeH;
    videoDisplayCanvas = existing;
    videoDisplayCtx = existing.getContext('2d');
  }
}

function renderErrorBanner(errInfo) {
  const box = document.getElementById('analysisErrorBanner');
  if (!box) return;
  if (!errInfo) {
    box.style.display = 'none';
    box.innerHTML = '';
    return;
  }
  const title = errInfo.titleKo || errInfo.errorTitle || '영상 분석 실패';
  const msg = errInfo.messageKo || errInfo.errorMessage || '분석을 진행할 수 없습니다.';
  const hint = errInfo.hintKo || errInfo.errorHint || '';
  const raw = errInfo.rawMessage || errInfo.rawError || '';
  const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  box.style.display = 'flex';
  box.innerHTML = `
    <div class="analysis-error-title">⚠ ${esc(title)}</div>
    <div class="analysis-error-msg">${esc(msg)}</div>
    ${hint ? `<div class="analysis-error-hint">해결 방법: ${esc(hint)}</div>` : ''}
    ${raw ? `<div class="analysis-error-raw">세부 오류: ${esc(raw)}</div>` : ''}
    <div class="analysis-error-actions">
      <button type="button" class="btn btn-sm btn-primary" id="btnErrPickLocal">로컬 영상 다시 선택</button>
      <button type="button" class="btn btn-sm" id="btnErrDismiss">닫기</button>
    </div>
  `;
  document.getElementById('btnErrPickLocal')?.addEventListener('click', () => {
    document.getElementById('inpVideoFile')?.click();
  });
  document.getElementById('btnErrDismiss')?.addEventListener('click', () => {
    renderErrorBanner(null);
  });
}

let rafId = null;
let vfcId = null;
let cameraStream = null;
let cameraRecorder = null;
let toastTimer = null;

function showToast(msg, duration = 2600) {
  const el = document.getElementById('toastBox');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), duration);
}

function buildAppShell() {
  const app = document.getElementById('app');
  app.innerHTML = `
    <div class="app-shell">
      <header class="topbar">
        <div class="brand">
          <span class="brand-dot" aria-hidden="true"></span>
          <span class="brand-name">BARPATH AI</span>
          <span class="brand-sub">v8.0 · MAX CORE</span>
        </div>
        <div class="topbar-controls">
          <select id="selExercise" class="top-select" aria-label="운동 종목 선택">
            ${EXERCISE_LIST.map((ex) => `<option value="${ex.id}" ${ex.id === state.exerciseId ? 'selected' : ''}>${ex.nameKo}</option>`).join('')}
          </select>
          <label class="load-wrap" title="사용 중량 (kg)">
            <input id="inpLoadKg" class="top-input load-input" type="number" min="0" step="2.5" value="${state.loadKg ?? ''}" placeholder="중량" aria-label="중량 kg" />
            <span>kg</span>
          </label>
          <span class="top-time tabular" id="topTimeReadout">00:00</span>
          <button id="btnMemberPill" class="member-pill" type="button" title="회원 코드">${state.memberCode}</button>
        </div>
      </header>

      <main class="main-content">
        <!-- TAB 1: VIDEO (Video-First Mobile Redesign) -->
        <section id="tab-video" class="tab-panel active">
          <div class="video-layout">
            <!-- Primary Column: Video Stage + Playback + Immediate 6-Metrics + CTA + Overlays -->
            <div class="card stage-card">
              <!-- Slim 1-row primary action strip -->
              <div class="stage-action-bar">
                <label class="btn btn-sm btn-primary" style="cursor:pointer;">
                  영상 열기
                  <input type="file" id="inpVideoFile" accept="video/*" style="display:none;" />
                </label>
                <button id="btnModeTarget" class="btn btn-sm active" type="button">원판 지정</button>
                <button id="btnModeCalPlate" class="btn btn-sm" type="button">450mm 보정</button>
                <button id="btnToggleTools" class="btn btn-sm btn-more" type="button" aria-expanded="false">⋯ 도구</button>
              </div>

              <!-- Video Stage with overlaid status, interactive calibration shortcut, and top-right fullscreen icon -->
              <div class="canvas-wrapper" id="stageWrapper">
                <canvas id="videoDisplayCanvas" class="stage-video-canvas" width="640" height="480" aria-hidden="true"></canvas>
                <canvas id="mainCanvas" class="stage-overlay-canvas" width="640" height="480"></canvas>
                <div class="mode-banner" id="modeBanner">
                  <span class="status-chip" id="chipStatus">대기</span>
                  <div class="mode-banner-right">
                    <button type="button" class="status-chip yellow clickable-chip" id="chipCal" title="눌러서 원판 지름 보정">보정 필요</button>
                    <button type="button" class="fs-icon-btn" id="btnFullscreen" title="전체화면" aria-label="전체화면">⛶</button>
                  </div>
                </div>
                <div class="canvas-empty" id="stageEmpty">
                  <strong>운동 영상을 불러오거나 촬영하세요</strong>
                  <span style="font-size:12px;">영상 선택 → 원판 중심 터치 → 보정 → 자동 분석</span>
                  <div style="display:flex; gap:8px; margin-top:4px; flex-wrap:wrap; justify-content:center;">
                    <label class="btn btn-primary" style="cursor:pointer;">
                      갤러리에서 불러오기
                      <input type="file" id="inpVideoFileEmpty" accept="video/*" style="display:none;" />
                    </label>
                    <button class="btn btn-sky" id="btnLoadDemoEmpty" type="button">데모 영상 (3회 데드리프트)</button>
                  </div>
                </div>
              </div>

              <!-- Demo separation banner -->
              <div class="demo-strip" id="demoBanner">
                <span>⚠ 데모 모드 · 기록/개인 학습에 반영되지 않음</span>
              </div>

              <!-- Inline quick calibration bar when user taps calibration chip or button -->
              <div class="inline-cal-pop" id="inlineCalBar">
                <div class="cal-chip-row" style="justify-content:space-between;">
                  <span style="color:var(--yellow); font-weight:700;">거리 보정</span>
                  <div style="display:flex; gap:4px; align-items:center;">
                    <input id="inpQuickRefMm" type="number" value="450" min="10" step="5" style="width:62px; height:26px; background:var(--bg-control); color:var(--text); border:1px solid var(--border); border-radius:4px; padding:0 4px;" aria-label="원판 지름 mm" />
                    <span>mm</span>
                    <button id="btnCancelCal" class="btn btn-sm" style="height:26px;" type="button">닫기</button>
                  </div>
                </div>
                <div class="cal-chip-row">
                  ${[450, 350, 225, 200].map((d) => `<button type="button" class="btn btn-sm" data-plate-preset="${d}" style="height:25px;">${d}</button>`).join('')}
                  <button id="btnCalSemiAuto" class="btn btn-sm btn-sky" style="height:25px;" type="button">반자동(중심터치)</button>
                  <button id="btnCalAutoQuick" class="btn btn-sm btn-yellow" style="height:25px;" type="button">자동 검출</button>
                  <button id="btnCalClear" class="btn btn-sm btn-danger" style="height:25px;" type="button">해제</button>
                </div>
              </div>

              <!-- Compact Timeline & Playback Controls -->
              <div class="timeline-box">
                <div class="scrubber-wrap">
                  <div class="scrubber-markers" id="scrubberMarkers"></div>
                  <input type="range" id="timelineScrubber" class="scrubber-input" min="0" max="100" step="0.01" value="0" aria-label="타임라인 탐색" />
                </div>

                <div class="playback-row">
                  <div class="playback-left">
                    <button id="btnPrevFrame" class="btn btn-sm btn-icon" type="button" title="이전 프레임" aria-label="이전 프레임">◀</button>
                    <button id="btnPlayPause" class="btn btn-sm" type="button" style="min-width:66px;">▶ 재생</button>
                    <button id="btnNextFrame" class="btn btn-sm btn-icon" type="button" title="다음 프레임" aria-label="다음 프레임">▶</button>
                    <span class="time-readout tabular" id="timeReadout">00:00 / 00:00</span>
                  </div>
                  <div class="playback-right">
                    ${[0.25, 0.5, 1, 2].map((r) => `<button class="btn btn-sm ${r === 1 ? 'active' : ''}" data-rate="${r}" type="button">${r}x</button>`).join('')}
                  </div>
                </div>

                <div class="rep-jump-row" id="repJumpRow"></div>
              </div>

              <!-- Immediate 6-Metric Instrument Strip (3x2 on mobile, 6x1 on tablet/desktop) -->
              <div class="metric-strip-6" id="videoQuickKpi">
                <div class="metric-cell"><span class="metric-cell-label">평균속도</span><span class="metric-cell-val green" id="qkMean">—</span></div>
                <div class="metric-cell"><span class="metric-cell-label">최대속도</span><span class="metric-cell-val sky" id="qkPeak">—</span></div>
                <div class="metric-cell"><span class="metric-cell-label">ROM</span><span class="metric-cell-val" id="qkRom">—</span></div>
                <div class="metric-cell"><span class="metric-cell-label">반복</span><span class="metric-cell-val" id="qkReps">—</span></div>
                <div class="metric-cell"><span class="metric-cell-label">속도손실</span><span class="metric-cell-val" id="qkLoss">—</span></div>
                <div class="metric-cell"><span class="metric-cell-label">수평편차</span><span class="metric-cell-val yellow" id="qkErr">—</span></div>
              </div>
              <div class="lift-sub-strip" id="videoLiftSubStrip" style="display:none;">
                <div class="lift-sub-cell"><span>스티킹</span><strong id="qkStickRom" style="color:var(--red);">—</strong></div>
                <div class="lift-sub-cell"><span>ROM 유지율</span><strong id="qkRomRet" style="color:var(--green);">—</strong></div>
                <div class="lift-sub-cell"><span>최대 가속도</span><strong id="qkPeakAcc" style="color:var(--sky);">—</strong></div>
              </div>
              <div class="mini-sparkline-box" id="videoMiniSparkline" style="display:none;"></div>
              <div class="mode-precision-note" id="modePrecisionNote"></div>
              <button type="button" class="video-rec-banner" id="videoRecBanner" style="display:none;"></button>

              <!-- Analysis Mode (Fast Preview / Standard / Precision) & Auto-Save -->
              <div class="analyze-mode-row">
                <div class="seg-toggle" role="group" aria-label="분석 모드 선택">
                  <button type="button" class="seg-btn" id="btnModePreview" data-amode="preview">빠른 분석</button>
                  <button type="button" class="seg-btn" id="btnModeStandard" data-amode="standard">표준</button>
                  <button type="button" class="seg-btn active" id="btnModePrecision" data-amode="precision">정밀 분석</button>
                </div>
                <button type="button" class="btn btn-sm active" id="btnToggleAutoSave" style="height:30px; font-size:11px;">자동 저장 ON</button>
              </div>
              <div class="machine-rail-row" id="machineRailRow" style="display:none; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:6px; margin-top:4px; padding:5px 8px; border-radius:8px; background:var(--bg-elevated); border:1px solid var(--border); font-size:11px;">
                <span id="lblMachineRailStatus" style="color:var(--sky);">레일축: 분석 시 자동 감지</span>
                <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
                  <input id="inpMachineId" type="text" maxlength="24" placeholder="기구 ID (예: HS-01)" aria-label="기구 ID" value="${escapeHtml(state.machineId)}" style="width:118px; min-height:26px; padding:2px 6px; font-size:11px; border-radius:6px; border:1px solid var(--border); background:var(--bg); color:var(--text);" />
                  <button type="button" class="btn btn-sm btn-sky" id="btnModeRailQuick" style="min-height:26px; padding:2px 8px; font-size:11px;">수동 A→B 지정</button>
                </div>
              </div>

              <div id="analysisErrorBanner" class="analysis-error-banner" style="display:none;" role="alert"></div>

              <!-- Primary Analyze / Stop CTA -->
              <div class="cta-main-row">
                <button id="btnAnalyze" class="btn btn-primary cta-analyze" type="button">자동 분석 시작</button>
                <button id="btnStopAnalyze" class="btn btn-danger" type="button" style="display:none; min-width:86px; height:40px;">중지</button>
              </div>
              <div class="progress-wrap" id="progressWrap" style="display:none;">
                <div class="progress-track"><div class="progress-fill" id="progressFill" style="width:0%"></div></div>
                <div class="progress-label">
                  <span id="progressMsg">대기 중</span>
                  <span id="progressPct" class="tabular">0%</span>
                </div>
              </div>

              <!-- Individual Overlay Toggle Chips -->
              <div class="overlay-chip-row" aria-label="오버레이 개별 설정">
                <button id="btnBarbellLock" class="btn btn-sm" type="button">바벨 고정</button>
                <button class="btn btn-sm active" data-ov="barpath" type="button">바패스</button>
                <button class="btn btn-sm active" data-ov="plateBox" type="button">원판 박스</button>
                <button class="btn btn-sm active-sky" data-ov="skeleton" type="button">AI 골격</button>
                <button class="btn btn-sm" data-ov="baselinePose" type="button">기준 자세</button>
                <button class="btn btn-sm active-sky" data-ov="jointAngles" type="button">관절각</button>
                <button class="btn btn-sm active" data-ov="hud" type="button">속도 HUD</button>
                <button class="btn btn-sm active-yellow" data-ov="momentArm" type="button">모멘트암</button>
                <button class="btn btn-sm active-yellow" data-ov="refLines" type="button">기준선</button>
                <button class="btn btn-sm active" data-ov="sticking" type="button">스티킹</button>
                <button id="btnCompareMode" class="btn btn-sm" type="button">비교</button>
              </div>

              <!-- Contextual Barbell Lock zoom slider -->
              <div class="lock-inline-row" id="lockInlineRow">
                <span>확대</span>
                <input id="rngLockZoom" type="range" min="1.0" max="2.4" step="0.05" value="${state.lockZoom}" />
                <span class="slider-val" id="valLockZoom">${state.lockZoom.toFixed(2)}x</span>
                <button id="btnBlurMargins" class="btn btn-sm active" style="height:24px; font-size:10px;" type="button">여백 블러 ON</button>
              </div>
              <div class="slider-row" id="rowCompareSplit" style="display:none; margin-top:4px;">
                <span>비교 분할</span>
                <input id="rngCompareSplit" type="range" min="0.1" max="0.9" step="0.02" value="0.5" />
                <span class="slider-val" id="valCompareSplit">50%</span>
              </div>
            </div>

            <!-- Secondary Tools Drawer (Collapsible on mobile, side column on desktop) -->
            <div class="control-stack tools-drawer" id="toolsDrawer">
              <!-- Input & Auxiliary Tools -->
              <div class="card">
                <div class="card-header">
                  <h3 class="card-title">보조 입력 · 방향 보정</h3>
                  <span class="card-meta" id="lblTargetCoord">미지정</span>
                </div>
                <div class="control-grid-2" style="margin-bottom:6px;">
                  <button id="btnOpenCamera" class="btn btn-sm" type="button">카메라 촬영</button>
                  <button id="btnLoadDemo" class="btn btn-sm btn-sky" type="button">데모 영상</button>
                  <button id="btnRotate90" class="btn btn-sm" type="button">↻ 90° 회전</button>
                  <button id="btnRotate180" class="btn btn-sm" type="button">⇅ 180° 회전</button>
                </div>
                <div class="control-grid-2">
                  <button id="btnAutoPlate" class="btn btn-sm btn-yellow" type="button">원판 자동 검출</button>
                  <button id="btnModeCal2pt" class="btn btn-sm" type="button">두 지점 거리 보정</button>
                </div>
                <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">
                  <button id="btnModeRailAxis" class="btn btn-sm" type="button">레일 축 지정 (A→B)</button>
                  <button id="btnModeRailCal" class="btn btn-sm btn-yellow" type="button">머신 거리 보정</button>
                  <button id="btnClearRailAxis" class="btn btn-sm" type="button">축 지우기</button>
                  <button id="btnModeAngle" class="btn btn-sm" type="button">수동 관절각</button>
                  <button id="btnClearAngle" class="btn btn-sm" type="button">각도 지우기</button>
                  <button id="btnModeManualPose" class="btn btn-sm" type="button">수동 관절 보정</button>
                  <select id="selManualJoint" class="top-select" style="height:29px;" aria-label="보정할 관절 선택">
                    <option value="shoulder">어깨</option>
                    <option value="elbow" selected>팔꿈치</option>
                    <option value="wrist">손목</option>
                    <option value="hip">고관절</option>
                    <option value="knee">무릎</option>
                    <option value="ankle">발목</option>
                  </select>
                  <button id="btnCorrectTrackFrame" class="btn btn-sm btn-yellow" type="button" title="현재 프레임 원판 중심 수동 보정 후 양방향 재추적">추적점 프레임 보정</button>
                  <button id="btnModeLifterRoi" class="btn btn-sm" type="button" title="두 번 터치해 운동자 영역 고정">운동자 영역 지정</button>
                  <button id="btnClearLifterRoi" class="btn btn-sm" type="button">영역 해제</button>
                  <select id="selPoseRunMode" class="top-select" style="height:29px;" aria-label="관절 AI 실행 모드">
                    <option value="VIDEO" selected>관절 AI: VIDEO (연속)</option>
                    <option value="IMAGE">관절 AI: IMAGE (독립)</option>
                  </select>
                  <button id="btnHideJoint" class="btn btn-sm" type="button" title="현재 프레임 선택 관절을 가림(manual-hidden) 처리">선택 관절 가림</button>
                  <button id="btnUndoPoseEdit" class="btn btn-sm" type="button" title="직전 관절 수정/가림 취소">수정 되돌리기</button>
                  <label class="inline-field" style="gap:4px;">
                    <input id="chkRotationRescue" type="checkbox" checked />
                    회전 복구
                  </label>
                  <label class="inline-field">
                    기준(mm)
                    <input id="inpRefMm" type="number" value="450" min="10" step="10" style="width:68px;" />
                  </label>
                </div>
              </div>

              <!-- Advanced Tracking & Analysis Settings -->
              <div class="card">
                <div class="card-header">
                  <h3 class="card-title">정밀 추적 · 구간 설정</h3>
                  <span class="card-meta" id="lblPoseStatus">관절 AI 준비</span>
                </div>
                <div class="toggle-grid" style="margin-bottom:8px;">
                  <button id="btnToggleStab" class="btn btn-sm active" type="button">흔들림 보정 ON</button>
                  <button id="btnTogglePose" class="btn btn-sm active-sky" type="button">관절 AI ON</button>
                  <select id="selSideMode" class="top-select" style="height:29px;">
                    <option value="auto">측면 자동</option>
                    <option value="left">좌측 기준</option>
                    <option value="right">우측 기준</option>
                  </select>
                  <button id="btnReanalyze" class="btn btn-sm" type="button" disabled>재분석</button>
                </div>
                <div class="slider-row">
                  <span>추적 엔진</span>
                  <select id="selTrackerEngine" class="top-select" style="height:28px; flex:1;" aria-label="바벨 추적 엔진 선택">
                    <option value="focus"${state.trackerEngine === 'focus' ? ' selected' : ''}>Focus MAX (권장)</option>
                    <option value="multi"${state.trackerEngine === 'multi' ? ' selected' : ''}>Multi 회전·크기</option>
                    <option value="zncc_v7"${state.trackerEngine === 'zncc_v7' ? ' selected' : ''}>Legacy ZNCC v7</option>
                  </select>
                </div>
                <div class="slider-row">
                  <span>추적 영역</span>
                  <input id="rngPatch" type="range" min="10" max="36" value="${state.patchRadius}" />
                  <span class="slider-val" id="valPatch">${state.patchRadius}px</span>
                </div>
                <div class="slider-row">
                  <span>탐색 범위</span>
                  <input id="rngSearch" type="range" min="20" max="90" value="${state.searchRadius}" />
                  <span class="slider-val" id="valSearch">${state.searchRadius}px</span>
                </div>
                <div class="slider-row">
                  <span>카메라 기울기</span>
                  <input id="rngTilt" type="range" min="-15" max="15" step="0.5" value="0" />
                  <span class="slider-val" id="valTilt">0.0°</span>
                </div>
                <div class="slider-row">
                  <span>분석 구간</span>
                  <input id="inpTrimStart" type="number" min="0" step="0.1" value="0" style="width:58px; height:26px; background:var(--bg-control); color:var(--text); border:1px solid var(--border); border-radius:4px; padding:0 4px;" aria-label="트리밍 시작 초" />
                  <span>~</span>
                  <input id="inpTrimEnd" type="number" min="0" step="0.1" value="" placeholder="끝" style="width:58px; height:26px; background:var(--bg-control); color:var(--text); border:1px solid var(--border); border-radius:4px; padding:0 4px;" aria-label="트리밍 종료 초" />
                  <button id="btnUseCurrTrimStart" class="btn btn-sm" type="button">시작점</button>
                  <button id="btnUseCurrTrimEnd" class="btn btn-sm" type="button">끝점</button>
                </div>
                <div class="slider-row" style="margin-top:6px;">
                  <span>정보창 위치</span>
                  <select id="selHudPos" class="top-select" style="height:26px;">
                    <option value="tl" selected>좌상</option>
                    <option value="tr">우상</option>
                    <option value="bl">좌하</option>
                    <option value="br">우하</option>
                  </select>
                  <span>투명도</span>
                  <input id="rngHudOpacity" type="range" min="0.2" max="0.95" step="0.05" value="${state.hudOpacity}" aria-label="정보창 투명도" />
                  <span class="slider-val" id="valHudOpacity">${Math.round(state.hudOpacity * 100)}%</span>
                </div>
                <div class="disclaimer-note" id="lblOfflineStatus" style="margin-top:6px;">오프라인 준비 확인 중…</div>
              </div>

              <!-- Export & Project Card -->
              <div class="card">
                <div class="card-header">
                  <h3 class="card-title">내보내기 · 프로젝트</h3>
                  <span class="card-meta" id="lblExportBadge">원본 1x · MP4</span>
                </div>
                <button id="btnOpenExportModal" class="btn btn-primary" style="width:100%; margin-bottom:6px; min-height:42px;" type="button">분석 영상 내보내기 설정 (배속·해상도·오디오)</button>
                <div class="control-grid-2" style="margin-bottom:6px;">
                  <button id="btnExpVideo" class="btn btn-sm" type="button">빠른 분석영상 1x</button>
                  <button id="btnExpLocked" class="btn btn-sm" type="button">빠른 바벨고정 1x</button>
                  <button id="btnExpPNG" class="btn btn-sm" type="button">PNG 스냅샷</button>
                  <button id="btnExpFrameCSV" class="btn btn-sm" type="button">프레임 CSV</button>
                  <button id="btnExpRepCSV" class="btn btn-sm" type="button">반복 CSV</button>
                  <button id="btnExpJSON" class="btn btn-sm" type="button">세션 JSON</button>
                  <button id="btnExpPoseLabJSON" class="btn btn-sm" type="button" title="barpath.pose/1 호환 JSON 내보내기">Pose Lab JSON</button>
                </div>
                <div class="export-progress-wrap" id="exportInlineProgress">
                  <div class="export-progress-head">
                    <span id="exportInlineMsg">인코딩 준비 중…</span>
                    <button id="btnCancelExportInline" class="btn btn-sm btn-danger" type="button" style="min-height:26px; padding:2px 8px;">취소</button>
                  </div>
                  <div class="export-progress-bar"><div id="exportInlineBar"></div></div>
                </div>
                <div class="control-grid-2" style="margin-top:6px;">
                  <button id="btnSaveProject" class="btn btn-sm btn-sky" type="button">프로젝트 저장</button>
                  <label class="btn btn-sm" style="cursor:pointer;">
                    프로젝트 열기
                    <input type="file" id="inpLoadProject" accept="application/json" style="display:none;" />
                  </label>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- TAB 2: ANALYSIS -->
        <section id="tab-analysis" class="tab-panel"></section>

        <!-- TAB 3: HISTORY -->
        <section id="tab-history" class="tab-panel"></section>

        <!-- TAB 4: AI -->
        <section id="tab-ai" class="tab-panel"></section>
      </main>

      <!-- Bottom Navigation Bar -->
      <nav class="bottom-nav" aria-label="메인 탐색">
        <button class="nav-btn active" data-tab="video" type="button">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="5" width="15" height="14" rx="2"/><path d="m17 10 5-3v10l-5-3z"/></svg>
          <span>영상</span>
        </button>
        <button class="nav-btn" data-tab="analysis" type="button">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3v18h18"/><path d="m7 14 4-4 3 3 5-6"/></svg>
          <span>분석</span>
        </button>
        <button class="nav-btn" data-tab="history" type="button">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>
          <span>기록</span>
        </button>
        <button class="nav-btn" data-tab="ai" type="button">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2a4 4 0 0 1 4 4v2h2a4 4 0 0 1 0 8h-2v2a4 4 0 0 1-8 0v-2H6a4 4 0 0 1 0-8h2V6a4 4 0 0 1 4-4z"/><circle cx="12" cy="12" r="2"/></svg>
          <span>AI</span>
        </button>
      </nav>
    </div>

    <!-- Camera Modal -->
    <div class="modal-backdrop" id="cameraModal" role="dialog" aria-modal="true" aria-label="카메라 직접 촬영">
      <div class="modal-card">
        <div class="card-header">
          <h3 class="card-title">스마트폰 카메라 직접 촬영</h3>
          <button id="btnCloseCamera" class="btn btn-sm" type="button">닫기</button>
        </div>
        <video id="cameraPreview" class="camera-preview" autoplay playsinline muted></video>
        <div style="display:flex; gap:8px;">
          <button id="btnCamRecStart" class="btn btn-primary" style="flex:1;" type="button">녹화 시작</button>
          <button id="btnCamRecStop" class="btn btn-danger" style="flex:1;" type="button" disabled>녹화 완료</button>
        </div>
      </div>
    </div>

    <!-- Video Export Settings Modal -->
    <div class="modal-backdrop" id="exportModal" role="dialog" aria-modal="true" aria-label="분석 영상 내보내기">
      <div class="modal-card export-modal-card">
        <div class="card-header" style="margin-bottom:0;">
          <h3 class="card-title">분석 영상 내보내기</h3>
          <button id="btnCloseExportModal" class="btn btn-sm" type="button">닫기</button>
        </div>

        <div class="export-section">
          <div class="export-section-label">
            <span>저장 재생속도</span>
            <span style="color:var(--muted); font-weight:500;">기본 1x · 미리보기 배속 무관</span>
          </div>
          <div class="export-pill-row" id="expSpeedRow">
            <button type="button" class="export-pill" data-exp-speed="0.25">0.25x</button>
            <button type="button" class="export-pill" data-exp-speed="0.5">0.5x</button>
            <button type="button" class="export-pill active" data-exp-speed="1">1x</button>
            <button type="button" class="export-pill" data-exp-speed="2">2x</button>
          </div>
          <div class="export-note">슬로모션 저장 시에도 속도 HUD의 실제 측정값(m/s)은 원본 그대로 유지됩니다.</div>
        </div>

        <div class="export-section">
          <div class="export-section-label"><span>저장 해상도</span></div>
          <div class="export-pill-row cols-3" id="expResRow">
            <button type="button" class="export-pill active" data-exp-res="original">원본 해상도</button>
            <button type="button" class="export-pill" data-exp-res="1080p">1080p</button>
            <button type="button" class="export-pill" data-exp-res="720p">720p 절약</button>
          </div>
        </div>

        <div class="export-section">
          <div class="export-section-label"><span>포함할 분석 정보</span></div>
          <div class="export-check-grid">
            <label class="export-check"><input type="checkbox" id="chkExpBarpath" checked /><span>바패스 궤적</span></label>
            <label class="export-check"><input type="checkbox" id="chkExpPose" checked /><span>AI 골격·관절각</span></label>
            <label class="export-check"><input type="checkbox" id="chkExpHud" checked /><span>속도 HUD</span></label>
            <label class="export-check"><input type="checkbox" id="chkExpLock" /><span>바벨 중심 고정</span></label>
            <label class="export-check"><input type="checkbox" id="chkExpSticking" checked /><span>스티킹 포인트</span></label>
            <label class="export-check"><input type="checkbox" id="chkExpMoment" checked /><span>모멘트암·기준선</span></label>
            <label class="export-check" id="lblExpAudio"><input type="checkbox" id="chkExpAudio" /><span>원본 오디오 유지</span></label>
            <label class="export-check"><input type="checkbox" id="chkExpWatermark" /><span>워터마크 표시</span></label>
          </div>
        </div>

        <div class="export-section">
          <div class="export-section-label"><span>저장 형식</span></div>
          <div class="export-pill-row cols-2" id="expFormatRow">
            <button type="button" class="export-pill active" data-exp-fmt="mp4">MP4 (권장)</button>
            <button type="button" class="export-pill" data-exp-fmt="webm">WebM</button>
          </div>
        </div>

        <div class="export-summary-box">
          <div class="export-summary-main" id="expSummaryMain">예상 영상 길이: —</div>
          <div class="export-summary-sub" id="expSummarySub">원본 프레임 타임스탬프(PTS)를 보존하여 인코딩합니다.</div>
        </div>

        <div class="export-progress-wrap" id="exportModalProgress">
          <div class="export-progress-head">
            <span id="exportModalMsg">인코딩 준비 중…</span>
            <span id="exportModalPct">0%</span>
          </div>
          <div class="export-progress-bar"><div id="exportModalBar"></div></div>
        </div>

        <div style="display:flex; gap:8px;">
          <button id="btnCancelExportModal" class="btn btn-danger" style="display:none; min-height:44px;" type="button">저장 취소</button>
          <button id="btnStartExportModal" class="btn btn-primary" style="flex:1; min-height:44px;" type="button">영상 저장 시작</button>
        </div>
      </div>
    </div>

    <div id="toastBox" class="toast" role="status" aria-live="polite"></div>
  `;

  videoDisplayCanvas = document.getElementById('videoDisplayCanvas');
  videoDisplayCtx = videoDisplayCanvas ? videoDisplayCanvas.getContext('2d') : null;
  displayCanvas = document.getElementById('mainCanvas');
  displayCtx = displayCanvas.getContext('2d');
}

function drawCurrentFrame() {
  if (!displayCtx) return;
  const w = state.analysisWidth;
  const h = state.analysisHeight;
  if (displayCanvas.width !== w || displayCanvas.height !== h) {
    displayCanvas.width = w;
    displayCanvas.height = h;
  }
  if (videoDisplayCanvas && (videoDisplayCanvas.width !== w || videoDisplayCanvas.height !== h)) {
    videoDisplayCanvas.width = w;
    videoDisplayCanvas.height = h;
  }
  if (videoFrameBufCanvas.width !== w || videoFrameBufCanvas.height !== h) {
    videoFrameBufCanvas.width = w;
    videoFrameBufCanvas.height = h;
  }
  if (activeVideo.readyState >= 2) {
    try {
      drawVideoFrameRotated(videoFrameBufCtx, activeVideo, w, h, state.rotationDeg);
    } catch {
      // keep display safe if frame temporarily unavailable
    }
  }
  renderOverlayFrame(displayCtx, videoFrameBufCanvas, w, h, state.currentFrameIdx, state, {
    videoDisplayCtx,
    allowLoupePixels: state.pixelAccessStatus ? state.pixelAccessStatus.ok !== false : true,
  });
  if (state.analysis && state.activeTab === 'video') {
    const sb = document.getElementById('videoMiniSparkline');
    if (sb && sb.style.display !== 'none') {
      renderMiniSparklineSVG(sb, state.analysis, state.currentFrameIdx, {
        onSelectFrame: (idx) => jumpToFrame(idx),
      });
    }
  }
}

function updateStatusBadges() {
  const chipStatus = document.getElementById('chipStatus');
  const chipCal = document.getElementById('chipCal');
  const lblTarget = document.getElementById('lblTargetCoord');
  const demoBanner = document.getElementById('demoBanner');

  if (demoBanner) {
    demoBanner.classList.toggle('show', Boolean(state.videoUrl && state.isDemoVideo));
  }

  if (chipStatus) {
    if (!state.videoUrl) {
      chipStatus.textContent = '대기';
      chipStatus.className = 'status-chip';
    } else if (state.analyzing) {
      chipStatus.textContent = `진행 중 ${state.analyzePct}%`;
      chipStatus.className = 'status-chip sky';
    } else if (state.lastAnalyzeError) {
      chipStatus.textContent = '분석 실패';
      chipStatus.className = 'status-chip red';
    } else if (state.analysis) {
      const f = state.analysis.frames[state.currentFrameIdx];
      if (f && !f.tracked) {
        chipStatus.textContent = '추적 손실';
        chipStatus.className = 'status-chip red';
      } else if (f?.isGrinding) {
        chipStatus.textContent = '그라인딩';
        chipStatus.className = 'status-chip red';
      } else {
        chipStatus.textContent = state.isDemoVideo ? '완료 (데모)' : '분석 완료';
        chipStatus.className = 'status-chip green';
      }
    } else if (state.targetPoint) {
      chipStatus.textContent = '분석 준비';
      chipStatus.className = 'status-chip green';
    } else {
      chipStatus.textContent = '원판 지정 필요';
      chipStatus.className = 'status-chip sky';
    }
  }

  if (chipCal) {
    const activeCal = scaleCalibrationForWidth(state.calibration, state.analysisWidth);
    if (activeCal?.mmPerPx) {
      const modeTag = activeCal.labelKo ? `${activeCal.labelKo} ` : '보정 ';
      chipCal.textContent = `${modeTag}${activeCal.mmPerPx.toFixed(2)} mm/px`;
      chipCal.className = 'status-chip green clickable-chip';
    } else {
      chipCal.textContent = `${state.plateDiameterMm || 450}mm 보정 필요`;
      chipCal.className = 'status-chip yellow clickable-chip';
    }
  }

  const lblPose = document.getElementById('lblPoseStatus');
  if (lblPose && state.poseStatusInfo) {
    lblPose.textContent = state.poseAIEnabled ? state.poseStatusInfo.statusLabelKo : '관절 AI 꺼짐';
  }

  const lblOff = document.getElementById('lblOfflineStatus');
  if (lblOff && state.offlineStatus) {
    const o = state.offlineStatus;
    lblOff.textContent = `오프라인 준비 — 앱 본체: ${o.appReady ? '완료' : '대기'} · 관절 AI: ${o.aiReady ? '완료' : `${o.aiCachedCount}/${o.aiTotalCount}`}`;
  }

  if (lblTarget) {
    lblTarget.textContent = state.targetPoint
      ? `(${Math.round(state.targetPoint.x)}, ${Math.round(state.targetPoint.y)})`
      : '미지정';
  }
}

function syncPlateDiameterLabel(mm) {
  const n = Number(mm);
  if (!Number.isFinite(n) || n <= 0) return;
  state.plateDiameterMm = n;
  const btn = document.getElementById('btnModeCalPlate');
  if (btn) btn.textContent = `${n}mm 보정`;
  updateStatusBadges();
}

function fmtTimeFrac(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '00:00.00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const cs = Math.floor((sec - Math.floor(sec)) * 100);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function updateQuickKPIs() {
  const vbt = state.analysis?.vbt?.summary;
  const bp = state.analysis?.barpath?.overall;
  const setHtml = (id, num, unit = '') => {
    const el = document.getElementById(id);
    if (!el) return;
    if (num === null || num === undefined || num === '—') {
      el.textContent = '—';
    } else {
      el.innerHTML = `${num}${unit ? `<span class="unit">${unit}</span>` : ''}`;
    }
  };
  setHtml('qkMean', vbt?.meanConcentricVel !== null && vbt?.meanConcentricVel !== undefined ? vbt.meanConcentricVel.toFixed(2) : null, 'm/s');
  setHtml('qkPeak', vbt?.peakConcentricVel !== null && vbt?.peakConcentricVel !== undefined ? vbt.peakConcentricVel.toFixed(2) : null, 'm/s');
  setHtml('qkRom', vbt?.meanRomCm !== null && vbt?.meanRomCm !== undefined ? vbt.meanRomCm.toFixed(1) : null, 'cm');
  const isCalib = Boolean(state.analysis?.calibration?.calibrated);
  const shownReps = vbt
    ? (vbt.validReps > 0 ? vbt.validReps : (!isCalib && vbt.totalReps > 0 ? vbt.totalReps : (vbt.validReps ?? vbt.totalReps ?? '—')))
    : null;
  setHtml('qkReps', shownReps !== null ? String(shownReps) : null, '회');
  setHtml('qkLoss', vbt?.velocityLossPct !== null && vbt?.velocityLossPct !== undefined ? vbt.velocityLossPct.toFixed(1) : null, '%');
  // 수평편차 (cm) — falls back strictly to "—" when uncalibrated
  setHtml('qkErr', bp?.maxHorizontalDevCm !== null && bp?.maxHorizontalDevCm !== undefined ? bp.maxHorizontalDevCm.toFixed(1) : null, 'cm');

  const subStrip = document.getElementById('videoLiftSubStrip');
  const sparkBox = document.getElementById('videoMiniSparkline');
  if (subStrip && sparkBox) {
    if (!state.analysis) {
      subStrip.style.display = 'none';
      sparkBox.style.display = 'none';
      sparkBox.innerHTML = '';
    } else {
      subStrip.style.display = 'grid';
      const stRom = state.analysis.sticking?.summary?.avgStickingRomPct;
      const romRet = vbt?.romRetentionPct;
      const validAccs = (state.analysis.vbt?.reps || []).filter((r) => !r.isIncomplete && Number.isFinite(r.peakAcc)).map((r) => r.peakAcc);
      const peakAcc = validAccs.length > 0 ? Math.max(...validAccs) : null;
      const elS = document.getElementById('qkStickRom');
      const elR = document.getElementById('qkRomRet');
      const elA = document.getElementById('qkPeakAcc');
      if (elS) elS.textContent = Number.isFinite(stRom) ? `ROM ${Math.round(stRom)}%` : '없음';
      if (elR) elR.textContent = Number.isFinite(romRet) ? `${romRet.toFixed(1)}%` : '—';
      if (elA) elA.textContent = Number.isFinite(peakAcc) ? `${peakAcc.toFixed(2)} m/s²` : '—';

      sparkBox.style.display = 'block';
      renderMiniSparklineSVG(sparkBox, state.analysis, state.currentFrameIdx, {
        onSelectFrame: (idx) => jumpToFrame(idx),
      });
    }
  }

  const note = document.getElementById('modePrecisionNote');
  if (note) {
    if (!state.analysis) {
      note.className = 'mode-precision-note';
      note.textContent = '';
    } else {
      const m = state.analysis.analysisMode || state.analysisMode;
      const fps = state.analysis.analysisFps ?? state.fps;
      const w = state.analysis.width ?? state.analysisWidth;
      const sec = Number.isFinite(state.analysis.analysisElapsedSec) ? ` · ${state.analysis.analysisElapsedSec.toFixed(1)}s` : '';
      const dec = state.lastAnalysisMeta?.benchTiming?.decoderType === 'webcodecs' ? ' · 고속디코드' : '';
      if (m === 'preview') {
        note.className = 'mode-precision-note show warn';
        note.textContent = `⚡ 빠른 미리보기 (${fps}fps · ${w}px${sec}${dec}) — 참고용 · 정밀 측정은 정밀 분석 권장`;
      } else if (m === 'standard') {
        note.className = 'mode-precision-note show';
        note.textContent = `⚖ 표준 분석 (${fps}fps · ${w}px${sec}${dec})`;
      } else {
        note.className = 'mode-precision-note show';
        note.textContent = `🎯 정밀 분석 (${fps}fps · ${w}px${sec}${dec})`;
      }
    }
  }

  const railRow = document.getElementById('machineRailRow');
  const railLbl = document.getElementById('lblMachineRailStatus');
  if (railRow && railLbl) {
    const exCfg = getExerciseProfile(state.exerciseId);
    if (exCfg.requiresRailAxis) {
      railRow.style.display = 'flex';
      if (state.railAxis?.pA && state.railAxis?.pB) {
        const deg = Math.abs((Math.atan2(-(state.railAxis.pB.y - state.railAxis.pA.y), Math.abs(state.railAxis.pB.x - state.railAxis.pA.x)) * 180) / Math.PI);
        railLbl.textContent = `레일축: 수동 지정 (${deg.toFixed(0)}°)`;
        railLbl.style.color = 'var(--green)';
      } else if (state.analysis?.railAxisAutoDetected && state.analysis?.railAxis) {
        const aa = state.analysis.railAxis;
        railLbl.textContent = `자동 레일축 ${aa.angleDeg.toFixed(0)}° 감지 (직선도 ${Math.round((aa.linearity || 0) * 100)}%)`;
        railLbl.style.color = 'var(--green)';
      } else {
        railLbl.textContent = '레일축: 분석 시 자동 감지 (수동 지정 가능)';
        railLbl.style.color = 'var(--sky)';
      }
    } else {
      railRow.style.display = 'none';
    }
  }

  const recBanner = document.getElementById('videoRecBanner');
  if (recBanner) {
    const rec = state.analysis?.recommendation;
    if (!rec) {
      recBanner.style.display = 'none';
      recBanner.textContent = '';
    } else {
      recBanner.style.display = 'flex';
      if (rec.action === 'insufficient' || rec.action === 'unsupported') {
        recBanner.className = 'video-rec-banner warn';
        recBanner.textContent = `🤖 AI 추천 보류 — ${rec.primaryReasonKo || rec.actionLabelKo} (AI 탭 확인 ›)`;
      } else if (rec.action === 'stop') {
        recBanner.className = 'video-rec-banner danger';
        recBanner.textContent = '🤖 AI 판단: 휴식 / 세트 종료 권장 (AI 탭 상세 ›)';
      } else {
        const sign = rec.deltaKg > 0 ? `+${rec.deltaKg}kg` : rec.deltaKg < 0 ? `${rec.deltaKg}kg` : '유지';
        recBanner.className = `video-rec-banner ${rec.action === 'increase' ? 'good' : rec.action === 'decrease' ? 'warn' : ''}`;
        recBanner.textContent = `🤖 다음 세트 추천: ${rec.recommendedLoadKg}kg × ${rec.recommendedRepsRange ?? '—'} (${sign}) · AI 탭 ›`;
      }
    }
  }
}

function updateTimelineMarkers() {
  const box = document.getElementById('scrubberMarkers');
  const repRow = document.getElementById('repJumpRow');
  if (!box || !repRow) return;
  box.innerHTML = '';
  repRow.innerHTML = '';
  const analysis = state.analysis;
  if (!analysis || !analysis.frames.length) return;

  const n = analysis.frames.length;
  for (const seg of analysis.lostSummary?.lostSegments || []) {
    const div = document.createElement('div');
    div.className = 'marker-lost';
    div.style.left = `${(seg.startFrame / n) * 100}%`;
    div.style.width = `${Math.max(1, (seg.count / n) * 100)}%`;
    box.appendChild(div);
  }
  for (const f of analysis.frames) {
    if (f.isGrinding) {
      const div = document.createElement('div');
      div.className = 'marker-grind';
      div.style.left = `${(f.frameIdx / n) * 100}%`;
      div.style.width = `${Math.max(0.8, 100 / n)}%`;
      box.appendChild(div);
    }
  }
  for (const rep of analysis.vbt?.reps || []) {
    const mark = document.createElement('div');
    mark.className = 'marker-rep';
    mark.style.left = `${(rep.startFrame / n) * 100}%`;
    box.appendChild(mark);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-sm';
    btn.textContent = `${rep.repIndex}회 ${rep.meanConcentricVel !== null ? `${rep.meanConcentricVel.toFixed(2)}` : ''}`;
    btn.addEventListener('click', () => playRepSegment(rep.repIndex - 1));
    repRow.appendChild(btn);
  }
}

function updateTimeReadout(overrideTime = null) {
  const el = document.getElementById('timeReadout');
  const topEl = document.getElementById('topTimeReadout');
  const scrub = document.getElementById('timelineScrubber');
  const cur = overrideTime !== null && Number.isFinite(overrideTime) ? overrideTime : (activeVideo.currentTime || 0);
  state.currentVideoTime = cur;
  const dur = state.duration || 0;
  const frameSuffix = state.analysis?.frames?.length
    ? ` · #${Math.min(state.analysis.frames.length, state.currentFrameIdx + 1)}/${state.analysis.frames.length}`
    : '';
  if (el) el.textContent = `${fmtTimeFrac(cur)} / ${fmtTimeFrac(dur)}${frameSuffix}`;
  if (topEl) topEl.textContent = fmtTime(cur);
  if (scrub && dur > 0) {
    scrub.max = String(dur);
    scrub.value = String(cur);
  }
}

function syncFrameIndexFromTime(t) {
  state.currentVideoTime = t;
  if (!state.analysis?.frames?.length) {
    state.currentFrameIdx = Math.round(t * state.fps);
    return;
  }
  const frames = state.analysis.frames;
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < frames.length; i++) {
    const d = Math.abs((frames[i].time ?? 0) - t);
    if (d < bestD) { bestD = d; best = i; }
  }
  state.currentFrameIdx = best;
}

async function jumpToFrame(idx) {
  if (!state.analysis?.frames?.length) return;
  const clamped = Math.max(0, Math.min(state.analysis.frames.length - 1, idx));
  state.currentFrameIdx = clamped;
  const t = state.analysis.frames[clamped].time ?? 0;
  state.currentVideoTime = t;
  pauseVideo();
  await seekVideo(activeVideo, t);
  updateTimeReadout(t);
  updateStatusBadges();
  drawCurrentFrame();
  if (state.activeTab === 'analysis') {
    refreshAnalysisTab();
  }
}

function pauseVideo() {
  state.isPlaying = false;
  state.playStopFrame = null;
  activeVideo.pause();
  const btn = document.getElementById('btnPlayPause');
  if (btn) btn.textContent = '▶ 재생';
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  if (vfcId !== null && typeof activeVideo.cancelVideoFrameCallback === 'function') {
    activeVideo.cancelVideoFrameCallback(vfcId);
    vfcId = null;
  }
}

function startPlaybackLoop() {
  const onFrame = (mediaTime) => {
    if (!state.isPlaying) return;
    const t = Number.isFinite(mediaTime) ? mediaTime : (activeVideo.currentTime || 0);
    syncFrameIndexFromTime(t);
    updateTimeReadout(t);
    updateStatusBadges();
    drawCurrentFrame();
    if (state.playStopFrame !== null && state.currentFrameIdx >= state.playStopFrame) {
      pauseVideo();
      return;
    }
    if (activeVideo.ended) {
      pauseVideo();
      return;
    }
    if (typeof activeVideo.requestVideoFrameCallback === 'function') {
      vfcId = activeVideo.requestVideoFrameCallback((_now, meta) => onFrame(meta?.mediaTime));
    } else {
      rafId = requestAnimationFrame(() => onFrame(activeVideo.currentTime));
    }
  };

  if (typeof activeVideo.requestVideoFrameCallback === 'function') {
    vfcId = activeVideo.requestVideoFrameCallback((_now, meta) => onFrame(meta?.mediaTime));
  } else {
    rafId = requestAnimationFrame(() => onFrame(activeVideo.currentTime));
  }
}

async function playFrameRange(startFrame, endFrame) {
  if (!state.analysis?.frames?.length) return;
  const maxIdx = state.analysis.frames.length - 1;
  const sf = Math.max(0, Math.min(maxIdx, startFrame));
  const ef = Math.max(sf, Math.min(maxIdx, endFrame));
  switchTab('video');
  const startT = state.analysis.frames[sf]?.time ?? 0;
  state.playStopFrame = ef;
  await seekVideo(activeVideo, startT);
  activeVideo.playbackRate = state.playbackRate;
  await activeVideo.play().catch(() => {});
  state.isPlaying = true;
  const btn = document.getElementById('btnPlayPause');
  if (btn) btn.textContent = '⏸ 일시정지';
  startPlaybackLoop();
}

async function playRepSegment(repIdx) {
  const rep = state.analysis?.vbt?.reps?.[repIdx];
  if (!rep) return;
  await playFrameRange(rep.startFrame, rep.endFrame);
}

function invalidateAnalysisResults(reason = '') {
  state.rawFrames = null;
  state.analysis = null;
  state.analysisId = null;
  state.manualBoundaries = null;
  state.manualPoseOverrides = {};
  state.manualPoseHistory = [];
  state.lastAnalysisMeta = null;
  const progWrap = document.getElementById('progressWrap');
  const progFill = document.getElementById('progressFill');
  const progMsg = document.getElementById('progressMsg');
  const progPct = document.getElementById('progressPct');
  if (progWrap) progWrap.style.display = 'none';
  if (progFill) progFill.style.width = '0%';
  if (progMsg) progMsg.textContent = '대기 중';
  if (progPct) progPct.textContent = '0%';
  const btnRe = document.getElementById('btnReanalyze');
  if (btnRe) btnRe.disabled = true;
  updateQuickKPIs();
  updateTimelineMarkers();
  updateStatusBadges();
  if (state.activeTab === 'analysis') refreshAnalysisTab();
  if (state.activeTab === 'ai') refreshAITab();
  if (reason) showToast(reason);
}

function recomputeAnalysis() {
  if (!state.rawFrames || state.rawFrames.length === 0) return;
  state.analysis = runPostProcessing(state.rawFrames, {
    exerciseId: state.exerciseId,
    machineId: state.machineId.trim() || null,
    calibration: state.calibration,
    loadKg: state.loadKg,
    tiltDeg: state.tiltDeg,
    width: state.analysisWidth,
    height: state.analysisHeight,
    manualBoundaries: state.manualBoundaries,
    manualPoseOverrides: state.manualPoseOverrides,
    personalProfile: state.personalProfile,
    stabilizationEnabled: state.stabilizationEnabled,
    railAxis: state.railAxis,
    autoDetectRailAxis: true,
    timingQuality: state.timingQuality || 'exact',
    isDemoVideo: state.isDemoVideo,
    subjective: state.subjective,
    poseDiagnostics: state.lastPoseDiagnostics,
    trackerDiagnostics: state.lastTrackerDiagnostics,
    refIdx: state.lastRefIdx,
  });
  if (state.lastAnalysisMeta && state.analysis) {
    state.analysis.analysisMode = state.lastAnalysisMeta.mode;
    state.analysis.analysisFps = state.lastAnalysisMeta.fps;
    state.analysis.analysisElapsedSec = state.lastAnalysisMeta.elapsedSec;
  }
  updateQuickKPIs();
  updateStatusBadges();
  updateTimelineMarkers();
  drawCurrentFrame();
  if (state.activeTab === 'analysis') refreshAnalysisTab();
  if (state.activeTab === 'ai') refreshAITab();
}

async function probeVideoMetadataAndDuration(video, meta = {}) {
  const loaded = await new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeEventListener('loadedmetadata', onOk);
      video.removeEventListener('error', onErr);
      resolve(ok);
    };
    const onOk = () => finish(true);
    const onErr = () => finish(false);
    const timer = setTimeout(() => finish(video.readyState >= 1), 6500);
    video.addEventListener('loadedmetadata', onOk);
    video.addEventListener('error', onErr);
    if (video.readyState >= 1) finish(true);
  });
  if (!loaded) return { ok: false };

  // Some MediaRecorder WebM streams report Infinity duration in Chromium until seeking past EOF.
  if (
    (!Number.isFinite(video.duration) || video.duration <= 0) &&
    !(Number.isFinite(meta.durationSec) && meta.durationSec > 0)
  ) {
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        video.removeEventListener('durationchange', onProbeChange);
        video.removeEventListener('timeupdate', onProbeChange);
        video.removeEventListener('seeked', finish);
        video.removeEventListener('error', finish);
        resolve();
      };
      const onProbeChange = () => {
        if (Number.isFinite(video.duration) && video.duration > 0) finish();
      };
      const timer = setTimeout(finish, 1500);
      video.addEventListener('durationchange', onProbeChange);
      video.addEventListener('timeupdate', onProbeChange);
      video.addEventListener('seeked', finish);
      video.addEventListener('error', finish);
      try {
        video.currentTime = 1e6;
      } catch {
        finish();
      }
    });
  }
  await seekVideo(video, 0);
  await waitForDecodedFrame(video, 2500);
  return { ok: true };
}

async function applyLoadedVideo(candidateVideo, nextUrl, fileOrBlob, name, meta = {}, sourceType = 'local_file', pixelStatus = null) {
  const prevVideo = activeVideo;
  const prevUrl = state.videoUrl;

  activeVideo = candidateVideo;
  state.videoFile = fileOrBlob;
  state.videoSourceType = sourceType;
  state.videoId = `vid_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  state.videoName = name || 'video.mp4';
  state.isDemoVideo = Boolean(meta.isDemo);
  state.videoUrl = nextUrl;
  state.pixelAccessStatus = pixelStatus;
  state.trackingCache.clear();
  state.rotationDeg = 0;
  state.plateCandidates = [];
  state.calPoints = [];
  state.targetPoint = null;
  state.lastRefIdx = null;
  state.railAxis = null;
  state.railPoints = [];
  state.calibration = null;
  state.manualAnglePts = [];
  state.manualAngleDeg = null;
  state.currentFrameIdx = 0;
  invalidateAnalysisResults();

  state.videoW = activeVideo.videoWidth || meta.width || 640;
  state.videoH = activeVideo.videoHeight || meta.height || 480;
  state.duration = Number.isFinite(activeVideo.duration) && activeVideo.duration > 0
    ? activeVideo.duration
    : (Number.isFinite(meta.durationSec) && meta.durationSec > 0 ? meta.durationSec : 0);
  state.fps = meta.fps || 24;
  state.trimStart = 0;
  state.trimEnd = null;
  document.getElementById('inpTrimStart').value = '0';
  document.getElementById('inpTrimEnd').value = '';

  const rot = getRotatedDimensions(state.videoW, state.videoH, state.rotationDeg);
  const scale = rot.width > 640 ? 640 / rot.width : 1;
  state.analysisWidth = Math.round(rot.width * scale);
  state.analysisHeight = Math.round(rot.height * scale);

  // Recreate clean display canvases for the new video (never clearRect a tainted canvas)
  recreateVideoDisplayCanvases(state.analysisWidth, state.analysisHeight);

  // Reset & asynchronously extract exact source container timeline (MP4 moov / WebM EBML)
  state.sourceTimeline = null;
  const thisVideoId = state.videoId;
  if (fileOrBlob && typeof fileOrBlob.slice === 'function') {
    extractSourceVideoTimeline(fileOrBlob, state.duration)
      .then((tl) => {
        if (!tl || state.videoId !== thisVideoId) return;
        state.sourceTimeline = tl;
        if (Number.isFinite(tl.exactDurationSec) && tl.exactDurationSec > 0 && (!Number.isFinite(state.duration) || state.duration <= 0)) {
          state.duration = tl.exactDurationSec;
        }
        window.__updateExportSummary?.();
      })
      .catch(() => {});
  }

  if (prevVideo && prevVideo !== activeVideo) releaseVideoElement(prevVideo);
  if (prevUrl && prevUrl !== nextUrl) safeRevokeObjectUrl(prevUrl);

  document.getElementById('stageEmpty').style.display = 'none';
  if (pixelStatus && !pixelStatus.ok) {
    renderErrorBanner(pixelStatus);
  } else {
    renderErrorBanner(null);
  }
  updateTimeReadout();
  updateQuickKPIs();
  updateTimelineMarkers();
  updateStatusBadges();
  window.__updateExportSummary?.();
  drawCurrentFrame();
}

async function loadVideoSource(fileOrBlob, name, meta = {}) {
  if (state.analyzing || state.exporting) {
    showToast('진행 중인 작업이 끝난 뒤 영상을 변경하세요 (중지 버튼 사용 가능).');
    return false;
  }
  pauseVideo();
  let workingBlob = fileOrBlob;
  let sourceType = fileOrBlob instanceof File ? 'local_file' : 'local_blob';
  let nextUrl = URL.createObjectURL(workingBlob);
  let candidateVideo = prepareVideoElement({ isRemoteUrl: false, src: nextUrl });

  let probeRes = await probeVideoMetadataAndDuration(candidateVideo, meta);
  if (!probeRes.ok) {
    releaseVideoElement(candidateVideo);
    safeRevokeObjectUrl(nextUrl);
    showToast('영상을 열 수 없습니다. 손상되었거나 지원하지 않는 형식입니다.');
    return false;
  }

  // Isolated preflight pixel readback test
  let access = validatePixelAccess(candidateVideo, { rotationDeg: 0 });
  let recoveryAttempted = false;
  let pixelStatus = access.ok
    ? { ok: true, code: null, recoverable: false, retryAllowed: true, recoveryAttempted: false }
    : classifyPixelAccessError(
        access.isSecurityError ? { name: access.reason, message: access.message } : access.reason,
        { sourceType, recoveryAttempted }
      );

  // Automatic ONE-TIME local in-memory Blob recovery if browser/Android picker URI triggered SecurityError
  if (!access.ok && access.isSecurityError && pixelStatus.code === 'CANVAS_TAINTED_LOCAL' && fileOrBlob instanceof Blob) {
    recoveryAttempted = true;
    const mat = await materializeSafeLocalBlob(fileOrBlob);
    if (mat.ok) {
      const recUrl = URL.createObjectURL(mat.blob);
      const recVideo = prepareVideoElement({ isRemoteUrl: false, src: recUrl });
      const recProbe = await probeVideoMetadataAndDuration(recVideo, meta);
      if (recProbe.ok) {
        const recAccess = validatePixelAccess(recVideo, { rotationDeg: 0 });
        if (recAccess.ok) {
          releaseVideoElement(candidateVideo);
          safeRevokeObjectUrl(nextUrl);
          candidateVideo = recVideo;
          nextUrl = recUrl;
          workingBlob = mat.blob;
          sourceType = 'local_blob';
          access = recAccess;
          pixelStatus = { ok: true, code: null, recoverable: false, retryAllowed: true, recoveryAttempted: true };
        } else {
          releaseVideoElement(recVideo);
          safeRevokeObjectUrl(recUrl);
          pixelStatus = {
            ...classifyPixelAccessError(
              recAccess.isSecurityError ? { name: recAccess.reason, message: recAccess.message } : recAccess.reason,
              { sourceType, recoveryAttempted: true }
            ),
            recoveryAttempted: true,
          };
        }
      } else {
        releaseVideoElement(recVideo);
        safeRevokeObjectUrl(recUrl);
        pixelStatus = { ...pixelStatus, recoverable: false, recoveryAttempted: true };
      }
    } else {
      pixelStatus = { ...pixelStatus, recoverable: false, recoveryAttempted: true };
    }
  }

  await applyLoadedVideo(candidateVideo, nextUrl, workingBlob, name, meta, sourceType, pixelStatus);
  if (!pixelStatus.ok) {
    showToast(`${pixelStatus.titleKo}: ${pixelStatus.hintKo}`, 4200);
  } else {
    showToast(meta.isDemo ? '테스트용 가상 데모 영상이 준비되었습니다.' : `영상 로드 완료: ${state.videoName}`);
  }
  return true;
}

/**
 * Loads an HTTP(S) video URL safely:
 * - Probes CORS headers first without credentials or proxy.
 * - Strictly sets crossOrigin = 'anonymous' BEFORE src assignment.
 * - If server blocks CORS, allows playback preview while clearly blocking pixel analysis with Korean guidance.
 */
async function loadVideoFromUrl(url, name = '') {
  if (state.analyzing || state.exporting) {
    showToast('진행 중인 작업이 끝난 뒤 영상을 변경하세요.');
    return false;
  }
  pauseVideo();
  const cors = await checkRemoteVideoCORS(url);
  const label = name || (() => {
    try { return new URL(url, window.location.href).pathname.split('/').pop() || 'remote_video.mp4'; } catch { return 'remote_video.mp4'; }
  })();

  if (cors.ok) {
    const candidateVideo = prepareVideoElement({ isRemoteUrl: !cors.sameOrigin, src: url });
    const probeRes = await probeVideoMetadataAndDuration(candidateVideo);
    if (!probeRes.ok) {
      releaseVideoElement(candidateVideo);
      showToast('외부 영상을 열 수 없습니다. 주소 또는 코덱을 확인하세요.');
      return false;
    }
    const access = validatePixelAccess(candidateVideo, { rotationDeg: 0 });
    const pixelStatus = access.ok
      ? { ok: true, code: null, recoverable: false, retryAllowed: true, recoveryAttempted: false }
      : classifyPixelAccessError(
          access.isSecurityError ? { name: access.reason, message: access.message } : access.reason,
          { sourceType: cors.sameOrigin ? 'local_file' : 'remote_url', recoveryAttempted: true }
        );
    await applyLoadedVideo(candidateVideo, url, null, label, {}, cors.sameOrigin ? 'local_file' : 'remote_url', pixelStatus);
    if (!pixelStatus.ok) showToast(`${pixelStatus.titleKo}: ${pixelStatus.hintKo}`, 4200);
    else showToast(`영상 로드 완료: ${state.videoName}`);
    return true;
  }

  // Fallback playback-only without crossOrigin so user sees video, while analysis stays safely blocked
  const playOnlyVideo = prepareVideoElement({ isRemoteUrl: false, src: url });
  const probeRes = await probeVideoMetadataAndDuration(playOnlyVideo);
  const taintErr = new DOMException(cors.message || 'The canvas has been tainted by cross-origin data.', 'SecurityError');
  const pixelStatus = classifyPixelAccessError(taintErr, { sourceType: 'remote_url', recoveryAttempted: true });
  if (!probeRes.ok) {
    releaseVideoElement(playOnlyVideo);
    renderErrorBanner(pixelStatus);
    showToast(`${pixelStatus.titleKo}: ${pixelStatus.hintKo}`, 4500);
    return false;
  }
  await applyLoadedVideo(playOnlyVideo, url, null, label, {}, 'remote_url', pixelStatus);
  showToast(`${pixelStatus.titleKo}: ${pixelStatus.hintKo}`, 4500);
  return true;
}

if (typeof window !== 'undefined') {
  window.__barpathLoadVideoUrl = loadVideoFromUrl;
}

async function runAnalysis() {
  if (state.analyzing || state.exporting) {
    showToast('이미 다른 작업이 진행 중입니다.');
    return;
  }
  if (!state.videoUrl) {
    showToast('먼저 운동 영상을 불러오거나 데모 영상을 생성하세요.');
    return;
  }
  if (!state.targetPoint) {
    showToast('화면에서 추적할 원판 중심 위치를 먼저 터치하세요.');
    setToolMode('target');
    return;
  }

  // Do NOT loop or retry unrecoverable SecurityError / CORS blocks
  if (state.pixelAccessStatus && !state.pixelAccessStatus.ok && !state.pixelAccessStatus.recoverable) {
    state.lastAnalyzeError = state.pixelAccessStatus.titleKo;
    renderErrorBanner(state.pixelAccessStatus);
    const progWrap0 = document.getElementById('progressWrap');
    const progMsg0 = document.getElementById('progressMsg');
    const progPct0 = document.getElementById('progressPct');
    const progFill0 = document.getElementById('progressFill');
    if (progWrap0) progWrap0.style.display = 'block';
    if (progFill0) progFill0.style.width = '0%';
    if (progPct0) progPct0.textContent = '0%';
    if (progMsg0) progMsg0.textContent = `분석 차단 — ${state.pixelAccessStatus.titleKo}`;
    showToast(`${state.pixelAccessStatus.titleKo}: ${state.pixelAccessStatus.hintKo}`, 4200);
    updateStatusBadges();
    return;
  }

  pauseVideo();
  renderErrorBanner(null);
  const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const videoIdAtStart = state.videoId;
  const mode = state.analysisMode || 'precision';
  const isPreview = mode === 'preview';
  const isStandard = mode === 'standard';
  const modeLabelKo = isPreview ? '빠른 분석' : (isStandard ? '표준 분석' : '정밀 분석');

  // Tracking result cache key (avoids redundant re-tracking when video/crop/target/mode unchanged)
  const tpKey = state.targetPoint
    ? `${Math.round((state.targetPoint.u ?? (state.targetPoint.x / Math.max(1, state.analysisWidth))) * 1000)}_${Math.round((state.targetPoint.v ?? (state.targetPoint.y / Math.max(1, state.analysisHeight))) * 1000)}_${Math.round((state.targetPoint.timeSec ?? 0) * 10)}`
    : 'none';
  const effPoseEnabled = isPreview ? false : Boolean(state.poseAIEnabled);
  const roiKey = state.manualLifterRoi ? `${Math.round(state.manualLifterRoi.minX * 100)}_${Math.round(state.manualLifterRoi.minY * 100)}` : 'auto';
  const cacheKey = `${state.videoId}|${state.rotationDeg}|${state.trimStart}|${state.trimEnd ?? 'end'}|${mode}|${tpKey}|te:${state.trackerEngine}|p:${effPoseEnabled ? 1 : 0}|pm:${state.poseRunningMode}|rr:${state.enableRotationRescue ? 1 : 0}|lr:${roiKey}|s:${state.stabilizationEnabled ? 1 : 0}`;
  const cached = state.trackingCache.get(cacheKey);
  if (cached && Array.isArray(cached.frames) && cached.frames.length > 0 && !cached.initFailed) {
    state.trackingCacheHits++;
    state.rawFrames = cached.frames;
    state.analysisWidth = cached.width;
    state.analysisHeight = cached.height;
    state.timingQuality = cached.timingQuality || 'exact';
    state.lastAnalysisMeta = {
      mode,
      fps: cached.fps,
      elapsedSec: 0,
      cacheHit: true,
      benchTiming: { ...(cached.benchTiming || {}), cacheHit: true },
    };
    recomputeAnalysis();
    const progWrapC = document.getElementById('progressWrap');
    const progMsgC = document.getElementById('progressMsg');
    const progPctC = document.getElementById('progressPct');
    const progFillC = document.getElementById('progressFill');
    if (progWrapC) progWrapC.style.display = 'block';
    if (progFillC) progFillC.style.width = '100%';
    if (progPctC) progPctC.textContent = '100%';
    if (progMsgC) progMsgC.textContent = `분석 완료 · ${cached.frames.length}프레임 · 캐시 즉시 재사용 (${modeLabelKo})`;
    showToast('캐시된 추적 결과를 즉시 불러왔습니다.');
    return;
  }

  state.activeJobId = jobId;
  state.analyzing = true;
  state.lastAnalyzeError = null;
  state.analyzeSignal = { cancelled: false };
  state.analyzePct = 0;

  const progWrap = document.getElementById('progressWrap');
  const progFill = document.getElementById('progressFill');
  const progMsg = document.getElementById('progressMsg');
  const progPct = document.getElementById('progressPct');
  const btnAnalyze = document.getElementById('btnAnalyze');
  const btnReanalyze = document.getElementById('btnReanalyze');
  const btnStop = document.getElementById('btnStopAnalyze');
  const lblPose = document.getElementById('lblPoseStatus');

  progWrap.style.display = 'block';
  progFill.style.width = '0%';
  progPct.textContent = '0%';
  progMsg.textContent = '영상 픽셀 접근 검사 중…';
  btnAnalyze.disabled = true;
  btnAnalyze.textContent = `${modeLabelKo} 중…`;
  if (btnReanalyze) btnReanalyze.disabled = true;
  btnStop.style.display = 'inline-flex';
  btnStop.disabled = false;
  updateStatusBadges();

  const srcFps = state.sourceTimeline?.avgFps || state.fps || 24;
  const runFps = isPreview
    ? Math.min(12, Math.max(10, Math.round(srcFps)))
    : (isStandard ? Math.min(20, Math.max(12, Math.round(srcFps))) : Math.min(24, Math.max(15, Math.round(srcFps))));
  const runMaxW = isPreview ? 480 : (isStandard ? 540 : 640);
  const runStride = isPreview ? 4 : (isStandard ? 4 : (runFps >= 20 ? 2 : 1));
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();

  const exCfg = getExerciseProfile(state.exerciseId);
  const plateRadiusPx = state.calibration?.diameterPx ? state.calibration.diameterPx / 2 : null;

  const execAnalyze = (vid, recoveryAttempted) =>
    analyzeVideoFrames(vid, {
      targetPoint: state.targetPoint,
      rotationDeg: state.rotationDeg,
      trimStart: state.trimStart,
      trimEnd: state.trimEnd,
      durationSec: state.duration > 0 ? state.duration : null,
      fps: runFps,
      maxAnalysisWidth: runMaxW,
      poseStride: runStride,
      trackerEngine: state.trackerEngine,
      patchRadius: state.patchRadius,
      searchRadius: state.searchRadius,
      enableStabilization: state.stabilizationEnabled,
      enablePoseAI: effPoseEnabled,
      poseEngine,
      poseRunningMode: state.poseRunningMode,
      exerciseId: state.exerciseId,
      enableRotationRescue: state.enableRotationRescue,
      manualLifterRoi: state.manualLifterRoi,
      sideMode: state.sideMode,
      preferUpper: exCfg.bodyRegion === 'upper',
      bodyRegion: exCfg.bodyRegion,
      requiresRailAxis: Boolean(exCfg.requiresRailAxis),
      plateRadiusPx,
      sourceType: state.videoSourceType,
      sourceFile: state.videoFile,
      progressive: effPoseEnabled,
      onBarbellReady: (p1) => {
        if (state.activeJobId !== jobId || state.videoId !== videoIdAtStart) return;
        if (!p1.frames || p1.frames.length === 0 || p1.initFailed) return;
        // Phase 1 progressive render: immediately display BarPath, Reps, ROM, Velocity & Next-Set Recommendation!
        state.rawFrames = p1.frames;
        state.lastRefIdx = Number.isFinite(p1.refIdx) ? p1.refIdx : state.lastRefIdx;
        state.analysisWidth = p1.width;
        state.analysisHeight = p1.height;
        state.timingQuality = p1.timingQuality || 'exact';
        state.lastAnalysisMeta = {
          mode,
          fps: runFps,
          elapsedSec: Math.round((p1.barbellMs / 1000) * 100) / 100,
          progressivePhase: 'barbell_ready',
          benchTiming: { decoderType: p1.decoderType, barbellMs: Math.round(p1.barbellMs) },
        };
        recomputeAnalysis();
        progMsg.textContent = `바벨 분석 완료 (${(p1.barbellMs / 1000).toFixed(1)}초) · 관절 AI 보강 중…`;
      },
      recoveryAttempted,
      signal: state.analyzeSignal,
      onProgress: ({ pct, message }) => {
        if (state.activeJobId !== jobId) return;
        state.analyzePct = pct;
        progFill.style.width = `${pct}%`;
        progPct.textContent = `${pct}%`;
        progMsg.textContent = message;
        updateStatusBadges();
      },
    });

  let res;
  try {
    res = await execAnalyze(activeVideo, Boolean(state.pixelAccessStatus?.recoveryAttempted));

    // Single automatic recovery pass if a local blob hit SecurityError mid-analysis
    if (
      res?.error === 'CANVAS_TAINTED_LOCAL' &&
      res.recoverable &&
      state.videoFile instanceof Blob &&
      !state.pixelAccessStatus?.recoveryAttempted &&
      !state.analyzeSignal.cancelled
    ) {
      progMsg.textContent = '로컬 메모리 Blob으로 안전 복구 시도 중…';
      const mat = await materializeSafeLocalBlob(state.videoFile);
      if (mat.ok) {
        const recUrl = URL.createObjectURL(mat.blob);
        const recVideo = prepareVideoElement({ isRemoteUrl: false, src: recUrl });
        const recProbe = await probeVideoMetadataAndDuration(recVideo, { durationSec: state.duration });
        if (recProbe.ok) {
          const recRes = await execAnalyze(recVideo, true);
          if (!recRes.error) {
            const oldVideo = activeVideo;
            const oldUrl = state.videoUrl;
            activeVideo = recVideo;
            state.videoUrl = recUrl;
            state.videoFile = mat.blob;
            state.videoSourceType = 'local_blob';
            state.pixelAccessStatus = { ok: true, code: null, recoverable: false, retryAllowed: true, recoveryAttempted: true };
            recreateVideoDisplayCanvases(state.analysisWidth, state.analysisHeight);
            releaseVideoElement(oldVideo);
            safeRevokeObjectUrl(oldUrl);
            res = recRes;
          } else {
            releaseVideoElement(recVideo);
            safeRevokeObjectUrl(recUrl);
            res = recRes;
          }
        } else {
          releaseVideoElement(recVideo);
          safeRevokeObjectUrl(recUrl);
        }
      }
    }
  } catch (err) {
    const classified = classifyPixelAccessError(err, { sourceType: state.videoSourceType, recoveryAttempted: true });
    res = {
      cancelled: false,
      error: classified.code,
      errorTitle: classified.titleKo,
      errorMessage: classified.messageKo,
      errorHint: classified.hintKo,
      rawError: err?.message || String(err),
      recoverable: false,
      retryAllowed: classified.retryAllowed,
    };
  } finally {
    if (state.activeJobId === jobId) {
      state.analyzing = false;
      state.activeJobId = null;
    }
    flushPendingRevokeUrls();
    btnAnalyze.disabled = false;
    btnAnalyze.textContent = '자동 분석 시작';
    btnStop.style.display = 'none';
    btnStop.disabled = true;
  }

  const elapsedSec = ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) / 1000;

  if (state.videoId !== videoIdAtStart) {
    return;
  }

  if (res.cancelled) {
    progMsg.textContent = '분석 중지됨';
    showToast('분석이 중지되었습니다.');
    updateStatusBadges();
    return;
  }

  if (res.error) {
    state.lastAnalyzeError = res.errorTitle || res.errorMessage || res.error;
    if (['CANVAS_TAINTED_LOCAL', 'CORS_TAINTED_REMOTE', 'FILE_PROTOCOL_ORIGIN'].includes(res.error)) {
      state.pixelAccessStatus = {
        ok: false,
        code: res.error,
        titleKo: res.errorTitle || 'Canvas 픽셀 접근 차단',
        messageKo: res.errorMessage,
        hintKo: res.errorHint || '',
        rawMessage: res.rawError || '',
        recoverable: false,
        retryAllowed: false,
        recoveryAttempted: true,
      };
      renderErrorBanner(state.pixelAccessStatus);
    } else {
      renderErrorBanner({
        titleKo: res.errorTitle || '영상 분석 실패',
        messageKo: res.errorMessage || '분석을 시작할 수 없습니다.',
        hintKo: res.errorHint || '',
        rawMessage: res.rawError || '',
      });
    }
    progMsg.textContent = `분석 실패 — ${res.errorTitle || res.error}`;
    showToast(res.errorMessage || '분석을 시작할 수 없습니다.', 4200);
    updateStatusBadges();
    return;
  }

  state.pixelAccessStatus = { ok: true, code: null, recoverable: false, retryAllowed: true, recoveryAttempted: Boolean(state.pixelAccessStatus?.recoveryAttempted) };
  renderErrorBanner(null);

  if (res.initFailed) {
    state.lastAnalyzeError = '초기 추적 실패';
    progMsg.textContent = '초기 추적 실패 — 원판 중심 재지정 필요';
    showToast('선택한 위치의 특징이 부족하거나 화면 밖입니다. 원판 중심을 다시 지정하세요.');
  }

  state.rawFrames = res.frames;
  state.lastRefIdx = Number.isFinite(res.refIdx) ? res.refIdx : null;
  state.lastPoseDiagnostics = res.poseDiagnostics || null;
  state.lastTrackerDiagnostics = res.trackerDiagnostics || null;
  state.analysisId = `an_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  state.timingQuality = res.timingQuality || 'exact';
  state.analysisWidth = res.width;
  state.analysisHeight = res.height;
  state.manualBoundaries = null;
  state.manualPoseOverrides = {};
  state.manualPoseHistory = [];
  state.lastAnalysisMeta = {
    mode,
    fps: runFps,
    elapsedSec: Math.round(elapsedSec * 100) / 100,
    cacheHit: false,
    benchTiming: res.benchTiming || null,
    initRecovered: Boolean(res.initRecovered),
    earlyStopped: Boolean(res.earlyStopped),
  };
  if (!res.initFailed && res.frames?.length > 0) {
    // Keep cache bounded to at most 6 entries
    if (state.trackingCache.size >= 6) {
      const oldestKey = state.trackingCache.keys().next().value;
      state.trackingCache.delete(oldestKey);
    }
    state.trackingCache.set(cacheKey, {
      frames: res.frames,
      width: res.width,
      height: res.height,
      fps: runFps,
      refIdx: state.lastRefIdx,
      timingQuality: state.timingQuality,
      initFailed: false,
      benchTiming: res.benchTiming || null,
      poseDiagnostics: state.lastPoseDiagnostics,
      trackerDiagnostics: state.lastTrackerDiagnostics,
    });
  }

  state.poseStatusInfo = poseEngine.getStatusInfo();
  if (lblPose) {
    if (!effPoseEnabled) lblPose.textContent = isPreview ? '빠른 분석 (관절 생략)' : '관절 AI 꺼짐';
    else lblPose.textContent = state.poseStatusInfo.statusLabelKo;
  }

  recomputeAnalysis();
  if (btnReanalyze) btnReanalyze.disabled = false;
  await seekVideo(activeVideo, state.analysis.frames[0]?.time ?? 0);
  state.currentFrameIdx = 0;
  updateTimeReadout(state.analysis.frames[0]?.time ?? 0);
  drawCurrentFrame();

  if (!res.initFailed) {
    const modeKo = isPreview ? '빠른 미리보기' : (isStandard ? '표준 분석' : '정밀 분석');
    const decTag = res.benchTiming?.decoderType === 'webcodecs' ? ' · WebCodecs' : '';
    progFill.style.width = '100%';
    progPct.textContent = '100%';
    progMsg.textContent = `분석 완료 · ${res.frames.length}프레임 · ${elapsedSec.toFixed(1)}초 (${modeKo}${decTag})`;
  } else if (state.analysis?.poseSummary?.poseValidCount > 0) {
    progFill.style.width = '100%';
    progPct.textContent = '100%';
    progMsg.textContent = `바벨 초기화 실패 — 원판 재지정 필요 (관절 AI ${state.analysis.poseSummary.poseValidCount}프레임 독립 분석됨)`;
  }

  // Auto-save strictly for REAL (non-demo) videos when enabled & valid
  let savedNote = '';
  const elig = state.analysis?.learningEligibility || { eligible: false, reasons: [] };
  if (state.autoSaveEnabled && !state.isDemoVideo && !res.initFailed && state.analysis) {
    try {
      await saveSession({
        id: state.analysisId,
        analysisId: state.analysisId,
        memberCode: state.memberCode,
        exerciseId: state.exerciseId,
        machineId: state.machineId.trim() || null,
        loadKg: state.loadKg,
        isDemo: false,
        learningEligible: elig.eligible,
        learningIneligibleReasons: elig.reasons,
        videoName: state.videoName,
        summary: state.analysis.vbt.summary,
        reps: state.analysis.vbt.reps,
        barpath: {
          errorRatePct: state.analysis.barpath.overall.errorRatePct,
          consistencyScore: state.analysis.barpath.consistencyScore,
        },
        sticking: {
          avgStickingRomPct: state.analysis.sticking.summary.avgStickingRomPct,
          avgGrindingVelMs: state.analysis.sticking.summary.avgGrindingVelMs,
          avgKneeDeg: state.analysis.sticking.byRep?.find((r) => Number.isFinite(r.kneeDeg))?.kneeDeg ?? null,
          avgHipDeg: state.analysis.sticking.byRep?.find((r) => Number.isFinite(r.hipDeg))?.hipDeg ?? null,
          avgElbowDeg: state.analysis.sticking.byRep?.find((r) => Number.isFinite(r.elbowDeg))?.elbowDeg ?? null,
        },
        biomechanics: state.analysis.biomechanics.summary,
        poseSummary: state.analysis.poseSummary,
        poseProfile: state.analysis.repPoseProfiles?.[0] || null,
        recommendation: state.analysis.recommendation,
        calibration: state.calibration,
        videoMeta: {
          videoId: state.videoId,
          videoName: state.videoName,
          duration: state.duration,
          videoW: state.videoW,
          videoH: state.videoH,
          fileSize: state.videoFile?.size ?? null,
        },
      });
      await refreshSessionsAndProfile();
      savedNote = elig.eligible ? ' · 자동 저장됨' : ` · 기록만 저장(학습 제외: ${elig.reasons[0] || '조건 미충족'})`;
    } catch {
      savedNote = ' (자동 저장 실패)';
    }
  } else if (state.isDemoVideo) {
    savedNote = ' · 데모(저장 제외)';
  }

  const toastVbt = state.analysis.vbt.summary;
  const toastCalib = Boolean(state.analysis.calibration?.calibrated);
  const toastReps = toastVbt.validReps > 0
    ? `${toastVbt.validReps}회`
    : (!toastCalib && toastVbt.totalReps > 0 ? `${toastVbt.totalReps}회(미보정)` : `${toastVbt.validReps ?? toastVbt.totalReps}회`);
  showToast(`완료: 반복 ${toastReps} · 추적 손실 ${state.analysis.lostSummary.lostFrameCount}프레임${savedNote}`);
}

function setToolMode(mode) {
  state.toolMode = mode;
  state.calPoints = [];
  state.railPoints = [];
  if (mode !== 'angle') state.manualAnglePts = [];
  // Disable lock/compare while editing so coordinates map 1:1 onto the video image (A02)
  if (['target', 'cal_plate', 'cal_semi', 'cal_2pt', 'angle', 'rail_axis'].includes(mode)) {
    if (state.barbellLock) {
      state.barbellLock = false;
      const b = document.getElementById('btnBarbellLock');
      if (b) { b.classList.remove('active'); b.textContent = '바벨 고정'; }
    }
    if (state.compareMode) {
      state.compareMode = false;
      document.getElementById('btnCompareMode')?.classList.remove('active-yellow');
      const r = document.getElementById('rowCompareSplit');
      if (r) r.style.display = 'none';
    }
  }
  const map = {
    target: 'btnModeTarget',
    cal_plate: 'btnModeCalPlate',
    cal_semi: 'btnCalSemiAuto',
    cal_2pt: 'btnModeCal2pt',
    angle: 'btnModeAngle',
    rail_axis: 'btnModeRailAxis',
  };
  Object.entries(map).forEach(([k, id]) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove('active', 'active-yellow', 'active-sky');
    if (k === mode) {
      el.classList.add(k === 'angle' || k === 'rail_axis' || k === 'cal_semi' ? 'active-sky' : k.startsWith('cal') ? 'active-yellow' : 'active');
    }
  });
  drawCurrentFrame();
}

/**
 * Exact object-fit: contain hit-testing (A02).
 * Returns null if pointer is outside the actual rendered image (letterbox margins).
 */
function getCanvasPointerPos(ev) {
  const rect = displayCanvas.getBoundingClientRect();
  const cw = displayCanvas.width;
  const ch = displayCanvas.height;
  if (!cw || !ch || !rect.width || !rect.height) return null;

  const scaleFit = Math.min(rect.width / cw, rect.height / ch);
  const drawW = cw * scaleFit;
  const drawH = ch * scaleFit;
  const offX = (rect.width - drawW) / 2;
  const offY = (rect.height - drawH) / 2;

  const lx = ev.clientX - rect.left;
  const ly = ev.clientY - rect.top;
  if (lx < offX || lx > offX + drawW || ly < offY || ly > offY + drawH) {
    return null; // Ignore letterbox margin clicks
  }
  const x = ((lx - offX) / drawW) * cw;
  const y = ((ly - offY) / drawH) * ch;
  return {
    x,
    y,
    u: x / cw,
    v: y / ch,
    coordSpace: 'analysis',
    videoId: state.videoId,
    timeSec: Number.isFinite(activeVideo.currentTime) ? activeVideo.currentTime : 0,
  };
}

function bindCanvasPointerEvents() {
  let dragging = false;

  const handleMove = (ev) => {
    if (!state.videoUrl) return;
    const p = getCanvasPointerPos(ev);
    if (!p) {
      state.loupePos = null;
      drawCurrentFrame();
      return;
    }
    if (['target', 'cal_plate', 'cal_semi', 'cal_2pt', 'angle', 'rail_axis'].includes(state.toolMode)) {
      state.loupePos = p;
      if (state.toolMode === 'cal_plate' && dragging && state.calPoints.length >= 1) {
        state.calPoints = [state.calPoints[0], p];
      }
      drawCurrentFrame();
    }
  };

  displayCanvas.addEventListener('pointerdown', (ev) => {
    if (!state.videoUrl) return;
    const p = getCanvasPointerPos(ev);
    if (!p) return; // Ignore letterbox margins
    displayCanvas.setPointerCapture(ev.pointerId);
    dragging = true;
    state.loupePos = p;

    if (state.toolMode === 'cal_plate') {
      state.calPoints = [p];
    }
    drawCurrentFrame();
  });

  displayCanvas.addEventListener('pointermove', handleMove);

  displayCanvas.addEventListener('pointerup', async (ev) => {
    if (!state.videoUrl || !dragging) return;
    dragging = false;
    const p = getCanvasPointerPos(ev);
    state.loupePos = null;
    if (!p) {
      drawCurrentFrame();
      return;
    }

    if (state.toolMode === 'target') {
      state.targetPoint = p;
      state.plateCandidates = [];
      invalidateAnalysisResults();
      showToast(`추적점 지정: (${Math.round(p.x)}, ${Math.round(p.y)})`);
    } else if (state.toolMode === 'cal_semi') {
      const w = state.analysisWidth;
      const h = state.analysisHeight;
      const ex = extractFrameGrayscaleSafe(activeVideo, w, h, state.rotationDeg, {
        sourceType: state.videoSourceType,
        recoveryAttempted: Boolean(state.pixelAccessStatus?.recoveryAttempted),
      });
      if (!ex.ok) {
        renderErrorBanner(ex.error);
        showToast(`${ex.error.titleKo}: ${ex.error.hintKo}`, 4200);
        drawCurrentFrame();
        return;
      }
      const gray = ex.gray;
      const est = estimatePlateRadiusAtPoint(gray, w, h, p.x, p.y);
      const refMm = Number(document.getElementById('inpRefMm').value) || 450;
      if (est && est.diameterPx >= 8) {
        const useEllipse = Number.isFinite(est.aspectRatio) && est.aspectRatio < 0.92 && Number.isFinite(est.majorPx) && Number.isFinite(est.minorPx);
        const cal = useEllipse
          ? calibrateByPlateEllipse(est.majorPx, est.minorPx, refMm, { width: w, height: h })
          : calibrateByPlateDiameter(est.diameterPx, refMm, { width: w, height: h });
        if (cal) {
          state.calibration = {
            ...cal,
            method: useEllipse ? 'plate_ellipse' : 'semi_auto_plate',
            labelKo: useEllipse ? `타원 보정 (${cal.obliquityDeg.toFixed(0)}°)` : '반자동 보정',
          };
          state.targetPoint = p;
          state.calPoints = [
            { x: p.x - est.radius, y: p.y, u: (p.x - est.radius) / w, v: p.y / h },
            { x: p.x + est.radius, y: p.y, u: (p.x + est.radius) / w, v: p.y / h },
          ];
          document.getElementById('inlineCalBar')?.classList.remove('show');
          const msg = useEllipse
            ? `타원 보정 완료(${cal.obliquityDeg.toFixed(0)}°): 장축 ${Math.round(est.majorPx)}px (${cal.mmPerPx.toFixed(2)} mm/px)`
            : `반자동 보정 완료: ${refMm}mm ≈ ${Math.round(est.diameterPx)}px (${cal.mmPerPx.toFixed(2)} mm/px)`;
          showToast(msg, 3400);
          recomputeAnalysis();
          setToolMode('target');
        }
      } else {
        showToast('원판 외곽 경계를 찾지 못했습니다. 수동 드래그 보정을 이용하세요.');
      }
    } else if (state.toolMode === 'rail_axis') {
      state.railPoints.push(p);
      if (state.railPoints.length === 2) {
        const [pA, pB] = state.railPoints;
        if (Math.hypot(pB.x - pA.x, pB.y - pA.y) >= 8) {
          state.railAxis = { pA, pB };
          state.railPoints = [];
          showToast('레일 축(A→B)이 지정되었습니다.');
          recomputeAnalysis();
          setToolMode('target');
        } else {
          state.railPoints = [];
          showToast('A와 B 지점을 더 넓게 지정하세요.');
        }
      } else {
        showToast('밀기 방향 끝점(B)을 터치하세요.');
      }
    } else if (state.toolMode === 'cal_plate') {
      if (state.calPoints.length >= 1) {
        const p0 = state.calPoints[0];
        const pxDiam = Math.hypot(p.x - p0.x, p.y - p0.y);
        const refMm = Number(document.getElementById('inpRefMm').value) || 450;
        const cal = calibrateByPlateDiameter(pxDiam, refMm, {
          width: state.analysisWidth,
          height: state.analysisHeight,
        });
        if (cal) {
          state.calibration = { ...cal, labelKo: '수동 원판' };
          state.calPoints = [p0, p];
          document.getElementById('inlineCalBar')?.classList.remove('show');
          showToast(`원판 보정 완료: ${refMm}mm = ${Math.round(pxDiam)}px (${cal.mmPerPx.toFixed(2)} mm/px)`);
          recomputeAnalysis();
          setToolMode('target');
        } else {
          showToast('원판 지름을 길게 드래그하세요 (최소 8px).');
        }
      }
    } else if (state.toolMode === 'cal_2pt') {
      state.calPoints.push(p);
      if (state.calPoints.length === 2) {
        const refMm = Number(document.getElementById('inpRefMm').value) || 1000;
        const cal = calibrateByTwoPoints(state.calPoints[0], state.calPoints[1], refMm, {
          width: state.analysisWidth,
          height: state.analysisHeight,
        });
        if (cal) {
          state.calibration = { ...cal, labelKo: '두 지점' };
          showToast(`두 지점 보정 완료: ${fmtDistMm(refMm)} (${cal.mmPerPx.toFixed(2)} mm/px)`);
          recomputeAnalysis();
          setToolMode('target');
        }
      } else {
        showToast('두 번째 보정 지점을 터치하세요.');
      }
    } else if (state.toolMode === 'manual_pose') {
      if (!state.rawFrames || !state.rawFrames.length) {
        showToast('먼저 영상을 분석한 뒤 수동 관절 보정을 사용하세요.');
        return;
      }
      const fi = Math.max(0, Math.min(state.rawFrames.length - 1, state.currentFrameIdx));
      const jKey = state.manualPoseJoint || 'elbow';
      if (!state.manualPoseOverrides) state.manualPoseOverrides = {};
      if (!state.manualPoseOverrides[fi]) state.manualPoseOverrides[fi] = {};
      if (!state.manualPoseHistory) state.manualPoseHistory = [];
      state.manualPoseHistory.push({ fi, jKey, prev: state.manualPoseOverrides[fi][jKey] ? { ...state.manualPoseOverrides[fi][jKey] } : undefined });
      state.manualPoseOverrides[fi][jKey] = { x: p.x, y: p.y };
      recomputeAnalysis();
      showToast(`#${fi} 프레임 [${jKey}] 관절 좌표 수동 보정 완료`);
    } else if (state.toolMode === 'correct_track') {
      if (!state.rawFrames || !state.rawFrames.length) {
        showToast('먼저 영상을 분석한 뒤 추적점 보정을 사용하세요.');
        return;
      }
      const fi = Math.max(0, Math.min(state.rawFrames.length - 1, state.currentFrameIdx));
      showToast(`#${fi} 프레임 기준 양방향 재추적 중…`, 2500);
      try {
        const updated = await retrackFromCorrectedFrame(activeVideo, state.rawFrames, fi, p, {
          width: state.analysisWidth,
          height: state.analysisHeight,
          rotationDeg: state.rotationDeg,
          trackerEngine: state.trackerEngine,
          patchRadius: state.patchRadius,
          searchRadius: state.searchRadius,
        });
        state.rawFrames = updated;
        state.lastTrackerDiagnostics = null;
        recomputeAnalysis();
        showToast(`#${fi} 프레임 보정 및 양방향 재추적 완료!`);
      } catch (err) {
        showToast(`재추적 실패: ${err?.message || err}`, 3500);
      }
      setToolMode('target');
    } else if (state.toolMode === 'lifter_roi') {
      if (!state.lifterRoiStart) {
        state.lifterRoiStart = { x: p.x / state.analysisWidth, y: p.y / state.analysisHeight };
        showToast('운동자 영역 반대쪽 모서리를 터치하세요.');
      } else {
        const u2 = p.x / state.analysisWidth;
        const v2 = p.y / state.analysisHeight;
        const minX = Math.max(0, Math.min(state.lifterRoiStart.x, u2));
        const minY = Math.max(0, Math.min(state.lifterRoiStart.y, v2));
        const maxX = Math.min(1, Math.max(state.lifterRoiStart.x, u2));
        const maxY = Math.min(1, Math.max(state.lifterRoiStart.y, v2));
        state.lifterRoiStart = null;
        if (maxX - minX >= 0.08 && maxY - minY >= 0.08) {
          state.manualLifterRoi = { minX, minY, maxX, maxY };
          showToast('운동자 영역이 지정되었습니다. 다음 분석부터 고정됩니다.');
        } else {
          showToast('영역이 너무 작습니다. 더 넓게 지정하세요.');
        }
        setToolMode('target');
      }
    } else if (state.toolMode === 'angle') {
      state.manualAnglePts.push(p);
      if (state.manualAnglePts.length > 3) state.manualAnglePts = [p];
      if (state.manualAnglePts.length === 3) {
        state.manualAngleDeg = computeManualAngle(
          state.manualAnglePts[0],
          state.manualAnglePts[1],
          state.manualAnglePts[2]
        );
        showToast(`수동 관절각: ${fmtDeg(state.manualAngleDeg)}`);
      }
    }

    updateStatusBadges();
    drawCurrentFrame();
  });

  displayCanvas.addEventListener('pointerleave', () => {
    state.loupePos = null;
    drawCurrentFrame();
  });
}

async function refreshSessionsAndProfile() {
  state.sessions = await getAllSessions(state.memberCode);
  const ex = getExerciseProfile(state.exerciseId);
  state.personalProfile = buildPersonalProfile(state.sessions, state.exerciseId, ex.mvt, {
    excludeSessionId: state.analysisId,
    machineId: state.machineId.trim() || null,
    isMachineRelative: Boolean(ex.supportsMachineRelativeRecommendation && !ex.supportsLoadRecommendation),
  });
  if (state.rawFrames) recomputeAnalysis();
}

function refreshAnalysisTab() {
  const el = document.getElementById('tab-analysis');
  if (!el) return;
  renderAnalysisTab(el, state, {
    onGoVideoTab: () => switchTab('video'),
    onJumpToFrame: async (idx) => {
      switchTab('video');
      await jumpToFrame(idx);
    },
    onPlayRep: (repIdx) => playRepSegment(repIdx),
    onPlayRange: (sf, ef) => playFrameRange(sf, ef),
    onDeleteRep: (repIdx) => {
      const current = state.manualBoundaries || state.analysis.vbt.reps.map((r) => ({
        startFrame: r.startFrame,
        endFrame: r.endFrame,
        reversalFrame: r.reversalFrame,
        isIncomplete: r.isIncomplete,
      }));
      current.splice(repIdx, 1);
      state.manualBoundaries = current;
      recomputeAnalysis();
    },
    onUpdateRepBoundary: (repIdx, field, delta) => {
      const current = state.manualBoundaries || state.analysis.vbt.reps.map((r) => ({
        startFrame: r.startFrame,
        endFrame: r.endFrame,
        reversalFrame: r.reversalFrame,
        isIncomplete: r.isIncomplete,
      }));
      const target = current[repIdx];
      if (!target) return;
      target[field] = Math.max(0, Math.min(state.rawFrames.length - 1, (target[field] ?? 0) + delta));
      if (target.endFrame < target.startFrame) target.endFrame = target.startFrame;
      state.manualBoundaries = current;
      recomputeAnalysis();
    },
    onResetRepBounds: () => {
      state.manualBoundaries = null;
      recomputeAnalysis();
      showToast('자동 반복 인식으로 복원되었습니다.');
    },
    onSaveSession: async () => {
      if (!state.analysis) return;
      if (state.isDemoVideo) {
        showToast('데모 영상은 운동 기록 및 개인 학습에 저장되지 않습니다.');
        return;
      }
      const elig = state.analysis.learningEligibility || { eligible: false, reasons: [] };
      await saveSession({
        id: state.analysisId || undefined,
        analysisId: state.analysisId || null,
        memberCode: state.memberCode,
        exerciseId: state.exerciseId,
        machineId: state.machineId.trim() || null,
        loadKg: state.loadKg,
        isDemo: false,
        learningEligible: elig.eligible,
        learningIneligibleReasons: elig.reasons,
        videoName: state.videoName,
        summary: state.analysis.vbt.summary,
        reps: state.analysis.vbt.reps,
        barpath: {
          errorRatePct: state.analysis.barpath.overall.errorRatePct,
          consistencyScore: state.analysis.barpath.consistencyScore,
        },
        sticking: {
          avgStickingRomPct: state.analysis.sticking.summary.avgStickingRomPct,
          avgGrindingVelMs: state.analysis.sticking.summary.avgGrindingVelMs,
          avgKneeDeg: state.analysis.sticking.byRep?.find((r) => Number.isFinite(r.kneeDeg))?.kneeDeg ?? null,
          avgHipDeg: state.analysis.sticking.byRep?.find((r) => Number.isFinite(r.hipDeg))?.hipDeg ?? null,
          avgElbowDeg: state.analysis.sticking.byRep?.find((r) => Number.isFinite(r.elbowDeg))?.elbowDeg ?? null,
        },
        biomechanics: state.analysis.biomechanics.summary,
        poseSummary: state.analysis.poseSummary,
        poseProfile: state.analysis.repPoseProfiles?.[0] || null,
        recommendation: state.analysis.recommendation,
        calibration: state.calibration,
      });
      await refreshSessionsAndProfile();
      showToast(elig.eligible
        ? '운동 기록 저장 및 개인 프로파일 갱신 완료!'
        : `기록만 저장 완료 (개인 학습 제외: ${elig.reasons.join(', ')})`);
    },
  });
}

let pendingBackupText = null;

function refreshHistoryTab() {
  const el = document.getElementById('tab-history');
  if (!el) return;
  renderHistoryTab(el, state, {
    onMemberChange: async (code) => {
      state.memberCode = code;
      localStorage.setItem('barpath_member_code', code);
      document.getElementById('btnMemberPill').textContent = code;
      await refreshSessionsAndProfile();
      refreshHistoryTab();
      showToast(`회원 코드 전환: ${code}`);
    },
    onToggleTier: async (id, nextTier) => {
      await toggleSessionTier(id, nextTier, state.memberCode);
      await refreshSessionsAndProfile();
      refreshHistoryTab();
    },
    onUpdateSession: async (id, patch) => {
      const target = state.sessions.find((s) => s.id === id);
      if (!target) return;
      await saveSession({ ...target, ...patch });
      await refreshSessionsAndProfile();
      refreshHistoryTab();
      showToast('기록이 수정되었습니다.');
    },
    onDeleteSession: async (id) => {
      await deleteSession(id, state.memberCode);
      await refreshSessionsAndProfile();
      refreshHistoryTab();
      showToast('기록이 삭제되었습니다.');
    },
    onExportBackup: () => {
      const json = exportBackupJSON(state.sessions);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `barpath_backup_${state.memberCode}_${Date.now()}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 500);
      showToast('로컬 백업 JSON을 저장했습니다.');
    },
    onPreviewBackup: async (file) => {
      try {
        const text = await file.text();
        pendingBackupText = text;
        const allExisting = await getAllSessions();
        state.backupPreview = analyzeBackupImport(text, allExisting);
        refreshHistoryTab();
      } catch (err) {
        pendingBackupText = null;
        state.backupPreview = null;
        showToast(`백업 파일 읽기 실패: ${err.message}`);
      }
    },
    onConfirmBackupImport: async () => {
      if (!pendingBackupText) return;
      try {
        const count = await importBackupJSON(pendingBackupText);
        pendingBackupText = null;
        state.backupPreview = null;
        await refreshSessionsAndProfile();
        refreshHistoryTab();
        showToast(`백업 복원 완료: ${count}건`);
      } catch (err) {
        showToast(`복원 실패: ${err.message}`);
      }
    },
    onCancelBackupPreview: () => {
      pendingBackupText = null;
      state.backupPreview = null;
      refreshHistoryTab();
    },
  });
}

function refreshAITab() {
  const el = document.getElementById('tab-ai');
  if (!el) return;
  renderAITab(el, state, {
    onUpdateSubjective: (subj) => {
      state.subjective = subj;
      if (state.rawFrames) recomputeAnalysis();
      else refreshAITab();
    },
  });
}

function switchTab(tabId) {
  if (state.activeTab) {
    state.tabScrollPos[state.activeTab] = window.scrollY || document.documentElement.scrollTop || 0;
  }
  state.activeTab = tabId;
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
  document.getElementById(`tab-${tabId}`)?.classList.add('active');
  document.querySelectorAll('.nav-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabId);
  });
  if (tabId === 'analysis') refreshAnalysisTab();
  if (tabId === 'history') refreshHistoryTab();
  if (tabId === 'ai') refreshAITab();
  if (tabId === 'video') drawCurrentFrame();

  const savedY = state.tabScrollPos[tabId] || 0;
  requestAnimationFrame(() => window.scrollTo(0, savedY));
}

function bindUIEvents() {
  // Navigation
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Top bar
  document.getElementById('selExercise').addEventListener('change', async (e) => {
    state.exerciseId = e.target.value;
    state.historyExerciseFilter = e.target.value;
    const isUpper = getExerciseProfile(e.target.value).bodyRegion === 'upper';
    state.chartOpts.showElbow = isUpper;
    state.chartOpts.showShoulder = isUpper;
    state.chartOpts.showKnee = !isUpper;
    state.chartOpts.showHip = !isUpper;
    await refreshSessionsAndProfile();
    updateQuickKPIs();
    updateStatusBadges();
    if (state.rawFrames) recomputeAnalysis();
    if (state.activeTab === 'history') refreshHistoryTab();
    if (state.activeTab === 'ai') refreshAITab();
  });
  document.getElementById('videoRecBanner')?.addEventListener('click', () => switchTab('ai'));
  document.getElementById('btnModeManualPose')?.addEventListener('click', () => {
    setToolMode('manual_pose');
    showToast(`보정할 관절(${state.manualPoseJoint}) 위치를 영상에서 터치하세요.`);
  });
  document.getElementById('selManualJoint')?.addEventListener('change', (e) => {
    state.manualPoseJoint = e.target.value;
  });
  document.getElementById('btnCorrectTrackFrame')?.addEventListener('click', () => {
    if (!state.rawFrames?.length) {
      showToast('먼저 영상을 분석한 뒤 추적점 프레임 보정을 사용하세요.');
      return;
    }
    setToolMode('correct_track');
    showToast(`#${state.currentFrameIdx} 프레임의 원판 중심을 터치하면 양방향 재추적합니다.`);
  });
  document.getElementById('btnModeLifterRoi')?.addEventListener('click', () => {
    state.lifterRoiStart = null;
    setToolMode('lifter_roi');
    showToast('운동자 영역의 첫 번째 모서리를 터치하세요.');
  });
  document.getElementById('btnClearLifterRoi')?.addEventListener('click', () => {
    state.manualLifterRoi = null;
    state.lifterRoiStart = null;
    showToast('운동자 고정 영역을 해제했습니다 (자동 검출 모드).');
  });
  document.getElementById('selPoseRunMode')?.addEventListener('change', (e) => {
    state.poseRunningMode = e.target.value === 'IMAGE' ? 'IMAGE' : 'VIDEO';
    showToast(`관절 AI 실행 모드: ${state.poseRunningMode} (${state.poseRunningMode === 'VIDEO' ? '연속 추적' : '독립 프레임'})`);
  });
  const applyHideJointAtFrame = (fi, jKey) => {
    if (!state.rawFrames || !state.rawFrames[fi]) return false;
    if (!state.manualPoseOverrides) state.manualPoseOverrides = {};
    if (!state.manualPoseOverrides[fi]) state.manualPoseOverrides[fi] = {};
    if (!state.manualPoseHistory) state.manualPoseHistory = [];
    state.manualPoseHistory.push({ fi, jKey, prev: state.manualPoseOverrides[fi][jKey] ? { ...state.manualPoseOverrides[fi][jKey] } : undefined });
    state.manualPoseOverrides[fi][jKey] = { hidden: true };
    recomputeAnalysis();
    drawCurrentFrame();
    return true;
  };
  const applyUndoPoseEdit = () => {
    if (!state.manualPoseHistory?.length) return null;
    const entry = state.manualPoseHistory.pop();
    if (!state.manualPoseOverrides?.[entry.fi]) return entry.fi;
    if (entry.prev === undefined) {
      delete state.manualPoseOverrides[entry.fi][entry.jKey];
      if (Object.keys(state.manualPoseOverrides[entry.fi]).length === 0) {
        delete state.manualPoseOverrides[entry.fi];
      }
    } else {
      state.manualPoseOverrides[entry.fi][entry.jKey] = entry.prev;
    }
    recomputeAnalysis();
    drawCurrentFrame();
    return entry.fi;
  };
  document.getElementById('btnHideJoint')?.addEventListener('click', () => {
    if (!state.rawFrames?.length) {
      showToast('먼저 영상을 분석한 뒤 관절 가림 처리를 사용하세요.');
      return;
    }
    const fi = Math.max(0, Math.min(state.rawFrames.length - 1, state.currentFrameIdx));
    const jKey = state.manualPoseJoint || 'elbow';
    applyHideJointAtFrame(fi, jKey);
    showToast(`#${fi} 프레임 [${jKey}] 수동 가림(manual-hidden) 처리됨`);
  });
  document.getElementById('btnUndoPoseEdit')?.addEventListener('click', () => {
    const fi = applyUndoPoseEdit();
    if (fi === null) {
      showToast('되돌릴 관절 수정 내역이 없습니다.');
      return;
    }
    showToast(`#${fi} 프레임 직전 관절 수정을 되돌렸습니다.`);
  });
  document.getElementById('chkRotationRescue')?.addEventListener('change', (e) => {
    state.enableRotationRescue = Boolean(e.target.checked);
    showToast(`관절 회전 복구: ${state.enableRotationRescue ? 'ON (±90°/±25°)' : 'OFF'}`);
  });
  document.getElementById('inpLoadKg').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    state.loadKg = e.target.value === '' || !Number.isFinite(v) ? null : v;
    if (state.rawFrames) recomputeAnalysis();
  });
  document.getElementById('inpMachineId')?.addEventListener('input', async (e) => {
    state.machineId = String(e.target.value || '').slice(0, 24);
    await refreshSessionsAndProfile();
  });
  document.getElementById('btnMemberPill').addEventListener('click', () => switchTab('history'));

  // File load
  const handleFile = (ev) => {
    const file = ev.target.files?.[0];
    if (file) loadVideoSource(file, file.name);
    ev.target.value = '';
  };
  document.getElementById('inpVideoFile').addEventListener('change', handleFile);
  document.getElementById('inpVideoFileEmpty').addEventListener('change', handleFile);

  // Synthetic demo generator (auto-calibrates using exact generated 450mm plate = 108px)
  const runDemo = async () => {
    showToast('가상 데드리프트 데모 영상 생성 중…', 4000);
    const demo = await generateSyntheticDemoVideo();
    state.exerciseId = demo.suggestedExerciseId;
    document.getElementById('selExercise').value = demo.suggestedExerciseId;
    state.loadKg = demo.suggestedLoadKg;
    document.getElementById('inpLoadKg').value = String(demo.suggestedLoadKg);
    await loadVideoSource(demo.file, 'demo_deadlift_3reps.webm', { ...demo, isDemo: true });
    const dt = demo.suggestedTarget;
    state.targetPoint = {
      x: dt.x,
      y: dt.y,
      u: dt.x / state.analysisWidth,
      v: dt.y / state.analysisHeight,
      coordSpace: 'analysis',
      videoId: state.videoId,
      timeSec: 0,
    };
    const demoPxDiam = demo.suggestedPlateRadiusPx ? demo.suggestedPlateRadiusPx * 2 : 108;
    const demoCal = calibrateByPlateDiameter(demoPxDiam, demo.plateDiameterMm || 450, {
      width: state.analysisWidth,
      height: state.analysisHeight,
    });
    if (demoCal) {
      state.calibration = { ...demoCal, method: 'auto_demo', labelKo: '자동 보정(데모)' };
    }
    updateStatusBadges();
    drawCurrentFrame();
    showToast('데모 영상 준비 및 450mm 자동 보정 완료 (기록 저장 제외)');
  };
  document.getElementById('btnLoadDemo').addEventListener('click', runDemo);
  document.getElementById('btnLoadDemoEmpty').addEventListener('click', runDemo);

  // Camera capture modal
  const camModal = document.getElementById('cameraModal');
  const camPrev = document.getElementById('cameraPreview');
  const btnRecStart = document.getElementById('btnCamRecStart');
  const btnRecStop = document.getElementById('btnCamRecStop');

  const stopCameraTracks = () => {
    if (cameraStream) {
      cameraStream.getTracks().forEach((t) => t.stop());
      cameraStream = null;
    }
    camPrev.srcObject = null;
  };

  document.getElementById('btnOpenCamera').addEventListener('click', async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      showToast('이 브라우저에서는 카메라 API를 지원하지 않습니다.');
      return;
    }
    try {
      cameraStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
        audio: false,
      });
      camPrev.srcObject = cameraStream;
      camModal.classList.add('open');
    } catch {
      showToast('카메라 권한을 확인할 수 없습니다.');
    }
  });
  document.getElementById('btnCloseCamera').addEventListener('click', () => {
    if (cameraRecorder?.state === 'recording') cameraRecorder.stop();
    stopCameraTracks();
    camModal.classList.remove('open');
  });
  btnRecStart.addEventListener('click', () => {
    if (!cameraStream) return;
    const { mimeType, ext } = pickSupportedVideoMimeType();
    const chunks = [];
    cameraRecorder = new MediaRecorder(cameraStream, mimeType ? { mimeType } : undefined);
    cameraRecorder.ondataavailable = (e) => { if (e.data?.size > 0) chunks.push(e.data); };
    cameraRecorder.onstop = async () => {
      const blob = new Blob(chunks, { type: mimeType || 'video/webm' });
      stopCameraTracks();
      camModal.classList.remove('open');
      btnRecStart.disabled = false;
      btnRecStop.disabled = true;
      await loadVideoSource(blob, `camera_${Date.now()}.${ext}`);
    };
    cameraRecorder.start();
    btnRecStart.disabled = true;
    btnRecStop.disabled = false;
  });
  btnRecStop.addEventListener('click', () => {
    if (cameraRecorder?.state === 'recording') cameraRecorder.stop();
  });

  // Rotation & Fullscreen
  const applyRotation = (delta) => {
    if (state.analyzing || state.exporting) return showToast('작업 중에는 회전할 수 없습니다.');
    state.rotationDeg = (state.rotationDeg + delta) % 360;
    const rot = getRotatedDimensions(state.videoW, state.videoH, state.rotationDeg);
    const scale = rot.width > 640 ? 640 / rot.width : 1;
    state.analysisWidth = Math.round(rot.width * scale);
    state.analysisHeight = Math.round(rot.height * scale);
    state.targetPoint = null;
    state.calibration = null;
    state.railAxis = null;
    state.calPoints = [];
    state.manualAnglePts = [];
    invalidateAnalysisResults(`영상 회전: ${state.rotationDeg}° (추적점·보정 재지정 필요)`);
    drawCurrentFrame();
  };
  document.getElementById('btnRotate90').addEventListener('click', () => applyRotation(90));
  document.getElementById('btnRotate180').addEventListener('click', () => applyRotation(180));
  document.getElementById('btnFullscreen').addEventListener('click', () => {
    const wrap = document.getElementById('stageWrapper');
    if (document.fullscreenElement) document.exitFullscreen?.();
    else wrap.requestFullscreen?.();
  });

  // Playback & timeline
  document.getElementById('btnPlayPause').addEventListener('click', async () => {
    if (!state.videoUrl) return;
    if (state.isPlaying) {
      pauseVideo();
    } else {
      state.playStopFrame = null;
      activeVideo.playbackRate = state.playbackRate;
      await activeVideo.play().catch(() => {});
      state.isPlaying = true;
      document.getElementById('btnPlayPause').textContent = '⏸ 일시정지';
      startPlaybackLoop();
    }
  });
  document.getElementById('btnPrevFrame').addEventListener('click', async () => {
    pauseVideo();
    if (state.analysis?.frames?.length) {
      await jumpToFrame(state.currentFrameIdx - 1);
    } else {
      const nextT = Math.max(0, activeVideo.currentTime - 1 / state.fps);
      await seekVideo(activeVideo, nextT);
      updateTimeReadout(nextT);
      drawCurrentFrame();
    }
  });
  document.getElementById('btnNextFrame').addEventListener('click', async () => {
    pauseVideo();
    if (state.analysis?.frames?.length) {
      await jumpToFrame(state.currentFrameIdx + 1);
    } else {
      const nextT = Math.min(state.duration, activeVideo.currentTime + 1 / state.fps);
      await seekVideo(activeVideo, nextT);
      updateTimeReadout(nextT);
      drawCurrentFrame();
    }
  });
  document.getElementById('timelineScrubber').addEventListener('input', async (e) => {
    pauseVideo();
    const t = Number(e.target.value);
    await seekVideo(activeVideo, t);
    syncFrameIndexFromTime(t);
    updateTimeReadout(t);
    updateStatusBadges();
    drawCurrentFrame();
  });
  document.querySelectorAll('[data-rate]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.playbackRate = Number(btn.dataset.rate);
      activeVideo.playbackRate = state.playbackRate;
      document.querySelectorAll('[data-rate]').forEach((b) => b.classList.toggle('active', b === btn));
    });
  });

  // Target, Calibration, Drawer & Analysis Mode tools
  const openQuickCalibration = () => {
    const refMm = document.getElementById('inpQuickRefMm')?.value || '450';
    document.getElementById('inpRefMm').value = refMm;
    document.getElementById('inlineCalBar')?.classList.add('show');
    setToolMode('cal_plate');
    showToast(`원판 양끝을 드래그해 보정하세요 (${refMm}mm)`);
  };
  document.getElementById('btnModeTarget').addEventListener('click', () => {
    document.getElementById('inlineCalBar')?.classList.remove('show');
    setToolMode('target');
  });
  document.getElementById('btnModeCalPlate').addEventListener('click', openQuickCalibration);
  document.getElementById('chipCal').addEventListener('click', () => {
    if (!state.videoUrl) return showToast('먼저 영상을 불러오세요.');
    openQuickCalibration();
  });
  document.getElementById('inpQuickRefMm').addEventListener('input', (e) => {
    document.getElementById('inpRefMm').value = e.target.value;
    syncPlateDiameterLabel(e.target.value);
  });
  document.getElementById('inpRefMm').addEventListener('input', (e) => {
    document.getElementById('inpQuickRefMm').value = e.target.value;
    syncPlateDiameterLabel(e.target.value);
  });
  document.querySelectorAll('[data-plate-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mm = btn.dataset.platePreset;
      document.getElementById('inpQuickRefMm').value = mm;
      document.getElementById('inpRefMm').value = mm;
      syncPlateDiameterLabel(mm);
      showToast(`기준 원판 지름: ${mm}mm`);
    });
  });
  document.getElementById('btnCalSemiAuto').addEventListener('click', () => {
    if (!state.videoUrl) return showToast('먼저 영상을 불러오세요.');
    setToolMode('cal_semi');
    showToast('원판 중심을 한 번 터치하면 외곽을 자동 탐색해 보정합니다.');
  });
  document.getElementById('btnCalClear').addEventListener('click', () => {
    state.calibration = null;
    state.calPoints = [];
    document.getElementById('inlineCalBar')?.classList.remove('show');
    if (state.rawFrames) recomputeAnalysis();
    updateStatusBadges();
    drawCurrentFrame();
    showToast('거리 보정이 해제되었습니다 (px / px/s만 표시).');
  });
  document.getElementById('btnCancelCal').addEventListener('click', () => {
    document.getElementById('inlineCalBar')?.classList.remove('show');
    setToolMode('target');
  });
  document.getElementById('btnToggleTools').addEventListener('click', (e) => {
    state.toolsOpen = !state.toolsOpen;
    const drawer = document.getElementById('toolsDrawer');
    drawer?.classList.toggle('open', state.toolsOpen);
    e.currentTarget.setAttribute('aria-expanded', String(state.toolsOpen));
    e.currentTarget.classList.toggle('active', state.toolsOpen);
  });
  document.querySelectorAll('[data-amode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.analysisMode = btn.dataset.amode;
      document.querySelectorAll('[data-amode]').forEach((b) => b.classList.toggle('active', b === btn));
      showToast(state.analysisMode === 'preview' ? '빠른 미리보기 모드 (12fps · 480px)' : '정밀 분석 모드 (전체 FPS · 640px)');
    });
  });
  document.getElementById('btnToggleAutoSave').addEventListener('click', (e) => {
    state.autoSaveEnabled = !state.autoSaveEnabled;
    e.currentTarget.classList.toggle('active', state.autoSaveEnabled);
    e.currentTarget.textContent = `자동 저장 ${state.autoSaveEnabled ? 'ON' : 'OFF'}`;
  });
  document.getElementById('btnModeCal2pt').addEventListener('click', () => {
    document.getElementById('inpRefMm').value = String(state.calTwoPtMm);
    setToolMode('cal_2pt');
    showToast('실제 거리를 아는 두 지점을 차례로 터치하세요.');
  });
  document.getElementById('btnModeRailAxis').addEventListener('click', () => {
    state.railPoints = [];
    setToolMode('rail_axis');
    showToast('레일 시작점(A)을 터치한 뒤 밀기 방향 끝점(B)을 터치하세요.');
  });
  document.getElementById('btnModeRailQuick')?.addEventListener('click', () => {
    state.railPoints = [];
    setToolMode('rail_axis');
    showToast('레일 시작점(A)을 터치한 뒤 밀기 방향 끝점(B)을 터치하세요.');
  });
  document.getElementById('btnModeRailCal').addEventListener('click', () => {
    if (!state.railAxis?.pA || !state.railAxis?.pB) {
      state.railPoints = [];
      setToolMode('rail_axis');
      showToast('먼저 레일 시작점(A)과 끝점(B)을 터치하세요.');
      return;
    }
    const raw = window.prompt('지정한 레일 구간(A→B)의 실제 이동거리를 mm 단위로 입력하세요 (예: 600):', '600');
    const mm = Number(raw);
    if (!Number.isFinite(mm) || mm <= 10) {
      showToast('유효한 거리(mm)를 입력하세요.');
      return;
    }
    const cal = calibrateByTwoPoints(state.railAxis.pA, state.railAxis.pB, mm, {
      width: state.analysisWidth,
      height: state.analysisHeight,
    });
    if (cal) {
      state.calibration = { ...cal, method: 'machine_rail', labelKo: '머신 레일' };
      if (state.rawFrames) recomputeAnalysis();
      updateStatusBadges();
      drawCurrentFrame();
      showToast(`머신 레일 보정 완료: ${fmtDistMm(mm)} (${cal.mmPerPx.toFixed(2)} mm/px)`);
    }
  });
  document.getElementById('btnClearRailAxis').addEventListener('click', () => {
    state.railAxis = null;
    state.railPoints = [];
    if (state.rawFrames) recomputeAnalysis();
    drawCurrentFrame();
    showToast('레일 축이 초기화되었습니다.');
  });
  document.getElementById('btnModeAngle').addEventListener('click', () => {
    state.manualAnglePts = [];
    setToolMode('angle');
    showToast('관절각을 측정할 3개 지점(시작→꼭짓점→끝)을 터치하세요.');
  });
  document.getElementById('btnClearAngle').addEventListener('click', () => {
    state.manualAnglePts = [];
    state.manualAngleDeg = null;
    drawCurrentFrame();
  });

  const runAutoPlateAndCal = (shouldCalibrate = false) => {
    if (!state.videoUrl) return showToast('먼저 영상을 불러오세요.');
    const w = state.analysisWidth;
    const h = state.analysisHeight;
    const ex = extractFrameGrayscaleSafe(activeVideo, w, h, state.rotationDeg, {
      sourceType: state.videoSourceType,
      recoveryAttempted: Boolean(state.pixelAccessStatus?.recoveryAttempted),
    });
    if (!ex.ok) {
      renderErrorBanner(ex.error);
      showToast(`${ex.error.titleKo}: ${ex.error.hintKo}`, 4200);
      return;
    }
    const gray = ex.gray;
    const cands = detectPlateCandidates(gray, w, h, 3);
    state.plateCandidates = cands;
    if (cands.length > 0) {
      const top = cands[0];
      state.targetPoint = {
        x: top.x,
        y: top.y,
        u: top.x / w,
        v: top.y / h,
        coordSpace: 'analysis',
        videoId: state.videoId,
        timeSec: Number.isFinite(activeVideo.currentTime) ? activeVideo.currentTime : 0,
      };
      if (shouldCalibrate && top.radius >= 8) {
        const refMm = Number(document.getElementById('inpRefMm').value) || 450;
        const cal = calibrateByPlateDiameter(top.radius * 2, refMm, { width: w, height: h });
        if (cal) {
          state.calibration = { ...cal, method: 'auto_plate', labelKo: '자동 원판' };
          document.getElementById('inlineCalBar')?.classList.remove('show');
          if (state.rawFrames) recomputeAnalysis();
          showToast(`자동 검출·보정 완료: ${refMm}mm ≈ ${Math.round(top.radius * 2)}px (${cal.mmPerPx.toFixed(2)} mm/px)`);
        }
      } else {
        showToast(`원판 후보 ${cands.length}개 검출됨 (최상위 후보 선택 — 필요시 수동 터치)`);
      }
    } else {
      showToast('자동 원판 후보를 찾지 못했습니다. 수동으로 원판 중심을 터치하세요.');
    }
    updateStatusBadges();
    drawCurrentFrame();
  };
  document.getElementById('btnAutoPlate').addEventListener('click', () => runAutoPlateAndCal(false));
  document.getElementById('btnCalAutoQuick').addEventListener('click', () => runAutoPlateAndCal(true));

  // Tracker engine selector (v8.0 MAX CORE)
  document.getElementById('selTrackerEngine')?.addEventListener('change', (e) => {
    const val = e.target.value;
    state.trackerEngine = val === 'zncc_v7' ? 'zncc_v7' : (val === 'multi' ? 'multi' : 'focus');
    showToast(`추적 엔진 변경: ${state.trackerEngine === 'focus' ? 'Focus MAX' : state.trackerEngine === 'multi' ? 'Multi 회전·크기' : 'Legacy ZNCC v7'}`);
  });

  // Sliders
  document.getElementById('rngPatch').addEventListener('input', (e) => {
    state.patchRadius = Number(e.target.value);
    document.getElementById('valPatch').textContent = `${state.patchRadius}px`;
  });
  document.getElementById('rngSearch').addEventListener('input', (e) => {
    state.searchRadius = Number(e.target.value);
    document.getElementById('valSearch').textContent = `${state.searchRadius}px`;
  });
  document.getElementById('rngTilt').addEventListener('input', (e) => {
    state.tiltDeg = Number(e.target.value);
    document.getElementById('valTilt').textContent = `${state.tiltDeg.toFixed(1)}°`;
    if (state.rawFrames) recomputeAnalysis();
  });

  // Trim
  document.getElementById('inpTrimStart').addEventListener('change', (e) => {
    state.trimStart = Math.max(0, Number(e.target.value) || 0);
  });
  document.getElementById('inpTrimEnd').addEventListener('change', (e) => {
    state.trimEnd = e.target.value === '' ? null : Number(e.target.value);
  });
  document.getElementById('btnUseCurrTrimStart').addEventListener('click', () => {
    state.trimStart = Number(activeVideo.currentTime.toFixed(2));
    document.getElementById('inpTrimStart').value = String(state.trimStart);
    showToast(`분석 시작점: ${state.trimStart}s`);
  });
  document.getElementById('btnUseCurrTrimEnd').addEventListener('click', () => {
    state.trimEnd = Number(activeVideo.currentTime.toFixed(2));
    document.getElementById('inpTrimEnd').value = String(state.trimEnd);
    showToast(`분석 종료점: ${state.trimEnd}s`);
  });

  // Analysis toggles & buttons
  document.getElementById('btnToggleStab').addEventListener('click', (e) => {
    state.stabilizationEnabled = !state.stabilizationEnabled;
    e.currentTarget.classList.toggle('active', state.stabilizationEnabled);
    e.currentTarget.textContent = `흔들림 보정 ${state.stabilizationEnabled ? 'ON' : 'OFF'}`;
    if (state.rawFrames) recomputeAnalysis();
  });
  document.getElementById('btnTogglePose').addEventListener('click', (e) => {
    state.poseAIEnabled = !state.poseAIEnabled;
    e.currentTarget.classList.toggle('active-sky', state.poseAIEnabled);
    e.currentTarget.textContent = `관절 AI ${state.poseAIEnabled ? 'ON' : 'OFF'}`;
  });
  document.getElementById('selSideMode').addEventListener('change', (e) => {
    state.sideMode = e.target.value;
  });
  document.getElementById('btnAnalyze').addEventListener('click', runAnalysis);
  document.getElementById('btnReanalyze').addEventListener('click', runAnalysis);
  document.getElementById('btnStopAnalyze').addEventListener('click', () => {
    state.analyzeSignal.cancelled = true;
  });

  // Barbell Lock & Overlays
  document.getElementById('btnBarbellLock').addEventListener('click', (e) => {
    state.barbellLock = !state.barbellLock;
    e.currentTarget.classList.toggle('active', state.barbellLock);
    e.currentTarget.textContent = state.barbellLock ? '바벨 고정 ON' : '바벨 고정';
    document.getElementById('lockInlineRow')?.classList.toggle('show', state.barbellLock);
    drawCurrentFrame();
  });
  document.getElementById('btnBlurMargins').addEventListener('click', (e) => {
    state.blurMargins = !state.blurMargins;
    e.currentTarget.classList.toggle('active', state.blurMargins);
    e.currentTarget.textContent = `여백 블러 ${state.blurMargins ? 'ON' : 'OFF'}`;
    drawCurrentFrame();
  });
  document.getElementById('btnCompareMode').addEventListener('click', (e) => {
    state.compareMode = !state.compareMode;
    e.currentTarget.classList.toggle('active-yellow', state.compareMode);
    document.getElementById('rowCompareSplit').style.display = state.compareMode ? 'flex' : 'none';
    drawCurrentFrame();
  });
  document.getElementById('rngLockZoom').addEventListener('input', (e) => {
    state.lockZoom = Number(e.target.value);
    document.getElementById('valLockZoom').textContent = `${state.lockZoom.toFixed(2)}x`;
    drawCurrentFrame();
  });
  document.getElementById('rngCompareSplit').addEventListener('input', (e) => {
    state.compareSplit = Number(e.target.value);
    document.getElementById('valCompareSplit').textContent = `${Math.round(state.compareSplit * 100)}%`;
    drawCurrentFrame();
  });
  document.querySelectorAll('[data-ov]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.ov;
      state.overlays[key] = !state.overlays[key];
      const cls = key === 'skeleton' || key === 'jointAngles' ? 'active-sky'
        : key === 'refLines' || key === 'momentArm' ? 'active-yellow' : 'active';
      btn.classList.toggle(cls, state.overlays[key]);
      drawCurrentFrame();
    });
  });

  // Exports (WebCodecs exact PTS/VFR timeline + Export Settings Modal)
  const needAnalysis = () => {
    if (!state.analysis) {
      showToast('먼저 분석을 실행하세요.');
      return false;
    }
    return true;
  };

  function updateExportSummary() {
    const mainEl = document.getElementById('expSummaryMain');
    const subEl = document.getElementById('expSummarySub');
    const badgeEl = document.getElementById('lblExportBadge');
    const audioChk = document.getElementById('chkExpAudio');
    const audioLbl = document.getElementById('lblExpAudio');
    if (!mainEl || !subEl) return;

    const opts = state.exportOptions;
    if (badgeEl) {
      badgeEl.textContent = `원본 1x · ${opts.format.toUpperCase()}`;
    }

    const tl = state.sourceTimeline;
    const rawDur = Number.isFinite(tl?.exactDurationSec) && tl.exactDurationSec > 0
      ? tl.exactDurationSec
      : (Number.isFinite(state.duration) && state.duration > 0 ? state.duration : 0);
    const dims = computeExportDimensions(state.videoW || 640, state.videoH || 480, state.rotationDeg, opts.resolution);
    const hasAudioKnown = tl ? Boolean(tl.hasAudioTrack) : null;
    if (audioChk && audioLbl) {
      if (hasAudioKnown === false) {
        audioChk.checked = false;
        audioChk.disabled = true;
        opts.includeAudio = false;
        audioLbl.classList.add('disabled');
        audioLbl.title = '원본 영상에 오디오 트랙이 없습니다.';
      } else {
        audioChk.disabled = false;
        audioLbl.classList.remove('disabled');
        audioLbl.title = '';
      }
    }

    if (rawDur <= 0) {
      mainEl.textContent = '예상 영상 길이: —';
      subEl.textContent = '영상을 불러오면 원본 PTS/FPS 정보를 자동으로 분석합니다.';
      return;
    }

    const previewTl = buildExportTimeline(tl, state.analysis, rawDur, {
      speed: opts.speed,
      trimOnly: opts.trimOnly,
      trimStart: state.trimStart,
      trimEnd: state.trimEnd,
      fallbackFps: tl?.avgFps || state.fps || 30,
    });
    const fpsTag = `${previewTl.avgFps.toFixed(1)} FPS${previewTl.isVFR ? ' (VFR 보존)' : ''}`;
    const srcTag = previewTl.source === 'container' ? '원본 PTS 보존' : '분석 시간축 기준';
    const audioTag = hasAudioKnown === false ? '오디오 없음' : (opts.includeAudio ? '오디오 유지' : '무음');
    mainEl.textContent = `예상 영상 길이: ${previewTl.expectedDurationSec.toFixed(2)}초`;
    subEl.textContent = `원본 ${previewTl.sourceDurationSec.toFixed(2)}초 · ${opts.speed}x · ${dims.width}×${dims.height} · ${fpsTag} · ${srcTag} · ${audioTag}`;
  }
  window.__updateExportSummary = updateExportSummary;

  const setExportProgressUI = (active, info = {}) => {
    const inlineWrap = document.getElementById('exportInlineProgress');
    const inlineMsg = document.getElementById('exportInlineMsg');
    const inlineBar = document.getElementById('exportInlineBar');
    const modalWrap = document.getElementById('exportModalProgress');
    const modalMsg = document.getElementById('exportModalMsg');
    const modalPct = document.getElementById('exportModalPct');
    const modalBar = document.getElementById('exportModalBar');
    const btnStart = document.getElementById('btnStartExportModal');
    const btnCancelModal = document.getElementById('btnCancelExportModal');

    const pct = Math.max(0, Math.min(100, Math.round(info.pct ?? 0)));
    const msg = info.message || (active ? `인코딩 중… ${pct}%` : '대기 중');
    if (inlineWrap) inlineWrap.classList.toggle('show', active);
    if (inlineMsg) inlineMsg.textContent = msg;
    if (inlineBar) inlineBar.style.width = `${pct}%`;
    if (modalWrap) modalWrap.classList.toggle('show', active);
    if (modalMsg) modalMsg.textContent = msg;
    if (modalPct) modalPct.textContent = `${pct}%`;
    if (modalBar) modalBar.style.width = `${pct}%`;
    if (btnStart) btnStart.disabled = active;
    if (btnCancelModal) btnCancelModal.style.display = active ? 'inline-flex' : 'none';
  };

  const syncExportModalControls = () => {
    const opts = state.exportOptions;
    document.querySelectorAll('[data-exp-speed]').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.expSpeed) === opts.speed);
    });
    document.querySelectorAll('[data-exp-res]').forEach((b) => {
      b.classList.toggle('active', b.dataset.expRes === opts.resolution);
    });
    document.querySelectorAll('[data-exp-fmt]').forEach((b) => {
      b.classList.toggle('active', b.dataset.expFmt === opts.format);
    });
    const setChk = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.checked = Boolean(v);
    };
    setChk('chkExpBarpath', opts.overlays.barpath);
    setChk('chkExpPose', opts.overlays.skeleton || opts.overlays.jointAngles);
    setChk('chkExpHud', opts.overlays.hud);
    setChk('chkExpLock', opts.barbellLock);
    setChk('chkExpSticking', opts.overlays.sticking);
    setChk('chkExpMoment', opts.overlays.momentArm || opts.overlays.refLines);
    setChk('chkExpAudio', opts.includeAudio);
    setChk('chkExpWatermark', opts.showWatermark);
    updateExportSummary();
  };

  const runVideoExport = async (mode, customOpts = {}) => {
    if (!needAnalysis()) return null;
    if (state.analyzing || state.exporting) {
      showToast('진행 중인 작업이 끝난 뒤 저장하세요.');
      return null;
    }
    state.exporting = true;
    state.exportSignal = { cancelled: false };
    const speed = customOpts.speed ?? 1;
    const resolution = customOpts.resolution ?? 'original';
    const format = customOpts.format ?? 'mp4';
    const includeAudio = Boolean(customOpts.includeAudio);
    const overlays = customOpts.overlays ?? null;
    const showWatermark = Boolean(customOpts.showWatermark);
    const trimOnly = Boolean(customOpts.trimOnly);
    const autoDownload = customOpts.autoDownload !== false;

    setExportProgressUI(true, { pct: 0, message: `${speed}x ${format.toUpperCase()} 인코딩 준비 중…` });
    showToast(mode === 'locked' ? `바벨고정 ${speed}x 영상 인코딩 중…` : `${speed}x 분석영상 인코딩 중…`, 4000);
    try {
      const res = await exportRenderedVideo(
        activeVideo,
        state.analysis,
        (ctx, src, w, h, idx, lastAnchor, locked, extraOpts = {}) =>
          renderOverlayFrame(ctx, src, w, h, idx, state, {
            forceLocked: locked,
            overrideLastValidAnchor: lastAnchor,
            forExport: true,
            sampledFrame: extraOpts.sampledFrame ?? null,
            effectiveFrameIdx: extraOpts.effectiveFrameIdx ?? idx,
            overlayOverrides: extraOpts.overlayOverrides ?? null,
            showWatermark: Boolean(extraOpts.showWatermark),
          }),
        {
          mode,
          format,
          speed,
          resolution,
          includeAudio,
          overlays,
          showWatermark,
          trimOnly,
          trimStart: state.trimStart,
          trimEnd: state.trimEnd,
          fps: state.fps,
          rotationDeg: state.rotationDeg,
          sourceTimeline: state.sourceTimeline,
          sourceFile: state.videoFile,
          autoDownload,
          signal: state.exportSignal,
          onProgress: (p) => setExportProgressUI(true, p),
          _testHookAfterFrame: customOpts._testHookAfterFrame ?? null,
        }
      );
      if (res.cancelled) {
        showToast('영상 저장을 취소했습니다.');
        return res;
      }
      state.lastExportMeta = {
        ...res,
        blobSize: res.blob?.size || 0,
        previewPlaybackRateAtExport: state.playbackRate,
      };
      if (res.filename) {
        const audioNote = includeAudio && res.audioStatus === 'no_audio_track'
          ? ' · 원본 오디오 없음'
          : (res.hasAudio ? ' · 오디오 포함' : ' · 무음');
        showToast(`저장 완료: ${res.expectedDurationSec.toFixed(2)}초 · ${res.exportSpeed}x · ${res.width}×${res.height}${audioNote}`);
      }
      return res;
    } catch (err) {
      showToast(`영상 저장 실패: ${err?.message || '인코딩 오류'}`);
      throw err;
    } finally {
      state.exporting = false;
      setExportProgressUI(false);
      flushPendingRevokeUrls();
    }
  };

  // Export Settings Modal wiring
  const exportModal = document.getElementById('exportModal');
  document.getElementById('btnOpenExportModal')?.addEventListener('click', () => {
    if (!needAnalysis()) return;
    document.getElementById('toastBox')?.classList.remove('show');
    // Always default export speed to 1x when opening modal (independent of preview playbackRate)
    state.exportOptions.speed = 1;
    state.exportOptions.barbellLock = Boolean(state.barbellLock);
    state.exportOptions.overlays = { ...state.overlays };
    syncExportModalControls();
    exportModal?.classList.add('open');
  });
  document.getElementById('btnCloseExportModal')?.addEventListener('click', () => {
    exportModal?.classList.remove('open');
  });
  exportModal?.addEventListener('click', (e) => {
    if (e.target === exportModal && !state.exporting) exportModal.classList.remove('open');
  });
  document.querySelectorAll('[data-exp-speed]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.exportOptions.speed = Number(btn.dataset.expSpeed) || 1;
      syncExportModalControls();
    });
  });
  document.querySelectorAll('[data-exp-res]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.exportOptions.resolution = btn.dataset.expRes || 'original';
      syncExportModalControls();
    });
  });
  document.querySelectorAll('[data-exp-fmt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.exportOptions.format = btn.dataset.expFmt || 'mp4';
      syncExportModalControls();
    });
  });
  const bindExpChk = (id, fn) => {
    document.getElementById(id)?.addEventListener('change', (e) => {
      fn(Boolean(e.target.checked));
      updateExportSummary();
    });
  };
  bindExpChk('chkExpBarpath', (v) => { state.exportOptions.overlays.barpath = v; });
  bindExpChk('chkExpPose', (v) => {
    state.exportOptions.overlays.skeleton = v;
    state.exportOptions.overlays.jointAngles = v;
  });
  bindExpChk('chkExpHud', (v) => { state.exportOptions.overlays.hud = v; });
  bindExpChk('chkExpLock', (v) => { state.exportOptions.barbellLock = v; });
  bindExpChk('chkExpSticking', (v) => { state.exportOptions.overlays.sticking = v; });
  bindExpChk('chkExpMoment', (v) => {
    state.exportOptions.overlays.momentArm = v;
    state.exportOptions.overlays.refLines = v;
  });
  bindExpChk('chkExpAudio', (v) => { state.exportOptions.includeAudio = v; });
  bindExpChk('chkExpWatermark', (v) => { state.exportOptions.showWatermark = v; });

  const cancelExport = () => {
    if (state.exporting) {
      state.exportSignal.cancelled = true;
      showToast('저장 취소 요청 중…');
    }
  };
  document.getElementById('btnCancelExportInline')?.addEventListener('click', cancelExport);
  document.getElementById('btnCancelExportModal')?.addEventListener('click', cancelExport);

  document.getElementById('btnStartExportModal')?.addEventListener('click', async () => {
    const opts = state.exportOptions;
    const mode = opts.barbellLock ? 'locked' : 'analyzed';
    try {
      const res = await runVideoExport(mode, {
        speed: opts.speed,
        resolution: opts.resolution,
        format: opts.format,
        includeAudio: opts.includeAudio,
        overlays: { ...opts.overlays },
        showWatermark: opts.showWatermark,
        trimOnly: opts.trimOnly,
      });
      if (res && !res.cancelled) {
        exportModal?.classList.remove('open');
      }
    } catch {
      // toast already displayed
    }
  });

  // Quick 1x export buttons (ALWAYS 1x original speed, original resolution, MP4)
  document.getElementById('btnExpVideo').addEventListener('click', () => {
    runVideoExport('analyzed', { speed: 1, resolution: 'original', format: 'mp4', includeAudio: false }).catch(() => {});
  });
  document.getElementById('btnExpLocked').addEventListener('click', () => {
    runVideoExport('locked', { speed: 1, resolution: 'original', format: 'mp4', includeAudio: false }).catch(() => {});
  });

  // Read-only test & diagnostic hook (does not alter normal user behavior)
  window.__barpathTestExport = {
    getAppVersion: () => APP_VERSION,
    getLastMeta: () => state.lastExportMeta,
    getSourceTimeline: () => state.sourceTimeline,
    getPlaybackRate: () => state.playbackRate,
    getLastAnalysisBench: () => state.lastAnalysisMeta,
    getCacheHits: () => state.trackingCacheHits,
    getDiagnostics: () => ({
      tracker: state.analysis?.trackerDiagnostics || state.lastTrackerDiagnostics || null,
      pose: state.analysis?.poseDiagnostics || state.lastPoseDiagnostics || poseEngine.getDiagnostics?.() || null,
      calibration: state.analysis?.calibration || state.calibration || null,
      poseStatus: poseEngine.getStatusInfo?.() || null,
      cameraView: state.analysis?.poseSummary?.cameraView || null,
      recommendation: state.analysis?.recommendation || null,
    }),
    setTrackerEngine: (engine) => {
      state.trackerEngine = engine === 'zncc_v7' ? 'zncc_v7' : (engine === 'multi' ? 'multi' : 'focus');
      const sel = document.getElementById('selTrackerEngine');
      if (sel) sel.value = state.trackerEngine;
      return state.trackerEngine;
    },
    getTrackerEngine: () => state.trackerEngine,
    setPoseRunningMode: (mode) => {
      state.poseRunningMode = mode === 'IMAGE' ? 'IMAGE' : 'VIDEO';
      const sel = document.getElementById('selPoseRunMode');
      if (sel) sel.value = state.poseRunningMode;
      return state.poseRunningMode;
    },
    setRotationRescue: (enabled) => {
      state.enableRotationRescue = Boolean(enabled);
      const chk = document.getElementById('chkRotationRescue');
      if (chk) chk.checked = state.enableRotationRescue;
      return state.enableRotationRescue;
    },
    setManualLifterRoi: (roi) => {
      state.manualLifterRoi = roi || null;
      return state.manualLifterRoi;
    },
    hideJointAtFrame: (frameIdx, jointKey) => applyHideJointAtFrame(frameIdx, jointKey),
    undoPoseEdit: () => applyUndoPoseEdit(),
    exportPoseLabSchema: () => (state.analysis ? toPoseLabSchema(state.analysis) : null),
    retrackFrame: async (frameIdx, x, y) => {
      if (!state.rawFrames?.length) return null;
      const updated = await retrackFromCorrectedFrame(activeVideo, state.rawFrames, frameIdx, { x, y }, {
        width: state.analysisWidth,
        height: state.analysisHeight,
        rotationDeg: state.rotationDeg,
        trackerEngine: state.trackerEngine,
        patchRadius: state.patchRadius,
        searchRadius: state.searchRadius,
      });
      state.rawFrames = updated;
      state.lastTrackerDiagnostics = null;
      recomputeAnalysis();
      return state.analysis?.trackerDiagnostics || null;
    },
    getAnalysisSummary: () => (state.analysis ? {
      exerciseId: state.analysis.exerciseId,
      machineId: state.analysis.machineId || null,
      width: state.analysis.width,
      height: state.analysis.height,
      totalFrames: state.analysis.frames?.length || 0,
      trackedFrames: state.analysis.frames?.filter((f) => f.tracked).length || 0,
      railAxis: state.analysis.railAxis || null,
      railAxisAutoDetected: Boolean(state.analysis.railAxisAutoDetected),
      vbt: state.analysis.vbt?.summary || null,
      barpath: state.analysis.barpath?.overall || null,
      poseSummary: state.analysis.poseSummary || null,
    } : null),
    getRawFramesSample: () => (state.analysis?.frames || []).map((f) => ({
      i: f.frameIdx,
      t: f.time,
      tracked: f.tracked,
      x: f.rawX,
      y: f.rawY,
      status: f.status,
    })),
    getLiftGradeSummary: () => (state.analysis ? {
      has8Phases: Boolean(state.analysis.sticking?.byRep?.some((r) => Boolean(r.phases))),
      performanceScores: state.analysis.performanceScores || null,
      poseComparison: state.analysis.poseComparison ? {
        available: state.analysis.poseComparison.available,
        source: state.analysis.poseComparison.source,
        maxDrift: state.analysis.poseComparison.maxDrift || null,
      } : null,
      plateLoading: calculatePlateLoading(state.analysis.loadKg ?? state.loadKg, { barKg: state.plateBarKg }),
    } : null),
    cancel: cancelExport,
    run: async (mode = 'analyzed', opts = {}) => {
      const res = await runVideoExport(mode, { ...opts, autoDownload: false });
      if (!res || res.cancelled || !res.blob) return res;
      const bytes = new Uint8Array(await res.blob.arrayBuffer());
      let bin = '';
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
      }
      return { ...res, blob: undefined, base64: btoa(bin), blobSize: bytes.length };
    },
  };
  document.getElementById('btnExpPNG').addEventListener('click', async () => {
    if (!state.videoUrl) {
      showToast('저장할 영상 프레임이 없습니다.');
      return;
    }
    try {
      const snap = document.createElement('canvas');
      snap.width = displayCanvas.width;
      snap.height = displayCanvas.height;
      const sCtx = snap.getContext('2d');
      if (videoDisplayCanvas) sCtx.drawImage(videoDisplayCanvas, 0, 0, snap.width, snap.height);
      sCtx.drawImage(displayCanvas, 0, 0, snap.width, snap.height);
      const ok = await exportCanvasPNG(snap, state.exerciseId);
      showToast(ok ? 'PNG 스냅샷을 저장했습니다.' : 'PNG 저장에 실패했습니다.');
    } catch (err) {
      const info = classifyPixelAccessError(err, { sourceType: state.videoSourceType, recoveryAttempted: true });
      showToast(`${info.titleKo}: PNG 저장이 차단되었습니다.`);
    }
  });
  document.getElementById('btnExpFrameCSV').addEventListener('click', () => {
    if (!needAnalysis()) return;
    exportFrameCSV(state.analysis);
    showToast('프레임별 CSV를 저장했습니다.');
  });
  document.getElementById('btnExpRepCSV').addEventListener('click', () => {
    if (!needAnalysis()) return;
    exportRepCSV(state.analysis);
    showToast('반복별 CSV를 저장했습니다.');
  });
  document.getElementById('btnExpJSON').addEventListener('click', () => {
    if (!needAnalysis()) return;
    exportSessionJSON(state.analysis, state.memberCode);
    showToast('세션 분석 JSON을 저장했습니다.');
  });
  document.getElementById('btnExpPoseLabJSON')?.addEventListener('click', () => {
    if (!needAnalysis()) return;
    const payload = toPoseLabSchema(state.analysis);
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `barpath_pose_lab_${state.exerciseId}_${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Pose Lab v1 호환(barpath.pose/1) JSON을 저장했습니다.');
  });
  document.getElementById('btnSaveProject').addEventListener('click', () => {
    exportProjectJSON(state);
    showToast('프로젝트 설정/데이터 JSON을 저장했습니다.');
  });
  document.getElementById('inpLoadProject').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!parsed || parsed.type !== 'project_state' || !parsed.settings || typeof parsed.settings !== 'object') {
        throw new Error('올바른 프로젝트 JSON 파일이 아닙니다.');
      }
      const s = parsed.settings;
      // Strict allowlist restore (G02) — never Object.assign arbitrary keys
      if (typeof s.memberCode === 'string' && s.memberCode.trim()) {
        state.memberCode = s.memberCode.trim();
        localStorage.setItem('barpath_member_code', state.memberCode);
        document.getElementById('btnMemberPill').textContent = state.memberCode;
      }
      if (typeof s.exerciseId === 'string') {
        state.exerciseId = s.exerciseId;
        state.historyExerciseFilter = s.exerciseId;
        document.getElementById('selExercise').value = s.exerciseId;
      }
      state.loadKg = Number.isFinite(s.loadKg) && s.loadKg > 0 ? s.loadKg : null;
      document.getElementById('inpLoadKg').value = state.loadKg !== null ? String(state.loadKg) : '';
      state.rotationDeg = Number.isFinite(s.rotationDeg) ? s.rotationDeg : 0;
      state.tiltDeg = Number.isFinite(s.tiltDeg) ? s.tiltDeg : 0;
      state.trimStart = Number.isFinite(s.trimStart) ? s.trimStart : 0;
      state.trimEnd = Number.isFinite(s.trimEnd) ? s.trimEnd : null;
      state.calibration = s.calibration && Number.isFinite(s.calibration.mmPerPx) ? s.calibration : null;
      state.targetPoint = s.targetPoint && Number.isFinite(s.targetPoint.x) ? s.targetPoint : null;
      state.railAxis = s.railAxis && s.railAxis.pA && s.railAxis.pB ? s.railAxis : null;
      if (s.overlays && typeof s.overlays === 'object') {
        for (const k of ['barpath', 'refLines', 'skeleton', 'jointAngles', 'momentArm', 'sticking', 'hud']) {
          if (typeof s.overlays[k] === 'boolean') state.overlays[k] = s.overlays[k];
        }
      }
      if (typeof s.barbellLock === 'boolean') state.barbellLock = s.barbellLock;
      if (Number.isFinite(s.lockZoom)) state.lockZoom = s.lockZoom;
      if (typeof s.blurMargins === 'boolean') state.blurMargins = s.blurMargins;
      if (typeof s.stabilizationEnabled === 'boolean') state.stabilizationEnabled = s.stabilizationEnabled;
      if (typeof s.poseAIEnabled === 'boolean') state.poseAIEnabled = s.poseAIEnabled;
      if (typeof s.sideMode === 'string') state.sideMode = s.sideMode;
      state.manualBoundaries = Array.isArray(s.manualBoundaries) ? s.manualBoundaries : null;
      state.fps = Number.isFinite(parsed.fps) && parsed.fps > 0
        ? parsed.fps
        : (Number.isFinite(s.fps) && s.fps > 0 ? s.fps : 24);
      state.timingQuality = parsed.timingQuality || 'exact';

      await refreshSessionsAndProfile();

      if (Array.isArray(parsed.rawFrames) && parsed.rawFrames.length > 0) {
        state.rawFrames = parsed.rawFrames;
        state.analysisWidth = Number.isFinite(parsed.width) ? parsed.width : 640;
        state.analysisHeight = Number.isFinite(parsed.height) ? parsed.height : 480;
        recomputeAnalysis();
      } else {
        invalidateAnalysisResults();
      }
      const metaMismatch = parsed.videoMeta?.videoName && state.videoName && parsed.videoMeta.videoName !== state.videoName;
      showToast(metaMismatch
        ? '프로젝트 수치를 불러왔습니다 (현재 열린 영상과 파일명이 다릅니다 — 일치하는 영상을 다시 선택하세요).'
        : '프로젝트 상태를 불러왔습니다.');
    } catch (err) {
      showToast(err?.message || '올바른 프로젝트 JSON 파일이 아닙니다.');
    }
  });

  document.getElementById('selHudPos')?.addEventListener('change', (e) => {
    state.hudPosition = e.target.value;
    drawCurrentFrame();
  });
  document.getElementById('rngHudOpacity')?.addEventListener('input', (e) => {
    state.hudOpacity = Number(e.target.value);
    const valEl = document.getElementById('valHudOpacity');
    if (valEl) valEl.textContent = `${Math.round(state.hudOpacity * 100)}%`;
    drawCurrentFrame();
  });

  bindCanvasPointerEvents();
}

async function checkOfflineReadiness() {
  let appReady = false;
  let aiCachedCount = 0;
  let aiTotalCount = 0;
  if (typeof caches !== 'undefined') {
    try {
      const keys = await caches.keys();
      const coreKey = keys.find((k) => k.startsWith('barpath-ai-core-'));
      if (coreKey) {
        const coreCache = await caches.open(coreKey);
        const hit = (await coreCache.match('./index.html')) || (await coreCache.match('./'));
        appReady = Boolean(hit);
      }
      const res = await fetch('./mediapipe-chunks/manifest.json').catch(() => null);
      if (res?.ok) {
        const manifest = await res.json();
        const files = [];
        for (const entry of Object.values(manifest.assets || {})) {
          for (const part of entry.parts || []) {
            files.push(`./mediapipe-chunks/${part.file}`);
          }
        }
        aiTotalCount = files.length;
        const aiKey = keys.find((k) => k.startsWith('barpath-ai-ai-'));
        if (aiKey) {
          const aiCache = await caches.open(aiKey);
          for (const f of files) {
            if (await aiCache.match(f)) aiCachedCount++;
          }
        }
      }
    } catch {
      // ignore offline probe error
    }
  }
  const aiReady = aiTotalCount > 0 && aiCachedCount === aiTotalCount;
  state.offlineStatus = {
    appReady,
    aiReady,
    aiCachedCount,
    aiTotalCount,
    labelKo: `앱 ${appReady ? '완료' : '대기'} · AI ${aiReady ? '완료' : `${aiCachedCount}/${aiTotalCount}`}`,
  };
  updateStatusBadges();
}

async function init() {
  buildAppShell();
  bindUIEvents();
  await refreshSessionsAndProfile();
  updateStatusBadges();
  updateQuickKPIs();

  // Register offline Service Worker with honest error reporting (H01) and separate App/AI readiness check
  if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('./sw.js').then(async () => {
      await checkOfflineReadiness();
      navigator.serviceWorker.ready.then(() => {
        setTimeout(() => checkOfflineReadiness(), 1200);
      });
    }).catch((err) => {
      console.warn('[BARPATH AI] SW registration failed:', err);
      state.offlineStatus = { appReady: false, aiReady: false, aiCachedCount: 0, aiTotalCount: 0, labelKo: 'SW 등록 실패' };
      updateStatusBadges();
      showToast('오프라인 캐시(SW) 등록에 실패했습니다. 네트워크 연결 시에만 실행됩니다.');
    });
  } else {
    checkOfflineReadiness();
  }
}

init();
