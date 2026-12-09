'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { execFile } = require('node:child_process');
const idx = require('../../indexer-and-thumbs');
const { db, cachedThumbSet } = require('../../indexer/db/sqliteConnection');
const { markDirMutated } = require('./mutationTracker');
const { releaseOpenStreamsForPaths } = require('./streamRegistry');
const { runPowerShellEnv } = require('../utils/psRunner');

const ORIENTATIONS_FILE = path.join(idx.CACHE_ROOT, 'media-orientations.json');
const MP4_EXTS = new Set(['.mp4', '.mov', '.m4v', '.3gp']);

// ISO/IEC 14496-12 tkhd 36-byte transformation matrices (0°, 90° CW, 180°, 270° CW)
const TKHD_MATRICES = {
  0: [65536, 0, 0, 0, 65536, 0, 0, 0, 1073741824],
  90: [0, 65536, 0, -65536, 0, 0, 0, 0, 1073741824],
  180: [-65536, 0, 0, 0, -65536, 0, 0, 0, 1073741824],
  270: [0, -65536, 0, 65536, 0, 0, 0, 0, 1073741824],
};

let orientationMapCache = null;

function normMediaKey(filePath) {
  return path.resolve(String(filePath || '')).toLowerCase();
}

function normalizeAngle(deg) {
  const n = Math.round(Number(deg) || 0);
  return ((n % 360) + 360) % 360;
}

function loadOrientationMap() {
  if (orientationMapCache) return orientationMapCache;
  const map = new Map();
  try {
    if (fs.existsSync(ORIENTATIONS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(ORIENTATIONS_FILE, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw)) {
          const deg = normalizeAngle(v);
          if (deg !== 0) map.set(normMediaKey(k), deg);
        }
      }
    }
  } catch {}
  orientationMapCache = map;
  return orientationMapCache;
}

function saveOrientationMap() {
  const map = loadOrientationMap();
  const obj = {};
  for (const [k, v] of map.entries()) {
    const deg = normalizeAngle(v);
    if (deg !== 0) obj[k] = deg;
  }
  try {
    fs.mkdirSync(path.dirname(ORIENTATIONS_FILE), { recursive: true });
    fs.writeFileSync(ORIENTATIONS_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch {}
}

function getMediaResidualAngle(filePath) {
  if (!filePath) return 0;
  return loadOrientationMap().get(normMediaKey(filePath)) || 0;
}

function setMediaResidualAngle(filePath, deg) {
  const key = normMediaKey(filePath);
  const clean = normalizeAngle(deg);
  const map = loadOrientationMap();
  if (clean === 0) map.delete(key);
  else map.set(key, clean);
  saveOrientationMap();
  return clean;
}

function invalidateMediaCaches(filePath, nextStat = null) {
  const resolved = path.resolve(filePath);
  try {
    const rows = db.prepare('SELECT cache_key, thumb_file FROM thumbs WHERE file_path = ?').all(resolved);
    for (const row of rows) {
      if (row.thumb_file) {
        cachedThumbSet.delete(row.thumb_file);
        try { fs.unlinkSync(path.join(idx.THUMBS_DIR, row.thumb_file)); } catch {}
      }
      if (row.cache_key) {
        try { fs.unlinkSync(path.join(idx.STORYBOARDS_DIR, `${row.cache_key}_sb.jpg`)); } catch {}
      }
    }
    db.prepare('DELETE FROM thumbs WHERE file_path = ?').run(resolved);
  } catch {}

  if (nextStat) {
    try {
      db.prepare('UPDATE file_index SET mtime = ?, size = ? WHERE path = ?').run(
        Math.floor(nextStat.mtimeMs || 0),
        Number(nextStat.size || 0),
        resolved
      );
    } catch {}
  }
  markDirMutated(path.dirname(resolved));
}

function detectAngleFromTkhdValues(vals) {
  const [a, b, , c, d] = vals;
  if (a > 0 && b === 0 && c === 0 && d > 0) return 0;
  if (a === 0 && b > 0 && c < 0 && d === 0) return 90;
  if (a < 0 && b === 0 && c === 0 && d < 0) return 180;
  if (a === 0 && b < 0 && c > 0 && d === 0) return 270;
  const approx = normalizeAngle(Math.round((Math.atan2(b, a) * 180) / Math.PI / 90) * 90);
  return approx;
}

function matrixToBuffer(vals) {
  const buf = Buffer.allocUnsafe(36);
  for (let i = 0; i < 9; i++) buf.writeInt32BE(vals[i], i * 4);
  return buf;
}

function readBoxHeader(buf, offset, limit) {
  if (offset + 8 > limit) return null;
  const size32 = buf.readUInt32BE(offset);
  const type = buf.toString('ascii', offset + 4, offset + 8);
  let headerLen = 8;
  let boxSize = size32;
  if (size32 === 1) {
    if (offset + 16 > limit) return null;
    headerLen = 16;
    boxSize = Number(buf.readBigUInt64BE(offset + 8));
  } else if (size32 === 0) {
    boxSize = limit - offset;
  }
  if (!Number.isFinite(boxSize) || boxSize < headerLen || offset + boxSize > limit) return null;
  return { type, headerLen, boxSize, end: offset + boxSize };
}

async function tryPatchMp4TkhdRotation(filePath, cwDeltaDeg) {
  let fh;
  try {
    fh = await fsp.open(filePath, 'r+');
    const st = await fh.stat();
    const fileSize = st.size;
    const hdr = Buffer.allocUnsafe(16);
    let pos = 0;
    let moovPos = -1;
    let moovSize = 0;
    let moovHdrLen = 8;

    while (pos + 8 <= fileSize) {
      const { bytesRead } = await fh.read(hdr, 0, 16, pos);
      if (bytesRead < 8) break;
      const size32 = hdr.readUInt32BE(0);
      const type = hdr.toString('ascii', 4, 8);
      let hdrLen = 8;
      let boxSize = size32;
      if (size32 === 1) {
        if (bytesRead < 16) break;
        hdrLen = 16;
        boxSize = Number(hdr.readBigUInt64BE(8));
      } else if (size32 === 0) {
        boxSize = fileSize - pos;
      }
      if (!Number.isFinite(boxSize) || boxSize < hdrLen || pos + boxSize > fileSize) break;
      if (type === 'moov') {
        moovPos = pos;
        moovSize = boxSize;
        moovHdrLen = hdrLen;
        break;
      }
      pos += boxSize;
    }

    if (moovPos < 0 || moovSize <= moovHdrLen || moovSize > 64 * 1024 * 1024) {
      return { patched: false, reason: 'moov_not_found' };
    }

    const moovBuf = Buffer.allocUnsafe(moovSize);
    await fh.read(moovBuf, 0, moovSize, moovPos);

    let patchedCount = 0;
    let lastNextAngle = 0;
    let mOff = moovHdrLen;

    while (mOff + 8 <= moovSize) {
      const box = readBoxHeader(moovBuf, mOff, moovSize);
      if (!box) break;
      if (box.type === 'trak') {
        let tOff = mOff + box.headerLen;
        while (tOff + 8 <= box.end) {
          const sub = readBoxHeader(moovBuf, tOff, box.end);
          if (!sub) break;
          if (sub.type === 'tkhd') {
            const payload = tOff + sub.headerLen;
            if (payload + 80 <= sub.end) {
              const ver = moovBuf[payload];
              const matOff = payload + 4 + (ver === 1 ? 32 : 20) + 16;
              if (matOff + 44 <= sub.end) {
                const w = moovBuf.readUInt32BE(matOff + 36) >>> 16;
                const h = moovBuf.readUInt32BE(matOff + 40) >>> 16;
                if (w > 0 && h > 0) {
                  const vals = [];
                  for (let k = 0; k < 9; k++) vals.push(moovBuf.readInt32BE(matOff + k * 4));
                  const curAngle = detectAngleFromTkhdValues(vals);
                  const nextAngle = normalizeAngle(curAngle + cwDeltaDeg);
                  const nextBuf = matrixToBuffer(TKHD_MATRICES[nextAngle] || TKHD_MATRICES[0]);
                  await fh.write(nextBuf, 0, 36, moovPos + matOff);
                  patchedCount++;
                  lastNextAngle = nextAngle;
                }
              }
            }
          }
          tOff = sub.end;
        }
      }
      mOff = box.end;
    }

    if (patchedCount === 0) return { patched: false, reason: 'no_video_tkhd' };
    const now = new Date();
    try { await fh.utimes(now, now); } catch {}
    return { patched: true, nextAngle: lastNextAngle };
  } catch (err) {
    return { patched: false, reason: err.code || err.message };
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

function buildFfmpegTranspose(cwDelta) {
  if (cwDelta === 90) return 'transpose=1';
  if (cwDelta === 180) return 'transpose=1,transpose=1';
  if (cwDelta === 270) return 'transpose=2';
  return '';
}

function runExecFile(bin, args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, _stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message || 'Komut başarısız').trim()));
      resolve();
    });
  });
}

async function rotateWithDotNet(filePath, cwDelta) {
  let flipName = '';
  if (cwDelta === 90) flipName = 'Rotate90FlipNone';
  else if (cwDelta === 180) flipName = 'Rotate180FlipNone';
  else if (cwDelta === 270) flipName = 'Rotate270FlipNone';
  else return false;

  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$src = $env:LD_ROT_SRC
$tmp = $env:LD_ROT_TMP
$img = [System.Drawing.Image]::FromFile($src)
try {
  $fmt = $img.RawFormat
  $img.RotateFlip([System.Drawing.RotateFlipType]::${flipName})
  $img.Save($tmp, $fmt)
} finally {
  $img.Dispose()
}
`;
  const pInfo = path.parse(filePath);
  const tmpPath = path.join(pInfo.dir, `.${pInfo.name}.ldrot_${Date.now()}${pInfo.ext}`);
  try {
    await runPowerShellEnv(psScript, { LD_ROT_SRC: filePath, LD_ROT_TMP: tmpPath }, 30000);
    await fsp.rename(tmpPath, filePath);
    return true;
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) await fsp.unlink(tmpPath); } catch {}
    throw err;
  }
}

async function rotateImageOrGif(filePath, ext, cwDelta) {
  await releaseOpenStreamsForPaths([filePath]);
  const ffmpegBin = idx.getFfmpegBin();
  const pInfo = path.parse(filePath);
  const tmpPath = path.join(pInfo.dir, `.${pInfo.name}.ldrot_${Date.now()}${ext}`);

  if (ffmpegBin) {
    const tr = buildFfmpegTranspose(cwDelta);
    const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', filePath];
    if (ext === '.gif') {
      args.push('-lavfi', `${tr},split[s0][s1];[s0]palettegen=reserve_transparent=1[p];[s1][p]paletteuse`);
    } else {
      args.push('-vf', tr);
      if (ext === '.jpg' || ext === '.jpeg') args.push('-q:v', '2');
    }
    args.push(tmpPath);

    try {
      await runExecFile(ffmpegBin, args, 90000);
      if (fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 0) {
        await fsp.rename(tmpPath, filePath);
        return 'ffmpeg';
      }
    } catch {
      try { if (fs.existsSync(tmpPath)) await fsp.unlink(tmpPath); } catch {}
      if (ext === '.gif') throw new Error('GIF dosyası döndürülemedi');
    }
  }

  await rotateWithDotNet(filePath, cwDelta);
  return 'dotnet';
}

async function rotateMediaFile(targetPath, deltaDeg = 90) {
  const filePath = path.resolve(String(targetPath || ''));
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('Medya dosyası bulunamadı');
  }
  const cwDelta = normalizeAngle(deltaDeg);
  if (cwDelta === 0) {
    const st0 = await fsp.stat(filePath);
    return { ok: true, mode: 'noop', residualAngle: getMediaResidualAngle(filePath), mtime: Math.floor(st0.mtimeMs), size: st0.size };
  }

  const ext = path.extname(filePath).toLowerCase();
  const category = idx.getCategory(ext, false);
  if (category !== 'image' && category !== 'video') {
    throw new Error('Yalnızca fotoğraf, GIF ve video dosyaları döndürülebilir');
  }

  // 1) MP4 / MOV / M4V / 3GP: Anında yerinde 36-byte tkhd yama
  if (MP4_EXTS.has(ext)) {
    let res = await tryPatchMp4TkhdRotation(filePath, cwDelta);
    if (!res.patched && (res.reason === 'EBUSY' || res.reason === 'EPERM')) {
      await releaseOpenStreamsForPaths([filePath]);
      res = await tryPatchMp4TkhdRotation(filePath, cwDelta);
    }
    if (res.patched) {
      setMediaResidualAngle(filePath, 0);
      const st = await fsp.stat(filePath);
      invalidateMediaCaches(filePath, st);
      return {
        ok: true,
        mode: 'tkhd',
        residualAngle: 0,
        diskAngle: res.nextAngle,
        mtime: Math.floor(st.mtimeMs),
        size: st.size,
      };
    }
  }

  // 2) Fotoğraf ve GIF: Fiziksel dosya döndürme
  if (category === 'image') {
    const mode = await rotateImageOrGif(filePath, ext, cwDelta);
    setMediaResidualAngle(filePath, 0);
    const st = await fsp.stat(filePath);
    invalidateMediaCaches(filePath, st);
    return {
      ok: true,
      mode,
      residualAngle: 0,
      mtime: Math.floor(st.mtimeMs),
      size: st.size,
    };
  }

  // 3) Diğer Video Formatları (.mkv, .webm, .avi vb.) veya kilitli/tkhd-siz MP4
  const ffmpegBin = idx.getFfmpegBin();
  if (ffmpegBin && ['.mkv', '.mov', '.mp4', '.m4v', '.3gp'].includes(ext)) {
    await releaseOpenStreamsForPaths([filePath]);
    const pInfo = path.parse(filePath);
    const tmpPath = path.join(pInfo.dir, `.${pInfo.name}.ldrot_${Date.now()}${ext}`);
    const ffRot = normalizeAngle(360 - cwDelta);
    try {
      await runExecFile(ffmpegBin, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-display_rotation:v:0', String(ffRot), '-i', filePath, '-c', 'copy', tmpPath], 120000);
      if (fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 0) {
        await fsp.rename(tmpPath, filePath);
        setMediaResidualAngle(filePath, 0);
        const st = await fsp.stat(filePath);
        invalidateMediaCaches(filePath, st);
        return { ok: true, mode: 'ffmpeg_copy', residualAngle: 0, mtime: Math.floor(st.mtimeMs), size: st.size };
      }
    } catch {
      try { if (fs.existsSync(tmpPath)) await fsp.unlink(tmpPath); } catch {}
    }
  }

  // Fallback: Kalıcı oryantasyon deposu (dosya kilitli veya container desteklemiyorsa)
  const nextResidual = setMediaResidualAngle(filePath, getMediaResidualAngle(filePath) + cwDelta);
  const st = await fsp.stat(filePath);
  invalidateMediaCaches(filePath, st);
  return {
    ok: true,
    mode: 'residual',
    residualAngle: nextResidual,
    mtime: Math.floor(st.mtimeMs),
    size: st.size,
  };
}

module.exports = {
  getMediaResidualAngle,
  setMediaResidualAngle,
  tryPatchMp4TkhdRotation,
  rotateMediaFile,
};
