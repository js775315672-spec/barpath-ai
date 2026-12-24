/**
 * Barbell Focus / Lock Engine.
 * Translates every frame so the tracked barbell point stays dead-center,
 * filling out-of-frame borders with blurred scaled background margins.
 * Never aborts rendering when tracking is lost — holds last valid anchor.
 */

export function resolveLockAnchor(frame, lastValidAnchor, width, height) {
  if (frame && frame.tracked && Number.isFinite(frame.rawX) && Number.isFinite(frame.rawY)) {
    return { x: frame.rawX, y: frame.rawY, isHeld: false };
  }
  if (frame && frame.tracked && Number.isFinite(frame.x) && Number.isFinite(frame.y)) {
    return { x: frame.x, y: frame.y, isHeld: false };
  }
  if (lastValidAnchor && Number.isFinite(lastValidAnchor.x) && Number.isFinite(lastValidAnchor.y)) {
    return { x: lastValidAnchor.x, y: lastValidAnchor.y, isHeld: true };
  }
  return { x: width / 2, y: height / 2, isHeld: true };
}

/**
 * Renders a barbell-locked frame onto ctx from sourceCanvas.
 * Returns the screen transformation helper { toScreenX, toScreenY, anchor, zoom }.
 */
export function renderBarbellLockedFrame(ctx, sourceCanvas, width, height, options = {}) {
  const {
    anchor = { x: width / 2, y: height / 2 },
    zoom = 1.15,
    blurMargins = true,
  } = options;

  const safeZoom = Math.max(0.8, Math.min(2.5, Number.isFinite(zoom) ? zoom : 1.15));
  const cx = width / 2;
  const cy = height / 2;

  ctx.save();
  ctx.clearRect(0, 0, width, height);

  // Fill empty border margins with blurred enlarged background or dark neutral
  if (blurMargins) {
    ctx.save();
    ctx.filter = 'blur(18px) brightness(0.45)';
    const bgScale = 1.12;
    const bgW = width * bgScale;
    const bgH = height * bgScale;
    ctx.drawImage(sourceCanvas, (width - bgW) / 2, (height - bgH) / 2, bgW, bgH);
    ctx.restore();
  } else {
    ctx.fillStyle = '#090c10';
    ctx.fillRect(0, 0, width, height);
  }

  // Draw sharp translated & scaled frame so anchor rests dead-center
  ctx.translate(cx, cy);
  ctx.scale(safeZoom, safeZoom);
  ctx.translate(-anchor.x, -anchor.y);
  ctx.drawImage(sourceCanvas, 0, 0, width, height);
  ctx.restore();

  const toScreenX = (x) => cx + (x - anchor.x) * safeZoom;
  const toScreenY = (y) => cy + (y - anchor.y) * safeZoom;
  return { toScreenX, toScreenY, anchor, zoom: safeZoom };
}

/**
 * Renders split-curtain comparison (Original on left, Analyzed/Locked on right).
 */
export function renderComparisonFrame(ctx, leftCanvas, rightCanvas, width, height, splitRatio = 0.5) {
  const ratio = Math.max(0.05, Math.min(0.95, Number.isFinite(splitRatio) ? splitRatio : 0.5));
  const splitX = Math.round(width * ratio);

  ctx.save();
  ctx.clearRect(0, 0, width, height);

  // Right full layer (Analyzed or Locked)
  ctx.drawImage(rightCanvas, 0, 0, width, height);

  // Left clipped layer (Original)
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, splitX, height);
  ctx.clip();
  ctx.drawImage(leftCanvas, 0, 0, width, height);
  ctx.restore();

  // Divider line
  ctx.strokeStyle = '#facc15';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(splitX, 0);
  ctx.lineTo(splitX, height);
  ctx.stroke();

  // Badges
  ctx.font = 'bold 11px system-ui, sans-serif';
  ctx.fillStyle = 'rgba(9, 12, 16, 0.78)';
  ctx.fillRect(8, 8, 52, 20);
  ctx.fillRect(width - 66, 8, 58, 20);
  ctx.fillStyle = '#f3f4f6';
  ctx.fillText('원본', 18, 22);
  ctx.fillStyle = '#22c55e';
  ctx.fillText('분석', width - 52, 22);

  ctx.restore();
}
