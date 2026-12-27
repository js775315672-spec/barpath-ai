/**
 * Exercise definitions and sport-specific analysis evaluators (10 categories).
 * Distinguishes verified free-weight load recommendation exercises from
 * rail-axis machines and non-load modes, and avoids unverified pass/fail claims.
 */

export const EXERCISE_PROFILES = {
  deadlift: {
    id: 'deadlift',
    nameKo: '데드리프트',
    nameEn: 'DEADLIFT',
    bodyRegion: 'lower',
    primaryJoints: ['hip', 'knee', 'ankle', 'trunkLean'],
    momentArmType: 'lower',
    phaseOrder: 'concentric_first',
    requiresRailAxis: false,
    supportsLoadRecommendation: true,
    mvt: 0.15,
    typicalRomCm: [40, 75],
    stickingZones: [
      { maxPct: 22, label: '초기 상승 구간' },
      { maxPct: 50, label: '중하단 상승 구간' },
      { maxPct: 72, label: '중상단 상승 구간' },
      { maxPct: 101, label: '상단 상승 구간' },
    ],
    focusMetrics: ['수직 이동', '상승속도', '관찰된 저속 구간', '모멘트암(참고)'],
    defaultView: 'side',
    description: '수직 이동 경로, 상승속도·속도손실, 관찰된 저속 시점 및 2D 모멘트암 참고 분석',
  },
  squat: {
    id: 'squat',
    nameKo: '스쿼트',
    nameEn: 'SQUAT',
    bodyRegion: 'lower',
    primaryJoints: ['knee', 'hip', 'ankle', 'trunkLean'],
    momentArmType: 'lower',
    phaseOrder: 'eccentric_first',
    requiresRailAxis: false,
    supportsLoadRecommendation: true,
    mvt: 0.30,
    typicalRomCm: [48, 82],
    stickingZones: [
      { maxPct: 25, label: '하단 반전 직후' },
      { maxPct: 55, label: '중간 상승 구간' },
      { maxPct: 80, label: '중상단 상승 구간' },
      { maxPct: 101, label: '상단 상승 구간' },
    ],
    focusMetrics: ['무릎 내각(2D)', '몸통 기울기', '최저점 프레임', '상승속도'],
    defaultView: 'side',
    description: '최저점 프레임, 측면 2D 무릎 내각, 몸통 기울기 변화와 상승 속도손실률 분석',
  },
  bench: {
    id: 'bench',
    nameKo: '벤치프레스',
    nameEn: 'BENCH PRESS',
    bodyRegion: 'upper',
    primaryJoints: ['shoulder', 'elbow', 'forearmVerticalDeg', 'upperArmDeg'],
    momentArmType: 'upper',
    phaseOrder: 'eccentric_first',
    requiresRailAxis: false,
    supportsLoadRecommendation: true,
    mvt: 0.17,
    typicalRomCm: [25, 52],
    stickingZones: [
      { maxPct: 28, label: '가슴 이탈 직후' },
      { maxPct: 58, label: '중간 밀기 구간' },
      { maxPct: 82, label: '중상단 전환 구간' },
      { maxPct: 101, label: '락아웃 직전 구간' },
    ],
    focusMetrics: ['팔꿈치 내각', '전완 수직 정렬', '어깨·팔꿈치 모멘트암', '터치·락아웃 일관성'],
    defaultView: 'side',
    description: '어깨·팔꿈치·손목 정렬, 가슴 터치-락아웃 경로 일관성, 초기/중간/락아웃 속도 분석',
  },
  ohp: {
    id: 'ohp',
    nameKo: '오버헤드프레스',
    nameEn: 'OVERHEAD PRESS',
    bodyRegion: 'upper',
    primaryJoints: ['shoulder', 'elbow', 'forearmVerticalDeg', 'trunkLean'],
    momentArmType: 'upper',
    phaseOrder: 'concentric_first',
    requiresRailAxis: false,
    supportsLoadRecommendation: true,
    mvt: 0.20,
    typicalRomCm: [45, 78],
    stickingZones: [
      { maxPct: 25, label: '초기 상승 구간' },
      { maxPct: 58, label: '중간 상승 구간' },
      { maxPct: 85, label: '상단 진입 구간' },
      { maxPct: 101, label: '상단 구간' },
    ],
    focusMetrics: ['어깨·팔꿈치 각도', '전완 정렬', '몸통 기울기 보상'],
    defaultView: 'side',
    description: '어깨·팔꿈치 밀기 효율, 수직 이동 거리 및 몸통 기울기 보상 변화량 분석',
  },
  barbell_row: {
    id: 'barbell_row',
    nameKo: '바벨로우',
    nameEn: 'BARBELL ROW',
    bodyRegion: 'upper',
    primaryJoints: ['shoulder', 'elbow', 'trunkLean', 'hip'],
    momentArmType: 'upper',
    phaseOrder: 'concentric_first',
    requiresRailAxis: false,
    supportsLoadRecommendation: true,
    mvt: 0.25,
    typicalRomCm: [25, 60],
    stickingZones: [
      { maxPct: 30, label: '초기 당김 구간' },
      { maxPct: 68, label: '중간 당김 구간' },
      { maxPct: 101, label: '최종 수축 구간' },
    ],
    focusMetrics: ['어깨·팔꿈치 당김', '몸통 고정도', '고관절 각도 유지'],
    defaultView: 'side',
    description: '어깨·팔꿈치 굴곡 범위와 고관절·몸통 각도 유지 여부(반동 보상) 참고 분석',
  },
  rdl: {
    id: 'rdl',
    nameKo: '루마니안 데드리프트',
    nameEn: 'ROMANIAN DEADLIFT',
    bodyRegion: 'lower',
    primaryJoints: ['hip', 'knee', 'trunkLean', 'ankle'],
    momentArmType: 'lower',
    phaseOrder: 'eccentric_first',
    requiresRailAxis: false,
    supportsLoadRecommendation: true,
    mvt: 0.18,
    typicalRomCm: [35, 72],
    stickingZones: [
      { maxPct: 30, label: '하단 힙힌지 전환' },
      { maxPct: 68, label: '중간 신전 구간' },
      { maxPct: 101, label: '상단 락아웃 구간' },
    ],
    focusMetrics: ['고관절 굴곡', '무릎각 유지', '몸통 기울기', '고관절 모멘트암'],
    defaultView: 'side',
    description: '고관절 힌지 가동범위, 무릎각 유지 안정성 및 바벨-고관절 수평거리 분석',
  },
  hack_squat: {
    id: 'hack_squat',
    nameKo: '핵스쿼트',
    nameEn: 'HACK SQUAT',
    bodyRegion: 'lower',
    primaryJoints: ['knee', 'hip', 'ankle', 'trunkLean'],
    momentArmType: 'lower',
    phaseOrder: 'eccentric_first',
    requiresRailAxis: true,
    supportsLoadRecommendation: false,
    supportsMachineRelativeRecommendation: true,
    mvt: 0.28,
    typicalRomCm: [35, 75],
    stickingZones: [
      { maxPct: 30, label: '하단 레일 구간' },
      { maxPct: 65, label: '중간 레일 구간' },
      { maxPct: 101, label: '상단 레일 구간' },
    ],
    focusMetrics: ['레일축 이동거리', '레일 속도', '반복별 비교'],
    defaultView: 'side',
    description: '레일축(A→B) 기준 이동거리·속도 분석 (기구 ID 입력 시 동일 기구 상대 추천)',
  },
  leg_press: {
    id: 'leg_press',
    nameKo: '레그프레스',
    nameEn: 'LEG PRESS',
    bodyRegion: 'lower',
    primaryJoints: ['knee', 'hip', 'ankle', 'trunkLean'],
    momentArmType: 'lower',
    phaseOrder: 'eccentric_first',
    requiresRailAxis: true,
    supportsLoadRecommendation: false,
    supportsMachineRelativeRecommendation: true,
    mvt: 0.28,
    typicalRomCm: [30, 70],
    stickingZones: [
      { maxPct: 30, label: '초기 밀기 구간' },
      { maxPct: 65, label: '중간 레일 구간' },
      { maxPct: 101, label: '상단 밀기 구간' },
    ],
    focusMetrics: ['레일축 이동거리', '밀기 속도', '무릎 내각(2D)'],
    defaultView: 'side',
    description: '레일축(A→B) 기준 발판 이동거리·속도 분석 (기구 ID 입력 시 동일 기구 상대 추천)',
  },
  machine: {
    id: 'machine',
    nameKo: '기타 머신',
    nameEn: 'MACHINE',
    bodyRegion: 'full',
    primaryJoints: ['knee', 'hip', 'shoulder', 'elbow'],
    momentArmType: 'lower',
    phaseOrder: 'concentric_first',
    requiresRailAxis: true,
    supportsLoadRecommendation: false,
    mvt: 0.25,
    typicalRomCm: [20, 80],
    stickingZones: [
      { maxPct: 33, label: '초기 구동 구간' },
      { maxPct: 67, label: '중간 부하 구간' },
      { maxPct: 101, label: '최종 수축 구간' },
    ],
    focusMetrics: ['지정축 이동거리', '속도', '반복별 비교'],
    defaultView: 'side',
    description: '지정축(A→B) 또는 2D 지정점 궤적 비교 (기구 저항 미검증으로 중량 추천 보류)',
  },
  jump: {
    id: 'jump',
    nameKo: '점프',
    nameEn: 'JUMP',
    bodyRegion: 'lower',
    primaryJoints: ['knee', 'hip', 'ankle', 'trunkLean'],
    momentArmType: 'lower',
    phaseOrder: 'jump',
    requiresRailAxis: false,
    supportsLoadRecommendation: false,
    mvt: 0.0,
    typicalRomCm: [20, 110],
    stickingZones: [{ maxPct: 101, label: '추진 구간' }],
    focusMetrics: ['체공시간(수동 확인 권장)', '추정 점프 높이'],
    defaultView: 'side',
    description: '수동 확인 기반 이륙·착지 시점 체공시간 및 점프 높이 추정 (중량 추천 미지원)',
  },
  gait: {
    id: 'gait',
    nameKo: '보행',
    nameEn: 'GAIT',
    bodyRegion: 'lower',
    primaryJoints: ['knee', 'hip', 'ankle', 'trunkLean'],
    momentArmType: 'lower',
    phaseOrder: 'cyclic',
    requiresRailAxis: false,
    supportsLoadRecommendation: false,
    mvt: 0.0,
    typicalRomCm: [5, 30],
    stickingZones: [{ maxPct: 101, label: '관찰 구간' }],
    focusMetrics: ['관절별 ROM', '좌우 가시성', '관절각 변화'],
    defaultView: 'side',
    description: '관절별 ROM과 좌우 가시성 비교 (단일 점 상하 이동을 보행 수로 확정하지 않음)',
  },
  rehab: {
    id: 'rehab',
    nameKo: '일반 재활운동',
    nameEn: 'REHAB',
    bodyRegion: 'full',
    primaryJoints: ['knee', 'hip', 'shoulder', 'elbow'],
    momentArmType: 'lower',
    phaseOrder: 'concentric_first',
    requiresRailAxis: false,
    supportsLoadRecommendation: false,
    mvt: 0.0,
    typicalRomCm: [10, 80],
    stickingZones: [
      { maxPct: 33, label: '초기 범위' },
      { maxPct: 67, label: '중간 범위' },
      { maxPct: 101, label: '최종 범위' },
    ],
    focusMetrics: ['관절별 ROM', '좌우 가시성', '반복 비교'],
    defaultView: 'side',
    description: '관절각 ROM, 좌우 가시성 및 반복별 움직임 비교 (중량 추천 미지원)',
  },
};

export const EXERCISE_LIST = Object.values(EXERCISE_PROFILES);

export function getExerciseProfile(id) {
  return EXERCISE_PROFILES[id] || EXERCISE_PROFILES.deadlift;
}

export function getStickingPhaseLabel(exerciseId, relativeRomPct) {
  const profile = getExerciseProfile(exerciseId);
  const pct = Number.isFinite(relativeRomPct) ? relativeRomPct : 0;
  for (const zone of profile.stickingZones) {
    if (pct <= zone.maxPct) return zone.label;
  }
  return '상단 구간';
}

/**
 * Generates conservative, observation-based insights without unverified pass/fail thresholds.
 */
export function evaluateExerciseSpecifics(exerciseId, frames, reps, poseSummary, bioSummary, calibration, options = {}) {
  const insights = [];
  const profile = getExerciseProfile(exerciseId);
  const railAxis = options.railAxis || null;

  if (profile.requiresRailAxis && !railAxis) {
    insights.push({
      label: '레일축 지정 필요',
      value: '미지정',
      note: '머신 레일 방향(A→B)을 지정하기 전에는 실거리 ROM·속도 계산을 보류합니다.',
      level: 'warn',
    });
  }

  if (exerciseId === 'squat') {
    if (poseSummary && poseSummary.minKneeDeg !== null) {
      insights.push({
        label: '최소 무릎 내각 (2D 측면)',
        value: `${poseSummary.minKneeDeg.toFixed(1)}°`,
        note: '단일 각도만으로 깊이 합격 여부를 판정하지 않습니다.',
        level: 'neutral',
      });
    }
    if (poseSummary && poseSummary.maxTrunkLeanDeg !== null) {
      insights.push({
        label: '최대 몸통 기울기 (2D 추정)',
        value: `${poseSummary.maxTrunkLeanDeg.toFixed(1)}°`,
        note: '수직 기준 절대 각도(촬영 방향에 따른 참고값)',
        level: 'neutral',
      });
    }
  } else if (exerciseId === 'deadlift') {
    if (bioSummary && bioSummary.maxHipMomentArmCm !== null) {
      insights.push({
        label: '최대 고관절 모멘트암 (바벨 기여분)',
        value: `${bioSummary.maxHipMomentArmCm.toFixed(1)} cm`,
        note: '2D 중력 좌표계 기준 바벨 수직선~고관절 수평거리 참고값',
        level: 'neutral',
      });
    }
    if (bioSummary && bioSummary.avgKneeHipLagMs !== null) {
      insights.push({
        label: '무릎-고관절 신전 시차',
        value: `${Math.round(bioSummary.avgKneeHipLagMs)} ms`,
        note: '양수(+): 고관절 최대 각속도 선행 / 음수(-): 무릎 최대 각속도 선행(추정)',
        level: 'neutral',
      });
    }
  } else if (exerciseId === 'bench') {
    if (poseSummary && poseSummary.minElbowDeg !== null) {
      insights.push({
        label: '팔꿈치 내각 범위 (2D 측면)',
        value: `${poseSummary.minElbowDeg.toFixed(1)}° ~ ${poseSummary.maxElbowDeg?.toFixed(1) ?? '—'}°`,
        note: '가슴 터치 시점부터 락아웃까지 2D 추정 각도',
        level: 'neutral',
      });
    }
    if (bioSummary?.avgForearmVerticalDeg !== null && bioSummary?.avgForearmVerticalDeg !== undefined) {
      insights.push({
        label: '전완 수직 정렬 오차 (참고)',
        value: `${bioSummary.avgForearmVerticalDeg.toFixed(1)}°`,
        note: '0°에 가까울수록 수직에 근접 (단일 카메라 2D 추정)',
        level: 'neutral',
      });
    }
    if (bioSummary?.maxShoulderMomentArmCm !== null && bioSummary?.maxShoulderMomentArmCm !== undefined) {
      insights.push({
        label: '어깨 외부 모멘트암 (최대)',
        value: `${bioSummary.maxShoulderMomentArmCm.toFixed(1)} cm`,
        note: '바벨 수직선~어깨 수평거리 (참고 추정값)',
        level: 'neutral',
      });
    }
    const ba = bioSummary?.benchAnalysis;
    if (ba) {
      if (ba.avgInitialDriveVelMs !== null || ba.avgMidVelMs !== null || ba.avgPreLockoutVelMs !== null) {
        insights.push({
          label: '구간별 평균 속도 (초기/중간/락아웃)',
          value: `${ba.avgInitialDriveVelMs?.toFixed(2) ?? '—'} / ${ba.avgMidVelMs?.toFixed(2) ?? '—'} / ${ba.avgPreLockoutVelMs?.toFixed(2) ?? '—'} m/s`,
          note: '가슴 이탈 → 중간 밀기 → 락아웃 직전 속도 흐름',
          level: 'neutral',
        });
      }
      if (ba.touchSpreadCm !== null || ba.lockoutSpreadCm !== null) {
        insights.push({
          label: '터치 / 락아웃 위치 편차',
          value: `${ba.touchSpreadCm?.toFixed(1) ?? '—'} / ${ba.lockoutSpreadCm?.toFixed(1) ?? '—'} cm`,
          note: '반복 간 가슴 터치·락아웃 수평 일관성 (J커브 허용)',
          level: 'neutral',
        });
      }
      if (ba.avgPauseDurationSec !== null) {
        insights.push({
          label: '가슴 정지시간 (평균)',
          value: `${ba.avgPauseDurationSec.toFixed(2)}초`,
          note: ba.bounceRepCount > 0 ? `반동(터치앤고) 추정 ${ba.bounceRepCount}회` : '정지 후 밀어내기 경향',
          level: ba.bounceRepCount > 0 ? 'warn' : 'neutral',
        });
      }
    }
  } else if (exerciseId === 'barbell_row') {
    if (poseSummary && poseSummary.elbowRomDeg !== null) {
      insights.push({
        label: '팔꿈치 굴곡 ROM (2D)',
        value: `${poseSummary.elbowRomDeg.toFixed(1)}°`,
        note: `최소 ${poseSummary.minElbowDeg?.toFixed(1) ?? '—'}° ~ 최대 ${poseSummary.maxElbowDeg?.toFixed(1) ?? '—'}°`,
        level: 'neutral',
      });
    }
    if (poseSummary && poseSummary.trunkRomDeg !== null) {
      insights.push({
        label: '몸통 각도 변화폭 (반동 참고)',
        value: `${poseSummary.trunkRomDeg.toFixed(1)}°`,
        note: '당김 중 상체가 크게 들리는지 참고 확인',
        level: poseSummary.trunkRomDeg > 18 ? 'warn' : 'neutral',
      });
    }
  } else if (exerciseId === 'rdl') {
    if (poseSummary && poseSummary.hipRomDeg !== null) {
      insights.push({
        label: '고관절 굴곡 ROM (2D)',
        value: `${poseSummary.hipRomDeg.toFixed(1)}°`,
        note: `최소 ${poseSummary.minHipDeg?.toFixed(1) ?? '—'}° ~ 최대 ${poseSummary.maxHipDeg?.toFixed(1) ?? '—'}°`,
        level: 'neutral',
      });
    }
    if (poseSummary && poseSummary.kneeRomDeg !== null) {
      insights.push({
        label: '무릎각 변화폭 (힌지 유지)',
        value: `${poseSummary.kneeRomDeg.toFixed(1)}°`,
        note: '루마니안 데드리프트에서는 무릎 각도 변동이 작을수록 힌지 중심',
        level: poseSummary.kneeRomDeg > 25 ? 'warn' : 'neutral',
      });
    }
  } else if (exerciseId === 'ohp') {
    if (poseSummary && poseSummary.trunkRomDeg !== null) {
      insights.push({
        label: '몸통 기울기 변화폭',
        value: `${poseSummary.trunkRomDeg.toFixed(1)}°`,
        note: '절대 기울기만으로 굽힘/과신전 방향을 확정하지 않습니다.',
        level: 'neutral',
      });
    }
    if (bioSummary?.avgForearmVerticalDeg !== null && bioSummary?.avgForearmVerticalDeg !== undefined) {
      insights.push({
        label: '전완 수직 정렬 오차 (참고)',
        value: `${bioSummary.avgForearmVerticalDeg.toFixed(1)}°`,
        note: '바벨~어깨 수직 정렬 참고값',
        level: 'neutral',
      });
    }
  } else if (exerciseId === 'jump') {
    const validJumps = reps.filter((r) => Number.isFinite(r.flightTimeSec) && r.flightTimeSec > 0.12);
    if (validJumps.length > 0) {
      const best = validJumps.reduce((a, b) => (b.jumpHeightCm > a.jumpHeightCm ? b : a), validJumps[0]);
      insights.push({
        label: '최대 체공시간 / 추정 점프 높이',
        value: `${best.flightTimeSec.toFixed(2)}s · ${best.jumpHeightCm !== null ? `${best.jumpHeightCm.toFixed(1)} cm` : '—'}`,
        note: '이륙·착지 시점은 사용자 확인이 필요합니다 (h = g·t²/8 가정).',
        level: 'neutral',
      });
    }
  } else if (exerciseId === 'gait' || exerciseId === 'rehab') {
    if (poseSummary && poseSummary.kneeRomDeg !== null) {
      insights.push({
        label: '관찰된 무릎 내각 ROM',
        value: `${poseSummary.kneeRomDeg.toFixed(1)}°`,
        note: `최소 ${poseSummary.minKneeDeg?.toFixed(1) ?? '—'}° ~ 최대 ${poseSummary.maxKneeDeg?.toFixed(1) ?? '—'}°`,
        level: 'neutral',
      });
    }
    if (poseSummary && poseSummary.avgKneeAsymmetryDeg !== null) {
      insights.push({
        label: '좌우 무릎 내각 차이 평균',
        value: `${poseSummary.avgKneeAsymmetryDeg.toFixed(1)}°`,
        note: '단일 카메라 가시성 차이에 따른 참고값',
        level: 'neutral',
      });
    }
  } else if (profile.requiresRailAxis) {
    insights.push({
      label: '머신 중량 환산 안내',
      value: '보류',
      note: '기구 저항·레버 비가 미검증되어 파워·토크·e1RM·증량 추천을 비활성화했습니다.',
      level: 'neutral',
    });
  }

  if (!calibration || !calibration.mmPerPx) {
    insights.push({
      label: '거리 보정 안내',
      value: '미보정',
      note: '450mm 원판 또는 두 지점 거리를 보정하면 실제 cm·m/s 값이 계산됩니다.',
      level: 'warn',
    });
  }

  return { profile, insights };
}
