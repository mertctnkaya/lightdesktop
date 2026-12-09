import { state } from '../../store/appState.js';
import { $ } from '../../utils/dom.js';
import { toast } from '../shared/toast.js';
import { api } from '../../services/apiClient.js';
import { getActiveTab, navigateTo } from '../navigation/tabsAndRouter.js';
import { formatBytes, formatDurationShort, formatTrimTime } from '../../utils/formatters.js';
import { ensureFfmpegAvailable, openFfmpegSetupModal } from './ffmpegSetupModal.js';

function stepQuickLookVideoFrame(deltaFrames = 1) {
  const item = state.qlMediaItems[state.qlIndex];
  const vid = $('ql-stage')?.querySelector('video');
  if (!item || item.category !== 'video' || !vid) return;
  if (!vid.paused) vid.pause();
  const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 1e9;
  const frameSec = 1 / 30;
  vid.currentTime = Math.max(0, Math.min(dur, (vid.currentTime || 0) + deltaFrames * frameSec));
  if (!$('ql-trim-bar')?.classList.contains('hidden')) updateTrimPlayheadUi();
}

async function captureQuickLookFrame() {
  const item = state.qlMediaItems[state.qlIndex];
  const vid = $('ql-stage')?.querySelector('video');
  if (!item || !vid || vid.videoWidth <= 0 || vid.videoHeight <= 0) {
    return toast('Kare yakalamak için videonun yüklenmiş olması gerekir', 'error');
  }
  try {
    const canvas = document.createElement('canvas');
    const rot = ((Math.round(Number(state.qlRotateDeg) || 0) % 360) + 360) % 360;
    const swapDims = rot === 90 || rot === 270;
    canvas.width = swapDims ? vid.videoHeight : vid.videoWidth;
    canvas.height = swapDims ? vid.videoWidth : vid.videoHeight;
    const ctx = canvas.getContext('2d');
    if (rot !== 0) {
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate((rot * Math.PI) / 180);
      ctx.drawImage(vid, -vid.videoWidth / 2, -vid.videoHeight / 2, vid.videoWidth, vid.videoHeight);
    } else {
      ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);
    }
    const dataUrl = canvas.toDataURL('image/jpeg', 0.94);
    const saveDir = state.settings.frameSaveMode === 'custom' ? (state.settings.frameSaveDir || '').trim() : '';
    const res = await api('/api/media/save-frame', {
      method: 'POST',
      body: JSON.stringify({ videoPath: item.path, dataUrl, saveDir, timeSec: vid.currentTime || 0 }),
    });
    toast(`📸 Kare kaydedildi: ${res.savedPath}`, 'success');
    const tab = getActiveTab();
    const savedParent = String(res.savedPath || '').replace(/\\[^\\]+$/, '').toLowerCase();
    if (tab && tab.path && tab.path.toLowerCase() === savedParent) {
      navigateTo(tab.path, { pushHistory: false, forceRefresh: true, preserveScroll: true });
    }
  } catch (err) {
    toast(`Kare kaydedilemedi: ${err.message}`, 'error');
  }
}


function getTrimVideoDuration(vid) {
  if (vid && Number.isFinite(vid.duration) && vid.duration > 0) return vid.duration;
  return Math.max(10, Number($('ql-trim-end')?.value || 10));
}

function updateTrimPreviewBtnUi() {
  const btn = $('btn-ql-trim-preview');
  if (btn) btn.textContent = state.qlTrimPreviewLoop ? '⏸ Önizlemeyi Durdur' : '▶ Seçimi Oynat';
}

function updateTrimPlayheadUi() {
  const vid = $('ql-stage')?.querySelector('video');
  const head = $('ql-trim-playhead');
  if (!vid || !head) return;
  const dur = getTrimVideoDuration(vid);
  const pct = Math.max(0, Math.min(100, ((vid.currentTime || 0) / dur) * 100));
  head.style.left = `${pct}%`;
}

function updateTrimDurationUi() {
  const vid = $('ql-stage')?.querySelector('video');
  const dur = getTrimVideoDuration(vid);
  const s = Math.max(0, Math.min(dur, Number($('ql-trim-start')?.value || 0)));
  const e = Math.max(0, Math.min(dur, Number($('ql-trim-end')?.value || 0)));
  if ($('ql-trim-start-fmt')) $('ql-trim-start-fmt').textContent = formatTrimTime(s);
  if ($('ql-trim-end-fmt')) $('ql-trim-end-fmt').textContent = formatTrimTime(e);
  if ($('ql-trim-time-max')) $('ql-trim-time-max').textContent = formatTrimTime(dur);

  const pctA = Math.max(0, Math.min(100, (s / dur) * 100));
  const pctB = Math.max(0, Math.min(100, (e / dur) * 100));
  if ($('ql-trim-handle-a')) $('ql-trim-handle-a').style.left = `${pctA}%`;
  if ($('ql-trim-handle-b')) $('ql-trim-handle-b').style.left = `${pctB}%`;
  if ($('ql-trim-selection')) {
    $('ql-trim-selection').style.left = `${Math.min(pctA, pctB)}%`;
    $('ql-trim-selection').style.width = `${Math.max(0, pctB - pctA)}%`;
  }
  updateTrimPlayheadUi();

  const lbl = $('ql-trim-duration');
  if (!lbl) return;
  const diff = e - s;
  if (diff > 0.05) {
    lbl.classList.remove('invalid');
    lbl.textContent = `Seçili: ${formatTrimTime(diff)} (${diff.toFixed(1)} sn)`;
  } else {
    lbl.classList.add('invalid');
    lbl.textContent = 'Geçersiz aralık (B > A olmalı)';
  }
}

const trimJobState = {
  jobId: '',
  pollTimer: null,
  lastSavedPath: '',
  lastDestDir: '',
  lastFinalSize: 0,
};
let trimExtraBound = false;

function stopTrimPolling() {
  if (trimJobState.pollTimer) {
    clearInterval(trimJobState.pollTimer);
    trimJobState.pollTimer = null;
  }
}

function updateTrimDestPreview() {
  const el = $('ql-trim-dest-preview');
  const item = state.qlMediaItems[state.qlIndex];
  if (!el || !item) return;
  const full = String(item.path || '');
  const sep = full.lastIndexOf('\\');
  const origDir = sep !== -1 ? full.slice(0, sep) : '';
  const fileName = sep !== -1 ? full.slice(sep + 1) : (item.name || 'video.mp4');
  const dot = fileName.lastIndexOf('.');
  const baseName = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot > 0 ? fileName.slice(dot) : '.mp4';
  const customDir = state.settings.trimSaveMode === 'custom' ? (state.settings.trimSaveDir || '').trim() : '';
  const destDir = (customDir || origDir).replace(/[\\/]+$/, '');
  el.textContent = `📁 Kayıt yeri: ${destDir}\\${baseName}_kirpildi${ext}`;
  el.title = el.textContent;
}

function renderTrimProgress(st) {
  const wrap = $('ql-trim-progress-wrap');
  const fill = $('ql-trim-progress-fill');
  const textEl = $('ql-trim-progress-text');
  const btn = $('btn-ql-trim-run');
  if (!wrap || !st) return;

  wrap.classList.remove('hidden');
  const pct = Math.max(0, Math.min(100, Number(st.percent) || 0));
  if (fill) fill.style.width = `${pct}%`;
  if (btn) btn.textContent = `⏳ Kırpılıyor (%${pct})`;

  const procStr = formatTrimTime(st.processedSec || 0);
  const durStr = formatTrimTime(st.durationSec || 0);
  const mbStr = formatBytes(st.writtenBytes || 0);
  const etaStr = Number.isFinite(st.etaSec) && st.etaSec > 0 ? ` • Kalan: ${formatDurationShort(st.etaSec)}` : '';
  const spdStr = st.speedText ? ` • ${st.speedText}` : '';
  if (textEl) {
    textEl.textContent = `✂️ Kırpılıyor: %${pct} • ${procStr} / ${durStr} • ${mbStr} yazıldı${etaStr}${spdStr}`;
  }
}

function handleTrimFinished(st) {
  stopTrimPolling();
  trimJobState.jobId = '';
  const wrap = $('ql-trim-progress-wrap');
  const btn = $('btn-ql-trim-run');
  if (wrap) wrap.classList.add('hidden');
  if (btn) {
    btn.disabled = false;
    btn.textContent = '✂️ Kayıpsız Kırp & Kaydet';
  }

  if (st.status === 'done') {
    trimJobState.lastSavedPath = st.savedPath || '';
    trimJobState.lastDestDir = st.destDir || '';
    trimJobState.lastFinalSize = Number(st.finalSize || st.writtenBytes) || 0;

    const resBar = $('ql-trim-result-bar');
    const resText = $('ql-trim-result-text');
    const resPath = $('ql-trim-result-path');
    if (resBar) resBar.classList.remove('hidden');
    if (resText) {
      const secText = (Math.max(0.1, (Number(st.elapsedMs) || 100) / 1000)).toFixed(1);
      resText.textContent = `✅ Kayıpsız kırpıldı (${formatBytes(trimJobState.lastFinalSize)} • ${secText} sn):`;
    }
    if (resPath) {
      resPath.textContent = st.savedPath || '';
      resPath.title = st.savedPath || '';
    }

    toast(`✂️ Kayıpsız kırpıldı: ${st.savedPath}`, 'success');
    const tab = getActiveTab();
    const outParent = String(st.savedPath || '').replace(/\\[^\\]+$/, '').toLowerCase();
    if (tab && tab.path && tab.path.toLowerCase() === outParent) {
      navigateTo(tab.path, { pushHistory: false, forceRefresh: true, preserveScroll: true });
    }
  } else if (st.status === 'cancelled') {
    toast('Video kırpma iptal edildi', 'info');
  } else {
    toast(st.error || 'Video kırpılamadı', 'error');
  }
}

function bindTrimExtraHandlersOnce() {
  if (trimExtraBound) return;
  trimExtraBound = true;

  if ($('btn-ql-trim-cancel')) {
    $('btn-ql-trim-cancel').onclick = async () => {
      if (!trimJobState.jobId) return;
      try {
        await api('/api/media/trim-cancel', {
          method: 'POST',
          body: JSON.stringify({ jobId: trimJobState.jobId }),
          silentErrors: true,
        });
      } catch {}
    };
  }
  if ($('btn-ql-trim-open-dir')) {
    $('btn-ql-trim-open-dir').onclick = () => {
      if (!trimJobState.lastDestDir) return;
      const dlg = $('quicklook-dialog');
      if (dlg?.open) dlg.close();
      navigateTo(trimJobState.lastDestDir, { forceRefresh: true });
    };
  }
  if ($('btn-ql-trim-play-out')) {
    $('btn-ql-trim-play-out').onclick = () => {
      if (!trimJobState.lastSavedPath) return;
      window.dispatchEvent(new CustomEvent('ld:open-quicklook-file', {
        detail: { path: trimJobState.lastSavedPath, size: trimJobState.lastFinalSize },
      }));
    };
  }
  if ($('btn-ql-trim-copy-path')) {
    $('btn-ql-trim-copy-path').onclick = async () => {
      if (!trimJobState.lastSavedPath) return;
      try {
        await navigator.clipboard.writeText(trimJobState.lastSavedPath);
        toast('Kırpılan dosya yolu kopyalandı', 'success');
      } catch {
        toast('Panoya kopyalanamadı', 'error');
      }
    };
  }
  const dlg = $('quicklook-dialog');
  if (dlg) {
    dlg.addEventListener('close', () => {
      stopTrimPolling();
    });
  }
}

function openTrimBarNow() {
  const bar = $('ql-trim-bar');
  const vid = $('ql-stage')?.querySelector('video');
  if (!bar || !vid) return;
  bindTrimExtraHandlersOnce();
  state.qlTrimPreviewLoop = false;
  updateTrimPreviewBtnUi();
  bar.classList.remove('hidden');
  $('ql-trim-result-bar')?.classList.add('hidden');
  updateTrimDestPreview();
  const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 10;
  const cur = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
  const startVal = cur >= dur - 0.5 ? 0 : cur;
  $('ql-trim-start').value = startVal.toFixed(1);
  $('ql-trim-end').value = dur.toFixed(1);
  updateTrimDurationUi();
}

async function toggleQuickLookTrimBar() {
  const bar = $('ql-trim-bar');
  const vid = $('ql-stage')?.querySelector('video');
  if (!bar || !vid) return;
  const willShow = bar.classList.contains('hidden');
  if (!willShow) {
    state.qlTrimPreviewLoop = false;
    updateTrimPreviewBtnUi();
    bar.classList.add('hidden');
    return;
  }
  const ok = await ensureFfmpegAvailable({ onReady: openTrimBarNow });
  if (ok) openTrimBarNow();
}

async function runQuickLookTrim() {
  const item = state.qlMediaItems[state.qlIndex];
  const btn = $('btn-ql-trim-run');
  if (!item) return;
  bindTrimExtraHandlersOnce();
  const startSec = Number($('ql-trim-start')?.value || 0);
  const endSec = Number($('ql-trim-end')?.value || 0);
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec + 0.1) {
    return toast('Geçerli bir kırpma aralığı seçin (Bitiş > Başlangıç)', 'error');
  }
  stopTrimPolling();
  $('ql-trim-result-bar')?.classList.add('hidden');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ Başlatılıyor...';
  }
  try {
    const saveDir = state.settings.trimSaveMode === 'custom' ? (state.settings.trimSaveDir || '').trim() : '';
    const res = await api('/api/media/trim-video', {
      method: 'POST',
      body: JSON.stringify({ path: item.path, startSec, endSec, saveDir }),
    });
    if (res.status === 'done' || res.status === 'cancelled' || res.status === 'error') {
      handleTrimFinished(res);
      return;
    }
    trimJobState.jobId = res.jobId || '';
    renderTrimProgress(res);
    trimJobState.pollTimer = setInterval(async () => {
      if (!trimJobState.jobId) return stopTrimPolling();
      try {
        const st = await api(`/api/media/trim-status?jobId=${encodeURIComponent(trimJobState.jobId)}`, { silentErrors: true });
        if (st.status === 'running') {
          renderTrimProgress(st);
        } else {
          handleTrimFinished(st);
        }
      } catch {
        stopTrimPolling();
        if (btn) {
          btn.disabled = false;
          btn.textContent = '✂️ Kayıpsız Kırp & Kaydet';
        }
      }
    }, 300);
  } catch (err) {
    stopTrimPolling();
    $('ql-trim-progress-wrap')?.classList.add('hidden');
    if (btn) {
      btn.disabled = false;
      btn.textContent = '✂️ Kayıpsız Kırp & Kaydet';
    }
    if (err && err.code === 'FFMPEG_MISSING') {
      openFfmpegSetupModal({ onReady: () => runQuickLookTrim() });
    } else {
      toast(err.message, 'error');
    }
  }
}


const SPEED_STEPS = [1, 1.25, 1.5, 2, 0.5];
let vidBarSeeking = false;
let qlFullscreenActive = false;
let vidIdleTimer = null;
let osdTimer = null;

const SVG_PLAY = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
const SVG_PAUSE = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>';
const SVG_VOL_ON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>';
const SVG_VOL_MUTE = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.796 8.796 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z"/></svg>';
const SVG_LOOP = '<svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor"><path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z"/></svg>';
const SVG_FS_ENTER = '<svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>';
const SVG_FS_EXIT = '<svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor"><path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/></svg>';

function formatPlayerClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function showVideoOsd(svgHtml) {
  const osd = $('ql-video-osd');
  if (!osd) return;
  osd.innerHTML = svgHtml;
  osd.classList.add('show');
  clearTimeout(osdTimer);
  osdTimer = setTimeout(() => osd.classList.remove('show'), 380);
}

function isQuickLookFullscreen() {
  return qlFullscreenActive || Boolean(document.fullscreenElement);
}

function syncFullscreenButtonUi() {
  const fsBtn = $('btn-ql-vid-fs');
  if (!fsBtn) return;
  const active = isQuickLookFullscreen();
  fsBtn.innerHTML = active ? SVG_FS_EXIT : SVG_FS_ENTER;
  fsBtn.classList.toggle('active', active);
  fsBtn.title = active ? 'Tam Ekrandan Çık (F / Esc)' : 'Tam Ekran (F)';
}

function setQuickLookFullscreen(enabled, fromBrowserEvent = false) {
  const next = Boolean(enabled);
  qlFullscreenActive = next;
  const dlg = $('quicklook-dialog');
  if (dlg) dlg.classList.toggle('ql-fullscreen', next);

  if (!fromBrowserEvent) {
    if (window.chrome?.webview?.postMessage) {
      window.chrome.webview.postMessage({ type: 'setFullscreen', enabled: next });
    } else if (next && !document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else if (!next && document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    }
  }

  syncFullscreenButtonUi();
  window.dispatchEvent(new CustomEvent('ql-fs-changed'));
}

function toggleQuickLookFullscreen() {
  setQuickLookFullscreen(!isQuickLookFullscreen());
}

function hideCustomVideoPlayer() {
  vidBarSeeking = false;
  clearTimeout(vidIdleTimer);
  const bar = $('ql-video-bar');
  if (bar) {
    bar.classList.remove('idle');
    bar.classList.add('hidden');
  }
}

function toggleQuickLookVideoPlay(showOsd = false) {
  const vid = $('ql-stage')?.querySelector('video');
  if (!vid) return;
  if (vid.paused) {
    vid.play().catch(() => {});
    if (showOsd) showVideoOsd(SVG_PLAY);
  } else {
    vid.pause();
    if (showOsd) showVideoOsd(SVG_PAUSE);
  }
}

function toggleQuickLookVideoMute() {
  const vid = $('ql-stage')?.querySelector('video');
  if (!vid) return;
  vid.muted = !vid.muted;
}

function bindCustomVideoPlayer(vid) {
  const bar = $('ql-video-bar');
  const stageWrap = bar?.parentElement;
  if (!bar || !vid) return;
  vidBarSeeking = false;
  clearTimeout(vidIdleTimer);
  bar.classList.remove('hidden', 'idle');

  const playBtn = $('btn-ql-vid-play');
  const muteBtn = $('btn-ql-vid-mute');
  const volTrack = $('ql-vid-vol-track');
  const volFill = $('ql-vid-vol-fill');
  const timeEl = $('ql-vid-time');
  const progEl = $('ql-vid-progress');
  const hoverTimeEl = $('ql-vid-hover-time');
  const bufEl = $('ql-vid-buf');
  const fillEl = $('ql-vid-fill');
  const thumbEl = $('ql-vid-thumb');
  const speedBtn = $('btn-ql-vid-speed');
  const loopBtn = $('btn-ql-vid-loop');
  const fsBtn = $('btn-ql-vid-fs');

  let barHover = false;
  let draggingVol = false;

  const scheduleIdleHide = () => {
    clearTimeout(vidIdleTimer);
    bar.classList.remove('idle');
    if (vid.isConnected && !vid.paused && !vidBarSeeking && !barHover && !draggingVol) {
      vidIdleTimer = setTimeout(() => {
        if (vid.isConnected && !vid.paused && !vidBarSeeking && !barHover && !draggingVol) {
          bar.classList.add('idle');
        }
      }, 2200);
    }
  };

  const syncUi = () => {
    if (!vid.isConnected) return;
    const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 0;
    const cur = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
    const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;

    if (playBtn) playBtn.innerHTML = vid.paused ? SVG_PLAY : SVG_PAUSE;
    if (timeEl) timeEl.textContent = `${formatPlayerClock(cur)} / ${formatPlayerClock(dur)}`;
    if (!vidBarSeeking) {
      if (fillEl) fillEl.style.width = `${pct.toFixed(3)}%`;
      if (thumbEl) thumbEl.style.left = `${pct.toFixed(3)}%`;
    }
    if (bufEl && dur > 0 && vid.buffered && vid.buffered.length > 0) {
      const bufEnd = vid.buffered.end(vid.buffered.length - 1);
      bufEl.style.width = `${Math.max(0, Math.min(100, (bufEnd / dur) * 100)).toFixed(2)}%`;
    } else if (bufEl) {
      bufEl.style.width = '0%';
    }
    if (speedBtn) speedBtn.textContent = `${vid.playbackRate || 1}x`;
    if (loopBtn) {
      loopBtn.innerHTML = SVG_LOOP;
      loopBtn.classList.toggle('active', Boolean(vid.loop));
    }
    if (muteBtn) muteBtn.innerHTML = vid.muted || vid.volume === 0 ? SVG_VOL_MUTE : SVG_VOL_ON;
    if (volFill) volFill.style.width = `${Math.round((vid.muted ? 0 : vid.volume) * 100)}%`;
    syncFullscreenButtonUi();
  };

  vid.addEventListener('play', () => { syncUi(); scheduleIdleHide(); });
  vid.addEventListener('pause', () => { syncUi(); scheduleIdleHide(); });
  vid.addEventListener('ended', () => { syncUi(); scheduleIdleHide(); });
  vid.addEventListener('loadedmetadata', syncUi);
  vid.addEventListener('durationchange', syncUi);
  vid.addEventListener('progress', syncUi);
  vid.addEventListener('timeupdate', syncUi);
  vid.addEventListener('volumechange', syncUi);
  vid.addEventListener('ratechange', syncUi);

  if (stageWrap) {
    stageWrap.onmousemove = scheduleIdleHide;
    stageWrap.onmouseleave = () => {
      if (!vid.paused && !vidBarSeeking && !barHover) bar.classList.add('idle');
    };
  }
  bar.onmouseenter = () => { barHover = true; clearTimeout(vidIdleTimer); bar.classList.remove('idle'); };
  bar.onmouseleave = () => { barHover = false; scheduleIdleHide(); };

  if (playBtn) playBtn.onclick = () => toggleQuickLookVideoPlay(false);
  if (muteBtn) muteBtn.onclick = toggleQuickLookVideoMute;
  if (fsBtn) fsBtn.onclick = toggleQuickLookFullscreen;
  if (loopBtn) {
    loopBtn.onclick = () => {
      vid.loop = !vid.loop;
      syncUi();
    };
  }
  if (speedBtn) {
    speedBtn.onclick = () => {
      const curIdx = SPEED_STEPS.indexOf(vid.playbackRate);
      vid.playbackRate = SPEED_STEPS[(curIdx + 1) % SPEED_STEPS.length];
      syncUi();
    };
  }

  if (progEl) {
    const scrubToClientX = (clientX, applySeek) => {
      const rect = progEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 0;
      const pctStr = `${(ratio * 100).toFixed(3)}%`;
      if (hoverTimeEl) {
        hoverTimeEl.style.left = pctStr;
        hoverTimeEl.textContent = formatPlayerClock(ratio * dur);
      }
      if (applySeek && dur > 0) {
        const targetSec = ratio * dur;
        vid.currentTime = targetSec;
        if (fillEl) fillEl.style.width = pctStr;
        if (thumbEl) thumbEl.style.left = pctStr;
        if (timeEl) timeEl.textContent = `${formatPlayerClock(targetSec)} / ${formatPlayerClock(dur)}`;
      }
    };

    progEl.onpointerdown = (e) => {
      e.preventDefault();
      vidBarSeeking = true;
      progEl.classList.add('dragging');
      try { progEl.setPointerCapture(e.pointerId); } catch {}
      scrubToClientX(e.clientX, true);
      scheduleIdleHide();
    };
    progEl.onpointermove = (e) => scrubToClientX(e.clientX, vidBarSeeking);
    const endSeek = (e) => {
      if (!vidBarSeeking) return;
      vidBarSeeking = false;
      progEl.classList.remove('dragging');
      try { progEl.releasePointerCapture(e.pointerId); } catch {}
      scheduleIdleHide();
    };
    progEl.onpointerup = endSeek;
    progEl.onpointercancel = endSeek;
  }

  if (volTrack) {
    const setVolFromX = (clientX) => {
      const rect = volTrack.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      vid.volume = ratio;
      vid.muted = ratio === 0;
    };
    volTrack.onpointerdown = (e) => {
      e.preventDefault();
      draggingVol = true;
      try { volTrack.setPointerCapture(e.pointerId); } catch {}
      setVolFromX(e.clientX);
    };
    volTrack.onpointermove = (e) => {
      if (draggingVol) setVolFromX(e.clientX);
    };
    const endVol = (e) => {
      if (!draggingVol) return;
      draggingVol = false;
      try { volTrack.releasePointerCapture(e.pointerId); } catch {}
      scheduleIdleHide();
    };
    volTrack.onpointerup = endVol;
    volTrack.onpointercancel = endVol;
  }

  syncUi();
  scheduleIdleHide();
}

export {
  bindCustomVideoPlayer,
  captureQuickLookFrame,
  getTrimVideoDuration,
  hideCustomVideoPlayer,
  isQuickLookFullscreen,
  runQuickLookTrim,
  setQuickLookFullscreen,
  stepQuickLookVideoFrame,
  toggleQuickLookFullscreen,
  toggleQuickLookTrimBar,
  toggleQuickLookVideoMute,
  toggleQuickLookVideoPlay,
  updateTrimDurationUi,
  updateTrimPlayheadUi,
  updateTrimPreviewBtnUi,
};
