/**
 * Tab 2: Analysis View Renderer
 * - Single clean empty state with "영상 선택 및 분석 시작" CTA (no redundant dash cards)
 * - Full 9-section analysis after completion:
 *   Summary, Reps, Synchronized Velocity/Joint Chart (Knee/Hip/Trunk/Ankle + Zoom),
 *   BarPath 2D Plot, Sticking/Grinding, Biomechanics, Quality (Tracking + Pose AI status), Video Sync.
 */

import {
  escapeHtml,
  fmtDeg,
  fmtDistCm,
  fmtNum,
  fmtPct,
  fmtPower,
  fmtTimePrecise,
  fmtTorque,
  fmtVel,
} from '../utils/format.js';
import { renderBarPathPlotSVG, renderSyncChartSVG } from './charts.js';

export function renderAnalysisTab(container, state, callbacks) {
  const analysis = state.analysis;
  const {
    onJumpToFrame,
    onPlayRep,
    onDeleteRep,
    onUpdateRepBoundary,
    onResetRepBounds,
    onSaveSession,
    onGoVideoTab,
  } = callbacks;

  if (!analysis) {
    container.innerHTML = `
      <div class="card empty-hero-card">
        <div class="empty-hero-icon" aria-hidden="true">📈</div>
        <h2 class="empty-hero-title">아직 분석 결과가 없습니다</h2>
        <p class="empty-hero-desc">
          운동 영상을 선택하고 원판 중심을 지정하면 속도·ROM·바패스·관절각·스티킹 포인트를 한 번에 분석합니다.
        </p>
        <button type="button" class="btn btn-primary cta-empty" id="btnAnalysisGoVideo">
          영상 선택 및 분석 시작
        </button>
      </div>
    `;
    container.querySelector('#btnAnalysisGoVideo')?.addEventListener('click', () => onGoVideoTab?.());
    return;
  }

  const vbt = analysis.vbt?.summary || {};
  const bp = analysis.barpath?.overall || {};
  const reps = analysis.vbt?.reps || [];
  const lost = analysis.lostSummary || { lostFrameCount: 0, lostSegments: [] };
  const pose = analysis.poseSummary || {};
  const bio = analysis.biomechanics?.summary || {};
  const stickSum = analysis.sticking?.summary || {};
  const curFrame = analysis.frames?.[state.currentFrameIdx] || null;
  const totalFrames = analysis.frames?.length || 0;
  const trackPct = totalFrames > 0 ? ((totalFrames - lost.lostFrameCount) / totalFrames) * 100 : null;
  const poseAttempted = pose.poseAttemptedCount ?? 0;
  const poseRatePct = poseAttempted > 0 ? ((pose.poseValidCount ?? 0) / poseAttempted) * 100 : null;
  const poseInfo = state.poseStatusInfo || null;

  const chartOpts = state.chartOpts || {
    showKnee: true,
    showHip: true,
    showTrunk: false,
    showAnkle: false,
    bpMode: 'all',
    bpRep: 1,
    zoomStart: 0,
    zoomEnd: 100,
  };
  const zStart = Number.isFinite(chartOpts.zoomStart) ? chartOpts.zoomStart : 0;
  const zEnd = Number.isFinite(chartOpts.zoomEnd) ? chartOpts.zoomEnd : 100;

  const calNotice = !analysis.calibration?.mmPerPx
    ? `<div class="disclaimer-note" style="border-color:rgba(250,204,21,0.45); color:var(--yellow); margin-bottom:10px;">
        ⚠ 거리 보정 미설정 — 실제 속도(m/s)·거리(cm)·파워·e1RM 값은 <strong>—</strong>로 제한됩니다. (그래프는 px/s 기준)
      </div>`
    : '';

  const poseBadge = poseInfo?.statusCode === 'ready'
    ? `<span class="badge badge-sky">${escapeHtml(poseInfo.statusLabelKo)}</span>`
    : poseInfo?.statusCode === 'failed'
      ? `<span class="badge badge-red">${escapeHtml(poseInfo.statusLabelKo)}</span>`
      : `<span class="badge badge-gray">${escapeHtml(poseInfo?.statusLabelKo || '관절 AI 미사용')}</span>`;

  container.innerHTML = `
    ${calNotice}

    <div class="kpi-grid">
      <div class="kpi-tile">
        <span class="kpi-label">유효 반복</span>
        <span class="kpi-value">${vbt.totalReps ?? '—'}<span class="kpi-unit">${vbt.totalReps !== undefined ? '회' : ''}</span></span>
      </div>
      <div class="kpi-tile">
        <span class="kpi-label">평균 ROM</span>
        <span class="kpi-value">${fmtDistCm(vbt.meanRomCm, false)}<span class="kpi-unit">${vbt.meanRomCm !== null ? 'cm' : ''}</span></span>
      </div>
      <div class="kpi-tile">
        <span class="kpi-label">속도손실</span>
        <span class="kpi-value ${vbt.velocityLossPct >= 25 ? 'red' : vbt.velocityLossPct >= 15 ? 'yellow' : ''}">${fmtPct(vbt.velocityLossPct, false)}<span class="kpi-unit">${vbt.velocityLossPct !== null ? '%' : ''}</span></span>
      </div>
      <div class="kpi-tile">
        <span class="kpi-label">평균속도</span>
        <span class="kpi-value green">${fmtVel(vbt.meanConcentricVel, false)}<span class="kpi-unit">${vbt.meanConcentricVel !== null ? 'm/s' : ''}</span></span>
      </div>
      <div class="kpi-tile">
        <span class="kpi-label">최대속도</span>
        <span class="kpi-value sky">${fmtVel(vbt.peakConcentricVel, false)}<span class="kpi-unit">${vbt.peakConcentricVel !== null ? 'm/s' : ''}</span></span>
      </div>
      <div class="kpi-tile">
        <span class="kpi-label">오차율</span>
        <span class="kpi-value yellow">${fmtPct(bp.errorRatePct, false)}<span class="kpi-unit">${bp.errorRatePct !== null ? '%' : ''}</span></span>
      </div>
    </div>

    <div class="card" style="margin-bottom:12px; display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px;">
      <div style="display:flex; flex-wrap:wrap; gap:12px; font-size:12px; align-items:center;">
        <span>평균 파워 <strong class="tabular">${fmtPower(vbt.meanPowerW)}</strong></span>
        <span>추정 e1RM <strong class="tabular sky">${vbt.estimatedE1RM !== null ? `${Math.round(vbt.estimatedE1RM)} kg` : '—'}</strong></span>
        <span>일관성 <strong class="tabular green">${analysis.barpath?.consistencyScore !== null ? `${Math.round(analysis.barpath.consistencyScore)}점` : '—'}</strong></span>
      </div>
      <button class="btn ${state.isDemoVideo ? '' : 'btn-primary'} btn-sm" id="btnSaveAnalysisSession" ${state.isDemoVideo ? 'disabled' : ''}>
        ${state.isDemoVideo ? '데모 영상 (기록 저장 제외)' : '기록 저장 + 학습 반영'}
      </button>
    </div>

    <div class="analysis-grid">
      <!-- Synchronized Velocity & Joint Angle Graph with Zoom -->
      <div class="card span-2">
        <div class="card-header">
          <h3 class="card-title">속도 · 관절각 동기화 그래프</h3>
          <div class="toggle-grid">
            <button class="btn btn-sm ${chartOpts.showKnee ? 'active-sky' : ''}" id="btnChartKnee">무릎</button>
            <button class="btn btn-sm ${chartOpts.showHip ? 'active-yellow' : ''}" id="btnChartHip">고관절</button>
            <button class="btn btn-sm ${chartOpts.showTrunk ? 'active' : ''}" id="btnChartTrunk">몸통</button>
            <button class="btn btn-sm ${chartOpts.showAnkle ? 'active-sky' : ''}" id="btnChartAnkle">발목</button>
          </div>
        </div>
        <div class="chart-box" id="syncChartBox"></div>
        <div class="chart-zoom-row">
          <span>구간 확대</span>
          <input type="range" id="rngZoomStart" min="0" max="90" step="5" value="${zStart}" aria-label="그래프 시작 구간" />
          <input type="range" id="rngZoomEnd" min="10" max="100" step="5" value="${zEnd}" aria-label="그래프 종료 구간" />
          <span class="slider-val tabular">${zStart}~${zEnd}%</span>
          <button type="button" class="btn btn-sm" id="btnZoomReset">전체</button>
        </div>
        <div class="sync-readout">
          <div class="sync-item"><span>프레임 / 시각</span><strong>#${curFrame?.frameIdx ?? '—'} · ${fmtTimePrecise(curFrame?.time)}</strong></div>
          <div class="sync-item"><span>현재 속도</span><strong style="color:var(--green)">${fmtVel(curFrame?.vyMs)}</strong></div>
          <div class="sync-item"><span>바벨 높이</span><strong>${fmtDistCm(curFrame?.heightCm)}</strong></div>
          <div class="sync-item"><span>무릎 각도</span><strong style="color:var(--sky)">${fmtDeg(curFrame?.pose?.angles?.knee)}</strong></div>
          <div class="sync-item"><span>고관절</span><strong style="color:var(--yellow)">${fmtDeg(curFrame?.pose?.angles?.hip)}</strong></div>
          <div class="sync-item"><span>발목</span><strong style="color:#f472b6">${fmtDeg(curFrame?.pose?.angles?.ankle)}</strong></div>
          <div class="sync-item"><span>몸통 기울기</span><strong>${fmtDeg(curFrame?.pose?.angles?.trunkLean)}</strong></div>
        </div>
      </div>

      <!-- BarPath 2D Plot -->
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">바패스 궤적 분석</h3>
          <div class="toggle-grid">
            <button class="btn btn-sm ${chartOpts.bpMode === 'all' ? 'active' : ''}" data-bpmode="all">전체</button>
            <button class="btn btn-sm ${chartOpts.bpMode === 'concentric' ? 'active' : ''}" data-bpmode="concentric">상승</button>
            <button class="btn btn-sm ${chartOpts.bpMode === 'eccentric' ? 'active-sky' : ''}" data-bpmode="eccentric">하강</button>
            <button class="btn btn-sm ${chartOpts.bpMode === 'overlay' ? 'active' : ''}" data-bpmode="overlay">중첩</button>
          </div>
        </div>
        <div class="chart-box" id="barPathPlotBox"></div>
        <div class="sync-readout" style="grid-template-columns:repeat(3,1fr);">
          <div class="sync-item"><span>최대 전방</span><strong>${fmtDistCm(bp.maxAnteriorCm)}</strong></div>
          <div class="sync-item"><span>최대 후방</span><strong>${fmtDistCm(bp.maxPosteriorCm)}</strong></div>
          <div class="sync-item"><span>최대 수평편차</span><strong style="color:var(--yellow)">${fmtDistCm(bp.maxHorizontalDevCm)}</strong></div>
          <div class="sync-item"><span>평균 수평편차</span><strong>${fmtDistCm(bp.meanHorizontalDevCm)}</strong></div>
          <div class="sync-item"><span>실제 이동길이</span><strong>${fmtDistCm(bp.actualPathLengthCm)}</strong></div>
          <div class="sync-item"><span>오차율 (RMS/ROM)</span><strong style="color:var(--green)">${fmtPct(bp.errorRatePct)}</strong></div>
        </div>
        <div class="disclaimer-note">기준선: 첫 유효 추적점의 수직선(노랑) · 수평 편차 = 기준선 대비 최대 좌우 이동거리(cm) · 바패스 오차율 = (수평 편차 RMS ÷ 수직 ROM) × 100 (종목·신체 구조에 따라 수직 직선이 최적이 아닐 수 있음)</div>
      </div>

      <!-- Sticking Point & Grinding Card -->
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">스티킹 포인트 · 그라인딩</h3>
          <span class="badge ${stickSum.repsWithSticking > 0 ? 'badge-red' : 'badge-green'}">
            감지 ${stickSum.repsWithSticking ?? 0}회
          </span>
        </div>
        <div class="sync-readout" style="grid-template-columns:repeat(3,1fr); margin-top:0; margin-bottom:8px;">
          <div class="sync-item"><span>평균 발생 위치</span><strong>${fmtPct(stickSum.avgStickingRomPct)}</strong></div>
          <div class="sync-item"><span>그라인딩 속도</span><strong style="color:var(--red)">${fmtVel(stickSum.avgGrindingVelMs)}</strong></div>
          <div class="sync-item"><span>총 그라인딩 시간</span><strong>${fmtTimePrecise(stickSum.totalGrindingSec)}</strong></div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr><th>반복</th><th>구간</th><th>위치</th><th>높이</th><th>최저속도</th><th>무릎/고관절/몸통</th></tr>
            </thead>
            <tbody>
              ${(analysis.sticking?.byRep || []).map((r) => `
                <tr class="${r.hasStickingPoint && r.frameIndex !== null ? 'clickable' : ''}" data-stick-frame="${r.frameIndex ?? ''}">
                  <td>${r.repIndex}회</td>
                  <td>${r.hasStickingPoint ? `<span class="badge badge-red">${escapeHtml(r.phaseLabel)}</span>` : '<span class="badge badge-green">없음</span>'}</td>
                  <td>${fmtPct(r.relativeRomPct)}</td>
                  <td>${fmtDistCm(r.heightCm)}</td>
                  <td>${fmtVel(r.stickingVelMs, false)}</td>
                  <td>${fmtDeg(r.kneeDeg, false, 0)}/${fmtDeg(r.hipDeg, false, 0)}/${fmtDeg(r.trunkDeg, false, 0)}</td>
                </tr>
              `).join('') || '<tr><td colspan="6" style="color:var(--muted)">반복 데이터 없음</td></tr>'}
            </tbody>
          </table>
        </div>
        <div class="disclaimer-note">상승 가동범위 15~85% 내부의 반등 있는 저속 구간만 스티킹 포인트로 판별합니다.</div>
      </div>

      <!-- Rep-by-Rep VBT Table + Manual Boundary Editor -->
      <div class="card span-2">
        <div class="card-header">
          <h3 class="card-title">반복별 VBT 분석 · 수동 구간 수정</h3>
          <button class="btn btn-sm" id="btnResetRepBounds">자동 인식 복원</button>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>반복</th><th>평균속도</th><th>최대속도</th><th>최소/90%</th><th>하강속도</th>
                <th>손실률</th><th>ROM</th><th>상승/하강/정지</th><th>오차율</th><th>구간 조정</th>
              </tr>
            </thead>
            <tbody>
              ${reps.map((r, i) => {
                const rBp = analysis.barpath?.byRep?.[i] || {};
                return `
                  <tr class="${r.isIncomplete ? 'incomplete' : ''}">
                    <td>
                      <button class="btn btn-sm" data-play-rep="${i}">▶ ${r.repIndex}회</button>
                      ${r.isIncomplete ? '<span class="badge badge-yellow">부분</span>' : ''}
                    </td>
                    <td style="color:var(--green); font-weight:700;">${fmtVel(r.meanConcentricVel)}</td>
                    <td style="color:var(--sky);">${fmtVel(r.peakConcentricVel)}</td>
                    <td>${fmtVel(r.minConcentricVel, false)} / ${fmtVel(r.peak90Vel, false)}</td>
                    <td>${fmtVel(r.meanEccentricVel, false)}</td>
                    <td style="color:${(r.velocityLossPct ?? 0) >= 25 ? 'var(--red)' : 'var(--text)'}">${fmtPct(r.velocityLossPct)}</td>
                    <td>${fmtDistCm(r.romCm)}</td>
                    <td>${fmtNum(r.concentricDuration, 2)}/${fmtNum(r.eccentricDuration, 2)}/${fmtNum(r.pauseDuration, 2)}s</td>
                    <td>${fmtPct(rBp.errorRatePct)}</td>
                    <td>
                      <div style="display:flex; gap:3px;">
                        <button class="btn btn-sm" data-rep-shift="${i}" data-field="startFrame" data-delta="-2" title="시작 -2">S-</button>
                        <button class="btn btn-sm" data-rep-shift="${i}" data-field="startFrame" data-delta="2" title="시작 +2">S+</button>
                        <button class="btn btn-sm" data-rep-shift="${i}" data-field="endFrame" data-delta="-2" title="종료 -2">E-</button>
                        <button class="btn btn-sm" data-rep-shift="${i}" data-field="endFrame" data-delta="2" title="종료 +2">E+</button>
                        <button class="btn btn-sm btn-danger" data-del-rep="${i}" title="반복 삭제">✕</button>
                      </div>
                    </td>
                  </tr>
                `;
              }).join('') || '<tr><td colspan="10" style="color:var(--muted)">인식된 반복이 없습니다.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>

      <!-- Biomechanics & Leverage -->
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">운동역학 · 레버리지 (참고 추정)</h3>
          <span class="badge badge-sky">M = m·g·d</span>
        </div>
        <div class="sync-readout" style="grid-template-columns:repeat(2,1fr); margin-top:0;">
          <div class="sync-item"><span>최대 고관절 모멘트암</span><strong>${fmtDistCm(bio.maxHipMomentArmCm)}</strong></div>
          <div class="sync-item"><span>최대 무릎 모멘트암</span><strong>${fmtDistCm(bio.maxKneeMomentArmCm)}</strong></div>
          <div class="sync-item"><span>평균 발목 수평거리</span><strong>${fmtDistCm(bio.meanAnkleMomentArmCm)}</strong></div>
          <div class="sync-item"><span>발 중앙 기준 오프셋</span><strong>${fmtDistCm(bio.meanMidFootOffsetCm)}</strong></div>
          <div class="sync-item"><span>고관절 외부 토크(참고)</span><strong style="color:var(--yellow)">${fmtTorque(bio.maxHipExternalMomentNm)}</strong></div>
          <div class="sync-item"><span>무릎 외부 토크(참고)</span><strong>${fmtTorque(bio.maxKneeExternalMomentNm)}</strong></div>
          <div class="sync-item"><span>무릎-고관절 타이밍 차</span><strong>${bio.avgKneeHipLagMs !== null ? `${Math.round(bio.avgKneeHipLagMs)} ms` : '—'}</strong></div>
          <div class="sync-item"><span>좌우 무릎 비대칭 평균</span><strong>${fmtDeg(pose.avgKneeAsymmetryDeg)}</strong></div>
        </div>
        <div class="disclaimer-note">${escapeHtml(bio.disclaimerKo || '2D 영상 추정 참고값')}</div>
      </div>

      <!-- Quality Analysis & Sport-Specific Insights -->
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">품질 분석 · 종목별 관절 ROM</h3>
          ${poseBadge}
        </div>
        <div class="sync-readout" style="grid-template-columns:repeat(2,1fr); margin-top:0; margin-bottom:8px;">
          <div class="sync-item"><span>바벨 추적 성공률</span><strong style="color:${(trackPct ?? 0) >= 92 ? 'var(--green)' : 'var(--yellow)'}">${fmtPct(trackPct)} (${totalFrames - lost.lostFrameCount}/${totalFrames})</strong></div>
          <div class="sync-item"><span>추적 손실 프레임</span><strong style="color:${lost.lostFrameCount > 0 ? 'var(--red)' : 'var(--green)'}">${lost.lostFrameCount}프레임 (${lost.lostSegments.length}구간)</strong></div>
          <div class="sync-item"><span>관절 AI 인식률</span><strong style="color:var(--sky)">${fmtPct(poseRatePct)} (${pose.poseValidCount ?? 0}/${poseAttempted})</strong></div>
          <div class="sync-item"><span>보정 방식</span><strong>${escapeHtml(analysis.calibration?.labelKo || analysis.calibration?.method || '미보정')}</strong></div>
          <div class="sync-item"><span>분석 모드</span><strong>${analysis.analysisMode === 'preview' ? `빠른 미리보기 (${analysis.analysisFps ?? '—'}fps · 참고용)` : `정밀 분석 (${analysis.analysisFps ?? '—'}fps)`}${Number.isFinite(analysis.analysisElapsedSec) ? ` · ${analysis.analysisElapsedSec.toFixed(1)}s` : ''}</strong></div>
          <div class="sync-item"><span>오프라인 준비</span><strong>앱 ${state.offlineStatus?.appReady ? '완료' : '대기'} · AI ${state.offlineStatus?.aiReady ? '완료' : `${state.offlineStatus?.aiCachedCount ?? 0}/${state.offlineStatus?.aiTotalCount ?? 0}`}</strong></div>
        </div>
        <div class="insight-list">
          ${(analysis.exerciseEval?.insights || []).map((ins) => `
            <div class="insight-row">
              <div>
                <strong>${escapeHtml(ins.label)}</strong>
                <small>${escapeHtml(ins.note)}</small>
              </div>
              <span class="badge ${ins.level === 'good' ? 'badge-green' : ins.level === 'warn' ? 'badge-yellow' : 'badge-gray'}">${escapeHtml(ins.value)}</span>
            </div>
          `).join('')}
          <div class="insight-row">
            <div>
              <strong>관절별 ROM (최소 ~ 최대)</strong>
              <small>시도 ${poseAttempted} · 유효 ${pose.poseValidCount ?? 0} · 건너뜀 ${pose.poseSkippedCount ?? 0} · 실패 ${pose.poseFailureCount ?? 0}</small>
            </div>
            <div style="text-align:right; font-family:var(--font-mono); font-size:11px; color:var(--sky);">
              무릎 ${fmtDeg(pose.kneeRomDeg, true, 0)} · 고관절 ${fmtDeg(pose.hipRomDeg, true, 0)}<br/>
              몸통 ${fmtDeg(pose.trunkRomDeg, true, 0)} · 발목 ${fmtDeg(pose.ankleRomDeg ?? ((pose.maxAnkleDeg !== null && pose.minAnkleDeg !== null) ? pose.maxAnkleDeg - pose.minAnkleDeg : null), true, 0)}
            </div>
          </div>
          ${poseInfo?.modelVersion ? `<div class="disclaimer-note">MediaPipe v${escapeHtml(poseInfo.modelVersion)} · 분할 무결성(SHA-256) ${poseInfo.integrityOk ? '통과' : '미확인'} · ${escapeHtml(poseInfo.error || '바벨 추적 엔진과 독립 실행')}</div>` : ''}
        </div>
      </div>
    </div>
  `;

  // Bind charts
  renderSyncChartSVG(container.querySelector('#syncChartBox'), analysis, state.currentFrameIdx, {
    showKnee: chartOpts.showKnee,
    showHip: chartOpts.showHip,
    showTrunk: chartOpts.showTrunk,
    showAnkle: chartOpts.showAnkle,
    zoomStartFrac: zStart / 100,
    zoomEndFrac: zEnd / 100,
    onSelectFrame: (idx) => onJumpToFrame(idx),
  });

  renderBarPathPlotSVG(container.querySelector('#barPathPlotBox'), analysis, chartOpts.bpMode, chartOpts.bpRep);

  // Wire controls
  container.querySelector('#btnSaveAnalysisSession')?.addEventListener('click', onSaveSession);
  container.querySelector('#btnChartKnee')?.addEventListener('click', () => {
    state.chartOpts.showKnee = !state.chartOpts.showKnee;
    renderAnalysisTab(container, state, callbacks);
  });
  container.querySelector('#btnChartHip')?.addEventListener('click', () => {
    state.chartOpts.showHip = !state.chartOpts.showHip;
    renderAnalysisTab(container, state, callbacks);
  });
  container.querySelector('#btnChartTrunk')?.addEventListener('click', () => {
    state.chartOpts.showTrunk = !state.chartOpts.showTrunk;
    renderAnalysisTab(container, state, callbacks);
  });
  container.querySelector('#btnChartAnkle')?.addEventListener('click', () => {
    state.chartOpts.showAnkle = !state.chartOpts.showAnkle;
    renderAnalysisTab(container, state, callbacks);
  });
  container.querySelector('#rngZoomStart')?.addEventListener('input', (e) => {
    const v = Number(e.target.value);
    state.chartOpts.zoomStart = Math.min(v, (state.chartOpts.zoomEnd ?? 100) - 10);
    renderAnalysisTab(container, state, callbacks);
  });
  container.querySelector('#rngZoomEnd')?.addEventListener('input', (e) => {
    const v = Number(e.target.value);
    state.chartOpts.zoomEnd = Math.max(v, (state.chartOpts.zoomStart ?? 0) + 10);
    renderAnalysisTab(container, state, callbacks);
  });
  container.querySelector('#btnZoomReset')?.addEventListener('click', () => {
    state.chartOpts.zoomStart = 0;
    state.chartOpts.zoomEnd = 100;
    renderAnalysisTab(container, state, callbacks);
  });
  container.querySelectorAll('[data-bpmode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.chartOpts.bpMode = btn.dataset.bpmode;
      renderAnalysisTab(container, state, callbacks);
    });
  });
  container.querySelectorAll('[data-play-rep]').forEach((btn) => {
    btn.addEventListener('click', () => onPlayRep(Number(btn.dataset.playRep)));
  });
  container.querySelectorAll('[data-stick-frame]').forEach((row) => {
    const f = row.dataset.stickFrame;
    if (f !== '') {
      row.addEventListener('click', () => onJumpToFrame(Number(f)));
    }
  });
  container.querySelectorAll('[data-del-rep]').forEach((btn) => {
    btn.addEventListener('click', () => onDeleteRep(Number(btn.dataset.delRep)));
  });
  container.querySelectorAll('[data-rep-shift]').forEach((btn) => {
    btn.addEventListener('click', () => {
      onUpdateRepBoundary(Number(btn.dataset.repShift), btn.dataset.field, Number(btn.dataset.delta));
    });
  });
  container.querySelector('#btnResetRepBounds')?.addEventListener('click', onResetRepBounds);
}
