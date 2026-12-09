import { $, esc } from '../../utils/dom.js';
import { formatBytes, formatDate } from '../../utils/formatters.js';
import { api } from '../../services/apiClient.js';
import { toast } from '../shared/toast.js';
import { state } from '../../store/appState.js';
import { ICONS } from '../../constants/uiConstants.js';
import { openFolderPickerModal } from '../shared/folderPickerModal.js';
import { showPromptModal } from '../shared/promptModal.js';
import { openProcessModal } from './processAndErrorCenter.js';
import { getActiveTab, getFolderTitle, navigateTo } from '../navigation/tabsAndRouter.js';
import { navigateDual } from './basketAndDualPane.js';
import { deleteSelected } from './fileActions.js';
import { openQuickLook } from '../quicklook/quicklookViewer.js';
import {
  buildDiffCsvReport,
  buildDiffPlainTextReport,
  filterAndSortDiffEntries,
  formatDiffReasonBadges,
} from '../../core/folderDiffEngine.js';

const RENDER_PAGE_SIZE = 500;

const diffState = {
  jobId: '',
  running: false,
  pollTimer: null,
  leftPath: '',
  rightPath: '',
  summary: null,
  entries: [],
  filteredEntries: [],
  filter: 'all_diff',
  query: '',
  kind: 'all',
  sortBy: 'status',
  collapseUnmatchedDirs: true,
  selectedKeys: new Set(),
  lastClickedIdx: -1,
  renderLimit: RENDER_PAGE_SIZE,
};

let diffHandlersBound = false;

function stopDiffPolling() {
  if (diffState.pollTimer) {
    clearInterval(diffState.pollTimer);
    diffState.pollTimer = null;
  }
}

function getValidTabPath() {
  const tab = getActiveTab();
  if (!tab || !tab.path || tab.path === 'PC' || tab.path === 'TRASH') return '';
  return tab.path;
}

function getParentFolderPath(fullPath) {
  const clean = String(fullPath || '').trim().replace(/[\\/]+$/, '');
  const idx = Math.max(clean.lastIndexOf('\\'), clean.lastIndexOf('/'));
  if (idx <= 0) return clean;
  const parent = clean.slice(0, idx);
  return /^[a-zA-Z]:$/.test(parent) ? `${parent}\\` : parent;
}

function joinWinPath(root, rel) {
  const cleanRoot = String(root || '').replace(/[\\/]+$/, '');
  const cleanRel = String(rel || '').replace(/^[\\/]+/, '');
  return cleanRoot ? `${cleanRoot}\\${cleanRel}` : cleanRel;
}

function guessCategoryFromExt(ext) {
  const e = String(ext || '').toLowerCase();
  if (/^\.(jpg|jpeg|png|gif|webp|bmp|svg|ico|heic|avif)$/.test(e)) return 'image';
  if (/^\.(mp4|mkv|avi|mov|wmv|flv|webm|m4v|3gp)$/.test(e)) return 'video';
  if (/^\.(mp3|wav|flac|aac|ogg|m4a|wma)$/.test(e)) return 'audio';
  if (/^\.(zip|rar|7z|tar|gz|iso)$/.test(e)) return 'archive';
  if (/^\.(pdf|doc|docx|xls|xlsx|ppt|pptx|txt|rtf|csv|md)$/.test(e)) return 'document';
  if (/^\.(js|ts|jsx|tsx|py|cs|html|css|json|xml|yaml|yml|sql|ps1|bat|cmd|sh|log|ini|env)$/.test(e)) return 'code';
  if (/^\.(exe|msi)$/.test(e)) return 'app';
  return 'other';
}

function updateDualImportButton() {
  const btn = $('btn-diff-from-dual');
  if (!btn) return;
  const left = getValidTabPath();
  const right = state.dualOpen && state.dualPath ? state.dualPath : '';
  btn.classList.toggle('hidden', !(left && right));
}

function updateDiffProgressUi(running, text = '') {
  diffState.running = running;
  $('btn-diff-run')?.classList.toggle('hidden', running);
  $('btn-diff-cancel')?.classList.toggle('hidden', !running);
  const bar = $('diff-progress-bar');
  if (bar) bar.classList.toggle('hidden', !running);
  if (text && $('diff-progress-text')) {
    $('diff-progress-text').textContent = text;
  }
}

function formatProgressText(payload) {
  if (!payload) return 'Taranıyor...';
  if (payload.phase === 'scanning_left') {
    return `Sol klasör taranıyor... (${payload.leftScanned || 0} öğe)`;
  }
  if (payload.phase === 'scanning_right') {
    return `Sol bitti (${payload.leftScanned || 0}) • Sağ klasör taranıyor... (${payload.rightScanned || 0} öğe)`;
  }
  if (payload.phase === 'hashing') {
    return `İçerik özetleri karşılaştırılıyor... (${payload.hashedCount || 0} / ${payload.hashTotal || 0})`;
  }
  return `Karşılaştırılıyor... (Sol: ${payload.leftScanned || 0}, Sağ: ${payload.rightScanned || 0})`;
}

function updateSummaryAndCounts() {
  const sum = diffState.summary;
  const banner = $('diff-summary-banner');
  const hasSummary = Boolean(sum);
  if (banner) banner.classList.toggle('hidden', !hasSummary);

  const counts = sum?.counts || { leftOnly: 0, rightOnly: 0, different: 0, equal: 0, totalDiff: 0 };
  const totalAll = counts.totalDiff + (counts.equal || 0);
  if ($('diff-cnt-all-diff')) $('diff-cnt-all-diff').textContent = String(counts.totalDiff || 0);
  if ($('diff-cnt-left')) $('diff-cnt-left').textContent = String(counts.leftOnly || 0);
  if ($('diff-cnt-right')) $('diff-cnt-right').textContent = String(counts.rightOnly || 0);
  if ($('diff-cnt-diff')) $('diff-cnt-diff').textContent = String(counts.different || 0);
  if ($('diff-cnt-equal')) $('diff-cnt-equal').textContent = String(counts.equal || 0);
  if ($('diff-cnt-all')) $('diff-cnt-all').textContent = String(totalAll);

  if (!sum) return;

  const l = sum.left || {};
  const r = sum.right || {};
  $('diff-sum-left-title').textContent = `🟢 ${getFolderTitle(l.path)} (${l.path})`;
  $('diff-sum-left-title').title = l.path || '';
  $('diff-sum-left-stats').textContent = `${l.totalItems || 0} öğe (${l.fileCount || 0} dosya, ${l.dirCount || 0} klasör) • ${formatBytes(l.totalBytes || 0)}`;

  $('diff-sum-right-title').textContent = `🔵 ${getFolderTitle(r.path)} (${r.path})`;
  $('diff-sum-right-title').title = r.path || '';
  $('diff-sum-right-stats').textContent = `${r.totalItems || 0} öğe (${r.fileCount || 0} dosya, ${r.dirCount || 0} klasör) • ${formatBytes(r.totalBytes || 0)}`;

  const deltaEl = $('diff-sum-delta');
  const itemDelta = (l.totalItems || 0) - (r.totalItems || 0);
  const deltaSign = itemDelta > 0 ? `+${itemDelta} Solda` : (itemDelta < 0 ? `+${Math.abs(itemDelta)} Sağda` : 'Sayı Eşit');
  if (counts.totalDiff === 0) {
    deltaEl.textContent = '✓ İki Klasör Birebir Eşit';
    deltaEl.className = 'diff-sum-delta is-equal';
  } else {
    deltaEl.textContent = `⚡ ${counts.totalDiff} Fark (${deltaSign})`;
    deltaEl.className = 'diff-sum-delta has-diff';
  }

  const warnText = sum.skippedErrorCount > 0 ? ` • ⚠️ ${sum.skippedErrorCount} öğe okunamadı` : '';
  $('diff-subtitle').textContent = `Tamamlandı (${sum.durationMs || 0} ms)${warnText}`;
}

function getActionableSyncItems(direction) {
  const checkedEntries = diffState.filteredEntries.filter((e) => diffState.selectedKeys.has(e.key));
  const pool = checkedEntries.length > 0
    ? checkedEntries
    : diffState.filteredEntries.filter((e) => (direction === 'leftToRight' ? e.status === 'left_only' : e.status === 'right_only'));

  return pool.filter((e) => {
    if (direction === 'leftToRight') return Boolean(e.left) && (e.status === 'left_only' || e.status === 'different');
    return Boolean(e.right) && (e.status === 'right_only' || e.status === 'different');
  });
}

function updateFooterActions() {
  const hasResult = Boolean(diffState.summary);
  const visible = diffState.filteredEntries;
  const selCount = visible.filter((e) => diffState.selectedKeys.has(e.key)).length;

  const chkAll = $('chk-diff-select-all');
  if (chkAll) {
    chkAll.checked = visible.length > 0 && selCount === visible.length;
    chkAll.indeterminate = selCount > 0 && selCount < visible.length;
  }

  const rightCandidates = getActionableSyncItems('leftToRight');
  const leftCandidates = getActionableSyncItems('rightToLeft');

  const btnRight = $('btn-diff-sync-right');
  const btnLeft = $('btn-diff-sync-left');
  if (btnRight) {
    btnRight.disabled = !hasResult || rightCandidates.length === 0;
    btnRight.textContent = rightCandidates.length > 0 ? `➡ Sağa Kopyala (${rightCandidates.length})` : '➡ Sağa Kopyala';
  }
  if (btnLeft) {
    btnLeft.disabled = !hasResult || leftCandidates.length === 0;
    btnLeft.textContent = leftCandidates.length > 0 ? `⬅ Sola Kopyala (${leftCandidates.length})` : '⬅ Sola Kopyala';
  }

  if ($('btn-diff-copy-report')) $('btn-diff-copy-report').disabled = !hasResult;
  if ($('btn-diff-export-csv')) $('btn-diff-export-csv').disabled = !hasResult;
  if ($('btn-diff-rescan')) $('btn-diff-rescan').disabled = !diffState.leftPath || !diffState.rightPath || diffState.running;

  const infoEl = $('diff-selection-info');
  if (infoEl) {
    if (!hasResult) {
      infoEl.textContent = 'Hazır';
    } else if (selCount > 0) {
      infoEl.textContent = `${selCount} seçili • Görünür: ${visible.length} öğe`;
    } else {
      infoEl.textContent = `Görünür: ${visible.length} öğe • Toplam kayıt: ${diffState.entries.length}`;
    }
  }
}

function applyDiffFiltersAndRender(resetLimit = false) {
  if (resetLimit) diffState.renderLimit = RENDER_PAGE_SIZE;
  diffState.filteredEntries = filterAndSortDiffEntries(diffState.entries, {
    filter: diffState.filter,
    query: diffState.query,
    kind: diffState.kind,
    sortBy: diffState.sortBy,
    collapseUnmatchedDirs: diffState.collapseUnmatchedDirs,
  });

  const validKeys = new Set(diffState.filteredEntries.map((e) => e.key));
  for (const k of Array.from(diffState.selectedKeys)) {
    if (!validKeys.has(k)) diffState.selectedKeys.delete(k);
  }

  renderDiffList();
  updateFooterActions();
}

function renderSideCellHtml(sideObj, isDir, childCount = 0, childBytes = 0) {
  if (!sideObj) return '<span class="muted-text">—</span>';
  const primary = isDir
    ? (childCount > 0 ? `📁 Klasör (${childCount} öğe)` : '📁 Klasör')
    : formatBytes(sideObj.size);
  const sub = isDir && childCount > 0 ? formatBytes(childBytes) : formatDate(sideObj.mtimeMs);
  return `<span>${esc(primary)}</span><span class="diff-side-date">${esc(sub)}</span>`;
}

function renderDiffList() {
  const body = $('diff-list-body');
  const loadMoreWrap = $('diff-load-more-wrap');
  if (!body) return;

  if (!diffState.summary) {
    body.innerHTML = '<div class="diff-empty-state">Sol ve sağ klasörleri seçip <strong>⚖️ Karşılaştır</strong> düğmesine basın.</div>';
    if (loadMoreWrap) loadMoreWrap.classList.add('hidden');
    return;
  }

  const list = diffState.filteredEntries;
  if (list.length === 0) {
    const emptyMsg = diffState.summary.counts.totalDiff === 0 && diffState.filter === 'all_diff'
      ? '🎉 Harika! Bu iki klasör seçilen kriterlere göre birebir eşit.'
      : 'Bu filtreyle eşleşen fark veya öğe bulunamadı.';
    body.innerHTML = `<div class="diff-empty-state">${emptyMsg}</div>`;
    if (loadMoreWrap) loadMoreWrap.classList.add('hidden');
    return;
  }

  const sliceEnd = Math.min(list.length, diffState.renderLimit);
  const frag = document.createDocumentFragment();

  for (let idx = 0; idx < sliceEnd; idx++) {
    const entry = list[idx];
    const isSel = diffState.selectedKeys.has(entry.key);
    const info = formatDiffReasonBadges(entry);
    const cat = entry.isDir ? 'folder' : guessCategoryFromExt(entry.ext);
    const icon = ICONS[cat] || ICONS.other;

    const row = document.createElement('div');
    row.className = `diff-row st-${entry.status}${isSel ? ' selected' : ''}`;
    row.dataset.index = String(idx);
    row.dataset.key = entry.key;

    const canCopyRight = Boolean(entry.left) && (entry.status === 'left_only' || entry.status === 'different');
    const canCopyLeft = Boolean(entry.right) && (entry.status === 'right_only' || entry.status === 'different');
    const canPreview = !entry.isDir && Boolean(entry.left || entry.right);

    row.innerHTML = `
      <div class="diff-col-chk"><input type="checkbox" class="diff-row-chk" ${isSel ? 'checked' : ''} aria-label="${esc(entry.relPath)}" /></div>
      <div class="diff-col-status"><span class="diff-status-badge st-${entry.status}">${esc(info.badge)}</span></div>
      <div class="diff-path-cell">
        <div class="diff-path-main">
          <span>${icon}</span>
          <span class="diff-rel-text" title="${esc(entry.relPath)}">${esc(entry.relPath)}</span>
        </div>
        <div class="diff-reason-sub">${esc(info.detail)}</div>
      </div>
      <div class="diff-side-cell">${renderSideCellHtml(entry.left, entry.isDir, entry.status === 'left_only' ? entry.childCount : 0, entry.status === 'left_only' ? entry.childBytes : 0)}</div>
      <div class="diff-side-cell">${renderSideCellHtml(entry.right, entry.isDir, entry.status === 'right_only' ? entry.childCount : 0, entry.status === 'right_only' ? entry.childBytes : 0)}</div>
      <div class="diff-col-actions">
        ${canPreview ? '<button type="button" class="diff-row-btn" data-act="preview" title="Hızlı Önizle">👁️</button>' : ''}
        <button type="button" class="diff-row-btn" data-act="reveal" title="Bulunduğu Klasöre Git">📂</button>
        ${canCopyRight ? '<button type="button" class="diff-row-btn" data-act="toRight" title="Sağa Kopyala">➡</button>' : ''}
        ${canCopyLeft ? '<button type="button" class="diff-row-btn" data-act="toLeft" title="Sola Kopyala">⬅</button>' : ''}
        <button type="button" class="diff-row-btn danger" data-act="trash" title="Çöp Kutusuna Gönder">🗑️</button>
      </div>
    `;

    const chk = row.querySelector('.diff-row-chk');
    const toggleSel = (shiftKey) => {
      if (shiftKey && diffState.lastClickedIdx >= 0 && diffState.lastClickedIdx < list.length) {
        const start = Math.min(diffState.lastClickedIdx, idx);
        const end = Math.max(diffState.lastClickedIdx, idx);
        for (let i = start; i <= end; i++) {
          diffState.selectedKeys.add(list[i].key);
        }
      } else if (diffState.selectedKeys.has(entry.key)) {
        diffState.selectedKeys.delete(entry.key);
      } else {
        diffState.selectedKeys.add(entry.key);
      }
      diffState.lastClickedIdx = idx;
      renderDiffList();
      updateFooterActions();
    };

    chk.onclick = (e) => {
      e.stopPropagation();
      toggleSel(e.shiftKey);
    };
    row.onclick = (e) => {
      if (e.target.closest('button')) return;
      toggleSel(e.shiftKey);
    };
    row.querySelectorAll('.diff-row-btn').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        handleDiffRowAction(entry, btn.dataset.act);
      };
    });

    frag.appendChild(row);
  }

  body.innerHTML = '';
  body.appendChild(frag);

  if (loadMoreWrap) {
    const remaining = list.length - sliceEnd;
    loadMoreWrap.classList.toggle('hidden', remaining <= 0);
    const btnMore = $('btn-diff-load-more');
    if (btnMore && remaining > 0) {
      btnMore.textContent = `Daha Fazla Göster (+${Math.min(RENDER_PAGE_SIZE, remaining)} / Kalan ${remaining})`;
    }
  }
}

async function executeDiffSync(direction, targetEntries) {
  if (!targetEntries || targetEntries.length === 0) {
    toast('Eşitlenecek öğe seçilmedi', 'info');
    return;
  }
  const hasOverwrite = targetEntries.some((e) => e.status === 'different');
  const dirLabel = direction === 'leftToRight' ? 'Soldan Sağa' : 'Sağdan Sola';
  if (hasOverwrite) {
    const overwriteCnt = targetEntries.filter((e) => e.status === 'different').length;
    const confirm = await showPromptModal({
      title: `Farklı Dosyaların Üzerine Yaz (${dirLabel})`,
      desc: `Seçilen ${targetEntries.length} öğeden ${overwriteCnt} tanesi hedef klasörde zaten mevcut ve farklı. Hedefteki eski sürümlerin üzerine yazılsın mı?`,
      okText: 'Üzerine Yaz ve Eşitle',
    });
    if (!confirm) return;
  }

  try {
    const res = await api('/api/diff/sync', {
      method: 'POST',
      body: JSON.stringify({
        direction,
        leftRoot: diffState.leftPath,
        rightRoot: diffState.rightPath,
        conflict: 'overwrite',
        items: targetEntries.map((e) => ({ relPath: e.relPath, isDir: e.isDir })),
      }),
    });
    const dlg = $('folder-diff-dialog');
    if (dlg?.open) dlg.close();
    if (res?.job?.id) openProcessModal(res.job.id);
    toast(`${targetEntries.length} öğe için eşitleme kuyruğa alındı`, 'success');
  } catch (err) {
    toast(`Eşitleme başlatılamadı: ${err.message}`, 'error');
  }
}

async function handleDiffRowAction(entry, act) {
  if (!entry) return;
  const leftFull = entry.left ? joinWinPath(diffState.leftPath, entry.relPath) : '';
  const rightFull = entry.right ? joinWinPath(diffState.rightPath, entry.relPath) : '';

  if (act === 'preview') {
    const full = leftFull || rightFull;
    const ref = entry.left || entry.right;
    if (!full || !ref) return;
    const qlItem = {
      path: full,
      name: entry.name,
      isDir: false,
      ext: entry.ext || '',
      size: ref.size || 0,
      mtime: ref.mtimeMs || 0,
      category: guessCategoryFromExt(entry.ext),
    };
    openQuickLook(qlItem, [qlItem]);
    return;
  }

  if (act === 'reveal') {
    const dlg = $('folder-diff-dialog');
    if (dlg?.open) dlg.close();
    if (leftFull) {
      navigateTo(getParentFolderPath(leftFull));
    }
    if (rightFull) {
      if (!leftFull && !state.dualOpen) {
        navigateTo(getParentFolderPath(rightFull));
      } else if (state.dualOpen) {
        navigateDual(getParentFolderPath(rightFull));
      }
    }
    return;
  }

  if (act === 'toRight') {
    await executeDiffSync('leftToRight', [entry]);
    return;
  }
  if (act === 'toLeft') {
    await executeDiffSync('rightToLeft', [entry]);
    return;
  }

  if (act === 'trash') {
    let targetPath = leftFull || rightFull;
    let side = leftFull ? 'left' : 'right';
    if (leftFull && rightFull) {
      const choice = await showPromptModal({
        title: 'Hangi Kopya Çöpe Atılsın?',
        desc: `"${entry.relPath}" her iki klasörde de mevcut. Çöp Kutusu'na gönderilecek tarafı seçin:`,
        fields: [{
          name: 'side',
          label: 'Taraf Seçimi',
          type: 'select',
          value: entry.newerSide === 'right' ? 'left' : 'right',
          options: [
            { value: 'left', label: `🟢 Sol Klasör (${diffState.leftPath})` },
            { value: 'right', label: `🔵 Sağ Klasör (${diffState.rightPath})` },
          ],
        }],
        okText: 'Çöpe At',
      });
      if (!choice) return;
      side = choice.side === 'right' ? 'right' : 'left';
      targetPath = side === 'right' ? rightFull : leftFull;
    } else {
      const ok = await showPromptModal({
        title: "Çöp Kutusu'na Gönder",
        desc: `"${targetPath}" Çöp Kutusu'na gönderilecek.`,
        okText: 'Çöpe At',
      });
      if (!ok) return;
    }

    const delRes = await deleteSelected(false, [targetPath], { originTag: 'diff' });
    if (delRes && delRes.ok !== false) {
      if (side === 'left') entry.left = null;
      else entry.right = null;

      if (!entry.left && !entry.right) {
        diffState.entries = diffState.entries.filter((x) => x.key !== entry.key && x.collapsedUnder !== entry.key);
      } else if (entry.left && !entry.right) {
        entry.status = 'left_only';
        entry.reasons = ['left_only'];
      } else if (!entry.left && entry.right) {
        entry.status = 'right_only';
        entry.reasons = ['right_only'];
      }
      recalculateCountsLocally();
      updateSummaryAndCounts();
      applyDiffFiltersAndRender(false);
    }
  }
}

function recalculateCountsLocally() {
  if (!diffState.summary) return;
  let leftOnly = 0;
  let rightOnly = 0;
  let different = 0;
  let equal = 0;
  for (const e of diffState.entries) {
    if (e.status === 'left_only') leftOnly++;
    else if (e.status === 'right_only') rightOnly++;
    else if (e.status === 'different') different++;
    else if (e.status === 'equal') equal++;
  }
  diffState.summary.counts = {
    ...diffState.summary.counts,
    leftOnly,
    rightOnly,
    different,
    equal,
    totalDiff: leftOnly + rightOnly + different,
  };
}

function applyCompletedDiffPayload(payload) {
  stopDiffPolling();
  updateDiffProgressUi(false);
  diffState.summary = payload.summary || null;
  diffState.entries = Array.isArray(payload.entries) ? payload.entries : [];
  diffState.selectedKeys.clear();
  diffState.lastClickedIdx = -1;
  updateSummaryAndCounts();
  applyDiffFiltersAndRender(true);
}

async function runFolderDiffComparison() {
  const leftPath = String($('diff-left-input')?.value || '').trim();
  const rightPath = String($('diff-right-input')?.value || '').trim();
  if (!leftPath || !rightPath) {
    toast('Lütfen hem sol hem sağ klasör yolunu girin', 'error');
    return;
  }

  stopDiffPolling();
  diffState.leftPath = leftPath;
  diffState.rightPath = rightPath;
  diffState.summary = null;
  diffState.entries = [];
  diffState.filteredEntries = [];
  diffState.selectedKeys.clear();

  const recursive = $('diff-scope')?.value !== 'shallow';
  const compareMode = $('diff-compare-mode')?.value || 'size_mtime';
  const ignoreSystemJunk = $('chk-diff-ignore-junk')?.checked !== false;
  diffState.collapseUnmatchedDirs = $('chk-diff-collapse-dirs')?.checked !== false;

  updateSummaryAndCounts();
  applyDiffFiltersAndRender(true);
  updateDiffProgressUi(true, 'Karşılaştırma başlatılıyor...');

  try {
    const res = await api('/api/diff/start', {
      method: 'POST',
      body: JSON.stringify({ leftPath, rightPath, recursive, compareMode, ignoreSystemJunk }),
    });

    diffState.jobId = res.jobId || '';
    if (res.status === 'done') {
      applyCompletedDiffPayload(res);
      return;
    }
    if (res.status === 'error' || res.status === 'cancelled') {
      updateDiffProgressUi(false);
      toast(res.error || 'Karşılaştırma durduruldu', res.status === 'error' ? 'error' : 'info');
      return;
    }

    updateDiffProgressUi(true, formatProgressText(res));
    diffState.pollTimer = setInterval(async () => {
      if (!diffState.jobId) return stopDiffPolling();
      try {
        const st = await api(`/api/diff/status?jobId=${encodeURIComponent(diffState.jobId)}`, { silentErrors: true });
        if (st.status === 'done') {
          applyCompletedDiffPayload(st);
        } else if (st.status === 'error' || st.status === 'cancelled') {
          stopDiffPolling();
          updateDiffProgressUi(false);
          toast(st.error || 'Karşılaştırma tamamlanamadı', st.status === 'error' ? 'error' : 'info');
        } else {
          updateDiffProgressUi(true, formatProgressText(st));
        }
      } catch {
        stopDiffPolling();
        updateDiffProgressUi(false);
      }
    }, 260);
  } catch (err) {
    updateDiffProgressUi(false);
    toast(err.message || 'Karşılaştırma başlatılamadı', 'error');
  }
}

async function cancelRunningDiff() {
  if (!diffState.jobId) return;
  try {
    await api('/api/diff/cancel', {
      method: 'POST',
      body: JSON.stringify({ jobId: diffState.jobId }),
      silentErrors: true,
    });
  } catch {}
  stopDiffPolling();
  updateDiffProgressUi(false);
  toast('Karşılaştırma durduruldu', 'info');
}

function openFolderDiffModal(opts = {}) {
  const dlg = $('folder-diff-dialog');
  if (!dlg) return;

  const tabPath = getValidTabPath();
  const dualPath = state.dualOpen && state.dualPath ? state.dualPath : '';
  const selectedDirs = Array.from(state.selectedPaths)
    .map((p) => state.viewItems.find((x) => x.path === p))
    .filter((it) => it && it.isDir)
    .map((it) => it.path);

  let left = String(opts.leftPath || '').trim();
  let right = String(opts.rightPath || '').trim();
  let autoRun = Boolean(opts.autoRun);

  if (!left && !right) {
    if (tabPath && dualPath) {
      left = tabPath;
      right = dualPath;
      autoRun = true;
    } else if (selectedDirs.length === 2) {
      left = selectedDirs[0];
      right = selectedDirs[1];
      autoRun = true;
    } else {
      left = selectedDirs[0] || tabPath || diffState.leftPath || '';
      const otherTab = state.tabs.find((t) => t.id !== state.activeTabId && t.path && t.path !== 'PC' && t.path !== 'TRASH');
      right = dualPath || otherTab?.path || diffState.rightPath || '';
    }
  } else if (!right && dualPath && dualPath.toLowerCase() !== left.toLowerCase()) {
    right = dualPath;
  }

  if ($('diff-left-input')) $('diff-left-input').value = left;
  if ($('diff-right-input')) $('diff-right-input').value = right;
  updateDualImportButton();
  updateFooterActions();

  if (!dlg.open) dlg.showModal();
  if (autoRun && left && right && left.toLowerCase() !== right.toLowerCase()) {
    runFolderDiffComparison();
  }
}

function bindFolderDiffHandlers() {
  if (diffHandlersBound) return;
  const dlg = $('folder-diff-dialog');
  if (!dlg) return;
  diffHandlersBound = true;

  const closeDlg = () => {
    if (diffState.running) cancelRunningDiff();
    if (dlg.open) dlg.close();
  };

  $('btn-diff-close').onclick = closeDlg;
  $('btn-diff-done').onclick = closeDlg;
  dlg.addEventListener('close', () => {
    stopDiffPolling();
    if (diffState.running) cancelRunningDiff();
  });

  $('btn-diff-from-dual').onclick = () => {
    const left = getValidTabPath();
    const right = state.dualOpen && state.dualPath ? state.dualPath : '';
    if (!left || !right) {
      toast('Çift panelde iki geçerli klasör açık değil', 'error');
      return;
    }
    $('diff-left-input').value = left;
    $('diff-right-input').value = right;
    runFolderDiffComparison();
  };

  $('btn-diff-swap').onclick = () => {
    const l = $('diff-left-input').value;
    const r = $('diff-right-input').value;
    $('diff-left-input').value = r;
    $('diff-right-input').value = l;
  };

  $('btn-diff-pick-left').onclick = async () => {
    const picked = await openFolderPickerModal({
      title: 'Sol Klasörü Seç',
      initialDir: $('diff-left-input').value.trim() || getValidTabPath(),
    });
    if (picked) $('diff-left-input').value = picked;
  };

  $('btn-diff-pick-right').onclick = async () => {
    const picked = await openFolderPickerModal({
      title: 'Sağ Klasörü Seç',
      initialDir: $('diff-right-input').value.trim() || state.dualPath || getValidTabPath(),
    });
    if (picked) $('diff-right-input').value = picked;
  };

  $('btn-diff-run').onclick = runFolderDiffComparison;
  $('btn-diff-rescan').onclick = runFolderDiffComparison;
  $('btn-diff-cancel').onclick = cancelRunningDiff;

  [$('diff-left-input'), $('diff-right-input')].forEach((inp) => {
    if (!inp) return;
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runFolderDiffComparison();
      }
    });
  });

  document.querySelectorAll('.diff-filter-pill').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('.diff-filter-pill').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      diffState.filter = btn.dataset.diffFilter || 'all_diff';
      applyDiffFiltersAndRender(true);
    };
  });

  $('diff-search-input').oninput = (e) => {
    diffState.query = e.target.value || '';
    applyDiffFiltersAndRender(true);
  };
  $('diff-kind-filter').onchange = (e) => {
    diffState.kind = e.target.value || 'all';
    applyDiffFiltersAndRender(true);
  };
  $('diff-sort-by').onchange = (e) => {
    diffState.sortBy = e.target.value || 'status';
    applyDiffFiltersAndRender(false);
  };
  $('chk-diff-collapse-dirs').onchange = (e) => {
    diffState.collapseUnmatchedDirs = e.target.checked;
    applyDiffFiltersAndRender(true);
  };

  $('chk-diff-select-all').onchange = (e) => {
    if (e.target.checked) {
      for (const item of diffState.filteredEntries) diffState.selectedKeys.add(item.key);
    } else {
      diffState.selectedKeys.clear();
    }
    renderDiffList();
    updateFooterActions();
  };

  $('btn-diff-load-more').onclick = () => {
    diffState.renderLimit += RENDER_PAGE_SIZE;
    renderDiffList();
  };

  $('btn-diff-sync-right').onclick = () => executeDiffSync('leftToRight', getActionableSyncItems('leftToRight'));
  $('btn-diff-sync-left').onclick = () => executeDiffSync('rightToLeft', getActionableSyncItems('rightToLeft'));

  $('btn-diff-copy-report').onclick = async () => {
    if (!diffState.summary) return;
    const text = buildDiffPlainTextReport(diffState.summary, diffState.filteredEntries);
    try {
      await navigator.clipboard.writeText(text);
      toast('Karşılaştırma raporu panoya kopyalandı', 'success');
    } catch {
      toast('Panoya kopyalanamadı', 'error');
    }
  };

  $('btn-diff-export-csv').onclick = () => {
    if (!diffState.summary) return;
    const csv = buildDiffCsvReport(diffState.filteredEntries);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `klasor-fark-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('CSV raporu indirildi', 'success');
  };
}

export {
  bindFolderDiffHandlers,
  openFolderDiffModal,
};
