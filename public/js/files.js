import {
  api, rawUrl, downloadUrl, fmtBytes, fmtDate, fmtRelative, escapeHtml, naturalCompare,
  isTypingTarget, copyText, toast, confirmDialog, promptDialog, openInfoDialog, openModal,
  openMenu, closeMenu, setButtonBusy, closeAllModals,
} from './ui.js';
import { icon, fileKindIcon, fileTypeLabel, FILE_KINDS } from './icons.js';
import { createPreview } from './preview.js';

/* ------------------------------------------------------------------ */
/*  Controller state                                                   */
/* ------------------------------------------------------------------ */

let ctx = null;
let preview = null;
let keyHandler = null;
let clipboard = null; // { mode: 'copy' | 'cut', paths: string[] }
let draggedPaths = null;
let loadToken = 0;
let searchToken = 0;
let filterDebounce = null;
let filterMq = null;
let filterMqHandler = null;

function readPref(key, fallback) {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function writePref(key, value) {
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
}
function readSort() {
  try {
    const s = JSON.parse(localStorage.getItem('atlas.sort') || 'null');
    if (s && ['name', 'mtime', 'size', 'type'].includes(s.key) && ['asc', 'desc'].includes(s.dir)) return s;
  } catch { /* ignore */ }
  return { key: 'name', dir: 'asc' };
}

const st = {
  active: false,
  root: null,
  refs: {},
  path: null,
  parent: null,
  crumbs: [],
  entries: [],
  total: 0,
  truncated: false,
  loading: false,
  loadError: null,
  errorPath: null,
  sort: readSort(),
  view: readPref('atlas.view', 'list') === 'grid' ? 'grid' : 'list',
  showHidden: readPref('atlas.showHidden', '0') === '1',
  filter: '',
  search: { active: false, query: '', results: [], loading: false, error: null, scanned: 0, truncated: false },
  selected: new Set(),
  lastIndex: -1,
  visible: [],
  entryMap: new Map(),
  historyStack: [],
  historyIndex: -1,
};

const mod = () => (ctx?.boot().platform === 'darwin' ? '⌘' : 'Ctrl');
const normPath = (p) => String(p || '').replace(/[\\/]+$/, '').toLowerCase();
const isSearching = () => st.search.active;

/* ------------------------------------------------------------------ */
/*  Public controller                                                  */
/* ------------------------------------------------------------------ */

export function createFilesController(context) {
  ctx = context;
  preview = createPreview({
    openExternal: (entry) => openExternal(entry),
    rename: (entry) => renameEntry(entry.path, entry),
    remove: (entry) => deleteEntries([entry.path]),
    download: (entry) => downloadPaths([entry.path]),
  });

  return {
    mount,
    unmount,
    load,
    refresh: () => refreshList({ select: [] }),
    focusSearch: () => focusFilter(true),
    openNewFolder: () => newFolder(),
    openUploadPicker: () => st.refs.fileInput?.click(),
    toggleHidden: () => toggleShowHidden(),
    toggleViewMode: () => setView(st.view === 'list' ? 'grid' : 'list'),
    isActive: () => st.active,
    get currentPath() { return st.path; },
  };
}

function mount(container, initialPath) {
  st.active = true;
  st.path = initialPath;
  st.parent = null;
  st.crumbs = [];
  st.entries = [];
  st.total = 0;
  st.truncated = false;
  st.loading = true;
  st.loadError = null;
  st.errorPath = null;
  st.filter = '';
  st.search = { active: false, query: '', results: [], loading: false, error: null, scanned: 0, truncated: false };
  st.selected.clear();
  st.lastIndex = -1;
  st.visible = [];
  st.entryMap = new Map();
  st.historyStack = [];
  st.historyIndex = -1;

  container.innerHTML = shellHtml();
  const root = container.querySelector('.files-view');
  st.root = root;
  const $ = (sel) => root.querySelector(sel);
  st.refs = {
    root,
    title: $('#fv-title'),
    sub: $('#fv-sub'),
    btnNewFolder: $('#fv-new-folder'),
    btnNewFile: $('#fv-new-file'),
    btnUpload: $('#fv-upload'),
    btnUploadMenu: $('#fv-upload-menu'),
    fileInput: $('#fv-file-input'),
    folderInput: $('#fv-folder-input'),
    crumbs: $('#fv-crumbs'),
    back: $('#fv-back'),
    forward: $('#fv-forward'),
    up: $('#fv-up'),
    sortBtn: $('#fv-sort'),
    viewBtns: [...root.querySelectorAll('[data-view]')],
    moreBtn: $('#fv-more'),
    card: $('#fv-card'),
    filterBox: $('#fv-filter-box'),
    filter: $('#fv-filter'),
    filterClear: $('#fv-filter-clear'),
    filterKbd: $('#fv-filter-kbd'),
    filterDeep: $('#fv-deep-btn'),
    searchChip: $('#fv-search-chip'),
    searchText: $('#fv-search-text'),
    searchBack: $('#fv-search-back'),
    actions: $('#fv-actions'),
    content: $('#fv-content'),
    foot: $('#fv-foot'),
  };
  bindShellEvents();
  syncFilterPlaceholder();
  if (filterMq && filterMqHandler) filterMq.removeEventListener('change', filterMqHandler);
  filterMq = window.matchMedia('(max-width: 960px)');
  filterMqHandler = () => syncFilterPlaceholder();
  filterMq.addEventListener('change', filterMqHandler);
  if (keyHandler) document.removeEventListener('keydown', keyHandler);
  keyHandler = onKeyDown;
  document.addEventListener('keydown', keyHandler);
  load(initialPath);
}

function syncFilterPlaceholder() {
  if (!st.refs.filter) return;
  const narrow = window.matchMedia('(max-width: 960px)').matches;
  st.refs.filter.placeholder = narrow
    ? 'Filter this folder…'
    : 'Filter this folder…  (Enter searches subfolders)';
}

function unmount() {
  if (keyHandler) { document.removeEventListener('keydown', keyHandler); keyHandler = null; }
  if (filterDebounce) { clearTimeout(filterDebounce); filterDebounce = null; }
  if (filterMq && filterMqHandler) { filterMq.removeEventListener('change', filterMqHandler); filterMqHandler = null; }
  preview?.close();
  st.active = false;
  st.refs = {};
  st.root = null;
  draggedPaths = null;
  closeMenu();
}

/* ------------------------------------------------------------------ */
/*  Shell markup                                                       */
/* ------------------------------------------------------------------ */

function shellHtml() {
  return `
  <div class="files-view">
    <div class="page-head">
      <div class="page-head-text">
        <div class="eyebrow"><span class="eyebrow-dot"></span>File manager</div>
        <h1 class="page-title" id="fv-title">Files</h1>
        <p class="page-sub" id="fv-sub"></p>
      </div>
      <div class="page-actions">
        <button class="btn btn-ghost" id="fv-new-folder" type="button" title="New folder (${mod()}+Shift+N)">${icon('folderPlus', 16)}<span>New folder</span></button>
        <button class="btn btn-ghost" id="fv-new-file" type="button" title="New empty file">${icon('filePlus', 16)}<span>New file</span></button>
        <div class="split-primary">
          <button class="btn btn-primary" id="fv-upload" type="button" title="Upload files">${icon('upload', 16)}<span>Upload</span></button>
          <button class="btn btn-primary split-caret" id="fv-upload-menu" type="button" aria-label="More upload options" title="More upload options">${icon('chevronDown', 15)}</button>
        </div>
        <input type="file" id="fv-file-input" multiple hidden>
        <input type="file" id="fv-folder-input" webkitdirectory multiple hidden>
      </div>
    </div>

    <section class="files-card" id="fv-card" aria-label="Folder contents">
      <div class="files-top">
        <nav class="crumbs" id="fv-crumbs" aria-label="Breadcrumb"></nav>
        <div class="files-top-tools">
          <div class="nav-pair">
            <button class="icon-btn" id="fv-back" type="button" title="Back (Alt+Left)" aria-label="Back" disabled>${icon('chevronLeft', 17)}</button>
            <button class="icon-btn" id="fv-forward" type="button" title="Forward (Alt+Right)" aria-label="Forward" disabled>${icon('chevronRight', 17)}</button>
          </div>
          <span class="tool-divider" aria-hidden="true"></span>
          <button class="icon-btn" id="fv-up" type="button" title="Up one level (Backspace)" aria-label="Up one level">${icon('arrowUp', 17)}</button>
          <button class="icon-btn" id="fv-sort" type="button" title="Change sorting" aria-label="Change sorting">${icon('sortAsc', 17)}</button>
          <div class="segmented" role="group" aria-label="View mode">
            <button type="button" data-view="list" title="List view" aria-label="List view">${icon('list', 16)}</button>
            <button type="button" data-view="grid" title="Grid view" aria-label="Grid view">${icon('grid', 16)}</button>
          </div>
          <button class="icon-btn" id="fv-more" type="button" title="More actions" aria-label="More actions">${icon('moreH', 17)}</button>
        </div>
      </div>

      <div class="files-bar">
        <div class="filter-zone">
          <div class="filter-box" id="fv-filter-box">
            ${icon('search', 16)}
            <input type="text" id="fv-filter" placeholder="Filter this folder…  (Enter searches subfolders)" autocomplete="off" spellcheck="false" aria-label="Filter this folder">
            <button class="filter-x" id="fv-filter-clear" type="button" aria-label="Clear filter" title="Clear filter" hidden>${icon('x', 14)}</button>
            <button class="filter-deep" id="fv-deep-btn" type="button" title="Search inside every subfolder" hidden><span>Search subfolders</span><kbd>↵</kbd></button>
            <kbd class="filter-kbd" id="fv-filter-kbd">${mod()} F</kbd>
          </div>
          <div class="search-chip" id="fv-search-chip" hidden>
            <button class="btn btn-ghost btn-xs" id="fv-search-back" type="button">${icon('arrowLeft', 14)}<span>Back to folder</span></button>
            <span class="search-chip-text" id="fv-search-text"></span>
          </div>
        </div>
        <div class="file-actions" id="fv-actions" role="toolbar" aria-label="File actions"></div>
      </div>

      <div class="files-content" id="fv-content" tabindex="-1"></div>
      <div class="files-foot" id="fv-foot"></div>

      <div class="drop-overlay" id="fv-drop" aria-hidden="true">
        <div class="drop-card">
          <span class="drop-ic">${icon('uploadCloud', 30)}</span>
          <strong>Drop to upload</strong>
          <span>Files and folders are copied into this folder</span>
        </div>
      </div>
    </section>
  </div>`;
}

/* ------------------------------------------------------------------ */
/*  Loading & sorting                                                  */
/* ------------------------------------------------------------------ */

async function load(path, { record = true } = {}) {
  if (!st.active) return;
  const my = ++loadToken;
  searchToken++;
  st.path = path;
  st.parent = null;
  st.crumbs = [];
  st.entries = [];
  st.total = 0;
  st.truncated = false;
  st.loading = true;
  st.loadError = null;
  st.errorPath = null;
  st.filter = '';
  st.search = { active: false, query: '', results: [], loading: false, error: null, scanned: 0, truncated: false };
  st.selected.clear();
  st.lastIndex = -1;
  st.visible = [];
  st.entryMap = new Map();
  if (st.refs.filter) st.refs.filter.value = '';
  preview?.close();
  ctx.onPathChange(path);
  renderAll();
  try {
    const data = await api(`/api/fs/list?path=${encodeURIComponent(path)}`);
    if (my !== loadToken || !st.active) return;
    applyListing(data);
    st.loading = false;
    if (record) recordHistory(st.path);
    renderAll();
    ctx.onPathChange(st.path);
  } catch (err) {
    if (my !== loadToken || !st.active) return;
    st.loading = false;
    st.loadError = err.message || 'Could not open this folder.';
    st.errorPath = path;
    renderAll();
  }
}

function recordHistory(path) {
  if (!path) return;
  if (st.historyIndex >= 0 && st.historyStack[st.historyIndex] === path) return;
  st.historyStack = st.historyStack.slice(0, st.historyIndex + 1);
  st.historyStack.push(path);
  if (st.historyStack.length > 80) st.historyStack.shift();
  st.historyIndex = st.historyStack.length - 1;
}

function goHistory(delta) {
  if (st.loading) return;
  const idx = st.historyIndex + delta;
  if (idx < 0 || idx >= st.historyStack.length) return;
  st.historyIndex = idx;
  load(st.historyStack[idx], { record: false });
}

function applyListing(data) {
  st.path = data.path;
  st.parent = data.parent;
  st.crumbs = data.crumbs || [];
  st.entries = data.entries || [];
  st.total = data.total ?? st.entries.length;
  st.truncated = Boolean(data.truncated);
  st.loadError = null;
}

async function refreshList({ select = undefined, keepPreview = false } = {}) {
  if (!st.path || st.loadError) { if (st.path) await load(st.path); return; }
  if (st.search.active) {
    await runSearch(st.search.query, { keepFilter: true });
    applyPendingSelection(select);
    return;
  }
  try {
    const data = await api(`/api/fs/list?path=${encodeURIComponent(st.path)}`);
    if (!st.active) return;
    applyListing(data);
    if (select !== undefined) st.selected = new Set(select.filter((p) => data.entries.some((e) => e.path === p)));
    else st.selected = new Set([...st.selected].filter((p) => data.entries.some((e) => e.path === p)));
    st.lastIndex = -1;
    renderAll();
    if (!keepPreview) { /* preview stays as-is unless caller closed it */ }
  } catch (err) {
    toast(err.message || 'Could not refresh this folder.', { type: 'error', title: 'Refresh failed' });
  }
}

function applyPendingSelection(select) {
  if (!select) return;
  st.selected = new Set(select.filter((p) => st.entryMap.has(p)));
  updateSelectionUI();
}

function sortEntries(list) {
  const { key, dir } = st.sort;
  const mult = dir === 'desc' ? -1 : 1;
  const arr = [...list];
  arr.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    let cmp = 0;
    if (key === 'size') cmp = (a.size || 0) - (b.size || 0);
    else if (key === 'mtime') cmp = (a.mtimeMs || 0) - (b.mtimeMs || 0);
    else if (key === 'type') cmp = naturalCompare(fileTypeLabel(a), fileTypeLabel(b));
    else cmp = naturalCompare(a.name, b.name);
    if (cmp !== 0) return cmp * mult;
    return naturalCompare(a.name, b.name);
  });
  return arr;
}

function sourceEntries() {
  const list = st.search.active ? st.search.results : st.entries;
  return list.filter((e) => st.showHidden || !e.hidden);
}

function visibleEntries() {
  let list = sourceEntries();
  if (!st.search.active) {
    const q = st.filter.trim().toLowerCase();
    if (q) list = list.filter((e) => e.name.toLowerCase().includes(q));
  }
  return sortEntries(list);
}

function displayName(path) {
  if (!path) return 'Files';
  const boot = ctx.boot();
  const disk = (boot.disks || []).find((d) => normPath(d.mount) === normPath(path));
  if (disk) return disk.label;
  if (normPath(path) === normPath(boot.home)) return 'Home';
  const parts = String(path).split(/[\\/]/).filter(Boolean);
  return parts.pop() || path;
}

function relDir(relativePath) {
  if (!relativePath) return '';
  const parts = String(relativePath).split(/[\\/]/).filter(Boolean);
  parts.pop();
  return parts.join(' / ');
}

function findEntry(path) {
  if (!path) return null;
  if (st.entryMap.has(path)) return st.entryMap.get(path);
  return st.entries.find((e) => e.path === path) || (st.search.active ? st.search.results.find((e) => e.path === path) : null) || null;
}

function isCut(path) {
  return Boolean(clipboard && clipboard.mode === 'cut' && clipboard.paths.includes(path));
}

/* ------------------------------------------------------------------ */
/*  Rendering                                                          */
/* ------------------------------------------------------------------ */

function renderAll() {
  if (!st.root) return;
  renderHeaderActions();
  renderCrumbs();
  renderTopControls();
  renderFilterUI();
  renderContent();
  updateSelectionUI();
}

function renderHeaderActions() {
  if (!st.refs) return;
  const off = st.loading || Boolean(st.loadError) || !st.path;
  for (const btn of [st.refs.btnNewFolder, st.refs.btnNewFile, st.refs.btnUpload, st.refs.btnUploadMenu]) {
    if (btn) btn.disabled = off;
  }
}

function renderHeader() {
  if (!st.refs.title) return;
  const r = st.refs;
  r.title.textContent = displayName(st.loadError ? (st.errorPath || st.path) : st.path);
  r.title.title = st.path || '';
  let sub = '';
  if (st.loading) sub = 'Loading folder…';
  else if (st.loadError) sub = 'Folder unavailable';
  else if (st.search.active) {
    if (st.search.loading) sub = `Searching subfolders for “${st.search.query}”…`;
    else if (st.search.error) sub = 'Search failed';
    else {
      const n = sourceEntries().length;
      sub = `${n} result${n === 1 ? '' : 's'} for “${st.search.query}” · scanned ${st.search.scanned.toLocaleString()} items`;
      if (st.search.truncated) sub += ' · showing the first matches';
    }
  } else {
    const base = sourceEntries();
    const folders = base.filter((e) => e.isDir).length;
    const files = base.length - folders;
    const q = st.filter.trim();
    if (q) {
      const shown = st.visible.length;
      sub = `${shown} of ${base.length} item${base.length === 1 ? '' : 's'} match “${q}”`;
    } else if (base.length === 0) {
      sub = st.entries.length ? 'Only hidden items in this folder' : 'This folder is empty';
    } else {
      sub = `${base.length} item${base.length === 1 ? '' : 's'} · ${folders} folder${folders === 1 ? '' : 's'}, ${files} file${files === 1 ? '' : 's'}`;
      if (st.truncated) sub += ` · showing first ${st.entries.length.toLocaleString()}`;
    }
  }
  r.sub.textContent = sub;
}

function renderCrumbs() {
  const el = st.refs.crumbs;
  if (!el) return;
  if (st.loading && !st.crumbs.length) {
    el.innerHTML = `<span class="crumb-loading"><span class="spinner"></span><span>Loading path…</span></span>`;
    return;
  }
  if (st.loadError || !st.crumbs.length) {
    el.innerHTML = `<span class="crumb-plain" title="${escapeHtml(st.path || '')}">${escapeHtml(st.path || '')}</span>`;
    return;
  }
  const parts = [];
  st.crumbs.forEach((c, i) => {
    if (i > 0) parts.push(`<span class="crumb-sep" aria-hidden="true">${icon('chevronRight', 13)}</span>`);
    const isLast = i === st.crumbs.length - 1;
    const ic = i === 0 ? icon('hardDrive', 14) : '';
    parts.push(`<button type="button" class="crumb${isLast ? ' current' : ''}" data-crumb="${escapeHtml(c.path)}" title="${escapeHtml(c.path)}"${isLast ? ' aria-current="page"' : ''}>${ic}<span>${escapeHtml(c.name)}</span></button>`);
  });
  el.innerHTML = parts.join('');
  el.scrollLeft = el.scrollWidth;
}

function renderTopControls() {
  const r = st.refs;
  if (!r.up) return;
  r.back.disabled = st.loading || st.historyIndex <= 0;
  r.forward.disabled = st.loading || st.historyIndex >= st.historyStack.length - 1;
  r.up.disabled = st.loading || !st.parent || Boolean(st.loadError);
  for (const b of r.viewBtns) {
    const on = b.dataset.view === st.view;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  const sortNames = { name: 'Name', mtime: 'Date modified', size: 'Size', type: 'Type' };
  r.sortBtn.innerHTML = icon(st.sort.dir === 'asc' ? 'sortAsc' : 'sortDesc', 17);
  r.sortBtn.title = `Sort: ${sortNames[st.sort.key]} (${st.sort.dir === 'asc' ? 'ascending' : 'descending'})`;
}

function renderFilterUI() {
  const r = st.refs;
  if (!r.filterBox) return;
  const searching = st.search.active;
  r.filterBox.hidden = searching;
  r.searchChip.hidden = !searching;
  if (searching) {
    let txt = '';
    if (st.search.loading) txt = `Searching subfolders for “${st.search.query}”…`;
    else if (st.search.error) txt = st.search.error;
    else {
      txt = `${sourceEntries().length} result${sourceEntries().length === 1 ? '' : 's'} for “${st.search.query}”`;
      if (st.search.truncated) txt += ' · top matches';
    }
    r.searchText.textContent = txt;
    r.searchText.title = txt;
    return;
  }
  const has = Boolean(st.filter);
  r.filterClear.hidden = !has;
  r.filterDeep.hidden = !has;
  r.filterKbd.hidden = has;
  if (r.filter.value !== st.filter) r.filter.value = st.filter;
}

function skeletonHtml() {
  if (st.view === 'grid') {
    const cards = Array.from({ length: 8 }, () => `<div class="sk-card"><div class="sk sk-thumb"></div><div class="sk sk-line w70"></div><div class="sk sk-line w45"></div></div>`).join('');
    return `<div class="sk-grid" aria-label="Loading folder">${cards}</div>`;
  }
  const rows = Array.from({ length: 7 }, (_, i) => `
    <div class="sk-row">
      <div class="sk sk-box"></div>
      <div class="sk sk-box sm"></div>
      <div class="sk sk-line" style="width:${34 + ((i * 13) % 30)}%"></div>
      <div class="sk sk-line w60"></div>
      <div class="sk sk-line w50"></div>
      <div class="sk sk-line w50"></div>
    </div>`).join('');
  return `<div class="sk-table" aria-label="Loading folder">${rows}</div>`;
}

function emptyStateHtml(iconName, title, text, buttons = []) {
  return `
    <div class="empty-state">
      <span class="empty-art">${icon(iconName, 28)}</span>
      <h3>${escapeHtml(title)}</h3>
      <p>${escapeHtml(text)}</p>
      ${buttons.length ? `<div class="empty-actions">${buttons.map((b) => `<button type="button" class="btn ${b.variant === 'primary' ? 'btn-primary' : 'btn-ghost'}" data-empty-action="${b.action}">${b.icon ? icon(b.icon, 15) : ''}<span>${escapeHtml(b.label)}</span></button>`).join('')}</div>` : ''}
    </div>`;
}

function sortIcon(key) {
  if (st.sort.key !== key) return `<span class="th-sort-ic dim">${icon('chevronsUpDown', 13)}</span>`;
  return `<span class="th-sort-ic on">${icon(st.sort.dir === 'asc' ? 'chevronUp' : 'chevronDown', 13)}</span>`;
}

function nameCellHtml(e) {
  const tags = [];
  if (e.isSymlink) tags.push('<span class="mini-tag">link</span>');
  if (e.hidden && st.showHidden) tags.push('<span class="mini-tag">hidden</span>');
  const dir = st.search.active ? relDir(e.relativePath) : '';
  return `
    <span class="ficon" data-kind="${escapeHtml(e.kind)}">${icon(fileKindIcon(e.kind), 18)}</span>
    <span class="name-text">
      <span class="fname-line"><span class="fname" title="${escapeHtml(e.name)}">${escapeHtml(e.name)}</span>${tags.join('')}</span>
      ${dir ? `<span class="fpath-sub" title="${escapeHtml(e.relativePath)}">in ${escapeHtml(dir)}</span>` : ''}
    </span>`;
}

function tableHtml(list) {
  const rows = list.map((e) => {
    const cut = isCut(e.path) ? ' is-cut' : '';
    return `
      <tr class="file-row${cut}" data-path="${escapeHtml(e.path)}" draggable="true" aria-selected="false">
        <td class="col-check"><input type="checkbox" class="row-check" data-check aria-label="Select ${escapeHtml(e.name)}"></td>
        <td class="col-name"><div class="name-cell">${nameCellHtml(e)}</div></td>
        <td class="col-type">${escapeHtml(fileTypeLabel(e))}</td>
        <td class="col-size">${e.isDir ? '—' : fmtBytes(e.size)}</td>
        <td class="col-mod" title="${escapeHtml(fmtDate(e.mtimeMs))}">${escapeHtml(fmtRelative(e.mtimeMs))}</td>
        <td class="col-act"><button type="button" class="row-more icon-btn" data-menu title="Actions for ${escapeHtml(e.name)}" aria-label="Actions for ${escapeHtml(e.name)}">${icon('moreH', 16)}</button></td>
      </tr>`;
  }).join('');
  return `
    <table class="file-table" role="grid" aria-label="Files">
      <thead>
        <tr>
          <th class="col-check"><input type="checkbox" class="row-check" id="fv-check-all" aria-label="Select all visible items"></th>
          <th class="col-name"><button type="button" class="th-sort" data-sort="name">Name ${sortIcon('name')}</button></th>
          <th class="col-type"><button type="button" class="th-sort" data-sort="type">Type ${sortIcon('type')}</button></th>
          <th class="col-size"><button type="button" class="th-sort align-r" data-sort="size">Size ${sortIcon('size')}</button></th>
          <th class="col-mod"><button type="button" class="th-sort" data-sort="mtime">Modified ${sortIcon('mtime')}</button></th>
          <th class="col-act"><span class="sr-only">Actions</span></th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function gridHtml(list) {
  const cards = list.map((e) => {
    const cut = isCut(e.path) ? ' is-cut' : '';
    const thumb = e.thumb
      ? `<img src="${rawUrl(e.path)}" alt="" loading="lazy" draggable="false" data-thumb-kind="${escapeHtml(e.kind)}">`
      : `<span class="ficon big" data-kind="${escapeHtml(e.kind)}">${icon(fileKindIcon(e.kind), 36)}</span>`;
    const dir = st.search.active ? relDir(e.relativePath) : '';
    const tags = e.isSymlink ? '<span class="mini-tag">link</span>' : '';
    return `
      <div class="file-card${cut}" data-path="${escapeHtml(e.path)}" draggable="true" tabindex="-1" aria-selected="false">
        <div class="card-tools">
          <input type="checkbox" class="row-check card-check" data-check aria-label="Select ${escapeHtml(e.name)}">
          <button type="button" class="card-more icon-btn" data-menu title="Actions for ${escapeHtml(e.name)}" aria-label="Actions for ${escapeHtml(e.name)}">${icon('moreH', 16)}</button>
        </div>
        <div class="card-thumb" data-kind="${escapeHtml(e.kind)}">${thumb}</div>
        <div class="card-name" title="${escapeHtml(e.name)}">${escapeHtml(e.name)}${tags}</div>
        <div class="card-meta">${e.isDir ? 'Folder' : fmtBytes(e.size)} · ${escapeHtml(fmtRelative(e.mtimeMs))}</div>
        ${dir ? `<div class="card-path" title="${escapeHtml(e.relativePath)}">${escapeHtml(dir)}</div>` : ''}
      </div>`;
  }).join('');
  return `<div class="file-grid" role="listbox" aria-label="Files" aria-multiselectable="true">${cards}</div>`;
}

function renderContent() {
  const content = st.refs.content;
  if (!content) return;
  renderHeader();
  st.visible = (st.loading || st.loadError) ? [] : visibleEntries();
  st.entryMap = new Map(st.visible.map((e) => [e.path, e]));
  // Keep only selections that are still visible.
  for (const p of [...st.selected]) if (!st.entryMap.has(p)) st.selected.delete(p);
  content.classList.toggle('view-grid', st.view === 'grid');
  content.classList.toggle('view-list', st.view === 'list');

  if (st.loading) { content.innerHTML = skeletonHtml(); return; }
  if (st.loadError) {
    content.innerHTML = `
      <div class="empty-state error-state">
        <span class="empty-art danger">${icon('alertCircle', 28)}</span>
        <h3>Can't open this folder</h3>
        <p>${escapeHtml(st.loadError)}</p>
        <div class="empty-actions">
          <button type="button" class="btn btn-ghost" data-empty-action="retry-load">${icon('refresh', 15)}<span>Try again</span></button>
          <button type="button" class="btn btn-primary" data-empty-action="go-home">${icon('home', 15)}<span>Go to Home</span></button>
        </div>
      </div>`;
    return;
  }
  if (st.search.active && st.search.loading) {
    content.innerHTML = skeletonHtml();
    return;
  }
  if (st.search.active && st.search.error) {
    content.innerHTML = emptyStateHtml('alertCircle', 'Search failed', st.search.error, [
      { label: 'Try again', action: 'retry-search', icon: 'refresh' },
      { label: 'Back to folder', action: 'exit-search', icon: 'arrowLeft', variant: 'primary' },
    ]);
    return;
  }
  if (!st.visible.length) {
    if (st.search.active) {
      content.innerHTML = emptyStateHtml('search', `No matches for “${st.search.query}”`, 'Try a different name, or search from another folder.', [
        { label: 'Back to folder', action: 'exit-search', icon: 'arrowLeft', variant: 'primary' },
      ]);
    } else if (st.filter.trim()) {
      content.innerHTML = emptyStateHtml('search', `No items match “${st.filter.trim()}”`, 'Try a shorter filter, or clear it to see everything in this folder.', [
        { label: 'Clear filter', action: 'clear-filter', icon: 'x', variant: 'primary' },
      ]);
    } else if (st.entries.length > 0) {
      content.innerHTML = emptyStateHtml('eyeOff', 'Nothing to show', 'This folder only contains hidden items. Turn on hidden files to see them.', [
        { label: 'Show hidden files', action: 'show-hidden', icon: 'eye', variant: 'primary' },
      ]);
    } else {
      content.innerHTML = emptyStateHtml('folderOpen', 'This folder is empty', 'Drop files here, or use Upload and New folder to add something.', [
        { label: 'Upload files', action: 'upload', icon: 'upload', variant: 'primary' },
        { label: 'New folder', action: 'new-folder', icon: 'folderPlus' },
      ]);
    }
    return;
  }
  content.innerHTML = st.view === 'grid' ? gridHtml(st.visible) : tableHtml(st.visible);
  content.scrollTop = 0;
}

function renderActionsBar() {
  const el = st.refs.actions;
  if (!el) return;
  const n = st.selected.size;
  const off = st.loading || Boolean(st.loadError);
  const defs = [
    { action: 'copy', icon: 'copy', label: 'Copy', key: `${mod()}+C`, disabled: off || n === 0, title: n ? `Copy ${n} selected` : 'Copy selected items' },
    { action: 'cut', icon: 'scissors', label: 'Cut', key: `${mod()}+X`, disabled: off || n === 0, title: n ? `Cut ${n} selected` : 'Cut selected items' },
    { action: 'paste', icon: 'clipboard', label: 'Paste', key: `${mod()}+V`, disabled: off || !clipboard, cls: clipboard ? 'has-clip' : '', badge: clipboard ? clipboard.paths.length : '', title: clipboard ? `Paste ${clipboard.paths.length} ${clipboard.mode === 'cut' ? 'cut' : 'copied'} item(s) here` : 'Nothing to paste' },
    { action: 'rename', icon: 'pencil', label: 'Rename', key: 'F2', disabled: off || n !== 1, title: n === 1 ? 'Rename selected item' : 'Select one item to rename' },
    { action: 'download', icon: 'download', label: 'Download', key: '', disabled: off || n === 0, title: n ? 'Download selected (folders as ZIP)' : 'Download selected' },
    { action: 'delete', icon: 'trash', label: 'Delete', key: 'Del', disabled: off || n === 0, cls: 'danger', title: n ? 'Move selected to Trash' : 'Move selected items to Trash' },
  ];
  el.innerHTML = defs.map((d) => `
    <button type="button" class="act-btn ${d.cls || ''}" data-action="${d.action}" ${d.disabled ? 'disabled' : ''} title="${escapeHtml(d.title)}${d.key ? ` (${d.key})` : ''}" aria-label="${escapeHtml(d.label)}">
      ${icon(d.icon, 16)}<span class="act-label">${d.label}</span>${d.badge ? `<span class="act-badge">${d.badge}</span>` : ''}
    </button>`).join('');
}

function updateSelectionUI() {
  const r = st.refs;
  if (!r.content) return;
  const sel = st.selected;
  for (const el of r.content.querySelectorAll('[data-path]')) {
    const on = sel.has(el.dataset.path);
    el.classList.toggle('selected', on);
    el.setAttribute('aria-selected', on ? 'true' : 'false');
    const cb = el.querySelector('[data-check]');
    if (cb) cb.checked = on;
  }
  const all = r.content.querySelector('#fv-check-all');
  if (all) {
    all.checked = st.visible.length > 0 && sel.size === st.visible.length;
    all.indeterminate = sel.size > 0 && sel.size < st.visible.length;
    all.disabled = st.visible.length === 0;
  }
  renderActionsBar();
  renderFoot();
}

function renderFoot() {
  const el = st.refs.foot;
  if (!el) return;
  let left;
  if (st.loading) left = 'Reading folder…';
  else if (st.loadError) left = 'Folder unavailable';
  else if (st.search.active) {
    left = st.search.loading ? 'Searching subfolders…' : `${st.visible.length} result${st.visible.length === 1 ? '' : 's'} · searched ${st.search.scanned.toLocaleString()} items`;
    if (st.truncated && !st.search.active) left += ` · first ${st.entries.length.toLocaleString()} shown`;
  } else {
    const base = sourceEntries();
    if (st.filter.trim()) left = `${st.visible.length} of ${base.length} item${base.length === 1 ? '' : 's'} shown`;
    else left = `${base.length} item${base.length === 1 ? '' : 's'}`;
    if (st.truncated) left += ` · first ${st.entries.length.toLocaleString()} shown`;
  }
  let right = '';
  if (st.selected.size) {
    const items = [...st.selected].map((p) => st.entryMap.get(p)).filter(Boolean);
    const folders = items.filter((e) => e.isDir).length;
    const files = items.length - folders;
    const bytes = items.reduce((n, e) => n + (e.isDir ? 0 : e.size || 0), 0);
    const parts = [];
    if (folders) parts.push(`${folders} folder${folders === 1 ? '' : 's'}`);
    if (files) parts.push(`${files} file${files === 1 ? '' : 's'}${bytes ? `, ${fmtBytes(bytes)}` : ''}`);
    right = `${st.selected.size} selected${parts.length ? ` · ${parts.join(', ')}` : ''}`;
  } else if (clipboard) {
    right = `${clipboard.paths.length} item${clipboard.paths.length === 1 ? '' : 's'} ${clipboard.mode === 'cut' ? 'cut' : 'copied'} — ready to paste`;
  } else {
    const disks = ctx.boot().disks || [];
    const disk = [...disks].sort((a, b) => b.mount.length - a.mount.length).find((d) => normPath(st.path || '').startsWith(normPath(d.mount)));
    if (disk) right = `${fmtBytes(disk.free)} free of ${fmtBytes(disk.total)} on ${disk.id}`;
  }
  el.innerHTML = `<span class="foot-left">${escapeHtml(left)}</span><span class="foot-right">${escapeHtml(right)}</span>`;
}

/* ------------------------------------------------------------------ */
/*  Shell event wiring                                                 */
/* ------------------------------------------------------------------ */

function bindShellEvents() {
  const r = st.refs;
  const root = st.root;

  r.btnNewFolder.addEventListener('click', () => newFolder());
  r.btnNewFile.addEventListener('click', () => newFile());
  r.btnUpload.addEventListener('click', () => r.fileInput.click());
  r.btnUploadMenu.addEventListener('click', (e) => {
    e.stopPropagation();
    const rect = r.btnUploadMenu.getBoundingClientRect();
    openMenu(rect.left - 120, rect.bottom + 6, [
      { label: 'Upload files…', icon: 'upload', onClick: () => r.fileInput.click() },
      { label: 'Upload folder…', icon: 'uploadCloud', onClick: () => r.folderInput.click() },
    ]);
  });
  r.fileInput.addEventListener('change', () => handleFileInput(r.fileInput, false));
  r.folderInput.addEventListener('change', () => handleFileInput(r.folderInput, true));

  r.crumbs.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-crumb]');
    if (!btn) return;
    const p = btn.dataset.crumb;
    if (p === st.path) return;
    ctx.navigate(p);
  });
  r.back.addEventListener('click', () => goHistory(-1));
  r.forward.addEventListener('click', () => goHistory(1));
  r.up.addEventListener('click', () => { if (st.parent) ctx.navigate(st.parent); });
  r.sortBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const rect = r.sortBtn.getBoundingClientRect();
    openSortMenu(rect.left - 40, rect.bottom + 6);
  });
  for (const b of r.viewBtns) b.addEventListener('click', () => setView(b.dataset.view));
  r.moreBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const rect = r.moreBtn.getBoundingClientRect();
    openMoreMenu(rect.right - 220, rect.bottom + 6);
  });

  r.filter.addEventListener('input', onFilterInput);
  r.filter.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (st.filter.trim()) runSearch(st.filter.trim());
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (st.filter) clearFilter(true); else r.filter.blur();
    }
  });
  r.filterClear.addEventListener('click', () => clearFilter(true));
  r.filterDeep.addEventListener('click', () => { if (st.filter.trim()) runSearch(st.filter.trim()); });
  r.searchBack.addEventListener('click', () => exitSearch(true));
  r.actions.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (btn && !btn.disabled) handleAction(btn.dataset.action);
  });

  const content = r.content;
  content.addEventListener('click', onContentClick);
  content.addEventListener('dblclick', onContentDblClick);
  content.addEventListener('contextmenu', onContentContextMenu);
  content.addEventListener('error', (e) => {
    const img = e.target;
    if (img instanceof HTMLImageElement && img.closest('.card-thumb')) {
      const wrap = img.closest('.card-thumb');
      const kind = img.dataset.thumbKind || 'image';
      wrap.innerHTML = `<span class="ficon big" data-kind="${escapeHtml(kind)}">${icon(fileKindIcon(kind), 36)}</span>`;
    }
  }, true);

  content.addEventListener('dragstart', onContentDragStart);
  content.addEventListener('dragend', onContentDragEnd);
  content.addEventListener('dragover', onContentDragOver);
  content.addEventListener('dragleave', (e) => {
    const itemEl = e.target.closest?.('[data-path]');
    if (itemEl && !itemEl.contains(e.relatedTarget)) itemEl.classList.remove('drag-over');
  });
  content.addEventListener('drop', onContentDrop);

  // External file drops anywhere on the card upload into the current folder.
  r.card.addEventListener('dragenter', (e) => {
    if (!hasFileDrag(e) || draggedPaths) return;
    e.preventDefault();
    r.card.classList.add('is-dropping');
  });
  r.card.addEventListener('dragover', (e) => {
    if (!hasFileDrag(e) || draggedPaths) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  r.card.addEventListener('dragleave', (e) => {
    if (!hasFileDrag(e) || draggedPaths) return;
    if (!r.card.contains(e.relatedTarget)) r.card.classList.remove('is-dropping');
  });
  r.card.addEventListener('drop', async (e) => {
    if (!hasFileDrag(e) || draggedPaths) return;
    e.preventDefault();
    r.card.classList.remove('is-dropping');
    if (st.loading || st.loadError) {
      toast('Wait for this folder to finish loading before dropping files.', { type: 'warning' });
      return;
    }
    const items = await collectDroppedFiles(e.dataTransfer);
    if (items.length) uploadFiles(items);
  });

  root.addEventListener('contextmenu', (e) => {
    if (e.target.closest('#fv-content, .files-top, .files-bar, .files-foot')) return;
    e.preventDefault();
  });
}

function setView(view) {
  if (view !== 'list' && view !== 'grid') return;
  if (st.view === view) return;
  st.view = view;
  writePref('atlas.view', view);
  renderAll();
}

function toggleShowHidden(force) {
  st.showHidden = typeof force === 'boolean' ? force : !st.showHidden;
  writePref('atlas.showHidden', st.showHidden ? '1' : '0');
  renderAll();
}

/* ------------------------------------------------------------------ */
/*  Filtering and subfolder search                                     */
/* ------------------------------------------------------------------ */

function focusFilter(selectAll = false) {
  if (!st.refs.filter) return;
  if (st.search.active) exitSearch(false);
  st.refs.filter.focus();
  if (selectAll) st.refs.filter.select();
}

function onFilterInput() {
  st.filter = st.refs.filter.value;
  renderFilterUI();
  if (filterDebounce) clearTimeout(filterDebounce);
  filterDebounce = setTimeout(() => {
    filterDebounce = null;
    if (!st.active || st.search.active) return;
    renderContent();
    updateSelectionUI();
  }, 60);
}

function applyFilterNow() {
  if (filterDebounce) { clearTimeout(filterDebounce); filterDebounce = null; }
  renderContent();
  updateSelectionUI();
}

function clearFilter(focus = true) {
  st.filter = '';
  if (st.refs.filter) st.refs.filter.value = '';
  renderFilterUI();
  applyFilterNow();
  if (focus) st.refs.filter?.focus();
}

async function runSearch(query, { select = undefined, fromRefresh = false } = {}) {
  const q = String(query || '').trim();
  if (!q) { exitSearch(); return; }
  if (st.loading || st.loadError) return;
  const my = ++searchToken;
  const wasActive = st.search.active;
  if (!wasActive) preview?.close();
  if (filterDebounce) { clearTimeout(filterDebounce); filterDebounce = null; }
  st.search = {
    active: true, query: q,
    results: wasActive && st.search.query === q ? st.search.results : [],
    loading: true, error: null, scanned: 0, truncated: false,
  };
  st.selected.clear();
  st.lastIndex = -1;
  closeMenu();
  renderAll();
  try {
    const data = await api(`/api/fs/search?path=${encodeURIComponent(st.path)}&q=${encodeURIComponent(q)}&limit=200`);
    if (my !== searchToken || !st.active) return;
    st.search = {
      active: true, query: q, results: data.results || [], loading: false, error: null,
      scanned: data.scanned || 0, truncated: Boolean(data.truncated),
    };
    renderAll();
    if (select) applyPendingSelection(select);
  } catch (err) {
    if (my !== searchToken || !st.active) return;
    st.search = { ...st.search, loading: false, error: err.message || 'Search failed.' };
    renderAll();
  }
}

function exitSearch(focus = false) {
  searchToken++;
  st.search = { active: false, query: '', results: [], loading: false, error: null, scanned: 0, truncated: false };
  st.filter = '';
  if (st.refs.filter) st.refs.filter.value = '';
  st.selected.clear();
  st.lastIndex = -1;
  renderAll();
  if (focus) focusFilter(false);
}

/* ------------------------------------------------------------------ */
/*  Selection                                                          */
/* ------------------------------------------------------------------ */

function handleItemClick(path, e, isCheckbox, checked) {
  const idx = st.visible.findIndex((x) => x.path === path);
  if (e.shiftKey && st.lastIndex >= 0 && st.lastIndex < st.visible.length) {
    if (!(e.ctrlKey || e.metaKey)) st.selected.clear();
    const [a, b] = st.lastIndex < idx ? [st.lastIndex, idx] : [idx, st.lastIndex];
    for (let i = a; i <= b; i++) st.selected.add(st.visible[i].path);
    st.lastIndex = idx;
  } else if (isCheckbox) {
    if (checked) st.selected.add(path); else st.selected.delete(path);
    st.lastIndex = idx;
  } else if (e.ctrlKey || e.metaKey) {
    if (st.selected.has(path)) st.selected.delete(path); else st.selected.add(path);
    st.lastIndex = idx;
  } else {
    if (!(st.selected.size === 1 && st.selected.has(path))) st.selected = new Set([path]);
    st.lastIndex = idx;
  }
  updateSelectionUI();
}

function selectAllVisible() {
  if (st.loading || st.loadError || !st.visible.length) return;
  const all = st.visible.every((e) => st.selected.has(e.path));
  if (all) st.selected.clear(); else st.selected = new Set(st.visible.map((e) => e.path));
  st.lastIndex = st.visible.length - 1;
  updateSelectionUI();
}

function clearSelection() {
  if (!st.selected.size) return;
  st.selected.clear();
  st.lastIndex = -1;
  updateSelectionUI();
}

function onContentClick(e) {
  const emptyAct = e.target.closest('[data-empty-action]');
  if (emptyAct) { handleEmptyAction(emptyAct.dataset.emptyAction); return; }

  const sortBtn = e.target.closest('[data-sort]');
  if (sortBtn) { clickSort(sortBtn.dataset.sort); return; }

  if (e.target.closest('#fv-check-all')) { selectAllVisible(); return; }

  const checkEl = e.target.closest('[data-check]');
  if (checkEl) {
    const itemEl = checkEl.closest('[data-path]');
    if (itemEl) handleItemClick(itemEl.dataset.path, e, true, checkEl.checked);
    return;
  }

  const menuBtn = e.target.closest('[data-menu]');
  if (menuBtn) {
    const itemEl = menuBtn.closest('[data-path]');
    const entry = itemEl ? st.entryMap.get(itemEl.dataset.path) : null;
    if (entry) {
      if (!st.selected.has(entry.path)) {
        st.selected = new Set([entry.path]);
        st.lastIndex = st.visible.findIndex((x) => x.path === entry.path);
        updateSelectionUI();
      }
      const rect = menuBtn.getBoundingClientRect();
      openEntryMenu(entry, rect.left, rect.bottom + 4);
    }
    return;
  }

  const itemEl = e.target.closest('[data-path]');
  if (itemEl) { handleItemClick(itemEl.dataset.path, e, false, false); return; }
  clearSelection();
}

function onContentDblClick(e) {
  if (e.target.closest('[data-check], [data-menu], [data-empty-action], [data-sort], #fv-check-all')) return;
  const itemEl = e.target.closest('[data-path]');
  if (!itemEl) return;
  const entry = st.entryMap.get(itemEl.dataset.path);
  if (entry) openEntry(entry);
}

function onContentContextMenu(e) {
  if (st.loading || st.loadError) return;
  e.preventDefault();
  const itemEl = e.target.closest('[data-path]');
  if (itemEl) {
    const entry = st.entryMap.get(itemEl.dataset.path);
    if (!entry) return;
    if (!(st.selected.size > 1 && st.selected.has(entry.path)) && !(st.selected.size === 1 && st.selected.has(entry.path))) {
      st.selected = new Set([entry.path]);
      st.lastIndex = st.visible.findIndex((x) => x.path === entry.path);
      updateSelectionUI();
    }
    openEntryMenu(entry, e.clientX, e.clientY);
  } else {
    openBackgroundMenu(e.clientX, e.clientY);
  }
}

function handleEmptyAction(action) {
  switch (action) {
    case 'retry-load': load(st.path); break;
    case 'go-home': ctx.navigate(ctx.boot().home); break;
    case 'retry-search': runSearch(st.search.query); break;
    case 'exit-search': exitSearch(true); break;
    case 'clear-filter': clearFilter(true); break;
    case 'show-hidden': toggleShowHidden(true); break;
    case 'upload': st.refs.fileInput?.click(); break;
    case 'new-folder': newFolder(); break;
    default: break;
  }
}

function clickSort(key) {
  if (!['name', 'mtime', 'size', 'type'].includes(key)) return;
  if (st.sort.key === key) st.sort = { ...st.sort, dir: st.sort.dir === 'asc' ? 'desc' : 'asc' };
  else st.sort = { key, dir: key === 'mtime' || key === 'size' ? 'desc' : 'asc' };
  writePref('atlas.sort', JSON.stringify(st.sort));
  renderAll();
}

/* ------------------------------------------------------------------ */
/*  Context menus                                                      */
/* ------------------------------------------------------------------ */

function openSortMenu(x, y) {
  const opts = [['name', 'Name'], ['mtime', 'Date modified'], ['size', 'Size'], ['type', 'Type']];
  const items = [{ header: 'Sort by' }];
  for (const [key, label] of opts) {
    const active = st.sort.key === key;
    items.push({
      label: `${active ? '✓  ' : '    '}${label}`,
      onClick: () => {
        if (st.sort.key === key) st.sort = { ...st.sort, dir: st.sort.dir === 'asc' ? 'desc' : 'asc' };
        else st.sort = { key, dir: key === 'mtime' || key === 'size' ? 'desc' : 'asc' };
        writePref('atlas.sort', JSON.stringify(st.sort));
        renderAll();
      },
    });
  }
  items.push({ separator: true }, { header: 'Order' });
  for (const dir of ['asc', 'desc']) {
    const active = st.sort.dir === dir;
    items.push({
      label: `${active ? '✓  ' : '    '}${dir === 'asc' ? 'Ascending' : 'Descending'}`,
      icon: dir === 'asc' ? 'arrowUp' : 'arrowDown',
      onClick: () => { st.sort = { ...st.sort, dir }; writePref('atlas.sort', JSON.stringify(st.sort)); renderAll(); },
    });
  }
  openMenu(x, y, items);
}

function openMoreMenu(x, y) {
  const n = st.selected.size;
  const off = st.loading || Boolean(st.loadError);
  openMenu(x, y, [
    { label: 'Select all', icon: 'check', shortcut: `${mod()}+A`, disabled: !st.visible.length, onClick: selectAllVisible },
    { label: 'Clear selection', icon: 'x', disabled: n === 0, onClick: clearSelection },
    { separator: true },
    { label: 'New folder', icon: 'folderPlus', shortcut: `${mod()}+Shift+N`, disabled: off, onClick: newFolder },
    { label: 'New empty file', icon: 'filePlus', disabled: off, onClick: newFile },
    { label: 'Upload files…', icon: 'upload', disabled: off, onClick: () => st.refs.fileInput.click() },
    { label: 'Upload folder…', icon: 'uploadCloud', disabled: off, onClick: () => st.refs.folderInput.click() },
    { separator: true },
    { label: `${st.showHidden ? 'Hide' : 'Show'} hidden files`, icon: st.showHidden ? 'eyeOff' : 'eye', onClick: () => toggleShowHidden() },
    { separator: true },
    { label: 'Copy path', icon: 'copy', disabled: n !== 1, onClick: () => { const p = [...st.selected][0]; copyPaths([p]); } },
    { label: 'Properties', icon: 'info', disabled: n !== 1, onClick: () => { const p = [...st.selected][0]; showProperties(p, findEntry(p)); } },
    { label: 'Folder properties', icon: 'info', disabled: off, onClick: () => showProperties(st.path) },
    { separator: true },
    { label: 'Refresh', icon: 'refresh', onClick: () => refreshList() },
  ]);
}

function openEntryMenu(entry, x, y) {
  const n = st.selected.size;
  const single = n === 1 && st.selected.has(entry.path);
  const off = st.loading || Boolean(st.loadError);
  const key = (k) => (k === 'copy' ? `${mod()}+C` : k === 'cut' ? `${mod()}+X` : k === 'download' ? '' : k === 'rename' ? 'F2' : k === 'delete' ? 'Del' : '');
  if (!single && n > 1 && st.selected.has(entry.path)) {
    openMenu(x, y, [
      { header: `${n} items selected` },
      { label: 'Copy', icon: 'copy', shortcut: key('copy'), onClick: copySelection },
      { label: 'Cut', icon: 'scissors', shortcut: key('cut'), onClick: cutSelection },
      { label: 'Download', icon: 'download', onClick: () => downloadPaths([...st.selected]) },
      { separator: true },
      { label: `Delete ${n} items`, icon: 'trash', shortcut: 'Del', danger: true, onClick: () => deleteEntries([...st.selected]) },
      { label: 'Clear selection', icon: 'x', onClick: clearSelection },
    ]);
    return;
  }
  const ext = String(entry.ext || '').toLowerCase();
  const externalLabel = ctx.boot().isWindows ? 'Open in File Explorer' : ctx.boot().platform === 'darwin' ? 'Open in Finder' : 'Open in file manager';
  const items = [
    { header: entry.name },
    { label: entry.isDir ? 'Open' : 'Preview', icon: entry.isDir ? 'folderOpen' : 'eye', shortcut: 'Enter', onClick: () => openEntry(entry) },
  ];
  if (!entry.isDir) items.push({ label: 'Open with default app', icon: 'externalLink', onClick: () => openExternal(entry) });
  else items.push({ label: externalLabel, icon: 'externalLink', onClick: () => openExternal(entry) });
  items.push({ separator: true });
  items.push({ label: entry.isDir ? 'Download as ZIP' : 'Download', icon: 'download', onClick: () => downloadPaths([entry.path]) });
  if (!entry.isDir && ext === '.zip') items.push({ label: 'Extract here', icon: 'packageOpen', onClick: () => extractEntry(entry) });
  items.push(
    { separator: true },
    { label: 'Copy', icon: 'copy', shortcut: key('copy'), onClick: copySelection },
    { label: 'Cut', icon: 'scissors', shortcut: key('cut'), onClick: cutSelection },
    { label: 'Rename', icon: 'pencil', shortcut: 'F2', disabled: off, onClick: () => renameEntry(entry.path, entry) },
    { label: 'Copy path', icon: 'copy', onClick: () => copyPaths([entry.path]) },
    { separator: true },
    { label: 'Properties', icon: 'info', onClick: () => showProperties(entry.path, entry) },
    { separator: true },
    { label: 'Delete', icon: 'trash', shortcut: 'Del', danger: true, onClick: () => deleteEntries([entry.path]) },
  );
  openMenu(x, y, items);
}

function openBackgroundMenu(x, y) {
  const off = st.loading || Boolean(st.loadError);
  openMenu(x, y, [
    { label: 'New folder', icon: 'folderPlus', shortcut: `${mod()}+Shift+N`, disabled: off, onClick: newFolder },
    { label: 'New empty file', icon: 'filePlus', disabled: off, onClick: newFile },
    { label: 'Upload files…', icon: 'upload', disabled: off, onClick: () => st.refs.fileInput.click() },
    { label: 'Upload folder…', icon: 'uploadCloud', disabled: off, onClick: () => st.refs.folderInput.click() },
    { separator: true },
    { label: 'Paste', icon: 'clipboard', shortcut: `${mod()}+V`, disabled: !clipboard || off, onClick: pasteClipboard },
    { label: 'Select all', icon: 'check', shortcut: `${mod()}+A`, disabled: !st.visible.length || off, onClick: selectAllVisible },
    { label: 'Refresh', icon: 'refresh', onClick: () => refreshList() },
    { separator: true },
    { label: 'Folder properties', icon: 'info', disabled: off, onClick: () => showProperties(st.path) },
  ]);
}

/* ------------------------------------------------------------------ */
/*  Core file actions                                                  */
/* ------------------------------------------------------------------ */

function handleAction(action) {
  switch (action) {
    case 'copy': copySelection(); break;
    case 'cut': cutSelection(); break;
    case 'paste': pasteClipboard(); break;
    case 'rename': {
      const paths = [...st.selected];
      if (paths.length === 1) renameEntry(paths[0], findEntry(paths[0]));
      break;
    }
    case 'download': downloadPaths([...st.selected]); break;
    case 'delete': deleteEntries([...st.selected]); break;
    default: break;
  }
}

function openEntry(entry) {
  if (!entry) return;
  if (entry.isDir) ctx.navigate(entry.path);
  else preview.open(entry);
}

function openExternal(entry) {
  api('/api/fs/open', { method: 'POST', body: { path: entry.path } }).catch((err) => {
    toast(err.message || 'Could not open this item.', { type: 'error', title: 'Open failed' });
  });
}

function applyCutStyles() {
  if (!st.refs.content) return;
  for (const el of st.refs.content.querySelectorAll('[data-path]')) el.classList.toggle('is-cut', isCut(el.dataset.path));
}

function copySelection() {
  if (!st.selected.size) return;
  const paths = [...st.selected];
  clipboard = { mode: 'copy', paths };
  applyCutStyles();
  updateSelectionUI();
  toast(`Copied ${paths.length} item${paths.length === 1 ? '' : 's'} to the clipboard`, { type: 'success', duration: 2400 });
}

function cutSelection() {
  if (!st.selected.size) return;
  const paths = [...st.selected];
  clipboard = { mode: 'cut', paths };
  applyCutStyles();
  updateSelectionUI();
  toast(`Cut ${paths.length} item${paths.length === 1 ? '' : 's'} — open a folder and paste`, { type: 'info', duration: 2600 });
}

async function pasteClipboard() {
  if (!clipboard || st.loading || st.loadError) return;
  const clip = { mode: clipboard.mode, paths: [...clipboard.paths] };
  const mode = clip.mode === 'cut' ? 'move' : 'copy';
  try {
    const res = await api('/api/fs/transfer', { method: 'POST', body: { sources: clip.paths, destDir: st.path, mode } });
    const done = res.done || [];
    const errors = res.errors || [];
    if (done.length) {
      toast(mode === 'move'
        ? `Moved ${done.length} item${done.length === 1 ? '' : 's'} into “${displayName(st.path)}”`
        : `Pasted ${done.length} item${done.length === 1 ? '' : 's'} into “${displayName(st.path)}”`, { type: 'success', duration: 3200 });
    }
    if (errors.length) {
      toast(`${errors.length} item${errors.length === 1 ? '' : 's'} could not be pasted: ${errors[0].error}`, { type: 'error', title: 'Paste incomplete', duration: 6000 });
    }
    if (clip.mode === 'cut') {
      clipboard = errors.length ? { mode: 'cut', paths: errors.map((e) => e.path) } : null;
      if (clipboard && clipboard.paths.length === 0) clipboard = null;
    }
    applyCutStyles();
    await refreshList();
  } catch (err) {
    toast(err.message || 'Could not paste these items.', { type: 'error', title: 'Paste failed' });
  }
}

async function doMoveToFolder(sources, destDir) {
  if (!sources.length) return;
  try {
    const res = await api('/api/fs/transfer', { method: 'POST', body: { sources, destDir, mode: 'move' } });
    const done = res.done || [];
    const errors = res.errors || [];
    if (done.length) toast(`Moved ${done.length} item${done.length === 1 ? '' : 's'} into “${displayName(destDir)}”`, { type: 'success', duration: 3000 });
    if (errors.length) toast(`${errors.length} item${errors.length === 1 ? '' : 's'} could not be moved: ${errors[0].error}`, { type: 'error', title: 'Move incomplete', duration: 6000 });
    if (clipboard?.mode === 'cut') {
      const moved = new Set(done.flatMap((d) => [d.from, d.to]).map(normPath));
      const rest = clipboard.paths.filter((p) => !moved.has(normPath(p)) && !done.some((d) => normPath(d.from) === normPath(p)));
      clipboard = rest.length ? { mode: 'cut', paths: rest } : null;
    }
    await refreshList();
  } catch (err) {
    toast(err.message || 'Could not move these items.', { type: 'error', title: 'Move failed' });
  }
}

function downloadPaths(paths) {
  if (!paths.length) return;
  if (paths.length > 1) toast(`Starting ${paths.length} downloads…`, { type: 'info', duration: 2400 });
  paths.forEach((p, i) => {
    setTimeout(() => {
      const a = document.createElement('a');
      a.href = downloadUrl(p);
      a.download = '';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }, i * 320);
  });
}

function copyPaths(paths) {
  copyText(paths.join('\n'))
    .then(() => toast(paths.length === 1 ? 'Path copied to clipboard' : `${paths.length} paths copied to clipboard`, { type: 'success', duration: 2200 }))
    .catch(() => toast('Could not copy to the clipboard.', { type: 'error' }));
}

async function renameEntry(path, entry) {
  if (!entry) { toast('That item is no longer here.', { type: 'error' }); return; }
  if (st.loading || st.loadError) return;
  const oldPath = entry.path;
  let newPath = null;
  const inputName = await promptDialog({
    title: 'Rename',
    message: `Choose a new name for this ${entry.isDir ? 'folder' : 'file'}.`,
    label: 'New name',
    value: entry.name,
    confirmLabel: 'Rename',
    iconName: 'pencil',
    selectStem: !entry.isDir,
    onSubmit: async (v) => {
      if (v === entry.name) return;
      const r = await api('/api/fs/rename', { method: 'POST', body: { path: oldPath, name: v } });
      newPath = r.path;
    },
  });
  if (inputName === null) return;
  if (!newPath) return; // unchanged
  if (clipboard) {
    let changed = false;
    const paths = clipboard.paths.map((p) => {
      if (normPath(p) === normPath(oldPath)) { changed = true; return newPath; }
      return p;
    });
    if (changed) clipboard = { ...clipboard, paths };
  }
  const wasPreviewing = preview?.isOpen() && normPath(preview.getPath() || '') === normPath(oldPath);
  if (wasPreviewing) preview.close();
  toast(`Renamed to “${baseName(newPath)}”`, { type: 'success', duration: 2600 });
  await refreshList({ select: [newPath] });
  if (wasPreviewing) {
    const fresh = findEntry(newPath);
    if (fresh) preview.open(fresh);
  }
}

async function deleteEntries(paths) {
  if (!paths.length || st.loading || st.loadError) return;
  const entries = paths.map((p) => findEntry(p)).filter(Boolean);
  const single = paths.length === 1;
  const label = single ? (entries[0]?.name || baseName(paths[0])) : '';
  const title = single ? 'Move to Trash?' : `Move ${paths.length} items to Trash?`;
  const message = single
    ? `“${label}” will be moved to Trash. You can restore it from Trash at any time.`
    : `These ${paths.length} items will be moved to Trash. You can restore them from Trash at any time.`;
  let done = [];
  let errors = [];
  const confirmed = await confirmDialog({
    title,
    message,
    confirmLabel: single ? 'Move to Trash' : `Move ${paths.length} items to Trash`,
    danger: true,
    iconName: 'trash',
    onConfirm: async () => {
      const res = await api('/api/fs/delete', { method: 'POST', body: { paths } });
      done = res.done || [];
      errors = res.errors || [];
      if (!done.length && errors.length) throw new Error(errors[0].error || 'Could not delete this item.');
    },
  });
  if (!confirmed) return;
  if (done.length) {
    ctx.adjustTrashCount(done.length);
    toast(`Moved ${done.length} item${done.length === 1 ? '' : 's'} to Trash`, { type: 'success', duration: 3200 });
    const doneIds = new Set(done.map((m) => normPath(m.originalPath)));
    if (clipboard) {
      const rest = clipboard.paths.filter((p) => !doneIds.has(normPath(p)));
      clipboard = rest.length ? { ...clipboard, paths: rest } : null;
    }
    if (preview?.isOpen() && doneIds.has(normPath(preview.getPath() || ''))) preview.close();
  }
  if (errors.length) {
    toast(`${errors.length} item${errors.length === 1 ? '' : 's'} could not be removed: ${errors[0].error}`, { type: 'error', title: 'Some items were kept', duration: 6000 });
  }
  // Remove successfully deleted paths from selection before refreshing.
  const remainingSel = new Set([...st.selected].filter((p) => !done.some((m) => normPath(m.originalPath) === normPath(p))));
  st.selected = remainingSel;
  await refreshList();
}

async function extractEntry(entry) {
  const t = toast(`Extracting “${entry.name}”…`, { type: 'progress', progress: true, title: 'Extracting archive', duration: Infinity });
  t.update({ progress: 45 });
  try {
    const res = await api('/api/fs/extract', { method: 'POST', body: { path: entry.path } });
    t.dismiss();
    toast(`Extracted ${res.files} file${res.files === 1 ? '' : 's'} into “${res.folderName}”`, { type: 'success', duration: 4200 });
    await refreshList({ select: [res.destPath] });
  } catch (err) {
    t.dismiss();
    toast(err.message || 'Could not extract this archive.', { type: 'error', title: 'Extraction failed', duration: 6000 });
  }
}

function baseName(p) {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.pop() || String(p || '');
}

/* ------------------------------------------------------------------ */
/*  Dialogs: new, properties                                           */
/* ------------------------------------------------------------------ */

async function newFolder() { await createEntryInteractive('folder'); }
async function newFile() { await createEntryInteractive('file'); }

async function createEntryInteractive(type) {
  if (st.loading || st.loadError || !st.path) return;
  const isFolder = type === 'folder';
  let created = null;
  const value = await promptDialog({
    title: isFolder ? 'New folder' : 'New file',
    message: isFolder
      ? `Create a folder inside “${displayName(st.path)}”.`
      : `Create an empty file inside “${displayName(st.path)}”.`,
    label: isFolder ? 'Folder name' : 'File name',
    value: isFolder ? '' : 'untitled.txt',
    placeholder: isFolder ? 'e.g. Project assets' : 'e.g. notes.txt',
    confirmLabel: isFolder ? 'Create folder' : 'Create file',
    iconName: isFolder ? 'folderPlus' : 'filePlus',
    selectStem: !isFolder,
    onSubmit: async (v) => {
      const r = await api('/api/fs/create', { method: 'POST', body: { path: st.path, name: v, type } });
      created = r;
    },
  });
  if (!value || !created) return;
  toast(`${isFolder ? 'Folder' : 'File'} “${created.name}” created`, { type: 'success', duration: 2600 });
  if (st.search.active) {
    searchToken++;
    st.search = { active: false, query: '', results: [], loading: false, error: null, scanned: 0, truncated: false };
  }
  if (st.filter) { st.filter = ''; if (st.refs.filter) st.refs.filter.value = ''; }
  if (filterDebounce) { clearTimeout(filterDebounce); filterDebounce = null; }
  await refreshList({ select: [created.path] });
}

function propertiesHtml(s) {
  const rows = [];
  const add = (k, v, mono = false) => rows.push(`<div class="prop-row"><dt>${escapeHtml(k)}</dt><dd${mono ? ' class="mono"' : ''}>${v}</dd></div>`);
  add('Type', escapeHtml(fileTypeLabel({ ...s, ext: s.ext })) + (s.isSymlink ? ' <span class="mini-tag">symlink</span>' : ''));
  if (s.isDir && s.usage) {
    const u = s.usage;
    add('Contents', `${u.files.toLocaleString()} file${u.files === 1 ? '' : 's'}, ${u.folders.toLocaleString()} folder${u.folders === 1 ? '' : 's'}${u.truncated ? ' <span class="muted">(partial)</span>' : ''}`);
    add('Size', `${fmtBytes(u.bytes)}${u.truncated ? ' <span class="muted">(scanned quickly)</span>' : ''}`);
  } else {
    add('Size', `${fmtBytes(s.size)}${s.size > 0 ? ` <span class="muted">(${Number(s.size).toLocaleString()} bytes)</span>` : ''}`);
  }
  add('Created', escapeHtml(fmtDate(s.birthtimeMs)));
  add('Modified', escapeHtml(fmtDate(s.mtimeMs)));
  add('Accessed', escapeHtml(fmtDate(s.atimeMs)));
  if (s.permissions) add('Permissions', `<code>${escapeHtml(s.permissions)}</code> · ${s.readonly ? 'Read-only' : 'Writable'}`);
  if (s.isSymlink) add('Link target', escapeHtml(s.linkTarget || '—'), true);
  return `
    <div class="prop-head">
      <span class="ficon big" data-kind="${escapeHtml(s.kind)}">${icon(fileKindIcon(s.kind), 30)}</span>
      <div class="prop-title"><strong title="${escapeHtml(s.name)}">${escapeHtml(s.name)}</strong><span>${escapeHtml(s.path)}</span></div>
    </div>
    <dl class="prop-list">${rows.join('')}</dl>
    <div class="prop-loc"><span>Location</span><div><code title="${escapeHtml(s.path)}">${escapeHtml(s.path)}</code><button type="button" class="icon-btn mini" data-prop-copy title="Copy full path">${icon('copy', 14)}</button></div></div>`;
}

function showProperties(path, hint = null) {
  const body = document.createElement('div');
  body.className = 'props-body';
  body.innerHTML = `<div class="pv-loading"><span class="spinner lg"></span><span>Reading properties…</span></div>`;
  openModal({
    title: 'Properties', iconName: 'info', size: 'sm', body,
    actions: [
      { label: 'Copy path', icon: 'copy', variant: 'ghost', onClick: () => copyPaths([path]) },
      { label: 'Done', variant: 'primary', onClick: (close) => close() },
    ],
  });
  api(`/api/fs/stat?path=${encodeURIComponent(path)}`).then((s) => {
    if (!document.contains(body)) return;
    body.innerHTML = propertiesHtml(s);
    body.querySelector('[data-prop-copy]')?.addEventListener('click', () => copyPaths([path]));
  }).catch((err) => {
    if (!document.contains(body)) return;
    body.innerHTML = `<div class="modal-error">${icon('alertCircle', 15)}<span></span></div>`;
    body.querySelector('span').textContent = err.message || 'Could not read properties.';
  });
}

/* ------------------------------------------------------------------ */
/*  Drag & drop (internal moves + external uploads)                    */
/* ------------------------------------------------------------------ */

function clientParent(p) {
  const s = String(p || '').replace(/[\\/]+$/, '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  if (i < 0) return '';
  if (i === 0) return '/';
  let parent = s.slice(0, i);
  if (/^[A-Za-z]:$/.test(parent)) parent += '\\';
  return parent;
}

function normInside(child, parent) {
  const c = normPath(child);
  const p = normPath(parent);
  return c === p || c.startsWith(p + '/') || c.startsWith(p + '\\');
}

function validDropTarget(entry) {
  if (!entry || !entry.isDir || !draggedPaths?.length) return false;
  return !draggedPaths.some((src) => {
    if (normInside(src, entry.path)) return true;
    if (normPath(clientParent(src)) === normPath(entry.path)) return true;
    return false;
  });
}

function onContentDragStart(e) {
  if (st.loading || st.loadError) { e.preventDefault(); return; }
  const itemEl = e.target.closest?.('.file-row, .file-card');
  if (!itemEl) return;
  const path = itemEl.dataset.path;
  if (!path) return;
  if (!st.selected.has(path)) {
    st.selected = new Set([path]);
    st.lastIndex = st.visible.findIndex((x) => x.path === path);
    updateSelectionUI();
  }
  draggedPaths = [...st.selected];
  e.dataTransfer.effectAllowed = 'copyMove';
  try {
    e.dataTransfer.setData('application/x-atlas-paths', JSON.stringify(draggedPaths));
    e.dataTransfer.setData('text/plain', draggedPaths.join('\n'));
  } catch { /* ignore */ }
}

function onContentDragEnd() {
  draggedPaths = null;
  if (st.refs.content) for (const el of st.refs.content.querySelectorAll('.drag-over')) el.classList.remove('drag-over');
}

function onContentDragOver(e) {
  if (!draggedPaths?.length) return;
  const target = e.target.closest?.('[data-path]');
  const entry = target ? st.entryMap.get(target.dataset.path) : null;
  const valid = validDropTarget(entry);
  if (st.refs.content) {
    for (const el of st.refs.content.querySelectorAll('.drag-over')) if (el !== target) el.classList.remove('drag-over');
  }
  if (valid) {
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    target.classList.add('drag-over');
  } else if (target) {
    target.classList.remove('drag-over');
  }
}

function onContentDrop(e) {
  if (!draggedPaths?.length) return;
  const paths = [...draggedPaths];
  draggedPaths = null;
  const target = e.target.closest?.('[data-path]');
  const entry = target ? st.entryMap.get(target.dataset.path) : null;
  if (st.refs.content) for (const el of st.refs.content.querySelectorAll('.drag-over')) el.classList.remove('drag-over');
  if (!entry || !entry.isDir) return;
  // Recompute validity after drag state was cleared above.
  draggedPaths = paths;
  const ok = validDropTarget(entry);
  draggedPaths = null;
  if (!ok) return;
  e.preventDefault();
  e.stopPropagation();
  doMoveToFolder(paths, entry.path);
}

function hasFileDrag(e) {
  const types = e.dataTransfer?.types;
  if (!types) return false;
  return Array.from(types).includes('Files');
}

async function collectDroppedFiles(dataTransfer) {
  // webkitGetAsEntry must be called synchronously while the drop event is active.
  const rawItems = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const entries = rawItems.map((it) => (it.kind === 'file' && it.webkitGetAsEntry ? it.webkitGetAsEntry() : null)).filter(Boolean);
  if (!entries.length) {
    return Array.from(dataTransfer.files || []).map((file) => ({ file, relative: '' }));
  }
  const out = [];
  async function walk(entry, prefix) {
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      out.push({ file, relative: prefix + file.name });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) break;
        for (const child of batch) await walk(child, prefix + entry.name + '/');
      }
    }
  }
  for (const en of entries) {
    try { await walk(en, ''); } catch { /* skip unreadable dropped item */ }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/*  Uploads                                                            */
/* ------------------------------------------------------------------ */

let uploading = false;

function handleFileInput(input, folder) {
  const files = Array.from(input.files || []);
  input.value = '';
  if (!files.length) return;
  const items = files.map((file) => ({ file, relative: folder ? (file.webkitRelativePath || '') : '' }));
  uploadFiles(items);
}

function uploadOne(item, destDir, onProgress) {
  return new Promise((resolve, reject) => {
    const file = item.file;
    const xhr = new XMLHttpRequest();
    const params = new URLSearchParams({ path: destDir, name: file.name });
    const rel = item.relative || '';
    if (rel && rel !== file.name) params.set('relative', rel);
    xhr.open('POST', `/api/fs/upload?${params.toString()}`);
    xhr.setRequestHeader('X-Atlas-Client', 'web');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new Error(data?.error || `Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error('Network error while uploading.'));
    xhr.onabort = () => reject(new Error('Upload was cancelled.'));
    xhr.send(file);
  });
}

async function uploadFiles(items) {
  if (!items.length) return;
  if (st.loading || st.loadError || !st.path) {
    toast('Open a folder before uploading.', { type: 'warning' });
    return;
  }
  if (uploading) {
    toast('Please wait for the current upload to finish.', { type: 'info' });
    return;
  }
  uploading = true;
  const destDir = st.path;
  const total = items.length;
  const t = toast(`Uploading ${total} item${total === 1 ? '' : 's'}…`, { type: 'progress', progress: true, title: 'Uploading', duration: Infinity });
  let ok = 0;
  let fail = 0;
  let firstErr = '';
  try {
    for (let i = 0; i < total; i++) {
      const item = items[i];
      const basePct = (i / total) * 100;
      t.update({ title: 'Uploading', message: `${item.file.name} · ${i + 1} of ${total}`, progress: basePct });
      try {
        await uploadOne(item, destDir, (frac) => {
          t.update({
            title: 'Uploading',
            message: `${item.file.name} · ${Math.round(frac * 100)}% · ${i + 1} of ${total}`,
            progress: ((i + frac) / total) * 100,
          });
        });
        ok++;
        t.update({ progress: ((i + 1) / total) * 100 });
      } catch (err) {
        fail++;
        if (!firstErr) firstErr = err.message || 'Upload failed';
      }
    }
  } finally {
    uploading = false;
  }
  t.update({ title: 'Upload complete', message: `${ok} uploaded${fail ? `, ${fail} failed` : ''}`, progress: 100 });
  t.dismiss();
  if (ok) toast(`Uploaded ${ok} item${ok === 1 ? '' : 's'} to “${displayName(destDir)}”`, { type: 'success', duration: 3200 });
  if (fail) toast(`${fail} upload${fail === 1 ? '' : 's'} failed${firstErr ? `: ${firstErr}` : ''}`, { type: 'error', title: 'Upload incomplete', duration: 6500 });
  if (ok && st.active && normPath(st.path) === normPath(destDir)) await refreshList();
}

/* ------------------------------------------------------------------ */
/*  Keyboard shortcuts                                                 */
/* ------------------------------------------------------------------ */

function onKeyDown(e) {
  if (!st.active) return;
  if (document.querySelector('.modal-backdrop, .palette-backdrop.open')) return;
  if (document.querySelector('.ctx-menu')) return; // Let the menu handle its own keys.

  const key = e.key;
  const lower = key.length === 1 ? key.toLowerCase() : key;

  // Folder history shortcuts also work while the filter box has focus.
  if (e.altKey && !e.ctrlKey && !e.metaKey && (key === 'ArrowLeft' || key === 'ArrowRight')) {
    if (!preview?.isOpen() && !st.loading) {
      e.preventDefault();
      goHistory(key === 'ArrowLeft' ? -1 : 1);
    }
    return;
  }

  if (isTypingTarget(e.target)) {
    return;
  }

  if (key === 'Escape') {
    if (preview?.isOpen()) { e.preventDefault(); preview.close(); return; }
    if (st.search.active) { e.preventDefault(); exitSearch(true); return; }
    if (st.selected.size) { e.preventDefault(); clearSelection(); return; }
    if (st.filter) { e.preventDefault(); clearFilter(false); return; }
    return;
  }
  if (preview?.isOpen()) return;
  if (st.loading) return;

  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    if (lower === 'a') { e.preventDefault(); selectAllVisible(); return; }
    if (lower === 'c') { if (st.selected.size) { e.preventDefault(); copySelection(); } return; }
    if (lower === 'x') { if (st.selected.size) { e.preventDefault(); cutSelection(); } return; }
    if (lower === 'v') { if (clipboard) { e.preventDefault(); pasteClipboard(); } return; }
    if (lower === 'f') { e.preventDefault(); focusFilter(true); return; }
    if (e.shiftKey && lower === 'n') { e.preventDefault(); newFolder(); return; }
    return;
  }

  if (key === 'ArrowDown' || key === 'ArrowUp') {
    if (!st.visible.length || st.loadError) return;
    e.preventDefault();
    const cur = st.visible.findIndex((x) => st.selected.has(x.path));
    let targetIdx;
    if (cur === -1) targetIdx = key === 'ArrowDown' ? 0 : st.visible.length - 1;
    else targetIdx = Math.min(st.visible.length - 1, Math.max(0, cur + (key === 'ArrowDown' ? 1 : -1)));
    if (e.shiftKey) {
      if (st.lastIndex < 0 || st.lastIndex >= st.visible.length) st.lastIndex = cur === -1 ? targetIdx : cur;
      const [a, b] = st.lastIndex < targetIdx ? [st.lastIndex, targetIdx] : [targetIdx, st.lastIndex];
      st.selected = new Set(st.visible.slice(a, b + 1).map((x) => x.path));
    } else {
      st.selected = new Set([st.visible[targetIdx].path]);
      st.lastIndex = targetIdx;
    }
    updateSelectionUI();
    const el = Array.from(st.refs.content.querySelectorAll('[data-path]')).find((x) => x.dataset.path === st.visible[targetIdx].path);
    el?.scrollIntoView({ block: 'nearest' });
    return;
  }

  if (key === 'Enter') {
    if (st.selected.size === 1) {
      const entry = findEntry([...st.selected][0]);
      if (entry) { e.preventDefault(); openEntry(entry); }
    }
    return;
  }
  if (key === 'F2') {
    if (st.selected.size === 1) {
      const p = [...st.selected][0];
      e.preventDefault();
      renameEntry(p, findEntry(p));
    }
    return;
  }
  if (key === 'Delete') {
    if (st.selected.size && !st.loadError) { e.preventDefault(); deleteEntries([...st.selected]); }
    return;
  }
  if (key === 'Backspace') {
    if (st.parent && !st.loadError) { e.preventDefault(); ctx.navigate(st.parent); }
  }
}
