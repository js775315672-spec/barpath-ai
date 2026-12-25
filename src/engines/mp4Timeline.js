/**
 * Source Video Timeline Extractor (Zero-dependency, offline, memory-safe).
 * Reads container metadata ONLY (skips MP4 `mdat` payload) to extract exact
 * Presentation Timestamps (PTS), per-frame durations, VFR characteristics,
 * and audio track presence for MP4 (ISO BMFF) and WebM (EBML/Matroska).
 */

function readUint32(view, offset) {
  return view.getUint32(offset, false);
}

function readInt32(view, offset) {
  return view.getInt32(offset, false);
}

function readUint64(view, offset) {
  const hi = view.getUint32(offset, false);
  const lo = view.getUint32(offset + 4, false);
  return hi * 4294967296 + lo;
}

function readInt64(view, offset) {
  const hi = view.getInt32(offset, false);
  const lo = view.getUint32(offset + 4, false);
  return hi * 4294967296 + lo;
}

function readFourCC(bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

function iterMp4Boxes(bytes, view, start, end) {
  const boxes = [];
  let off = start;
  while (off + 8 <= end) {
    let size = readUint32(view, off);
    const type = readFourCC(bytes, off + 4);
    let headerSize = 8;
    if (size === 1) {
      if (off + 16 > end) break;
      size = readUint64(view, off + 8);
      headerSize = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < headerSize || off + size > end) {
      // Clamp truncated box gracefully to avoid infinite loops
      if (size < headerSize) break;
      boxes.push({ type, start: off, dataStart: off + headerSize, end });
      break;
    }
    boxes.push({ type, start: off, dataStart: off + headerSize, end: off + size });
    off += size;
  }
  return boxes;
}

function findChildBox(bytes, view, start, end, targetType) {
  const boxes = iterMp4Boxes(bytes, view, start, end);
  return boxes.find((b) => b.type === targetType) || null;
}

function computeTimelineStats(rawFrames, exactDurationHint = null) {
  if (!Array.isArray(rawFrames) || rawFrames.length === 0) return null;

  // Sort by PTS preserving original decode order on ties
  const sorted = rawFrames
    .map((f, idx) => ({
      ptsSec: Number.isFinite(f.ptsSec) ? f.ptsSec : 0,
      rawDurationSec: Number.isFinite(f.durationSec) && f.durationSec > 0 ? f.durationSec : null,
      order: idx,
    }))
    .sort((a, b) => (a.ptsSec !== b.ptsSec ? a.ptsSec - b.ptsSec : a.order - b.order));

  const basePts = sorted[0].ptsSec;
  const frames = [];
  for (let i = 0; i < sorted.length; i++) {
    let pts = Math.max(0, sorted[i].ptsSec - basePts);
    if (i > 0 && pts <= frames[i - 1].ptsSec) {
      pts = frames[i - 1].ptsSec + 0.001;
    }
    frames.push({
      frameIdx: i,
      ptsSec: pts,
      durationSec: sorted[i].rawDurationSec,
    });
  }

  // Derive per-frame durations from consecutive PTS deltas
  const deltas = [];
  for (let i = 0; i < frames.length - 1; i++) {
    const d = frames[i + 1].ptsSec - frames[i].ptsSec;
    const dur = d > 0.0005 && d < 5 ? d : (frames[i].durationSec || 1 / 30);
    frames[i].durationSec = dur;
    deltas.push(dur);
  }

  const medianDelta = deltas.length > 0
    ? [...deltas].sort((a, b) => a - b)[Math.floor(deltas.length / 2)]
    : (frames[frames.length - 1].durationSec || 1 / 30);

  const last = frames[frames.length - 1];
  if (last.durationSec === null || last.durationSec <= 0.0005 || last.durationSec > 5) {
    if (Number.isFinite(exactDurationHint) && exactDurationHint > last.ptsSec + 0.0005 && exactDurationHint - last.ptsSec < 5) {
      last.durationSec = exactDurationHint - last.ptsSec;
    } else {
      last.durationSec = medianDelta;
    }
  }

  const computedDur = last.ptsSec + last.durationSec;
  const exactDurationSec = Number.isFinite(exactDurationHint) && exactDurationHint > last.ptsSec && Math.abs(exactDurationHint - computedDur) < Math.max(0.5, medianDelta * 4)
    ? exactDurationHint
    : computedDur;

  // VFR detection based on delta spread (ignore last frame to avoid tail truncation noise)
  const sampleDeltas = deltas.length >= 2 ? deltas : [last.durationSec];
  const mean = sampleDeltas.reduce((a, b) => a + b, 0) / sampleDeltas.length;
  const minDelta = Math.min(...sampleDeltas);
  const maxDelta = Math.max(...sampleDeltas);
  const variance = sampleDeltas.reduce((a, b) => a + (b - mean) ** 2, 0) / sampleDeltas.length;
  const relStd = mean > 0 ? Math.sqrt(variance) / mean : 0;
  const ratio = minDelta > 0 ? maxDelta / minDelta : 1;
  const isVFR = sampleDeltas.length >= 2 && (ratio > 1.08 || relStd > 0.05);

  const avgFps = exactDurationSec > 0 ? frames.length / exactDurationSec : 0;
  const minFps = maxDelta > 0 ? 1 / maxDelta : avgFps;
  const maxFps = minDelta > 0 ? 1 / minDelta : avgFps;

  return {
    frames,
    frameCount: frames.length,
    exactDurationSec,
    avgFps,
    minFps,
    maxFps,
    isVFR,
  };
}

function parseMp4MoovBytes(moovBytes) {
  const view = new DataView(moovBytes.buffer, moovBytes.byteOffset, moovBytes.byteLength);
  const moovEnd = moovBytes.byteLength;
  const topBoxes = iterMp4Boxes(moovBytes, view, 0, moovEnd);
  const moovBox = topBoxes.find((b) => b.type === 'moov') || { dataStart: 0, end: moovEnd };
  const moovChildren = iterMp4Boxes(moovBytes, view, moovBox.dataStart, moovBox.end);

  let movieTimescale = 0;
  let movieDuration = 0;
  const mvhd = moovChildren.find((b) => b.type === 'mvhd');
  if (mvhd && mvhd.dataStart + 20 <= mvhd.end) {
    const version = moovBytes[mvhd.dataStart];
    if (version === 1 && mvhd.dataStart + 32 <= mvhd.end) {
      movieTimescale = readUint32(view, mvhd.dataStart + 20);
      movieDuration = readUint64(view, mvhd.dataStart + 24);
    } else {
      movieTimescale = readUint32(view, mvhd.dataStart + 12);
      movieDuration = readUint32(view, mvhd.dataStart + 16);
    }
  }

  let hasAudioTrack = false;
  let bestVideoTimeline = null;

  for (const trak of moovChildren) {
    if (trak.type !== 'trak') continue;
    const mdia = findChildBox(moovBytes, view, trak.dataStart, trak.end, 'mdia');
    if (!mdia) continue;

    const hdlr = findChildBox(moovBytes, view, mdia.dataStart, mdia.end, 'hdlr');
    if (!hdlr || hdlr.dataStart + 12 > hdlr.end) continue;
    const handlerType = readFourCC(moovBytes, hdlr.dataStart + 8);

    if (handlerType === 'soun') {
      hasAudioTrack = true;
      continue;
    }
    if (handlerType !== 'vide') continue;

    const mdhd = findChildBox(moovBytes, view, mdia.dataStart, mdia.end, 'mdhd');
    if (!mdhd || mdhd.dataStart + 20 > mdhd.end) continue;
    const mdhdVer = moovBytes[mdhd.dataStart];
    let timescale = 0;
    let mdhdDuration = 0;
    if (mdhdVer === 1 && mdhd.dataStart + 32 <= mdhd.end) {
      timescale = readUint32(view, mdhd.dataStart + 20);
      mdhdDuration = readUint64(view, mdhd.dataStart + 24);
    } else {
      timescale = readUint32(view, mdhd.dataStart + 12);
      mdhdDuration = readUint32(view, mdhd.dataStart + 16);
    }
    if (!timescale || timescale <= 0) continue;

    // Optional initial edit-list media_time offset
    let editMediaTimeOffset = 0;
    let editSegmentDurationSec = null;
    const edts = findChildBox(moovBytes, view, trak.dataStart, trak.end, 'edts');
    if (edts) {
      const elst = findChildBox(moovBytes, view, edts.dataStart, edts.end, 'elst');
      if (elst && elst.dataStart + 8 <= elst.end) {
        const elstVer = moovBytes[elst.dataStart];
        const entryCount = readUint32(view, elst.dataStart + 4);
        let pos = elst.dataStart + 8;
        let firstNonEmptyFound = false;
        let totalSegDur = 0;
        for (let i = 0; i < entryCount; i++) {
          let segDur = 0;
          let mediaTime = 0;
          if (elstVer === 1) {
            if (pos + 20 > elst.end) break;
            segDur = readUint64(view, pos);
            mediaTime = readInt64(view, pos + 8);
            pos += 20;
          } else {
            if (pos + 12 > elst.end) break;
            segDur = readUint32(view, pos);
            mediaTime = readInt32(view, pos + 4);
            pos += 12;
          }
          if (mediaTime >= 0) {
            if (!firstNonEmptyFound) {
              editMediaTimeOffset = mediaTime;
              firstNonEmptyFound = true;
            }
            if (movieTimescale > 0) totalSegDur += segDur / movieTimescale;
          }
        }
        if (totalSegDur > 0) editSegmentDurationSec = totalSegDur;
      }
    }

    const minf = findChildBox(moovBytes, view, mdia.dataStart, mdia.end, 'minf');
    if (!minf) continue;
    const stbl = findChildBox(moovBytes, view, minf.dataStart, minf.end, 'stbl');
    if (!stbl) continue;

    const stts = findChildBox(moovBytes, view, stbl.dataStart, stbl.end, 'stts');
    if (!stts || stts.dataStart + 8 > stts.end) continue;
    const sttsEntryCount = readUint32(view, stts.dataStart + 4);
    const dtsList = [];
    const deltaList = [];
    let dts = 0;
    let sttsPos = stts.dataStart + 8;
    const MAX_SAMPLES = 250_000;
    for (let i = 0; i < sttsEntryCount; i++) {
      if (sttsPos + 8 > stts.end) break;
      const sampleCount = readUint32(view, sttsPos);
      const sampleDelta = readUint32(view, sttsPos + 4);
      sttsPos += 8;
      if (dtsList.length + sampleCount > MAX_SAMPLES) break;
      for (let s = 0; s < sampleCount; s++) {
        dtsList.push(dts);
        deltaList.push(sampleDelta);
        dts += sampleDelta;
      }
    }
    if (dtsList.length === 0) continue;

    // Optional CTTS (composition time offsets for B-frame reordering)
    const cttsOffsets = new Float64Array(dtsList.length);
    const ctts = findChildBox(moovBytes, view, stbl.dataStart, stbl.end, 'ctts');
    if (ctts && ctts.dataStart + 8 <= ctts.end) {
      const cttsVer = moovBytes[ctts.dataStart];
      const cttsCount = readUint32(view, ctts.dataStart + 4);
      let cttsPos = ctts.dataStart + 8;
      let idx = 0;
      for (let i = 0; i < cttsCount && idx < dtsList.length; i++) {
        if (cttsPos + 8 > ctts.end) break;
        const count = readUint32(view, cttsPos);
        const offset = cttsVer === 1
          ? readInt32(view, cttsPos + 4)
          : readUint32(view, cttsPos + 4);
        cttsPos += 8;
        for (let s = 0; s < count && idx < dtsList.length; s++) {
          cttsOffsets[idx++] = offset;
        }
      }
    }

    const rawFrames = dtsList.map((d, i) => ({
      ptsSec: (d + cttsOffsets[i] - editMediaTimeOffset) / timescale,
      durationSec: deltaList[i] / timescale,
    }));

    const mdhdDurationSec = mdhdDuration > 0 ? mdhdDuration / timescale : null;
    const movieDurationSec = movieTimescale > 0 && movieDuration > 0 ? movieDuration / movieTimescale : null;
    const durationHint = mdhdDurationSec || editSegmentDurationSec || movieDurationSec || null;
    const stats = computeTimelineStats(rawFrames, durationHint);
    if (stats && (!bestVideoTimeline || stats.frameCount > bestVideoTimeline.frameCount)) {
      bestVideoTimeline = stats;
    }
  }

  if (!bestVideoTimeline) return null;
  return {
    container: 'mp4',
    hasAudioTrack,
    ...bestVideoTimeline,
  };
}

/**
 * Parses an MP4 ArrayBuffer (full file or isolated moov box) into a timeline descriptor.
 */
export function parseMp4VideoTimelineFromBuffer(arrayBuffer) {
  if (!arrayBuffer || arrayBuffer.byteLength < 8) return null;
  try {
    const bytes = new Uint8Array(arrayBuffer);
    return parseMp4MoovBytes(bytes);
  } catch {
    return null;
  }
}

/**
 * Reads ONLY MP4 top-level box headers and the `moov` box from a File/Blob.
 * Jumps straight past `mdat` so large 4K videos use minimal RAM.
 */
export async function parseMp4VideoTimeline(fileOrBlob) {
  if (!fileOrBlob || typeof fileOrBlob.slice !== 'function' || fileOrBlob.size < 8) return null;
  const totalSize = fileOrBlob.size;
  let offset = 0;
  const MAX_MOOV_BYTES = 40 * 1024 * 1024;
  let moovSlice = null;

  try {
    while (offset + 8 <= totalSize) {
      const hdrBuf = await fileOrBlob.slice(offset, Math.min(totalSize, offset + 16)).arrayBuffer();
      if (hdrBuf.byteLength < 8) break;
      const hdrBytes = new Uint8Array(hdrBuf);
      const hdrView = new DataView(hdrBuf);
      let size = readUint32(hdrView, 0);
      const type = readFourCC(hdrBytes, 4);
      let headerSize = 8;
      if (size === 1) {
        if (hdrBuf.byteLength < 16) break;
        size = readUint64(hdrView, 8);
        headerSize = 16;
      } else if (size === 0) {
        size = totalSize - offset;
      }
      if (size < headerSize) break;
      if (type === 'moov') {
        if (size > MAX_MOOV_BYTES) return null;
        moovSlice = await fileOrBlob.slice(offset, Math.min(totalSize, offset + size)).arrayBuffer();
        break;
      }
      offset += size;
    }
    if (!moovSlice) return null;
    return parseMp4VideoTimelineFromBuffer(moovSlice);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Minimal EBML / WebM timeline parser
// ---------------------------------------------------------------------------

function readEbmlId(bytes, pos, end) {
  if (pos >= end) return null;
  const first = bytes[pos];
  let len = 0;
  if (first & 0x80) len = 1;
  else if (first & 0x40) len = 2;
  else if (first & 0x20) len = 3;
  else if (first & 0x10) len = 4;
  else return null;
  if (pos + len > end) return null;
  let id = 0;
  for (let i = 0; i < len; i++) {
    id = id * 256 + bytes[pos + i];
  }
  return { id, len };
}

function readEbmlVint(bytes, pos, end) {
  if (pos >= end) return null;
  const first = bytes[pos];
  let len = 0;
  let mask = 0x80;
  for (let i = 1; i <= 8; i++) {
    if (first & mask) {
      len = i;
      break;
    }
    mask >>= 1;
  }
  if (!len || pos + len > end) return null;
  let val = first & (mask - 1);
  let allOnes = val === (mask - 1);
  for (let i = 1; i < len; i++) {
    val = val * 256 + bytes[pos + i];
    if (bytes[pos + i] !== 0xff) allOnes = false;
  }
  return { value: allOnes ? null : val, len };
}

function readEbmlUint(bytes, pos, size) {
  let v = 0;
  for (let i = 0; i < size; i++) {
    v = v * 256 + bytes[pos + i];
  }
  return v;
}

function readEbmlFloat(bytes, pos, size) {
  const view = new DataView(bytes.buffer, bytes.byteOffset + pos, size);
  if (size === 4) return view.getFloat32(0, false);
  if (size === 8) return view.getFloat64(0, false);
  return NaN;
}

function readInt16BE(bytes, pos) {
  const v = (bytes[pos] << 8) | bytes[pos + 1];
  return v & 0x8000 ? v - 0x10000 : v;
}

/**
 * Parses a WebM ArrayBuffer into a timeline descriptor.
 */
export function parseWebmVideoTimelineFromBuffer(arrayBuffer) {
  if (!arrayBuffer || arrayBuffer.byteLength < 12) return null;
  try {
    const bytes = new Uint8Array(arrayBuffer);
    const len = bytes.byteLength;
    if (bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) {
      return null;
    }

    const ID_SEGMENT = 0x18538067;
    const ID_INFO = 0x1549a966;
    const ID_TIMECODE_SCALE = 0x2ad7b1;
    const ID_DURATION = 0x4489;
    const ID_TRACKS = 0x1654ae6b;
    const ID_TRACK_ENTRY = 0xae;
    const ID_TRACK_NUMBER = 0xd7;
    const ID_TRACK_TYPE = 0x83;
    const ID_CLUSTER = 0x1f43b675;
    const ID_CLUSTER_TIMECODE = 0xe7;
    const ID_SIMPLE_BLOCK = 0xa3;
    const ID_BLOCK_GROUP = 0xa0;
    const ID_BLOCK = 0xa1;

    let timecodeScaleNs = 1_000_000;
    let infoDurationUnits = null;
    let videoTrackNum = null;
    let hasAudioTrack = false;
    const rawFrames = [];

    const walkChildren = (start, end, handler) => {
      let p = start;
      while (p < end) {
        const idObj = readEbmlId(bytes, p, end);
        if (!idObj) break;
        const szObj = readEbmlVint(bytes, p + idObj.len, end);
        if (!szObj) break;
        const dataStart = p + idObj.len + szObj.len;
        const dataEnd = szObj.value === null ? end : Math.min(end, dataStart + szObj.value);
        handler(idObj.id, dataStart, dataEnd);
        if (dataEnd <= p) break;
        p = dataEnd;
      }
    };

    const parseBlock = (dataStart, dataEnd, clusterTimecode) => {
      const trk = readEbmlVint(bytes, dataStart, dataEnd);
      if (!trk || trk.value === null) return;
      const tcPos = dataStart + trk.len;
      if (tcPos + 3 > dataEnd) return;
      if (videoTrackNum !== null && trk.value === videoTrackNum) {
        const relTc = readInt16BE(bytes, tcPos);
        const ptsSec = ((clusterTimecode + relTc) * timecodeScaleNs) / 1e9;
        rawFrames.push({ ptsSec, durationSec: null });
      }
    };

    walkChildren(0, len, (topId, topStart, topEnd) => {
      if (topId !== ID_SEGMENT) return;
      walkChildren(topStart, topEnd, (segId, sStart, sEnd) => {
        if (segId === ID_INFO) {
          walkChildren(sStart, sEnd, (iId, iStart, iEnd) => {
            if (iId === ID_TIMECODE_SCALE) {
              timecodeScaleNs = readEbmlUint(bytes, iStart, iEnd - iStart) || 1_000_000;
            } else if (iId === ID_DURATION) {
              const d = readEbmlFloat(bytes, iStart, iEnd - iStart);
              if (Number.isFinite(d) && d > 0) infoDurationUnits = d;
            }
          });
        } else if (segId === ID_TRACKS) {
          walkChildren(sStart, sEnd, (tId, tStart, tEnd) => {
            if (tId !== ID_TRACK_ENTRY) return;
            let num = null;
            let type = null;
            walkChildren(tStart, tEnd, (eId, eStart, eEnd) => {
              if (eId === ID_TRACK_NUMBER) num = readEbmlUint(bytes, eStart, eEnd - eStart);
              else if (eId === ID_TRACK_TYPE) type = readEbmlUint(bytes, eStart, eEnd - eStart);
            });
            if (type === 1 && videoTrackNum === null) videoTrackNum = num;
            else if (type === 2) hasAudioTrack = true;
          });
        } else if (segId === ID_CLUSTER) {
          let clusterTc = 0;
          walkChildren(sStart, sEnd, (cId, cStart, cEnd) => {
            if (cId === ID_CLUSTER_TIMECODE) {
              clusterTc = readEbmlUint(bytes, cStart, cEnd - cStart);
            } else if (cId === ID_SIMPLE_BLOCK) {
              parseBlock(cStart, cEnd, clusterTc);
            } else if (cId === ID_BLOCK_GROUP) {
              walkChildren(cStart, cEnd, (bgId, bgStart, bgEnd) => {
                if (bgId === ID_BLOCK) parseBlock(bgStart, bgEnd, clusterTc);
              });
            }
          });
        }
      });
    });

    if (rawFrames.length === 0) return null;
    const durationHint = infoDurationUnits !== null ? (infoDurationUnits * timecodeScaleNs) / 1e9 : null;
    const stats = computeTimelineStats(rawFrames, durationHint);
    if (!stats) return null;
    return {
      container: 'webm',
      hasAudioTrack,
      ...stats,
    };
  } catch {
    return null;
  }
}

export async function parseWebmVideoTimeline(fileOrBlob, maxBytes = 64 * 1024 * 1024) {
  if (!fileOrBlob || typeof fileOrBlob.arrayBuffer !== 'function') return null;
  if (fileOrBlob.size > maxBytes) return null;
  try {
    const buf = await fileOrBlob.arrayBuffer();
    return parseWebmVideoTimelineFromBuffer(buf);
  } catch {
    return null;
  }
}

/**
 * Sniffs the container magic bytes and extracts exact source video PTS/VFR timeline.
 * Never throws; returns null for unrecognized containers or malformed files.
 */
export async function extractSourceVideoTimeline(fileOrBlob, fallbackDurationSec = null) {
  if (!fileOrBlob || typeof fileOrBlob.slice !== 'function' || fileOrBlob.size < 12) return null;
  try {
    const headBuf = await fileOrBlob.slice(0, Math.min(16, fileOrBlob.size)).arrayBuffer();
    const head = new Uint8Array(headBuf);
    if (head.byteLength >= 8) {
      const boxType = readFourCC(head, 4);
      if (['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip', 'uuid'].includes(boxType)) {
        const res = await parseMp4VideoTimeline(fileOrBlob);
        if (res) {
          if (!Number.isFinite(res.exactDurationSec) && Number.isFinite(fallbackDurationSec) && fallbackDurationSec > 0) {
            res.exactDurationSec = fallbackDurationSec;
          }
          return res;
        }
      }
      if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
        const res = await parseWebmVideoTimeline(fileOrBlob);
        if (res) {
          if (!Number.isFinite(res.exactDurationSec) && Number.isFinite(fallbackDurationSec) && fallbackDurationSec > 0) {
            res.exactDurationSec = fallbackDurationSec;
          }
          return res;
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}
