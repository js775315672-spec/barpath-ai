/**
 * Synthetic 3-Rep Deadlift Test Video Generator (Canvas -> MediaRecorder WebM).
 * Generates a realistic textured 450mm-scaled bumper plate with:
 * - Natural vertical pull/lowering cycles across 3 reps
 * - Progressive velocity loss & rep-3 mid-shin sticking point
 * - Slight horizontal drift & subtle camera tremor
 * - Articulated lifter silhouette behind the barbell
 * Clearly marked as synthetic demo data for testing & exploration.
 */

export async function generateSyntheticDemoVideo(onProgress = () => {}) {
  const width = 640;
  const height = 480;
  const fps = 24;
  const durationSec = 6.5;
  const totalFrames = Math.round(durationSec * fps);
  const plateRadiusPx = 54; // 108px diameter -> 450mm plate => ~4.17 mm/px

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  // Pre-build static textured gym background for stabilization testing
  const bgCanvas = document.createElement('canvas');
  bgCanvas.width = width + 40;
  bgCanvas.height = height + 40;
  const bCtx = bgCanvas.getContext('2d');
  bCtx.fillStyle = '#141820';
  bCtx.fillRect(0, 0, bgCanvas.width, bgCanvas.height);

  // Wall panels & subtle textured rack uprights in corners for BackgroundStabilizer
  bCtx.strokeStyle = '#242b38';
  bCtx.lineWidth = 2;
  for (let x = 0; x < bgCanvas.width; x += 64) {
    bCtx.beginPath();
    bCtx.moveTo(x, 0);
    bCtx.lineTo(x, bgCanvas.height);
    bCtx.stroke();
  }
  for (let y = 0; y < bgCanvas.height; y += 64) {
    bCtx.beginPath();
    bCtx.moveTo(0, y);
    bCtx.lineTo(bgCanvas.width, y);
    bCtx.stroke();
  }
  // High-contrast corner markers resembling rack holes / wall posters
  const drawMarker = (mx, my) => {
    bCtx.fillStyle = '#2b3446';
    bCtx.fillRect(mx - 14, my - 14, 28, 28);
    bCtx.fillStyle = '#475569';
    bCtx.fillRect(mx - 6, my - 6, 12, 12);
    bCtx.strokeStyle = '#64748b';
    bCtx.strokeRect(mx - 12, my - 12, 24, 24);
  };
  drawMarker(58, 52);
  drawMarker(bgCanvas.width - 58, 52);
  drawMarker(58, bgCanvas.height - 68);
  drawMarker(bgCanvas.width - 58, bgCanvas.height - 68);

  // Lifting platform floor
  bCtx.fillStyle = '#1e2430';
  bCtx.fillRect(0, height - 42, bgCanvas.width, 82);
  bCtx.fillStyle = '#334155';
  bCtx.fillRect(0, height - 42, bgCanvas.width, 4);

  // Trajectory function for 3 reps (progressively slower + slight rep 3 sticking pause)
  const floorY = height - 42 - plateRadiusPx; // 384
  const topY = floorY - 148; // 236 (~62cm ROM)
  const baseX = width / 2 + 12;

  function repProfile(t) {
    // Rep 1: 0.35 -> 1.95 (fast concentric 0.65s, pause 0.25s, ecc 0.70s)
    // Rep 2: 2.25 -> 4.05 (medium concentric 0.80s, pause 0.25s, ecc 0.75s)
    // Rep 3: 4.35 -> 6.25 (slow concentric 1.15s with sticking dip around 45% ROM)
    const smoothstep = (p) => p * p * (3 - 2 * p);
    const evalRep = (start, concDur, holdDur, eccDur, driftPx, hasStick) => {
      if (t < start) return null;
      const lt = t - start;
      if (lt <= concDur) {
        let p = lt / concDur;
        if (hasStick) {
          // Slow down around mid-pull to create realistic sticking point
          p = p - 0.10 * Math.sin(p * Math.PI * 2) * Math.exp(-Math.pow((p - 0.48) / 0.22, 2));
          p = Math.max(0, Math.min(1, p));
        } else {
          p = smoothstep(p);
        }
        const xOff = Math.sin(p * Math.PI) * driftPx;
        return { p, xOff };
      }
      if (lt <= concDur + holdDur) return { p: 1, xOff: 0 };
      if (lt <= concDur + holdDur + eccDur) {
        const ep = smoothstep((lt - concDur - holdDur) / eccDur);
        const p = 1 - ep;
        const xOff = Math.sin(ep * Math.PI) * (driftPx * 0.75);
        return { p, xOff };
      }
      return null;
    };

    const r1 = evalRep(0.35, 0.65, 0.25, 0.70, 8, false);
    if (r1) return r1;
    const r2 = evalRep(2.25, 0.80, 0.25, 0.75, 11, false);
    if (r2) return r2;
    const r3 = evalRep(4.35, 1.15, 0.25, 0.50, 17, true);
    if (r3) return r3;
    return { p: 0, xOff: 0 };
  }

  // Record using canvas MediaRecorder (or fallback gracefully)
  const mime = typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported('video/webm;codecs=vp8')
    ? 'video/webm;codecs=vp8'
    : 'video/webm';

  const stream = canvas.captureStream(fps);
  const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2_500_000 });
  const chunks = [];
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  const blobPromise = new Promise((resolve) => {
    recorder.onstop = () => {
      resolve(new Blob(chunks, { type: mime }));
    };
  });

  recorder.start();

  for (let f = 0; f < totalFrames; f++) {
    const t = f / fps;
    const { p, xOff } = repProfile(t);

    // Subtle camera tremor (~2px)
    const camX = Math.sin(t * 2.1) * 1.8;
    const camY = Math.cos(t * 1.7) * 1.4;

    ctx.drawImage(bgCanvas, -20 + camX, -20 + camY);

    const barX = baseX + xOff + camX;
    const barY = floorY - p * (floorY - topY) + camY;

    // Articulated side-view lifter silhouette behind plate
    const footX = baseX - 10 + camX;
    const footY = height - 42 + camY;
    const ankleX = footX;
    const ankleY = footY - 14;
    const kneeX = ankleX + (1 - p) * 24 + 4;
    const kneeY = ankleY - 78 - p * 4;
    const hipX = footX - 46 + p * 36;
    const hipY = kneeY - 58 - p * 28;
    const shoulderX = barX - 6 + (1 - p) * 10;
    const shoulderY = hipY - 40 - p * 74;

    ctx.save();
    ctx.strokeStyle = '#64748b';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 14;
    // Leg
    ctx.beginPath();
    ctx.moveTo(ankleX, ankleY);
    ctx.lineTo(kneeX, kneeY);
    ctx.lineTo(hipX, hipY);
    ctx.stroke();
    // Torso
    ctx.lineWidth = 18;
    ctx.beginPath();
    ctx.moveTo(hipX, hipY);
    ctx.lineTo(shoulderX, shoulderY);
    ctx.stroke();
    // Arm reaching down to bar
    ctx.lineWidth = 10;
    ctx.strokeStyle = '#94a3b8';
    ctx.beginPath();
    ctx.moveTo(shoulderX, shoulderY);
    ctx.lineTo(barX, barY);
    ctx.stroke();
    // Head
    ctx.fillStyle = '#94a3b8';
    ctx.beginPath();
    ctx.arc(shoulderX + (1 - p) * 10, shoulderY - 24, 15, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // High-contrast textured Olympic 25kg red bumper plate (450mm standard)
    ctx.save();
    ctx.translate(barX, barY);
    // Slight realistic plate rotation
    ctx.rotate(Math.sin(t * 1.1) * 0.12);

    ctx.fillStyle = '#18181b';
    ctx.beginPath();
    ctx.arc(0, 0, plateRadiusPx, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#dc2626';
    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.arc(0, 0, plateRadiusPx - 5, 0, Math.PI * 2);
    ctx.stroke();

    // Inner ribbed texture & white branding arc
    ctx.strokeStyle = '#e5e7eb';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(0, 0, plateRadiusPx * 0.62, -0.7, 0.7);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(0, 0, plateRadiusPx * 0.62, Math.PI - 0.7, Math.PI + 0.7);
    ctx.stroke();

    // Hub / steel sleeve center (great ZNCC tracking anchor)
    ctx.fillStyle = '#9ca3af';
    ctx.beginPath();
    ctx.arc(0, 0, 14, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#111827';
    ctx.beginPath();
    ctx.arc(0, 0, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(-10, -2, 3, 4);
    ctx.fillRect(7, -2, 3, 4);
    ctx.restore();

    // Label watermark
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.font = 'bold 11px system-ui, sans-serif';
    ctx.fillText('DEMO SYNTHETIC · 450mm PLATE', 12, 22);

    onProgress(Math.round(((f + 1) / totalFrames) * 100));
    await new Promise((r) => setTimeout(r, Math.round(1000 / fps)));
  }

  recorder.stop();
  const blob = await blobPromise;
  const file = new File([blob], 'demo_deadlift_3reps.webm', { type: mime });
  return {
    file,
    width,
    height,
    fps,
    durationSec,
    suggestedTarget: { x: baseX, y: floorY },
    suggestedPlateRadiusPx: plateRadiusPx,
    suggestedLoadKg: 180,
    suggestedExerciseId: 'deadlift',
  };
}
