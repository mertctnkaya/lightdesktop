import { $ } from '../../utils/dom.js';
import { formatBytes } from '../../utils/formatters.js';
import { api } from '../../services/apiClient.js';
import { toast } from '../shared/toast.js';
import { openFolderPickerModal } from '../shared/folderPickerModal.js';
import { showPromptModal } from '../shared/promptModal.js';
import { getFolderTitle } from '../navigation/tabsAndRouter.js';

const treeState = {
  targetPath: '',
  jobId: '',
  running: false,
  pollTimer: null,
  text: '',
};

let treeHandlersBound = false;

function stopTreePoll() {
  if (treeState.pollTimer) {
    clearInterval(treeState.pollTimer);
    treeState.pollTimer = null;
  }
}

function setTreeRunningUi(running, progressText = '') {
  treeState.running = running;
  $('btn-tree-run')?.classList.toggle('hidden', running);
  $('btn-tree-cancel')?.classList.toggle('hidden', !running);
  $('tree-progress-bar')?.classList.toggle('hidden', !running);
  if (progressText && $('tree-progress-text')) {
    $('tree-progress-text').textContent = progressText;
  }
}

function updateTreeActionButtons() {
  const hasText = Boolean(treeState.text);
  if ($('btn-tree-copy')) $('btn-tree-copy').disabled = !hasText || treeState.running;
  if ($('btn-tree-save-as')) $('btn-tree-save-as').disabled = !hasText || treeState.running;
}

function applyCompletedTreePayload(payload) {
  stopTreePoll();
  setTreeRunningUi(false);
  treeState.text = payload?.text || '';
  const ta = $('tree-preview-text');
  if (ta) {
    ta.value = treeState.text;
    ta.scrollTop = 0;
    ta.scrollLeft = 0;
  }
  const sumEl = $('tree-summary-info');
  if (sumEl) {
    const truncNote = payload?.truncatedGlobal ? ' • Sınır uygulandı' : '';
    sumEl.textContent = `${payload.scannedDirs || 0} klasör, ${payload.scannedFiles || 0} dosya • ${formatBytes(payload.totalBytes || 0)} (${payload.durationMs || 0} ms)${truncNote}`;
  }
  updateTreeActionButtons();
}

async function runFolderTree() {
  if (!treeState.targetPath) return;
  stopTreePoll();
  treeState.text = '';
  if ($('tree-preview-text')) $('tree-preview-text').value = '';
  if ($('tree-summary-info')) $('tree-summary-info').textContent = 'Taranıyor...';
  updateTreeActionButtons();
  setTreeRunningUi(true, 'Ağaç oluşturuluyor...');

  const maxDepth = Number($('tree-max-depth')?.value ?? 8);
  const maxEntries = Number($('tree-max-entries')?.value ?? 5000);
  const maxPerDir = Number($('tree-max-per-dir')?.value ?? 250);
  const skipProjectNoise = $('chk-tree-skip-noise')?.checked !== false;
  const dirsOnly = Boolean($('chk-tree-dirs-only')?.checked);

  try {
    const res = await api('/api/tree/start', {
      method: 'POST',
      body: JSON.stringify({
        path: treeState.targetPath,
        maxDepth,
        maxEntries,
        maxPerDir,
        skipProjectNoise,
        dirsOnly,
      }),
    });
    treeState.jobId = res.jobId || '';
    if (res.status === 'done') {
      applyCompletedTreePayload(res);
      return;
    }
    if (res.status === 'error' || res.status === 'cancelled') {
      setTreeRunningUi(false);
      toast(res.error || 'Ağaç oluşturulamadı', res.status === 'error' ? 'error' : 'info');
      return;
    }

    setTreeRunningUi(true, `Taranıyor... (${res.scannedDirs || 0} klasör, ${res.scannedFiles || 0} dosya)`);
    treeState.pollTimer = setInterval(async () => {
      if (!treeState.jobId) return stopTreePoll();
      try {
        const st = await api(`/api/tree/status?jobId=${encodeURIComponent(treeState.jobId)}`, { silentErrors: true });
        if (st.status === 'done') {
          applyCompletedTreePayload(st);
        } else if (st.status === 'error' || st.status === 'cancelled') {
          stopTreePoll();
          setTreeRunningUi(false);
          if ($('tree-summary-info')) $('tree-summary-info').textContent = st.error || 'Durduruldu';
          toast(st.error || 'Ağaç oluşturulamadı', st.status === 'error' ? 'error' : 'info');
        } else {
          setTreeRunningUi(true, `Taranıyor... (${st.scannedDirs || 0} klasör, ${st.scannedFiles || 0} dosya)`);
        }
      } catch {
        stopTreePoll();
        setTreeRunningUi(false);
      }
    }, 250);
  } catch (err) {
    setTreeRunningUi(false);
    if ($('tree-summary-info')) $('tree-summary-info').textContent = 'Hata';
    toast(err.message || 'Ağaç oluşturulamadı', 'error');
  }
}

async function cancelRunningTree() {
  if (!treeState.jobId) return;
  try {
    await api('/api/tree/cancel', {
      method: 'POST',
      body: JSON.stringify({ jobId: treeState.jobId }),
      silentErrors: true,
    });
  } catch {}
  stopTreePoll();
  setTreeRunningUi(false);
}

function openFolderTreeModal(targetPath) {
  const dlg = $('folder-tree-dialog');
  if (!dlg || !targetPath || targetPath === 'PC' || targetPath === 'TRASH') return;
  treeState.targetPath = targetPath;
  if ($('tree-target-path')) $('tree-target-path').textContent = targetPath;
  if (!dlg.open) dlg.showModal();
  runFolderTree();
}

function bindFolderTreeHandlers() {
  if (treeHandlersBound) return;
  const dlg = $('folder-tree-dialog');
  if (!dlg) return;
  treeHandlersBound = true;

  const closeDlg = () => {
    if (treeState.running) cancelRunningTree();
    if (dlg.open) dlg.close();
  };

  $('btn-tree-close').onclick = closeDlg;
  $('btn-tree-done').onclick = closeDlg;
  dlg.addEventListener('close', () => {
    stopTreePoll();
    if (treeState.running) cancelRunningTree();
  });

  $('btn-tree-run').onclick = runFolderTree;
  $('btn-tree-cancel').onclick = cancelRunningTree;

  $('btn-tree-copy').onclick = async () => {
    if (!treeState.text) return;
    try {
      await navigator.clipboard.writeText(treeState.text);
      toast('Klasör ağacı panoya kopyalandı', 'success');
    } catch {
      toast('Panoya kopyalanamadı', 'error');
    }
  };

  $('btn-tree-save-as').onclick = async () => {
    if (!treeState.text) return;
    const pickedDir = await openFolderPickerModal({
      title: 'Tree TXT Kayıt Klasörünü Seçin',
      subtitle: 'Oluşturulan .txt dosyasının kaydedileceği klasörü seçin',
      initialDir: treeState.targetPath,
    });
    if (!pickedDir) return;

    const cleanName = getFolderTitle(treeState.targetPath).replace(/[\\/:*?"<>|]/g, '_').trim() || 'klasor';
    const nameRes = await showPromptModal({
      title: 'Dosya Adı',
      desc: `Kayıt klasörü: ${pickedDir}`,
      fields: [{ name: 'fileName', label: 'TXT Dosya Adı', value: `${cleanName}_tree.txt` }],
      okText: '💾 Kaydet',
    });
    if (!nameRes || !nameRes.fileName.trim()) return;

    try {
      const saved = await api('/api/tree/save', {
        method: 'POST',
        body: JSON.stringify({
          destDir: pickedDir,
          fileName: nameRes.fileName.trim(),
          content: treeState.text,
        }),
      });
      toast(`💾 Kaydedildi: ${saved.savedPath}`, 'success');
    } catch (err) {
      toast(`Kaydedilemedi: ${err.message}`, 'error');
    }
  };
}

export {
  bindFolderTreeHandlers,
  openFolderTreeModal,
};
