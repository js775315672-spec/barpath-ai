/**
 * Next-Set Weight & Repetition Recommendation Engine (V6.1 Audit-Hardened).
 *
 * Strict P0-01 safety & eligibility gating:
 * - Cross-validates tracking rate against BOTH analysis.frames AND lostSummary.
 * - Hard-blocks recommendations whenever trackingSuccessPct < 80% or verified valid reps < 2.
 * - Cross-validates each rep's frame coverage & confidence directly against analysis.frames.
 * - Missing timingQuality defaults to 'unknown' (never 'exact'); 'invalid' blocks, 'unknown'/'approximate' blocks increase.
 * - Never fabricates formScore = 95 when 0 form factors were measured (returns null / '평가 불가').
 * - Never treats missing ROM or missing sticking data as normal/zero.
 * - Preserves exact loadKg on 'maintain' (no accidental rounding up/down) and keeps headline reps synced with active goal.
 * - Supports machine-specific RELATIVE plate-load recommendations for hack_squat / leg_press when machineId & railAxis are set,
 *   keeping free-weight MVT / e1RM strictly withheld for machines.
 */

import { roundToStep } from '../utils/format.js';

function blockedResult(action, actionLabelKo, primaryReasonKo, reasons, warnings = [], extra = {}) {
  return {
    action,
    actionLabelKo,
    recommendationMode: extra.recommendationMode || null,
    machineId: extra.machineId || null,
    currentLoadKg: null,
    recommendedLoadKg: null,
    deltaKg: null,
    recommendedRepsRange: null,
    summaryKo: primaryReasonKo,
    primaryReasonKo,
    reasons: reasons.length ? reasons : [primaryReasonKo],
    warnings,
    fatigueScore: null,
    formScore: null,
    factorScores: extra.factorScores || {},
    reliabilityTier: 'low',
    reliabilityLabelKo: '신뢰도 부족',
    reliabilityReasons: reasons.length ? reasons : [primaryReasonKo],
    isVerifiedNote: '참고용 통계 알고리즘 기반 제안 (실제 코칭·임상 검증을 대체하지 않음)',
  };
}

function verifyRepAgainstFrames(rep, frames) {
  if (!rep || rep.isIncomplete) return false;
  if (!Number.isFinite(rep.meanConcentricVel) || rep.meanConcentricVel <= 0.02) return false;
  if (Number.isFinite(rep.concentricCoverageRatio) && rep.concentricCoverageRatio < 0.75) return false;
  if (Number.isFinite(rep.meanConcentricConf) && rep.meanConcentricConf < 0.72) return false;

  if (Array.isArray(frames) && frames.length > 0) {
    const rawStart = Number.isFinite(rep.concentricStartFrame) ? rep.concentricStartFrame : rep.startFrame;
    const rawEnd = Number.isFinite(rep.concentricEndFrame) ? rep.concentricEndFrame : rep.endFrame;
    if (Number.isFinite(rawStart) && Number.isFinite(rawEnd) && rawEnd >= rawStart) {
      const s = Math.max(0, Math.floor(rawStart));
      const e = Math.min(frames.length - 1, Math.floor(rawEnd));
      if (e >= s) {
        let tracked = 0;
        let span = 0;
        let confSum = 0;
        let confCount = 0;
        for (let i = s; i <= e; i++) {
          span++;
          const f = frames[i];
          if (f && f.tracked === true) {
            tracked++;
            if (Number.isFinite(f.confidence)) {
              confSum += f.confidence;
              confCount++;
            }
          }
        }
        if (span > 0 && tracked / span < 0.75) return false;
        if (confCount > 0 && confSum / confCount < 0.72) return false;
      }
    }
  }
  return true;
}

export function recommendNextSet(analysis, personalProfile, exerciseConfig, subjective = null) {
  const vbt = analysis?.vbt?.summary || {};
  const reps = Array.isArray(analysis?.vbt?.reps) ? analysis.vbt.reps : [];
  const frames = Array.isArray(analysis?.frames) ? analysis.frames : null;
  const bp = analysis?.barpath?.overall || {};
  const stick = analysis?.sticking?.summary || {};
  const bio = Array.isArray(analysis?.biomechanics?.byRep) ? analysis.biomechanics.byRep : [];
  const poseValidCount = analysis?.poseSummary?.poseValidCount ?? 0;
  const poseAttemptedCount = analysis?.poseSummary?.poseAttemptedCount ?? 0;
  const reportedLostCount = Number.isFinite(analysis?.lostSummary?.lostFrameCount) ? analysis.lostSummary.lostFrameCount : 0;

  // Cross-validate tracking success rate directly against frames when present
  let totalFrames = 0;
  let lostCount = reportedLostCount;
  let trackingSuccessPct = null;
  let meanTrackedConf = null;
  let lowConfRatio = null;
  if (frames && frames.length > 0) {
    totalFrames = frames.length;
    const actualTrackedFrames = frames.filter((f) => f && f.tracked === true);
    lostCount = Math.max(reportedLostCount, totalFrames - actualTrackedFrames.length);
    trackingSuccessPct = ((totalFrames - lostCount) / totalFrames) * 100;

    let confSum = 0;
    let confCount = 0;
    let lowConfCount = 0;
    for (const f of actualTrackedFrames) {
      if (Number.isFinite(f.confidence)) {
        confSum += f.confidence;
        confCount++;
        if (f.confidence < 0.65) lowConfCount++;
      }
    }
    if (confCount > 0) {
      meanTrackedConf = confSum / confCount;
      lowConfRatio = lowConfCount / confCount;
    }
  } else if (Number.isFinite(analysis?.trackingSuccessPct)) {
    trackingSuccessPct = Math.max(0, Math.min(100, analysis.trackingSuccessPct));
  }

  const isDemo = Boolean(analysis?.isDemoVideo);
  const supportsLoad = Boolean(exerciseConfig?.supportsLoadRecommendation ?? true);
  const supportsMachineRel = Boolean(exerciseConfig?.supportsMachineRelativeRecommendation);
  const machineId = typeof analysis?.machineId === 'string' && analysis.machineId.trim()
    ? analysis.machineId.trim()
    : null;
  const isMachineRelative = !supportsLoad && supportsMachineRel && Boolean(machineId);

  const loadKg = Number.isFinite(analysis?.loadKg) && analysis.loadKg > 0 ? analysis.loadKg : null;
  const calibrated = Boolean(analysis?.calibration?.mmPerPx > 0);
  // Missing timingQuality MUST NOT default to 'exact' (P0-01)
  const timingQuality = analysis?.timingQuality ?? 'unknown';

  const verifiedValidReps = reps.filter((r) => verifyRepAgainstFrames(r, frames));
  const rawValidCount = reps.filter((r) => !r.isIncomplete && Number.isFinite(r.meanConcentricVel) && r.meanConcentricVel > 0.02).length;
  const rejectedByCrossCheck = Math.max(0, rawValidCount - verifiedValidReps.length);

  // Recompute safe velocity summary cross-checked against verified reps when cross-check dropped reps
  let meanVel = Number.isFinite(vbt.meanConcentricVel) ? vbt.meanConcentricVel : null;
  let peakVel = Number.isFinite(vbt.peakConcentricVel) ? vbt.peakConcentricVel : null;
  let refVel = Number.isFinite(vbt.refVel) ? vbt.refVel : null;
  let velLoss = Number.isFinite(vbt.velocityLossPct) ? vbt.velocityLossPct : null;
  if (rejectedByCrossCheck > 0 && verifiedValidReps.length >= 2) {
    const vels = verifiedValidReps.map((r) => r.meanConcentricVel);
    meanVel = vels.reduce((a, b) => a + b, 0) / vels.length;
    refVel = Math.max(...vels);
    velLoss = refVel > 0 ? Math.max(0, ((refVel - vels[vels.length - 1]) / refVel) * 100) : null;
  }

  const warnings = [];
  const missingReasons = [];

  // 1. Unsupported cases
  if (isDemo) {
    return blockedResult(
      'unsupported',
      '중량 추천 미지원',
      '테스트용 가상 데모 영상에서는 중량 추천을 제공하지 않습니다.',
      ['실제 촬영 영상과 거리 보정, 본인 중량 입력 후 확인하세요.'],
      ['데모 영상은 개인 학습 통계에서도 분리됩니다.']
    );
  }
  if (!supportsLoad && !isMachineRelative) {
    const label = exerciseConfig?.nameKo || '선택 종목';
    if (supportsMachineRel) {
      return blockedResult(
        'unsupported',
        '중량 추천 미지원 (기구 ID 필요)',
        `${label}은(는) 기구 저항 특성상 자유중량 추천이 제한됩니다. 기구 ID(예: HS-01)를 입력하면 동일 기구 기준 원판 중량 상대 추천을 사용할 수 있습니다.`,
        ['동일 기구에서 원판 중량·레일 속도·RIR을 축적해 상대적인 중량 조절을 지원합니다.']
      );
    }
    return blockedResult(
      'unsupported',
      '중량 추천 미지원',
      `${label}은(는) 기구 저항·종목 특성상 중량 추천을 지원하지 않습니다.`,
      ['이동거리·속도·관절각 변화 등 관찰된 수행 지표만 확인하세요.']
    );
  }

  // Compute expected velocity early so single-rep heavy sets with personal LVP qualify
  const exactLoadEntry = loadKg !== null
    ? personalProfile?.avgVelocityByLoad?.find((e) => Math.abs(e.loadKg - loadKg) < 0.01)
    : null;
  const expectedVel = exactLoadEntry?.meanVel ?? (
    loadKg !== null && personalProfile?.lvProfile?.isQualified && personalProfile.lvProfile.predictVelocity
      ? personalProfile.lvProfile.predictVelocity(loadKg)
      : null
  );
  const singleRepMode = verifiedValidReps.length === 1 && (
    Number(subjective?.targetReps) === 1 ||
    subjective?.singleRepSet === true ||
    expectedVel !== null
  );
  if (singleRepMode) {
    velLoss = null; // NEVER invent 0% velocity loss on a single rep
    if (meanVel === null && Number.isFinite(verifiedValidReps[0]?.meanConcentricVel)) {
      meanVel = verifiedValidReps[0].meanConcentricVel;
    }
  }

  // 2. Strict P0-01 eligibility gates
  if (isMachineRelative && !analysis?.railAxis) {
    missingReasons.push('머신 레일축(A→B)이 확인되지 않아 레일 방향 속도 기반 추천을 보류합니다.');
  }
  if (!calibrated) {
    missingReasons.push('거리 보정이 완료되지 않아 실제 속도(m/s)를 측정할 수 없습니다.');
    warnings.push('원판 지름 또는 두 지점 거리 보정을 먼저 완료하세요.');
  }
  if (!loadKg) {
    missingReasons.push('사용 중량(kg)이 입력되지 않았습니다.');
    warnings.push('상단 중량(kg) 칸에 실제 사용 중량을 입력하세요.');
  }
  if (timingQuality === 'invalid') {
    missingReasons.push('영상 시각 정보가 유효하지 않아 속도 기반 추천을 보류합니다.');
  }
  if (trackingSuccessPct !== null && trackingSuccessPct < 80) {
    missingReasons.push(`추적 성공률 부족 (${trackingSuccessPct.toFixed(0)}% < 80%)으로 중량 추천을 차단했습니다.`);
    warnings.push('원판 중심을 다시 지정하거나 정밀 분석으로 재추적하세요.');
  }
  if (meanTrackedConf !== null && meanTrackedConf < 0.78) {
    missingReasons.push(`평균 추적 신뢰도 부족 (${(meanTrackedConf * 100).toFixed(0)}% < 78%)으로 중량 추천을 차단했습니다.`);
    warnings.push('원판 중심을 다시 지정하거나 정밀 분석으로 재추적하세요.');
  } else if (lowConfRatio !== null && lowConfRatio > 0.20) {
    missingReasons.push(`저신뢰 추적 프레임 비율 과다 (${Math.round(lowConfRatio * 100)}% > 20%)으로 중량 추천을 차단했습니다.`);
    warnings.push('가림·회전이 적은 위치로 추적점을 재지정하세요.');
  }
  if (verifiedValidReps.length === 0) {
    const msg = lostCount > 0
      ? `추적 손실(${lostCount}프레임) 또는 불완전 구간으로 검증된 유효 반복이 0회입니다.`
      : '유효하게 완료된 상승 반복이 0회입니다.';
    missingReasons.push(msg);
  } else if (verifiedValidReps.length < 2 && !singleRepMode) {
    const suffix = rejectedByCrossCheck > 0 ? ` (원본 프레임 교차 검증으로 ${rejectedByCrossCheck}회 제외됨)` : '';
    missingReasons.push(`속도손실률 비교에는 검증된 유효 반복이 최소 2회 이상 필요합니다 (현재 ${verifiedValidReps.length}회)${suffix}. 단일 고중량 반복은 목표 반복 1회 입력 또는 개인 LVP 구축 시 판정합니다.`);
  }
  if (calibrated && !singleRepMode && verifiedValidReps.length >= 2 && (meanVel === null || refVel === null || velLoss === null)) {
    missingReasons.push('평균·기준 속도 또는 속도손실률 값이 충분하지 않습니다.');
  }
  if (calibrated && singleRepMode && meanVel === null) {
    missingReasons.push('단일 반복의 평균 상승속도를 측정할 수 없습니다.');
  }

  if (missingReasons.length > 0) {
    return blockedResult('insufficient', '추천 보류', missingReasons[0], missingReasons, warnings, {
      recommendationMode: isMachineRelative ? 'machine_relative' : 'free_weight',
      machineId,
      factorScores: { trackingSuccessPct, meanTrackedConf, verifiedValidReps: verifiedValidReps.length, rejectedByCrossCheck },
    });
  }

  // 3. Evaluate reliability tier (VBT-first: valid barbell tracking stands on its own without Pose AI)
  const reliabilityReasons = [];
  const hasQualifiedLV = Boolean(personalProfile?.lvProfile?.isQualified);
  const activeCount = personalProfile?.activeCount ?? 0;
  let relScore = 100;

  if (timingQuality === 'unknown' || timingQuality === 'approximate') {
    relScore -= 15;
    const tMsg = timingQuality === 'unknown' ? '영상 시간축 품질 정보가 누락되어 보수적으로 해석합니다.' : '근사 시간축(중복/지연 프레임) 영상으로 보수적으로 해석합니다.';
    reliabilityReasons.push(tMsg);
    warnings.push(tMsg);
  }
  if (rejectedByCrossCheck > 0) {
    relScore -= 15;
    reliabilityReasons.push(`프레임 교차 검증에서 추적 불량 반복 ${rejectedByCrossCheck}회가 제외되었습니다.`);
  }
  if (singleRepMode) {
    relScore -= 10;
    reliabilityReasons.push('단일 고중량 반복 기반 판정(속도손실률 미산출)');
  } else if (verifiedValidReps.length < 3) {
    relScore -= 25;
    reliabilityReasons.push(`유효 반복 ${verifiedValidReps.length}회로 표본이 적어 속도손실 변동성이 큽니다.`);
  }
  if (trackingSuccessPct !== null && trackingSuccessPct < 92) {
    relScore -= 25;
    reliabilityReasons.push(`추적 성공률 ${trackingSuccessPct.toFixed(0)}%로 손실 구간이 포함되어 있습니다.`);
  }
  if (poseValidCount === 0) {
    relScore -= 10;
    reliabilityReasons.push('관절 AI 유효 관측이 없어 VBT(바벨 속도·궤적) 단독 기준으로 판정했습니다.');
  } else if (poseAttemptedCount > 0 && poseValidCount / poseAttemptedCount < 0.7) {
    relScore -= 6;
    reliabilityReasons.push(`관절 AI 인식률 ${Math.round((poseValidCount / poseAttemptedCount) * 100)}%로 일부 자세 추정 누락이 있습니다.`);
  }
  if (isMachineRelative) {
    if (activeCount < 2) {
      relScore -= 22;
      reliabilityReasons.push(`기구(${machineId}) 동일 기구 기록 부족(Active ${activeCount}건) — 2건 이상 축적 시 증량 판정 활성화`);
    }
  } else if (!hasQualifiedLV) {
    relScore -= 18;
    reliabilityReasons.push(`개인 중량-속도 프로파일 기준이 미충족 상태(Active ${activeCount}건)입니다.`);
  }

  const reliabilityTier = relScore >= 75 ? 'high' : relScore >= 50 ? 'moderate' : 'low';
  const reliabilityLabelKo =
    reliabilityTier === 'high' ? '신뢰도 양호' :
    reliabilityTier === 'moderate' ? '신뢰도 보통 (참고)' :
    '신뢰도 낮음 (보수적 해석)';

  // 4. Compute transparent multi-factor recommendation (never invent missing scores!)
  const reasons = [];
  const pathErr = Number.isFinite(bp.errorRatePct) ? bp.errorRatePct : null;
  const maxDevCm = Number.isFinite(bp.maxHorizontalDevCm) ? bp.maxHorizontalDevCm : null;
  const hasStickingData = Boolean(analysis?.sticking && (Array.isArray(analysis.sticking.byRep) || analysis.sticking.summary));
  const grindVel = hasStickingData && Number.isFinite(stick.avgGrindingVelMs) ? stick.avgGrindingVelMs : null;
  const grindSec = hasStickingData && Number.isFinite(stick.totalGrindingSec) ? stick.totalGrindingSec : null;

  const validRoms = verifiedValidReps.map((r) => r.romCm).filter((v) => Number.isFinite(v) && v > 0);
  const romDropPct = validRoms.length >= 2 && validRoms[0] > 0
    ? Math.max(0, ((validRoms[0] - validRoms[validRoms.length - 1]) / validRoms[0]) * 100)
    : null;

  const hipArms = bio.map((b) => b?.maxHipMomentArmCm).filter((v) => Number.isFinite(v));
  const armIncreaseCm = hipArms.length >= 2 ? hipArms[hipArms.length - 1] - hipArms[0] : null;
  const trunks = bio.map((b) => b?.maxTrunkLeanDeg).filter((v) => Number.isFinite(v));
  const trunkDriftDeg = trunks.length >= 2 ? trunks[trunks.length - 1] - trunks[0] : null;

  const rpe = Number.isFinite(subjective?.rpe) ? subjective.rpe : null;
  const rir = Number.isFinite(subjective?.rir) ? subjective.rir : null;
  const condition = subjective?.condition || null;

  const velVsBaseline = meanVel !== null && expectedVel !== null && expectedVel > 0
    ? ((meanVel - expectedVel) / expectedVel) * 100
    : null;
  const mvt = Number.isFinite(exerciseConfig?.mvt) ? exerciseConfig.mvt : 0.18;
  const velAboveMvt = meanVel !== null ? meanVel - mvt : null;

  // Fatigue score (0-100)
  let fatigueScore = 20;
  if (singleRepMode) {
    if (velAboveMvt !== null && velAboveMvt <= 0.03) fatigueScore += 62;
    else if (velAboveMvt !== null && velAboveMvt <= 0.08) fatigueScore += 44;
    else if (velAboveMvt !== null && velAboveMvt <= 0.16) fatigueScore += 24;
    else if (velVsBaseline !== null && velVsBaseline <= -12) fatigueScore += 36;
  } else if (velLoss !== null) {
    if (velLoss >= 35) fatigueScore += 60;
    else if (velLoss >= 25) fatigueScore += 42;
    else if (velLoss >= 18) fatigueScore += 25;
    else if (velLoss >= 10) fatigueScore += 12;
  }

  if (grindVel !== null && grindVel < 0.22) fatigueScore += 20;
  else if (grindSec !== null && grindSec >= 0.8) fatigueScore += 12;
  if (rpe !== null && rpe >= 9) fatigueScore += 15;
  else if (rpe !== null && rpe >= 8) fatigueScore += 8;
  if (rir !== null && rir <= 1) fatigueScore += 10;
  if (condition === 'fatigued') fatigueScore += 10;
  else if (condition === 'good') fatigueScore -= 6;
  fatigueScore = Math.max(0, Math.min(100, fatigueScore));

  // Form score: ONLY computed if >= 1 form factor was genuinely measured (NEVER fabricate 95!)
  const isBench = exerciseConfig?.id === 'bench';
  const baseErr = personalProfile?.normalPathErrorPct;
  const benchCurveScore = Number.isFinite(analysis?.barpath?.personalCurveConsistencyScore)
    ? analysis.barpath.personalCurveConsistencyScore
    : (Number.isFinite(analysis?.barpath?.consistencyScore) ? analysis.barpath.consistencyScore : null);

  let measuredFormFactors = 0;
  let formScore = 95;
  if (isBench && benchCurveScore !== null) {
    measuredFormFactors++;
    if (benchCurveScore < 60) formScore -= 20;
    else if (benchCurveScore < 75) formScore -= 10;
  } else if (!isBench && pathErr !== null) {
    measuredFormFactors++;
    const errRef = baseErr !== null && baseErr !== undefined ? baseErr : 3.5;
    if (pathErr > errRef + 2.0) formScore -= 28;
    else if (pathErr > errRef + 1.0) formScore -= 15;
    else if (pathErr > 5.0) formScore -= 18;
  }
  if (romDropPct !== null) {
    measuredFormFactors++;
    if (romDropPct > 10) formScore -= 18;
    else if (romDropPct > 6) formScore -= 8;
  }
  if (poseValidCount > 0 && (armIncreaseCm !== null || trunkDriftDeg !== null)) {
    measuredFormFactors++;
    if (armIncreaseCm !== null && armIncreaseCm > 4.0) formScore -= 15;
    if (trunkDriftDeg !== null && trunkDriftDeg > 7.0) formScore -= 15;
  } else if (poseValidCount === 0) {
    warnings.push('관절 AI 유효 관측이 없어 관절 자세·레버리지 변화는 평가하지 않았습니다.');
  }

  if (measuredFormFactors === 0) {
    formScore = null;
    warnings.push('바패스·ROM·관절 데이터가 없어 자세 일관성 점수를 산출할 수 없습니다(평가 불가).');
  } else {
    formScore = Math.max(0, Math.min(100, formScore));
  }

  // Narrative reasons
  if (isMachineRelative) {
    reasons.push(`기구 ID [${machineId}] 동일 기구 원판 중량 상대 추천 (실제 저항·자유중량 e1RM 미사용)`);
  }
  reasons.push(`검증 반복 ${verifiedValidReps.length}회 · 평균 상승속도 ${meanVel.toFixed(2)} m/s${peakVel !== null ? ` · 최대 ${peakVel.toFixed(2)} m/s` : ''}`);
  if (singleRepMode) {
    reasons.push(`단일 고중량 반복 분석: 속도손실 미산출, 개인 기준 속도·MVT(${mvt.toFixed(2)} m/s) 여유(+${Math.max(0, velAboveMvt ?? 0).toFixed(2)} m/s)·스티킹 기반 판정`);
  } else {
    reasons.push(`속도손실률 ${velLoss.toFixed(1)}% (최고 유효 반복 대비)`);
  }
  if (grindVel !== null) {
    reasons.push(`그라인딩 평균 속도 ${grindVel.toFixed(2)} m/s (최장 연속 ${(grindSec ?? 0).toFixed(2)}s)`);
  } else if (!hasStickingData) {
    reasons.push('스티킹 분석 데이터 미제공');
  }
  if (pathErr !== null && !isBench) {
    reasons.push(`바패스 오차율 ${pathErr.toFixed(1)}%${maxDevCm !== null ? ` · 최대 수평편차 ${maxDevCm.toFixed(1)} cm` : ''}`);
  }
  if (romDropPct !== null && romDropPct >= 5) {
    reasons.push(`후반 반복 ROM ${romDropPct.toFixed(1)}% 감소 감지`);
  }
  if (poseValidCount > 0 && armIncreaseCm !== null && armIncreaseCm >= 2.5) {
    reasons.push(`후반 반복 고관절 모멘트암 +${armIncreaseCm.toFixed(1)} cm 증가 (참고)`);
  }
  if (poseValidCount > 0 && trunkDriftDeg !== null && trunkDriftDeg >= 5) {
    reasons.push(`후반 반복 몸통 기울기 변화 +${trunkDriftDeg.toFixed(1)}°`);
  }
  if (velVsBaseline !== null) {
    reasons.push(`개인 기준 대비 속도 ${velVsBaseline >= 0 ? '+' : ''}${velVsBaseline.toFixed(1)}%`);
  }
  if (rpe !== null) reasons.push(`주관적 강도 RPE ${rpe}`);
  if (rir !== null) reasons.push(`여유 반복 RIR ${rir}`);
  if (condition) {
    const condLabel = condition === 'good' ? '좋음' : condition === 'fatigued' ? '피로' : '보통';
    reasons.push(`컨디션 입력: ${condLabel}`);
  }

  const severeGrind = grindVel !== null && grindVel < 0.18;
  const highSubjectiveFatigue = (rpe !== null && rpe >= 9.5) || (rir !== null && rir === 0);
  const plateStep = [1.25, 2.5, 5].includes(Number(subjective?.plateStepKg)) ? Number(subjective.plateStepKg) : 2.5;
  const targetReps = Number.isFinite(subjective?.targetReps) && subjective.targetReps > 0 ? Math.round(subjective.targetReps) : null;
  const goal = ['strength', 'hypertrophy', 'fatigue'].includes(subjective?.goal) ? subjective.goal : 'hypertrophy';
  const restSec = Number.isFinite(subjective?.restSec) && subjective.restSec >= 0 ? Math.round(subjective.restSec) : null;

  const firstRepVel = Number.isFinite(vbt.firstRepMeanVel) ? vbt.firstRepMeanVel : (verifiedValidReps[0]?.meanConcentricVel ?? null);
  const lastRepVel = Number.isFinite(vbt.lastRepMeanVel) ? vbt.lastRepMeanVel : (verifiedValidReps[verifiedValidReps.length - 1]?.meanConcentricVel ?? null);
  const romRetentionPct = Number.isFinite(vbt.romRetentionPct)
    ? vbt.romRetentionPct
    : (romDropPct !== null ? Math.max(0, 100 - romDropPct) : null);
  const stickingMinVelMs = hasStickingData && Number.isFinite(stick.avgStickingMinVelMs) ? stick.avgStickingMinVelMs : null;
  const stickingDurSec = hasStickingData && Number.isFinite(stick.avgStickingDurationSec) ? stick.avgStickingDurationSec : null;

  if (firstRepVel !== null && lastRepVel !== null && verifiedValidReps.length >= 2) {
    const romTxt = romRetentionPct !== null ? `ROM 유지율 ${romRetentionPct.toFixed(0)}%` : 'ROM 유지율 미측정';
    reasons.push(`첫 반복 ${firstRepVel.toFixed(2)} m/s → 마지막 반복 ${lastRepVel.toFixed(2)} m/s (${romTxt})`);
  }
  if (stickingMinVelMs !== null) {
    reasons.push(`스티킹 구간 최저 ${stickingMinVelMs.toFixed(2)} m/s (평균 지속 ${(stickingDurSec ?? 0).toFixed(2)}초)`);
  }
  if (restSec !== null) {
    reasons.push(`휴식시간 ${restSec}초 입력${restSec < 120 ? ' (짧은 휴식으로 속도 회복 저하 가능)' : ''}`);
  }
  if (targetReps !== null) {
    reasons.push(`목표 반복수 ${targetReps}회 대비 완료 ${verifiedValidReps.length}회`);
  }

  let action = 'maintain';
  let actionLabelKo = '유지 권장';
  let deltaKg = 0;
  let summaryKo = '';

  const lowRecovery = !singleRepMode && restSec !== null && restSec < 120 && velLoss >= 18;
  const highStickingDur = stickingDurSec !== null && stickingDurSec >= 0.55;
  const missedTarget = targetReps !== null && verifiedValidReps.length < targetReps;
  const lowForm = formScore !== null && formScore < 65;
  const veryLowForm = formScore !== null && formScore < 60;
  const goodForm = formScore !== null && formScore >= 82;

  const machineIncreaseOk = !isMachineRelative || activeCount >= 2;
  const freeWeightVelOk = isMachineRelative
    ? (velVsBaseline === null || velVsBaseline >= -2)
    : meanVel >= mvt + 0.18;

  const stopCondition = singleRepMode
    ? ((velAboveMvt !== null && velAboveMvt <= 0.03) || (rpe !== null && rpe >= 9.5) || (rir !== null && rir === 0) || fatigueScore >= 80)
    : ((velLoss >= 35 && (severeGrind || veryLowForm)) || (velLoss >= 30 && highSubjectiveFatigue));

  const decreaseCondition = singleRepMode
    ? ((velAboveMvt !== null && velAboveMvt <= 0.07) || (velVsBaseline !== null && velVsBaseline <= -12) || fatigueScore >= 65 || lowForm || highStickingDur)
    : (
        velLoss >= 25 ||
        lowForm ||
        highStickingDur ||
        lowRecovery ||
        missedTarget ||
        (severeGrind && verifiedValidReps.length >= 2) ||
        (condition === 'fatigued' && velLoss >= 20)
      );

  const increaseCondition = singleRepMode
    ? (
        ((velVsBaseline !== null && velVsBaseline >= 8) || (expectedVel === null && velAboveMvt !== null && velAboveMvt >= 0.24 && (rir === null || rir >= 2))) &&
        reliabilityTier !== 'low' &&
        timingQuality === 'exact' &&
        goal !== 'fatigue' &&
        formScore !== null && formScore >= 75 &&
        machineIncreaseOk &&
        !severeGrind &&
        !highStickingDur &&
        condition !== 'fatigued' &&
        (rpe === null || rpe <= 8)
      )
    : (
        reliabilityTier !== 'low' &&
        timingQuality === 'exact' &&
        goal !== 'fatigue' &&
        goodForm &&
        machineIncreaseOk &&
        velLoss < 15 &&
        !severeGrind &&
        !highStickingDur &&
        condition !== 'fatigued' &&
        (rpe === null || rpe <= 8) &&
        (velVsBaseline === null || velVsBaseline >= -2) &&
        freeWeightVelOk
      );

  if (stopCondition) {
    action = 'stop';
    actionLabelKo = '세트 종료 권장';
    summaryKo = singleRepMode
      ? '단일 반복 속도가 MVT에 근접했거나 주관적 피로가 높아 추가 세트 중단·휴식을 권장합니다.'
      : '속도손실과 그라인딩·일관성(또는 주관 피로) 저하가 동시에 감지되어 휴식 또는 세트 종료를 권장합니다.';
    return {
      action,
      actionLabelKo,
      recommendationMode: isMachineRelative ? 'machine_relative' : 'free_weight',
      singleRepMode,
      vbtOnly: poseValidCount === 0,
      machineId,
      currentLoadKg: loadKg,
      recommendedLoadKg: null,
      deltaKg: null,
      recommendedRepsRange: null,
      expectedVelRange: null,
      alternatives: null,
      plateStepKg: plateStep,
      goal,
      summaryKo,
      primaryReasonKo: summaryKo,
      reasons,
      warnings,
      fatigueScore: Math.round(fatigueScore),
      formScore: formScore !== null ? Math.round(formScore) : null,
      reliabilityTier,
      reliabilityLabelKo,
      reliabilityReasons,
      factorScores: {
        meanConcentricVel: meanVel,
        firstRepVel,
        lastRepVel,
        peakConcentricVel: peakVel,
        velocityLossPct: velLoss,
        romRetentionPct,
        stickingMinVelMs,
        stickingDurSec,
        grindingVelMs: grindVel,
        grindingDurationSec: grindSec,
        pathErrorRatePct: pathErr,
        maxHorizontalDevCm: maxDevCm,
        hipMomentArmIncreaseCm: armIncreaseCm,
        romDropPct,
        trunkDriftDeg,
        velVsBaselinePct: velVsBaseline,
        trackingSuccessPct,
      },
      isVerifiedNote: isMachineRelative
        ? `기구 [${machineId}] 원판 중량 상대 추천 (실제 저항·자유중량 e1RM과 별개)`
        : '참고용 통계 기반 추천 (유효 반복 2회만으로 정밀 개인화·e1RM 신뢰성이 확정되지는 않습니다)',
    };
  } else if (decreaseCondition) {
    action = 'decrease';
    actionLabelKo = '감량 권장';
    const pct = (!singleRepMode && velLoss >= 30) || (formScore !== null && formScore < 55) || highStickingDur ? 0.05 : 0.032;
    deltaKg = -Math.max(plateStep, Math.abs(roundToStep(loadKg * pct, plateStep)));
    summaryKo = singleRepMode
      ? '단일 반복 속도가 개인 기준 대비 낮거나 MVT 여유가 부족해 소폭 감량을 권장합니다.'
      : '후반 반복 속도 저하·스티킹 지속·피로 요인이 감지되어 소폭 감량을 권장합니다.';
  } else if (increaseCondition) {
    action = 'increase';
    actionLabelKo = '증량 가능';
    deltaKg = loadKg >= 120 ? Math.max(plateStep, roundToStep(loadKg * 0.025, plateStep)) : plateStep;
    summaryKo = isMachineRelative
      ? `기구 [${machineId}] 동일 기구 기록 대비 속도가 안정적이어서 소폭 원판 증량을 시도할 수 있습니다.`
      : (singleRepMode
        ? '단일 고중량 반복 속도가 기준 대비 빠르고 자세 일관성이 양호해 소폭 증량 시도가 가능합니다.'
        : '속도손실이 낮고 반복 일관성이 안정적이어서 소폭 증량 시도가 가능합니다.');
  } else {
    action = 'maintain';
    actionLabelKo = '유지 권장';
    deltaKg = 0;
    summaryKo = reliabilityTier === 'low' || formScore === null
      ? '데이터 신뢰도 또는 자세 관측이 충분하지 않아 보수적으로 현재 중량 유지를 권장합니다.'
      : '현재 중량이 적절한 훈련 범위입니다. 동일 중량에서 속도 일관성을 유지하세요.';
  }

  // Exact preservation on maintain (never round off-step 181kg into 180kg!)
  let baseRecLoad = action === 'maintain'
    ? loadKg
    : Math.max(0, roundToStep(loadKg + deltaKg, plateStep));
  if (action === 'increase' && baseRecLoad <= loadKg) {
    baseRecLoad = loadKg + plateStep;
  } else if (action === 'decrease' && baseRecLoad >= loadKg) {
    baseRecLoad = Math.max(0, loadKg - plateStep);
  }

  const altHypertrophy = baseRecLoad;
  let altStrength;
  let altFatigue;
  if (action === 'decrease') {
    altStrength = Math.max(0, Math.min(loadKg - plateStep, roundToStep(baseRecLoad + plateStep, plateStep)));
    if (altStrength < altHypertrophy) altStrength = altHypertrophy;
    altFatigue = Math.max(0, Math.min(altHypertrophy, roundToStep(baseRecLoad - Math.max(plateStep, roundToStep(loadKg * 0.028, plateStep)), plateStep)));
  } else if (action === 'increase') {
    altStrength = Math.max(baseRecLoad, roundToStep(baseRecLoad + plateStep, plateStep));
    altFatigue = loadKg;
  } else {
    altStrength = loadKg;
    altFatigue = Math.max(0, Math.min(loadKg - plateStep, roundToStep(loadKg - Math.max(plateStep, roundToStep(loadKg * 0.05, plateStep)), plateStep)));
  }

  const baseReps = targetReps ?? verifiedValidReps.length;
  const alternatives = {
    strength: { labelKo: '최대근력', loadKg: altStrength, reps: `${Math.max(1, baseReps - 1)}~${Math.max(2, baseReps)}회` },
    hypertrophy: { labelKo: '근비대', loadKg: altHypertrophy, reps: `${Math.max(4, baseReps)}~${Math.max(6, baseReps + 2)}회` },
    fatigue: { labelKo: '피로 관리', loadKg: altFatigue, reps: `${Math.max(4, baseReps + 1)}~${Math.max(5, baseReps + 2)}회` },
  };

  const recommendedLoadKg = alternatives[goal]?.loadKg ?? baseRecLoad;
  const finalDeltaKg = Math.round((recommendedLoadKg - loadKg) * 100) / 100;
  if (finalDeltaKg > 0) { action = 'increase'; actionLabelKo = '증량 가능'; }
  else if (finalDeltaKg < 0) { action = 'decrease'; actionLabelKo = '감량 권장'; }
  else { action = 'maintain'; actionLabelKo = '유지 권장'; }
  const repTarget = alternatives[goal]?.reps || `${baseReps}회`;

  // Expected velocity range from qualified personal LVP band (withheld when unqualified)
  let expectedVelRange = null;
  if (personalProfile?.lvProfile?.isQualified && personalProfile.lvProfile.predictVelocityWithBand) {
    const band = personalProfile.lvProfile.predictVelocityWithBand(recommendedLoadKg);
    if (band) {
      expectedVelRange = {
        mean: band.vel,
        low: Math.max(0.05, band.low),
        high: Math.max(0.1, band.high),
      };
    }
  }

  return {
    action,
    actionLabelKo,
    recommendationMode: isMachineRelative ? 'machine_relative' : 'free_weight',
    singleRepMode,
    vbtOnly: poseValidCount === 0,
    machineId,
    currentLoadKg: loadKg,
    recommendedLoadKg,
    deltaKg: finalDeltaKg,
    recommendedRepsRange: repTarget,
    expectedVelRange,
    alternatives,
    plateStepKg: plateStep,
    goal,
    summaryKo,
    primaryReasonKo: summaryKo,
    reasons,
    warnings,
    fatigueScore: Math.round(fatigueScore),
    formScore: formScore !== null ? Math.round(formScore) : null,
    reliabilityTier,
    reliabilityLabelKo,
    reliabilityReasons,
    factorScores: {
      meanConcentricVel: meanVel,
      firstRepVel,
      lastRepVel,
      peakConcentricVel: peakVel,
      velocityLossPct: velLoss,
      romRetentionPct,
      stickingMinVelMs,
      stickingDurSec,
      grindingVelMs: grindVel,
      grindingDurationSec: grindSec,
      pathErrorRatePct: pathErr,
      maxHorizontalDevCm: maxDevCm,
      hipMomentArmIncreaseCm: armIncreaseCm,
      romDropPct,
      trunkDriftDeg,
      velVsBaselinePct: velVsBaseline,
      trackingSuccessPct,
    },
    isVerifiedNote: isMachineRelative
      ? `기구 [${machineId}] 원판 중량 상대 추천 (실제 기구 저항·자유중량 e1RM과 별개)`
      : '참고용 통계 기반 추천 (실제 개인별 임상·코칭 검증을 거친 결과는 아닙니다)',
  };
}
