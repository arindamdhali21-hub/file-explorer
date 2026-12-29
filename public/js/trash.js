import { api, fmtBytes, fmtDate, fmtRelative, escapeHtml, toast, confirmDialog } from './ui.js';
import { icon, fileKindIcon } from './icons.js';

const KIND_BY_EXT = {
  image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif', 'ico', 'svg', 'tif', 'tiff', 'heic'],
  video: ['mp4', 'm4v', 'webm', 'mkv', 'mov', 'avi', 'wmv', 'flv', 'ogv'],
  audio: ['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'opus', 'wma'],
  pdf: ['pdf'],
  doc: ['doc', 'docx', 'odt', 'rtf', 'md', 'txt'],
  sheet: ['xls', 'xlsx', 'ods', 'csv'],
  archive: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'iso'],
  code: ['js', 'mjs', 'ts', 'tsx', 'jsx', 'html', 'css', 'py', 'json', 'xml', 'yml', 'yaml', 'sh', 'ps1', 'java', 'c', 'cpp', 'go', 'rs', 'php'],
};

function guessKind(name, isDir) {
  if (isDir) return 'folder';
  const ext = String(name).toLowerCase().split('.').pop();
  for (const [kind, list] of Object.entries(KIND_BY_EXT)) if (list.includes(ext)) return kind;
  return 'other';
}

export function mountTrash(container, ctx) {
  let alive = true;
  let items = [];
  let loaded = false;

  container.innerHTML = `
    <div class="trash-view">
      <div class="page-head">
        <div class="page-head-text">
          <div class="eyebrow"><span class="eyebrow-dot teal"></span>Recovery</div>
          <h1 class="page-title">Trash</h1>
          <p class="page-sub" id="tr-sub">Loading Trash…</p>
        </div>
        <div class="page-actions">
          <button class="btn btn-danger-soft" id="tr-empty" type="button" disabled>${icon('trash', 16)}<span>Empty trash</span></button>
        </div>
      </div>
      <div class="trash-card">
        <div class="trash-note">
          <span class="trash-note-ic">${icon('shield', 17)}</span>
          <span>Deleted items stay here until you remove them permanently. Restoring an item puts it back in its original folder.</span>
        </div>
        <div class="trash-list" id="tr-list" aria-live="polite"></div>
      </div>
    </div>`;

  const $ = (s) => container.querySelector(s);
  const listEl = $('#tr-list');
  const subEl = $('#tr-sub');
  const emptyBtn = $('#tr-empty');

  function skeleton() {
    listEl.innerHTML = Array.from({ length: 4 }, () => `
      <div class="sk-row trash-sk">
        <div class="sk sk-box"></div>
        <div class="sk sk-line" style="width:38%"></div>
        <div class="sk sk-line w50"></div>
      </div>`).join('');
  }

  function updateChrome() {
    emptyBtn.disabled = !items.length;
    if (!loaded) return;
    if (!items.length) subEl.textContent = 'Trash is empty';
    else {
      const total = items.reduce((n, it) => n + (Number(it.size) || 0), 0);
      subEl.textContent = `${items.length} item${items.length === 1 ? '' : 's'} · ${fmtBytes(total)}${items.some((it) => it.isDir) ? ' (folders not measured)' : ''}`;
    }
  }

  function render() {
    updateChrome();
    if (!items.length) {
      listEl.innerHTML = `
        <div class="empty-state trash-empty">
          <span class="empty-art teal">${icon('trash', 28)}</span>
          <h3>Trash is empty</h3>
          <p>When you delete files or folders from Files, they land here first so you can restore them.</p>
          <div class="empty-actions"><button type="button" class="btn btn-primary" data-tr-browse>${icon('folderOpen', 15)}<span>Browse files</span></button></div>
        </div>`;
      return;
    }
    listEl.innerHTML = items.map((it) => {
      const kind = guessKind(it.name, it.isDir);
      const when = Date.parse(it.deletedAt) || null;
      const meta = it.isDir ? 'Folder' : (it.size != null ? fmtBytes(it.size) : 'File');
      return `
        <div class="trash-row" data-id="${escapeHtml(it.id)}">
          <span class="ficon" data-kind="${kind}">${icon(fileKindIcon(kind), 18)}</span>
          <div class="trash-info">
            <div class="trash-name" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</div>
            <div class="trash-origin" title="${escapeHtml(it.originalPath)}">${icon('cornerLeftUp', 13)}<span>${escapeHtml(it.originalPath)}</span></div>
          </div>
          <div class="trash-meta">
            <span class="trash-size">${escapeHtml(meta)}</span>
            <span class="trash-when" title="${escapeHtml(when ? fmtDate(when) : '')}">${escapeHtml(when ? fmtRelative(when) : '—')}</span>
          </div>
          <div class="trash-actions">
            <button type="button" class="btn btn-ghost btn-xs" data-tr-restore="${escapeHtml(it.id)}" title="Restore to original folder">${icon('rotateCcw', 14)}<span>Restore</span></button>
            <button type="button" class="icon-btn danger-hover" data-tr-delete="${escapeHtml(it.id)}" title="Delete permanently" aria-label="Delete ${escapeHtml(it.name)} permanently">${icon('trash', 16)}</button>
          </div>
        </div>`;
    }).join('');
  }

  async function load() {
    try {
      const data = await api('/api/trash');
      if (!alive) return;
      items = data.items || [];
      loaded = true;
      ctx.setTrashCount(items.length);
      render();
    } catch (err) {
      if (!alive) return;
      loaded = true;
      subEl.textContent = 'Trash unavailable';
      listEl.innerHTML = `
        <div class="empty-state">
          <span class="empty-art danger">${icon('alertCircle', 28)}</span>
          <h3>Couldn't read Trash</h3>
          <p>${escapeHtml(err.message || 'Something went wrong.')}</p>
          <div class="empty-actions"><button type="button" class="btn btn-ghost" data-tr-retry>${icon('refresh', 15)}<span>Try again</span></button></div>
        </div>`;
    }
  }

  async function restoreOne(id) {
    const it = items.find((x) => x.id === id);
    try {
      const res = await api('/api/trash/restore', { method: 'POST', body: { ids: [id] } });
      if (res.errors?.length) {
        toast(res.errors[0].error || 'Could not restore this item.', { type: 'error', title: 'Restore failed' });
        return;
      }
      const r = res.restored?.[0];
      toast(`Restored “${r?.name || it?.name || 'item'}” to its original folder`, { type: 'success', duration: 3600 });
    } catch (err) {
      toast(err.message || 'Could not restore this item.', { type: 'error', title: 'Restore failed' });
    }
    await load();
  }

  async function deleteOne(id) {
    const it = items.find((x) => x.id === id);
    const ok = await confirmDialog({
      title: 'Delete permanently?',
      message: `“${it?.name || 'This item'}” will be permanently deleted. This cannot be undone.`,
      confirmLabel: 'Delete forever',
      danger: true,
      iconName: 'trash',
      onConfirm: async () => {
        await api('/api/trash/delete', { method: 'POST', body: { ids: [id] } });
      },
    });
    if (!ok) return;
    toast(`Permanently deleted “${it?.name || 'item'}”`, { type: 'success', duration: 3000 });
    await load();
  }

  async function emptyAll() {
    const n = items.length;
    if (!n) return;
    const ok = await confirmDialog({
      title: 'Empty Trash?',
      message: `Permanently delete all ${n} item${n === 1 ? '' : 's'} in Trash? This cannot be undone.`,
      confirmLabel: 'Empty Trash',
      danger: true,
      iconName: 'trash',
      onConfirm: async () => {
        await api('/api/trash/empty', { method: 'POST' });
      },
    });
    if (!ok) return;
    toast(`Permanently deleted ${n} item${n === 1 ? '' : 's'}`, { type: 'success', duration: 3200 });
    await load();
  }

  emptyBtn.addEventListener('click', emptyAll);
  listEl.addEventListener('click', (e) => {
    const restoreBtn = e.target.closest('[data-tr-restore]');
    if (restoreBtn) { restoreOne(restoreBtn.dataset.trRestore); return; }
    const delBtn = e.target.closest('[data-tr-delete]');
    if (delBtn) { deleteOne(delBtn.dataset.trDelete); return; }
    if (e.target.closest('[data-tr-browse]')) { ctx.navigate(ctx.boot().home); return; }
    if (e.target.closest('[data-tr-retry]')) { skeleton(); loaded = false; updateChrome(); load(); }
  });

  skeleton();
  load();

  return {
    refresh: () => load(),
    cleanup: () => { alive = false; },
  };
}
