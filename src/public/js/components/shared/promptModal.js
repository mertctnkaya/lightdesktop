import { $, esc } from '../../utils/dom.js';

// ---------- Özel Modal Prompt (native prompt() yok) ----------
function showPromptModal({ title, desc = '', fields = [], okText = 'Onayla' }) {
  return new Promise((resolve) => {
    const dlg = $('prompt-dialog');
    $('prompt-title').textContent = title;
    $('prompt-desc').textContent = desc;
    $('btn-prompt-ok').textContent = okText;

    const container = $('prompt-fields');
    container.innerHTML = '';
    for (const f of fields) {
      const lbl = document.createElement('label');
      lbl.textContent = f.label;
      let ctrl;
      if (f.type === 'select' && Array.isArray(f.options)) {
        ctrl = document.createElement('select');
        ctrl.name = f.name;
        for (const opt of f.options) {
          const optEl = document.createElement('option');
          optEl.value = String(opt?.value ?? '');
          optEl.textContent = String(opt?.label ?? opt?.value ?? '');
          if (String(f.value ?? '') === optEl.value) optEl.selected = true;
          ctrl.appendChild(optEl);
        }
      } else {
        ctrl = document.createElement('input');
        ctrl.type = f.type || 'text';
        ctrl.name = f.name;
        ctrl.value = f.value ?? '';
        ctrl.placeholder = f.placeholder || '';
      }
      container.appendChild(lbl);
      container.appendChild(ctrl);
    }

    let settled = false;
    const cleanup = (val) => {
      if (settled) return;
      settled = true;
      if (dlg.open) dlg.close();
      resolve(val);
    };

    $('btn-prompt-cancel').onclick = () => cleanup(null);
    $('prompt-form').onsubmit = (e) => {
      e.preventDefault();
      const result = {};
      for (const f of fields) {
        result[f.name] = container.querySelector(`[name="${f.name}"]`).value;
      }
      cleanup(result);
    };
    dlg.oncancel = () => cleanup(null);
    dlg.onclose = () => cleanup(null);
    dlg.showModal();
    const firstCtrl = container.querySelector('input, select');
    if (firstCtrl) {
      firstCtrl.focus();
      if (typeof firstCtrl.select === 'function') firstCtrl.select();
    }
  });
}

function showTransferConflictModal({ op = 'copy', destDir = '', check = {} } = {}) {
  const dlg = $('conflict-dialog');
  if (!dlg) return Promise.resolve('skip');

  const isMove = op === 'move';
  const verbActive = isMove ? 'taşır' : 'kopyalar';
  const verbPassive = isMove ? 'taşınır' : 'kopyalanır';
  const sameSizeTxt = check.sameSizeFiles > 0 ? ` (${check.sameSizeFiles} aynı boyutta)` : '';

  $('conflict-dest').textContent = `Hedef: ${destDir}`;

  const pills = [];
  if (check.conflictingDirs > 0) {
    pills.push(`<span class="conflict-stat-pill merge">📂 ${check.conflictingDirs} klasör birleştirilecek</span>`);
  }
  pills.push(`<span class="conflict-stat-pill warn">⚠️ ${check.conflictingFiles || 0} çakışan dosya${esc(sameSizeTxt)}</span>`);
  pills.push(`<span class="conflict-stat-pill add">➕ ${check.newFiles || 0} yeni/eksik dosya</span>`);
  $('conflict-stats').innerHTML = pills.join('');

  const samplesEl = $('conflict-samples');
  const samples = Array.isArray(check.sampleConflicts) ? check.sampleConflicts : [];
  if (samples.length > 0) {
    samplesEl.classList.remove('hidden');
    const extraCount = Math.max(0, (check.conflictingFiles || 0) - samples.length);
    samplesEl.innerHTML = samples.map((s) => `<div class="conflict-sample-row">📄 ${esc(s)}</div>`).join('')
      + (extraCount > 0 ? `<div class="conflict-sample-row muted-text">… ve ${extraCount} çakışan dosya daha</div>` : '');
  } else {
    samplesEl.classList.add('hidden');
    samplesEl.innerHTML = '';
  }

  $('conflict-desc-skip').textContent = `Mevcut ${check.conflictingFiles || 0} dosyaya dokunmaz; yalnızca eksik olan ${check.newFiles || 0} dosyayı hedefe ${verbActive}.`;
  $('conflict-desc-overwrite').textContent = `Hedefteki ${check.conflictingFiles || 0} dosya silinip kaynaktakilerle değiştirilir; eksik ${check.newFiles || 0} dosya eklenir.`;
  $('conflict-desc-rename').textContent = `Çakışan ${check.conflictingFiles || 0} dosya "dosya (1)" adıyla ikinci kopya olarak ${verbPassive}.`;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (dlg.open) dlg.close();
      resolve(val || null);
    };

    $('btn-conflict-close').onclick = () => finish(null);
    $('btn-conflict-cancel').onclick = () => finish(null);
    dlg.oncancel = () => finish(null);
    dlg.onclose = () => finish(null);

    dlg.querySelectorAll('.conflict-choice-card[data-conflict]').forEach((btn) => {
      btn.onclick = () => finish(btn.dataset.conflict || 'skip');
    });

    dlg.showModal();
    dlg.querySelector('.conflict-choice-card.recommended')?.focus();
  });
}


export {
  showPromptModal,
  showTransferConflictModal,
};
