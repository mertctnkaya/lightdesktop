import { $ } from '../../utils/dom.js';
import { formatBytes } from '../../utils/formatters.js';
import { api } from '../../services/apiClient.js';
import { toast } from '../shared/toast.js';

let ffHandlersBound = false;
let ffPollTimer = null;
let ffReadyCallback = null;

function stopFfmpegPoll() {
  if (ffPollTimer) {
    clearInterval(ffPollTimer);
    ffPollTimer = null;
  }
}

function renderFfmpegModalState(data) {
  const banner = $('ffmpeg-status-banner');
  const autoBtn = $('btn-ffmpeg-auto-install');
  const cancelBtn = $('btn-ffmpeg-cancel-install');
  const progWrap = $('ffmpeg-progress-wrap');
  const progFill = $('ffmpeg-progress-fill');
  const progText = $('ffmpeg-progress-text');
  const doneBtn = $('btn-ffmpeg-done');
  const cmdEl = $('ffmpeg-winget-cmd');

  if (cmdEl && data?.wingetCmd) {
    cmdEl.textContent = data.wingetCmd;
  }

  const inst = data?.install || {};
  const isBusy = ['downloading', 'extracting', 'verifying'].includes(inst.status);
  const installed = Boolean(data?.installed);

  if (banner) {
    if (installed) {
      banner.className = 'ffmpeg-status-banner is-ready';
      banner.textContent = `✅ FFmpeg kurulu ve hazır: ${data.binPath}`;
    } else if (inst.status === 'error' && inst.error) {
      banner.className = 'ffmpeg-status-banner is-error';
      banner.textContent = `⚠️ Otomatik kurulum tamamlanamadı: ${inst.error}. Tekrar deneyebilir veya aşağıdaki manuel adımları kullanabilirsiniz.`;
    } else {
      banner.className = 'ffmpeg-status-banner is-missing';
      banner.textContent = '❌ FFmpeg sistemde bulunamadı. Kayıpsız video kırpma için aşağıdan tek tıkla otomatik kurabilir veya manuel kurulum yapabilirsiniz.';
    }
  }

  if (autoBtn) {
    autoBtn.disabled = isBusy || installed;
    autoBtn.textContent = installed
      ? '✅ FFmpeg Kurulu'
      : (isBusy ? '⏳ Kuruluyor...' : "⬇️ FFmpeg'i Otomatik İndir ve Kur (~90 MB)");
  }
  if (cancelBtn) cancelBtn.classList.toggle('hidden', !isBusy);

  if (progWrap) progWrap.classList.toggle('hidden', !isBusy && inst.status !== 'done');
  if (progFill) {
    const pct = Math.max(0, Math.min(100, Number(inst.percent) || 0));
    progFill.style.width = `${pct}%`;
  }
  if (progText) {
    if (inst.status === 'downloading') {
      const doneStr = formatBytes(inst.downloadedBytes || 0);
      const totStr = inst.totalBytes > 0 ? ` / ${formatBytes(inst.totalBytes)}` : '';
      const pctStr = inst.totalBytes > 0 ? ` (%${inst.percent || 0})` : '';
      const spdStr = inst.speedBps > 0 ? ` • ${formatBytes(inst.speedBps)}/sn` : '';
      progText.textContent = `İndiriliyor: ${doneStr}${totStr}${pctStr}${spdStr}`;
    } else {
      progText.textContent = inst.message || '';
    }
  }

  if (doneBtn) {
    doneBtn.textContent = installed && typeof ffReadyCallback === 'function' ? '✂️ Kırpmaya Devam Et' : 'Kapat';
  }
}

function startFfmpegPolling() {
  stopFfmpegPoll();
  ffPollTimer = setInterval(async () => {
    try {
      const st = await api('/api/system/ffmpeg-status', { silentErrors: true });
      renderFfmpegModalState(st);
      const status = st?.install?.status;
      if (!['downloading', 'extracting', 'verifying'].includes(status)) {
        stopFfmpegPoll();
        if (st.installed) {
          toast('🎬 FFmpeg kuruldu ve kullanıma hazır!', 'success');
        } else if (status === 'error' && st?.install?.error) {
          toast(st.install.error, 'error');
        }
      }
    } catch {
      stopFfmpegPoll();
    }
  }, 350);
}

function openFfmpegSetupModal({ statusData = null, onReady = null } = {}) {
  const dlg = $('ffmpeg-setup-dialog');
  if (!dlg) return;
  ffReadyCallback = typeof onReady === 'function' ? onReady : null;

  if (statusData) {
    renderFfmpegModalState(statusData);
    if (['downloading', 'extracting', 'verifying'].includes(statusData?.install?.status)) {
      startFfmpegPolling();
    }
  } else {
    api('/api/system/ffmpeg-status?refresh=1', { silentErrors: true })
      .then((res) => {
        renderFfmpegModalState(res);
        if (['downloading', 'extracting', 'verifying'].includes(res?.install?.status)) {
          startFfmpegPolling();
        }
      })
      .catch(() => {});
  }

  if (!dlg.open) dlg.showModal();
}

async function ensureFfmpegAvailable({ onReady = null } = {}) {
  try {
    const res = await api('/api/system/ffmpeg-status', { silentErrors: true });
    if (res && res.installed) return true;
    openFfmpegSetupModal({ statusData: res, onReady });
    return false;
  } catch {
    openFfmpegSetupModal({ onReady });
    return false;
  }
}

function bindFfmpegSetupHandlers() {
  if (ffHandlersBound) return;
  const dlg = $('ffmpeg-setup-dialog');
  if (!dlg) return;
  ffHandlersBound = true;

  const closeDlg = (runCallback = false) => {
    stopFfmpegPoll();
    if (dlg.open) dlg.close();
    const cb = ffReadyCallback;
    ffReadyCallback = null;
    if (runCallback && typeof cb === 'function') cb();
  };

  $('btn-ffmpeg-close').onclick = () => closeDlg(false);
  $('btn-ffmpeg-done').onclick = async () => {
    try {
      const res = await api('/api/system/ffmpeg-status', { silentErrors: true });
      closeDlg(Boolean(res?.installed));
    } catch {
      closeDlg(false);
    }
  };
  dlg.addEventListener('close', () => {
    stopFfmpegPoll();
  });

  $('btn-ffmpeg-auto-install').onclick = async () => {
    try {
      const res = await api('/api/system/ffmpeg-install', { method: 'POST', body: '{}' });
      renderFfmpegModalState(res);
      if (['downloading', 'extracting', 'verifying'].includes(res?.install?.status)) {
        startFfmpegPolling();
      } else if (res.installed) {
        toast('FFmpeg zaten kurulu ve hazır!', 'success');
      }
    } catch (err) {
      toast(err.message || 'FFmpeg kurulumu başlatılamadı', 'error');
    }
  };

  $('btn-ffmpeg-cancel-install').onclick = async () => {
    try {
      await api('/api/system/ffmpeg-install-cancel', { method: 'POST', body: '{}', silentErrors: true });
    } catch {}
    stopFfmpegPoll();
    try {
      const st = await api('/api/system/ffmpeg-status', { silentErrors: true });
      renderFfmpegModalState(st);
    } catch {}
    toast('Kurulum iptal edildi', 'info');
  };

  $('btn-ffmpeg-recheck').onclick = async () => {
    try {
      const res = await api('/api/system/ffmpeg-status?refresh=1', { silentErrors: true });
      renderFfmpegModalState(res);
      if (res.installed) {
        toast(`✅ FFmpeg algılandı: ${res.binPath}`, 'success');
      } else {
        toast('FFmpeg henüz bulunamadı', 'error');
      }
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  $('btn-ffmpeg-copy-cmd').onclick = async () => {
    const cmd = $('ffmpeg-winget-cmd')?.textContent?.trim() || 'winget install --id Gyan.FFmpeg -e';
    try {
      await navigator.clipboard.writeText(cmd);
      toast('Komut panoya kopyalandı', 'success');
    } catch {
      toast('Panoya kopyalanamadı', 'error');
    }
  };
}

export {
  bindFfmpegSetupHandlers,
  ensureFfmpegAvailable,
  openFfmpegSetupModal,
};
