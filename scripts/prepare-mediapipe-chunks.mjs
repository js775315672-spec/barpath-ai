import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MiB — safely below 4 MB proxy limits
const ROOT = path.resolve(process.cwd());
const SRC_DIR = path.join(ROOT, 'public', 'mediapipe');
const OUT_DIR = path.join(ROOT, 'public', 'mediapipe-chunks');
const PKG_JSON = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', '@mediapipe', 'tasks-vision', 'package.json'), 'utf8'));
const PKG_VER = PKG_JSON.version;

const NODE_WASM_DIR = path.join(ROOT, 'node_modules', '@mediapipe', 'tasks-vision', 'wasm');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function ensureCleanDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function verifyMatchesNodeModules(relPath) {
  const pubFile = path.join(SRC_DIR, 'wasm', relPath);
  const nmFile = path.join(NODE_WASM_DIR, relPath);
  if (!fs.existsSync(pubFile) || !fs.existsSync(nmFile)) {
    throw new Error(`Missing WASM file: ${relPath}`);
  }
  const pubHash = sha256(fs.readFileSync(pubFile));
  const nmHash = sha256(fs.readFileSync(nmFile));
  if (pubHash !== nmHash) {
    throw new Error(`Hash mismatch for ${relPath}: public=${pubHash} vs node_modules=${nmHash}`);
  }
  return pubHash;
}

ensureCleanDir(OUT_DIR);

const manifest = {
  packageVersion: PKG_VER,
  generatedAt: new Date().toISOString(),
  chunkSizeBytes: CHUNK_SIZE,
  assets: {},
};

// Verify and copy JS loaders (< 400KB each)
for (const jsName of ['vision_wasm_internal.js', 'vision_wasm_nosimd_internal.js']) {
  const expectedHash = verifyMatchesNodeModules(jsName);
  const buf = fs.readFileSync(path.join(SRC_DIR, 'wasm', jsName));
  fs.writeFileSync(path.join(OUT_DIR, jsName), buf);
  manifest.assets[jsName] = {
    type: 'js',
    totalBytes: buf.byteLength,
    sha256: expectedHash,
    file: jsName,
    parts: [{ file: jsName, bytes: buf.byteLength, sha256: expectedHash }],
  };
}

// Verify and split large WASM binaries into 2 MiB chunks
for (const wasmName of ['vision_wasm_internal.wasm', 'vision_wasm_nosimd_internal.wasm']) {
  const fullHash = verifyMatchesNodeModules(wasmName);
  const buf = fs.readFileSync(path.join(SRC_DIR, 'wasm', wasmName));
  const parts = [];
  for (let offset = 0, idx = 0; offset < buf.byteLength; offset += CHUNK_SIZE, idx++) {
    const slice = buf.subarray(offset, Math.min(buf.byteLength, offset + CHUNK_SIZE));
    const partName = `${wasmName}.part${idx}`;
    fs.writeFileSync(path.join(OUT_DIR, partName), slice);
    parts.push({ file: partName, bytes: slice.byteLength, sha256: sha256(slice) });
  }
  manifest.assets[wasmName] = {
    type: 'wasm',
    totalBytes: buf.byteLength,
    sha256: fullHash,
    parts,
  };
}

// Split pose_landmarker_lite.task (~5.6MB) into 2 MiB chunks
const modelName = 'pose_landmarker_lite.task';
const modelPath = path.join(SRC_DIR, modelName);
if (!fs.existsSync(modelPath)) {
  throw new Error(`Missing model file: ${modelPath}`);
}
const modelBuf = fs.readFileSync(modelPath);
const modelParts = [];
for (let offset = 0, idx = 0; offset < modelBuf.byteLength; offset += CHUNK_SIZE, idx++) {
  const slice = modelBuf.subarray(offset, Math.min(modelBuf.byteLength, offset + CHUNK_SIZE));
  const partName = `${modelName}.part${idx}`;
  fs.writeFileSync(path.join(OUT_DIR, partName), slice);
  modelParts.push({ file: partName, bytes: slice.byteLength, sha256: sha256(slice) });
}
manifest.assets[modelName] = {
  type: 'model',
  totalBytes: modelBuf.byteLength,
  sha256: sha256(modelBuf),
  parts: modelParts,
};

fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log('Prepared mediapipe-chunks for @mediapipe/tasks-vision', PKG_VER);
for (const [k, v] of Object.entries(manifest.assets)) {
  console.log(`  ${k}: ${v.totalBytes} bytes, ${v.parts.length} part(s), sha256=${v.sha256.slice(0, 12)}...`);
}
