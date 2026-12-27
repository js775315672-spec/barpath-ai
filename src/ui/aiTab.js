/**
 * Tab 4: AI Next-Set Recommendation & Personal Learning Profile Renderer.
 * - Includes subjective inputs (RPE, RIR, condition)
 * - Displays rich Set Execution Analysis summary
 * - Clearly surfaces reliability tier & reasons (validReps >= 2 alone does NOT establish reliability!)
 */

import { getExerciseProfile } from '../engines/exerciseProfiles.js';
import { escapeHtml, fmtPct, fmtVel } from '../utils/format.js';
import { renderLVScatterSVG, renderTrendChartSVG } from './charts.js';
import { calculatePlateLoading } from '../engines/plateCalculator.js';

export function renderAITab(container, state, callbacks = {}) {
  const { onUpdateSubjective } = callbacks;
  const analysis = state.analysis;
  const profile = state.personalProfile;
  const ex = getExerciseProfile(state.exerciseId);
  const rec = analysis?.recommendation;
  const subj = state.subjective || {
    rpe: '', rir: '', condition: '', targetReps: '', goal: 'hypertrophy', restSec: '', plateStepKg: 2.5,
  };

  const subjCard = `
    <div class="card" style="margin-bottom:12px;">
      <div class="card-header">
        <h3 class="card-title">세트 조건 · 주관적 상태 입력 (추천 보정)</h3>
        <span class="card-meta">선택 사항</span>
      </div>
      <div class="subj-grid">
        <label class="inline-field">
          <span>훈련 목적</span>
          <select id="selSubjGoal" class="top-select" style="flex:1;">
            <option value="strength" ${subj.goal === 'strength' ? 'selected' : ''}>최대근력</option>
            <option value="hypertrophy" ${!subj.goal || subj.goal === 'hypertrophy' ? 'selected' : ''}>근비대</option>
            <option value="fatigue" ${subj.goal === 'fatigue' ? 'selected' : ''}>피로 관리</option>
          </select>
        </label>
        <label class="inline-field">
          <span>목표 반복</span>
          <input id="inpSubjTargetReps" type="number" min="1" max="30" step="1" placeholder="예: 5" value="${subj.targetReps ?? ''}" style="flex:1; min-width:54px;" />
        </label>
        <label class="inline-field">
          <span>원판 단위</span>
          <select id="selSubjPlateStep" class="top-select" style="flex:1;">
            <option value="1.25" ${Number(subj.plateStepKg) === 1.25 ? 'selected' : ''}>1.25 kg</option>
            <option value="2.5" ${!subj.plateStepKg || Number(subj.plateStepKg) === 2.5 ? 'selected' : ''}>2.5 kg</option>
            <option value="5" ${Number(subj.plateStepKg) === 5 ? 'selected' : ''}>5 kg</option>
          </select>
        </label>
        <label class="inline-field">
          <span>휴식(초)</span>
          <input id="inpSubjRestSec" type="number" min="0" max="900" step="15" placeholder="180" value="${subj.restSec ?? ''}" style="flex:1; min-width:58px;" />
        </label>
        <label class="inline-field">
          <span>RPE</span>
          <select id="selSubjRpe" class="top-select" style="flex:1;">
            <option value="">미입력</option>
            ${[6, 6.5, 7, 7.5, 8, 8.5, 9, 9.5, 10].map((v) => `<option value="${v}" ${String(subj.rpe) === String(v) ? 'selected' : ''}>${v}</option>`).join('')}
          </select>
        </label>
        <label class="inline-field">
          <span>RIR</span>
          <select id="selSubjRir" class="top-select" style="flex:1;">
            <option value="">미입력</option>
            ${[0, 1, 2, 3, 4, 5].map((v) => `<option value="${v}" ${String(subj.rir) === String(v) ? 'selected' : ''}>${v}회</option>`).join('')}
          </select>
        </label>
        <label class="inline-field">
          <span>컨디션</span>
          <select id="selSubjCond" class="top-select" style="flex:1;">
            <option value="">미입력</option>
            <option value="good" ${subj.condition === 'good' ? 'selected' : ''}>좋음</option>
            <option value="normal" ${subj.condition === 'normal' ? 'selected' : ''}>보통</option>
            <option value="fatigued" ${subj.condition === 'fatigued' ? 'selected' : ''}>피로</option>
          </select>
        </label>
      </div>
    </div>
  `;

  const relBadgeClass =
    rec?.reliabilityTier === 'high' ? 'badge-green' :
    rec?.reliabilityTier === 'moderate' ? 'badge-yellow' : 'badge-gray';

  let setSummaryHtml = '';
  if (analysis) {
    const vbt = analysis.vbt?.summary || {};
    const stickSum = analysis.sticking?.summary || {};
    const stick = analysis.sticking?.byRep?.find((r) => r.hasStickingPoint);
    const lostCount = analysis.lostSummary?.lostFrameCount ?? 0;
    const totalFrames = analysis.frames?.length ?? 0;
    const trackPct = totalFrames > 0 ? ((totalFrames - lostCount) / totalFrames) * 100 : null;
    setSummaryHtml = `
      <div class="sync-readout" style="grid-template-columns:repeat(3,1fr); margin-top:8px; margin-bottom:10px;">
        <div class="sync-item"><span>첫 / 마지막 반복</span><strong style="color:var(--green)">${fmtVel(vbt.firstRepMeanVel, false)} → ${fmtVel(vbt.lastRepMeanVel, false)}</strong></div>
        <div class="sync-item"><span>속도손실 / ROM유지</span><strong>${fmtPct(vbt.velocityLossPct)} · ${fmtPct(vbt.romRetentionPct)}</strong></div>
        <div class="sync-item"><span>스티킹 위치/지속</span><strong style="color:${stick ? 'var(--red)' : 'var(--muted)'}">${stick ? `${escapeHtml(stick.phaseLabel)} (${(stickSum.avgStickingDurationSec ?? 0).toFixed(2)}s)` : '없음'}</strong></div>
        <div class="sync-item"><span>평균 상승속도</span><strong style="color:var(--sky)">${fmtVel(vbt.meanConcentricVel)}</strong></div>
        <div class="sync-item"><span>바패스 일관성</span><strong>${analysis.barpath?.consistencyScore !== null && analysis.barpath?.consistencyScore !== undefined ? `${Math.round(analysis.barpath.consistencyScore)}점` : '—'}</strong></div>
        <div class="sync-item"><span>추적 성공률</span><strong>${fmtPct(trackPct)}</strong></div>
      </div>
    `;
  }

  let recHero;
  if (!rec) {
    recHero = `
      <div class="ai-hero" style="text-align:center; padding:28px 18px;">
        <h3 class="card-title" style="margin-bottom:8px;">다음 세트 추천 대기 중</h3>
        <p style="color:var(--muted); font-size:13px; margin:0;">
          [영상] 탭에서 분석을 완료하면 거리 보정·중량·유효 반복·스티킹·추적 품질·관절 인식률·개인 기록을 종합해 추천 가능 여부와 신뢰도를 판정합니다.
        </p>
      </div>
    `;
  } else if (rec.action === 'insufficient' || rec.action === 'unsupported') {
    const badgeCls = rec.action === 'unsupported' ? 'badge-gray' : 'badge-yellow';
    recHero = `
      <div class="ai-hero">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
          <span class="card-title">세트 수행 분석 · ${escapeHtml(ex.nameKo)}</span>
          <div style="display:flex; gap:5px;">
            <span class="badge ${relBadgeClass}">${escapeHtml(rec.reliabilityLabelKo || '신뢰도 부족')}</span>
            <span class="badge ${badgeCls}">${escapeHtml(rec.actionLabelKo)}</span>
          </div>
        </div>
        <div class="ai-rec-load" style="color:var(--muted); font-size:24px;">
          ${escapeHtml(rec.actionLabelKo)}
        </div>
        <p style="margin:6px 0 8px; color:var(--text-secondary); font-size:13px;">${escapeHtml(rec.primaryReasonKo || rec.summaryKo)}</p>
        ${setSummaryHtml}
        ${rec.warnings?.length ? rec.warnings.map((w) => `<div class="disclaimer-note" style="color:var(--yellow); border-color:rgba(250,204,21,0.4);">⚠ ${escapeHtml(w)}</div>`).join('') : ''}
        <div style="margin-top:10px;">
          <strong style="font-size:11px; color:var(--muted); letter-spacing:0.05em;">보류 · 미지원 사유</strong>
          <ul class="reason-list">
            ${(rec.reasons || []).map((r) => `<li>${escapeHtml(r)}</li>`).join('')}
          </ul>
        </div>
        <div class="disclaimer-note">${escapeHtml(rec.isVerifiedNote)}</div>
      </div>
    `;
  } else {
    const badgeCls =
      rec.action === 'increase' ? 'badge-green' :
      rec.action === 'decrease' ? 'badge-yellow' :
      rec.action === 'stop' ? 'badge-red' : 'badge-sky';

    const headline = rec.action === 'stop'
      ? '휴식 / 세트 종료 권장'
      : `${rec.recommendedLoadKg !== null ? `${rec.recommendedLoadKg} kg` : '—'} × ${rec.recommendedRepsRange ?? '—'}`;
    const deltaTag = rec.action !== 'stop' && Number.isFinite(rec.deltaKg)
      ? `<span class="badge ${rec.deltaKg > 0 ? 'badge-green' : rec.deltaKg < 0 ? 'badge-yellow' : 'badge-gray'}">현재 대비 ${rec.deltaKg > 0 ? '+' : ''}${rec.deltaKg} kg</span>`
      : '';
    const altHtml = rec.alternatives ? `
      <div class="sync-readout" style="grid-template-columns:repeat(3,1fr); margin-top:8px; margin-bottom:10px;">
        ${['strength', 'hypertrophy', 'fatigue'].map((k) => {
          const a = rec.alternatives[k];
          const active = rec.goal === k;
          return `
            <div class="sync-item" style="border:${active ? '1px solid var(--sky)' : '1px solid var(--border)'}; border-radius:8px; padding:6px;">
              <span>${escapeHtml(a.labelKo)}</span>
              <strong style="color:${active ? 'var(--sky)' : 'var(--text)'}">${a.loadKg}kg</strong>
              <small style="color:var(--muted); font-size:10px;">${escapeHtml(a.reps)}</small>
            </div>
          `;
        }).join('')}
      </div>
    ` : '';

    const recPlate = ex.supportsLoadRecommendation && Number.isFinite(rec.recommendedLoadKg) && rec.recommendedLoadKg > 0 && rec.action !== 'stop'
      ? calculatePlateLoading(rec.recommendedLoadKg, { barKg: state.plateBarKg ?? 20 })
      : null;
    const recPlateHtml = recPlate?.valid && recPlate.perSidePlates.length > 0 ? `
      <div style="margin:6px 0 8px; padding:7px 9px; border-radius:8px; background:var(--bg-elevated); border:1px solid var(--border); font-size:11.5px;">
        <div style="color:var(--muted); margin-bottom:4px;">추천 중량 편측 구성 (${escapeHtml(recPlate.summaryTextKo)})</div>
        <div class="plate-badge-row">
          ${recPlate.perSidePlates.map((p) => `<span class="plate-chip" style="background:${p.color.bg}; color:${p.color.fg};">${p.kg}kg×${p.count}</span>`).join('')}
        </div>
      </div>
    ` : '';

    recHero = `
      <div class="ai-hero">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
          <span class="card-title">세트 수행 분석 · ${escapeHtml(ex.nameKo)}</span>
          <div style="display:flex; gap:5px; flex-wrap:wrap;">
            ${rec.singleRepMode ? '<span class="badge badge-yellow">단일 고중량 반복</span>' : ''}
            ${rec.vbtOnly ? '<span class="badge badge-sky">VBT 단독 판정</span>' : ''}
            ${rec.recommendationMode === 'machine_relative' ? '<span class="badge badge-sky">기구 상대 추천</span>' : ''}
            <span class="badge ${relBadgeClass}">${escapeHtml(rec.reliabilityLabelKo || '신뢰도 보통')}</span>
            <span class="badge ${badgeCls}">${escapeHtml(rec.actionLabelKo)}</span>
          </div>
        </div>
        <div style="display:flex; align-items:baseline; gap:8px; flex-wrap:wrap;">
          <div class="ai-rec-load" style="color:${rec.action === 'stop' ? 'var(--red)' : rec.action === 'increase' ? 'var(--green)' : rec.action === 'decrease' ? 'var(--yellow)' : 'var(--text)'}">
            ${escapeHtml(headline)}
          </div>
          ${deltaTag}
        </div>
        ${rec.expectedVelRange ? `<div style="font-size:12px; color:var(--sky); margin-bottom:4px;">예상 첫 반복 속도: <strong>${rec.expectedVelRange.mean.toFixed(2)} m/s</strong> (${rec.expectedVelRange.low.toFixed(2)}~${rec.expectedVelRange.high.toFixed(2)} m/s)</div>` : ''}
        <p style="margin:4px 0 8px; color:var(--text-secondary); font-size:13px;">${escapeHtml(rec.summaryKo)}</p>
        ${recPlateHtml}
        ${altHtml}
        ${setSummaryHtml}

        <div class="ai-scores">
          <div class="score-meter">
            <div style="display:flex; justify-content:space-between; font-size:11px;">
              <span style="color:var(--muted)">피로 누적 지수</span>
              <strong class="tabular">${rec.fatigueScore !== null && rec.fatigueScore !== undefined ? `${rec.fatigueScore} / 100` : '평가 불가'}</strong>
            </div>
            <div class="score-bar"><div style="width:${rec.fatigueScore ?? 0}%; background:${(rec.fatigueScore ?? 0) >= 65 ? 'var(--red)' : (rec.fatigueScore ?? 0) >= 40 ? 'var(--yellow)' : 'var(--green)'}"></div></div>
          </div>
          <div class="score-meter">
            <div style="display:flex; justify-content:space-between; font-size:11px;">
              <span style="color:var(--muted)">경로 · ROM 일관성</span>
              <strong class="tabular">${rec.formScore !== null && rec.formScore !== undefined ? `${rec.formScore} / 100` : '평가 불가'}</strong>
            </div>
            <div class="score-bar"><div style="width:${rec.formScore ?? 0}%; background:${rec.formScore === null || rec.formScore === undefined ? 'var(--muted)' : rec.formScore >= 80 ? 'var(--green)' : rec.formScore >= 65 ? 'var(--yellow)' : 'var(--red)'}"></div></div>
          </div>
        </div>

        ${rec.reliabilityReasons?.length ? `
          <div class="disclaimer-note" style="color:var(--yellow); border-color:rgba(250,204,21,0.35);">
            <strong>신뢰도 참고:</strong> ${escapeHtml(rec.reliabilityReasons.join(' · '))}
          </div>
        ` : ''}
        ${rec.warnings?.length ? rec.warnings.map((w) => `<div class="disclaimer-note" style="color:var(--yellow); border-color:rgba(250,204,21,0.4);">⚠ ${escapeHtml(w)}</div>`).join('') : ''}

        <div style="margin-top:10px;">
          <strong style="font-size:11px; color:var(--muted); letter-spacing:0.05em;">판단 근거</strong>
          <ul class="reason-list">
            ${(rec.reasons || []).map((r) => `<li>${escapeHtml(r)}</li>`).join('')}
          </ul>
        </div>
        <div class="disclaimer-note">${escapeHtml(rec.isVerifiedNote)}</div>
      </div>
    `;
  }

  const lv = profile?.lvProfile;
  const trend = profile?.improvementTrend;
  const fb = profile?.recommendationFeedback;
  const defaultSliderLoad = Number.isFinite(analysis?.loadKg) && analysis.loadKg > 0
    ? analysis.loadKg
    : (lv?.points?.length ? Math.round(lv.points[lv.points.length - 1].x) : 100);
  const sliderMin = lv?.points?.length ? Math.max(20, Math.floor(Math.min(...lv.points.map((p) => p.x)) * 0.7)) : 20;
  const sliderMax = lv?.isQualified && lv.estimatedE1RM ? Math.round(lv.estimatedE1RM * 1.05) : Math.max(200, defaultSliderLoad + 40);

  container.innerHTML = `
    ${subjCard}
    ${recHero}

    <div class="analysis-grid">
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">개인별 중량-속도 프로파일 (${escapeHtml(ex.nameKo)})</h3>
          <span class="badge badge-sky">Active ${profile?.activeCount ?? 0} · Archive ${profile?.archiveCount ?? 0}</span>
        </div>
        <div class="chart-box" id="lvScatterBox"></div>
        ${lv?.isQualified && lv.predictVelocityWithBand ? `
          <div class="slider-row" style="margin-top:8px;">
            <span>중량 예측</span>
            <input id="rngLvpLoad" type="range" min="${sliderMin}" max="${sliderMax}" step="2.5" value="${defaultSliderLoad}" />
            <span class="slider-val tabular" id="lblLvpLoad">${defaultSliderLoad} kg</span>
          </div>
          <div id="lblLvpPred" style="font-size:12px; color:var(--sky); text-align:right; margin-top:2px;"></div>
        ` : (lv && !lv.isQualified && lv.disqualificationReason ? `<div class="disclaimer-note" style="color:var(--yellow);">회귀 미산출: ${escapeHtml(lv.disqualificationReason)}</div>` : `<div class="disclaimer-note">개인 LVP 회귀 산출 조건: 서로 다른 중량 3개 이상 · 10kg(10%) 이상 범위 · 2일 이상 기록</div>`)}
        <div class="sync-readout" style="grid-template-columns:repeat(3,1fr);">
          <div class="sync-item"><span>기울기 / R²</span><strong>${lv?.isQualified && lv.slope !== null ? `${lv.slope.toFixed(4)} / ${lv.r2?.toFixed(2) ?? '—'}` : '—'}</strong></div>
          <div class="sync-item"><span>프로파일 e1RM</span><strong style="color:var(--sky)">${lv?.isQualified && lv.estimatedE1RM ? `${Math.round(lv.estimatedE1RM)} kg` : '—'}</strong></div>
          <div class="sync-item"><span>동일중량 추세</span><strong style="color:${trend?.deltaVel >= 0 ? 'var(--green)' : 'var(--muted)'}">${trend ? `${trend.loadKg}kg ${trend.deltaVel >= 0 ? '+' : ''}${trend.deltaVel.toFixed(2)}` : '—'}</strong></div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">개인 기준선 · 추천 피드백</h3>
        </div>
        <div class="insight-list">
          <div class="insight-row">
            <div><strong>정상 ROM 범위</strong><small>최신 Active 학습 적격 세트 기준</small></div>
            <span class="badge badge-gray">${profile?.normalRomRangeCm ? `${profile.normalRomRangeCm.min.toFixed(1)}~${profile.normalRomRangeCm.max.toFixed(1)} cm` : '—'}</span>
          </div>
          <div class="insight-row">
            <div><strong>평균 바패스 오차율</strong><small>낮을수록 일관된 경로</small></div>
            <span class="badge badge-green">${fmtPct(profile?.normalPathErrorPct)}</span>
          </div>
          <div class="insight-row">
            <div><strong>평균 속도손실률</strong><small>개인 피로 누적 패턴 기준</small></div>
            <span class="badge badge-yellow">${fmtPct(profile?.avgVelocityLossPct)}</span>
          </div>
          <div class="insight-row">
            <div><strong>대표 스티킹 구간</strong><small>평균 발생 상대 ROM 위치</small></div>
            <span class="badge badge-red">${fmtPct(profile?.typicalStickingRomPct)}</span>
          </div>
          <div class="insight-row">
            <div><strong>추천 반영 피드백</strong><small>이전 추천 중량 대비 실제 수행</small></div>
            <span class="badge badge-sky">${fb ? `${fb.followedCount}/${fb.totalComparisons}회 일치` : '—'}</span>
          </div>
        </div>
        <div class="disclaimer-note">${escapeHtml(profile?.noteKo || '개인 학습은 기기 내부 통계·프로파일 갱신 방식입니다. 데모·중량 미입력·미보정·추적 부족 기록은 학습에서 자동 제외됩니다.')}</div>
      </div>
    </div>

    ${(profile?.e1rmHistory?.length >= 2 || profile?.recurringStickingJoint || analysis?.vbt?.summary?.romRetentionPct !== null) ? `
      <div class="card" style="margin-top:12px;" id="aiPersonalInsightsCard">
        <div class="card-header">
          <h3 class="card-title">개인화 수행 인사이트</h3>
          <span class="badge badge-sky">${escapeHtml(ex.nameKo)}</span>
        </div>
        <div class="insight-list" style="margin-bottom:${profile?.e1rmHistory?.length >= 2 ? '8px' : '0'};">
          <div class="insight-row">
            <div><strong>동일 중량 속도 변화</strong><small>이전 대비 같은 중량 수행 능력 추세</small></div>
            <span class="badge ${trend ? (trend.deltaVel >= 0 ? 'badge-green' : 'badge-yellow') : 'badge-gray'}">
              ${trend ? `${trend.loadKg}kg ${trend.deltaVel >= 0 ? '+' : ''}${trend.deltaVel.toFixed(2)} m/s` : '기록 축적 중'}
            </span>
          </div>
          <div class="insight-row">
            <div><strong>반복 스티킹 구간·관절각</strong><small>고중량 세트 반복 발생 위치</small></div>
            <span class="badge ${profile?.recurringStickingJoint ? 'badge-red' : 'badge-gray'}">
              ${profile?.recurringStickingJoint
                ? `ROM ${Math.round(profile.recurringStickingJoint.avgRomPct)}%${ex.bodyRegion === 'upper' && profile.recurringStickingJoint.avgElbowDeg !== null ? ` · 팔꿈치 ${Math.round(profile.recurringStickingJoint.avgElbowDeg)}°` : (profile.recurringStickingJoint.avgKneeDeg !== null ? ` · 무릎 ${Math.round(profile.recurringStickingJoint.avgKneeDeg)}°` : '')}`
                : '데이터 없음'}
            </span>
          </div>
          <div class="insight-row">
            <div><strong>세트 후반 ROM 유지율</strong><small>마지막 반복 ROM ÷ 첫 반복 ROM</small></div>
            <span class="badge ${Number.isFinite(analysis?.vbt?.summary?.romRetentionPct) ? (analysis.vbt.summary.romRetentionPct >= 95 ? 'badge-green' : 'badge-yellow') : 'badge-gray'}">
              ${fmtPct(analysis?.vbt?.summary?.romRetentionPct)}
            </span>
          </div>
        </div>
        ${profile?.e1rmHistory?.length >= 2 ? `<div class="chart-box" id="aiE1rmTrendBox"></div>` : ''}
      </div>
    ` : ''}

    ${profile?.avgVelocityByLoad?.length ? `
      <div class="card" style="margin-top:12px;">
        <div class="card-header"><h3 class="card-title">중량별 개인 평균속도 테이블</h3></div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>중량</th><th>평균 상승속도</th><th>누적 세트</th></tr></thead>
            <tbody>
              ${profile.avgVelocityByLoad.map((row) => `
                <tr><td>${row.loadKg} kg</td><td style="color:var(--green); font-weight:700;">${fmtVel(row.meanVel)}</td><td>${row.count}회</td></tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    ` : ''}
  `;

  renderLVScatterSVG(container.querySelector('#lvScatterBox'), profile?.lvProfile);
  if (profile?.e1rmHistory?.length >= 2) {
    renderTrendChartSVG(
      container.querySelector('#aiE1rmTrendBox'),
      profile.e1rmHistory.map((p) => ({ label: p.date.slice(5), y: p.e1rm })),
      { label: '추정 e1RM 변화', unit: 'kg', color: '#38bdf8' }
    );
  }

  // Wire interactive LVP load prediction slider
  const lvpRng = container.querySelector('#rngLvpLoad');
  const lvpLbl = container.querySelector('#lblLvpLoad');
  const lvpPred = container.querySelector('#lblLvpPred');
  const updateLvpPred = () => {
    if (!lvpRng || !lvpPred || !lv?.predictVelocityWithBand) return;
    const w = Number(lvpRng.value);
    if (lvpLbl) lvpLbl.textContent = `${w} kg`;
    const b = lv.predictVelocityWithBand(w);
    lvpPred.textContent = `예측 상승속도 ${Math.max(0, b.vel).toFixed(2)} m/s (±${Math.max(0.02, b.stdErr).toFixed(2)})`;
  };
  updateLvpPred();
  lvpRng?.addEventListener('input', updateLvpPred);

  const emitSubj = () => {
    const rpeRaw = container.querySelector('#selSubjRpe')?.value;
    const rirRaw = container.querySelector('#selSubjRir')?.value;
    const condRaw = container.querySelector('#selSubjCond')?.value;
    const targetRepsRaw = container.querySelector('#inpSubjTargetReps')?.value;
    const goalRaw = container.querySelector('#selSubjGoal')?.value;
    const restRaw = container.querySelector('#inpSubjRestSec')?.value;
    const plateRaw = container.querySelector('#selSubjPlateStep')?.value;
    onUpdateSubjective?.({
      rpe: rpeRaw !== '' ? Number(rpeRaw) : null,
      rir: rirRaw !== '' ? Number(rirRaw) : null,
      condition: condRaw || null,
      targetReps: targetRepsRaw !== '' ? Number(targetRepsRaw) : null,
      goal: goalRaw || 'hypertrophy',
      restSec: restRaw !== '' ? Number(restRaw) : null,
      plateStepKg: plateRaw !== '' ? Number(plateRaw) : 2.5,
    });
  };
  ['#selSubjRpe', '#selSubjRir', '#selSubjCond', '#selSubjGoal', '#selSubjPlateStep'].forEach((id) => {
    container.querySelector(id)?.addEventListener('change', emitSubj);
  });
  ['#inpSubjTargetReps', '#inpSubjRestSec'].forEach((id) => {
    container.querySelector(id)?.addEventListener('change', emitSubj);
  });
}
