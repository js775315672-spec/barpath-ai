/**
 * Tab 4: AI Next-Set Recommendation & Personal Learning Profile Renderer.
 * - Includes subjective inputs (RPE, RIR, condition)
 * - Displays rich Set Execution Analysis summary
 * - Clearly surfaces reliability tier & reasons (validReps >= 2 alone does NOT establish reliability!)
 */

import { getExerciseProfile } from '../engines/exerciseProfiles.js';
import { escapeHtml, fmtPct, fmtVel } from '../utils/format.js';
import { renderLVScatterSVG } from './charts.js';

export function renderAITab(container, state, callbacks = {}) {
  const { onUpdateSubjective } = callbacks;
  const analysis = state.analysis;
  const profile = state.personalProfile;
  const ex = getExerciseProfile(state.exerciseId);
  const rec = analysis?.recommendation;
  const subj = state.subjective || { rpe: '', rir: '', condition: '' };

  const subjCard = `
    <div class="card" style="margin-bottom:12px;">
      <div class="card-header">
        <h3 class="card-title">주관적 상태 입력 (추천 보정)</h3>
        <span class="card-meta">선택 사항</span>
      </div>
      <div class="subj-grid">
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
    const stick = analysis.sticking?.byRep?.find((r) => r.hasStickingPoint);
    const lostCount = analysis.lostSummary?.lostFrameCount ?? 0;
    const totalFrames = analysis.frames?.length ?? 0;
    const trackPct = totalFrames > 0 ? ((totalFrames - lostCount) / totalFrames) * 100 : null;
    const poseValid = analysis.poseSummary?.poseValidCount ?? 0;
    const poseAtt = analysis.poseSummary?.poseAttemptedCount ?? 0;
    const consistency = analysis.barpath?.consistencyScore;
    setSummaryHtml = `
      <div class="sync-readout" style="grid-template-columns:repeat(3,1fr); margin-top:8px; margin-bottom:10px;">
        <div class="sync-item"><span>평균 상승속도</span><strong style="color:var(--green)">${fmtVel(vbt.meanConcentricVel)}</strong></div>
        <div class="sync-item"><span>속도손실률</span><strong>${fmtPct(vbt.velocityLossPct)}</strong></div>
        <div class="sync-item"><span>바패스 일관성</span><strong>${consistency !== null && consistency !== undefined ? `${Math.round(consistency)}점` : '—'}</strong></div>
        <div class="sync-item"><span>주요 스티킹 위치</span><strong style="color:${stick ? 'var(--red)' : 'var(--muted)'}">${stick ? escapeHtml(stick.phaseLabel) : '감지 없음'}</strong></div>
        <div class="sync-item"><span>추적 성공률</span><strong>${fmtPct(trackPct)}</strong></div>
        <div class="sync-item"><span>관절 인식률</span><strong style="color:var(--sky)">${poseAtt > 0 ? `${Math.round((poseValid / poseAtt) * 100)}%` : '미측정'}</strong></div>
      </div>
    `;
  }

  let recHero;
  if (!rec) {
    recHero = `
      <div class="ai-hero" style="text-align:center; padding:28px 18px;">
        <h3 class="card-title" style="margin-bottom:8px;">다음 세트 추천 대기 중</h3>
        <p style="color:var(--muted); font-size:13px; margin:0;">
          [영상] 탭에서 분석을 완료하면 거리 보정·중량·유효 반복·추적 품질·관절 인식률·개인 기록을 종합해 추천 가능 여부와 신뢰도를 판정합니다.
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

    recHero = `
      <div class="ai-hero">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
          <span class="card-title">세트 수행 분석 · ${escapeHtml(ex.nameKo)}</span>
          <div style="display:flex; gap:5px;">
            <span class="badge ${relBadgeClass}">${escapeHtml(rec.reliabilityLabelKo || '신뢰도 보통')}</span>
            <span class="badge ${badgeCls}">${escapeHtml(rec.actionLabelKo)}</span>
          </div>
        </div>
        <div class="ai-rec-load" style="color:${rec.action === 'stop' ? 'var(--red)' : rec.action === 'increase' ? 'var(--green)' : rec.action === 'decrease' ? 'var(--yellow)' : 'var(--text)'}">
          ${escapeHtml(headline)}
        </div>
        <p style="margin:4px 0 8px; color:var(--text-secondary); font-size:13px;">${escapeHtml(rec.summaryKo)}</p>
        ${setSummaryHtml}

        <div class="ai-scores">
          <div class="score-meter">
            <div style="display:flex; justify-content:space-between; font-size:11px;">
              <span style="color:var(--muted)">피로 누적 지수</span>
              <strong class="tabular">${rec.fatigueScore ?? '—'} / 100</strong>
            </div>
            <div class="score-bar"><div style="width:${rec.fatigueScore ?? 0}%; background:${(rec.fatigueScore ?? 0) >= 65 ? 'var(--red)' : (rec.fatigueScore ?? 0) >= 40 ? 'var(--yellow)' : 'var(--green)'}"></div></div>
          </div>
          <div class="score-meter">
            <div style="display:flex; justify-content:space-between; font-size:11px;">
              <span style="color:var(--muted)">경로 · ROM 일관성</span>
              <strong class="tabular">${rec.formScore ?? '—'} / 100</strong>
            </div>
            <div class="score-bar"><div style="width:${rec.formScore ?? 0}%; background:${(rec.formScore ?? 0) >= 80 ? 'var(--green)' : (rec.formScore ?? 0) >= 65 ? 'var(--yellow)' : 'var(--red)'}"></div></div>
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
        ${lv && !lv.isQualified && lv.disqualificationReason ? `<div class="disclaimer-note" style="color:var(--yellow);">회귀 미산출: ${escapeHtml(lv.disqualificationReason)}</div>` : ''}
        <div class="sync-readout" style="grid-template-columns:repeat(3,1fr);">
          <div class="sync-item"><span>기울기 / R²</span><strong>${lv?.isQualified && lv.slope !== null ? `${lv.slope.toFixed(4)} / ${lv.r2?.toFixed(2) ?? '—'}` : '—'}</strong></div>
          <div class="sync-item"><span>프로파일 e1RM</span><strong style="color:var(--sky)">${lv?.isQualified && lv.estimatedE1RM ? `${Math.round(lv.estimatedE1RM)} kg` : '—'}</strong></div>
          <div class="sync-item"><span>동일중량 추세</span><strong style="color:${trend?.deltaVel >= 0 ? 'var(--green)' : 'var(--muted)'}">${trend ? `${trend.loadKg}kg ${trend.deltaVel >= 0 ? '+' : ''}${trend.deltaVel.toFixed(2)}` : '—'}</strong></div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">개인 기준선 (Personal Baseline)</h3>
        </div>
        <div class="insight-list">
          <div class="insight-row">
            <div><strong>정상 ROM 범위</strong><small>최신 Active 세트 기준 (데모 제외)</small></div>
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
        </div>
        <div class="disclaimer-note">${escapeHtml(profile?.noteKo || '개인 학습은 기기 내부 통계·프로파일 갱신 방식입니다. 유효 반복 2회만으로 정밀 개인화나 e1RM 신뢰성이 확보되지 않습니다.')}</div>
      </div>
    </div>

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

  const emitSubj = () => {
    const rpeRaw = container.querySelector('#selSubjRpe')?.value;
    const rirRaw = container.querySelector('#selSubjRir')?.value;
    const condRaw = container.querySelector('#selSubjCond')?.value;
    onUpdateSubjective?.({
      rpe: rpeRaw !== '' ? Number(rpeRaw) : null,
      rir: rirRaw !== '' ? Number(rirRaw) : null,
      condition: condRaw || null,
    });
  };
  container.querySelector('#selSubjRpe')?.addEventListener('change', emitSubj);
  container.querySelector('#selSubjRir')?.addEventListener('change', emitSubj);
  container.querySelector('#selSubjCond')?.addEventListener('change', emitSubj);
}
