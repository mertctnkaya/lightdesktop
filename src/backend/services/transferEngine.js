'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const readline = require('node:readline');
const idx = require('../../indexer-and-thumbs');
const { markDirMutated, markDirsMutated, makeUniquePath } = require('./mutationTracker');
const { releaseOpenStreamsForPaths } = require('./streamRegistry');
const { pushUndoEntry, movePathSafe } = require('./undoService');
const { sendPathsToRecycleBin, getLastKnownTrashCount, setLastKnownTrashCount } = require('./recycleBinService');
const { recordAppError } = require('./loggerService');
const { isPathProtected, moveToProtectedVault } = require('./protectedVaultService');

// ---------- HDD Dostu Sıralı Transfer Kuyruğu (Concurrency = 1) ----------
const transferState = {
  jobs: [],
  activeJob: null,
  paused: false,
  workerRunning: false,
};


async function computeQuickFileHash(filePath, fileSize) {
  let fh;
  try {
    fh = await fsp.open(filePath, 'r');
    const hash = crypto.createHash('sha1');
    const headLen = Math.min(65536, fileSize);
    if (headLen > 0) {
      const headBuf = Buffer.allocUnsafe(headLen);
      const r1 = await fh.read(headBuf, 0, headLen, 0);
      hash.update(headBuf.subarray(0, r1.bytesRead));
    }
    if (fileSize > 65536) {
      const tailLen = Math.min(65536, fileSize - 65536);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const r2 = await fh.read(tailBuf, 0, tailLen, fileSize - tailLen);
      hash.update(tailBuf.subarray(0, r2.bytesRead));
    }
    return hash.digest('hex');
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

async function copyFileStreamSafe(src, dest, job) {
  const st = await fsp.stat(src);
  let copied = 0;
  const startedAt = Date.now();

  await new Promise((resolve, reject) => {
    const rs = fs.createReadStream(src, { highWaterMark: 4 * 1024 * 1024 });
    const ws = fs.createWriteStream(dest, { highWaterMark: 4 * 1024 * 1024 });
    let aborted = false;

    const checkPauseAndCancel = setInterval(() => {
      if (job.cancelled && !aborted) {
        aborted = true;
        clearInterval(checkPauseAndCancel);
        rs.destroy(new Error('İptal edildi'));
        ws.destroy();
      } else if (transferState.paused && !rs.isPaused()) {
        rs.pause();
      } else if (!transferState.paused && rs.isPaused()) {
        rs.resume();
      }
    }, 100);

    rs.on('data', (chunk) => {
      copied += chunk.length;
      job.doneBytes += chunk.length;
      const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
      job.speedBps = Math.round(copied / elapsedSec);
    });
    rs.on('error', (err) => {
      clearInterval(checkPauseAndCancel);
      ws.destroy();
      reject(err);
    });
    ws.on('error', (err) => {
      clearInterval(checkPauseAndCancel);
      rs.destroy();
      reject(err);
    });
    ws.on('finish', () => {
      clearInterval(checkPauseAndCancel);
      resolve();
    });
    rs.pipe(ws);
  });

  // Boyut bütünlüğü doğrulaması (6 yıllık HDD bozuk sektör koruması)
  const destSt = await fsp.stat(dest);
  if (destSt.size !== st.size) {
    await fsp.unlink(dest).catch(() => {});
    throw new Error('Doğrulama hatası: hedef dosya boyutu uyuşmuyor');
  }

  // Tarih bilgisini koru
  await fsp.utimes(dest, st.atime, st.mtime).catch(() => {});
}

async function collectFilesRecursive(srcPath) {
  const st = await fsp.stat(srcPath);
  if (!st.isDirectory()) {
    return { totalBytes: st.size, dirs: [], files: [{ src: srcPath, rel: path.basename(srcPath), size: st.size }] };
  }
  const baseName = path.basename(srcPath);
  const dirs = [baseName];
  const files = [];
  let totalBytes = 0;

  async function walk(cur, relBase) {
    const handle = await fsp.opendir(cur);
    for await (const dirent of handle) {
      const full = path.join(cur, dirent.name);
      const rel = path.join(relBase, dirent.name);
      if (dirent.isDirectory()) {
        dirs.push(rel);
        await walk(full, rel);
      } else {
        const fst = await fsp.stat(full);
        totalBytes += fst.size;
        files.push({ src: full, rel, size: fst.size });
      }
    }
  }
  await walk(srcPath, baseName);
  return { totalBytes, dirs, files };
}

function pushJobLog(job, file, detail = '', status = 'ok') {
  if (!Array.isArray(job.recentLog)) job.recentLog = [];
  job.recentLog.push({
    file: file || '',
    detail: detail || '',
    status,
    time: Date.now(),
  });
  if (job.recentLog.length > 50) job.recentLog.shift();
}

function updateJobRate(job) {
  const elapsedSec = Math.max(0.2, (Date.now() - (job.startedAt || Date.now())) / 1000);
  job.itemsPerSec = Number((job.doneFiles / elapsedSec).toFixed(1));
}

function createTransferJob(opts = {}) {
  const op = opts.op || 'copy';
  const titleMap = {
    copy: 'Dosyalar Kopyalanıyor',
    move: 'Dosyalar Taşınıyor',
    delete: opts.permanent ? 'Kalıcı Olarak Siliniyor' : "Geri Dönüşüm Kutusu'na Taşınıyor",
    batchRename: 'Toplu Yeniden Adlandırma',
    organizeByDate: opts.organizeMode === 'copy'
      ? 'Tarihe Göre Kopyalanarak Klasörleniyor'
      : 'Tarihe Göre Taşınarak Klasörleniyor',
    diffSync: 'Klasör Farkları Eşitleniyor',
  };
  const job = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    op,
    title: opts.title || titleMap[op] || 'İşlem Yürütülüyor',
    sources: Array.isArray(opts.sources) ? opts.sources.map((s) => path.resolve(s)) : [],
    destDir: opts.destDir ? path.resolve(opts.destDir) : '',
    parentDir: opts.parentDir ? path.resolve(opts.parentDir) : '',
    organizeMode: opts.organizeMode === 'copy' ? 'copy' : 'move',
    outputFolderName: opts.outputFolderName || '',
    syncItems: Array.isArray(opts.syncItems) ? opts.syncItems : [],
    conflict: opts.conflict || 'rename',
    permanent: Boolean(opts.permanent),
    pattern: opts.pattern || '{name}_{n}',
    startNum: Number(opts.startNum) || 1,
    originTag: opts.originTag || '',
    createdDir: opts.createdDir ? path.resolve(opts.createdDir) : '',
    status: 'queued',
    totalFiles: Number(opts.totalFiles) || 0,
    doneFiles: 0,
    errorCount: 0,
    totalBytes: 0,
    doneBytes: 0,
    speedBps: 0,
    itemsPerSec: 0,
    currentFile: '',
    currentTarget: '',
    cancelled: false,
    startedAt: 0,
    finishedAt: 0,
    recentLog: [],
    error: null,
  };
  transferState.jobs.push(job);
  if (transferState.jobs.length > 25) {
    const finishedIdx = transferState.jobs.findIndex(
      (j) => j.status === 'completed' || j.status === 'cancelled' || j.status === 'error'
    );
    if (finishedIdx !== -1) transferState.jobs.splice(finishedIdx, 1);
  }
  return job;
}

async function waitWhilePaused(job) {
  while (transferState.paused && !job.cancelled) {
    await new Promise((r) => setTimeout(r, 150));
  }
  if (job.cancelled) throw new Error('İptal edildi');
}

async function runRecycleBinJob(job) {
  await releaseOpenStreamsForPaths(job.sources);
  const listFile = path.join(idx.CACHE_ROOT, `del-${job.id}.txt`);
  const pauseFlagFile = path.join(idx.CACHE_ROOT, `pause-${job.id}.flag`);
  await fsp.writeFile(listFile, job.sources.join('\n'), 'utf8');

  const psScript = `
    $OutputEncoding = [System.Text.Encoding]::UTF8
    try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
    Add-Type -AssemblyName Microsoft.VisualBasic
    $script:ldShell = $null
    function Move-ToRecycleBinSafe($p, $isDir) {
      try {
        if ($isDir) {
          [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin')
        } else {
          [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin')
        }
        return
      } catch {
        $firstErr = $_.Exception.Message
        try {
          if ($null -eq $script:ldShell) { $script:ldShell = New-Object -ComObject Shell.Application }
          $rb = $script:ldShell.NameSpace(10)
          if ($null -ne $rb) {
            $rb.MoveHere($p, 0x414)
            for ($w = 0; $w -lt 150; $w++) {
              if (-not (Test-Path -LiteralPath $p)) { return }
              Start-Sleep -Milliseconds 100
            }
          }
        } catch {}
        if (-not (Test-Path -LiteralPath $p)) { return }
        if ($firstErr -match 'Win32') {
          throw "Bu öğe (uzun yol veya sembolik bağlantı nedeniyle) Geri Dönüşüm Kutusu'na taşınamadı. Kalıcı silmek için Shift+Del kullanabilirsiniz."
        }
        throw $firstErr
      }
    }
    $lines = [System.IO.File]::ReadAllLines($env:LD_DEL_FILE, [System.Text.Encoding]::UTF8)
    foreach ($p in $lines) {
      while ($env:LD_PAUSE_FILE -and (Test-Path -LiteralPath $env:LD_PAUSE_FILE)) { Start-Sleep -Milliseconds 200 }
      if ([string]::IsNullOrWhiteSpace($p)) { continue }
      try {
        if (Test-Path -LiteralPath $p -PathType Container) {
          Move-ToRecycleBinSafe $p $true
          [Console]::Out.WriteLine('OK|' + $p)
        } elseif (Test-Path -LiteralPath $p -PathType Leaf) {
          Move-ToRecycleBinSafe $p $false
          [Console]::Out.WriteLine('OK|' + $p)
        } else {
          [Console]::Out.WriteLine('ERR|' + $p + '|Dosya veya klasör bulunamadı')
        }
      } catch {
        $msg = $_.Exception.Message -replace "[\\r\\n]+", " "
        [Console]::Out.WriteLine('ERR|' + $p + '|' + $msg)
      }
      [Console]::Out.Flush()
    }
  `;

  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  let stderrBuf = '';

  try {
    if (transferState.paused) {
      await fsp.writeFile(pauseFlagFile, '1', 'utf8').catch(() => {});
    }

    await new Promise((resolve, reject) => {
      const proc = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        {
          env: { ...process.env, LD_DEL_FILE: listFile, LD_PAUSE_FILE: pauseFlagFile },
          windowsHide: true,
        }
      );
      job._proc = proc;
      job._pauseFlagFile = pauseFlagFile;

      const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
      const trashedPaths = [];
      rl.on('line', (line) => {
        if (line.startsWith('OK|')) {
          const fp = line.slice(3);
          idx.removeIndexedPath(fp);
          trashedPaths.push(fp);
          job.doneFiles++;
          job.currentFile = path.basename(fp) || fp;
          job.currentTarget = fp;
          updateJobRate(job);
          pushJobLog(job, job.currentFile, `${fp} → Çöp Kutusu`, 'ok');
        } else if (line.startsWith('ERR|')) {
          const rest = line.slice(4);
          const sep = rest.indexOf('|');
          const fp = sep === -1 ? rest : rest.slice(0, sep);
          const errMsg = sep === -1 ? 'Silme hatası' : rest.slice(sep + 1);
          job.doneFiles++;
          job.errorCount++;
          job.currentFile = path.basename(fp) || fp;
          job.currentTarget = fp;
          updateJobRate(job);
          recordAppError('Çöpe Taşıma', fp, errMsg);
          pushJobLog(job, job.currentFile, errMsg, 'error');
        }
      });

      proc.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
      });

      let settled = false;
      const finishResolve = () => { if (!settled) { settled = true; resolve(); } };
      const finishReject = (err) => { if (!settled) { settled = true; reject(err); } };

      const ctlTimer = setInterval(() => {
        if (job.cancelled) {
          clearInterval(ctlTimer);
          try { fs.unlinkSync(pauseFlagFile); } catch {}
          if (proc.pid) {
            execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
          }
          try { proc.kill('SIGKILL'); } catch {}
          setTimeout(() => {
            rl.close();
            finishReject(new Error('İptal edildi'));
          }, 400);
          return;
        }
        if (transferState.paused) {
          if (!fs.existsSync(pauseFlagFile)) {
            try { fs.writeFileSync(pauseFlagFile, '1'); } catch {}
          }
        } else if (fs.existsSync(pauseFlagFile)) {
          try { fs.unlinkSync(pauseFlagFile); } catch {}
        }
      }, 150);

      proc.on('error', (err) => {
        clearInterval(ctlTimer);
        rl.close();
        finishReject(err);
      });

      proc.on('close', (code) => {
        clearInterval(ctlTimer);
        rl.close();
        try {
          if (trashedPaths.length > 0) {
            const curTrashCount = getLastKnownTrashCount();
            if (curTrashCount !== null) setLastKnownTrashCount(curTrashCount + trashedPaths.length);
            const refreshDirs = Array.from(new Set(trashedPaths.map((p) => path.dirname(p))));
            pushUndoEntry({
              type: 'trash',
              label: `Çöpe Taşıma (${trashedPaths.length} öğe)`,
              items: trashedPaths.map((p) => ({ origPath: p })),
              refreshDirs,
            });
          }
          if (job.cancelled) return finishReject(new Error('İptal edildi'));
          if (code !== 0 && stderrBuf.trim()) {
            return finishReject(new Error(stderrBuf.trim()));
          }
          finishResolve();
        } catch (e) {
          finishReject(e);
        }
      });
    });
  } finally {
    delete job._proc;
    delete job._pauseFlagFile;
    await fsp.unlink(listFile).catch(() => {});
    await fsp.unlink(pauseFlagFile).catch(() => {});
  }
}

async function removeEmptyDirsBottomUp(dirPath) {
  let entries;
  try {
    entries = await fsp.readdir(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  let hasRemaining = false;
  for (const ent of entries) {
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) {
      const subRemoved = await removeEmptyDirsBottomUp(full);
      if (!subRemoved) hasRemaining = true;
    } else {
      hasRemaining = true;
    }
  }
  if (!hasRemaining) {
    try {
      await fsp.rmdir(dirPath);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function checkTransferConflicts(sources = [], destDir = '') {
  const cleanDest = destDir ? path.resolve(String(destDir)) : '';
  const summary = {
    hasConflicts: false,
    conflictingDirs: 0,
    conflictingFiles: 0,
    sameSizeFiles: 0,
    newFiles: 0,
    sampleConflicts: [],
  };
  if (!cleanDest || !Array.isArray(sources) || sources.length === 0) return summary;

  let yieldCount = 0;
  for (const rawSrc of sources) {
    if (!rawSrc) continue;
    const src = path.resolve(String(rawSrc));
    const destTarget = path.join(cleanDest, path.basename(src));
    if (src.toLowerCase() === destTarget.toLowerCase()) continue;

    let srcSt;
    try {
      srcSt = await fsp.stat(src);
    } catch {
      continue;
    }

    if (!srcSt.isDirectory()) {
      let destSt = null;
      try {
        destSt = await fsp.stat(destTarget);
      } catch {}
      if (destSt) {
        summary.conflictingFiles++;
        if (!destSt.isDirectory() && destSt.size === srcSt.size) summary.sameSizeFiles++;
        if (summary.sampleConflicts.length < 8) summary.sampleConflicts.push(path.basename(src));
      } else {
        summary.newFiles++;
      }
      continue;
    }

    let destRootSt = null;
    try {
      destRootSt = await fsp.stat(destTarget);
    } catch {}
    const rootMerge = Boolean(destRootSt && destRootSt.isDirectory());
    if (destRootSt) {
      if (rootMerge) summary.conflictingDirs++;
      else {
        summary.conflictingFiles++;
        if (summary.sampleConflicts.length < 8) summary.sampleConflicts.push(path.basename(src));
      }
    }

    const stack = [{ sDir: src, dDir: destTarget, checkDest: rootMerge }];
    while (stack.length > 0) {
      const { sDir, dDir, checkDest } = stack.pop();
      let handle;
      try {
        handle = await fsp.opendir(sDir);
      } catch {
        continue;
      }
      for await (const dirent of handle) {
        const sChild = path.join(sDir, dirent.name);
        const dChild = path.join(dDir, dirent.name);
        if (dirent.isDirectory()) {
          let subMerge = false;
          if (checkDest) {
            try {
              const dSt = await fsp.stat(dChild);
              subMerge = dSt.isDirectory();
              if (subMerge) summary.conflictingDirs++;
            } catch {}
          }
          stack.push({ sDir: sChild, dDir: dChild, checkDest: subMerge });
        } else {
          if (checkDest) {
            let dFileSt = null;
            try {
              dFileSt = await fsp.stat(dChild);
            } catch {}
            if (dFileSt) {
              summary.conflictingFiles++;
              try {
                const sFileSt = await fsp.stat(sChild);
                if (!dFileSt.isDirectory() && dFileSt.size === sFileSt.size) summary.sameSizeFiles++;
              } catch {}
              if (summary.sampleConflicts.length < 8) {
                summary.sampleConflicts.push(path.relative(cleanDest, dChild));
              }
            } else {
              summary.newFiles++;
            }
          } else {
            summary.newFiles++;
          }
        }
        yieldCount++;
        if (yieldCount % 150 === 0) await new Promise((r) => setImmediate(r));
      }
    }
  }

  summary.hasConflicts = summary.conflictingDirs > 0 || summary.conflictingFiles > 0;
  return summary;
}

async function mergeMoveDirSameDrive(srcDir, destDir, nextJob, movedPairs, createdDirs, refreshDirsSet) {
  const handle = await fsp.opendir(srcDir);
  for await (const dirent of handle) {
    await waitWhilePaused(nextJob);
    const sChild = path.join(srcDir, dirent.name);
    let dChild = path.join(destDir, dirent.name);

    if (dirent.isDirectory()) {
      if (fs.existsSync(dChild)) {
        const dSt = await fsp.stat(dChild).catch(() => null);
        if (dSt && dSt.isDirectory()) {
          await mergeMoveDirSameDrive(sChild, dChild, nextJob, movedPairs, createdDirs, refreshDirsSet);
          continue;
        }
        if (nextJob.conflict === 'skip') {
          pushJobLog(nextJob, dirent.name, 'Atlandı (hedefte dosya var)', 'skip');
          continue;
        }
        if (nextJob.conflict === 'rename') {
          dChild = makeUniquePath(dChild);
          await fsp.rename(sChild, dChild);
          idx.removeIndexedPath(sChild);
          movedPairs.push({ from: sChild, to: dChild });
          continue;
        }
        await releaseOpenStreamsForPaths([dChild]);
        await fsp.rm(dChild, { recursive: true, force: true });
      }
      if (!fs.existsSync(dChild)) createdDirs.push(dChild);
      await fsp.rename(sChild, dChild);
      idx.removeIndexedPath(sChild);
      movedPairs.push({ from: sChild, to: dChild });
      refreshDirsSet.add(destDir);
    } else {
      nextJob.currentFile = dirent.name;
      nextJob.currentTarget = dChild;
      if (fs.existsSync(dChild)) {
        if (nextJob.conflict === 'skip') {
          pushJobLog(nextJob, dirent.name, 'Atlandı (mevcut)', 'skip');
          continue;
        }
        if (nextJob.conflict === 'rename') {
          dChild = makeUniquePath(dChild);
        } else if (nextJob.conflict === 'overwrite') {
          await releaseOpenStreamsForPaths([dChild]);
          await fsp.rm(dChild, { recursive: true, force: true });
        }
      }
      nextJob.currentTarget = dChild;
      await fsp.rename(sChild, dChild);
      idx.removeIndexedPath(sChild);
      movedPairs.push({ from: sChild, to: dChild });
      refreshDirsSet.add(destDir);
      pushJobLog(nextJob, dirent.name, `→ ${dChild}`, 'ok');
    }
  }
}

async function processTransferQueue() {
  if (transferState.workerRunning) return;
  transferState.workerRunning = true;
  try {
    while (true) {
      const nextJob = transferState.jobs.find((j) => j.status === 'queued');
      if (!nextJob) break;

      transferState.activeJob = nextJob;
      nextJob.status = 'running';
      nextJob.startedAt = Date.now();

      try {
        if (nextJob.op === 'delete') {
          nextJob.totalFiles = nextJob.sources.length;
          if (nextJob.permanent) {
            await releaseOpenStreamsForPaths(nextJob.sources);
            for (const resolved of nextJob.sources) {
              await waitWhilePaused(nextJob);
              nextJob.currentFile = path.basename(resolved) || resolved;
              nextJob.currentTarget = resolved;
              try {
                if (isPathProtected(resolved)) {
                  await moveToProtectedVault(resolved, 'permanent-delete');
                } else {
                  await fsp.rm(resolved, { recursive: true, force: true });
                }
                idx.removeIndexedPath(resolved);
                nextJob.doneFiles++;
                updateJobRate(nextJob);
                pushJobLog(nextJob, nextJob.currentFile, `${resolved} (Kalıcı silindi)`, 'ok');
              } catch (err) {
                nextJob.doneFiles++;
                nextJob.errorCount++;
                updateJobRate(nextJob);
                recordAppError('Kalıcı Silme', resolved, err.message);
                pushJobLog(nextJob, nextJob.currentFile, err.message, 'error');
              }
              if (nextJob.doneFiles % 10 === 0) await new Promise((r) => setImmediate(r));
            }
          } else if (nextJob.sources.length > 0) {
            await runRecycleBinJob(nextJob);
          }
        } else if (nextJob.op === 'batchRename') {
          nextJob.totalFiles = nextJob.sources.length;
          let num = Number(nextJob.startNum) || 1;
          const renamedPairs = [];
          for (const oldPath of nextJob.sources) {
            await waitWhilePaused(nextJob);
            nextJob.currentFile = path.basename(oldPath);
            try {
              const dir = path.dirname(oldPath);
              const ext = path.extname(oldPath);
              const base = path.basename(oldPath, ext);
              const st = await fsp.stat(oldPath);
              const d = new Date(st.mtimeMs);
              const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
              const newBase = nextJob.pattern
                .replace(/\{name\}/g, base)
                .replace(/\{n\}/g, String(num).padStart(3, '0'))
                .replace(/\{date\}/g, dateStr);
              const target = makeUniquePath(path.join(dir, newBase + ext));
              nextJob.currentTarget = target;
              await fsp.rename(oldPath, target);
              idx.removeIndexedPath(oldPath);
              renamedPairs.push({ from: oldPath, to: target });
              nextJob.doneFiles++;
              updateJobRate(nextJob);
              pushJobLog(nextJob, path.basename(oldPath), `→ ${path.basename(target)}`, 'ok');
            } catch (err) {
              nextJob.doneFiles++;
              nextJob.errorCount++;
              updateJobRate(nextJob);
              recordAppError('Toplu Adlandırma', oldPath, err.message);
              pushJobLog(nextJob, path.basename(oldPath), err.message, 'error');
            }
            num++;
            if (nextJob.doneFiles % 15 === 0) await new Promise((r) => setImmediate(r));
          }
          if (renamedPairs.length > 0) {
            nextJob.renamedPairs = renamedPairs;
            pushUndoEntry({
              type: 'rename',
              label: `Toplu Adlandırma (${renamedPairs.length} öğe)`,
              items: renamedPairs,
              refreshDirs: Array.from(new Set(renamedPairs.map((p) => path.dirname(p.to)))),
            });
          }
        } else if (nextJob.op === 'organizeByDate') {
          const parentDir = nextJob.parentDir;
          const destBaseDir = nextJob.destDir || parentDir;
          const outputFolderName = nextJob.outputFolderName || getOrganizeOutputFolderName(parentDir);
          const outputRootDir = path.join(destBaseDir, outputFolderName);
          const isCopy = nextJob.organizeMode === 'copy';
          const handle = await fsp.opendir(parentDir, { bufferSize: 128 });
          const files = [];
          const folderSet = new Set();
          let totalBytes = 0;
          for await (const dirent of handle) {
            if (nextJob.cancelled) throw new Error('İptal edildi');
            if (dirent.isDirectory()) continue;
            const fullPath = path.join(parentDir, dirent.name);
            try {
              const st = await fsp.stat(fullPath);
              const d = new Date(st.mtimeMs);
              const yyyy = String(d.getFullYear());
              const mm = `${yyyy}-${String(d.getMonth() + 1).padStart(2, '0')}`;
              const relFolder = path.join(yyyy, mm);
              folderSet.add(relFolder);
              totalBytes += st.size || 0;
              files.push({
                src: fullPath,
                name: dirent.name,
                relFolder,
                size: st.size || 0,
                atime: st.atime,
                mtime: st.mtime,
              });
            } catch (err) {
              nextJob.errorCount++;
              recordAppError('Tarihle Klasörle', fullPath, err.message);
            }
          }
          nextJob.totalFiles = files.length;
          nextJob.totalBytes = totalBytes;
          const createdDirs = [];
          if (!fs.existsSync(outputRootDir)) createdDirs.push(outputRootDir);
          for (const relFolder of folderSet) {
            const absSub = path.join(outputRootDir, relFolder);
            const absYear = path.dirname(absSub);
            if (!fs.existsSync(absYear)) createdDirs.push(absYear);
            if (!fs.existsSync(absSub)) createdDirs.push(absSub);
            await fsp.mkdir(absSub, { recursive: true });
          }
          const organizedPairs = [];
          for (const f of files) {
            await waitWhilePaused(nextJob);
            const target = makeUniquePath(path.join(outputRootDir, f.relFolder, f.name));
            nextJob.currentFile = f.name;
            nextJob.currentTarget = path.join(outputFolderName, f.relFolder, path.basename(target));
            try {
              if (isCopy) {
                await copyFileStreamSafe(f.src, target, nextJob);
                await fsp.utimes(target, f.atime, f.mtime).catch(() => {});
              } else {
                const sameRoot = path.parse(f.src).root.toLowerCase() === path.parse(target).root.toLowerCase();
                if (sameRoot) {
                  await fsp.rename(f.src, target);
                  idx.removeIndexedPath(f.src);
                  nextJob.doneBytes += f.size || 0;
                } else {
                  await copyFileStreamSafe(f.src, target, nextJob);
                  const [srcHash, destHash] = await Promise.all([
                    computeQuickFileHash(f.src, f.size),
                    computeQuickFileHash(target, f.size),
                  ]);
                  if (srcHash !== destHash) {
                    await fsp.unlink(target).catch(() => {});
                    throw new Error('Kopya bütünlük doğrulaması başarısız');
                  }
                  await fsp.utimes(target, f.atime, f.mtime).catch(() => {});
                  await fsp.unlink(f.src);
                  idx.removeIndexedPath(f.src);
                }
              }
              organizedPairs.push({ from: f.src, to: target });
              nextJob.doneFiles++;
              updateJobRate(nextJob);
              pushJobLog(nextJob, f.name, `${isCopy ? '📋' : '→'} ${nextJob.currentTarget}`, 'ok');
            } catch (err) {
              nextJob.doneFiles++;
              nextJob.errorCount++;
              updateJobRate(nextJob);
              recordAppError('Tarihle Klasörle', f.src, err.message);
              pushJobLog(nextJob, f.name, err.message, 'error');
            }
            if (nextJob.doneFiles % 15 === 0) await new Promise((r) => setImmediate(r));
          }
          if (organizedPairs.length > 0) {
            pushUndoEntry({
              type: isCopy ? 'copy' : 'move',
              label: `${isCopy ? 'Tarihle Kopyalayarak Klasörle' : 'Tarihle Taşıyarak Klasörle'} (${organizedPairs.length} öğe)`,
              items: organizedPairs,
              cleanupEmptyDirs: createdDirs,
              refreshDirs: Array.from(new Set([parentDir, destBaseDir])),
            });
          }
        } else if (nextJob.op === 'diffSync') {
          const targetDirs = new Set();
          const syncPlanFiles = [];
          let totalBytes = 0;

          for (const item of nextJob.syncItems || []) {
            await waitWhilePaused(nextJob);
            if (!item || !item.src || !item.dest) continue;
            let st;
            try {
              st = await fsp.stat(item.src);
            } catch (err) {
              nextJob.errorCount++;
              recordAppError('Klasör Eşitleme', item.src, err.message);
              pushJobLog(nextJob, path.basename(item.src), err.message, 'error');
              continue;
            }
            if (st.isDirectory()) {
              const baseName = path.basename(item.src);
              const sub = await collectFilesRecursive(item.src);
              totalBytes += sub.totalBytes;
              for (const relDir of sub.dirs) {
                const subRel = relDir === baseName ? '' : relDir.slice(baseName.length + 1);
                const tDir = subRel ? path.join(item.dest, subRel) : item.dest;
                targetDirs.add(tDir);
              }
              for (const f of sub.files) {
                const subRel = f.rel === baseName ? '' : f.rel.slice(baseName.length + 1);
                const tFile = subRel ? path.join(item.dest, subRel) : item.dest;
                targetDirs.add(path.dirname(tFile));
                syncPlanFiles.push({ src: f.src, dest: tFile, size: f.size });
              }
            } else {
              totalBytes += st.size;
              targetDirs.add(path.dirname(item.dest));
              syncPlanFiles.push({ src: item.src, dest: item.dest, size: st.size });
            }
          }

          nextJob.totalBytes = totalBytes;
          nextJob.totalFiles = syncPlanFiles.length;

          const createdDirs = [];
          const sortedDirs = Array.from(targetDirs).sort((a, b) => a.length - b.length);
          for (const d of sortedDirs) {
            await waitWhilePaused(nextJob);
            if (!fs.existsSync(d)) createdDirs.push(d);
            await fsp.mkdir(d, { recursive: true });
          }

          const copiedPairs = [];
          const refreshDirsSet = new Set(sortedDirs);
          if (nextJob.destDir) refreshDirsSet.add(nextJob.destDir);

          for (const f of syncPlanFiles) {
            await waitWhilePaused(nextJob);
            let target = f.dest;
            if (target.toLowerCase() === path.resolve(f.src).toLowerCase()) {
              nextJob.doneFiles++;
              nextJob.doneBytes += f.size;
              continue;
            }
            if (fs.existsSync(target)) {
              if (nextJob.conflict === 'skip') {
                nextJob.doneBytes += f.size;
                nextJob.doneFiles++;
                updateJobRate(nextJob);
                pushJobLog(nextJob, path.basename(f.src), 'Atlandı (mevcut)', 'skip');
                continue;
              }
              if (nextJob.conflict === 'rename') {
                target = makeUniquePath(target);
              } else if (nextJob.conflict === 'overwrite') {
                await releaseOpenStreamsForPaths([target]);
              }
            }

            nextJob.currentFile = path.basename(f.src);
            nextJob.currentTarget = target;
            try {
              await copyFileStreamSafe(f.src, target, nextJob);
              copiedPairs.push({ from: f.src, to: target });
              refreshDirsSet.add(path.dirname(target));
              nextJob.doneFiles++;
              updateJobRate(nextJob);
              pushJobLog(nextJob, nextJob.currentFile, `→ ${target}`, 'ok');
            } catch (err) {
              if (nextJob.cancelled) throw err;
              nextJob.doneFiles++;
              nextJob.errorCount++;
              updateJobRate(nextJob);
              recordAppError('Klasör Eşitleme', f.src, err.message);
              pushJobLog(nextJob, nextJob.currentFile, err.message, 'error');
            }
          }

          const refreshDirs = Array.from(refreshDirsSet);
          markDirsMutated(refreshDirs);
          if (copiedPairs.length > 0) {
            pushUndoEntry({
              type: 'copy',
              label: `${nextJob.title} (${copiedPairs.length} dosya)`,
              items: copiedPairs,
              cleanupEmptyDirs: createdDirs,
              refreshDirs,
            });
          }
        } else {
          const sameDrive =
            nextJob.op === 'move' &&
            nextJob.sources.length > 0 &&
            nextJob.sources.every((s) => path.parse(s).root.toLowerCase() === path.parse(nextJob.destDir).root.toLowerCase());

          if (sameDrive) {
            nextJob.totalFiles = nextJob.sources.length;
            const movedPairs = [];
            const createdDirsSame = [];
            const refreshDirsSetSame = new Set([nextJob.destDir]);
            for (const src of nextJob.sources) {
              await waitWhilePaused(nextJob);
              let target = path.join(nextJob.destDir, path.basename(src));
              if (target.toLowerCase() === path.resolve(src).toLowerCase()) {
                nextJob.doneFiles++;
                continue;
              }
              nextJob.currentFile = path.basename(src);
              nextJob.currentTarget = target;
              try {
                const srcSt = await fsp.stat(src);
                if (srcSt.isDirectory() && fs.existsSync(target)) {
                  const tgtSt = await fsp.stat(target).catch(() => null);
                  if (tgtSt && tgtSt.isDirectory()) {
                    await mergeMoveDirSameDrive(src, target, nextJob, movedPairs, createdDirsSame, refreshDirsSetSame);
                    await removeEmptyDirsBottomUp(src);
                    refreshDirsSetSame.add(path.dirname(src));
                    nextJob.doneFiles++;
                    updateJobRate(nextJob);
                    continue;
                  }
                }
                if (fs.existsSync(target)) {
                  if (nextJob.conflict === 'skip') {
                    nextJob.doneFiles++;
                    pushJobLog(nextJob, nextJob.currentFile, 'Atlandı (mevcut)', 'skip');
                    continue;
                  }
                  if (nextJob.conflict === 'rename') target = makeUniquePath(target);
                  else if (nextJob.conflict === 'overwrite') {
                    await releaseOpenStreamsForPaths([target]);
                    await fsp.rm(target, { recursive: true, force: true });
                  }
                }
                nextJob.currentTarget = target;
                await fsp.rename(src, target);
                idx.removeIndexedPath(src);
                movedPairs.push({ from: src, to: target });
                refreshDirsSetSame.add(path.dirname(src));
                nextJob.doneFiles++;
                updateJobRate(nextJob);
                pushJobLog(nextJob, nextJob.currentFile, `→ ${target}`, 'ok');
              } catch (err) {
                nextJob.doneFiles++;
                nextJob.errorCount++;
                updateJobRate(nextJob);
                recordAppError('Taşıma', src, err.message);
                pushJobLog(nextJob, nextJob.currentFile, err.message, 'error');
              }
            }
            const refreshListSame = Array.from(refreshDirsSetSame);
            markDirsMutated(refreshListSame);
            if (movedPairs.length > 0) {
              pushUndoEntry({
                type: 'move',
                label: `Taşıma (${movedPairs.length} öğe)`,
                items: movedPairs,
                cleanupEmptyDirs: nextJob.createdDir ? [nextJob.createdDir, ...createdDirsSame] : createdDirsSame,
                refreshDirs: refreshListSame,
              });
            }
          } else {
            const plan = { totalBytes: 0, dirs: [], files: [] };
            for (const src of nextJob.sources) {
              const sub = await collectFilesRecursive(src);
              plan.totalBytes += sub.totalBytes;
              plan.dirs.push(...sub.dirs);
              plan.files.push(...sub.files);
            }
            nextJob.totalBytes = plan.totalBytes;
            nextJob.totalFiles = plan.files.length;

            const createdDirs = [];
            if (nextJob.createdDir) createdDirs.push(nextJob.createdDir);
            for (const relDir of plan.dirs) {
              const targetSub = path.join(nextJob.destDir, relDir);
              if (!fs.existsSync(targetSub)) createdDirs.push(targetSub);
              await fsp.mkdir(targetSub, { recursive: true });
            }

            const movedOrCopied = [];
            for (const f of plan.files) {
              await waitWhilePaused(nextJob);

              let target = path.join(nextJob.destDir, f.rel);
              if (target.toLowerCase() === path.resolve(f.src).toLowerCase()) {
                target = makeUniquePath(target);
              } else if (fs.existsSync(target)) {
                if (nextJob.conflict === 'skip') {
                  nextJob.doneBytes += f.size;
                  nextJob.doneFiles++;
                  updateJobRate(nextJob);
                  pushJobLog(nextJob, path.basename(f.src), 'Atlandı (mevcut)', 'skip');
                  continue;
                }
                if (nextJob.conflict === 'rename') target = makeUniquePath(target);
                else if (nextJob.conflict === 'overwrite') await releaseOpenStreamsForPaths([target]);
              }

              nextJob.currentFile = path.basename(f.src);
              nextJob.currentTarget = target;
              try {
                await copyFileStreamSafe(f.src, target, nextJob);
                if (nextJob.op === 'move') {
                  const [srcHash, destHash] = await Promise.all([
                    computeQuickFileHash(f.src, f.size),
                    computeQuickFileHash(target, f.size),
                  ]);
                  if (srcHash !== destHash) {
                    await fsp.unlink(target).catch(() => {});
                    throw new Error('Doğrulama hatası: hedef dosya özeti uyuşmadı, kaynak korundu');
                  }
                  await fsp.unlink(f.src);
                  idx.removeIndexedPath(f.src);
                }
                movedOrCopied.push({ from: f.src, to: target });
                nextJob.doneFiles++;
                updateJobRate(nextJob);
                pushJobLog(nextJob, nextJob.currentFile, `→ ${target}`, 'ok');
              } catch (err) {
                if (nextJob.cancelled) throw err;
                nextJob.doneFiles++;
                nextJob.errorCount++;
                updateJobRate(nextJob);
                recordAppError(nextJob.op === 'move' ? 'Taşıma' : 'Kopyalama', f.src, err.message);
                pushJobLog(nextJob, nextJob.currentFile, err.message, 'error');
              }
            }

            if (nextJob.op === 'move' && nextJob.errorCount === 0) {
              for (const src of nextJob.sources) {
                try {
                  const st = await fsp.stat(src);
                  if (st.isDirectory()) await removeEmptyDirsBottomUp(src);
                } catch {}
              }
            }

            if (movedOrCopied.length > 0) {
              pushUndoEntry({
                type: nextJob.op === 'move' ? 'move' : 'copy',
                label: `${nextJob.op === 'move' ? 'Taşıma' : 'Kopyalama'} (${movedOrCopied.length} dosya)`,
                items: movedOrCopied,
                cleanupEmptyDirs: createdDirs,
                refreshDirs: Array.from(new Set([nextJob.destDir, ...movedOrCopied.map((p) => path.dirname(p.from))])),
              });
            }
          }
        }

        nextJob.status = 'completed';
        nextJob.finishedAt = Date.now();
      } catch (err) {
        nextJob.status = nextJob.cancelled ? 'cancelled' : 'error';
        nextJob.error = err.message;
        nextJob.finishedAt = Date.now();
        if (!nextJob.cancelled) {
          recordAppError(nextJob.title, nextJob.destDir || nextJob.parentDir || '', err.message);
        }
      } finally {
        transferState.activeJob = null;
      }
    }
  } finally {
    transferState.workerRunning = false;
    transferState.paused = false;
  }
}


module.exports = {
  transferState,
  checkTransferConflicts,
  computeQuickFileHash,
  copyFileStreamSafe,
  collectFilesRecursive,
  pushJobLog,
  updateJobRate,
  createTransferJob,
  waitWhilePaused,
  runRecycleBinJob,
  processTransferQueue,
};
