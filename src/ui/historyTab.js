/**
 * Tab 3: History & Long-Term Progress Renderer.
 * - Clean compact summary (회원 / 종목 / 총 세트 / Active / Archive)
 * - Single unified empty state when no records exist (no duplicated empty cards)
 * - Record edit (load/date/notes), video link metadata badge, Active/Archive toggle, delete
 * - Backup JSON dry-run preview before restoring (shows new / duplicate / conflicts)
 */

import { EXERCISE_LIST, getExerciseProfile } from '../engines/exerciseProfiles.js';
import { applyActiveArchiveTiering } from '../engines/personalLearning.js';
import { escapeHtml, fmtDistCm, fmtPct, fmtVel } from '../utils/format.js';
import { renderTrendChartSVG } from './charts.js';

export function renderHistoryTab(container, state, callbacks) {
  const {
    onMemberChange,
    onToggleTier,
    onDeleteSession,
    onUpdateSession,
    onExportBackup,
    onPreviewBackup,
    onConfirmBackupImport,
    onCancelBackupPreview,
  } = callbacks;

  const filterEx = state.historyExerciseFilter || state.exerciseId || 'deadlift';
  const filterTier = state.historyTierFilter || 'all';
  const tiered = applyActiveArchiveTiering(state.sessions || []);
  const exSessions = tiered.filter((s) => s.exerciseId === filterEx);
  const activeCount = exSessions.filter((s) => s.tier === 'active').length;
  const archiveCount = exSessions.filter((s) => s.tier === 'archive').length;
  const filtered = filterTier === 'all' ? exSessions : exSessions.filter((s) => s.tier === filterTier);

  const preview = state.backupPreview || null;
  let previewHtml = '';
  if (preview) {
    previewHtml = `
      <div class="card backup-preview-card" style="margin-bottom:12px; border-color:rgba(56,189,248,0.5);">
        <div class="card-header">
          <h3 class="card-title">백업 복원 미리보기</h3>
          <button class="btn btn-sm" id="btnCancelBackupPreview" type="button">취소</button>
        </div>
        ${!preview.valid ? `
          <div class="disclaimer-note" style="color:var(--red); border-color:rgba(239,68,68,0.45);">
            복원 불가: ${escapeHtml((preview.errors || []).join(' / '))}
          </div>
        ` : `
          <div class="sync-readout" style="grid-template-columns:repeat(4,1fr); margin-top:0;">
            <div class="sync-item"><span>신규 추가</span><strong style="color:var(--green)">${preview.summary.newCount}건</strong></div>
            <div class="sync-item"><span>중복 건너뜀</span><strong>${preview.summary.duplicateCount}건</strong></div>
            <div class="sync-item"><span>동일회원 충돌</span><strong style="color:var(--yellow)">${preview.summary.sameMemberConflictCount}건</strong></div>
            <div class="sync-item"><span>타회원 분리</span><strong style="color:var(--sky)">${preview.summary.crossMemberCollisionCount}건</strong></div>
          </div>
          <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:8px;">
            <button class="btn btn-primary btn-sm" id="btnConfirmBackupImport" type="button" ${preview.plannedRecords.length === 0 ? 'disabled' : ''}>
              복원 실행 (${preview.plannedRecords.length}건)
            </button>
          </div>
        `}
      </div>
    `;
  }

  const summaryHeader = `
    <div class="card" style="margin-bottom:12px;">
      <div class="card-header">
        <h3 class="card-title">운동 기록</h3>
        <div style="display:flex; gap:6px;">
          <button class="btn btn-sm" id="btnExportBackup" type="button">백업</button>
          <label class="btn btn-sm" style="cursor:pointer;">
            복원
            <input type="file" id="inpImportBackup" accept="application/json" style="display:none;" />
          </label>
        </div>
      </div>

      <div class="history-summary-strip">
        <div class="hs-cell"><span>회원</span><strong>${escapeHtml(state.memberCode)}</strong></div>
        <div class="hs-cell"><span>종목</span><strong>${escapeHtml(getExerciseProfile(filterEx).nameKo)}</strong></div>
        <div class="hs-cell"><span>총 세트</span><strong>${exSessions.length}</strong></div>
        <div class="hs-cell"><span>Active</span><strong style="color:var(--green)">${activeCount}</strong></div>
        <div class="hs-cell"><span>Archive</span><strong style="color:var(--muted)">${archiveCount}</strong></div>
      </div>

      <div style="display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-top:10px;">
        <input type="text" id="inpMemberCode" value="${escapeHtml(state.memberCode)}" class="top-input" style="width:92px; font-family:var(--font-mono);" aria-label="회원 코드" />
        <button class="btn btn-sm" id="btnApplyMember" type="button">회원 전환</button>
        <select class="top-select" id="selHistEx" aria-label="기록 종목 필터">
          ${EXERCISE_LIST.map((ex) => `<option value="${ex.id}" ${ex.id === filterEx ? 'selected' : ''}>${ex.nameKo}</option>`).join('')}
        </select>
        <select class="top-select" id="selHistTier" aria-label="Active Archive 필터">
          <option value="all" ${filterTier === 'all' ? 'selected' : ''}>전체</option>
          <option value="active" ${filterTier === 'active' ? 'selected' : ''}>Active</option>
          <option value="archive" ${filterTier === 'archive' ? 'selected' : ''}>Archive</option>
        </select>
      </div>
    </div>
  `;

  if (exSessions.length === 0) {
    container.innerHTML = `
      ${summaryHeader}
      ${previewHtml}
      <div class="card empty-hero-card">
        <div class="empty-hero-icon" aria-hidden="true">🗂</div>
        <h2 class="empty-hero-title">아직 운동 기록이 없습니다</h2>
        <p class="empty-hero-desc">
          첫 운동 분석을 완료하면 기록과 성장 그래프가 여기에 자동으로 표시됩니다. (데모 영상은 제외)
        </p>
      </div>
    `;
    bindCommonHistoryEvents(container, state, callbacks);
    return;
  }

  // Build chronological points for long-term trend charts
  const chrono = [...exSessions].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  const dateLabel = (iso) => {
    const d = new Date(iso);
    return `${d.getMonth() + 1}/${d.getDate()}`;
  };

  const loadCounts = {};
  chrono.forEach((s) => {
    if (Number.isFinite(s.loadKg)) loadCounts[s.loadKg] = (loadCounts[s.loadKg] || 0) + 1;
  });
  const topLoadEntry = Object.entries(loadCounts).sort((a, b) => b[1] - a[1])[0];
  const topLoadKg = topLoadEntry ? Number(topLoadEntry[0]) : null;
  const sameLoadPts = topLoadKg !== null
    ? chrono.filter((s) => s.loadKg === topLoadKg && Number.isFinite(s.summary?.meanConcentricVel))
      .map((s) => ({ y: s.summary.meanConcentricVel, label: dateLabel(s.createdAt) }))
    : [];
  const e1rmPts = chrono
    .filter((s) => Number.isFinite(s.summary?.estimatedE1RM))
    .map((s) => ({ y: s.summary.estimatedE1RM, label: dateLabel(s.createdAt) }));
  const errPts = chrono
    .filter((s) => Number.isFinite(s.barpath?.errorRatePct))
    .map((s) => ({ y: s.barpath.errorRatePct, label: dateLabel(s.createdAt) }));
  const romPts = chrono
    .filter((s) => Number.isFinite(s.summary?.meanRomCm))
    .map((s) => ({ y: s.summary.meanRomCm, label: dateLabel(s.createdAt) }));

  const latest = exSessions[0] || null;
  const prev = exSessions[1] || null;
  let compareHtml = '';
  if (latest && prev) {
    const dVel = (latest.summary?.meanConcentricVel ?? NaN) - (prev.summary?.meanConcentricVel ?? NaN);
    const dErr = (latest.barpath?.errorRatePct ?? NaN) - (prev.barpath?.errorRatePct ?? NaN);
    compareHtml = `
      <div class="card" style="margin-bottom:12px;">
        <div class="card-header"><h3 class="card-title">최신 vs 이전 기록 비교</h3></div>
        <div class="sync-readout" style="grid-template-columns:repeat(3,1fr); margin-top:0;">
          <div class="sync-item"><span>중량</span><strong>${prev.loadKg ?? '—'} → ${latest.loadKg ?? '—'} kg</strong></div>
          <div class="sync-item"><span>평균속도 변화</span><strong style="color:${Number.isFinite(dVel) ? (dVel >= 0 ? 'var(--green)' : 'var(--red)') : 'var(--muted)'}">${Number.isFinite(dVel) ? `${dVel >= 0 ? '+' : ''}${dVel.toFixed(2)} m/s` : '—'}</strong></div>
          <div class="sync-item"><span>오차율 변화</span><strong style="color:${Number.isFinite(dErr) ? (dErr <= 0 ? 'var(--green)' : 'var(--yellow)') : 'var(--muted)'}">${Number.isFinite(dErr) ? `${dErr >= 0 ? '+' : ''}${dErr.toFixed(1)}%` : '—'}</strong></div>
        </div>
      </div>
    `;
  }

  const editingId = state.editingSessionId || null;

  container.innerHTML = `
    ${summaryHeader}
    ${previewHtml}
    ${compareHtml}

    <div class="analysis-grid" style="margin-bottom:12px;">
      <div class="card"><div class="chart-box" id="trendVelBox"></div></div>
      <div class="card"><div class="chart-box" id="trendE1rmBox"></div></div>
      <div class="card"><div class="chart-box" id="trendErrBox"></div></div>
      <div class="card"><div class="chart-box" id="trendRomBox"></div></div>
    </div>

    <div class="card">
      <div class="card-header">
        <h3 class="card-title">세션 기록 목록 (${escapeHtml(getExerciseProfile(filterEx).nameKo)})</h3>
        <span class="card-meta">${filtered.length}건</span>
      </div>
      ${filtered.length === 0 ? `<div class="disclaimer-note">선택한 필터에 해당하는 기록이 없습니다.</div>` : ''}
      ${filtered.map((s) => {
        const isEditing = editingId === s.id;
        return `
          <div class="history-item">
            <div class="history-top">
              <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                <strong>${new Date(s.createdAt).toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</strong>
                <span class="badge ${s.tier === 'active' ? 'badge-green' : 'badge-gray'}">${s.tier === 'active' ? 'Active' : 'Archive'}</span>
                ${s.loadKg ? `<span class="badge badge-sky">${s.loadKg} kg</span>` : ''}
                ${s.videoName ? `<span class="badge badge-gray" title="연결된 영상 파일명">🎬 ${escapeHtml(s.videoName.slice(0, 18))}</span>` : ''}
              </div>
              <div style="display:flex; gap:4px;">
                <button class="btn btn-sm" data-edit-sess="${s.id}" type="button">${isEditing ? '닫기' : '수정'}</button>
                <button class="btn btn-sm" data-toggle-tier="${s.id}" data-next-tier="${s.tier === 'active' ? 'archive' : 'active'}" type="button">
                  ${s.tier === 'active' ? '아카이브' : '활성화'}
                </button>
                <button class="btn btn-sm btn-danger" data-del-sess="${s.id}" type="button">삭제</button>
              </div>
            </div>
            <div class="history-metrics">
              <span>반복 <strong>${s.summary?.totalReps ?? '—'}</strong></span>
              <span>평균 <strong style="color:var(--green)">${fmtVel(s.summary?.meanConcentricVel)}</strong></span>
              <span>최대 <strong>${fmtVel(s.summary?.peakConcentricVel)}</strong></span>
              <span>손실 <strong>${fmtPct(s.summary?.velocityLossPct)}</strong></span>
              <span>ROM <strong>${fmtDistCm(s.summary?.meanRomCm)}</strong></span>
              <span>오차 <strong style="color:var(--yellow)">${fmtPct(s.barpath?.errorRatePct)}</strong></span>
            </div>
            ${s.notes ? `<div style="font-size:11.5px; color:var(--text-secondary);">📝 ${escapeHtml(s.notes)}</div>` : ''}
            ${isEditing ? `
              <div class="edit-sess-form">
                <label class="inline-field">중량(kg)<input type="number" id="editLoad_${s.id}" value="${s.loadKg ?? ''}" min="0" step="2.5" style="width:76px;"/></label>
                <label class="inline-field">메모<input type="text" id="editNotes_${s.id}" value="${escapeHtml(s.notes || '')}" placeholder="컨디션/피드백" style="flex:1; min-width:120px;"/></label>
                <button class="btn btn-primary btn-sm" data-save-edit="${s.id}" type="button">저장</button>
              </div>
            ` : ''}
          </div>
        `;
      }).join('')}
    </div>
  `;

  renderTrendChartSVG(container.querySelector('#trendVelBox'), sameLoadPts, {
    label: topLoadKg !== null ? `동일 중량(${topLoadKg}kg) 평균속도` : '동일 중량 평균속도',
    unit: 'm/s',
    color: '#22c55e',
  });
  renderTrendChartSVG(container.querySelector('#trendE1rmBox'), e1rmPts, {
    label: '추정 e1RM 변화',
    unit: 'kg',
    color: '#38bdf8',
  });
  renderTrendChartSVG(container.querySelector('#trendErrBox'), errPts, {
    label: '바패스 오차율 변화',
    unit: '%',
    color: '#facc15',
  });
  renderTrendChartSVG(container.querySelector('#trendRomBox'), romPts, {
    label: 'ROM 변화',
    unit: 'cm',
    color: '#cbd5e1',
  });

  bindCommonHistoryEvents(container, state, callbacks);
  container.querySelectorAll('[data-edit-sess]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.editingSessionId = state.editingSessionId === btn.dataset.editSess ? null : btn.dataset.editSess;
      renderHistoryTab(container, state, callbacks);
    });
  });
  container.querySelectorAll('[data-save-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.saveEdit;
      const loadVal = container.querySelector(`#editLoad_${id}`)?.value;
      const notesVal = container.querySelector(`#editNotes_${id}`)?.value ?? '';
      const loadKg = loadVal !== '' && Number.isFinite(Number(loadVal)) ? Number(loadVal) : null;
      state.editingSessionId = null;
      onUpdateSession?.(id, { loadKg, notes: notesVal });
    });
  });
  container.querySelectorAll('[data-toggle-tier]').forEach((btn) => {
    btn.addEventListener('click', () => onToggleTier(btn.dataset.toggleTier, btn.dataset.nextTier));
  });
  container.querySelectorAll('[data-del-sess]').forEach((btn) => {
    btn.addEventListener('click', () => onDeleteSession(btn.dataset.delSess));
  });
}

function bindCommonHistoryEvents(container, state, callbacks) {
  const { onMemberChange, onExportBackup, onPreviewBackup, onConfirmBackupImport, onCancelBackupPreview } = callbacks;
  container.querySelector('#btnApplyMember')?.addEventListener('click', () => {
    const val = container.querySelector('#inpMemberCode').value.trim() || 'ME-01';
    onMemberChange(val);
  });
  container.querySelector('#selHistEx')?.addEventListener('change', (e) => {
    state.historyExerciseFilter = e.target.value;
    renderHistoryTab(container, state, callbacks);
  });
  container.querySelector('#selHistTier')?.addEventListener('change', (e) => {
    state.historyTierFilter = e.target.value;
    renderHistoryTab(container, state, callbacks);
  });
  container.querySelector('#btnExportBackup')?.addEventListener('click', onExportBackup);
  container.querySelector('#inpImportBackup')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) onPreviewBackup?.(file);
  });
  container.querySelector('#btnConfirmBackupImport')?.addEventListener('click', () => onConfirmBackupImport?.());
  container.querySelector('#btnCancelBackupPreview')?.addEventListener('click', () => onCancelBackupPreview?.());
}
