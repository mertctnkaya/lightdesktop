'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const idx = require('../../indexer-and-thumbs');
const { makeUniquePath, markDirMutated } = require('./mutationTracker');

const MAX_TRIM_JOBS = 10;
const trimJobsMap = new Map();

function pruneOldTrimJobs() {
  if (trimJobsMap.size <= MAX_TRIM_JOBS) return;
  for (const [id, job] of trimJobsMap.entries()) {
    if (job.status !== 'running') {
      trimJobsMap.delete(id);
      if (trimJobsMap.size <= MAX_TRIM_JOBS) break;
    }
  }
}

function buildTrimJobPayload(job) {
  if (!job) return null;
  const elapsedMs = job.finishedAt ? job.finishedAt - job.startedAt : Date.now() - job.startedAt;
  return {
    jobId: job.id,
    status: job.status,
    srcPath: job.srcPath,
    outPath: job.outPath,
    destDir: job.destDir,
    fileName: job.fileName,
    startSec: job.startSec,
    endSec: job.endSec,
    durationSec: job.durationSec,
    processedSec: job.processedSec,
    percent: job.percent,
    writtenBytes: job.writtenBytes,
    speedText: job.speedText,
    etaSec: job.etaSec,
    elapsedMs,
    finalSize: job.finalSize,
    savedPath: job.savedPath,
    error: job.error || null,
  };
}

async function startVideoTrim(opts = {}) {
  const srcPath = opts.srcPath ? path.resolve(String(opts.srcPath)) : '';
  const startSec = Number(opts.startSec);
  const endSec = Number(opts.endSec);

  if (!srcPath || !fs.existsSync(srcPath)) {
    const err = new Error('Video dosyası bulunamadı');
    err.statusCode = 404;
    throw err;
  }
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec + 0.1 || startSec < 0) {
    const err = new Error('Geçersiz kırpma aralığı (Bitiş > Başlangıç olmalı)');
    err.statusCode = 400;
    throw err;
  }

  const ffmpegBin = idx.getFfmpegBin();
  if (!ffmpegBin) {
    const err = new Error('Kayıpsız video kırpmak için sistemde FFmpeg (C:\\ffmpeg\\bin\\ffmpeg.exe veya PATH) bulunamadı.');
    err.code = 'FFMPEG_MISSING';
    err.statusCode = 400;
    throw err;
  }

  const pInfo = path.parse(srcPath);
  let destDir = pInfo.dir;
  if (opts.saveDir && String(opts.saveDir).trim()) {
    const candDir = path.resolve(String(opts.saveDir).trim());
    await fsp.mkdir(candDir, { recursive: true });
    destDir = candDir;
  }

  const outPath = makeUniquePath(path.join(destDir, `${pInfo.name}_kirpildi${pInfo.ext || '.mp4'}`));
  const durationSec = Math.max(0.1, endSec - startSec);

  pruneOldTrimJobs();
  const jobId = 'trim_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  const job = {
    id: jobId,
    status: 'running',
    srcPath,
    outPath,
    destDir,
    fileName: path.basename(outPath),
    startSec,
    endSec,
    durationSec,
    processedSec: 0,
    percent: 0,
    writtenBytes: 0,
    speedText: '',
    etaSec: null,
    startedAt: Date.now(),
    finishedAt: 0,
    finalSize: 0,
    savedPath: '',
    error: null,
    cancelled: false,
    _proc: null,
  };
  trimJobsMap.set(jobId, job);

  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-progress',
    'pipe:1',
    '-stats_period',
    '0.25',
    '-y',
    '-ss',
    startSec.toFixed(3),
    '-to',
    endSec.toFixed(3),
    '-i',
    srcPath,
    '-c',
    'copy',
    '-avoid_negative_ts',
    'make_zero',
    outPath,
  ];

  const completionPromise = new Promise((resolve) => {
    const proc = spawn(ffmpegBin, args, { windowsHide: true });
    job._proc = proc;

    let stderrBuf = '';
    proc.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 4096) {
        stderrBuf += chunk.toString('utf8');
      }
    });

    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const eq = line.indexOf('=');
      if (eq === -1) return;
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim();

      if (key === 'out_time_us' || key === 'out_time_ms') {
        const us = Number(val);
        if (Number.isFinite(us) && us >= 0) {
          const sec = Math.max(0, Math.min(durationSec, us / 1e6));
          job.processedSec = Math.max(job.processedSec, sec);
          const ratio = Math.max(0, Math.min(0.99, job.processedSec / durationSec));
          job.percent = Math.min(99, Math.round(ratio * 100));
          if (ratio >= 0.02) {
            const elapsedSec = Math.max(0.2, (Date.now() - job.startedAt) / 1000);
            const totalEstSec = elapsedSec / ratio;
            job.etaSec = Math.max(0, Math.round(totalEstSec - elapsedSec));
          }
        }
      } else if (key === 'total_size') {
        const bytes = Number(val);
        if (Number.isFinite(bytes) && bytes >= 0) {
          job.writtenBytes = bytes;
        }
      } else if (key === 'speed') {
        if (val && val !== 'N/A') job.speedText = val;
      } else if (key === 'progress' && val === 'end') {
        job.percent = 99;
      }
    });

    proc.on('error', async (err) => {
      rl.close();
      job._proc = null;
      await fsp.unlink(outPath).catch(() => {});
      job.status = job.cancelled ? 'cancelled' : 'error';
      job.error = job.cancelled ? 'Video kırpma iptal edildi' : (err.message || 'FFmpeg çalıştırılamadı');
      job.finishedAt = Date.now();
      resolve();
    });

    proc.on('close', async (code) => {
      rl.close();
      job._proc = null;
      if (job.cancelled) {
        await fsp.unlink(outPath).catch(() => {});
        job.status = 'cancelled';
        job.error = 'Video kırpma kullanıcı tarafından iptal edildi';
        job.finishedAt = Date.now();
        return resolve();
      }
      if (code === 0) {
        try {
          const st = await fsp.stat(outPath);
          job.finalSize = Number(st.size) || 0;
          job.writtenBytes = job.finalSize;
        } catch {}
        markDirMutated(destDir);
        job.processedSec = durationSec;
        job.percent = 100;
        job.etaSec = 0;
        job.savedPath = outPath;
        job.status = 'done';
        job.finishedAt = Date.now();
        return resolve();
      }
      await fsp.unlink(outPath).catch(() => {});
      job.status = 'error';
      job.error = stderrBuf.trim() || `FFmpeg çıkış kodu: ${code}`;
      job.finishedAt = Date.now();
      resolve();
    });
  });

  await Promise.race([completionPromise, new Promise((r) => setTimeout(r, 150))]);
  return buildTrimJobPayload(job);
}

function getVideoTrimStatus(jobId) {
  const job = trimJobsMap.get(String(jobId || ''));
  return buildTrimJobPayload(job);
}

function cancelVideoTrim(jobId) {
  const job = trimJobsMap.get(String(jobId || ''));
  if (!job) return { ok: false, error: 'Kırpma işi bulunamadı' };
  job.cancelled = true;
  if (job._proc) {
    try { job._proc.kill('SIGTERM'); } catch {}
    setTimeout(() => {
      try { if (job._proc) job._proc.kill('SIGKILL'); } catch {}
    }, 500);
  }
  return { ok: true };
}

module.exports = {
  startVideoTrim,
  getVideoTrimStatus,
  cancelVideoTrim,
};
