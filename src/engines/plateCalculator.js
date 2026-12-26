/**
 * Barbell & Machine Per-Side Plate Loading Calculator.
 * Uses standard IPF/competition color coding for immediate gym readability.
 */

export const STANDARD_PLATES_KG = [25, 20, 15, 10, 5, 2.5, 1.25];

export const PLATE_COLORS = {
  25: { bg: '#dc2626', fg: '#ffffff', label: '빨강' },
  20: { bg: '#2563eb', fg: '#ffffff', label: '파랑' },
  15: { bg: '#eab308', fg: '#111827', label: '노랑' },
  10: { bg: '#16a34a', fg: '#ffffff', label: '초록' },
  5: { bg: '#f8fafc', fg: '#0f172a', label: '흰색' },
  2.5: { bg: '#ef4444', fg: '#ffffff', label: '검정/적' },
  1.25: { bg: '#94a3b8', fg: '#0f172a', label: '실버' },
};

export function calculatePlateLoading(targetKg, options = {}) {
  const {
    barKg = 20,
    availablePlates = STANDARD_PLATES_KG,
    isMachinePerSide = false,
  } = options;

  const target = Number(targetKg);
  const bar = Number.isFinite(Number(barKg)) ? Math.max(0, Number(barKg)) : 20;

  if (!Number.isFinite(target) || target <= 0) {
    return {
      valid: false,
      targetKg: null,
      achievableKg: 0,
      remainderKg: 0,
      barKg: bar,
      perSideKg: 0,
      perSidePlates: [],
      summaryTextKo: '중량을 입력하면 편측 원판 구성을 계산합니다.',
    };
  }

  const effBar = isMachinePerSide ? 0 : bar;
  const totalPlatesKg = Math.max(0, target - effBar);
  const perSideTarget = totalPlatesKg / 2;

  const sorted = [...availablePlates].filter((p) => Number.isFinite(p) && p > 0).sort((a, b) => b - a);
  let rem = Math.round(perSideTarget * 1000) / 1000;
  const perSidePlates = [];
  let loadedPerSide = 0;

  for (const plate of sorted) {
    const count = Math.floor((rem + 1e-6) / plate);
    if (count > 0) {
      perSidePlates.push({
        kg: plate,
        count,
        color: PLATE_COLORS[plate] || { bg: '#475569', fg: '#f8fafc', label: '기타' },
      });
      loadedPerSide += plate * count;
      rem = Math.round((rem - plate * count) * 1000) / 1000;
    }
  }

  const achievableKg = Math.round((effBar + loadedPerSide * 2) * 100) / 100;
  const remainderKg = Math.round((target - achievableKg) * 100) / 100;

  let summaryTextKo;
  if (target < effBar) {
    summaryTextKo = `목표 중량(${target}kg)이 바 무게(${effBar}kg)보다 작습니다.`;
  } else if (perSidePlates.length === 0) {
    summaryTextKo = `빈 바 (${effBar}kg)`;
  } else {
    const parts = perSidePlates.map((p) => `${p.kg}×${p.count}`).join(' + ');
    summaryTextKo = `편측 ${loadedPerSide.toFixed(loadedPerSide % 1 === 0 ? 0 : 2)}kg (${parts})${remainderKg > 0.01 ? ` · 잔여 ${remainderKg}kg` : ''}`;
  }

  return {
    valid: true,
    targetKg: target,
    achievableKg,
    remainderKg,
    barKg: effBar,
    perSideKg: Math.round(loadedPerSide * 100) / 100,
    perSidePlates,
    summaryTextKo,
  };
}
