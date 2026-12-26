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
        withheld('MOVE', '움직임 일관성', '분석 데이터 없음', '가중 평균(바패스·ROM·자세)', '추적·관절 데이터 기반'),
        withheld('DIFF', '세트 난이도', '분석 데이터 없음', '가중 평균(속도손실·스티킹·MVT 근접도)', 'VBT 피로 지표 기반'),
        withheld('PWR', '파워 발휘', '분석 데이터 없음', '초기 속도 및 피크 가속도 기반', '첫 반복 폭발력'),
        withheld('STR', '상대 강도', '분석 데이터 없음', '중량÷e1RM 비율 및 정체 버팀 조정', '추정 1RM 기반'),
      ],
      noteKo: '분석 완료 후 근거 지표가 충족된 항목만 점수로 산출합니다.',
    };
  }

  const vbt = analysis.vbt?.summary || {};
  const bp = analysis.barpath || {};
  const stick = analysis.sticking?.summary || {};
  const poseCmp = analysis.poseComparison || {};
  const exCfg = analysis.exerciseConfig || {};
  const hasCal = Boolean(analysis.calibration?.mmPerPx > 0);
  const loadKg = Number.isFinite(analysis.loadKg) && analysis.loadKg > 0 ? analysis.loadKg : null;
  const supportsLoad = Boolean(exCfg.supportsLoadRecommendation ?? true);
  const totalFrames = analysis.frames?.length || 0;
  const lostFrames = analysis.lostSummary?.lostFrameCount || 0;
  const trackPct = totalFrames > 0 ? ((totalFrames - lostFrames) / totalFrames) * 100 : 0;
  const validReps = vbt.validReps ?? 0;

  // 1. MOVE (Movement Consistency)
  let moveCard;
  const moveFormula = '0.45×바패스일관성 + 0.30×ROM유지 + 0.25×자세안정성 (누락 항목 제외 후 가중치 재정규화)';
  if (trackPct < 75) {
    moveCard = withheld('MOVE', '움직임 일관성', `추적 성공률 부족 (${Math.round(trackPct)}% < 75%)`, moveFormula, '바패스·ROM·자세 안정성');
  } else {
    const comps = [];
    if (Number.isFinite(bp.consistencyScore)) {
      comps.push({ w: 0.45, label: '바패스 일관성', val: clamp(bp.consistencyScore), disp: `${Math.round(bp.consistencyScore)}점` });
    }
    if (Number.isFinite(vbt.romRetentionPct)) {
      const romNorm = clamp(100 - Math.max(0, 100 - vbt.romRetentionPct) * 3.5);
      comps.push({ w: 0.30, label: 'ROM 유지율', val: romNorm, disp: `${vbt.romRetentionPct.toFixed(1)}%` });
    }
    if (poseCmp.available && Number.isFinite(poseCmp.stabilityScore)) {
      comps.push({ w: 0.25, label: '개인 자세 안정성', val: clamp(poseCmp.stabilityScore), disp: `${Math.round(poseCmp.stabilityScore)}점` });
    }
    if (comps.length === 0) {
      moveCard = withheld('MOVE', '움직임 일관성', '유효한 바패스/ROM/자세 지표 부족', moveFormula, '바패스·ROM·자세 안정성');
    } else {
      const wSum = comps.reduce((s, c) => s + c.w, 0);
      const score = Math.round(comps.reduce((s, c) => s + c.val * (c.w / wSum), 0));
      const activeFormula = comps.map((c) => `${Math.round((c.w / wSum) * 100)}% ${c.label}`).join(' + ');
      moveCard = {
        key: 'MOVE',
        labelKo: '움직임 일관성',
        score,
        status: 'computed',
        withheldReasonKo: null,
        formulaKo: activeFormula,
        inputs: comps.map((c) => ({ label: c.label, value: c.disp })),
        basisKo: '궤적·가동범위·개인 기준 자세 유지 정도',
      };
    }
  }

  // 2. DIFF (Set Difficulty / Fatigue)
  let diffCard;
  const diffFormula = '0.45×(속도손실/40%) + 0.30×(스티킹지속/1.2s) + 0.25×(MVT 근접도)';
  if (trackPct < 75 || validReps === 0 || !hasCal) {
    const why = !hasCal ? '거리 보정 필요 (m/s 미산출)' : trackPct < 75 ? `추적 성공률 부족 (${Math.round(trackPct)}%)` : '유효 반복 0회';
    diffCard = withheld('DIFF', '세트 난이도', why, diffFormula, '속도손실·스티킹·종료 속도');
  } else {
    const mvt = Number.isFinite(exCfg.mvt) ? exCfg.mvt : 0.20;
    const vlNorm = Number.isFinite(vbt.velocityLossPct) ? clamp((vbt.velocityLossPct / 40) * 100) : null;
    const stNorm = clamp(((stick.avgStickingDurationSec || 0) / 1.2) * 100);
    const refVel = Number.isFinite(vbt.refVel) ? vbt.refVel : null;
    const lastVel = Number.isFinite(vbt.lastRepMeanVel) ? vbt.lastRepMeanVel : null;
    const mvtNorm = refVel !== null && lastVel !== null
      ? clamp((1 - (lastVel - mvt) / Math.max(0.30, refVel - mvt)) * 100)
      : null;

    const comps = [];
    if (vlNorm !== null) comps.push({ w: 0.45, label: '속도손실률', val: vlNorm, disp: `${vbt.velocityLossPct.toFixed(1)}%` });
    comps.push({ w: 0.30, label: '평균 스티킹 지속', val: stNorm, disp: `${(stick.avgStickingDurationSec || 0).toFixed(2)}s` });
    if (mvtNorm !== null) comps.push({ w: 0.25, label: '마지막 반복 속도', val: mvtNorm, disp: `${lastVel.toFixed(2)} m/s (MVT ${mvt.toFixed(2)})` });

    const wSum = comps.reduce((s, c) => s + c.w, 0);
    const score = Math.round(comps.reduce((s, c) => s + c.val * (c.w / wSum), 0));
    diffCard = {
      key: 'DIFF',
      labelKo: '세트 난이도',
      score,
      status: 'computed',
      withheldReasonKo: null,
      formulaKo: comps.map((c) => `${Math.round((c.w / wSum) * 100)}% ${c.label}`).join(' + '),
      inputs: comps.map((c) => ({ label: c.label, value: c.disp })),
      basisKo: '높을수록 피로 누적·최대 노력에 근접',
    };
  }

  // 3. PWR (Power / Explosiveness)
  let pwrCard;
  const pwrFormula = '첫 반복 속도 vs 기준 속도(또는 개인 LVP 예측치) + 초기 최대 가속도 보정';
  if (!supportsLoad) {
    pwrCard = withheld('PWR', '파워 발휘', '머신·저항 비선형 종목 제외', pwrFormula, '자유중량 폭발력 지표');
  } else if (!loadKg || !hasCal || trackPct < 75 || validReps === 0 || !Number.isFinite(vbt.firstRepMeanVel)) {
    const why = !loadKg ? '중량 미입력' : !hasCal ? '거리 보정 필요' : trackPct < 75 ? '추적 성공률 부족' : '유효 반복 속도 없음';
    pwrCard = withheld('PWR', '파워 발휘', why, pwrFormula, '초기 상승속도·가속도');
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
      labelKo: '파워 발휘',
      score,
      status: 'computed',
      withheldReasonKo: null,
      formulaKo: '85% 초기속도 지수 + 15% 최대 가속도(4.0 m/s² 기준)',
      inputs,
      basisKo: '동일 중량 대비 초기 폭발력',
    };
  }

  // 4. STR (Relative Strength Intensity)
  let strCard;
  const strFormula = '((중량 / e1RM) - 0.50) / 0.50 × 100 (추정치 기반 참고값)';
  if (!supportsLoad) {
    strCard = withheld('STR', '상대 강도', '머신·저항 비선형 종목 제외', strFormula, '자유중량 e1RM 대비 강도');
  } else if (!loadKg || !hasCal || trackPct < 75 || validReps === 0 || !Number.isFinite(vbt.estimatedE1RM) || vbt.estimatedE1RM <= 0) {
    const why = !loadKg ? '중량 미입력' : !hasCal ? '거리 보정 필요' : trackPct < 75 ? '추적 성공률 부족' : 'e1RM 추정치 없음';
    strCard = withheld('STR', '상대 강도', why, strFormula, '중량 ÷ 추정 1RM');
  } else {
    const ratio = loadKg / vbt.estimatedE1RM;
    const base = clamp(((ratio - 0.50) / 0.50) * 100);
    const stickAdj = (stick.repsWithSticking || 0) > 0 && (vbt.velocityLossPct || 0) < 35 ? 3 : 0;
    const score = Math.round(clamp(base + stickAdj));
    strCard = {
      key: 'STR',
      labelKo: '상대 강도',
      score,
      status: 'computed',
      withheldReasonKo: null,
      formulaKo: '((중량÷e1RM - 0.50) ÷ 0.50) × 100 + 정체 구간 통과 보정',
      inputs: [
        { label: '사용 중량', value: `${loadKg} kg` },
        { label: '추정 e1RM', value: `${Math.round(vbt.estimatedE1RM)} kg (${Math.round(ratio * 100)}%)` },
      ],
      basisKo: `출처: ${vbt.e1RMSource === 'personal_lv_profile' ? '개인 LVP 회귀' : 'MVT 일반 추정'}`,
    };
  }

  return {
    cards: [moveCard, diffCard, pwrCard, strCard],
    noteKo: '모든 점수는 측정된 물리값·통계에서 투명한 식으로 산출되며, 근거 부족 시 임의 점수를 표시하지 않고 보류합니다.',
  };
}
