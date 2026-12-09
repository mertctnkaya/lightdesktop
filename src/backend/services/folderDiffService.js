'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');

const DIFF_SYSTEM_JUNK = new Set([
  'desktop.ini',
  'thumbs.db',
  '.ds_store',
  '$recycle.bin',
  'system volume information',
  '.lightdesktopvault',
]);
const DIFF_MTIME_TOLERANCE_MS = 2000;
const MAX_DIFF_JOBS = 6;
const diffJobsMap = new Map();

function pruneOldDiffJobs() {
  if (diffJobsMap.size <= MAX_DIFF_JOBS) return;
  for (const [id, job] of diffJobsMap.entries()) {
    if (job.status !== 'running') {
      diffJobsMap.delete(id);
      if (diffJobsMap.size <= MAX_DIFF_JOBS) break;
    }
  }
}

async function computeQuickDiffHash(filePath, fileSize) {
  let fh;
  try {
    fh = await fsp.open(filePath, 'r');
    const hash = crypto.createHash('sha1');
    if (fileSize <= 262144) {
      const buf = Buffer.allocUnsafe(fileSize);
      let offset = 0;
      while (offset < fileSize) {
        const res = await fh.read(buf, offset, fileSize - offset, offset);
        if (!res.bytesRead) break;
        offset += res.bytesRead;
      }
      if (offset > 0) hash.update(buf.subarray(0, offset));
      return hash.digest('hex');
    }
    const headBuf = Buffer.allocUnsafe(65536);
    const r1 = await fh.read(headBuf, 0, 65536, 0);
    if (r1.bytesRead > 0) hash.update(headBuf.subarray(0, r1.bytesRead));

    const tailBuf = Buffer.allocUnsafe(65536);
    const r2 = await fh.read(tailBuf, 0, 65536, fileSize - 65536);
    if (r2.bytesRead > 0) hash.update(tailBuf.subarray(0, r2.bytesRead));
    return hash.digest('hex');
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

async function walkDirForDiff(rootDir, side, opts, job) {
  const map = new Map();
  let fileCount = 0;
  let dirCount = 0;
  let totalBytes = 0;
  let yieldedCounter = 0;

  const stack = [{ fullDir: rootDir, relDir: '' }];

  while (stack.length > 0) {
    if (job.cancelled) throw new Error('Karşılaştırma durduruldu');
    const { fullDir, relDir } = stack.pop();

    let handle;
    try {
      handle = await fsp.opendir(fullDir);
    } catch (err) {
      job.skippedErrorCount++;
      if (job.skippedErrors.length < 50) {
        job.skippedErrors.push({ path: fullDir, message: err.message || 'Klasör açılamadı' });
      }
      continue;
    }

    try {
      for await (const dirent of handle) {
        if (job.cancelled) throw new Error('Karşılaştırma durduruldu');
        const name = dirent.name;
        const lowName = name.toLowerCase();
        if (opts.ignoreSystemJunk && DIFF_SYSTEM_JUNK.has(lowName)) continue;
        if (dirent.isSymbolicLink()) continue;

        const fullPath = path.join(fullDir, name);
        const relPath = relDir ? `${relDir}\\${name}` : name;
        const key = relPath.toLowerCase();

        job.currentPath = fullPath;

        let st;
        try {
          st = await fsp.lstat(fullPath);
        } catch (err) {
          job.skippedErrorCount++;
          if (job.skippedErrors.length < 50) {
            job.skippedErrors.push({ path: fullPath, message: err.message || 'Okunamadı' });
          }
          continue;
        }

        if (st.isSymbolicLink()) continue;
        const isDir = st.isDirectory();

        if (isDir) {
          dirCount++;
          map.set(key, {
            relPath,
            name,
            isDir: true,
            size: 0,
            mtimeMs: Math.round(st.mtimeMs || 0),
            ext: '',
          });
          if (opts.recursive) {
            stack.push({ fullDir: fullPath, relDir: relPath });
          }
        } else {
          const sz = Number(st.size) || 0;
          fileCount++;
          totalBytes += sz;
          map.set(key, {
            relPath,
            name,
            isDir: false,
            size: sz,
            mtimeMs: Math.round(st.mtimeMs || 0),
            ext: path.extname(name).toLowerCase(),
          });
        }

        if (side === 'left') job.leftScanned++;
        else job.rightScanned++;

        yieldedCounter++;
        if (yieldedCounter % 120 === 0) {
          await new Promise((r) => setImmediate(r));
        }
      }
    } catch (err) {
      if (job.cancelled) throw err;
      job.skippedErrorCount++;
      if (job.skippedErrors.length < 50) {
        job.skippedErrors.push({ path: fullDir, message: err.message || 'Okuma hatası' });
      }
    }
  }

  return {
    map,
    stats: {
      path: rootDir,
      totalItems: map.size,
      fileCount,
      dirCount,
      totalBytes,
    },
  };
}

function getParentKeyForDiff(key) {
  const idx = key.lastIndexOf('\\');
  return idx === -1 ? '' : key.slice(0, idx);
}

async function compareDiffTrees(leftRes, rightRes, opts, job) {
  const leftMap = leftRes.map;
  const rightMap = rightRes.map;
  const allKeys = new Set([...leftMap.keys(), ...rightMap.keys()]);

  const entries = [];
  const hashCandidates = [];
  let leftOnly = 0;
  let rightOnly = 0;
  let different = 0;
  let equal = 0;

  let iterCount = 0;
  for (const key of allKeys) {
    if (job.cancelled) throw new Error('Karşılaştırma durduruldu');
    const l = leftMap.get(key) || null;
    const r = rightMap.get(key) || null;

    let status = 'equal';
    const reasons = [];

    if (l && !r) {
      status = 'left_only';
      reasons.push('left_only');
      leftOnly++;
    } else if (!l && r) {
      status = 'right_only';
      reasons.push('right_only');
      rightOnly++;
    } else if (l && r) {
      if (l.isDir !== r.isDir) {
        status = 'different';
        reasons.push('type');
        different++;
      } else if (l.isDir && r.isDir) {
        status = 'equal';
        equal++;
      } else if (opts.compareMode === 'name') {
        status = 'equal';
        equal++;
      } else if (opts.compareMode === 'size') {
        if (l.size !== r.size) {
          status = 'different';
          reasons.push('size');
          different++;
        } else {
          status = 'equal';
          equal++;
        }
      } else if (opts.compareMode === 'size_mtime') {
        const sizeDiffers = l.size !== r.size;
        const mtimeDiffers = Math.abs(l.mtimeMs - r.mtimeMs) > DIFF_MTIME_TOLERANCE_MS;
        if (sizeDiffers || mtimeDiffers) {
          status = 'different';
          if (sizeDiffers) reasons.push('size');
          if (mtimeDiffers) reasons.push('mtime');
          different++;
        } else {
          status = 'equal';
          equal++;
        }
      } else if (opts.compareMode === 'hash') {
        if (l.size !== r.size) {
          status = 'different';
          reasons.push('size');
          different++;
        } else {
          status = 'pending_hash';
        }
      }
    }

    const ref = l || r;
    const sizeDiff = (l ? l.size : 0) - (r ? r.size : 0);
    let newerSide = 'same';
    if (l && r && !l.isDir && !r.isDir) {
      if (l.mtimeMs - r.mtimeMs > DIFF_MTIME_TOLERANCE_MS) newerSide = 'left';
      else if (r.mtimeMs - l.mtimeMs > DIFF_MTIME_TOLERANCE_MS) newerSide = 'right';
    }

    const entry = {
      key,
      relPath: ref.relPath,
      name: ref.name,
      isDir: ref.isDir,
      ext: ref.ext || '',
      status,
      reasons,
      sizeDiff,
      newerSide,
      left: l ? { size: l.size, mtimeMs: l.mtimeMs } : null,
      right: r ? { size: r.size, mtimeMs: r.mtimeMs } : null,
      collapsedUnder: '',
      childCount: 0,
      childBytes: 0,
    };

    if (status === 'pending_hash') {
      hashCandidates.push(entry);
    }
    entries.push(entry);

    iterCount++;
    if (iterCount % 400 === 0) {
      await new Promise((rYield) => setImmediate(rYield));
    }
  }

  if (hashCandidates.length > 0) {
    job.phase = 'hashing';
    job.hashTotal = hashCandidates.length;
    job.hashedCount = 0;

    for (const entry of hashCandidates) {
      if (job.cancelled) throw new Error('Karşılaştırma durduruldu');
      const leftFull = path.join(leftRes.stats.path, entry.relPath);
      const rightFull = path.join(rightRes.stats.path, entry.relPath);
      job.currentPath = leftFull;
      try {
        const leftHash = await computeQuickDiffHash(leftFull, entry.left.size);
        if (job.cancelled) throw new Error('Karşılaştırma durduruldu');
        job.currentPath = rightFull;
        const rightHash = await computeQuickDiffHash(rightFull, entry.right.size);
        if (leftHash !== rightHash) {
          entry.status = 'different';
          entry.reasons.push('hash');
          different++;
        } else {
          entry.status = 'equal';
          equal++;
        }
      } catch (err) {
        if (job.cancelled) throw err;
        entry.status = 'different';
        entry.reasons.push('read_error');
        different++;
        job.skippedErrorCount++;
        if (job.skippedErrors.length < 50) {
          job.skippedErrors.push({ path: entry.relPath, message: err.message || 'Hash okunamadı' });
        }
      }
      job.hashedCount++;
      if (job.hashedCount % 25 === 0) {
        await new Promise((rYield) => setImmediate(rYield));
      }
    }
  }

  // Eşleşmeyen klasörlerin altındaki öğeleri üst eksik klasör altında grupla
  const unmatchedDirMap = new Map();
  for (const e of entries) {
    if (e.isDir && (e.status === 'left_only' || e.status === 'right_only')) {
      unmatchedDirMap.set(`${e.status}|${e.key}`, e);
    }
  }

  const unmatchedRoots = new Map();
  for (const [tagKey, dirEntry] of unmatchedDirMap.entries()) {
    const parentKey = getParentKeyForDiff(dirEntry.key);
    if (!parentKey || !unmatchedDirMap.has(`${dirEntry.status}|${parentKey}`)) {
      unmatchedRoots.set(tagKey, dirEntry);
    }
  }

  for (const e of entries) {
    if (e.status !== 'left_only' && e.status !== 'right_only') continue;
    let curParent = getParentKeyForDiff(e.key);
    while (curParent) {
      const rootDir = unmatchedRoots.get(`${e.status}|${curParent}`);
      if (rootDir) {
        e.collapsedUnder = rootDir.key;
        rootDir.childCount++;
        if (!e.isDir) {
          const sz = e.status === 'left_only' ? (e.left?.size || 0) : (e.right?.size || 0);
          rootDir.childBytes += sz;
        }
        break;
      }
      curParent = getParentKeyForDiff(curParent);
    }
  }

  let leftOnlyTop = 0;
  let rightOnlyTop = 0;
  for (const e of entries) {
    if (!e.collapsedUnder) {
      if (e.status === 'left_only') leftOnlyTop++;
      else if (e.status === 'right_only') rightOnlyTop++;
    }
  }

  return {
    entries,
    summary: {
      left: leftRes.stats,
      right: rightRes.stats,
      counts: {
        leftOnly,
        rightOnly,
        different,
        equal,
        totalDiff: leftOnly + rightOnly + different,
        leftOnlyTop,
        rightOnlyTop,
      },
    },
  };
}

function buildDiffJobPayload(job) {
  const base = {
    jobId: job.id,
    status: job.status,
    phase: job.phase,
    leftPath: job.leftPath,
    rightPath: job.rightPath,
    options: job.options,
    leftScanned: job.leftScanned,
    rightScanned: job.rightScanned,
    hashedCount: job.hashedCount,
    hashTotal: job.hashTotal,
    currentPath: job.currentPath,
    durationMs: job.finishedAt ? job.finishedAt - job.startedAt : Date.now() - job.startedAt,
    skippedErrorCount: job.skippedErrorCount,
    skippedErrors: job.skippedErrors,
    error: job.error || null,
  };
  if (job.status === 'done' && job.result) {
    base.summary = {
      ...job.result.summary,
      durationMs: base.durationMs,
      skippedErrorCount: job.skippedErrorCount,
      skippedErrors: job.skippedErrors,
    };
    base.entries = job.result.entries;
  }
  return base;
}

async function startFolderDiff(opts = {}) {
  const rawLeft = String(opts.leftPath || '').trim();
  const rawRight = String(opts.rightPath || '').trim();
  if (!rawLeft || !rawRight) {
    throw new Error('Hem sol hem sağ klasör yolu gereklidir');
  }

  const leftNorm = path.resolve(rawLeft);
  const rightNorm = path.resolve(rawRight);
  if (leftNorm.toLowerCase() === rightNorm.toLowerCase()) {
    throw new Error('Aynı klasör kendisiyle karşılaştırılamaz');
  }

  let leftSt;
  let rightSt;
  try {
    leftSt = await fsp.stat(leftNorm);
  } catch {
    throw new Error(`Sol klasör bulunamadı: ${leftNorm}`);
  }
  if (!leftSt.isDirectory()) throw new Error(`Sol yol bir klasör değil: ${leftNorm}`);

  try {
    rightSt = await fsp.stat(rightNorm);
  } catch {
    throw new Error(`Sağ klasör bulunamadı: ${rightNorm}`);
  }
  if (!rightSt.isDirectory()) throw new Error(`Sağ yol bir klasör değil: ${rightNorm}`);

  const allowedModes = new Set(['size_mtime', 'size', 'name', 'hash']);
  const compareMode = allowedModes.has(opts.compareMode) ? opts.compareMode : 'size_mtime';
  const cleanOpts = {
    recursive: opts.recursive !== false,
    compareMode,
    ignoreSystemJunk: opts.ignoreSystemJunk !== false,
  };

  pruneOldDiffJobs();
  const jobId = 'diff_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  const job = {
    id: jobId,
    status: 'running',
    phase: 'scanning_left',
    leftPath: leftNorm,
    rightPath: rightNorm,
    options: cleanOpts,
    leftScanned: 0,
    rightScanned: 0,
    hashedCount: 0,
    hashTotal: 0,
    currentPath: leftNorm,
    startedAt: Date.now(),
    finishedAt: 0,
    cancelled: false,
    skippedErrorCount: 0,
    skippedErrors: [],
    result: null,
    error: null,
  };
  diffJobsMap.set(jobId, job);

  const runPromise = (async () => {
    try {
      job.phase = 'scanning_left';
      const leftRes = await walkDirForDiff(leftNorm, 'left', cleanOpts, job);
      job.phase = 'scanning_right';
      const rightRes = await walkDirForDiff(rightNorm, 'right', cleanOpts, job);
      job.phase = 'comparing';
      const cmp = await compareDiffTrees(leftRes, rightRes, cleanOpts, job);
      job.result = cmp;
      job.status = 'done';
      job.phase = 'done';
      job.finishedAt = Date.now();
    } catch (err) {
      job.finishedAt = Date.now();
      if (job.cancelled) {
        job.status = 'cancelled';
        job.phase = 'cancelled';
        job.error = 'Karşılaştırma kullanıcı tarafından durduruldu';
      } else {
        job.status = 'error';
        job.phase = 'error';
        job.error = err.message || 'Karşılaştırma hatası';
      }
    }
  })();

  await Promise.race([runPromise, new Promise((r) => setTimeout(r, 200))]);
  return buildDiffJobPayload(job);
}

function getFolderDiffStatus(jobId) {
  const job = diffJobsMap.get(String(jobId || ''));
  if (!job) return null;
  return buildDiffJobPayload(job);
}

function cancelFolderDiff(jobId) {
  const job = diffJobsMap.get(String(jobId || ''));
  if (!job) return { ok: false, error: 'Karşılaştırma işi bulunamadı' };
  job.cancelled = true;
  return { ok: true };
}

module.exports = {
  startFolderDiff,
  getFolderDiffStatus,
  cancelFolderDiff,
};
