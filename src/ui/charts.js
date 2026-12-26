/**
 * Interactive SVG Chart Renderers:
 * 1. Synchronized Velocity + Joint Angle Timeline Chart (click/drag jumps video frame!)
 * 2. BarPath 2D Trajectory Plot (All / Concentric / Eccentric / Per-rep / Overlay)
 * 3. Load-Velocity Regression Scatter Plot
 * 4. Long-Term Training Trend Line Chart
 */

export function renderSyncChartSVG(container, analysis, currentFrameIdx, options = {}) {
  const {
    showKnee = true,
    showHip = true,
    showTrunk = false,
    showAnkle = false,
    showElbow = false,
    showShoulder = false,
    showForearm = false,
    showAccel = false,
    zoomStartFrac = 0,
    zoomEndFrac = 1,
    onSelectFrame = () => {},
  } = options;

  const frames = analysis?.frames || [];
  if (frames.length < 2) {
    container.innerHTML = `<div class="disclaimer-note">분석 데이터가 없습니다. 영상을 불러와 자동 분석을 실행하세요.</div>`;
    return;
  }

  const W = 680;
  const H = 228;
  const pad = { top: 22, right: 44, bottom: 28, left: 46 };
  const iw = W - pad.left - pad.right;
  const ih = H - pad.top - pad.bottom;

  const fullT0 = frames[0].time ?? 0;
  const fullT1 = frames[frames.length - 1].time ?? 1;
  const fullSpan = Math.max(0.1, fullT1 - fullT0);
  const z0 = Math.max(0, Math.min(0.95, zoomStartFrac));
  const z1 = Math.max(z0 + 0.05, Math.min(1, zoomEndFrac));
  const t0 = fullT0 + z0 * fullSpan;
  const t1 = fullT0 + z1 * fullSpan;
  const dtSpan = Math.max(0.1, t1 - t0);
  const xAt = (t) => pad.left + ((t - t0) / dtSpan) * iw;

  const visFrames = frames.filter((f) => (f.time ?? 0) >= t0 - 0.02 && (f.time ?? 0) <= t1 + 0.02);
  const activeFrames = visFrames.length >= 2 ? visFrames : frames;

  const hasCal = Boolean(analysis.calibration?.mmPerPx);
  const velKey = hasCal ? 'vyMs' : 'vyPxS';
  const vels = activeFrames.map((f) => f[velKey]).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const vMin = vels.length > 0 ? Math.min(-0.2, ...vels) : -1;
  const vMax = vels.length > 0 ? Math.max(0.5, ...vels) : 1;
  const vSpan = Math.max(0.2, vMax - vMin);
  const yVel = (v) => pad.top + ih - ((v - vMin) / vSpan) * ih;
  const yAng = (a) => pad.top + ih - ((Math.max(0, Math.min(180, a))) / 180) * ih;
  const accs = activeFrames.map((f) => f.accMs2).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const aAbsMax = Math.max(2.0, ...accs.map((v) => Math.abs(v)));
  const yAcc = (a) => pad.top + ih - ((Math.max(-aAbsMax, Math.min(aAbsMax, a)) + aAbsMax) / (2 * aAbsMax)) * ih;

  // Build piecewise SVG paths preserving null/lost gaps
  const buildPath = (getter, yFn) => {
    let d = '';
    let pen = false;
    for (let i = 0; i < activeFrames.length; i++) {
      const val = getter(activeFrames[i]);
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        pen = false;
        continue;
      }
      const x = xAt(activeFrames[i].time ?? i / 30).toFixed(1);
      const y = yFn(val).toFixed(1);
      d += pen ? ` L${x},${y}` : ` M${x},${y}`;
      pen = true;
    }
    return d;
  };

  const velPath = buildPath((f) => (f.tracked ? f[velKey] : null), yVel);
  const accPath = showAccel && hasCal ? buildPath((f) => (f.tracked ? f.accMs2 : null), yAcc) : '';
  const kneePath = showKnee ? buildPath((f) => f.pose?.valid ? (f.pose?.angles?.knee ?? null) : null, yAng) : '';
  const hipPath = showHip ? buildPath((f) => f.pose?.valid ? (f.pose?.angles?.hip ?? null) : null, yAng) : '';
  const trunkPath = showTrunk ? buildPath((f) => f.pose?.valid ? (f.pose?.angles?.trunkLean ?? null) : null, yAng) : '';
  const anklePath = showAnkle ? buildPath((f) => f.pose?.valid ? (f.pose?.angles?.ankle ?? null) : null, yAng) : '';
  const elbowPath = showElbow ? buildPath((f) => f.pose?.valid ? (f.pose?.angles?.elbow ?? null) : null, yAng) : '';
  const shoulderPath = showShoulder ? buildPath((f) => f.pose?.valid ? (f.pose?.angles?.shoulder ?? null) : null, yAng) : '';
  const forearmPath = showForearm ? buildPath((f) => f.pose?.valid ? (f.pose?.angles?.forearmVerticalDeg ?? null) : null, yAng) : '';

  // Phase tint bands (concentric green / eccentric blue)
  const concThr = hasCal ? 0.04 : 8;
  let phaseRects = '';
  for (let i = 0; i < activeFrames.length; i++) {
    const f = activeFrames[i];
    if (!f.tracked || !Number.isFinite(f[velKey])) continue;
    const fx = xAt(f.time);
    const fw = Math.max(1.5, iw / Math.max(1, activeFrames.length) + 0.5);
    if (f[velKey] >= concThr) {
      phaseRects += `<rect x="${fx.toFixed(1)}" y="${pad.top}" width="${fw.toFixed(1)}" height="${ih}" fill="rgba(34,197,94,0.06)"/>`;
    } else if (f[velKey] <= -concThr) {
      phaseRects += `<rect x="${fx.toFixed(1)}" y="${pad.top}" width="${fw.toFixed(1)}" height="${ih}" fill="rgba(56,189,248,0.06)"/>`;
    }
  }

  // Grinding background bands
  let grindRects = '';
  for (let i = 0; i < activeFrames.length; i++) {
    if (activeFrames[i].isGrinding) {
      const gx = xAt(activeFrames[i].time);
      const gw = Math.max(2, iw / Math.max(1, activeFrames.length) + 0.5);
      grindRects += `<rect x="${gx.toFixed(1)}" y="${pad.top}" width="${gw.toFixed(1)}" height="${ih}" fill="rgba(239,68,68,0.20)" />`;
    }
  }

  // Lost frame bands
  let lostRects = '';
  for (const seg of analysis.lostSummary?.lostSegments || []) {
    const st = frames[seg.startFrame]?.time ?? fullT0;
    const en = frames[seg.endFrame]?.time ?? fullT0;
    if (en < t0 || st > t1) continue;
    const sx = Math.max(pad.left, xAt(st));
    const ex = Math.min(W - pad.right, xAt(en));
    lostRects += `<rect x="${sx.toFixed(1)}" y="${pad.top}" width="${Math.max(2, ex - sx).toFixed(1)}" height="${ih}" fill="rgba(239,68,68,0.40)" />`;
  }

  // Sticking & 1st-peak markers
  let stickDots = '';
  for (const r of analysis.sticking?.byRep || []) {
    if (r.phases?.firstPeak && r.phases.firstPeak.frameIndex !== null && frames[r.phases.firstPeak.frameIndex]?.[velKey] !== null) {
      const pt = frames[r.phases.firstPeak.frameIndex].time;
      if (pt >= t0 && pt <= t1) {
        stickDots += `<circle cx="${xAt(pt).toFixed(1)}" cy="${yVel(frames[r.phases.firstPeak.frameIndex][velKey]).toFixed(1)}" r="3.4" fill="#4ade80" stroke="#090c10" stroke-width="1" />`;
      }
    }
    if (r.hasStickingPoint && r.frameIndex !== null && frames[r.frameIndex]?.[velKey] !== null) {
      const st = frames[r.frameIndex].time;
      if (st < t0 || st > t1) continue;
      const sx = xAt(st).toFixed(1);
      const sy = yVel(frames[r.frameIndex][velKey]).toFixed(1);
      stickDots += `<circle cx="${sx}" cy="${sy}" r="4.5" fill="#ef4444" stroke="#fff" stroke-width="1.2" />`;
    }
  }

  const zeroY = yVel(0).toFixed(1);
  const curT = frames[Math.min(frames.length - 1, Math.max(0, currentFrameIdx))]?.time ?? fullT0;
  const curX = curT >= t0 && curT <= t1 ? xAt(curT).toFixed(1) : null;

  container.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="속도 및 관절각 동기화 그래프">
      <rect x="0" y="0" width="${W}" height="${H}" fill="#0d121a" rx="6"/>
      ${phaseRects}
      ${grindRects}
      ${lostRects}
      <line x1="${pad.left}" y1="${zeroY}" x2="${W - pad.right}" y2="${zeroY}" stroke="#334155" stroke-dasharray="4 4" stroke-width="1"/>
      <line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${H - pad.bottom}" stroke="#1f2937"/>
      <line x1="${W - pad.right}" y1="${pad.top}" x2="${W - pad.right}" y2="${H - pad.bottom}" stroke="#1f2937"/>
      <text x="${pad.left - 6}" y="${pad.top + 8}" fill="#94a3b8" font-size="10" text-anchor="end">${vMax.toFixed(hasCal ? 2 : 0)}</text>
      <text x="${pad.left - 6}" y="${zeroY}" fill="#94a3b8" font-size="10" text-anchor="end">0</text>
      <text x="${pad.left - 6}" y="${H - pad.bottom}" fill="#94a3b8" font-size="10" text-anchor="end">${vMin.toFixed(hasCal ? 2 : 0)}</text>
      <text x="${pad.left - 6}" y="${pad.top - 7}" fill="#22c55e" font-size="10" text-anchor="end">${hasCal ? 'm/s' : 'px/s'}</text>
      <text x="${pad.left + 4}" y="${pad.top - 7}" fill="#94a3b8" font-size="9.5">상승(초록) · 하강(파랑) · 스티킹/손실(빨강)${accPath ? ' · 가속(주황)' : ''}</text>
      <text x="${W - pad.right + 6}" y="${pad.top + 8}" fill="#38bdf8" font-size="9.5">180°</text>
      <text x="${W - pad.right + 6}" y="${pad.top + ih / 2}" fill="#38bdf8" font-size="9.5">90°</text>
      <text x="${W - pad.right + 6}" y="${H - pad.bottom}" fill="#38bdf8" font-size="9.5">0°</text>
      ${kneePath ? `<path d="${kneePath}" fill="none" stroke="#38bdf8" stroke-width="1.6" opacity="0.88"/>` : ''}
      ${hipPath ? `<path d="${hipPath}" fill="none" stroke="#facc15" stroke-width="1.5" opacity="0.82" stroke-dasharray="4 2"/>` : ''}
      ${trunkPath ? `<path d="${trunkPath}" fill="none" stroke="#cbd5e1" stroke-width="1.4" opacity="0.78"/>` : ''}
      ${anklePath ? `<path d="${anklePath}" fill="none" stroke="#f472b6" stroke-width="1.4" opacity="0.82" stroke-dasharray="2 2"/>` : ''}
      ${elbowPath ? `<path d="${elbowPath}" fill="none" stroke="#38bdf8" stroke-width="1.6" opacity="0.90"/>` : ''}
      ${shoulderPath ? `<path d="${shoulderPath}" fill="none" stroke="#facc15" stroke-width="1.5" opacity="0.85" stroke-dasharray="4 2"/>` : ''}
      ${forearmPath ? `<path d="${forearmPath}" fill="none" stroke="#a78bfa" stroke-width="1.4" opacity="0.82" stroke-dasharray="2 2"/>` : ''}
      ${accPath ? `<path d="${accPath}" fill="none" stroke="#fb923c" stroke-width="1.4" opacity="0.82" stroke-dasharray="3 3"/>` : ''}
      <path d="${velPath}" fill="none" stroke="#22c55e" stroke-width="2.2" stroke-linejoin="round"/>
      ${stickDots}
      ${curX !== null ? `<line x1="${curX}" y1="${pad.top}" x2="${curX}" y2="${H - pad.bottom}" stroke="#f3f4f6" stroke-width="1.5"/>` : ''}
      <text x="${pad.left}" y="${H - 8}" fill="#94a3b8" font-size="10">${t0.toFixed(1)}s</text>
      <text x="${W / 2}" y="${H - 8}" fill="#94a3b8" font-size="10" text-anchor="middle">터치 시 해당 프레임 이동</text>
      <text x="${W - pad.right}" y="${H - 8}" fill="#94a3b8" font-size="10" text-anchor="end">${t1.toFixed(1)}s</text>
    </svg>
  `;

  const svg = container.querySelector('svg');
  if (svg) {
    const pickFrame = (ev) => {
      const rect = svg.getBoundingClientRect();
      const clientX = ev.touches ? ev.touches[0].clientX : ev.clientX;
      const svgX = ((clientX - rect.left) / rect.width) * W;
      const ratio = Math.max(0, Math.min(1, (svgX - pad.left) / iw));
      const targetT = t0 + ratio * dtSpan;
      let bestIdx = 0;
      let bestDiff = Infinity;
      for (let i = 0; i < frames.length; i++) {
        const d = Math.abs((frames[i].time ?? 0) - targetT);
        if (d < bestDiff) {
          bestDiff = d;
          bestIdx = i;
        }
      }
      onSelectFrame(bestIdx);
    };
    svg.addEventListener('pointerdown', (e) => {
      pickFrame(e);
    });
  }
}

export function renderBarPathPlotSVG(container, analysis, filterMode = 'all', selectedRep = 1) {
  const frames = analysis?.frames || [];
  const valid = frames.filter((f) => f.tracked && Number.isFinite(f.stabX) && Number.isFinite(f.stabY));
  if (valid.length < 2) {
    container.innerHTML = `<div class="disclaimer-note">유효한 추적 좌표가 부족합니다.</div>`;
    return;
  }

  const W = 320;
  const H = 260;
  const pad = 24;
  const xs = valid.map((f) => f.stabX);
  const ys = valid.map((f) => f.stabY);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);

  const rangeX = Math.max(40, maxX - minX);
  const rangeY = Math.max(40, maxY - minY);
  const scale = Math.min((W - pad * 2) / rangeX, (H - pad * 2) / rangeY);
  const cxData = (minX + maxX) / 2;
  const cyData = (minY + maxY) / 2;

  const toX = (x) => W / 2 + (x - cxData) * scale;
  const toY = (y) => H / 2 + (y - cyData) * scale;

  const buildSeg = (slice, color, width = 2.4, opacity = 0.95) => {
    let d = '';
    let pen = false;
    for (let i = 0; i < slice.length; i++) {
      const f = slice[i];
      if (!f?.tracked || !Number.isFinite(f.stabX)) { pen = false; continue; }
      d += `${pen ? 'L' : 'M'}${toX(f.stabX).toFixed(1)},${toY(f.stabY).toFixed(1)} `;
      pen = true;
    }
    return d ? `<path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" opacity="${opacity}"/>` : '';
  };

  const refX = toX(analysis.barpath?.refLineX ?? valid[0].stabX);
  let paths = `<line x1="${refX.toFixed(1)}" y1="${pad - 6}" x2="${refX.toFixed(1)}" y2="${H - pad + 6}" stroke="#facc15" stroke-dasharray="5 4" stroke-width="1.4" opacity="0.8"/>`;

  const reps = analysis.vbt?.reps || [];
  const palette = ['#22c55e', '#38bdf8', '#facc15', '#fb923c', '#f472b6', '#a3e635'];

  if (filterMode === 'all') {
    paths += buildSeg(frames, '#22c55e', 2.4, 0.95);
  } else if (filterMode === 'concentric') {
    reps.forEach((r, i) => {
      if (r.concentricStartFrame !== null && r.concentricEndFrame !== null) {
        paths += buildSeg(frames.slice(r.concentricStartFrame, r.concentricEndFrame + 1), palette[i % palette.length], 2.5, 0.95);
      }
    });
  } else if (filterMode === 'eccentric') {
    reps.forEach((r, i) => {
      if (r.eccentricStartFrame !== null && r.eccentricEndFrame !== null) {
        paths += buildSeg(frames.slice(r.eccentricStartFrame, r.eccentricEndFrame + 1), palette[i % palette.length], 2.3, 0.85);
      }
    });
  } else if (filterMode === 'overlay') {
    // Center each rep at its own starting X for trajectory consistency comparison
    reps.forEach((r, i) => {
      const slice = frames.slice(r.startFrame, r.endFrame + 1);
      const first = slice.find((f) => f.tracked);
      if (!first) return;
      const dx = (analysis.barpath?.refLineX ?? first.stabX) - first.stabX;
      const shifted = slice.map((f) => (f.tracked ? { ...f, stabX: f.stabX + dx } : f));
      paths += buildSeg(shifted, palette[i % palette.length], 2.2, 0.82);
    });
  } else if (filterMode === 'single') {
    const rep = reps.find((r) => r.repIndex === selectedRep) || reps[0];
    if (rep) {
      paths += buildSeg(frames.slice(rep.startFrame, rep.endFrame + 1), '#22c55e', 2.8, 1);
    }
  }

  container.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="바패스 2D 궤적 그래프">
      <rect width="${W}" height="${H}" fill="#0d121a" rx="6"/>
      ${paths}
      <text x="10" y="16" fill="#71717a" font-size="10">수직 기준선(노랑) · 실제 경로</text>
    </svg>
  `;
}

export function renderTrendChartSVG(container, points, { label = '', unit = '', color = '#22c55e' } = {}) {
  if (!points || points.length === 0) {
    container.innerHTML = `<div class="disclaimer-note">기록이 부족합니다. 분석 결과를 저장하면 변화 그래프가 표시됩니다.</div>`;
    return;
  }

  const W = 540;
  const H = 165;
  const pad = { top: 20, right: 20, bottom: 26, left: 46 };
  const iw = W - pad.left - pad.right;
  const ih = H - pad.top - pad.bottom;

  const vals = points.map((p) => p.y);
  const minY = Math.min(...vals);
  const maxY = Math.max(...vals);
  const spanY = Math.max(0.05, (maxY - minY) * 1.25 || 0.2);
  const loY = minY - spanY * 0.1;
  const hiY = loY + spanY;

  const xAt = (i) => pad.left + (points.length === 1 ? iw / 2 : (i / (points.length - 1)) * iw);
  const yAt = (v) => pad.top + ih - ((v - loY) / (hiY - loY)) * ih;

  let path = '';
  let dots = '';
  points.forEach((p, i) => {
    const x = xAt(i).toFixed(1);
    const y = yAt(p.y).toFixed(1);
    path += `${i === 0 ? 'M' : 'L'}${x},${y} `;
    dots += `<circle cx="${x}" cy="${y}" r="3.8" fill="${color}"/>`;
    if (points.length <= 8 || i === 0 || i === points.length - 1) {
      dots += `<text x="${x}" y="${Number(y) - 7}" fill="#e2e8f0" font-size="9" text-anchor="middle">${p.y.toFixed(unit === 'kg' ? 0 : 2)}</text>`;
    }
  });

  container.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${label} 추세 그래프">
      <rect width="${W}" height="${H}" fill="#0d121a" rx="6"/>
      <line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${H - pad.bottom}" stroke="#1f2937"/>
      <line x1="${pad.left}" y1="${H - pad.bottom}" x2="${W - pad.right}" y2="${H - pad.bottom}" stroke="#1f2937"/>
      <text x="${pad.left - 6}" y="${pad.top + 8}" fill="#71717a" font-size="10" text-anchor="end">${hiY.toFixed(unit === 'kg' ? 0 : 2)}</text>
      <text x="${pad.left - 6}" y="${H - pad.bottom}" fill="#71717a" font-size="10" text-anchor="end">${loY.toFixed(unit === 'kg' ? 0 : 2)}</text>
      <text x="${pad.left + 4}" y="13" fill="#cbd5e1" font-size="10" font-weight="bold">${label} (${unit})</text>
      <path d="${path}" fill="none" stroke="${color}" stroke-width="2.2"/>
      ${dots}
      <text x="${pad.left}" y="${H - 8}" fill="#71717a" font-size="9">${points[0].label || ''}</text>
      <text x="${W - pad.right}" y="${H - 8}" fill="#71717a" font-size="9" text-anchor="end">${points[points.length - 1].label || ''}</text>
    </svg>
  `;
}

export function renderLVScatterSVG(container, lvProfile) {
  const pts = lvProfile?.points || [];
  if (pts.length === 0) {
    container.innerHTML = `<div class="disclaimer-note">중량과 속도가 기록된 최근(Active) 세트가 쌓이면 개인별 중량-속도 프로파일이 그려집니다.</div>`;
    return;
  }

  const W = 520;
  const H = 190;
  const pad = { top: 20, right: 20, bottom: 28, left: 46 };
  const iw = W - pad.left - pad.right;
  const ih = H - pad.top - pad.bottom;

  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const minX = Math.max(0, Math.min(...xs) - 15);
  const maxX = Math.max(...xs, lvProfile.estimatedE1RM || 0) + 15;
  const minY = 0;
  const maxY = Math.max(1.0, ...ys) + 0.12;

  const xAt = (x) => pad.left + ((x - minX) / Math.max(1, maxX - minX)) * iw;
  const yAt = (y) => pad.top + ih - ((y - minY) / Math.max(0.1, maxY - minY)) * ih;

  let line = '';
  if (lvProfile.predictVelocity) {
    const x1 = minX;
    const x2 = maxX;
    const y1 = Math.max(0, Math.min(maxY, lvProfile.predictVelocity(x1)));
    const y2 = Math.max(0, Math.min(maxY, lvProfile.predictVelocity(x2)));
    line = `<line x1="${xAt(x1).toFixed(1)}" y1="${yAt(y1).toFixed(1)}" x2="${xAt(x2).toFixed(1)}" y2="${yAt(y2).toFixed(1)}" stroke="#38bdf8" stroke-width="2" stroke-dasharray="5 3"/>`;
  }

  const dots = pts.map((p) =>
    `<circle cx="${xAt(p.x).toFixed(1)}" cy="${yAt(p.y).toFixed(1)}" r="4.5" fill="#22c55e" stroke="#090c10" stroke-width="1"/>`
  ).join('');

  const mvtY = yAt(lvProfile.mvt ?? 0.15).toFixed(1);

  container.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="개인별 중량-속도 프로파일">
      <rect width="${W}" height="${H}" fill="#0d121a" rx="6"/>
      <line x1="${pad.left}" y1="${mvtY}" x2="${W - pad.right}" y2="${mvtY}" stroke="#ef4444" stroke-dasharray="3 3" stroke-width="1"/>
      <text x="${W - pad.right - 2}" y="${Number(mvtY) - 4}" fill="#ef4444" font-size="9" text-anchor="end">MVT ${lvProfile.mvt?.toFixed(2)} m/s</text>
      <line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${H - pad.bottom}" stroke="#1f2937"/>
      <line x1="${pad.left}" y1="${H - pad.bottom}" x2="${W - pad.right}" y2="${H - pad.bottom}" stroke="#1f2937"/>
      ${line}
      ${dots}
      <text x="${pad.left - 6}" y="${pad.top + 8}" fill="#71717a" font-size="10" text-anchor="end">${maxY.toFixed(2)}</text>
      <text x="${pad.left - 6}" y="${H - pad.bottom}" fill="#71717a" font-size="10" text-anchor="end">0.00</text>
      <text x="${pad.left}" y="${H - 8}" fill="#71717a" font-size="10">${Math.round(minX)} kg</text>
      <text x="${W - pad.right}" y="${H - 8}" fill="#71717a" font-size="10" text-anchor="end">${Math.round(maxX)} kg</text>
    </svg>
  `;
}

export function renderRepVelocityBarSVG(container, analysis, { onSelectRep = null } = {}) {
  if (!container) return;
  const reps = (analysis?.vbt?.reps || []).filter((r) => !r.isIncomplete && (Number.isFinite(r.peakConcentricVel) || Number.isFinite(r.meanConcentricVel)));
  if (reps.length === 0) {
    container.innerHTML = `<div class="disclaimer-note">거리 보정 완료된 유효 반복이 있으면 반복별 최대·평균 속도 막대 그래프가 표시됩니다.</div>`;
    return;
  }

  const W = 540;
  const H = 178;
  const pad = { top: 22, right: 16, bottom: 28, left: 40 };
  const iw = W - pad.left - pad.right;
  const ih = H - pad.top - pad.bottom;
  const maxV = Math.max(0.5, ...reps.map((r) => Math.max(r.peakConcentricVel || 0, r.meanConcentricVel || 0))) * 1.18;
  const yAt = (v) => pad.top + ih - (Math.max(0, v) / maxV) * ih;
  const slotW = iw / reps.length;
  const barW = Math.min(26, Math.max(8, slotW * 0.28));

  let bars = '';
  reps.forEach((r, idx) => {
    const cx = pad.left + slotW * (idx + 0.5);
    const mv = r.meanConcentricVel ?? 0;
    const pv = r.peakConcentricVel ?? 0;
    const my = yAt(mv);
    const py = yAt(pv);
    const origIdx = (analysis?.vbt?.reps || []).indexOf(r);
    bars += `
      <g class="rep-bar-group" data-bar-rep="${origIdx}" style="cursor:${onSelectRep ? 'pointer' : 'default'}">
        <rect x="${(cx - barW - 2).toFixed(1)}" y="${my.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, pad.top + ih - my).toFixed(1)}" fill="#22c55e" rx="3"/>
        <text x="${(cx - barW / 2 - 2).toFixed(1)}" y="${(my - 4).toFixed(1)}" fill="#86efac" font-size="9" text-anchor="middle">${mv.toFixed(2)}</text>
        <rect x="${(cx + 2).toFixed(1)}" y="${py.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, pad.top + ih - py).toFixed(1)}" fill="#38bdf8" rx="3"/>
        <text x="${(cx + barW / 2 + 2).toFixed(1)}" y="${(py - 4).toFixed(1)}" fill="#7dd3fc" font-size="9" text-anchor="middle">${pv.toFixed(2)}</text>
        <text x="${cx.toFixed(1)}" y="${H - 9}" fill="#cbd5e1" font-size="10" text-anchor="middle">${r.repIndex}회</text>
      </g>
    `;
  });

  container.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="반복별 평균 및 최대 속도 막대 그래프">
      <rect width="${W}" height="${H}" fill="#0d121a" rx="6"/>
      <line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${H - pad.bottom}" stroke="#1f2937"/>
      <line x1="${pad.left}" y1="${H - pad.bottom}" x2="${W - pad.right}" y2="${H - pad.bottom}" stroke="#1f2937"/>
      <text x="${pad.left - 5}" y="${pad.top + 8}" fill="#71717a" font-size="9.5" text-anchor="end">${maxV.toFixed(2)}</text>
      <text x="${pad.left - 5}" y="${H - pad.bottom}" fill="#71717a" font-size="9.5" text-anchor="end">0.00</text>
      <rect x="${pad.left + 6}" y="7" width="8" height="8" fill="#22c55e" rx="1.5"/>
      <text x="${pad.left + 17}" y="14" fill="#94a3b8" font-size="9.5">평균 상승속도 (m/s)</text>
      <rect x="${pad.left + 118}" y="7" width="8" height="8" fill="#38bdf8" rx="1.5"/>
      <text x="${pad.left + 129}" y="14" fill="#94a3b8" font-size="9.5">최대 속도 (Peak V)</text>
      ${bars}
    </svg>
  `;

  if (onSelectRep) {
    container.querySelectorAll('[data-bar-rep]').forEach((el) => {
      el.addEventListener('click', () => onSelectRep(Number(el.dataset.barRep)));
    });
  }
}

export function renderMiniSparklineSVG(container, analysis, currentFrameIdx, { onSelectFrame = null } = {}) {
  if (!container) return;
  const frames = analysis?.frames || [];
  if (frames.length < 2) {
    container.innerHTML = '';
    return;
  }
  const hasCal = Boolean(analysis.calibration?.mmPerPx);
  const key = hasCal ? 'vyMs' : 'vyPxS';
  const vals = frames.map((f) => (f.tracked ? f[key] : null)).filter((v) => Number.isFinite(v));
  const vMin = vals.length ? Math.min(-0.1, ...vals) : -1;
  const vMax = vals.length ? Math.max(0.4, ...vals) : 1;
  const vSpan = Math.max(0.2, vMax - vMin);
  const t0 = frames[0].time ?? 0;
  const tSpan = Math.max(0.1, (frames[frames.length - 1].time ?? 1) - t0);

  const W = 360;
  const H = 50;
  const padX = 4;
  const padY = 5;
  const xAt = (t) => padX + ((t - t0) / tSpan) * (W - padX * 2);
  const yAt = (v) => padY + (H - padY * 2) - ((v - vMin) / vSpan) * (H - padY * 2);

  let d = '';
  let pen = false;
  let grind = '';
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (f.isGrinding) {
      grind += `<rect x="${xAt(f.time).toFixed(1)}" y="0" width="${Math.max(2, W / frames.length).toFixed(1)}" height="${H}" fill="rgba(239,68,68,0.28)"/>`;
    }
    if (!f.tracked || !Number.isFinite(f[key])) { pen = false; continue; }
    d += `${pen ? 'L' : 'M'}${xAt(f.time).toFixed(1)},${yAt(f[key]).toFixed(1)} `;
    pen = true;
  }
  const curT = frames[Math.min(frames.length - 1, Math.max(0, currentFrameIdx))]?.time ?? t0;
  const curX = xAt(curT).toFixed(1);
  const zeroY = yAt(0).toFixed(1);

  container.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="속도 및 스티킹 미니 타임라인">
      <rect width="${W}" height="${H}" fill="#0d121a" rx="5"/>
      ${grind}
      <line x1="0" y1="${zeroY}" x2="${W}" y2="${zeroY}" stroke="#334155" stroke-dasharray="3 3" stroke-width="0.8"/>
      <path d="${d}" fill="none" stroke="#22c55e" stroke-width="1.6" stroke-linejoin="round"/>
      <line x1="${curX}" y1="0" x2="${curX}" y2="${H}" stroke="#f8fafc" stroke-width="1.4"/>
    </svg>
  `;

  if (onSelectFrame) {
    const svg = container.querySelector('svg');
    svg?.addEventListener('pointerdown', (e) => {
      const r = svg.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
      const targetT = t0 + ratio * tSpan;
      let bestIdx = 0;
      let bestDiff = Infinity;
      for (let i = 0; i < frames.length; i++) {
        const diff = Math.abs((frames[i].time ?? 0) - targetT);
        if (diff < bestDiff) { bestDiff = diff; bestIdx = i; }
      }
      onSelectFrame(bestIdx);
    });
  }
}
