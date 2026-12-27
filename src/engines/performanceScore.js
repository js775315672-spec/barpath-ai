/**
 * Evidence-Based Performance Score Engine (MOVE, DIFF, PWR, STR).
 * - Never fabricates decorative AI scores.
 * - Strictly discloses exact formula, active weights, and input values for every computed score.
 * - Withholds scores when calibration, load, tracking quality, or machine resistance assumptions fail.
 */

const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, v));

function withheld(key, labelKo, reasonKo, formulaKo, basisKo) {
  return {
    key,
    labelKo,
    score: null,
    status: 'withheld',
    withheldReasonKo: reasonKo,
    formulaKo,
    inputs: [],
    basisKo,
  };
}

export function computePerformanceScores(analysis, personalProfile = null) {
  if (!analysis) {
    return {
      cards: [
        withheld('MOVE', '움직임 일관성 (참고)', '분석 데이터 없음', '가중 평균(바패스·ROM·자세)', '추적·관절 데이터 기반 참고 지수'),
        withheld('DIFF', '세트 난이도 (참고)', '분석 데이터 없음', '가중 평균(속도손실·스티킹·MVT 근접도)', 'VBT 피로 지표 기반 참고 지수'),
        withheld('PWR', '초기 속도 지수 (참고)', '분석 데이터 없음', '초기 속도 및 피크 가속도 기반 (기계적 W 아님)', '첫 반복 폭발력 참고 지수'),
        withheld('STR', '상대 강도 추정 (참고)', '분석 데이터 없음', '중량÷e1RM 비율 및 정체 버팀 조정 (실측 1RM 아님)', '추정 1RM 기반 참고 지수'),
      ],
      noteKo: '미검증 참고 지수: 모든 항목은 물리량·통계에서 산출한 휴리스틱 참고값이며, PWR은 기계적 일률(W)이, STR은 실측 1RM이 아닙니다. 근거 부족 시 보류합니다.',
    };
  }

  const vbt = analysis.vbt?.summary || {};
  const bp = analysis.barpath || {};
  const stick = analysis.sticking?.summary || {};
  const hasStickingData = Boolean(
    Array.isArray(analysis.sticking?.byRep) &&
    analysis.sticking.byRep.length > 0 &&
    Number.isFinite(stick.avgStickingDurationSec)
  );
  const poseCmp = analysis.poseComparison || {};
  const exCfg = analysis.exerciseConfig || {};
  const isBench = exCfg.id === 'bench' || analysis.exerciseId === 'bench';
  const hasCal = Boolean(analysis.calibration?.mmPerPx > 0);
  const loadKg = Number.isFinite(analysis.loadKg) && analysis.loadKg > 0 ? analysis.loadKg : null;
  const supportsLoad = Boolean(exCfg.supportsLoadRecommendation ?? true);
  const totalFrames = analysis.frames?.length || 0;
  const lostFrames = analysis.lostSummary?.lostFrameCount || 0;
  const trackPct = totalFrames > 0 ? ((totalFrames - lostFrames) / totalFrames) * 100 : 0;
  const validReps = vbt.validReps ?? 0;

  // 1. MOVE (Movement Consistency Reference Index)
  let moveCard;
  const moveFormula = '0.45×바패스일관성 + 0.30×ROM유지 + 0.25×자세안정성 (누락 항목 제외 후 가중치 재정규화)';
  if (trackPct < 75) {
    moveCard = withheld('MOVE', '움직임 일관성 (참고)', `추적 성공률 부족 (${Math.round(trackPct)}% < 75%)`, moveFormula, '바패스·ROM·자세 안정성 참고 지수');
  } else {
    const comps = [];
    const bpScore = isBench
      ? (Number.isFinite(bp.personalCurveConsistencyScore) ? bp.personalCurveConsistencyScore : bp.consistencyScore)
      : bp.consistencyScore;
    const bpLabel = isBench && Number.isFinite(bp.personalCurveConsistencyScore)
      ? '벤치 J-커브 일관성'
      : '바패스 일관성';
    if (Number.isFinite(bpScore)) {
      comps.push({ w: 0.45, label: bpLabel, val: clamp(bpScore), disp: `${Math.round(bpScore)}점` });
    }
    if (Number.isFinite(vbt.romRetentionPct)) {
      const romNorm = clamp(100 - Math.max(0, 100 - vbt.romRetentionPct) * 3.5);
      comps.push({ w: 0.30, label: 'ROM 유지율', val: romNorm, disp: `${vbt.romRetentionPct.toFixed(1)}%` });
    }
    if (poseCmp.available && Number.isFinite(poseCmp.stabilityScore)) {
      comps.push({ w: 0.25, label: '개인 자세 안정성', val: clamp(poseCmp.stabilityScore), disp: `${Math.round(poseCmp.stabilityScore)}점` });
    }
    if (comps.length === 0) {
      moveCard = withheld('MOVE', '움직임 일관성 (참고)', '유효한 바패스/ROM/자세 지표 부족', moveFormula, '바패스·ROM·자세 안정성 참고 지수');
    } else {
      const wSum = comps.reduce((s, c) => s + c.w, 0);
      const score = Math.round(comps.reduce((s, c) => s + c.val * (c.w / wSum), 0));
      const activeFormula = comps.map((c) => `${Math.round((c.w / wSum) * 100)}% ${c.label}`).join(' + ');
      moveCard = {
        key: 'MOVE',
        labelKo: '움직임 일관성 (참고)',
        score,
        status: 'computed',
        withheldReasonKo: null,
        formulaKo: activeFormula,
        inputs: comps.map((c) => ({ label: c.label, value: c.disp })),
        basisKo: isBench ? '벤치 정상 곡선(J-커브) 고려 궤적·ROM·자세 유지 참고 지수' : '궤적·가동범위·개인 기준 자세 유지 참고 지수',
      };
    }
  }

  // 2. DIFF (Set Difficulty / Fatigue Reference Index)
  let diffCard;
  const diffFormula = '0.45×(속도손실/40%) + 0.30×(스티킹지속/1.2s) + 0.25×(MVT 근접도) (누락 항목 제외 후 재정규화)';
  if (trackPct < 75 || validReps === 0 || !hasCal) {
    const why = !hasCal ? '거리 보정 필요 (m/s 미산출)' : trackPct < 75 ? `추적 성공률 부족 (${Math.round(trackPct)}%)` : '유효 반복 0회';
    diffCard = withheld('DIFF', '세트 난이도 (참고)', why, diffFormula, '속도손실·스티킹·종료 속도 참고 지수');
  } else {
    const mvt = Number.isFinite(exCfg.mvt) ? exCfg.mvt : 0.20;
    const vlNorm = Number.isFinite(vbt.velocityLossPct) ? clamp((vbt.velocityLossPct / 40) * 100) : null;
    const refVel = Number.isFinite(vbt.refVel) ? vbt.refVel : null;
    const lastVel = Number.isFinite(vbt.lastRepMeanVel) ? vbt.lastRepMeanVel : null;
    const mvtNorm = refVel !== null && lastVel !== null
      ? clamp((1 - (lastVel - mvt) / Math.max(0.30, refVel - mvt)) * 100)
      : null;

    const comps = [];
    if (vlNorm !== null) comps.push({ w: 0.45, label: '속도손실률', val: vlNorm, disp: `${vbt.velocityLossPct.toFixed(1)}%` });
    if (hasStickingData) {
      const stNorm = clamp((stick.avgStickingDurationSec / 1.2) * 100);
      comps.push({ w: 0.30, label: '평균 스티킹 지속', val: stNorm, disp: `${stick.avgStickingDurationSec.toFixed(2)}s` });
    }
    if (mvtNorm !== null) comps.push({ w: 0.25, label: '마지막 반복 속도', val: mvtNorm, disp: `${lastVel.toFixed(2)} m/s (MVT ${mvt.toFixed(2)})` });

    if (comps.length === 0) {
      diffCard = withheld('DIFF', '세트 난이도 (참고)', '유효한 속도손실·스티킹·MVT 지표 부족', diffFormula, '속도손실·스티킹·종료 속도 참고 지수');
    } else {
      const wSum = comps.reduce((s, c) => s + c.w, 0);
      const score = Math.round(comps.reduce((s, c) => s + c.val * (c.w / wSum), 0));
      diffCard = {
        key: 'DIFF',
        labelKo: '세트 난이도 (참고)',
        score,
        status: 'computed',
        withheldReasonKo: null,
        formulaKo: comps.map((c) => `${Math.round((c.w / wSum) * 100)}% ${c.label}`).join(' + '),
        inputs: comps.map((c) => ({ label: c.label, value: c.disp })),
        basisKo: '높을수록 피로 누적·최대 노력에 근접 (참고 지수)',
      };
    }
  }

  // 3. PWR (Initial Velocity / Explosiveness Reference Index — NOT mechanical Watts)
  let pwrCard;
  const pwrFormula = '첫 반복 속도 vs 기준 속도(또는 개인 LVP 예측치) + 초기 최대 가속도 보정 (기계적 W 아님)';
  if (!supportsLoad) {
    pwrCard = withheld('PWR', '초기 속도 지수 (참고)', '머신·저항 비선형 종목 제외', pwrFormula, '자유중량 초기 속도 참고 지수');
  } else if (!loadKg || !hasCal || trackPct < 75 || validReps === 0 || !Number.isFinite(vbt.firstRepMeanVel)) {
    const why = !loadKg ? '중량 미입력' : !hasCal ? '거리 보정 필요' : trackPct < 75 ? '추적 성공률 부족' : '유효 반복 속도 없음';
    pwrCard = withheld('PWR', '초기 속도 지수 (참고)', why, pwrFormula, '초기 상승속도·가속도 참고 지수');
  } else {
    const firstVel = vbt.firstRepMeanVel;
    const lv = personalProfile?.lvProfile;
    let baseVelRatio;
    let refNote;
    if (lv?.isQualified && typeof lv.predictVelocity === 'function') {
      const expected = Math.max(0.12, lv.predictVelocity(loadKg));
      baseVelRatio = clamp(50 + ((firstVel - expected) / Math.max(0.08, expected)) * 100);
      refNote = `개인 LVP 기대치 ${expected.toFixed(2)} m/s 대비`;
    } else {
      const bandHi = exCfg.bodyRegion === 'upper' ? 0.85 : 1.05;
      const bandLo = Number.isFinite(exCfg.mvt) ? exCfg.mvt : 0.18;
      baseVelRatio = clamp(((firstVel - bandLo) / Math.max(0.25, bandHi - bandLo)) * 100);
      refNote = `종목 일반 범위 ${bandLo.toFixed(2)}~${bandHi.toFixed(2)} m/s`;
    }
    const validRepsList = (analysis.vbt?.reps || []).filter((r) => !r.isIncomplete && Number.isFinite(r.peakAcc));
    const maxAcc = validRepsList.length > 0 ? Math.max(...validRepsList.map((r) => r.peakAcc)) : null;
    const accBonus = maxAcc !== null ? clamp((maxAcc / 4.0) * 15, 0, 15) : 0;
    const score = Math.round(clamp(baseVelRatio * 0.85 + accBonus));
    const inputs = [
      { label: '첫 반복 속도', value: `${firstVel.toFixed(2)} m/s` },
      { label: '기준', value: refNote },
    ];
    if (maxAcc !== null) inputs.push({ label: '최대 가속도', value: `${maxAcc.toFixed(2)} m/s²` });
    pwrCard = {
      key: 'PWR',
      labelKo: '초기 속도 지수 (참고)',
      score,
      status: 'computed',
      withheldReasonKo: null,
      formulaKo: '85% 초기속도 지수 + 15% 최대 가속도(4.0 m/s² 기준) · 기계적 일률(W)과 별개',
      inputs,
      basisKo: '동일 중량 대비 초기 폭발력 참고 지수',
    };
  }

  // 4. STR (Estimated Relative Strength Intensity Reference Index — NOT direct 1RM)
  let strCard;
  const strFormula = '((중량 / e1RM) - 0.50) / 0.50 × 100 (추정치 기반 참고값, 실측 1RM 아님)';
  if (!supportsLoad) {
    strCard = withheld('STR', '상대 강도 추정 (참고)', '머신·저항 비선형 종목 제외', strFormula, '자유중량 e1RM 대비 강도 참고 지수');
  } else if (!loadKg || !hasCal || trackPct < 75 || validReps === 0 || !Number.isFinite(vbt.estimatedE1RM) || vbt.estimatedE1RM <= 0) {
    const why = !loadKg ? '중량 미입력' : !hasCal ? '거리 보정 필요' : trackPct < 75 ? '추적 성공률 부족' : 'e1RM 추정치 없음';
    strCard = withheld('STR', '상대 강도 추정 (참고)', why, strFormula, '중량 ÷ 추정 1RM 참고 지수');
  } else {
    const ratio = loadKg / vbt.estimatedE1RM;
    const base = clamp(((ratio - 0.50) / 0.50) * 100);
    const stickAdj = (stick.repsWithSticking || 0) > 0 && (vbt.velocityLossPct || 0) < 35 ? 3 : 0;
    const score = Math.round(clamp(base + stickAdj));
    strCard = {
      key: 'STR',
      labelKo: '상대 강도 추정 (참고)',
      score,
      status: 'computed',
      withheldReasonKo: null,
      formulaKo: '((중량÷e1RM - 0.50) ÷ 0.50) × 100 + 정체 구간 통과 보정 · 실측 1RM 아님',
      inputs: [
        { label: '사용 중량', value: `${loadKg} kg` },
        { label: '추정 e1RM', value: `${Math.round(vbt.estimatedE1RM)} kg (${Math.round(ratio * 100)}%)` },
      ],
      basisKo: `출처: ${vbt.e1RMSource === 'personal_lv_profile' ? '개인 LVP 회귀' : 'MVT 일반 추정'}`,
    };
  }

  return {
    cards: [moveCard, diffCard, pwrCard, strCard],
    noteKo: '미검증 참고 지수: 모든 점수는 측정된 물리량·통계에서 휴리스틱 가중치로 산출한 참고값입니다. PWR은 기계적 일률(W)이 아니며 STR은 실측 1RM이 아닙니다. 근거 부족 시 임의 점수를 표시하지 않고 보류합니다.',
  };
}
