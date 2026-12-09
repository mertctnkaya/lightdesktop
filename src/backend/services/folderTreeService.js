'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

const TREE_PROJECT_NOISE = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  'bin',
  'obj',
  '.gradle',
  '.idea',
  '.vs',
  'vendor',
  'bower_components',
  'coverage',
  '$recycle.bin',
  'system volume information',
  '.lightdesktopvault',
]);

const MAX_TREE_JOBS = 6;
const treeJobsMap = new Map();
const treeCollator = new Intl.Collator('tr', { numeric: true, sensitivity: 'base' });

function pruneOldTreeJobs() {
  if (treeJobsMap.size <= MAX_TREE_JOBS) return;
  for (const [id, job] of treeJobsMap.entries()) {
    if (job.status !== 'running') {
      treeJobsMap.delete(id);
      if (treeJobsMap.size <= MAX_TREE_JOBS) break;
    }
  }
}

function formatTreeBytes(bytes) {
  const valNum = Number(bytes) || 0;
  if (valNum <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(valNum) / Math.log(1024)));
  const val = valNum / Math.pow(1024, idx);
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

async function buildTreeNodeSequential(dirPath, name, depth, opts, job) {
  if (job.cancelled) throw new Error('Ağaç oluşturma durduruldu');

  const node = {
    name,
    isDir: true,
    size: 0,
    children: [],
    skippedNoise: false,
    depthLimited: false,
    omittedCount: 0,
    accessDenied: false,
  };

  if (depth > 0 && opts.skipProjectNoise && TREE_PROJECT_NOISE.has(name.toLowerCase())) {
    node.skippedNoise = true;
    return node;
  }

  if (opts.maxDepth > 0 && depth >= opts.maxDepth) {
    node.depthLimited = true;
    return node;
  }

  let handle;
  try {
    handle = await fsp.opendir(dirPath);
  } catch {
    node.accessDenied = true;
    return node;
  }

  const rawDirs = [];
  const rawFiles = [];

  try {
    for await (const dirent of handle) {
      if (job.cancelled) throw new Error('Ağaç oluşturma durduruldu');
      if (dirent.isSymbolicLink()) continue;

      const full = path.join(dirPath, dirent.name);
      job.currentPath = full;

      let st;
      try {
        st = await fsp.lstat(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;

      if (st.isDirectory()) {
        rawDirs.push({ name: dirent.name, fullPath: full });
      } else {
        const fSize = Number(st.size) || 0;
        node.size += fSize;
        if (!opts.dirsOnly) {
          rawFiles.push({ name: dirent.name, isDir: false, size: fSize });
        }
      }

      job.yieldCounter++;
      if (job.yieldCounter % 120 === 0) {
        await new Promise((r) => setImmediate(r));
      }
    }
  } catch (err) {
    if (job.cancelled) throw err;
    node.accessDenied = true;
  }

  rawDirs.sort((a, b) => treeCollator.compare(a.name, b.name));
  rawFiles.sort((a, b) => treeCollator.compare(a.name, b.name));

  const combined = [
    ...rawDirs.map((d) => ({ kind: 'dir', name: d.name, fullPath: d.fullPath })),
    ...rawFiles.map((f) => ({ kind: 'file', name: f.name, size: f.size })),
  ];

  const perDirCap = opts.maxPerDir > 0 ? opts.maxPerDir : combined.length;
  const sliceCount = Math.min(combined.length, perDirCap);
  if (combined.length > sliceCount) {
    node.omittedCount = combined.length - sliceCount;
  }

  for (let i = 0; i < sliceCount; i++) {
    if (job.cancelled) throw new Error('Ağaç oluşturma durduruldu');
    if (job.totalNodes >= opts.maxEntries) {
      job.truncatedGlobal = true;
      node.omittedCount += sliceCount - i;
      break;
    }

    const entry = combined[i];
    if (entry.kind === 'dir') {
      job.totalNodes++;
      job.scannedDirs++;
      const childNode = await buildTreeNodeSequential(entry.fullPath, entry.name, depth + 1, opts, job);
      node.size += childNode.size;
      node.children.push(childNode);
    } else {
      job.totalNodes++;
      job.scannedFiles++;
      node.children.push({ name: entry.name, isDir: false, size: entry.size });
    }
  }

  return node;
}

function renderTreeToText(rootNode, rootPath, opts, job) {
  const lines = [`${rootPath}  [${formatTreeBytes(rootNode.size)}]`];

  function walkLines(node, prefix) {
    const children = node.children || [];
    const hasOmitted = node.omittedCount > 0;
    const totalVisual = children.length + (hasOmitted ? 1 : 0);

    for (let i = 0; i < children.length; i++) {
      const ch = children[i];
      const isLast = i === totalVisual - 1;
      const branch = isLast ? '└── ' : '├── ';
      const nextPrefix = prefix + (isLast ? '    ' : '│   ');

      if (ch.isDir) {
        let tag = `[${formatTreeBytes(ch.size)}]`;
        if (ch.skippedNoise) tag = '[atlandı — proje/sistem klasörü]';
        else if (ch.accessDenied) tag = '[erişim engellendi]';
        else if (ch.depthLimited) tag = `[derinlik sınırı (${opts.maxDepth})]`;
        lines.push(`${prefix}${branch}${ch.name}/  ${tag}`);
        if (!ch.skippedNoise && !ch.depthLimited && !ch.accessDenied) {
          walkLines(ch, nextPrefix);
        }
      } else {
        lines.push(`${prefix}${branch}${ch.name}  (${formatTreeBytes(ch.size)})`);
      }
    }

    if (hasOmitted) {
      lines.push(`${prefix}└── ... (+${node.omittedCount} öğe daha — sınır nedeniyle kısaltıldı)`);
    }
  }

  walkLines(rootNode, '');

  const durationMs = job.finishedAt ? job.finishedAt - job.startedAt : Date.now() - job.startedAt;
  const limitHints = [];
  if (job.truncatedGlobal) limitHints.push(`toplam ${opts.maxEntries} öğe sınırı`);
  if (opts.skipProjectNoise) limitHints.push('proje/sistem gürültüsü atlandı');
  const hintStr = limitHints.length > 0 ? ` (${limitHints.join(', ')})` : '';
  lines.push('');
  lines.push(`Özet: ${job.scannedDirs} klasör, ${job.scannedFiles} dosya • Toplam Boyut: ${formatTreeBytes(rootNode.size)} • Süre: ${durationMs} ms${hintStr}`);

  return lines.join('\r\n');
}

function buildTreeJobPayload(job) {
  const durationMs = job.finishedAt ? job.finishedAt - job.startedAt : Date.now() - job.startedAt;
  return {
    jobId: job.id,
    status: job.status,
    targetPath: job.targetPath,
    options: job.options,
    scannedDirs: job.scannedDirs,
    scannedFiles: job.scannedFiles,
    totalNodes: job.totalNodes,
    totalBytes: job.totalBytes,
    truncatedGlobal: job.truncatedGlobal,
    currentPath: job.currentPath,
    durationMs,
    text: job.text || '',
    error: job.error || null,
  };
}

async function startFolderTree(opts = {}) {
  const rawPath = String(opts.path || '').trim();
  if (!rawPath) throw new Error('Hedef klasör veya sürücü yolu gereklidir');

  const normPath = path.resolve(rawPath);
  let st;
  try {
    st = await fsp.stat(normPath);
  } catch {
    throw new Error(`Klasör veya sürücü bulunamadı: ${normPath}`);
  }
  if (!st.isDirectory()) throw new Error(`Seçilen yol bir klasör değil: ${normPath}`);

  const rawDepth = opts.maxDepth !== undefined ? Number(opts.maxDepth) : 8;
  const rawEntries = opts.maxEntries !== undefined ? Number(opts.maxEntries) : 5000;
  const rawPerDir = opts.maxPerDir !== undefined ? Number(opts.maxPerDir) : 250;

  const cleanOpts = {
    maxDepth: Number.isFinite(rawDepth) ? Math.max(0, Math.min(40, Math.round(rawDepth))) : 8,
    maxEntries: Number.isFinite(rawEntries) ? Math.max(200, Math.min(50000, Math.round(rawEntries))) : 5000,
    maxPerDir: Number.isFinite(rawPerDir) ? Math.max(0, Math.min(5000, Math.round(rawPerDir))) : 250,
    skipProjectNoise: opts.skipProjectNoise !== false,
    dirsOnly: Boolean(opts.dirsOnly),
  };

  pruneOldTreeJobs();
  const jobId = 'tree_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  const job = {
    id: jobId,
    status: 'running',
    targetPath: normPath,
    options: cleanOpts,
    scannedDirs: 0,
    scannedFiles: 0,
    totalNodes: 0,
    totalBytes: 0,
    truncatedGlobal: false,
    currentPath: normPath,
    yieldCounter: 0,
    startedAt: Date.now(),
    finishedAt: 0,
    cancelled: false,
    text: '',
    error: null,
  };
  treeJobsMap.set(jobId, job);

  const runPromise = (async () => {
    try {
      const rootName = path.basename(normPath) || normPath;
      const rootNode = await buildTreeNodeSequential(normPath, rootName, 0, cleanOpts, job);
      job.finishedAt = Date.now();
      job.totalBytes = rootNode.size;
      job.text = renderTreeToText(rootNode, normPath, cleanOpts, job);
      job.status = 'done';
    } catch (err) {
      job.finishedAt = Date.now();
      job.status = job.cancelled ? 'cancelled' : 'error';
      job.error = job.cancelled ? 'Ağaç oluşturma kullanıcı tarafından durduruldu' : (err.message || 'Ağaç oluşturulamadı');
    }
  })();

  await Promise.race([runPromise, new Promise((r) => setTimeout(r, 200))]);
  return buildTreeJobPayload(job);
}

function getFolderTreeStatus(jobId) {
  const job = treeJobsMap.get(String(jobId || ''));
  if (!job) return null;
  return buildTreeJobPayload(job);
}

function cancelFolderTree(jobId) {
  const job = treeJobsMap.get(String(jobId || ''));
  if (!job) return { ok: false, error: 'Ağaç işi bulunamadı' };
  job.cancelled = true;
  return { ok: true };
}

module.exports = {
  startFolderTree,
  getFolderTreeStatus,
  cancelFolderTree,
};
