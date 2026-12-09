import { state } from '../../store/appState.js';
import { $, esc } from '../../utils/dom.js';
import { getActiveTab, navigateTo } from '../navigation/tabsAndRouter.js';
import { cancelPendingThumbs, scheduleThumbBatch } from '../scroller/thumbLoaderAndStoryboard.js';
import { api } from '../../services/apiClient.js';
import { applySortAndFilter, updateStudioMatchPreview } from '../scroller/columnHeadersAndStudio.js';
import { updateStatusCounts, updateToolbarButtons } from '../scroller/selectionAndMarquee.js';
import { toast } from '../shared/toast.js';

const DEFAULT_SMART_VIEWS = [
  { id: 'sv_vid_7d', icon: '🎬', name: 'Son 7 Gün Videoları', builtin: true, criteria: { category: 'video', withinDays: 7, sortBy: 'mtime' } },
  { id: 'sv_big_500mb', icon: '🐘', name: '500 MB+ Büyük Dosyalar', builtin: true, criteria: { minSize: 500 * 1024 * 1024, sortBy: 'size' } },
  { id: 'sv_img_30d', icon: '🖼️', name: 'Bu Ay Fotoğrafları', builtin: true, criteria: { category: 'image', withinDays: 30, sortBy: 'mtime' } },
];

function formatLocalYmd(dateObj) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function decomposeBytesToUnit(bytes) {
  const b = Number(bytes) || 0;
  if (b <= 0) return { val: '', unit: '1048576' };
  const units = [1073741824, 1048576, 1024];
  for (const u of units) {
    if (b >= u && b % u === 0) {
      return { val: String(b / u), unit: String(u) };
    }
  }
  if (b >= 1048576) return { val: String(Number((b / 1048576).toFixed(2))), unit: '1048576' };
  return { val: String(Math.max(1, Math.round(b / 1024))), unit: '1024' };
}

function clearFilterStudioInputs() {
  const setVal = (id, val) => { const el = $(id); if (el) el.value = val; };
  setVal('flt-pattern', '');
  const rx = $('flt-regex');
  if (rx) rx.checked = false;
  setVal('flt-num-min', '');
  setVal('flt-num-max', '');
  setVal('flt-date-min', '');
  setVal('flt-date-max', '');
  setVal('flt-size-min', '');
  setVal('flt-size-min-unit', '1048576');
  setVal('flt-size-max', '');
  setVal('flt-size-max-unit', '1048576');
  setVal('flt-category', 'all');
  setVal('flt-ext', '');
  setVal('flt-row-min', '');
  setVal('flt-row-max', '');
}

function applyCriteriaToFilterStudio(criteria = {}) {
  clearFilterStudioInputs();
  const c = criteria && typeof criteria === 'object' ? criteria : {};
  const setVal = (id, val) => { const el = $(id); if (el) el.value = val; };

  setVal('flt-pattern', c.pattern || c.nameContains || '');
  const rx = $('flt-regex');
  if (rx) rx.checked = Boolean(c.isRegex);

  if (c.numMin !== undefined && c.numMin !== null && c.numMin !== '') setVal('flt-num-min', String(c.numMin));
  if (c.numMax !== undefined && c.numMax !== null && c.numMax !== '') setVal('flt-num-max', String(c.numMax));

  if (c.dateMin || c.dateMax) {
    setVal('flt-date-min', c.dateMin || '');
    setVal('flt-date-max', c.dateMax || '');
  } else if (Number(c.withinDays) > 0) {
    const now = new Date();
    const start = new Date(now.getTime() - Number(c.withinDays) * 86400000);
    setVal('flt-date-min', formatLocalYmd(start));
    setVal('flt-date-max', formatLocalYmd(now));
  }

  if (c.sizeMinVal !== undefined && c.sizeMinVal !== '') {
    setVal('flt-size-min', String(c.sizeMinVal));
    setVal('flt-size-min-unit', String(c.sizeMinUnit || '1048576'));
  } else if (Number(c.minSize) > 0) {
    const d = decomposeBytesToUnit(c.minSize);
    setVal('flt-size-min', d.val);
    setVal('flt-size-min-unit', d.unit);
  }

  if (c.sizeMaxVal !== undefined && c.sizeMaxVal !== '') {
    setVal('flt-size-max', String(c.sizeMaxVal));
    setVal('flt-size-max-unit', String(c.sizeMaxUnit || '1048576'));
  } else if (Number(c.maxSize) > 0) {
    const d = decomposeBytesToUnit(c.maxSize);
    setVal('flt-size-max', d.val);
    setVal('flt-size-max-unit', d.unit);
  }

  setVal('flt-category', c.category || 'all');
  setVal('flt-ext', c.ext || (Array.isArray(c.extList) ? c.extList.join(', ') : ''));
  if (c.rowMin !== undefined && c.rowMin !== null && c.rowMin !== '') setVal('flt-row-min', String(c.rowMin));
  if (c.rowMax !== undefined && c.rowMax !== null && c.rowMax !== '') setVal('flt-row-max', String(c.rowMax));

  $('range-studio')?.classList.remove('hidden');
  $('btn-range-studio')?.classList.add('active');
}

function loadSmartViews() {
  let saved = null;
  try {
    const raw = JSON.parse(localStorage.getItem('ld_smart_views') || 'null');
    if (Array.isArray(raw) && raw.length > 0) saved = raw;
  } catch {}
  state.smartViews = saved || DEFAULT_SMART_VIEWS.map((x) => ({ ...x, criteria: { ...x.criteria } }));
  try {
    const openFlag = localStorage.getItem('ld_smart_views_open');
    if (openFlag === '0') state.smartViewsOpen = false;
  } catch {}
}

function saveSmartViews() {
  try {
    localStorage.setItem('ld_smart_views', JSON.stringify(state.smartViews || []));
  } catch {}
}

function renderSmartViewsSidebar() {
  const listEl = $('sb-smart-views-list');
  const cntEl = $('sb-smart-views-count');
  const chevEl = $('sb-smart-views-chevron');
  if (!listEl) return;
  const views = state.smartViews || [];
  if (cntEl) cntEl.textContent = String(views.length);
  if (chevEl) chevEl.textContent = state.smartViewsOpen ? '▾' : '▸';
  listEl.classList.toggle('hidden', !state.smartViewsOpen);
  listEl.innerHTML = '';

  for (const sv of views) {
    const row = document.createElement('div');
    row.className = `sb-smart-view-item${state.smartViewCtx && state.smartViewCtx.id === sv.id ? ' active' : ''}`;
    row.title = sv.name;
    row.innerHTML = `
      <span>${esc(sv.icon || '✨')}</span>
      <span class="sb-smart-view-name">${esc(sv.name)}</span>
    `;
    row.onclick = () => openSmartView(sv);
    row.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof window.showCustomContextMenu === 'function') {
        window.showCustomContextMenu(e, [
          { label: '✨ Akıllı Klasörü Aç', bold: true, onClick: () => openSmartView(sv) },
          !sv.builtin ? {
            label: '🗑️ Akıllı Klasörden Kaldır',
            danger: true,
            onClick: () => {
              state.smartViews = state.smartViews.filter((x) => x.id !== sv.id);
              saveSmartViews();
              renderSmartViewsSidebar();
              if (state.smartViewCtx && state.smartViewCtx.id === sv.id) closeSmartView();
            },
          } : null,
        ]);
      }
    };
    listEl.appendChild(row);
  }
}

async function openSmartView(sv) {
  if (!sv) return;
  const tab = getActiveTab();
  if (!tab) return;
  const criteria = sv.criteria || {};
  const inRealFolder = Boolean(tab.path && tab.path !== 'PC' && tab.path !== 'TRASH');

  try {
    if (inRealFolder) {
      if (state.smartViewCtx && state.smartViewCtx.isGlobal) {
        await navigateTo(tab.path, { pushHistory: false, forceRefresh: false });
      }
      applyCriteriaToFilterStudio(criteria);
      if (criteria.sortBy === 'size' || criteria.sortBy === 'mtime') {
        state.sortBy = criteria.sortBy;
        state.sortDir = 'desc';
        if ($('sort-by')) $('sort-by').value = criteria.sortBy;
        if ($('btn-sort-dir')) $('btn-sort-dir').textContent = '▼';
      }

      state.selectedPaths.clear();
      state.lastClickedIndex = -1;
      state.filterOnlyMatched = true;
      state.relatedCtx = null;
      state.smartViewCtx = { ...sv, isGlobal: false };
      $('related-bar')?.classList.add('hidden');
      $('analyzer-view')?.classList.add('hidden');
      $('pc-dashboard')?.classList.add('hidden');
      $('trash-bar')?.classList.add('hidden');
      $('explorer-view')?.classList.remove('hidden');

      applySortAndFilter();
      updateStudioMatchPreview();
      updateStatusCounts();
      updateToolbarButtons();
      renderSmartViewsSidebar();

      const bar = $('smart-view-bar');
      if (bar) bar.classList.remove('hidden');
      if ($('smart-view-title')) $('smart-view-title').textContent = `${sv.icon || '✨'} ${sv.name}`;
      if ($('smart-view-summary')) {
        $('smart-view-summary').textContent = `Bu klasörde eşleşen: ${state.viewItems.length} / ${state.rawItems.length} öğe`;
      }
      if (state.thumbMode === 'viewport' || state.thumbMode === 'all') scheduleThumbBatch();
      return;
    }

    cancelPendingThumbs();
    state.thumbSessionId++;
    state.selectedPaths.clear();
    state.lastClickedIndex = -1;
    state.filterOnlyMatched = false;
    state.relatedCtx = null;
    state.smartViewCtx = { ...sv, isGlobal: true };
    $('related-bar')?.classList.add('hidden');
    applyCriteriaToFilterStudio(criteria);

    tab.viewType = 'explorer';
    $('analyzer-view').classList.add('hidden');
    $('pc-dashboard').classList.add('hidden');
    $('trash-bar').classList.add('hidden');
    $('explorer-view').classList.remove('hidden');

    const res = await api('/api/smart-view', {
      method: 'POST',
      body: JSON.stringify({ criteria }),
    });
    const bar = $('smart-view-bar');
    if (bar) bar.classList.remove('hidden');
    if ($('smart-view-title')) $('smart-view-title').textContent = `${sv.icon || '✨'} ${sv.name}`;
    const idxNote = (res.totalIndexed || 0) === 0
      ? ' • ⚠️ İndeks boş: üstteki ⚡ İndeksle butonuyla diski tarayın'
      : ` • ${res.items.length} öğe (${res.durationMs} ms)`;
    if ($('smart-view-summary')) $('smart-view-summary').textContent = `İndeksten Sanal Görünüm${idxNote}`;

    state.rawItems = res.items || [];
    renderSmartViewsSidebar();
    applySortAndFilter();
    updateStudioMatchPreview();
    updateStatusCounts();
    updateToolbarButtons();
    $('status-timing').textContent = `${res.durationMs} ms (sanal)`;
    if (state.thumbMode === 'viewport' || state.thumbMode === 'all') scheduleThumbBatch();
  } catch (err) {
    toast(`Akıllı klasör açılamadı: ${err.message}`, 'error');
  }
}

function closeSmartView() {
  const wasGlobal = Boolean(state.smartViewCtx && state.smartViewCtx.isGlobal);
  state.smartViewCtx = null;
  state.filterOnlyMatched = false;
  $('smart-view-bar')?.classList.add('hidden');
  clearFilterStudioInputs();
  renderSmartViewsSidebar();
  const tab = getActiveTab();
  if (wasGlobal) {
    navigateTo(tab && tab.path ? tab.path : 'PC', { pushHistory: false, forceRefresh: false });
  } else {
    applySortAndFilter();
    updateStudioMatchPreview();
    updateStatusCounts();
    updateToolbarButtons();
  }
}


export {
  applyCriteriaToFilterStudio,
  clearFilterStudioInputs,
  closeSmartView,
  loadSmartViews,
  openSmartView,
  renderSmartViewsSidebar,
  saveSmartViews,
};
