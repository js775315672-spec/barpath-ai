/**
 * Personal Learning & Local Data Storage Engine (IndexedDB).
 * Audit-compliant rules (E02, G01, T21, T22):
 * - Uses composite primary key `storageKey = "${memberCode}::${id}"` so Member A and Member B
 *   NEVER overwrite each other even with identical session IDs (T21).
 * - Atomic single-transaction backup import with full pre-validation, duplicate skipping,
 *   and new-ID preservation on same-member content conflicts (0 partial writes on corrupt entry).
 * - Strict LV regression quality gate: requires >= 3 distinct loads spanning >= 10kg (or >= 10%)
 *   AND >= 2 distinct calendar days; excludes demo sessions and current session (T22).
 */

import { computeMean } from './signal.js';
import { buildPersonalPoseBaseline } from './poseBaseline.js';

const DB_NAME = 'barpath_ai_db';
const DB_VERSION = 2;
const STORE_SESSIONS = 'sessions';
const STORE_PROJECTS = 'projects';
const ACTIVE_MAX_DAYS = 60;
const ACTIVE_MAX_PER_EXERCISE = 20;

let memoryFallback = null;

function makeStorageKey(memberCode, id) {
  return `${memberCode || 'ME-01'}::${id}`;
}

function hasIndexedDB() {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

function openDB() {
  return new Promise((resolve, reject) => {
    if (!hasIndexedDB()) {
      resolve(null);
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (ev) => {
      const db = req.result;
      const tx = ev.target.transaction;

      if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
        const s = db.createObjectStore(STORE_SESSIONS, { keyPath: 'storageKey' });
        s.createIndex('memberCode', 'memberCode', { unique: false });
        s.createIndex('exerciseId', 'exerciseId', { unique: false });
        s.createIndex('createdAt', 'createdAt', { unique: false });
      } else if (ev.oldVersion < 2) {
        // Migrate v1 store (keyPath 'id') -> v2 store (keyPath 'storageKey') preserving existing records
        const oldStore = tx.objectStore(STORE_SESSIONS);
        if (oldStore.keyPath !== 'storageKey') {
          const getAllReq = oldStore.getAll();
          getAllReq.onsuccess = () => {
            const migrated = (getAllReq.result || []).map((r) => ({
              ...r,
              storageKey: makeStorageKey(r.memberCode, r.id),
            }));
            db.deleteObjectStore(STORE_SESSIONS);
            const newStore = db.createObjectStore(STORE_SESSIONS, { keyPath: 'storageKey' });
            newStore.createIndex('memberCode', 'memberCode', { unique: false });
            newStore.createIndex('exerciseId', 'exerciseId', { unique: false });
            newStore.createIndex('createdAt', 'createdAt', { unique: false });
            for (const rec of migrated) newStore.put(rec);
          };
        }
      }
      if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
        db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function getMemStore() {
  if (!memoryFallback) memoryFallback = { sessions: new Map(), projects: [] };
  return memoryFallback;
}

export function _resetMemoryStoreForTest() {
  memoryFallback = { sessions: new Map(), projects: [] };
}

/**
 * Separates saving a raw workout record from qualifying it for personal learning (P0 fix).
 * Demo videos, missing load, missing calibration, low tracking rate, or unsupported lifts
 * can still be archived as raw logs (except demos) but MUST be excluded from learning profiles.
 */
export function evaluateLearningEligibility(analysis) {
  const reasons = [];
  if (!analysis) {
    return { eligible: false, reasons: ['분석 결과 없음'] };
  }
  if (analysis.isDemoVideo) {
    reasons.push('데모 영상');
  }
  const supportsLoad = Boolean(analysis.exerciseConfig?.supportsLoadRecommendation ?? true);
  const supportsMachineRel = Boolean(analysis.exerciseConfig?.supportsMachineRelativeRecommendation);
  const machineId = typeof analysis.machineId === 'string' && analysis.machineId.trim() ? analysis.machineId.trim() : null;
  if (!supportsLoad) {
    if (!supportsMachineRel || !machineId) {
      reasons.push(supportsMachineRel ? '기구 ID 미입력 (동일 기구 상대 학습 필요)' : '중량 학습 미지원 종목');
    } else if (!analysis.railAxis) {
      reasons.push('레일축(A→B) 미설정');
    }
  }
  if (!Number.isFinite(analysis.loadKg) || analysis.loadKg <= 0) {
    reasons.push('중량 미입력');
  }
  if (!analysis.calibration?.mmPerPx || analysis.calibration.mmPerPx <= 0) {
    reasons.push('거리 미보정');
  }
  if (analysis.timingQuality === 'invalid') {
    reasons.push('시간 정보 오류');
  }
  const validReps = analysis.vbt?.summary?.validReps
    ?? (analysis.vbt?.reps || []).filter((r) => !r.isIncomplete && Number.isFinite(r.meanConcentricVel) && r.meanConcentricVel > 0.02).length;
  if (validReps < 1) {
    reasons.push('유효 반복 0회');
  }
  const totalFrames = analysis.frames?.length ?? 0;
  const lostCount = analysis.lostSummary?.lostFrameCount ?? 0;
  const trackPct = totalFrames > 0 ? ((totalFrames - lostCount) / totalFrames) * 100 : 0;
  if (totalFrames > 0 && trackPct < 80) {
    reasons.push(`추적 성공률 부족 (${Math.round(trackPct)}%)`);
  }
  return { eligible: reasons.length === 0, reasons };
}

function normalizeSessionRecord(session) {
  const memberCode = String(session.memberCode || 'ME-01').trim() || 'ME-01';
  const id = String(session.id || `sess_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
  return {
    storageKey: makeStorageKey(memberCode, id),
    id,
    memberCode,
    exerciseId: String(session.exerciseId || 'deadlift'),
    machineId: session.machineId ? String(session.machineId).trim() : null,
    createdAt: session.createdAt || new Date().toISOString(),
    loadKg: Number.isFinite(session.loadKg) ? session.loadKg : null,
    tier: session.tier === 'archive' ? 'archive' : 'active',
    manualTierLock: Boolean(session.manualTierLock),
    isDemo: Boolean(session.isDemo),
    learningEligible: typeof session.learningEligible === 'boolean' ? session.learningEligible : undefined,
    learningIneligibleReasons: Array.isArray(session.learningIneligibleReasons) ? session.learningIneligibleReasons : [],
    videoName: String(session.videoName || ''),
    analysisId: session.analysisId || null,
    summary: session.summary || {},
    reps: Array.isArray(session.reps) ? session.reps : [],
    barpath: session.barpath || {},
    sticking: session.sticking || {},
    biomechanics: session.biomechanics || {},
    poseSummary: session.poseSummary || {},
    poseProfile: session.poseProfile || null,
    recommendation: session.recommendation || null,
    calibration: session.calibration || null,
    notes: String(session.notes || ''),
  };
}

export async function saveSession(session) {
  const rec = normalizeSessionRecord(session);
  const db = await openDB();
  if (!db) {
    getMemStore().sessions.set(rec.storageKey, rec);
    return rec;
  }

  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SESSIONS, 'readwrite');
    tx.objectStore(STORE_SESSIONS).put(rec);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  return rec;
}

export async function getAllSessions(memberCode = null) {
  const db = await openDB();
  let all = [];
  if (!db) {
    all = Array.from(getMemStore().sessions.values());
  } else {
    all = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_SESSIONS, 'readonly');
      const req = tx.objectStore(STORE_SESSIONS).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    db.close();
  }

  all.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return memberCode ? all.filter((s) => s.memberCode === memberCode) : all;
}

export async function deleteSession(id, memberCode = null) {
  const db = await openDB();
  if (!db) {
    const store = getMemStore().sessions;
    if (memberCode) {
      store.delete(makeStorageKey(memberCode, id));
    } else {
      for (const [k, v] of store.entries()) {
        if (v.id === id) store.delete(k);
      }
    }
    return;
  }
  const all = await getAllSessions(memberCode);
  const targets = all.filter((s) => s.id === id);
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SESSIONS, 'readwrite');
    const os = tx.objectStore(STORE_SESSIONS);
    for (const t of targets) os.delete(t.storageKey || makeStorageKey(t.memberCode, t.id));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export async function toggleSessionTier(id, nextTier, memberCode = null) {
  const sessions = await getAllSessions(memberCode);
  const target = sessions.find((s) => s.id === id);
  if (!target) return null;
  target.tier = nextTier === 'archive' ? 'archive' : 'active';
  target.manualTierLock = true;
  return saveSession(target);
}

export function applyActiveArchiveTiering(sessions, nowMs = Date.now()) {
  const cutoffMs = nowMs - ACTIVE_MAX_DAYS * 86400 * 1000;
  const counts = {};
  const sorted = [...sessions].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  return sorted.map((s) => {
    if (s.manualTierLock) return s;
    const ex = s.exerciseId || 'unknown';
    counts[ex] = (counts[ex] || 0) + 1;
    const ts = new Date(s.createdAt).getTime();
    const isActive = ts >= cutoffMs && counts[ex] <= ACTIVE_MAX_PER_EXERCISE;
    return { ...s, tier: isActive ? 'active' : 'archive' };
  });
}

function linearRegression(points) {
  if (points.length < 2) return null;
  const n = points.length;
  const mx = points.reduce((s, p) => s + p.x, 0) / n;
  const my = points.reduce((s, p) => s + p.y, 0) / n;
  let num = 0;
  let den = 0;
  for (const p of points) {
    num += (p.x - mx) * (p.y - my);
    den += (p.x - mx) ** 2;
  }
  if (den < 1e-9) return null;
  const slope = num / den;
  const intercept = my - slope * mx;
  let ssTot = 0;
  let ssRes = 0;
  for (const p of points) {
    const pred = slope * p.x + intercept;
    ssTot += (p.y - my) ** 2;
    ssRes += (p.y - pred) ** 2;
  }
  const r2 = ssTot > 1e-9 ? Math.max(0, 1 - ssRes / ssTot) : 0;
  const residualStdErr = n > 2 ? Math.sqrt(ssRes / (n - 2)) : 0;
  return { slope, intercept, r2, residualStdErr, n };
}

/**
 * Builds a personal statistical & Load-Velocity profile for a given exercise (E02, T22).
 * Excludes demo sessions, learningEligible===false sessions, and options.excludeSessionId.
 */
export function buildPersonalProfile(sessions, exerciseId, exerciseMvt = 0.15, options = {}) {
  const excludeId = options.excludeSessionId || null;
  const filterMachineId = typeof options.machineId === 'string' && options.machineId.trim()
    ? options.machineId.trim()
    : null;
  const isMachineRelative = Boolean(options.isMachineRelative);
  const cleanSessions = sessions.filter(
    (s) =>
      !s.isDemo &&
      s.learningEligible !== false &&
      (!excludeId || s.id !== excludeId) &&
      (!filterMachineId || s.machineId === filterMachineId)
  );
  const tiered = applyActiveArchiveTiering(cleanSessions).filter((s) => s.exerciseId === exerciseId);
  const active = tiered.filter((s) => s.tier === 'active');
  const archive = tiered.filter((s) => s.tier === 'archive');

  const lvPoints = active
    .filter((s) => Number.isFinite(s.loadKg) && s.loadKg > 0 && Number.isFinite(s.summary?.meanConcentricVel))
    .map((s) => ({ x: s.loadKg, y: s.summary.meanConcentricVel, date: s.createdAt }));

  // E02 / T22 quality gates
  const distinctLoads = new Set(lvPoints.map((p) => Math.round(p.x * 10) / 10));
  const distinctDays = new Set(lvPoints.map((p) => String(p.date || '').slice(0, 10)).filter(Boolean));
  const minLoad = lvPoints.length ? Math.min(...lvPoints.map((p) => p.x)) : 0;
  const maxLoad = lvPoints.length ? Math.max(...lvPoints.map((p) => p.x)) : 0;
  const loadSpan = maxLoad - minLoad;
  const sufficientSpan = loadSpan >= Math.max(10, minLoad * 0.10);

  let lvProfile = null;
  if (lvPoints.length > 0) {
    let disqualificationReason = null;
    if (distinctLoads.size < 3) {
      disqualificationReason = `서로 다른 중량 3개 이상 필요 (현재 ${distinctLoads.size}개)`;
    } else if (!sufficientSpan) {
      disqualificationReason = `중량 범위가 너무 좁습니다 (현재 범위 ${loadSpan.toFixed(1)}kg)`;
    } else if (distinctDays.size < 2) {
      disqualificationReason = `서로 다른 날짜 2일 이상 기록 필요 (현재 ${distinctDays.size}일)`;
    }

    if (!disqualificationReason) {
      const lvReg = linearRegression(lvPoints);
      if (lvReg && lvReg.slope < -0.0002) {
        const e1RM = isMachineRelative ? null : (exerciseMvt - lvReg.intercept) / lvReg.slope;
        const validExtrap = isMachineRelative || (Number.isFinite(e1RM) && e1RM >= maxLoad && e1RM <= maxLoad * 1.65);
        if (validExtrap) {
          const bandHalf = Math.max(0.02, lvReg.residualStdErr);
          const predictVelocity = (loadKg) => lvReg.slope * loadKg + lvReg.intercept;
          lvProfile = {
            ...lvReg,
            mvt: isMachineRelative ? null : exerciseMvt,
            estimatedE1RM: e1RM,
            isMachineRelative,
            predictVelocity,
            predictVelocityWithBand: (loadKg) => {
              const vel = predictVelocity(loadKg);
              return { vel, low: vel - bandHalf, high: vel + bandHalf, stdErr: lvReg.residualStdErr };
            },
            points: lvPoints,
            isQualified: true,
            disqualificationReason: null,
          };
        } else {
          lvProfile = {
            slope: null, intercept: null, r2: null, residualStdErr: null, n: lvPoints.length, mvt: isMachineRelative ? null : exerciseMvt,
            estimatedE1RM: null, isMachineRelative, predictVelocity: null, predictVelocityWithBand: null, points: lvPoints,
            isQualified: false,
            disqualificationReason: '외삽된 e1RM 범위가 비정상적으로 커서 보류했습니다.',
          };
        }
      } else {
        lvProfile = {
          slope: null, intercept: null, r2: null, residualStdErr: null, n: lvPoints.length, mvt: isMachineRelative ? null : exerciseMvt,
          estimatedE1RM: null, isMachineRelative, predictVelocity: null, predictVelocityWithBand: null, points: lvPoints,
          isQualified: false,
          disqualificationReason: '중량 증가에 따른 속도 감소 경향이 뚜렷하지 않습니다.',
        };
      }
    } else {
      lvProfile = {
        slope: null, intercept: null, r2: null, residualStdErr: null, n: lvPoints.length, mvt: isMachineRelative ? null : exerciseMvt,
        estimatedE1RM: null, isMachineRelative, predictVelocity: null, predictVelocityWithBand: null, points: lvPoints,
        isQualified: false,
        disqualificationReason,
      };
    }
  }

  const byLoad = {};
  for (const s of active) {
    if (!Number.isFinite(s.loadKg) || !Number.isFinite(s.summary?.meanConcentricVel)) continue;
    const key = String(s.loadKg);
    if (!byLoad[key]) byLoad[key] = [];
    byLoad[key].push(s.summary.meanConcentricVel);
  }
  const avgVelocityByLoad = Object.entries(byLoad)
    .map(([k, vs]) => ({ loadKg: Number(k), meanVel: computeMean(vs), count: vs.length }))
    .sort((a, b) => a.loadKg - b.loadKg);

  const roms = active.map((s) => s.summary?.meanRomCm).filter((v) => Number.isFinite(v));
  const errs = active.map((s) => s.barpath?.errorRatePct).filter((v) => Number.isFinite(v));
  const losses = active.map((s) => s.summary?.velocityLossPct).filter((v) => Number.isFinite(v));
  const sticks = active.map((s) => s.sticking?.avgStickingRomPct).filter((v) => Number.isFinite(v));

  let improvementTrend = null;
  if (avgVelocityByLoad.length > 0) {
    const topLoad = [...avgVelocityByLoad].sort((a, b) => b.count - a.count)[0];
    const sameLoad = tiered
      .filter((s) => s.loadKg === topLoad.loadKg && Number.isFinite(s.summary?.meanConcentricVel))
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    if (sameLoad.length >= 2) {
      const first = sameLoad[0].summary.meanConcentricVel;
      const last = sameLoad[sameLoad.length - 1].summary.meanConcentricVel;
      improvementTrend = {
        loadKg: topLoad.loadKg,
        firstVel: first,
        latestVel: last,
        deltaVel: last - first,
        deltaPct: first > 0 ? ((last - first) / first) * 100 : null,
      };
    }
  }

  // Compare past recommended loads against actual subsequent session execution
  const chronological = [...tiered].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  const feedbackItems = [];
  for (let i = 1; i < chronological.length; i++) {
    const prevRec = chronological[i - 1].recommendation;
    const actual = chronological[i];
    if (prevRec && Number.isFinite(prevRec.recommendedLoadKg) && Number.isFinite(actual.loadKg)) {
      feedbackItems.push({
        recommendedLoadKg: prevRec.recommendedLoadKg,
        actualLoadKg: actual.loadKg,
        followed: Math.abs(actual.loadKg - prevRec.recommendedLoadKg) <= 2.5,
        actualMeanVel: actual.summary?.meanConcentricVel ?? null,
      });
    }
  }
  const recommendationFeedback = feedbackItems.length > 0
    ? {
        totalComparisons: feedbackItems.length,
        followedCount: feedbackItems.filter((f) => f.followed).length,
        latest: feedbackItems[feedbackItems.length - 1],
      }
    : null;

  const poseBaseline = buildPersonalPoseBaseline(cleanSessions.map((s) => ({ ...s, tier: tiered.find((t) => t.id === s.id)?.tier || s.tier })), exerciseId, options);

  const e1rmHistory = chronological
    .filter((s) => Number.isFinite(s.summary?.estimatedE1RM) && s.summary.estimatedE1RM > 0)
    .map((s) => ({
      date: String(s.createdAt || '').slice(0, 10),
      e1rm: Math.round(s.summary.estimatedE1RM * 10) / 10,
      loadKg: s.loadKg ?? null,
    }));

  const stickRows = active
    .map((s) => s.sticking)
    .filter((st) => st && Number.isFinite(st.avgStickingRomPct));
  const stickKnees = stickRows.map((st) => st.avgKneeDeg).filter((v) => Number.isFinite(v));
  const stickHips = stickRows.map((st) => st.avgHipDeg).filter((v) => Number.isFinite(v));
  const stickElbows = stickRows.map((st) => st.avgElbowDeg).filter((v) => Number.isFinite(v));
  const recurringStickingJoint = stickRows.length > 0
    ? {
        sessionCount: stickRows.length,
        avgRomPct: computeMean(stickRows.map((st) => st.avgStickingRomPct)),
        avgKneeDeg: stickKnees.length > 0 ? computeMean(stickKnees) : null,
        avgHipDeg: stickHips.length > 0 ? computeMean(stickHips) : null,
        avgElbowDeg: stickElbows.length > 0 ? computeMean(stickElbows) : null,
      }
    : null;

  return {
    exerciseId,
    activeCount: active.length,
    archiveCount: archive.length,
    totalCount: tiered.length,
    lvProfile,
    avgVelocityByLoad,
    normalRomRangeCm: roms.length > 0 ? { min: Math.min(...roms), max: Math.max(...roms), mean: computeMean(roms) } : null,
    normalPathErrorPct: computeMean(errs),
    avgVelocityLossPct: computeMean(losses),
    typicalStickingRomPct: computeMean(sticks),
    improvementTrend,
    recommendationFeedback,
    poseBaseline,
    e1rmHistory,
    recurringStickingJoint,
    noteKo: '개인 학습은 신경망 재학습이 아니라 기기 내부 통계·중량-속도 프로파일을 지속적으로 갱신하는 방식입니다.',
  };
}

export function exportBackupJSON(sessions) {
  return JSON.stringify(
    {
      app: 'BARPATH AI',
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      sessions,
    },
    null,
    2
  );
}

function recordFingerprint(r) {
  return JSON.stringify({
    memberCode: r.memberCode,
    exerciseId: r.exerciseId,
    createdAt: r.createdAt,
    loadKg: r.loadKg,
    meanVel: r.summary?.meanConcentricVel ?? null,
    reps: r.summary?.totalReps ?? null,
  });
}

/**
 * Full pre-flight schema validator for backup JSON (0 partial writes on invalid data).
 */
export function validateBackupJSON(jsonText) {
  const errors = [];
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { valid: false, errors: ['JSON 파싱 오류'], sessions: [] };
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.sessions)) {
    return { valid: false, errors: ['올바른 BARPATH AI 백업 JSON 형식이 아닙니다.'], sessions: [] };
  }
  const normalized = [];
  parsed.sessions.forEach((s, i) => {
    if (!s || typeof s !== 'object') {
      errors.push(`항목 #${i + 1}: 객체가 아닙니다.`);
      return;
    }
    if (!s.id || typeof s.id !== 'string') {
      errors.push(`항목 #${i + 1}: id가 누락되었습니다.`);
      return;
    }
    if (!s.exerciseId || typeof s.exerciseId !== 'string') {
      errors.push(`항목 #${i + 1}: exerciseId가 누락되었습니다.`);
      return;
    }
    if (s.createdAt && Number.isNaN(new Date(s.createdAt).getTime())) {
      errors.push(`항목 #${i + 1}: 유효하지 않은 날짜(${s.createdAt})`);
      return;
    }
    if (s.loadKg !== null && s.loadKg !== undefined && (typeof s.loadKg !== 'number' || !Number.isFinite(s.loadKg) || s.loadKg < 0)) {
      errors.push(`항목 #${i + 1}: 유효하지 않은 중량(${s.loadKg})`);
      return;
    }
    normalized.push(normalizeSessionRecord(s));
  });

  return { valid: errors.length === 0, errors, sessions: normalized };
}

/**
 * Computes dry-run preview of backup import against existing stored sessions.
 */
export function analyzeBackupImport(jsonText, existingSessions = []) {
  const check = validateBackupJSON(jsonText);
  if (!check.valid) {
    return { valid: false, errors: check.errors, summary: null, plannedRecords: [] };
  }
  const existingByKey = new Map();
  const existingById = new Map();
  for (const ex of existingSessions) {
    const k = ex.storageKey || makeStorageKey(ex.memberCode, ex.id);
    existingByKey.set(k, ex);
    if (!existingById.has(ex.id)) existingById.set(ex.id, []);
    existingById.get(ex.id).push(ex);
  }

  let newCount = 0;
  let duplicateCount = 0;
  let sameMemberConflictCount = 0;
  let crossMemberCollisionCount = 0;
  const plannedRecords = [];

  for (const rec of check.sessions) {
    const existing = existingByKey.get(rec.storageKey);
    if (existing) {
      if (recordFingerprint(existing) === recordFingerprint(rec)) {
        duplicateCount++;
      } else {
        // Same member, same ID, different content => preserve under new ID
        sameMemberConflictCount++;
        const newId = `${rec.id}_imp_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
        plannedRecords.push({
          ...rec,
          id: newId,
          storageKey: makeStorageKey(rec.memberCode, newId),
        });
      }
      continue;
    }
    const idMatches = existingById.get(rec.id) || [];
    if (idMatches.some((m) => m.memberCode !== rec.memberCode)) {
      crossMemberCollisionCount++;
    }
    newCount++;
    plannedRecords.push(rec);
  }

  return {
    valid: true,
    errors: [],
    summary: { newCount, duplicateCount, sameMemberConflictCount, crossMemberCollisionCount },
    plannedRecords,
  };
}

/**
 * Atomic single-transaction backup import (G01, T21).
 * Throws on ANY validation error with 0 partial writes.
 */
export async function importBackupJSON(jsonText) {
  const existing = await getAllSessions();
  const plan = analyzeBackupImport(jsonText, existing);
  if (!plan.valid) {
    throw new Error(`백업 검증 실패: ${plan.errors.slice(0, 3).join(' / ')}`);
  }
  if (plan.plannedRecords.length === 0) {
    return 0;
  }

  const db = await openDB();
  if (!db) {
    const store = getMemStore().sessions;
    for (const rec of plan.plannedRecords) {
      store.set(rec.storageKey, rec);
    }
    return plan.plannedRecords.length;
  }

  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SESSIONS, 'readwrite');
    const os = tx.objectStore(STORE_SESSIONS);
    for (const rec of plan.plannedRecords) {
      os.put(rec);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('트랜잭션 취소됨'));
  });
  db.close();
  return plan.plannedRecords.length;
}
