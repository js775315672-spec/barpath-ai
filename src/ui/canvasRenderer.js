/**
 * Main Canvas Overlay Renderer.
 * Draws:
 * - Video frame (Normal / Barbell-Locked / Split Comparison)
 * - BarPath trajectory (never connects across lost-tracking gaps!)
 * - Grinding/sticking segments in red
 * - Vertical & horizontal reference lines in yellow
 * - MediaPipe 33-point AI skeleton & joint angles in sky blue
 * - Horizontal moment arm & barbell line of action
 * - Live instrument HUD badge overlay
 * - 3x precision magnifier loupe during target/calibration selection
 * - Plate auto-detection candidate rings & manual 3-point angle overlay
 */

import { POSE_CONNECTIONS } from '../engines/poseAI.js';
import { renderBarbellLockedFrame, renderComparisonFrame, resolveLockAnchor } from '../engines/barbellLock.js';
import { projectBaselineSkeletonToFrame } from '../engines/poseBaseline.js';
import { fmtDeg, fmtPct, fmtVel } from '../utils/format.js';

export function renderOverlayFrame(ctx, sourceCanvas, width, height, frameIdx, state, options = {}) {
  const {
    forceLocked = null,
    overrideLastValidAnchor = null,
    forExport = false,
    videoDisplayCtx = null,
    allowLoupePixels = true,
    sampledFrame = null,
    effectiveFrameIdx = null,
    overlayOverrides = null,
    showWatermark = false,
  } = options;

  const analysis = state.analysis;
  const resolvedFrameIdx = Number.isFinite(effectiveFrameIdx) ? effectiveFrameIdx : frameIdx;
  const frame = sampledFrame !== null ? sampledFrame : (analysis?.frames?.[resolvedFrameIdx] || null);
  const overlays = overlayOverrides ? { ...(state.overlays || {}), ...overlayOverrides } : (state.overlays || {});
  const isLocked = forceLocked !== null ? forceLocked : Boolean(state.barbellLock);
  const showCompare = forceLocked === null && !forExport && Boolean(state.compareMode);
  const separatedLayers = Boolean(videoDisplayCtx);

  // Resolution-independent scaling from analysis space -> output render canvas space
  const analysisW = Number.isFinite(analysis?.width) && analysis.width > 0 ? analysis.width : width;
  const analysisH = Number.isFinite(analysis?.height) && analysis.height > 0 ? analysis.height : height;
  const sx = analysisW > 0 ? width / analysisW : 1;
  const sy = analysisH > 0 ? height / analysisH : 1;
  const uiScale = forExport ? Math.max(1, Math.min(width, height) / 480) : 1;
  const toOutX = (x) => x * sx;
  const toOutY = (y) => y * sy;

  // Offscreen buffer for analyzed frame when split compare is active
  const drawAnalyzed = (targetCtx, lockEnabled) => {
    let mapX = toOutX;
    let mapY = toOutY;

    if (lockEnabled) {
      let lastAnchor = overrideLastValidAnchor;
      if (!lastAnchor && analysis?.frames) {
        for (let k = Math.min(analysis.frames.length - 1, resolvedFrameIdx); k >= 0; k--) {
          const fk = analysis.frames[k];
          if (fk?.tracked && Number.isFinite(fk.rawX) && Number.isFinite(fk.rawY)) {
            lastAnchor = { x: fk.rawX, y: fk.rawY };
            break;
          }
        }
      }
      const rawAnchor = resolveLockAnchor(frame, lastAnchor, analysisW, analysisH);
      const scaledAnchor = { x: rawAnchor.x * sx, y: rawAnchor.y * sy, isHeld: rawAnchor.isHeld };
      if (separatedLayers) {
        const tf = renderBarbellLockedFrame(videoDisplayCtx, sourceCanvas, width, height, {
          anchor: scaledAnchor,
          zoom: state.lockZoom ?? 1.15,
          blurMargins: state.blurMargins !== false,
        });
        mapX = (x) => tf.toScreenX(x * sx);
        mapY = (y) => tf.toScreenY(y * sy);
        targetCtx.clearRect(0, 0, width, height);
      } else {
        const tf = renderBarbellLockedFrame(targetCtx, sourceCanvas, width, height, {
          anchor: scaledAnchor,
          zoom: state.lockZoom ?? 1.15,
          blurMargins: state.blurMargins !== false,
        });
        mapX = (x) => tf.toScreenX(x * sx);
        mapY = (y) => tf.toScreenY(y * sy);
      }
    } else if (separatedLayers) {
      videoDisplayCtx.save();
      videoDisplayCtx.clearRect(0, 0, width, height);
      videoDisplayCtx.drawImage(sourceCanvas, 0, 0, width, height);
      videoDisplayCtx.restore();
      targetCtx.clearRect(0, 0, width, height);
    } else {
      targetCtx.save();
      targetCtx.clearRect(0, 0, width, height);
      targetCtx.drawImage(sourceCanvas, 0, 0, width, height);
      targetCtx.restore();
    }

    // 1. Reference vertical & horizontal lines (Yellow)
    if (overlays.refLines && analysis?.barpath?.refLineX !== null && analysis?.barpath?.refLineX !== undefined) {
      const rx = mapX(analysis.barpath.refLineX);
      const ry = mapY(analysis.barpath.refLineY);
      targetCtx.save();
      targetCtx.strokeStyle = 'rgba(250, 204, 21, 0.72)';
      targetCtx.lineWidth = 1.6 * uiScale;
      targetCtx.setLineDash([6 * uiScale, 5 * uiScale]);
      targetCtx.beginPath();
      targetCtx.moveTo(rx, 0);
      targetCtx.lineTo(rx, height);
      targetCtx.stroke();
      if (Number.isFinite(ry)) {
        targetCtx.strokeStyle = 'rgba(250, 204, 21, 0.4)';
        targetCtx.beginPath();
        targetCtx.moveTo(0, ry);
        targetCtx.lineTo(width, ry);
        targetCtx.stroke();
      }
      targetCtx.restore();
    }

    // 2. BarPath trajectory up to current frame
    // - Full path: thin translucent line (past reps faint)
    // - Active rep: thick opaque line
    // - Concentric (up): green (#22c55e), Eccentric (down): blue (#38bdf8)
    // - Grinding: red (#ef4444), Low confidence (<0.72): yellow (#facc15)
    // - Lost tracking: broken gap (NEVER bridged!)
    if (overlays.barpath && analysis?.frames?.length > 1) {
      targetCtx.save();
      targetCtx.lineCap = 'round';
      targetCtx.lineJoin = 'round';
      const totalFrames = analysis.frames.length;
      const limit = Math.min(totalFrames - 1, Math.max(0, resolvedFrameIdx));
      const activeRep = analysis?.vbt?.reps?.find(
        (r) => resolvedFrameIdx >= r.startFrame && resolvedFrameIdx <= r.endFrame
      ) || null;

      const drawSegment = (i, styleOpts) => {
        const prev = analysis.frames[i - 1];
        const curr = analysis.frames[i];
        if (!prev?.tracked || !curr?.tracked) return;
        const px = mapX(prev.rawX ?? prev.x);
        const py = mapY(prev.rawY ?? prev.y);
        const cx = mapX(curr.rawX ?? curr.x);
        const cy = mapY(curr.rawY ?? curr.y);
        if (!Number.isFinite(px) || !Number.isFinite(cx)) return;
        if (Math.hypot(cx - px, cy - py) > Math.max(60, 0.15 * Math.hypot(width, height))) return;

        const isGrind = overlays.sticking && (curr.isGrinding || prev.isGrinding);
        const isLowConf = (curr.confidence ?? 1) < 0.72 || (prev.confidence ?? 1) < 0.72;
        const isEcc = Number.isFinite(curr.vyMs)
          ? curr.vyMs < -0.04
          : (Number.isFinite(curr.vyPxS) ? curr.vyPxS < -8 : (cy > py + 0.5));

        let color = isEcc ? '#38bdf8' : '#22c55e';
        if (isLowConf) color = '#facc15';
        if (isGrind) color = '#ef4444';

        targetCtx.strokeStyle = color;
        targetCtx.lineWidth = styleOpts.lineWidth * uiScale;
        targetCtx.globalAlpha = styleOpts.alpha;
        targetCtx.beginPath();
        targetCtx.moveTo(px, py);
        targetCtx.lineTo(cx, cy);
        targetCtx.stroke();
      };

      // Pass A: Full subtle context path (future/past overview as thin faint line)
      for (let i = 1; i < totalFrames; i++) {
        if (i <= limit) continue;
        drawSegment(i, { lineWidth: 1.2, alpha: 0.22 });
      }

      // Pass B: Past traveled path (previous reps translucent)
      for (let i = 1; i <= limit; i++) {
        const inActiveRep = activeRep && i >= activeRep.startFrame && i <= activeRep.endFrame;
        if (inActiveRep) continue;
        drawSegment(i, { lineWidth: 1.8, alpha: 0.36 });
      }

      // Pass C: Active rep path (bold opaque line)
      if (activeRep) {
        const repEnd = Math.min(limit, activeRep.endFrame);
        for (let i = Math.max(1, activeRep.startFrame + 1); i <= repEnd; i++) {
          drawSegment(i, { lineWidth: 3.4, alpha: 0.98 });
        }
      }

      targetCtx.globalAlpha = 1;

      // Mark lost-tracking boundaries as hollow red circles (gap left empty)
      const lostSet = new Set(
        analysis.lostSummary?.lostSegments?.map((s) => Math.max(0, s.startFrame - 1)) || []
      );
      for (const li of lostSet) {
        if (li <= limit && analysis.frames[li]?.tracked) {
          const lx = mapX(analysis.frames[li].rawX);
          const ly = mapY(analysis.frames[li].rawY);
          targetCtx.strokeStyle = '#ef4444';
          targetCtx.lineWidth = 2 * uiScale;
          targetCtx.beginPath();
          targetCtx.arc(lx, ly, 6 * uiScale, 0, Math.PI * 2);
          targetCtx.stroke();
        }
      }
      targetCtx.restore();
    }

    // 3. Moment arm & barbell vertical line of action (region-aware: shoulder/elbow for upper, hip for lower)
    const isUpperEx = analysis?.exerciseConfig?.bodyRegion === 'upper';
    const maJointKey = isUpperEx ? 'shoulder' : 'hip';
    const maJoint = frame?.pose?.valid ? frame?.pose?.joints?.[maJointKey] : null;
    if (overlays.momentArm && frame?.tracked && maJoint) {
      const bx = mapX(frame.rawX ?? frame.x);
      const by = mapY(frame.rawY ?? frame.y);
      const jx = mapX(maJoint.x);
      const jy = mapY(maJoint.y);
      targetCtx.save();
      targetCtx.strokeStyle = 'rgba(250, 204, 21, 0.85)';
      targetCtx.lineWidth = 1.8 * uiScale;
      targetCtx.setLineDash([4 * uiScale, 3 * uiScale]);
      targetCtx.beginPath();
      targetCtx.moveTo(bx, by);
      targetCtx.lineTo(bx, jy);
      targetCtx.stroke();
      targetCtx.setLineDash([]);
      targetCtx.beginPath();
      targetCtx.moveTo(bx, jy);
      targetCtx.lineTo(jx, jy);
      targetCtx.stroke();
      const maCm = isUpperEx ? frame.bio?.shoulderMomentArmCm : frame.bio?.hipMomentArmCm;
      if (Number.isFinite(maCm)) {
        targetCtx.fillStyle = '#facc15';
        targetCtx.font = `bold ${Math.round(11 * uiScale)}px ui-monospace, monospace`;
        targetCtx.fillText(`${isUpperEx ? '어깨 ' : ''}${maCm.toFixed(1)}cm`, (bx + jx) / 2 - 22 * uiScale, jy - 6 * uiScale);
      }
      targetCtx.restore();
    }

    // 4. MediaPipe 33-point AI Skeleton (Observed = Cyan, Interpolated = Amber dashed) — ONLY when pose.valid === true!
    const lmOk = (pt) => pt && !pt.occluded && !pt.rejected && (pt.visibility ?? 1) >= 0.42 && (pt.presence ?? 1) >= 0.38;
    if (overlays.skeleton && frame?.pose?.valid && frame?.pose?.landmarks) {
      const lms = frame.pose.landmarks;
      const isFrameInterp = Boolean(frame.pose.interpolated);
      targetCtx.save();
      targetCtx.lineWidth = 2.4 * uiScale;
      for (const [a, b] of POSE_CONNECTIONS) {
        const pa = lms[a];
        const pb = lms[b];
        if (!lmOk(pa) || !lmOk(pb)) continue;
        const linkInterp = isFrameInterp || Boolean(pa.interpolated || pb.interpolated);
        targetCtx.strokeStyle = linkInterp ? 'rgba(251, 191, 36, 0.78)' : 'rgba(56, 189, 248, 0.88)';
        targetCtx.setLineDash(linkInterp ? [4 * uiScale, 3 * uiScale] : []);
        targetCtx.beginPath();
        targetCtx.moveTo(mapX(pa.x), mapY(pa.y));
        targetCtx.lineTo(mapX(pb.x), mapY(pb.y));
        targetCtx.stroke();
      }
      targetCtx.setLineDash([]);
      for (const id of [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32]) {
        const p = lms[id];
        if (!lmOk(p)) continue;
        const ptInterp = isFrameInterp || Boolean(p.interpolated);
        targetCtx.beginPath();
        targetCtx.arc(mapX(p.x), mapY(p.y), 3.4 * uiScale, 0, Math.PI * 2);
        targetCtx.fillStyle = ptInterp ? '#fbbf24' : '#38bdf8';
        targetCtx.fill();
        if (ptInterp) {
          targetCtx.strokeStyle = 'rgba(255,255,255,0.8)';
          targetCtx.lineWidth = 1.0 * uiScale;
          targetCtx.stroke();
        }
      }
      // Highlight manual joint overrides with crisp white ring
      if (frame.pose.joints) {
        for (const pt of Object.values(frame.pose.joints)) {
          if (!pt?.manual || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
          targetCtx.beginPath();
          targetCtx.arc(mapX(pt.x), mapY(pt.y), 5.0 * uiScale, 0, Math.PI * 2);
          targetCtx.fillStyle = '#ffffff';
          targetCtx.fill();
          targetCtx.strokeStyle = '#0f172a';
          targetCtx.lineWidth = 1.4 * uiScale;
          targetCtx.stroke();
        }
      }
      targetCtx.restore();
    }

    // 4a. Distinct sparse optical flow visual estimates (purple dashed ring, NEVER connected as measured bones)
    if (overlays.skeleton && frame?.pose?.flowJoints) {
      targetCtx.save();
      targetCtx.strokeStyle = '#c084fc';
      targetCtx.fillStyle = 'rgba(192, 132, 252, 0.35)';
      targetCtx.lineWidth = 1.6 * uiScale;
      targetCtx.setLineDash([2.5 * uiScale, 2.5 * uiScale]);
      for (const fp of Object.values(frame.pose.flowJoints)) {
        if (!fp || !Number.isFinite(fp.x) || !Number.isFinite(fp.y)) continue;
        targetCtx.beginPath();
        targetCtx.arc(mapX(fp.x), mapY(fp.y), 4.2 * uiScale, 0, Math.PI * 2);
        targetCtx.fill();
        targetCtx.stroke();
      }
      targetCtx.restore();
    }

    // 4b. Personal baseline ghost skeleton (Optimal / Actual at matched ROM%)
    if (overlays.baselinePose && frame?.pose?.valid && analysis?.poseComparison?.available) {
      const bCps = analysis.poseComparison.baselineCheckpoints;
      const activeRep = analysis?.vbt?.reps?.find(
        (r) => resolvedFrameIdx >= r.startFrame && resolvedFrameIdx <= r.endFrame
      );
      let romPct = 50;
      if (activeRep && activeRep.concentricStartFrame !== null && activeRep.concentricEndFrame !== null && activeRep.concentricEndFrame > activeRep.concentricStartFrame) {
        const span = Math.max(1, activeRep.concentricEndFrame - activeRep.concentricStartFrame);
        romPct = Math.max(0, Math.min(100, ((resolvedFrameIdx - activeRep.concentricStartFrame) / span) * 100));
      }
      const cps = [0, 25, 50, 75, 100];
      const nearestPct = cps.reduce((a, b) => (Math.abs(b - romPct) < Math.abs(a - romPct) ? b : a), 50);
      const bCp = bCps?.[nearestPct] ?? bCps?.[String(nearestPct)] ?? Object.values(bCps || {})[0];
      const proj = projectBaselineSkeletonToFrame(bCp, frame, analysis.exerciseConfig);
      if (proj) {
        const GHOST_LINKS = [['shoulder', 'elbow'], ['elbow', 'wrist'], ['shoulder', 'hip'], ['hip', 'knee'], ['knee', 'ankle']];
        targetCtx.save();
        targetCtx.strokeStyle = 'rgba(250, 204, 21, 0.85)';
        targetCtx.lineWidth = 2.0 * uiScale;
        targetCtx.setLineDash([5 * uiScale, 4 * uiScale]);
        for (const [ka, kb] of GHOST_LINKS) {
          if (!proj[ka] || !proj[kb]) continue;
          targetCtx.beginPath();
          targetCtx.moveTo(mapX(proj[ka].x), mapY(proj[ka].y));
          targetCtx.lineTo(mapX(proj[kb].x), mapY(proj[kb].y));
          targetCtx.stroke();
        }
        targetCtx.setLineDash([]);
        targetCtx.fillStyle = 'rgba(250, 204, 21, 0.90)';
        for (const pt of Object.values(proj)) {
          targetCtx.beginPath();
          targetCtx.arc(mapX(pt.x), mapY(pt.y), 3.0 * uiScale, 0, Math.PI * 2);
          targetCtx.fill();
        }
        const tagPt = proj.shoulder || proj.hip;
        if (tagPt) {
          targetCtx.font = `bold ${Math.round(9.5 * uiScale)}px system-ui, sans-serif`;
          targetCtx.fillText(`기준 자세 (${nearestPct}%)`, mapX(tagPt.x) - 34 * uiScale, mapY(tagPt.y) - 10 * uiScale);
        }
        targetCtx.restore();
      }
    }

    // 5. Joint angles overlay (Sky Blue) — region-specific & gated on pose.valid
    if (overlays.jointAngles && frame?.pose?.valid && frame?.pose?.joints && frame?.pose?.angles) {
      const { joints, angles } = frame.pose;
      const fontPx = Math.round(11 * uiScale);
      const label = (pt, txt) => {
        if (!pt || !txt) return;
        const sxPt = mapX(pt.x) + 8 * uiScale;
        const syPt = mapY(pt.y) - 6 * uiScale;
        targetCtx.font = `bold ${fontPx}px ui-monospace, monospace`;
        const w = targetCtx.measureText(txt).width + 6 * uiScale;
        targetCtx.fillStyle = 'rgba(9, 12, 16, 0.78)';
        targetCtx.fillRect(sxPt - 3 * uiScale, syPt - fontPx, w, fontPx + 4 * uiScale);
        targetCtx.fillStyle = '#38bdf8';
        targetCtx.fillText(txt, sxPt, syPt);
      };
      targetCtx.save();
      if (isUpperEx) {
        if (angles.shoulder !== null) label(joints.shoulder, `어깨 ${Math.round(angles.shoulder)}°`);
        if (angles.elbow !== null) label(joints.elbow, `팔꿈치 ${Math.round(angles.elbow)}°`);
        if (angles.forearmVerticalDeg !== null && joints.wrist) label(joints.wrist, `전완 ${Math.round(angles.forearmVerticalDeg)}°`);
      } else {
        if (angles.knee !== null) label(joints.knee, `무릎 ${Math.round(angles.knee)}°`);
        if (angles.hip !== null) label(joints.hip, `엉덩 ${Math.round(angles.hip)}°`);
        if (angles.trunkLean !== null && joints.shoulder) label(joints.shoulder, `몸통 ${Math.round(angles.trunkLean)}°`);
        if (angles.elbow !== null) label(joints.elbow, `팔꿈치 ${Math.round(angles.elbow)}°`);
      }
      targetCtx.restore();
    }

    // 6. Tracked target reticle + optional LIFT-style corner-bracket plate box
    if (frame) {
      if (frame.tracked && Number.isFinite(frame.rawX) && Number.isFinite(frame.rawY)) {
        const tx = mapX(frame.rawX);
        const ty = mapY(frame.rawY);
        const isLowConf = (frame.confidence ?? 1) < 0.72;
        const isEcc = Number.isFinite(frame.vyMs) ? frame.vyMs < -0.04 : (Number.isFinite(frame.vyPxS) && frame.vyPxS < -8);
        const isSticking = Boolean(overlays.sticking && frame.isGrinding);
        let color = isEcc ? '#38bdf8' : '#22c55e';
        if (isLowConf) color = '#facc15';
        if (frame.isGrinding && overlays.sticking !== false) color = '#ef4444';

        targetCtx.save();
        // Optional corner-bracket plate detection box + circular perimeter
        if (overlays.plateBox !== false) {
          const calDiamPx = analysis?.calibration?.diameterPx ?? state.calibration?.diameterPx;
          const plateRad = Number.isFinite(calDiamPx) && calDiamPx > 8
            ? (calDiamPx / 2) * sx * (lockEnabled ? (state.lockZoom ?? 1.15) : 1)
            : 28 * uiScale;
          const boxHalf = Math.min(Math.max(20 * uiScale, plateRad * 1.06), Math.min(width, height) * 0.28);
          const corner = Math.max(7 * uiScale, boxHalf * 0.28);

          targetCtx.strokeStyle = isSticking ? 'rgba(239,68,68,0.75)' : isLowConf ? 'rgba(250,204,21,0.72)' : 'rgba(248,250,252,0.78)';
          targetCtx.lineWidth = 1.6 * uiScale;
          // Outer plate circle
          targetCtx.setLineDash([4 * uiScale, 3 * uiScale]);
          targetCtx.beginPath();
          targetCtx.arc(tx, ty, Math.min(boxHalf * 0.94, plateRad), 0, Math.PI * 2);
          targetCtx.stroke();
          targetCtx.setLineDash([]);
          // 4 corner brackets
          const xL = tx - boxHalf; const xR = tx + boxHalf;
          const yT = ty - boxHalf; const yB = ty + boxHalf;
          targetCtx.beginPath();
          targetCtx.moveTo(xL, yT + corner); targetCtx.lineTo(xL, yT); targetCtx.lineTo(xL + corner, yT);
          targetCtx.moveTo(xR - corner, yT); targetCtx.lineTo(xR, yT); targetCtx.lineTo(xR, yT + corner);
          targetCtx.moveTo(xL, yB - corner); targetCtx.lineTo(xL, yB); targetCtx.lineTo(xL + corner, yB);
          targetCtx.moveTo(xR - corner, yB); targetCtx.lineTo(xR, yB); targetCtx.lineTo(xR, yB - corner);
          targetCtx.stroke();
          if (Number.isFinite(frame.confidence)) {
            const confTxt = `${Math.round(frame.confidence * 100)}%`;
            const cFont = Math.round(9 * uiScale);
            targetCtx.font = `bold ${cFont}px ui-monospace, monospace`;
            const cw = targetCtx.measureText(confTxt).width + 6 * uiScale;
            const bx = Math.max(2, Math.min(width - cw - 2, xL));
            const by = Math.max(2, yT - cFont - 5 * uiScale);
            targetCtx.fillStyle = 'rgba(9,12,16,0.78)';
            targetCtx.fillRect(bx, by, cw, cFont + 4 * uiScale);
            targetCtx.fillStyle = color;
            targetCtx.fillText(confTxt, bx + 3 * uiScale, by + cFont + 1 * uiScale);
          }
        }

        if (isSticking) {
          targetCtx.strokeStyle = 'rgba(239, 68, 68, 0.55)';
          targetCtx.lineWidth = 3.2 * uiScale;
          targetCtx.beginPath();
          targetCtx.arc(tx, ty, 20 * uiScale, 0, Math.PI * 2);
          targetCtx.stroke();
        }
        targetCtx.strokeStyle = color;
        targetCtx.lineWidth = 2.4 * uiScale;
        targetCtx.beginPath();
        targetCtx.arc(tx, ty, 11 * uiScale, 0, Math.PI * 2);
        targetCtx.stroke();
        // Precision crosshair ticks centered on plate
        targetCtx.lineWidth = 1.4 * uiScale;
        targetCtx.beginPath();
        targetCtx.moveTo(tx - 16 * uiScale, ty);
        targetCtx.lineTo(tx - 6 * uiScale, ty);
        targetCtx.moveTo(tx + 6 * uiScale, ty);
        targetCtx.lineTo(tx + 16 * uiScale, ty);
        targetCtx.moveTo(tx, ty - 16 * uiScale);
        targetCtx.lineTo(tx, ty - 6 * uiScale);
        targetCtx.moveTo(tx, ty + 6 * uiScale);
        targetCtx.lineTo(tx, ty + 16 * uiScale);
        targetCtx.stroke();
        targetCtx.fillStyle = color;
        targetCtx.beginPath();
        targetCtx.arc(tx, ty, 3 * uiScale, 0, Math.PI * 2);
        targetCtx.fill();

        // Active rep number badge synced to current frame
        const activeRep = analysis?.vbt?.reps?.find(
          (r) => resolvedFrameIdx >= r.startFrame && resolvedFrameIdx <= r.endFrame
        );
        if (activeRep || isSticking) {
          const lp = frame.liftPhase?.labelKo;
          const phaseTxt = isSticking ? '스티킹' : (lp && lp !== '대기' ? lp : (isEcc ? '하강' : '상승'));
          const repLabel = activeRep ? `${activeRep.repIndex}회 ${phaseTxt}` : '스티킹';
          const badgeFont = Math.round(10 * uiScale);
          targetCtx.font = `bold ${badgeFont}px system-ui, sans-serif`;
          const lw = targetCtx.measureText(repLabel).width + 8 * uiScale;
          const bh = Math.round(16 * uiScale);
          targetCtx.fillStyle = isSticking ? 'rgba(127, 29, 29, 0.92)' : 'rgba(9, 12, 16, 0.88)';
          targetCtx.fillRect(tx + 13 * uiScale, ty - bh - 3 * uiScale, lw, bh);
          targetCtx.fillStyle = isSticking ? '#fecaca' : color;
          targetCtx.fillText(repLabel, tx + 17 * uiScale, ty - 7 * uiScale);
        }
        targetCtx.restore();
      } else {
        targetCtx.save();
        targetCtx.fillStyle = 'rgba(239, 68, 68, 0.90)';
        targetCtx.font = `bold ${Math.round(12 * uiScale)}px system-ui, sans-serif`;
        targetCtx.fillText('추적 손실 (선 끊김 · 속도 계산 제외)', 12 * uiScale, height - 14 * uiScale);
        targetCtx.restore();
      }
    } else if (state.targetPoint && !forExport) {
      // Pre-analysis pin uses distinct amber dashed marker (never confused with live green tracking reticle)
      const rawTx = Number.isFinite(state.targetPoint.u) ? state.targetPoint.u * width : state.targetPoint.x;
      const rawTy = Number.isFinite(state.targetPoint.v) ? state.targetPoint.v * height : state.targetPoint.y;
      const tx = mapX(rawTx);
      const ty = mapY(rawTy);
      const curT = Number.isFinite(state.currentVideoTime) ? state.currentVideoTime : 0;
      const pinT = Number.isFinite(state.targetPoint.timeSec) ? state.targetPoint.timeSec : 0;
      const atPinTime = Math.abs(curT - pinT) <= 0.15;

      targetCtx.save();
      targetCtx.strokeStyle = atPinTime ? '#facc15' : 'rgba(250, 204, 21, 0.65)';
      targetCtx.lineWidth = atPinTime ? 2.0 : 1.5;
      targetCtx.setLineDash([4, 3]);
      targetCtx.beginPath();
      targetCtx.arc(tx, ty, 14, 0, Math.PI * 2);
      targetCtx.stroke();
      targetCtx.setLineDash([]);
      const tag = atPinTime ? '최초 지정점 (분석 전)' : '최초 지정 위치 · 분석 시작 필요';
      targetCtx.font = 'bold 10px system-ui, sans-serif';
      const tw = targetCtx.measureText(tag).width + 10;
      const bx = Math.max(4, Math.min(width - tw - 4, tx - tw / 2));
      targetCtx.fillStyle = 'rgba(9, 12, 16, 0.88)';
      targetCtx.fillRect(bx, Math.max(4, ty - 34), tw, 16);
      targetCtx.fillStyle = '#facc15';
      targetCtx.fillText(tag, bx + 5, Math.max(16, ty - 22));
      targetCtx.restore();
    }

    const resolvePt = (pt) => ({
      x: Number.isFinite(pt?.u) ? pt.u * analysisW : pt.x,
      y: Number.isFinite(pt?.v) ? pt.v * analysisH : pt.y,
    });

    // 6b. Custom Rail Axis vector (A -> B) for machines (C01)
    const activeRailAxis = state.railAxis || analysis?.railAxis;
    if (activeRailAxis?.pA && activeRailAxis?.pB) {
      const rpA = resolvePt(activeRailAxis.pA);
      const rpB = resolvePt(activeRailAxis.pB);
      const ax = mapX(rpA.x);
      const ay = mapY(rpA.y);
      const bx = mapX(rpB.x);
      const by = mapY(rpB.y);
      targetCtx.save();
      targetCtx.strokeStyle = '#38bdf8';
      targetCtx.lineWidth = 2.4 * uiScale;
      targetCtx.setLineDash([8 * uiScale, 4 * uiScale]);
      targetCtx.beginPath();
      targetCtx.moveTo(ax, ay);
      targetCtx.lineTo(bx, by);
      targetCtx.stroke();
      targetCtx.setLineDash([]);
      targetCtx.fillStyle = '#38bdf8';
      targetCtx.beginPath();
      targetCtx.arc(ax, ay, 4.5 * uiScale, 0, Math.PI * 2);
      targetCtx.fill();
      targetCtx.beginPath();
      targetCtx.arc(bx, by, 5.5 * uiScale, 0, Math.PI * 2);
      targetCtx.fill();
      targetCtx.font = `bold ${Math.round(11 * uiScale)}px system-ui, sans-serif`;
      targetCtx.fillText('A', ax + 7 * uiScale, ay - 6 * uiScale);
      targetCtx.fillText('B (밀기 방향)', bx + 7 * uiScale, by - 6 * uiScale);
      targetCtx.restore();
    }

    // 7. Calibration line / plate circle preview (editing only)
    if (state.calPoints?.length > 0 && !forceLocked && !forExport) {
      const pts = state.calPoints.map(resolvePt);
      targetCtx.save();
      targetCtx.strokeStyle = '#facc15';
      targetCtx.fillStyle = '#facc15';
      targetCtx.lineWidth = 2;
      if (state.toolMode === 'cal_plate' && pts.length === 2) {
        const cx = (pts[0].x + pts[1].x) / 2;
        const cy = (pts[0].y + pts[1].y) / 2;
        const rad = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) / 2;
        targetCtx.beginPath();
        targetCtx.arc(mapX(cx), mapY(cy), rad * (lockEnabled ? state.lockZoom : 1), 0, Math.PI * 2);
        targetCtx.stroke();
      }
      if (pts.length >= 2) {
        targetCtx.beginPath();
        targetCtx.moveTo(mapX(pts[0].x), mapY(pts[0].y));
        targetCtx.lineTo(mapX(pts[1].x), mapY(pts[1].y));
        targetCtx.stroke();
      }
      for (const p of pts) {
        targetCtx.beginPath();
        targetCtx.arc(mapX(p.x), mapY(p.y), 4.5, 0, Math.PI * 2);
        targetCtx.fill();
      }
      targetCtx.restore();
    }

    // 8. Auto plate candidate rings (editing only)
    if (state.plateCandidates?.length > 0 && !analysis && !forceLocked && !forExport) {
      targetCtx.save();
      state.plateCandidates.forEach((c, idx) => {
        targetCtx.strokeStyle = 'rgba(250, 204, 21, 0.85)';
        targetCtx.lineWidth = 2;
        targetCtx.setLineDash([5, 4]);
        targetCtx.beginPath();
        targetCtx.arc(c.x, c.y, c.radius, 0, Math.PI * 2);
        targetCtx.stroke();
        targetCtx.setLineDash([]);
        targetCtx.fillStyle = '#facc15';
        targetCtx.font = 'bold 11px system-ui, sans-serif';
        targetCtx.fillText(`후보 ${idx + 1}`, c.x - 16, c.y - c.radius - 6);
      });
      targetCtx.restore();
    }

    // 9. Manual 3-point angle measurement overlay (editing only)
    if (state.manualAnglePts?.length > 0 && !forceLocked && !forExport) {
      const pts = state.manualAnglePts.map(resolvePt);
      targetCtx.save();
      targetCtx.strokeStyle = '#38bdf8';
      targetCtx.fillStyle = '#38bdf8';
      targetCtx.lineWidth = 2.2;
      if (pts.length >= 2) {
        targetCtx.beginPath();
        targetCtx.moveTo(mapX(pts[0].x), mapY(pts[0].y));
        targetCtx.lineTo(mapX(pts[1].x), mapY(pts[1].y));
        if (pts.length === 3) {
          targetCtx.lineTo(mapX(pts[2].x), mapY(pts[2].y));
        }
        targetCtx.stroke();
      }
      for (const p of pts) {
        targetCtx.beginPath();
        targetCtx.arc(mapX(p.x), mapY(p.y), 4.5, 0, Math.PI * 2);
        targetCtx.fill();
      }
      if (pts.length === 3 && Number.isFinite(state.manualAngleDeg)) {
        const vx = mapX(pts[1].x);
        const vy = mapY(pts[1].y);
        targetCtx.fillStyle = 'rgba(9,12,16,0.85)';
        targetCtx.fillRect(vx + 8, vy - 18, 56, 18);
        targetCtx.fillStyle = '#38bdf8';
        targetCtx.font = 'bold 12px ui-monospace, monospace';
        targetCtx.fillText(fmtDeg(state.manualAngleDeg), vx + 12, vy - 5);
      }
      targetCtx.restore();
    }

    // 10. Live instrument HUD badge (configurable position & opacity; ALWAYS uses real physical velocity!)
    if (overlays.hud && analysis) {
      const vbt = analysis.vbt?.summary || {};
      const totalF = analysis.frames?.length || 0;
      const trackedF = analysis.lostSummary
        ? Math.max(0, totalF - (analysis.lostSummary.lostFrameCount || 0))
        : (analysis.frames?.filter((f) => f?.tracked).length || 0);
      const trackedPct = totalF > 0 ? trackedF / totalF : 1;
      const err = trackedPct < 0.35 ? null : analysis.barpath?.overall?.errorRatePct;
      const curVel = frame?.vyMs;
      const accTxt = Number.isFinite(frame?.accMs2) ? `${frame.accMs2 >= 0 ? '+' : ''}${frame.accMs2.toFixed(1)}m/s²` : '—';
      const phaseTxt = frame?.liftPhase?.labelKo && frame.liftPhase.labelKo !== '대기' ? ` · ${frame.liftPhase.labelKo}` : '';
      const lines = [
        `${analysis.exerciseConfig?.nameEn || ''} ${state.loadKg ? `${state.loadKg} KG` : ''}${phaseTxt}`.trim(),
        `속도 ${fmtVel(curVel)} · 가속 ${accTxt}`,
        `평균 ${fmtVel(vbt.meanConcentricVel, false)} · 손실 ${fmtPct(vbt.velocityLossPct)} · 오차 ${fmtPct(err)}`,
      ];
      if (frame && !frame.tracked) lines.push('⚠ 추적 손실 구간');
      if (trackedPct < 0.50 || (frame?.tracked && (frame.confidence ?? 1) < 0.70)) {
        lines.push('⚠ 추적 신뢰도 낮음 (원판 재지정 권장)');
      }
      if (frame?.isGrinding && overlays.sticking !== false) lines.push('● 스티킹 / 그라인딩 감지');

      targetCtx.save();
      const fontPx = Math.round(11 * uiScale);
      const lineH = Math.round(16 * uiScale);
      const padX = Math.round(8 * uiScale);
      const padY = Math.round(6 * uiScale);
      const boxW = Math.min(Math.round(284 * uiScale), width - Math.round(16 * uiScale));
      const boxH = lines.length * lineH + padY * 2;
      const pos = state.hudPosition || 'tl';
      const topSafe = forExport ? Math.round(10 * uiScale) : Math.max(54, Math.round(height * 0.15));
      const hudX = (pos === 'tr' || pos === 'br') ? Math.max(padX, width - boxW - padX) : padX;
      const hudY = (pos === 'bl' || pos === 'br') ? Math.max(topSafe, height - boxH - Math.round(10 * uiScale)) : topSafe;
      const rawAlpha = Number.isFinite(state.hudOpacity) ? state.hudOpacity : 0.68;
      const hudAlpha = Math.max(0.2, Math.min(0.95, rawAlpha));

      targetCtx.fillStyle = `rgba(9, 12, 16, ${hudAlpha.toFixed(2)})`;
      targetCtx.strokeStyle = `rgba(51, 65, 85, ${Math.min(0.95, hudAlpha + 0.12).toFixed(2)})`;
      targetCtx.lineWidth = Math.max(1, uiScale);
      targetCtx.fillRect(hudX, hudY, boxW, boxH);
      targetCtx.strokeRect(hudX, hudY, boxW, boxH);
      lines.forEach((ln, idx) => {
        targetCtx.font = idx === 0 ? `bold ${fontPx}px ui-monospace, monospace` : `${fontPx}px ui-monospace, monospace`;
        const isWarn = ln.includes('신뢰도 낮음');
        const isAlert = ln.includes('추적 손실') || ln.includes('스티킹') || ln.includes('그라인딩');
        targetCtx.fillStyle = isWarn ? '#facc15' : isAlert ? '#ef4444' : idx === 0 ? '#22c55e' : '#f3f4f6';
        targetCtx.fillText(ln, hudX + padX, hudY + padY + fontPx + idx * lineH);
      });
      if (lockEnabled) {
        targetCtx.fillStyle = 'rgba(34, 197, 94, 0.92)';
        targetCtx.font = `bold ${Math.round(10 * uiScale)}px system-ui, sans-serif`;
        const lockX = (pos === 'tr') ? Math.round(10 * uiScale) : width - Math.round(82 * uiScale);
        targetCtx.fillText('바벨 고정 ON', lockX, topSafe + Math.round(14 * uiScale));
      }
      targetCtx.restore();
    }

    // 10b. Optional export watermark
    if (showWatermark) {
      targetCtx.save();
      const wmFont = Math.round(11 * uiScale);
      const wmTxt = 'BARPATH AI';
      targetCtx.font = `bold ${wmFont}px ui-monospace, monospace`;
      const tw = targetCtx.measureText(wmTxt).width;
      const padX = Math.round(8 * uiScale);
      const padY = Math.round(4 * uiScale);
      const wx = width - tw - padX * 2 - Math.round(10 * uiScale);
      const wy = height - wmFont - padY * 2 - Math.round(10 * uiScale);
      targetCtx.fillStyle = 'rgba(9, 12, 16, 0.52)';
      targetCtx.fillRect(wx, wy, tw + padX * 2, wmFont + padY * 2);
      targetCtx.fillStyle = 'rgba(243, 244, 246, 0.88)';
      targetCtx.fillText(wmTxt, wx + padX, wy + wmFont + padY - Math.round(1 * uiScale));
      targetCtx.restore();
    }
  };

  if (showCompare) {
    if (separatedLayers) {
      const splitX = Math.max(0, Math.min(width, Math.round(width * (state.compareSplit ?? 0.5))));
      const rightVideoBuf = document.createElement('canvas');
      rightVideoBuf.width = width;
      rightVideoBuf.height = height;
      const rvCtx = rightVideoBuf.getContext('2d');
      let mapX = (x) => x;
      let mapY = (y) => y;
      if (isLocked) {
        let lastAnchor = overrideLastValidAnchor;
        if (!lastAnchor && analysis?.frames) {
          for (let k = frameIdx; k >= 0; k--) {
            const fk = analysis.frames[k];
            if (fk?.tracked && Number.isFinite(fk.rawX) && Number.isFinite(fk.rawY)) {
              lastAnchor = { x: fk.rawX, y: fk.rawY };
              break;
            }
          }
        }
        const anchor = resolveLockAnchor(frame, lastAnchor, width, height);
        const tf = renderBarbellLockedFrame(rvCtx, sourceCanvas, width, height, {
          anchor,
          zoom: state.lockZoom ?? 1.15,
          blurMargins: state.blurMargins !== false,
        });
        mapX = tf.toScreenX;
        mapY = tf.toScreenY;
      } else {
        rvCtx.drawImage(sourceCanvas, 0, 0, width, height);
      }
      renderComparisonFrame(videoDisplayCtx, sourceCanvas, rightVideoBuf, width, height, state.compareSplit ?? 0.5);

      ctx.save();
      ctx.clearRect(0, 0, width, height);
      ctx.beginPath();
      ctx.rect(splitX, 0, width - splitX, height);
      ctx.clip();
      // Draw overlays only on right half without re-painting video pixels onto overlay canvas
      const overlayTmp = document.createElement('canvas');
      overlayTmp.width = width;
      overlayTmp.height = height;
      const otCtx = overlayTmp.getContext('2d');
      // Temporarily reuse drawAnalyzed with videoDisplayCtx cleared off into dummy? Simply copy video then overlay?
      // Better: draw on otCtx with a no-op video base using separatedLayers trick
      const noopBuf = document.createElement('canvas');
      noopBuf.width = 1;
      noopBuf.height = 1;
      const noopCtx = noopBuf.getContext('2d');
      renderOverlayFrame(otCtx, noopBuf, width, height, frameIdx, { ...state, compareMode: false }, {
        ...options,
        videoDisplayCtx: noopCtx,
        forceLocked: isLocked,
        allowLoupePixels: false,
      });
      void mapX; void mapY;
      ctx.drawImage(overlayTmp, 0, 0);
      ctx.restore();
    } else {
      const rightBuf = document.createElement('canvas');
      rightBuf.width = width;
      rightBuf.height = height;
      const rCtx = rightBuf.getContext('2d');
      drawAnalyzed(rCtx, isLocked);
      renderComparisonFrame(ctx, sourceCanvas, rightBuf, width, height, state.compareSplit ?? 0.5);
    }
  } else {
    drawAnalyzed(ctx, isLocked);
  }

  // 11. Precision 3x Magnifier Loupe (editing only; skipped if allowLoupePixels === false to avoid tainting overlay canvas)
  if (
    allowLoupePixels &&
    !forceLocked &&
    !forExport &&
    state.loupePos &&
    ['target', 'cal_plate', 'cal_semi', 'cal_2pt', 'angle', 'rail_axis'].includes(state.toolMode)
  ) {
    const { x, y } = state.loupePos;
    const rad = 52;
    const zoom = 3.0;
    const srcRad = rad / zoom;
    const drawX = x > width * 0.68 ? Math.max(rad + 10, x - rad - 26) : Math.min(width - rad - 10, x + rad + 26);
    const drawY = Math.max(rad + 10, Math.min(height - rad - 10, y - 24));

    ctx.save();
    ctx.beginPath();
    ctx.arc(drawX, drawY, rad, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = '#05070a';
    ctx.fillRect(drawX - rad, drawY - rad, rad * 2, rad * 2);
    ctx.drawImage(
      sourceCanvas,
      x - srcRad,
      y - srcRad,
      srcRad * 2,
      srcRad * 2,
      drawX - rad,
      drawY - rad,
      rad * 2,
      rad * 2
    );
    ctx.restore();

    ctx.save();
    ctx.strokeStyle = '#22c55e';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(drawX, drawY, rad, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = '#facc15';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(drawX - 10, drawY);
    ctx.lineTo(drawX + 10, drawY);
    ctx.moveTo(drawX, drawY - 10);
    ctx.lineTo(drawX, drawY + 10);
    ctx.stroke();
    ctx.restore();
  }
}
