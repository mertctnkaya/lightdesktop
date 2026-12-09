'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { execFile } = require('node:child_process');
const idx = require('../../indexer-and-thumbs');

const FFMPEG_DOWNLOAD_URL = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip';
const FFMPEG_MANUAL_URL = 'https://www.gyan.dev/ffmpeg/builds/';
const FFMPEG_OFFICIAL_URL = 'https://ffmpeg.org/download.html';
const FFMPEG_WINGET_CMD = 'winget install --id Gyan.FFmpeg -e';

const ffmpegInstallState = {
  status: 'idle', // idle | downloading | extracting | verifying | done | error | cancelled
  downloadedBytes: 0,
  totalBytes: 0,
  percent: 0,
  speedBps: 0,
  message: '',
  error: null,
  installedPath: '',
  abortCtrl: null,
};

function getFfmpegInstallStatus(forceRefresh = false) {
  const bin = idx.getFfmpegBin(Boolean(forceRefresh));
  const localAppData = process.env.LOCALAPPDATA || '';
  const wingetExe = localAppData ? path.join(localAppData, 'Microsoft', 'WindowsApps', 'winget.exe') : '';
  let wingetAvailable = false;
  try {
    wingetAvailable = Boolean(wingetExe && fs.existsSync(wingetExe));
  } catch {}

  if (bin && ffmpegInstallState.status === 'idle') {
    ffmpegInstallState.installedPath = bin;
  }

  return {
    installed: Boolean(bin),
    binPath: bin || '',
    targetDir: path.join(idx.CACHE_ROOT, 'bin'),
    wingetAvailable,
    wingetCmd: FFMPEG_WINGET_CMD,
    downloadPageUrl: FFMPEG_MANUAL_URL,
    officialUrl: FFMPEG_OFFICIAL_URL,
    install: {
      status: ffmpegInstallState.status,
      downloadedBytes: ffmpegInstallState.downloadedBytes,
      totalBytes: ffmpegInstallState.totalBytes,
      percent: ffmpegInstallState.percent,
      speedBps: ffmpegInstallState.speedBps,
      message: ffmpegInstallState.message,
      error: ffmpegInstallState.error,
      installedPath: ffmpegInstallState.installedPath,
    },
  };
}

function extractFfmpegFromZipAsync(zipPath, outExeTmp) {
  const psScript = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [System.IO.Compression.ZipFile]::OpenRead($env:LD_FF_ZIP)
    try {
      $entry = $zip.Entries | Where-Object { $_.FullName -match '(^|/|\\\\)bin(/|\\\\)ffmpeg\\.exe$' } | Select-Object -First 1
      if (-not $entry) {
        $entry = $zip.Entries | Where-Object { $_.Name -ieq 'ffmpeg.exe' } | Select-Object -First 1
      }
      if (-not $entry) {
        throw 'Arşiv içinde ffmpeg.exe bulunamadı'
      }
      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $env:LD_FF_OUT, $true)
    } finally {
      $zip.Dispose()
    }
    exit 0
  `;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      {
        env: { ...process.env, LD_FF_ZIP: zipPath, LD_FF_OUT: outExeTmp },
        timeout: 180000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (err, _stdout, stderr) => {
        if (err) {
          return reject(new Error(String(stderr || err.message || 'Arşiv çıkarılamadı').trim()));
        }
        resolve();
      }
    );
  });
}

function runFfmpegVersionCheck(exePath, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(exePath, ['-version'], { timeout: timeoutMs, windowsHide: true }, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

async function verifyFfmpegBinaryAsync(exePath) {
  try {
    await runFfmpegVersionCheck(exePath, 35000);
    return;
  } catch (err) {
    const isTimeout = Boolean(err && (err.killed || err.code === 'ETIMEDOUT'));
    if (!isTimeout) throw err;
    const st = await fsp.stat(exePath).catch(() => null);
    if (!st || st.size <= 10 * 1024 * 1024) throw err;
    try {
      await runFfmpegVersionCheck(exePath, 20000);
    } catch (retryErr) {
      const retryTimeout = Boolean(retryErr && (retryErr.killed || retryErr.code === 'ETIMEDOUT'));
      if (!retryTimeout) throw retryErr;
    }
  }
}

async function runFfmpegInstallPipeline() {
  const binDir = path.join(idx.CACHE_ROOT, 'bin');
  const tmpZip = path.join(binDir, 'ffmpeg-download.tmp.zip');
  const tmpExe = path.join(binDir, 'ffmpeg.exe.tmp');
  const finalExe = path.join(binDir, 'ffmpeg.exe');
  const abortCtrl = new AbortController();
  ffmpegInstallState.abortCtrl = abortCtrl;

  try {
    await fsp.mkdir(binDir, { recursive: true });
    await fsp.unlink(tmpZip).catch(() => {});
    await fsp.unlink(tmpExe).catch(() => {});

    ffmpegInstallState.status = 'downloading';
    ffmpegInstallState.downloadedBytes = 0;
    ffmpegInstallState.totalBytes = 0;
    ffmpegInstallState.percent = 0;
    ffmpegInstallState.speedBps = 0;
    ffmpegInstallState.error = null;
    ffmpegInstallState.message = 'FFmpeg indiriliyor (gyan.dev)...';

    const resp = await fetch(FFMPEG_DOWNLOAD_URL, {
      redirect: 'follow',
      signal: abortCtrl.signal,
    });
    if (!resp.ok || !resp.body) {
      throw new Error(`İndirme başarısız (HTTP ${resp.status})`);
    }

    const totalHeader = Number(resp.headers.get('content-length')) || 0;
    ffmpegInstallState.totalBytes = totalHeader;

    const ws = fs.createWriteStream(tmpZip);
    const reader = resp.body.getReader();
    const startedAt = Date.now();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (abortCtrl.signal.aborted) {
          throw new Error('İndirme iptal edildi');
        }
        if (value && value.length > 0) {
          if (!ws.write(value)) {
            await new Promise((res) => ws.once('drain', res));
          }
          ffmpegInstallState.downloadedBytes += value.length;
          const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
          ffmpegInstallState.speedBps = Math.round(ffmpegInstallState.downloadedBytes / elapsedSec);
          if (ffmpegInstallState.totalBytes > 0) {
            ffmpegInstallState.percent = Math.min(
              99,
              Math.round((ffmpegInstallState.downloadedBytes / ffmpegInstallState.totalBytes) * 100)
            );
          }
        }
      }
      await new Promise((resolve, reject) => {
        ws.on('finish', resolve);
        ws.on('error', reject);
        ws.end();
      });
    } catch (streamErr) {
      ws.destroy();
      throw streamErr;
    }

    if (abortCtrl.signal.aborted) {
      throw new Error('İndirme iptal edildi');
    }

    ffmpegInstallState.status = 'extracting';
    ffmpegInstallState.percent = 99;
    ffmpegInstallState.message = 'ffmpeg.exe arşivden çıkarılıyor...';

    await extractFfmpegFromZipAsync(tmpZip, tmpExe);
    await fsp.rename(tmpExe, finalExe);
    await fsp.unlink(tmpZip).catch(() => {});

    ffmpegInstallState.status = 'verifying';
    ffmpegInstallState.message = 'FFmpeg doğrulanıyor (ilk çalıştırmada Windows güvenlik taraması birkaç saniye sürebilir)...';
    await verifyFfmpegBinaryAsync(finalExe);

    idx.getFfmpegBin(true);

    ffmpegInstallState.status = 'done';
    ffmpegInstallState.percent = 100;
    ffmpegInstallState.installedPath = finalExe;
    ffmpegInstallState.message = 'FFmpeg kuruldu ve kullanıma hazır!';
    ffmpegInstallState.error = null;
  } catch (err) {
    await fsp.unlink(tmpZip).catch(() => {});
    await fsp.unlink(tmpExe).catch(() => {});
    const isCancelled = abortCtrl.signal.aborted || (err && err.name === 'AbortError');
    ffmpegInstallState.status = isCancelled ? 'cancelled' : 'error';
    ffmpegInstallState.error = isCancelled ? 'Kurulum kullanıcı tarafından iptal edildi' : (err?.message || 'Kurulum başarısız');
    ffmpegInstallState.message = ffmpegInstallState.error;
  } finally {
    ffmpegInstallState.abortCtrl = null;
  }
}

function startFfmpegAutoInstall() {
  const existing = idx.getFfmpegBin(true);
  if (existing) {
    ffmpegInstallState.status = 'done';
    ffmpegInstallState.percent = 100;
    ffmpegInstallState.installedPath = existing;
    ffmpegInstallState.error = null;
    ffmpegInstallState.message = 'FFmpeg zaten kurulu ve kullanıma hazır!';
    return getFfmpegInstallStatus(false);
  }

  if (['downloading', 'extracting', 'verifying'].includes(ffmpegInstallState.status)) {
    return getFfmpegInstallStatus(false);
  }

  ffmpegInstallState.status = 'downloading';
  ffmpegInstallState.downloadedBytes = 0;
  ffmpegInstallState.totalBytes = 0;
  ffmpegInstallState.percent = 0;
  ffmpegInstallState.speedBps = 0;
  ffmpegInstallState.error = null;
  ffmpegInstallState.message = 'FFmpeg kurulumu hazırlanıyor...';

  runFfmpegInstallPipeline().catch(() => {});
  return getFfmpegInstallStatus(false);
}

function cancelFfmpegAutoInstall() {
  if (ffmpegInstallState.abortCtrl) {
    ffmpegInstallState.abortCtrl.abort();
  }
  if (['downloading', 'extracting', 'verifying'].includes(ffmpegInstallState.status)) {
    ffmpegInstallState.status = 'cancelled';
    ffmpegInstallState.message = 'Kurulum iptal edildi';
  }
  return { ok: true };
}

module.exports = {
  getFfmpegInstallStatus,
  startFfmpegAutoInstall,
  cancelFfmpegAutoInstall,
};
