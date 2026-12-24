/**
 * Next-Set Weight & Repetition Recommendation Engine (E01, T02, T04, T05, T14, T15, T30).
 *
 * Strict eligibility gating:
 * - Unsupported modes (demo videos, jump, gait, rehab, unverified machines) => action: 'unsupported', all numeric prescriptions null.
 * - Missing calibration, missing/non-positive load, invalid timing, validReps < 2, or missing mean/ref/loss velocity
 *   => action: 'insufficient', all numeric prescriptions and missing-data scores null.
 * - Stop action ('stop') ALSO hides recommendedLoadKg / deltaKg (null).
 * - Bench press horizontal J-curve is NOT penalized as vertical path error.
 * - When Pose AI has 0 valid frames, never claim posture/joint form is "good".
 */

import { roundToStep } from '../utils/format.js';

function blockedResult(action, actionLabelKo, primaryReasonKo, reasons, warnings = []) {
  return {
    action,
    actionLabelKo,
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
    factorScores: {},
    reliabilityTier: 'low',
    reliabilityLabelKo: '신뢰도 부족',
    reliabilityReasons: reasons.length ? reasons : [primaryReasonKo],
    isVerifiedNote: '참고용 통계 알고리즘 기반 제안 (실제 코칭·임상 검증을 대체하지 않음)',
  };
}

export function recommendNextSet(analysis, personalProfile, exerciseConfig, subjective = null) {
  const vbt = analysis?.vbt?.summary || {};
  const reps = analysis?.vbt?.reps || [];
  const bp = analysis?.barpath?.overall || {};
  const stick = analysis?.sticking?.summary || {};
  const bio = analysis?.biomechanics?.byRep || [];
  const poseValidCount = analysis?.poseSummary?.poseValidCount ?? 0;
  const poseAttemptedCount = analysis?.poseSummary?.poseAttemptedCount ?? 0;
  const lostCount = analysis?.lostSummary?.lostFrameCount ?? 0;
  const totalFrames = analysis?.frames?.length ?? 0;
  const trackingSuccessPct = totalFrames > 0 ? ((totalFrames - lostCount) / totalFrames) * 100 : 0;

  const isDemo = Boolean(analysis?.isDemoVideo);
  const supportsLoad = Boolean(exerciseConfig?.supportsLoadRecommendation ?? true);
  const loadKg = Number.isFinite(analysis?.loadKg) && analysis.loadKg > 0 ? analysis.loadKg : null;
  const calibrated = Boolean(analysis?.calibration?.mmPerPx > 0);
  const timingQuality = analysis?.timingQuality || 'exact';

  const validReps = reps.filter((r) => !r.isIncomplete && Number.isFinite(r.meanConcentricVel) && r.meanConcentricVel > 0.02);
  const meanVel = Number.isFinite(vbt.meanConcentricVel) ? vbt.meanConcentricVel : null;
  const peakVel = Number.isFinite(vbt.peakConcentricVel) ? vbt.peakConcentricVel : null;
  const refVel = Number.isFinite(vbt.refVel) ? vbt.refVel : null;
  const velLoss = Number.isFinite(vbt.velocityLossPct) ? vbt.velocityLossPct : null;

  const warnings = [];
  const missingReasons = [];

  // 1. Unsupported cases (demo videos, jump, gait, rehab, unverified machines)
  if (isDemo) {
    return blockedResult(
      'unsupported',
      '중량 추천 미지원',
      '테스트용 가상 데모 영상에서는 중량 추천을 제공하지 않습니다.',
      ['실제 촬영 영상과 거리 보정, 본인 중량 입력 후 확인하세요.'],
      ['데모 영상은 개인 학습 통계에서도 분리됩니다.']
    );
  }
  if (!supportsLoad) {
    const label = exerciseConfig?.nameKo || '선택 종목';
    return blockedResult(
      'unsupported',
      '중량 추천 미지원',
      `${label}은(는) 기구 저항·종목 특성상 중량 추천을 지원하지 않습니다.`,
      ['이동거리·속도·관절각 변화 등 관찰된 수행 지표만 확인하세요.']
    );
  }

  // 2. Strict eligibility gates
  if (!calibrated) {
    missingReasons.push('거리 보정이 완료되지 않아 실제 속도(m/s)를 측정할 수 없습니다.');
    warnings.push('450mm 원판 또는 두 지점 거리 보정을 먼저 완료하세요.');
  }
  if (!loadKg) {
    missingReasons.push('사용 중량(kg)이 입력되지 않았습니다.');
    warnings.push('상단 중량(kg) 칸에 실제 사용 중량을 입력하세요.');
  }
  if (timingQuality === 'invalid') {
    missingReasons.push('영상 시각 정보가 유효하지 않아 속도 기반 추천을 보류합니다.');
  }
  if (validReps.length === 0) {
    const msg = lostCount > 0
      ? `추적 손실(${lostCount}프레임) 또는 불완전 구간으로 유효 반복이 0회입니다.`
      : '유효하게 완료된 상승 반복이 0회입니다.';
    missingReasons.push(msg);
  } else if (validReps.length < 2) {
    missingReasons.push('속도손실률 비교에는 유효 반복이 최소 2회 이상 필요합니다 (현재 1회).');
  }
  if (calibrated && validReps.length >= 2 && (meanVel === null || refVel === null || velLoss === null)) {
    missingReasons.push('평균·기준 속도 또는 속도손실률 값이 충분하지 않습니다.');
  }

  if (missingReasons.length > 0) {
    return blockedResult('insufficient', '추천 보류', missingReasons[0], missingReasons, warnings);
  }

  // 3. Evaluate reliability tier (validReps >= 2 alone does NOT guarantee high reliability!)
  const reliabilityReasons = [];
  const hasQualifiedLV = Boolean(personalProfile?.lvProfile?.isQualified);
  const activeCount = personalProfile?.activeCount ?? 0;
  let relScore = 100;
  if (validReps.length < 3) {
    relScore -= 22;
    reliabilityReasons.push(`유효 반복 ${validReps.length}회로 표본이 적어 속도손실 변동성이 큽니다.`);
  }
  if (trackingSuccessPct < 92) {
    relScore -= 25;
    reliabilityReasons.push(`추적 성공률 ${trackingSuccessPct.toFixed(0)}%로 손실 구간이 포함되어 있습니다.`);
  }
  if (poseValidCount === 0) {
    relScore -= 18;
    reliabilityReasons.push('관절 AI 유효 관측이 없어 자세·레버리지 변화는 평가되지 않았습니다.');
  } else if (poseAttemptedCount > 0 && poseValidCount / poseAttemptedCount < 0.7) {
    relScore -= 10;
    reliabilityReasons.push(`관절 AI 인식률 ${Math.round((poseValidCount / poseAttemptedCount) * 100)}%로 일부 자세 추정 누락이 있습니다.`);
  }
  if (!hasQualifiedLV) {
    relScore -= 18;
    reliabilityReasons.push(`개인 중량-속도 프로파일 기준이 미충족 상태(Active ${activeCount}건)입니다.`);
  }
  const reliabilityTier = relScore >= 75 ? 'high' : relScore >= 50 ? 'moderate' : 'low';
  const reliabilityLabelKo =
    reliabilityTier === 'high' ? '신뢰도 양호' :
    reliabilityTier === 'moderate' ? '신뢰도 보통 (참고)' :
    '신뢰도 낮음 (보수적 해석)';

  // 4. Compute transparent multi-factor recommendation
  const reasons = [];
  const pathErr = Number.isFinite(bp.errorRatePct) ? bp.errorRatePct : null;
  const maxDevCm = Number.isFinite(bp.maxHorizontalDevCm) ? bp.maxHorizontalDevCm : null;
  const grindVel = Number.isFinite(stick.avgGrindingVelMs) ? stick.avgGrindingVelMs : null;
  const grindSec = Number.isFinite(stick.totalGrindingSec) ? stick.totalGrindingSec : 0;

  const validRoms = validReps.map((r) => r.romCm).filter((v) => Number.isFinite(v));
  const romDropPct = validRoms.length >= 2 && validRoms[0] > 0
    ? Math.max(0, ((validRoms[0] - validRoms[validRoms.length - 1]) / validRoms[0]) * 100)
    : 0;

  const hipArms = bio.map((b) => b.maxHipMomentArmCm).filter((v) => Number.isFinite(v));
  const armIncreaseCm = hipArms.length >= 2 ? hipArms[hipArms.length - 1] - hipArms[0] : 0;
  const trunks = bio.map((b) => b.maxTrunkLeanDeg).filter((v) => Number.isFinite(v));
  const trunkDriftDeg = trunks.length >= 2 ? trunks[trunks.length - 1] - trunks[0] : 0;

  const rpe = Number.isFinite(subjective?.rpe) ? subjective.rpe : null;
  const rir = Number.isFinite(subjective?.rir) ? subjective.rir : null;
  const condition = subjective?.condition || null;

  // Match exact load first, else qualified personal LV profile prediction
  const exactLoadEntry = personalProfile?.avgVelocityByLoad?.find((e) => Math.abs(e.loadKg - loadKg) < 0.01);
  const expectedVel = exactLoadEntry?.meanVel ?? (
    personalProfile?.lvProfile?.isQualified && personalProfile.lvProfile.predictVelocity
      ? personalProfile.lvProfile.predictVelocity(loadKg)
      : null
  );
  const velVsBaseline = meanVel !== null && expectedVel !== null && expectedVel > 0
    ? ((meanVel - expectedVel) / expectedVel) * 100
    : null;

  // Fatigue score (0-100)
  let fatigueScore = 20;
  if (velLoss >= 35) fatigueScore += 60;
  else if (velLoss >= 25) fatigueScore += 42;
  else if (velLoss >= 18) fatigueScore += 25;
  else if (velLoss >= 10) fatigueScore += 12;

  if (grindVel !== null && grindVel < 0.22) fatigueScore += 20;
  else if (grindSec >= 0.8) fatigueScore += 12;
  if (rpe !== null && rpe >= 9) fatigueScore += 15;
  else if (rpe !== null && rpe >= 8) fatigueScore += 8;
  if (rir !== null && rir <= 1) fatigueScore += 10;
  if (condition === 'fatigued') fatigueScore += 10;
  else if (condition === 'good') fatigueScore -= 6;
  fatigueScore = Math.max(0, Math.min(100, fatigueScore));

  // Form score (only evaluates actually measured factors; no fake "good posture" when Pose AI off)
  let formScore = 95;
  const isBench = exerciseConfig?.id === 'bench';
  const baseErr = personalProfile?.normalPathErrorPct;
  if (!isBench && pathErr !== null) {
    const errRef = baseErr !== null && baseErr !== undefined ? baseErr : 3.5;
    if (pathErr > errRef + 2.0) formScore -= 28;
    else if (pathErr > errRef + 1.0) formScore -= 15;
    else if (pathErr > 5.0) formScore -= 18;
  }
  if (romDropPct > 10) formScore -= 18;
  else if (romDropPct > 6) formScore -= 8;
  if (poseValidCount > 0) {
    if (armIncreaseCm > 4.0) formScore -= 15;
    if (trunkDriftDeg > 7.0) formScore -= 15;
  } else {
    warnings.push('관절 AI 유효 관측이 없어 바패스·ROM·속도 기준으로만 평가했습니다.');
  }
  formScore = Math.max(0, Math.min(100, formScore));

  // Narrative reasons
  reasons.push(`유효 반복 ${validReps.length}회 · 평균 상승속도 ${meanVel.toFixed(2)} m/s${peakVel !== null ? ` · 최대 ${peakVel.toFixed(2)} m/s` : ''}`);
  reasons.push(`속도손실률 ${velLoss.toFixed(1)}% (최고 유효 반복 대비)`);
  if (grindVel !== null) {
    reasons.push(`그라인딩 평균 속도 ${grindVel.toFixed(2)} m/s (최장 연속 ${grindSec.toFixed(2)}s)`);
  }
  if (pathErr !== null && !isBench) {
    reasons.push(`바패스 오차율 ${pathErr.toFixed(1)}%${maxDevCm !== null ? ` · 최대 수평편차 ${maxDevCm.toFixed(1)} cm` : ''}`);
  }
  if (romDropPct >= 5) {
    reasons.push(`후반 반복 ROM ${romDropPct.toFixed(1)}% 감소 감지`);
  }
  if (poseValidCount > 0 && armIncreaseCm >= 2.5) {
    reasons.push(`후반 반복 고관절 모멘트암 +${armIncreaseCm.toFixed(1)} cm 증가 (참고)`);
  }
  if (poseValidCount > 0 && trunkDriftDeg >= 5) {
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
  let action = 'maintain';
  let actionLabelKo = '유지 권장';
  let deltaKg = 0;
  let repTarget = `${validReps.length}회`;
  let summaryKo = '';

  if ((velLoss >= 35 && (severeGrind || formScore < 60)) || (velLoss >= 30 && highSubjectiveFatigue)) {
    action = 'stop';
    actionLabelKo = '세트 종료 권장';
    summaryKo = '속도손실과 그라인딩·일관성(또는 주관 피로) 저하가 동시에 감지되어 휴식 또는 세트 종료를 권장합니다.';
    return {
      action,
      actionLabelKo,
      currentLoadKg: loadKg,
      recommendedLoadKg: null,
      deltaKg: null,
      recommendedRepsRange: null,
      summaryKo,
      primaryReasonKo: summaryKo,
      reasons,
      warnings,
      fatigueScore: Math.round(fatigueScore),
      formScore: Math.round(formScore),
      reliabilityTier,
      reliabilityLabelKo,
      reliabilityReasons,
      factorScores: {
        meanConcentricVel: meanVel,
        peakConcentricVel: peakVel,
        velocityLossPct: velLoss,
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
      isVerifiedNote: '참고용 통계 기반 추천 (유효 반복 2회만으로 정밀 개인화·e1RM 신뢰성이 확정되지는 않습니다)',
    };
  } else if (velLoss >= 25 || formScore < 65 || (severeGrind && validReps.length >= 2) || condition === 'fatigued' && velLoss >= 20) {
    action = 'decrease';
    actionLabelKo = '감량 권장';
    const pct = velLoss >= 30 || formScore < 55 ? 0.05 : 0.038;
    deltaKg = -Math.max(2.5, Math.abs(roundToStep(loadKg * pct, 2.5)));
    repTarget = `${Math.max(3, validReps.length)}~${Math.max(4, validReps.length + 1)}회`;
    summaryKo = '후반 반복에서 속도 저하 또는 경로·레버리지 편차가 감지되어 소폭 감량을 권장합니다.';
  } else if (
    reliabilityTier !== 'low' &&
    velLoss < 15 &&
    formScore >= 82 &&
    !severeGrind &&
    condition !== 'fatigued' &&
    (rpe === null || rpe <= 8) &&
    (velVsBaseline === null || velVsBaseline >= -2) &&
    meanVel >= (exerciseConfig?.mvt ?? 0.15) + 0.18
  ) {
    action = 'increase';
    actionLabelKo = '증량 가능';
    deltaKg = loadKg >= 120 ? 5 : 2.5;
    repTarget = `${Math.max(1, validReps.length - 1)}~${validReps.length}회`;
    summaryKo = '속도손실이 낮고 반복 일관성이 안정적이어서 소폭 증량 시도가 가능합니다.';
  } else {
    action = 'maintain';
    actionLabelKo = '유지 권장';
    deltaKg = 0;
    repTarget = `${validReps.length}회`;
    summaryKo = reliabilityTier === 'low'
      ? '데이터 신뢰도가 충분하지 않아 보수적으로 현재 중량 유지를 권장합니다.'
      : '현재 중량이 적절한 훈련 범위입니다. 동일 중량에서 속도 일관성을 유지하세요.';
  }

  const recommendedLoadKg = Math.max(0, roundToStep(loadKg + deltaKg, 2.5));

  return {
    action,
    actionLabelKo,
    currentLoadKg: loadKg,
    recommendedLoadKg,
    deltaKg,
    recommendedRepsRange: repTarget,
    summaryKo,
    primaryReasonKo: summaryKo,
    reasons,
    warnings,
    fatigueScore: Math.round(fatigueScore),
    formScore: Math.round(formScore),
    reliabilityTier,
    reliabilityLabelKo,
    reliabilityReasons,
    factorScores: {
      meanConcentricVel: meanVel,
      peakConcentricVel: peakVel,
      velocityLossPct: velLoss,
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
    isVerifiedNote: '참고용 통계 기반 추천 (실제 개인별 임상·코칭 검증을 거친 결과는 아닙니다)',
  };
}
