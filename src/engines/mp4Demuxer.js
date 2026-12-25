/**
 * Zero-dependency MP4 Demuxer & WebCodecs Sequential Decoder.
 * Reads ONLY top-level box headers + `moov` box via `blob.slice()`, streams `mdat`
 * in bounded ~2MB chunks, and decodes sequentially forward without random GOP seeks.
 * Falls back cleanly (`{ supported: false }`) if codec/container/WebCodecs is unsupported.
 */

function readU32(view, off) {
  return view.getUint32(off, false);
}
function readI32(view, off) {
  return view.getInt32(off, false);
}
function readU64(view, off) {
  return view.getUint32(off, false) * 4294967296 + view.getUint32(off + 4, false);
}
function readI64(view, off) {
  return view.getInt32(off, false) * 4294967296 + view.getUint32(off + 4, false);
}
function readFourCC(bytes, off) {
  return String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
}
function hex2(b) {
  return b.toString(16).padStart(2, '0');
}

function iterBoxes(bytes, view, start, end) {
  const out = [];
  let off = start;
  while (off + 8 <= end) {
    let size = readU32(view, off);
    const type = readFourCC(bytes, off + 4);
    let hdr = 8;
    if (size === 1) {
      if (off + 16 > end) break;
      size = readU64(view, off + 8);
      hdr = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < hdr || off + size > end) {
      if (size < hdr) break;
      out.push({ type, start: off, dataStart: off + hdr, end });
      break;
    }
    out.push({ type, start: off, dataStart: off + hdr, end: off + size });
    off += size;
  }
  return out;
}

function findChild(bytes, view, start, end, type) {
  return iterBoxes(bytes, view, start, end).find((b) => b.type === type) || null;
}

function parseTkhdRotationDeg(bytes, view, tkhd) {
  if (!tkhd || tkhd.dataStart + 84 > tkhd.end) return 0;
  const ver = bytes[tkhd.dataStart];
  const matOff = tkhd.dataStart + (ver === 1 ? 52 : 40);
  if (matOff + 20 > tkhd.end) return 0;
  const a = readI32(view, matOff) / 65536;
  const b = readI32(view, matOff + 4) / 65536;
  const deg = Math.round((Math.atan2(b, a) * 180) / Math.PI);
  const norm = ((deg % 360) + 360) % 360;
  if (norm === 90 || norm === 180 || norm === 270) return norm;
  return 0;
}

function parseStsdVideoConfig(bytes, view, stsd) {
  if (!stsd || stsd.dataStart + 16 > stsd.end) return null;
  const entryCount = readU32(view, stsd.dataStart + 4);
  if (entryCount < 1) return null;
  const entryStart = stsd.dataStart + 8;
  const entries = iterBoxes(bytes, view, entryStart, stsd.end);
  const entry = entries[0];
  if (!entry || entry.dataStart + 78 > entry.end) return null;

  const boxType = entry.type;
  const width = view.getUint16(entry.dataStart + 24, false);
  const height = view.getUint16(entry.dataStart + 26, false);
  // Child config boxes begin after the 78-byte VisualSampleEntry header
  const childStart = entry.dataStart + 78;
  const children = iterBoxes(bytes, view, childStart, entry.end);

  if (boxType === 'avc1' || boxType === 'avc3') {
    const avcC = children.find((c) => c.type === 'avcC');
    if (!avcC || avcC.dataStart + 4 > avcC.end) return null;
    const desc = bytes.slice(avcC.dataStart, avcC.end);
    const codec = `avc1.${hex2(desc[1])}${hex2(desc[2])}${hex2(desc[3])}`;
    return { codec, description: desc, width, height };
  }
  if (boxType === 'vp09') {
    const vpcC = children.find((c) => c.type === 'vpcC');
    if (!vpcC || vpcC.dataStart + 8 > vpcC.end) return null;
    const d = bytes.subarray(vpcC.dataStart + 4, vpcC.end);
    const profile = String(d[0]).padStart(2, '0');
    const level = String(d[1]).padStart(2, '0');
    const bitDepth = String((d[2] >> 4) & 0x0f).padStart(2, '0');
    const codec = `vp09.${profile}.${level}.${bitDepth}`;
    return { codec, description: bytes.slice(vpcC.dataStart, vpcC.end), width, height };
  }
  if (boxType === 'av01') {
    const av1C = children.find((c) => c.type === 'av1C');
    if (!av1C || av1C.dataStart + 4 > av1C.end) return null;
    const b1 = bytes[av1C.dataStart + 1];
    const profile = (b1 >> 5) & 0x07;
    const level = String(b1 & 0x1f).padStart(2, '0');
    const codec = `av01.${profile}.${level}M.08`;
    return { codec, description: bytes.slice(av1C.dataStart, av1C.end), width, height };
  }
  return null;
}

/**
 * Parses an MP4 moov buffer (or full MP4 buffer) to extract sample table metadata.
 */
export function parseMp4VideoSamplesFromBuffer(arrayBuffer) {
  if (!arrayBuffer || arrayBuffer.byteLength < 8) return null;
  try {
    const bytes = new Uint8Array(arrayBuffer);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const topBoxes = iterBoxes(bytes, view, 0, bytes.byteLength);
    const moov = topBoxes.find((b) => b.type === 'moov') || { dataStart: 0, end: bytes.byteLength };
    const moovChildren = iterBoxes(bytes, view, moov.dataStart, moov.end);

    for (const trak of moovChildren) {
      if (trak.type !== 'trak') continue;
      const mdia = findChild(bytes, view, trak.dataStart, trak.end, 'mdia');
      if (!mdia) continue;
      const hdlr = findChild(bytes, view, mdia.dataStart, mdia.end, 'hdlr');
      if (!hdlr || hdlr.dataStart + 12 > hdlr.end) continue;
      if (readFourCC(bytes, hdlr.dataStart + 8) !== 'vide') continue;

      const tkhd = findChild(bytes, view, trak.dataStart, trak.end, 'tkhd');
      const tkhdRotationDeg = parseTkhdRotationDeg(bytes, view, tkhd);

      const mdhd = findChild(bytes, view, mdia.dataStart, mdia.end, 'mdhd');
      if (!mdhd || mdhd.dataStart + 20 > mdhd.end) continue;
      const mdhdVer = bytes[mdhd.dataStart];
      const timescale = mdhdVer === 1 && mdhd.dataStart + 32 <= mdhd.end
        ? readU32(view, mdhd.dataStart + 20)
        : readU32(view, mdhd.dataStart + 12);
      if (!timescale || timescale <= 0) continue;

      // Optional edit-list media_time offset
      let editOffset = 0;
      const edts = findChild(bytes, view, trak.dataStart, trak.end, 'edts');
      if (edts) {
        const elst = findChild(bytes, view, edts.dataStart, edts.end, 'elst');
        if (elst && elst.dataStart + 12 <= elst.end) {
          const ev = bytes[elst.dataStart];
          const ec = readU32(view, elst.dataStart + 4);
          let ep = elst.dataStart + 8;
          for (let i = 0; i < ec; i++) {
            if (ev === 1) {
              if (ep + 20 > elst.end) break;
              const mt = readI64(view, ep + 8);
              if (mt >= 0) { editOffset = mt; break; }
              ep += 20;
            } else {
              if (ep + 12 > elst.end) break;
              const mt = readI32(view, ep + 4);
              if (mt >= 0) { editOffset = mt; break; }
              ep += 12;
            }
          }
        }
      }

      const minf = findChild(bytes, view, mdia.dataStart, mdia.end, 'minf');
      if (!minf) continue;
      const stbl = findChild(bytes, view, minf.dataStart, minf.end, 'stbl');
      if (!stbl) continue;

      const stsd = findChild(bytes, view, stbl.dataStart, stbl.end, 'stsd');
      const vCfg = parseStsdVideoConfig(bytes, view, stsd);
      if (!vCfg || !vCfg.codec || !vCfg.width || !vCfg.height) continue;

      const stts = findChild(bytes, view, stbl.dataStart, stbl.end, 'stts');
      const stsz = findChild(bytes, view, stbl.dataStart, stbl.end, 'stsz');
      const stsc = findChild(bytes, view, stbl.dataStart, stbl.end, 'stsc');
      const stco = findChild(bytes, view, stbl.dataStart, stbl.end, 'stco');
      const co64 = findChild(bytes, view, stbl.dataStart, stbl.end, 'co64');
      if (!stts || !stsz || !stsc || (!stco && !co64)) continue;

      // Sample sizes (stsz)
      const uniformSize = readU32(view, stsz.dataStart + 4);
      const sampleCount = readU32(view, stsz.dataStart + 8);
      if (sampleCount === 0 || sampleCount > 250_000) continue;
      const sizes = new Uint32Array(sampleCount);
      if (uniformSize > 0) {
        sizes.fill(uniformSize);
      } else {
        for (let i = 0; i < sampleCount; i++) {
          sizes[i] = readU32(view, stsz.dataStart + 12 + i * 4);
        }
      }

      // Chunk offsets (stco / co64)
      const chunkBox = stco || co64;
      const chunkCount = readU32(view, chunkBox.dataStart + 4);
      const chunkOffsets = new Float64Array(chunkCount);
      for (let i = 0; i < chunkCount; i++) {
        chunkOffsets[i] = stco
          ? readU32(view, chunkBox.dataStart + 8 + i * 4)
          : readU64(view, chunkBox.dataStart + 8 + i * 8);
      }

      // Sample-to-chunk mapping (stsc) -> byte offset per sample
      const stscCount = readU32(view, stsc.dataStart + 4);
      const stscEntries = [];
      for (let i = 0; i < stscCount; i++) {
        const p = stsc.dataStart + 8 + i * 12;
        stscEntries.push({
          firstChunk: readU32(view, p), // 1-based
          samplesPerChunk: readU32(view, p + 4),
        });
      }
      const offsets = new Float64Array(sampleCount);
      let sIdx = 0;
      for (let c = 0; c < chunkCount && sIdx < sampleCount; c++) {
        const chunk1 = c + 1;
        let spc = stscEntries[0]?.samplesPerChunk || 1;
        for (let e = 0; e < stscEntries.length; e++) {
          if (chunk1 >= stscEntries[e].firstChunk) spc = stscEntries[e].samplesPerChunk;
          else break;
        }
        let byteOff = chunkOffsets[c];
        for (let k = 0; k < spc && sIdx < sampleCount; k++) {
          offsets[sIdx] = byteOff;
          byteOff += sizes[sIdx];
          sIdx++;
        }
      }

      // DTS & durations (stts)
      const dtsArr = new Float64Array(sampleCount);
      const durArr = new Float64Array(sampleCount);
      const sttsCount = readU32(view, stts.dataStart + 4);
      let dts = 0;
      let ti = 0;
      for (let i = 0; i < sttsCount && ti < sampleCount; i++) {
        const cnt = readU32(view, stts.dataStart + 8 + i * 8);
        const delta = readU32(view, stts.dataStart + 12 + i * 8);
        for (let k = 0; k < cnt && ti < sampleCount; k++) {
          dtsArr[ti] = dts;
          durArr[ti] = delta;
          dts += delta;
          ti++;
        }
      }

      // CTTS (optional B-frame composition offsets)
      const cttsArr = new Float64Array(sampleCount);
      const ctts = findChild(bytes, view, stbl.dataStart, stbl.end, 'ctts');
      if (ctts && ctts.dataStart + 8 <= ctts.end) {
        const cVer = bytes[ctts.dataStart];
        const cCount = readU32(view, ctts.dataStart + 4);
        let ci = 0;
        for (let i = 0; i < cCount && ci < sampleCount; i++) {
          const cnt = readU32(view, ctts.dataStart + 8 + i * 8);
          const off = cVer === 1
            ? readI32(view, ctts.dataStart + 12 + i * 8)
            : readU32(view, ctts.dataStart + 12 + i * 8);
          for (let k = 0; k < cnt && ci < sampleCount; k++) {
            cttsArr[ci++] = off;
          }
        }
      }

      // Sync samples / keyframes (stss)
      const stss = findChild(bytes, view, stbl.dataStart, stbl.end, 'stss');
      let keySet = null;
      if (stss && stss.dataStart + 8 <= stss.end) {
        const kc = readU32(view, stss.dataStart + 4);
        keySet = new Uint8Array(sampleCount);
        for (let i = 0; i < kc; i++) {
          const idx1 = readU32(view, stss.dataStart + 8 + i * 4);
          if (idx1 >= 1 && idx1 <= sampleCount) keySet[idx1 - 1] = 1;
        }
      }

      const samples = new Array(sampleCount);
      let minPtsTicks = Infinity;
      for (let i = 0; i < sampleCount; i++) {
        const rawPts = dtsArr[i] + cttsArr[i] - editOffset;
        if (rawPts < minPtsTicks) minPtsTicks = rawPts;
      }
      if (!Number.isFinite(minPtsTicks)) minPtsTicks = 0;

      for (let i = 0; i < sampleCount; i++) {
        const ptsTicks = dtsArr[i] + cttsArr[i] - editOffset - minPtsTicks;
        samples[i] = {
          offset: offsets[i],
          size: sizes[i],
          dtsUs: Math.round((dtsArr[i] / timescale) * 1_000_000),
          ptsUs: Math.max(0, Math.round((ptsTicks / timescale) * 1_000_000)),
          durationUs: Math.max(1000, Math.round((durArr[i] / timescale) * 1_000_000)),
          isKey: keySet ? keySet[i] === 1 : true,
        };
      }

      return {
        codec: vCfg.codec,
        description: vCfg.description,
        width: vCfg.width,
        height: vCfg.height,
        tkhdRotationDeg,
        timescale,
        samples,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Reads ONLY MP4 box headers + `moov` box from a File/Blob without reading `mdat`.
 */
export async function parseMp4VideoSamples(fileOrBlob) {
  if (!fileOrBlob || typeof fileOrBlob.slice !== 'function' || fileOrBlob.size < 16) return null;
  const totalSize = fileOrBlob.size;
  const MAX_MOOV_BYTES = 40 * 1024 * 1024;
  let offset = 0;

  try {
    const headBuf = await fileOrBlob.slice(0, Math.min(16, totalSize)).arrayBuffer();
    const headBytes = new Uint8Array(headBuf);
    const headType = readFourCC(headBytes, 4);
    if (!['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip', 'uuid'].includes(headType)) {
      return null;
    }
    while (offset + 8 <= totalSize) {
      const hdrBuf = await fileOrBlob.slice(offset, Math.min(totalSize, offset + 16)).arrayBuffer();
      if (hdrBuf.byteLength < 8) break;
      const hdrBytes = new Uint8Array(hdrBuf);
      const hdrView = new DataView(hdrBuf);
      let size = readU32(hdrView, 0);
      const type = readFourCC(hdrBytes, 4);
      let hdr = 8;
      if (size === 1) {
        if (hdrBuf.byteLength < 16) break;
        size = readU64(hdrView, 8);
        hdr = 16;
      } else if (size === 0) {
        size = totalSize - offset;
      }
      if (size < hdr) break;
      if (type === 'moov') {
        if (size > MAX_MOOV_BYTES) return null;
        const moovBuf = await fileOrBlob.slice(offset, Math.min(totalSize, offset + size)).arrayBuffer();
        return parseMp4VideoSamplesFromBuffer(moovBuf);
      }
      offset += size;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Decodes target timestamps sequentially using WebCodecs VideoDecoder (zero random GOP seeks!).
 * Immediately closes every VideoFrame after `onFrame` returns (or immediately if skipped).
 */
export async function decodeMp4SequentialFrames(fileOrBlob, targetTimesSec, onFrame, options = {}) {
  if (
    !fileOrBlob ||
    !Array.isArray(targetTimesSec) ||
    targetTimesSec.length === 0 ||
    typeof VideoDecoder === 'undefined' ||
    typeof EncodedVideoChunk === 'undefined'
  ) {
    return { supported: false, reason: 'no_webcodecs' };
  }

  const signal = options.signal || { cancelled: false };
  const parsed = options.parsedSamples || (await parseMp4VideoSamples(fileOrBlob));
  if (!parsed || !parsed.samples || parsed.samples.length === 0) {
    return { supported: false, reason: 'parse_failed' };
  }

  // Verify VideoDecoder configuration
  const decCfg = {
    codec: parsed.codec,
    codedWidth: parsed.width,
    codedHeight: parsed.height,
    description: parsed.description,
    optimizeForLatency: false,
  };
  let sup;
  try {
    sup = await VideoDecoder.isConfigSupported(decCfg);
  } catch {
    return { supported: false, reason: 'codec_check_error' };
  }
  if (!sup || !sup.supported) {
    return { supported: false, reason: 'codec_unsupported' };
  }

  const samples = parsed.samples;
  const maxTargetSec = targetTimesSec[targetTimesSec.length - 1];
  const minTargetSec = targetTimesSec[0];

  // Find starting keyframe <= minTargetSec (for trimmed ranges) and ending sample index
  let startIdx = 0;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].ptsUs / 1e6 <= minTargetSec + 0.005) {
      if (samples[i].isKey) startIdx = i;
    } else {
      break;
    }
  }
  let endIdx = samples.length - 1;
  for (let i = startIdx; i < samples.length; i++) {
    if (samples[i].ptsUs / 1e6 > maxTargetSec + 0.25) {
      endIdx = i;
      break;
    }
  }

  let targetCursor = 0;
  let lastFrameErr = null;
  let pendingFrames = [];
  let frameCountDelivered = 0;
  let stopEarly = false;

  const drainPending = async () => {
    while (pendingFrames.length > 0) {
      const vf = pendingFrames.shift();
      if (stopEarly || signal.cancelled) {
        vf.close();
        continue;
      }
      const ptsSec = (vf.timestamp ?? 0) / 1e6;
      const durSec = Math.max(0.001, (vf.duration ?? 33333) / 1e6);
      try {
        // Match all target timestamps covered by this frame (handles lower-FPS or duplicate targets cleanly)
        while (targetCursor < targetTimesSec.length) {
          const t = targetTimesSec[targetCursor];
          if (ptsSec + durSec * 0.55 >= t || targetCursor === 0 && ptsSec >= t - 0.05) {
            const ret = await onFrame(targetCursor, vf, ptsSec, parsed.tkhdRotationDeg || 0);
            frameCountDelivered++;
            targetCursor++;
            if (ret === false) {
              stopEarly = true;
              break;
            }
          } else {
            break;
          }
        }
      } catch (err) {
        lastFrameErr = err;
        stopEarly = true;
      } finally {
        vf.close();
      }
    }
  };

  let decoderError = null;
  const decoder = new VideoDecoder({
    output: (vf) => {
      pendingFrames.push(vf);
    },
    error: (err) => {
      decoderError = err;
    },
  });

  try {
    decoder.configure(sup.config || decCfg);

    // Stream samples in bounded ~2MB contiguous slices from fileOrBlob to keep mobile RAM low
    const BATCH_MAX_BYTES = 2 * 1024 * 1024;
    let i = startIdx;
    while (i <= endIdx && !stopEarly && !signal.cancelled && !decoderError && targetCursor < targetTimesSec.length) {
      const firstOff = samples[i].offset;
      let j = i;
      let spanEnd = firstOff + samples[i].size;
      while (j + 1 <= endIdx) {
        const nextEnd = samples[j + 1].offset + samples[j + 1].size;
        const nextStart = samples[j + 1].offset;
        if (nextStart >= firstOff && nextEnd - firstOff <= BATCH_MAX_BYTES) {
          spanEnd = Math.max(spanEnd, nextEnd);
          j++;
        } else {
          break;
        }
      }

      const batchBuf = await fileOrBlob.slice(firstOff, spanEnd).arrayBuffer();
      const batchBytes = new Uint8Array(batchBuf);

      for (let s = i; s <= j && !stopEarly && !signal.cancelled && !decoderError; s++) {
        const smp = samples[s];
        const relStart = smp.offset - firstOff;
        if (relStart < 0 || relStart + smp.size > batchBytes.byteLength) continue;
        const chunk = new EncodedVideoChunk({
          type: smp.isKey ? 'key' : 'delta',
          timestamp: smp.ptsUs,
          duration: smp.durationUs,
          data: batchBytes.subarray(relStart, relStart + smp.size),
        });
        decoder.decode(chunk);

        // Drain decoded frames & apply backpressure so GPU surfaces never accumulate
        if (pendingFrames.length > 0) {
          await drainPending();
        }
        while (decoder.decodeQueueSize > 8 && !stopEarly && !signal.cancelled && !decoderError) {
          await new Promise((r) => setTimeout(r, 2));
          if (pendingFrames.length > 0) await drainPending();
        }
      }
      i = j + 1;
    }

    if (!stopEarly && !signal.cancelled && !decoderError && decoder.state === 'configured') {
      await decoder.flush();
    }
    if (pendingFrames.length > 0) {
      await drainPending();
    }

    if (decoderError) {
      return { supported: false, reason: `decoder_error:${decoderError?.message || decoderError}`, partialDelivered: frameCountDelivered };
    }
    if (lastFrameErr) throw lastFrameErr;

    return {
      supported: true,
      cancelled: Boolean(signal.cancelled),
      earlyStopped: stopEarly,
      delivered: frameCountDelivered,
      totalTargets: targetTimesSec.length,
      codec: parsed.codec,
      tkhdRotationDeg: parsed.tkhdRotationDeg,
      width: parsed.width,
      height: parsed.height,
    };
  } catch (err) {
    if (err && err.__barpathPixelError) throw err;
    return { supported: false, reason: `exception:${err?.message || err}`, partialDelivered: frameCountDelivered };
  } finally {
    while (pendingFrames.length > 0) {
      try { pendingFrames.shift().close(); } catch { /* ignore */ }
    }
    try { if (decoder.state !== 'closed') decoder.close(); } catch { /* ignore */ }
  }
}
