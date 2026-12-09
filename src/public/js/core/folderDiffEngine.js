import { naturalCollator } from '../store/appState.js';
import { formatBytes, formatDate } from '../utils/formatters.js';

const DIFF_STATUS_ORDER = {
  left_only: 0,
  right_only: 1,
  different: 2,
  equal: 3,
};

function filterAndSortDiffEntries(entries = [], opts = {}) {
  const filter = opts.filter || 'all_diff';
  const query = String(opts.query || '').trim().toLocaleLowerCase('tr-TR');
  const kind = opts.kind || 'all';
  const collapseUnmatchedDirs = opts.collapseUnmatchedDirs !== false;
  const sortBy = opts.sortBy || 'status';

  const out = [];
  for (const e of entries) {
    if (!e) continue;
    if (collapseUnmatchedDirs && e.collapsedUnder) continue;

    if (filter === 'all_diff') {
      if (e.status === 'equal') continue;
    } else if (filter !== 'all' && e.status !== filter) {
      continue;
    }

    if (kind === 'file' && e.isDir) continue;
    if (kind === 'dir' && !e.isDir) continue;

    if (query && !String(e.relPath || '').toLocaleLowerCase('tr-TR').includes(query)) {
      continue;
    }

    out.push(e);
  }

  out.sort((a, b) => {
    if (sortBy === 'status') {
      const sa = DIFF_STATUS_ORDER[a.status] ?? 9;
      const sb = DIFF_STATUS_ORDER[b.status] ?? 9;
      if (sa !== sb) return sa - sb;
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return naturalCollator.compare(a.relPath, b.relPath);
    }
    if (sortBy === 'sizeDiff') {
      const da = Math.abs(Number(a.sizeDiff) || 0);
      const db = Math.abs(Number(b.sizeDiff) || 0);
      if (db !== da) return db - da;
      return naturalCollator.compare(a.relPath, b.relPath);
    }
    if (sortBy === 'leftSize') {
      const la = a.left?.size || a.childBytes || 0;
      const lb = b.left?.size || b.childBytes || 0;
      if (lb !== la) return lb - la;
      return naturalCollator.compare(a.relPath, b.relPath);
    }
    if (sortBy === 'rightSize') {
      const ra = a.right?.size || a.childBytes || 0;
      const rb = b.right?.size || b.childBytes || 0;
      if (rb !== ra) return rb - ra;
      return naturalCollator.compare(a.relPath, b.relPath);
    }
    if (sortBy === 'mtime') {
      const ma = Math.max(a.left?.mtimeMs || 0, a.right?.mtimeMs || 0);
      const mb = Math.max(b.left?.mtimeMs || 0, b.right?.mtimeMs || 0);
      if (mb !== ma) return mb - ma;
      return naturalCollator.compare(a.relPath, b.relPath);
    }
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return naturalCollator.compare(a.relPath, b.relPath);
  });

  return out;
}

function formatDiffReasonBadges(entry) {
  if (!entry) return { badge: '', detail: '' };
  if (entry.status === 'left_only') {
    const sub = entry.isDir && entry.childCount > 0
      ? `İçinde ${entry.childCount} öğe (${formatBytes(entry.childBytes)})`
      : 'Sağda yok';
    return { badge: 'Sadece Solda', detail: sub };
  }
  if (entry.status === 'right_only') {
    const sub = entry.isDir && entry.childCount > 0
      ? `İçinde ${entry.childCount} öğe (${formatBytes(entry.childBytes)})`
      : 'Solda yok';
    return { badge: 'Sadece Sağda', detail: sub };
  }
  if (entry.status === 'equal') {
    return { badge: 'Eşit', detail: 'Her iki tarafta aynı' };
  }

  const parts = [];
  const reasons = Array.isArray(entry.reasons) ? entry.reasons : [];
  if (reasons.includes('type')) parts.push('Tür farklı (Dosya/Klasör)');
  if (reasons.includes('size')) {
    const absDiff = formatBytes(Math.abs(entry.sizeDiff || 0));
    parts.push((entry.sizeDiff || 0) > 0 ? `Sol +${absDiff} büyük` : `Sağ +${absDiff} büyük`);
  }
  if (reasons.includes('mtime')) {
    if (entry.newerSide === 'left') parts.push('Sol daha yeni');
    else if (entry.newerSide === 'right') parts.push('Sağ daha yeni');
    else parts.push('Tarih farklı');
  }
  if (reasons.includes('hash')) parts.push('İçerik farklı');
  if (reasons.includes('read_error')) parts.push('Okuma hatası');

  return {
    badge: 'Farklı',
    detail: parts.join(' • ') || 'Özellikler farklı',
  };
}

function buildDiffPlainTextReport(summary, visibleEntries = []) {
  if (!summary) return '';
  const c = summary.counts || {};
  const lines = [
    '=== LightDesktop Klasör Karşılaştırma Raporu ===',
    `Sol : ${summary.left?.path || ''} (${summary.left?.totalItems || 0} öğe, ${formatBytes(summary.left?.totalBytes || 0)})`,
    `Sağ : ${summary.right?.path || ''} (${summary.right?.totalItems || 0} öğe, ${formatBytes(summary.right?.totalBytes || 0)})`,
    `Özet: Sadece Solda: ${c.leftOnly || 0} | Sadece Sağda: ${c.rightOnly || 0} | Farklı: ${c.different || 0} | Eşit: ${c.equal || 0}`,
    '',
  ];
  for (const e of visibleEntries.slice(0, 2000)) {
    const info = formatDiffReasonBadges(e);
    const lSize = e.left ? (e.isDir ? '<Klasör>' : formatBytes(e.left.size)) : '—';
    const rSize = e.right ? (e.isDir ? '<Klasör>' : formatBytes(e.right.size)) : '—';
    lines.push(`[${info.badge}] ${e.relPath} | Sol: ${lSize} | Sağ: ${rSize}${info.detail ? ' | ' + info.detail : ''}`);
  }
  return lines.join('\n');
}

function csvEscapeCell(val) {
  const s = String(val ?? '');
  if (/[;"\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function buildDiffCsvReport(visibleEntries = []) {
  const header = ['Durum', 'Tür', 'Göreli Yol', 'Sol Boyut', 'Sağ Boyut', 'Boyut Farkı', 'Sol Tarih', 'Sağ Tarih', 'Sebep'];
  const rows = [header.join(';')];
  for (const e of visibleEntries) {
    const info = formatDiffReasonBadges(e);
    rows.push([
      csvEscapeCell(info.badge),
      csvEscapeCell(e.isDir ? 'Klasör' : 'Dosya'),
      csvEscapeCell(e.relPath),
      csvEscapeCell(e.left ? (e.isDir ? '' : e.left.size) : ''),
      csvEscapeCell(e.right ? (e.isDir ? '' : e.right.size) : ''),
      csvEscapeCell(e.isDir ? '' : (e.sizeDiff || 0)),
      csvEscapeCell(e.left?.mtimeMs ? formatDate(e.left.mtimeMs) : ''),
      csvEscapeCell(e.right?.mtimeMs ? formatDate(e.right.mtimeMs) : ''),
      csvEscapeCell(info.detail),
    ].join(';'));
  }
  return '\uFEFF' + rows.join('\r\n');
}

export {
  buildDiffCsvReport,
  buildDiffPlainTextReport,
  filterAndSortDiffEntries,
  formatDiffReasonBadges,
};
