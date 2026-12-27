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
import { renderBarPathPlotSVG, renderRepVelocityBarSVG, renderSyncChartSVG } from './charts.js';
import { calculatePlateLoading } from '../engines/plateCalculator.js';

export function renderAnalysisTab(container, state, callbacks) {
  const analysis = state.analysis;
  const {
    onJumpToFrame,
    onPlayRep,
    onPlayRange,
    onDeleteRep,
    onUpdateRepBoundary,
    onResetRepBounds,
    onSaveSession,
    onGoVideoTab,
    onChangePlateBarKg,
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
  const stickByRep = analysis.sticking?.byRep || [];
  const curFrame = analysis.frames?.[state.currentFrameIdx] || null;
  const totalFrames = analysis.frames?.length || 0;
  const trackPct = totalFrames > 0 ? ((totalFrames - lost.lostFrameCount) / totalFrames) * 100 : null;
  const poseAttempted = pose.poseAttemptedCount ?? 0;
  const poseRatePct = poseAttempted > 0 ? ((pose.poseValidCount ?? 0) / poseAttempted) * 100 : null;
  const poseInfo = state.poseStatusInfo || null;
  const isUpper = analysis.exerciseConfig?.bodyRegion === 'upper';
  const isMachine = !(analysis.exerciseConfig?.supportsLoadRecommendation ?? true);
  const elig = analysis.learningEligibility || { eligible: false, reasons: ['자격 미확인'] };
  const poseCmp = analysis.poseComparison || { available: false };
  const perfCards = analysis.performanceScores?.cards || [];
  const plateBarKg = Number.isFinite(state.plateBarKg) ? state.plateBarKg : (isMachine ? 0 : 20);
  const plateRes = calculatePlateLoading(analysis.loadKg ?? state.loadKg, {
    barKg: plateBarKg,
    isMachinePerSide: plateBarKg === 0 && isMachine,
  });

  const selPhaseRepIdx = Math.min(
    Math.max(0, state.phaseRepIdx ?? 0),
    Math.max(0, stickByRep.length - 1)
  );
  const activePhaseRow = stickByRep[selPhaseRepIdx] || null;
  const ph = activePhaseRow?.phases || null;

  const chartOpts = state.chartOpts || {
    showKnee: !isUpper,
    showHip: !isUpper,
    showTrunk: false,
    showAnkle: false,
    showElbow: isUpper,
    showShoulder: isUpper,
    showForearm: false,
    showAccel: false,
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

  const saveBtnLabel = state.isDemoVideo
    ? '데모 영상 (기록 저장 제외)'
    : elig.eligible
      ? '기록 저장 + 학습 반영'
      : `기록만 저장 (학습 제외: ${elig.reasons.slice(0, 2).join(', ')})`;

  const fmtAcc = (v) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)} m/s²` : '—');
  const scoreColor = (key, s) => {
    if (s === null) return 'var(--muted)';
    if (key === 'DIFF') return s >= 75 ? 'var(--red)' : s >= 45 ? 'var(--yellow)' : 'var(--green)';
    return s >= 80 ? 'var(--green)' : s >= 55 ? 'var(--sky)' : 'var(--yellow)';
  };

  container.innerHTML = `
    ${calNotice}

    <div class="kpi-grid">
      <div class="kpi-tile">
        <span class="kpi-label">유효 반복</span>
        <span class="kpi-value">${vbt.validReps ?? vbt.totalReps ?? '—'}<span class="kpi-unit">${vbt.validReps !== undefined || vbt.totalReps !== undefined ? '회' : ''}</span></span>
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
        ${vbt.filteredOutCount > 0 ? `<span class="badge badge-yellow">노이즈/부분 제외 ${vbt.filteredOutCount}건</span>` : ''}
      </div>
      <button class="btn ${state.isDemoVideo ? '' : elig.eligible ? 'btn-primary' : 'btn-yellow'} btn-sm" id="btnSaveAnalysisSession" ${state.isDemoVideo ? 'disabled' : ''}>
        ${escapeHtml(saveBtnLabel)}
      </button>
    </div>

    <!-- Evidence-Based Performance Scores (MOVE / DIFF / PWR / STR) -->
    <div class="card" style="margin-bottom:12px;" id="perfScoresCard">
      <div class="card-header">
        <h3 class="card-title">참고용 수행 지수 (MOVE · DIFF · PWR · STR)</h3>
        <span class="badge badge-gray">참고 지수 · 산출식 공개</span>
      </div>
      <div class="perf-score-grid">
        ${perfCards.map((c) => `
          <div class="perf-score-tile">
            <div class="perf-score-head">
              <span class="perf-score-key">${escapeHtml(c.key)}</span>
              <span class="perf-score-label">${escapeHtml(c.labelKo)}</span>
            </div>
            <div class="perf-score-val tabular" style="color:${scoreColor(c.key, c.score)};">
              ${c.status === 'computed' ? `${c.score}<span class="kpi-unit">점</span>` : '보류'}
            </div>
            <div class="perf-score-bar"><div style="width:${c.status === 'computed' ? c.score : 0}%; background:${scoreColor(c.key, c.score)};"></div></div>
            <div class="perf-score-meta">
              ${c.status === 'computed'
                ? `${escapeHtml(c.inputs.map((inp) => `${inp.label} ${inp.value}`).join(' · '))}<br/><span style="color:var(--muted)">식: ${escapeHtml(c.formulaKo)}</span>`
                : `<span style="color:var(--yellow)">사유: ${escapeHtml(c.withheldReasonKo || '조건 미충족')}</span>`}
            </div>
          </div>
        `).join('')}
      </div>
      <div class="disclaimer-note">${escapeHtml(analysis.performanceScores?.noteKo || '')}</div>
    </div>

    <div class="analysis-grid">
      <!-- Synchronized Velocity, Acceleration & Joint Angle Graph with Zoom -->
      <div class="card span-2">
        <div class="card-header">
          <h3 class="card-title">속도 · 가속도 · ${isUpper ? '상체' : '하체'} 관절각 동기화 그래프</h3>
          <div class="toggle-grid">
            ${isUpper ? `
              <button class="btn btn-sm ${chartOpts.showElbow ? 'active-sky' : ''}" id="btnChartElbow">팔꿈치</button>
              <button class="btn btn-sm ${chartOpts.showShoulder ? 'active-yellow' : ''}" id="btnChartShoulder">어깨</button>
              <button class="btn btn-sm ${chartOpts.showForearm ? 'active' : ''}" id="btnChartForearm">전완</button>
              <button class="btn btn-sm ${chartOpts.showTrunk ? 'active' : ''}" id="btnChartTrunk">몸통</button>
            ` : `
              <button class="btn btn-sm ${chartOpts.showKnee ? 'active-sky' : ''}" id="btnChartKnee">무릎</button>
              <button class="btn btn-sm ${chartOpts.showHip ? 'active-yellow' : ''}" id="btnChartHip">고관절</button>
              <button class="btn btn-sm ${chartOpts.showTrunk ? 'active' : ''}" id="btnChartTrunk">몸통</button>
              <button class="btn btn-sm ${chartOpts.showAnkle ? 'active-sky' : ''}" id="btnChartAnkle">발목</button>
            `}
            <button class="btn btn-sm ${chartOpts.showAccel ? 'active-orange' : ''}" id="btnChartAccel">가속도</button>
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
          <div class="sync-item"><span>속도 / 가속도</span><strong style="color:var(--green)">${fmtVel(curFrame?.vyMs)} · ${fmtAcc(curFrame?.accMs2)}</strong></div>
          <div class="sync-item"><span>바벨 높이 · 구간</span><strong>${fmtDistCm(curFrame?.heightCm)} · ${escapeHtml(curFrame?.liftPhase?.labelKo || '대기')}</strong></div>
          ${isUpper ? `
            <div class="sync-item"><span>팔꿈치 각도</span><strong style="color:var(--sky)">${fmtDeg(curFrame?.pose?.valid ? curFrame?.pose?.angles?.elbow : null)}</strong></div>
            <div class="sync-item"><span>어깨 각도</span><strong style="color:var(--yellow)">${fmtDeg(curFrame?.pose?.valid ? curFrame?.pose?.angles?.shoulder : null)}</strong></div>
            <div class="sync-item"><span>전완 수직오차</span><strong style="color:#a78bfa">${fmtDeg(curFrame?.pose?.valid ? curFrame?.pose?.angles?.forearmVerticalDeg : null)}</strong></div>
            <div class="sync-item"><span>상완 각도</span><strong>${fmtDeg(curFrame?.pose?.valid ? curFrame?.pose?.angles?.upperArmDeg : null)}</strong></div>
          ` : `
            <div class="sync-item"><span>무릎 각도</span><strong style="color:var(--sky)">${fmtDeg(curFrame?.pose?.valid ? curFrame?.pose?.angles?.knee : null)}</strong></div>
            <div class="sync-item"><span>고관절</span><strong style="color:var(--yellow)">${fmtDeg(curFrame?.pose?.valid ? curFrame?.pose?.angles?.hip : null)}</strong></div>
            <div class="sync-item"><span>발목</span><strong style="color:#f472b6">${fmtDeg(curFrame?.pose?.valid ? curFrame?.pose?.angles?.ankle : null)}</strong></div>
            <div class="sync-item"><span>몸통 기울기</span><strong>${fmtDeg(curFrame?.pose?.valid ? curFrame?.pose?.angles?.trunkLean : null)}</strong></div>
          `}
        </div>
      </div>

      <!-- Peak V / Mean V Grouped Bar Chart by Rep -->
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">반복별 속도 비교 (Peak V · Mean V)</h3>
          <span class="card-meta">막대 클릭 시 재생</span>
        </div>
        <div class="chart-box" id="repVelBarBox"></div>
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
          <div class="sync-item"><span>반복당 평균 길이</span><strong style="color:var(--sky)">${fmtDistCm(bp.perRepMeanPathLengthCm)}</strong></div>
          <div class="sync-item"><span>전체 누적 길이</span><strong>${fmtDistCm(bp.cumulativePathLengthCm ?? bp.actualPathLengthCm)}</strong></div>
          <div class="sync-item"><span>오차율 (RMS/ROM)</span><strong style="color:var(--green)">${fmtPct(bp.errorRatePct)}</strong></div>
        </div>
        <div class="disclaimer-note">
          기준선: 첫 유효 추적점 수직선(노랑) · 반복당 평균 길이(상승+하강 1회)와 전체 누적 이동길이(세트 합계)를 구분해 표시합니다.
          바패스 오차율 = (수평 편차 RMS ÷ 수직 ROM) × 100
          ${analysis.barpath?.personalCurveConsistencyScore !== null && analysis.barpath?.personalCurveConsistencyScore !== undefined ? ` · 개인 곡선 일관성 ${Math.round(analysis.barpath.personalCurveConsistencyScore)}점` : ''}
        </div>
      </div>

      <!-- 8-Phase Concentric/Eccentric Breakdown Card -->
      <div class="card span-2" id="eightPhaseCard">
        <div class="card-header">
          <h3 class="card-title">8구간 상승·하강 세분화 분석</h3>
          <div class="toggle-grid">
            ${stickByRep.map((r, i) => `<button type="button" class="btn btn-sm ${i === selPhaseRepIdx ? 'active' : ''}" data-phase-rep="${i}">${r.repIndex}회</button>`).join('')}
          </div>
        </div>
        ${ph ? `
          <div class="phase-grid-8">
            <div class="phase-cell"><span>1. 초기 가속</span><strong>${fmtAcc(ph.initialAccel?.peakAccMs2)}</strong><small>시작 ${fmtVel(ph.initialAccel?.startVelMs, false)} · ${fmtNum(ph.initialAccel?.durationSec, 2)}s</small></div>
            <div class="phase-cell"><span>2. 1차 속도 정점</span><strong style="color:var(--green)">${fmtVel(ph.firstPeak?.velMs)}</strong><small>ROM ${fmtPct(ph.firstPeak?.relativeRomPct)}</small></div>
            <div class="phase-cell"><span>3. 스티킹 진입</span><strong style="color:var(--yellow)">${ph.stickingEntry ? fmtAcc(ph.stickingEntry.decelMs2) : '감지 없음'}</strong><small>${ph.stickingEntry ? `ROM ${fmtPct(ph.stickingEntry.startRomPct)}→${fmtPct(ph.stickingEntry.endRomPct)}` : '매끄러운 상승'}</small></div>
            <div class="phase-cell"><span>4. 스티킹 구간</span><strong style="color:${ph.sticking ? 'var(--red)' : 'var(--green)'}">${ph.sticking ? `${fmtVel(ph.sticking.minVelMs)}` : '없음'}</strong><small>${ph.sticking ? `${fmtNum(ph.sticking.durationSec, 2)}s · ROM ${fmtPct(ph.sticking.relativeRomPct)}` : '정체 없음'}</small></div>
            <div class="phase-cell"><span>5. 재가속</span><strong style="color:var(--sky)">${ph.reAccel ? `+${fmtVel(ph.reAccel.gainVelMs)}` : '—'}</strong><small>${ph.reAccel ? `탈출 ${fmtVel(ph.reAccel.exitVelMs, false)} · ${fmtNum(ph.reAccel.durationSec, 2)}s` : '재가속 불필요'}</small></div>
            <div class="phase-cell"><span>6. 락아웃</span><strong>${fmtVel(ph.lockout?.entryVelMs)}</strong><small>ROM ${fmtPct(ph.lockout?.startRomPct)}~ · ${fmtNum(ph.lockout?.durationSec, 2)}s</small></div>
            <div class="phase-cell"><span>7. 하강 (Ecc)</span><strong style="color:var(--sky)">${ph.eccentric ? fmtVel(ph.eccentric.meanVelMs) : '—'}</strong><small>${ph.eccentric ? `최대 ${fmtVel(ph.eccentric.peakVelMs, false)} · ${fmtNum(ph.eccentric.durationSec, 2)}s` : '상승 전용 구간'}</small></div>
            <div class="phase-cell"><span>8. 전환 (정지)</span><strong>${fmtNum(ph.transition?.pauseDurationSec, 2)}s</strong><small>${ph.transition?.isBounce ? '바운스/터치앤고' : '컨트롤 정지'}</small></div>
          </div>
        ` : `<div class="disclaimer-note">유효한 반복 데이터가 있어야 8구간을 세분화할 수 있습니다.</div>`}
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
          <div class="sync-item"><span>평균 최저/지속</span><strong style="color:var(--red)">${fmtVel(stickSum.avgStickingMinVelMs, false)} · ${fmtNum(stickSum.avgStickingDurationSec, 2)}s</strong></div>
          <div class="sync-item"><span>총 그라인딩 시간</span><strong>${fmtTimePrecise(stickSum.totalGrindingSec)}</strong></div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr><th>반복</th><th>구간</th><th>위치</th><th>진입→최저→탈출</th><th>지속</th><th>${isUpper ? '팔꿈치/어깨/전완' : '무릎/고관절/몸통'}</th></tr>
            </thead>
            <tbody>
              ${stickByRep.map((r) => `
                <tr class="${r.hasStickingPoint && r.frameIndex !== null ? 'clickable' : ''}" data-stick-frame="${r.frameIndex ?? ''}" data-stick-start="${r.stickingStartFrame ?? ''}" data-stick-end="${r.stickingEndFrame ?? ''}">
                  <td>${r.repIndex}회</td>
                  <td>${r.hasStickingPoint ? `<span class="badge badge-red">${escapeHtml(r.phaseLabel)}</span>` : '<span class="badge badge-green">없음</span>'}</td>
                  <td>${fmtPct(r.relativeRomPct)}</td>
                  <td style="font-size:11px;">${r.hasStickingPoint ? `${fmtVel(r.entryVelMs, false)}→<strong>${fmtVel(r.stickingVelMs, false)}</strong>→${fmtVel(r.exitVelMs, false)}${r.velDropPct !== null ? ` (-${Math.round(r.velDropPct)}%)` : ''}` : '—'}</td>
                  <td>${r.hasStickingPoint ? `${fmtNum(r.stickingDurationSec, 2)}s` : '—'}</td>
                  <td>${isUpper
                    ? `${fmtDeg(r.elbowDeg, false, 0)}/${fmtDeg(r.shoulderDeg, false, 0)}/${fmtDeg(r.forearmVerticalDeg, false, 0)}`
                    : `${fmtDeg(r.kneeDeg, false, 0)}/${fmtDeg(r.hipDeg, false, 0)}/${fmtDeg(r.trunkDeg, false, 0)}`}</td>
                </tr>
              `).join('') || '<tr><td colspan="6" style="color:var(--muted)">반복 데이터 없음</td></tr>'}
            </tbody>
          </table>
        </div>
        <div class="disclaimer-note">상승 가동범위 15~85% 내부의 반등 있는 저속 구간만 판정(추적 손실 ±2프레임 및 락아웃 감속 제외). 행을 터치하면 해당 구간을 재생합니다.</div>
      </div>

      <!-- Personal Baseline Pose Comparison (Optimal / Actual at matched ROM%) -->
      <div class="card" id="poseBaselineCard">
        <div class="card-header">
          <h3 class="card-title">개인 기준 자세 비교 (Optimal / Actual)</h3>
          <span class="badge ${poseCmp.available ? 'badge-yellow' : 'badge-gray'}">
            ${poseCmp.available ? (poseCmp.source === 'personal_history' ? '과거 기록 기준' : '세트 1회 기준') : '데이터 부족'}
          </span>
        </div>
        ${poseCmp.available ? `
          <div style="font-size:11px; color:var(--muted); margin-bottom:6px;">
            기준: <strong>${escapeHtml(poseCmp.baselineLabelKo)}</strong> vs <strong>${escapeHtml(poseCmp.actualLabelKo)}</strong>
            ${poseCmp.maxDrift ? ` · 최대 변화: <strong style="color:var(--yellow)">ROM ${poseCmp.maxDrift.romPct}% ${escapeHtml(poseCmp.maxDrift.jointLabelKo)} ${poseCmp.maxDrift.deltaDeg >= 0 ? '+' : ''}${poseCmp.maxDrift.deltaDeg}°</strong>` : ''}
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>ROM</th>
                  ${(poseCmp.compareLabelsKo || []).map((lbl) => `<th>${escapeHtml(lbl)}</th>`).join('')}
                </tr>
              </thead>
              <tbody>
                ${(poseCmp.rows || []).map((row) => `
                  <tr class="${row.frameIdx !== null ? 'clickable' : ''}" data-jump-frame="${row.frameIdx ?? ''}">
                    <td><strong>${row.romPct}%</strong></td>
                    ${(poseCmp.compareKeys || []).map((k) => {
                      const m = row.metrics[k];
                      if (!m || (m.baseline === null && m.actual === null)) return '<td>—</td>';
                      const driftCls = m.delta !== null && Math.abs(m.delta) >= 8 ? 'style="color:var(--yellow); font-weight:700;"' : '';
                      return `<td ${driftCls}>${m.actual !== null ? `${Math.round(m.actual)}°` : '—'}<small style="display:block;color:var(--muted);font-size:9.5px;">기준 ${m.baseline !== null ? `${Math.round(m.baseline)}°` : '—'}${m.delta !== null ? ` (${m.delta >= 0 ? '+' : ''}${m.delta.toFixed(0)}°)` : ''}</small></td>`;
                    }).join('')}
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        ` : `<div class="disclaimer-note">${escapeHtml(poseCmp.reasonKo || '관절 데이터를 더 확보하면 개인 기준 자세와 비교합니다.')}</div>`}
        <div class="disclaimer-note">${escapeHtml(poseCmp.disclaimerKo || '')}</div>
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
                <th>반복</th><th>평균속도</th><th>최대속도</th><th>최소/90%</th><th>하강(평/최대)</th>
                <th>손실률</th><th>ROM</th><th>상승/하강/정지</th><th>오차율</th><th>구간 조정</th>
              </tr>
            </thead>
            <tbody>
              ${reps.map((r, i) => {
                const rBp = analysis.barpath?.byRep?.[i] || {};
                const reasonTag = r.invalidReason === 'unrack_or_rack' ? '언랙/랙'
                  : r.invalidReason === 'too_short' ? '단시간'
                  : r.invalidReason === 'low_confidence' ? '저신뢰'
                  : r.invalidReason === 'insufficient_rom' ? '저ROM'
                  : r.isIncomplete ? '부분' : '';
                return `
                  <tr class="${r.isIncomplete ? 'incomplete' : ''}">
                    <td>
                      <button class="btn btn-sm" data-play-rep="${i}">▶ ${r.repIndex}회</button>
                      ${reasonTag ? `<span class="badge badge-yellow">${reasonTag}</span>` : ''}
                    </td>
                    <td style="color:var(--green); font-weight:700;">${fmtVel(r.meanConcentricVel)}</td>
                    <td style="color:var(--sky);">${fmtVel(r.peakConcentricVel)}</td>
                    <td>${fmtVel(r.minConcentricVel, false)} / ${fmtVel(r.peak90Vel, false)}</td>
                    <td>${fmtVel(r.meanEccentricVel, false)} / ${fmtVel(r.peakEccentricVel, false)}</td>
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

      <!-- Plate Loading Calculator (Per Side) -->
      <div class="card" id="plateCalcCard">
        <div class="card-header">
          <h3 class="card-title">원판 구성 계산기 (Per Side)</h3>
          <div class="toggle-grid">
            ${[20, 15, 0].map((bKg) => `<button type="button" class="btn btn-sm ${plateBarKg === bKg ? 'active' : ''}" data-plate-bar="${bKg}">${bKg === 0 ? '머신(0kg)' : `바 ${bKg}kg`}</button>`).join('')}
          </div>
        </div>
        <div style="font-size:13px; font-weight:700; margin-bottom:8px;">
          ${plateRes.valid ? `${plateRes.targetKg} kg · <span style="color:var(--sky)">${escapeHtml(plateRes.summaryTextKo)}</span>` : escapeHtml(plateRes.summaryTextKo)}
        </div>
        <div class="plate-badge-row">
          ${plateRes.perSidePlates.map((p) => `
            <span class="plate-chip" style="background:${p.color.bg}; color:${p.color.fg};">
              ${p.kg}kg × ${p.count}
            </span>
          `).join('')}
        </div>
      </div>

      <!-- Biomechanics & Leverage (Region-aware) -->
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">운동역학 · 레버리지 (${isUpper ? '상체 참고 추정' : '하체 참고 추정'})</h3>
          <span class="badge badge-sky">M = m·g·d</span>
        </div>
        <div class="sync-readout" style="grid-template-columns:repeat(2,1fr); margin-top:0;">
          ${isUpper ? `
            <div class="sync-item"><span>최대 어깨 모멘트암</span><strong>${fmtDistCm(bio.maxShoulderMomentArmCm)}</strong></div>
            <div class="sync-item"><span>최대 팔꿈치 모멘트암</span><strong>${fmtDistCm(bio.maxElbowMomentArmCm)}</strong></div>
            <div class="sync-item"><span>평균 전완 수직오차</span><strong>${fmtDeg(bio.avgForearmVerticalDeg)}</strong></div>
            <div class="sync-item"><span>좌우 팔꿈치 비대칭</span><strong>${fmtDeg(pose.avgElbowAsymmetryDeg)}</strong></div>
            <div class="sync-item"><span>어깨 외부 토크(참고)</span><strong style="color:var(--yellow)">${fmtTorque(bio.maxShoulderExternalMomentNm)}</strong></div>
            <div class="sync-item"><span>팔꿈치 외부 토크(참고)</span><strong>${fmtTorque(bio.maxElbowExternalMomentNm)}</strong></div>
          ` : `
            <div class="sync-item"><span>최대 고관절 모멘트암</span><strong>${fmtDistCm(bio.maxHipMomentArmCm)}</strong></div>
            <div class="sync-item"><span>최대 무릎 모멘트암</span><strong>${fmtDistCm(bio.maxKneeMomentArmCm)}</strong></div>
            <div class="sync-item"><span>평균 발목 수평거리</span><strong>${fmtDistCm(bio.meanAnkleMomentArmCm)}</strong></div>
            <div class="sync-item"><span>발 중앙 기준 오프셋</span><strong>${fmtDistCm(bio.meanMidFootOffsetCm)}</strong></div>
            <div class="sync-item"><span>고관절 외부 토크(참고)</span><strong style="color:var(--yellow)">${fmtTorque(bio.maxHipExternalMomentNm)}</strong></div>
            <div class="sync-item"><span>무릎 외부 토크(참고)</span><strong>${fmtTorque(bio.maxKneeExternalMomentNm)}</strong></div>
            <div class="sync-item"><span>무릎-고관절 타이밍 차</span><strong>${bio.avgKneeHipLagMs !== null ? `${Math.round(bio.avgKneeHipLagMs)} ms` : '—'}</strong></div>
            <div class="sync-item"><span>좌우 무릎 비대칭 평균</span><strong>${fmtDeg(pose.avgKneeAsymmetryDeg)}</strong></div>
          `}
        </div>
        <div class="disclaimer-note">${escapeHtml(bio.disclaimerKo || '2D 영상 추정 참고값')}</div>
      </div>

      <!-- Quality Analysis & Sport-Specific Insights -->
      <div class="card span-2">
        <div class="card-header">
          <h3 class="card-title">품질 분석 · 종목별 관절 ROM</h3>
          ${poseBadge}
        </div>
        <div class="sync-readout" style="grid-template-columns:repeat(2,1fr); margin-top:0; margin-bottom:8px;">
          <div class="sync-item"><span>바벨 추적 성공률</span><strong style="color:${(trackPct ?? 0) >= 92 ? 'var(--green)' : 'var(--yellow)'}">${fmtPct(trackPct)} (${totalFrames - lost.lostFrameCount}/${totalFrames})</strong></div>
          <div class="sync-item"><span>추적 손실 프레임</span><strong style="color:${lost.lostFrameCount > 0 ? 'var(--red)' : 'var(--green)'}">${lost.lostFrameCount}프레임 (${lost.lostSegments.length}구간)</strong></div>
          <div class="sync-item"><span>관절 AI 인식률</span><strong style="color:var(--sky)">${fmtPct(poseRatePct)} (${pose.poseValidCount ?? 0}/${poseAttempted})</strong></div>
          <div class="sync-item"><span>보정 방식</span><strong>${escapeHtml(analysis.calibration?.labelKo || analysis.calibration?.method || '미보정')}</strong></div>
          <div class="sync-item"><span>분석 모드</span><strong>${analysis.analysisMode === 'preview' ? `빠른 미리보기 (${analysis.analysisFps ?? '—'}fps · 참고용)` : analysis.analysisMode === 'standard' ? `표준 분석 (${analysis.analysisFps ?? '—'}fps)` : `정밀 분석 (${analysis.analysisFps ?? '—'}fps)`}${Number.isFinite(analysis.analysisElapsedSec) ? ` · ${analysis.analysisElapsedSec.toFixed(1)}s` : ''}</strong></div>
          <div class="sync-item"><span>오프라인 준비</span><strong>앱 ${state.offlineStatus?.appReady ? '완료' : '대기'} · AI ${state.offlineStatus?.aiReady ? '완료' : `${state.offlineStatus?.aiCachedCount ?? 0}/${state.offlineStatus?.aiTotalCount ?? 0}`}</strong></div>
          <div class="sync-item"><span>촬영 각도 추정</span><strong>${pose.cameraView ? `${escapeHtml(pose.cameraView.labelKo)}${pose.cameraView.angle2DReliable ? '' : ' (2D 참고)'}` : '미확인'}</strong></div>
          <div class="sync-item"><span>보정 경사·불확실성</span><strong>${Number.isFinite(analysis.calibration?.obliquityDeg) ? `${analysis.calibration.obliquityDeg.toFixed(0)}° · ±${analysis.calibration.perspectiveUncertaintyPct ?? '—'}%` : (analysis.calibration?.mmPerPx ? '직각 가정' : '미보정')}</strong></div>
        </div>
        ${analysis.trackerDiagnostics ? `
          <div class="disclaimer-note" style="margin-bottom:8px;">
            <strong>바벨 추적 진단:</strong>
            고속LK ${analysis.trackerDiagnostics.counts?.lk_fast ?? 0} ·
            ROI ${analysis.trackerDiagnostics.counts?.zncc_roi ?? 0} ·
            타원하이브리드 ${analysis.trackerDiagnostics.counts?.hybrid_ellipse ?? 0} ·
            재탐색 ${analysis.trackerDiagnostics.counts?.reacquired_ellipse ?? 0} ·
            수동보정 ${analysis.trackerDiagnostics.counts?.manual_override ?? 0} ·
            손실 ${analysis.trackerDiagnostics.counts?.lost ?? 0} ·
            초기화실패 ${analysis.trackerDiagnostics.counts?.init_failed ?? 0}
          </div>
        ` : ''}
        ${analysis.poseDiagnostics && analysis.poseDiagnostics.rawFramesAttempted > 0 ? `
          <div class="disclaimer-note" style="margin-bottom:8px;">
            <strong>관절 AI 원인 분해 (${escapeHtml(analysis.poseDiagnostics.runningMode || 'IMAGE')}):</strong>
            원시 검출 ${analysis.poseDiagnostics.rawModelDetectedFrames ?? 0}/${analysis.poseDiagnostics.rawFramesAttempted ?? 0} ·
            후보필터 제외 ${analysis.poseDiagnostics.droppedByCandidateFilterFrames ?? 0} ·
            임계값 제외 ${analysis.poseDiagnostics.droppedByJointThresholdFrames ?? 0} ·
            최종 유효 ${analysis.poseDiagnostics.validFrames ?? 0} ·
            회전복구 ${analysis.poseDiagnostics.rotationRescueHits ?? 0}회 ·
            ID충돌제외 ${analysis.poseDiagnostics.droppedByIdConflictFrames ?? 0}회 ·
            좌우교차제외 ${analysis.poseSummary?.rejectedSideSwaps ?? 0}회 ·
            광류추정 ${analysis.poseDiagnostics.flowEstimatedJoints ?? 0}점(측정제외)
          </div>
        ` : ''}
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
              <small>시도 ${poseAttempted} · 유효 ${pose.poseValidCount ?? 0} · 보간 ${pose.interpolatedPoseFrames ?? 0} · 이상치제거 ${(pose.rejectedBoneSpikes ?? 0) + (pose.rejectedJumps ?? 0)} · 실패 ${pose.poseFailureCount ?? 0}</small>
            </div>
            <div style="text-align:right; font-family:var(--font-mono); font-size:11px; color:var(--sky);">
              ${isUpper ? `
                팔꿈치 ${fmtDeg(pose.elbowRomDeg, true, 0)} · 어깨 ${fmtDeg(pose.shoulderRomDeg, true, 0)}<br/>
                전완 ${fmtDeg(pose.avgForearmVerticalDeg, true, 0)} · 몸통 ${fmtDeg(pose.trunkRomDeg, true, 0)}
              ` : `
                무릎 ${fmtDeg(pose.kneeRomDeg, true, 0)} · 고관절 ${fmtDeg(pose.hipRomDeg, true, 0)}<br/>
                몸통 ${fmtDeg(pose.trunkRomDeg, true, 0)} · 발목 ${fmtDeg(pose.ankleRomDeg ?? ((pose.maxAnkleDeg !== null && pose.minAnkleDeg !== null) ? pose.maxAnkleDeg - pose.minAnkleDeg : null), true, 0)}
              `}
            </div>
          </div>
          ${poseInfo?.modelVersion ? `<div class="disclaimer-note">MediaPipe v${escapeHtml(poseInfo.modelVersion)} (${escapeHtml(poseInfo.modelNameKo || 'Pose Landmarker Lite (오프라인 내장)')} · ${escapeHtml(poseInfo.runningMode || 'VIDEO')}) · 분할 무결성(SHA-256) ${poseInfo.integrityOk ? '통과' : '미확인'} · ${escapeHtml(poseInfo.error || '바벨·관절 완전 독립 실행')}</div>` : ''}
        </div>
      </div>
    </div>
  `;

  // Bind charts
  renderSyncChartSVG(container.querySelector('#syncChartBox'), analysis, state.currentFrameIdx, {
    showKnee: isUpper ? false : chartOpts.showKnee,
    showHip: isUpper ? false : chartOpts.showHip,
    showTrunk: chartOpts.showTrunk,
    showAnkle: isUpper ? false : chartOpts.showAnkle,
    showElbow: isUpper ? chartOpts.showElbow : false,
    showShoulder: isUpper ? chartOpts.showShoulder : false,
    showForearm: isUpper ? chartOpts.showForearm : false,
    showAccel: Boolean(chartOpts.showAccel),
    zoomStartFrac: zStart / 100,
    zoomEndFrac: zEnd / 100,
    onSelectFrame: (idx) => onJumpToFrame(idx),
  });

  renderRepVelocityBarSVG(container.querySelector('#repVelBarBox'), analysis, {
    onSelectRep: (idx) => onPlayRep(idx),
  });

  renderBarPathPlotSVG(container.querySelector('#barPathPlotBox'), analysis, chartOpts.bpMode, chartOpts.bpRep);

  // Wire controls
  container.querySelector('#btnSaveAnalysisSession')?.addEventListener('click', onSaveSession);
  const toggleOpt = (id, key) => {
    container.querySelector(id)?.addEventListener('click', () => {
      state.chartOpts[key] = !state.chartOpts[key];
      renderAnalysisTab(container, state, callbacks);
    });
  };
  toggleOpt('#btnChartKnee', 'showKnee');
  toggleOpt('#btnChartHip', 'showHip');
  toggleOpt('#btnChartTrunk', 'showTrunk');
  toggleOpt('#btnChartAnkle', 'showAnkle');
  toggleOpt('#btnChartElbow', 'showElbow');
  toggleOpt('#btnChartShoulder', 'showShoulder');
  toggleOpt('#btnChartForearm', 'showForearm');
  toggleOpt('#btnChartAccel', 'showAccel');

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
  container.querySelectorAll('[data-phase-rep]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.phaseRepIdx = Number(btn.dataset.phaseRep);
      renderAnalysisTab(container, state, callbacks);
    });
  });
  container.querySelectorAll('[data-plate-bar]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const bKg = Number(btn.dataset.plateBar);
      if (onChangePlateBarKg) onChangePlateBarKg(bKg);
      else {
        state.plateBarKg = bKg;
        renderAnalysisTab(container, state, callbacks);
      }
    });
  });
  container.querySelectorAll('[data-jump-frame]').forEach((row) => {
    const fi = row.dataset.jumpFrame;
    if (fi !== '') row.addEventListener('click', () => onJumpToFrame(Number(fi)));
  });
  container.querySelectorAll('[data-play-rep]').forEach((btn) => {
    btn.addEventListener('click', () => onPlayRep(Number(btn.dataset.playRep)));
  });
  container.querySelectorAll('[data-stick-frame]').forEach((row) => {
    const f = row.dataset.stickFrame;
    const st = row.dataset.stickStart;
    const en = row.dataset.stickEnd;
    if (st !== '' && en !== '' && Number(en) > Number(st) && onPlayRange) {
      row.addEventListener('click', () => onPlayRange(Number(st), Number(en)));
    } else if (f !== '') {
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
