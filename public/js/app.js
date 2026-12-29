import { icon } from './icons.js';
import {
  api, fmtBytes, fmtDate, escapeHtml, isTypingTarget, toast, openModal, openInfoDialog, closeAllModals, closeMenu,
} from './ui.js';
import { createFilesController } from './files.js';
import { mountSystem } from './system.js';
import { mountTrash } from './trash.js';

/* ------------------------------------------------------------------ */
/*  App state                                                          */
/* ------------------------------------------------------------------ */

let BOOT = null;
let currentRoute = { name: '', path: null };
let lastFilesPath = '';
let trashCount = 0;
let activeSystem = null;
let activeTrash = null;
let files = null;
let palette = null;
let paletteOpen = false;
let clockTimer = null;

const viewRoot = document.getElementById('view-root');
const bootScreen = document.getElementById('boot-screen');

const $ = (id) => document.getElementById(id);
const modKey = () => (BOOT?.platform === 'darwin' ? '⌘' : 'Ctrl');

function readPref(key, fallback = null) {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function writePref(key, value) {
  try { localStorage.setItem(key, value); } catch { /* storage unavailable */ }
}
function normPath(p) {
  return String(p || '').replace(/[\\/]+$/, '').toLowerCase();
}
function leafName(p) {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.pop() || p || 'Files';
}
function filesHash(path) {
  return `#/files?path=${encodeURIComponent(path)}`;
}

/* ------------------------------------------------------------------ */
/*  Static chrome, theme, clock                                        */
/* ------------------------------------------------------------------ */

function hydrateStaticChrome() {
  for (const el of document.querySelectorAll('[data-static-icon]')) {
    const size = el.closest('#command-trigger') ? 17 : 18;
    el.innerHTML = icon(el.dataset.staticIcon, size);
  }
  $('menu-btn').innerHTML = icon('menu', 20);
  $('sidebar-close').innerHTML = icon('x', 18);
}

function applyTheme(theme, persist = true) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  if (persist) writePref('atlas.theme', next);
  const btn = $('theme-toggle');
  if (btn) {
    const label = next === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
    btn.innerHTML = icon(next === 'dark' ? 'sun' : 'moon', 18);
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', next === 'dark' ? '#070a14' : '#eef1f8');
}

function initTheme() {
  const saved = readPref('atlas.theme');
  let theme = saved === 'light' || saved === 'dark' ? saved : null;
  if (!theme) {
    theme = window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  applyTheme(theme, false);
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next, true);
}

function tickClock() {
  const el = $('clock');
  if (!el) return;
  const now = new Date();
  const time = now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const date = now.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  el.innerHTML = `<span class="clock-time">${escapeHtml(time)}</span><span class="clock-date">${escapeHtml(date)}</span>`;
}

/* ------------------------------------------------------------------ */
/*  Sidebar                                                            */
/* ------------------------------------------------------------------ */

const LINK_ICONS = {
  home: 'home', desktop: 'monitor', documents: 'fileText', downloads: 'download',
  pictures: 'image', music: 'music', videos: 'video',
};

function levelOf(pct) {
  if (pct >= 92) return 'high';
  if (pct >= 78) return 'medium';
  return 'low';
}

function sideLinkHtml({ path, name, iconName, nav = 'files', note = '', title = '' }) {
  const href = nav === 'files' ? filesHash(path) : `#/${nav}`;
  const attrs = nav === 'files'
    ? `data-nav="files" data-side-path="${escapeHtml(path)}"`
    : `data-nav="${escapeHtml(nav)}"`;
  return `
    <a class="side-link" href="${href}" ${attrs} title="${escapeHtml(title || path || name)}">
      <span class="side-ic">${icon(iconName, 18)}</span>
      <span class="side-txt">${escapeHtml(name)}</span>
      ${note ? `<span class="side-note">${escapeHtml(note)}</span>` : ''}
    </a>`;
}

function renderSidebar() {
  const quick = $('quick-links');
  quick.innerHTML = (BOOT.quickLinks || []).map((l) => sideLinkHtml({
    path: l.path,
    name: l.name,
    iconName: LINK_ICONS[l.id] || 'folder',
    title: l.path,
  })).join('');

  const drives = $('side-drives');
  const disks = BOOT.disks || [];
  drives.innerHTML = disks.length
    ? disks.map((d) => sideLinkHtml({
      path: d.mount,
      name: d.label || d.name || d.id,
      iconName: 'hardDrive',
      note: d.total > 0 ? fmtBytes(d.free) : '',
      title: `${d.label || d.path || d.mount} · ${d.total > 0 ? `${fmtBytes(d.free)} free of ${fmtBytes(d.total)}` : d.mount}`,
    })).join('')
    : `<div class="side-empty">${icon('hardDrive', 15)}<span>No drives detected</span></div>`;

  renderStorageCard(disks);
}

function renderStorageCard(disks) {
  const card = $('storage-card');
  if (!card) return;
  const home = BOOT.home || '';
  const disk = disks.length
    ? ([...disks].sort((a, b) => String(b.mount).length - String(a.mount).length)
      .find((d) => normPath(home).startsWith(normPath(d.mount))) || disks[0])
    : null;
  if (!disk || !(disk.total > 0)) {
    card.innerHTML = `
      <div class="storage-head">
        <span class="storage-ic">${icon('hardDrive', 16)}</span>
        <span class="storage-label">Storage</span>
      </div>
      <div class="storage-sub">Storage details are available in the System dashboard.</div>
      <a class="storage-link" href="#/system">Open System ${icon('arrowRight', 13)}</a>`;
    return;
  }
  const pct = Math.max(0, Math.min(100, Number(disk.percent) || 0));
  card.innerHTML = `
    <div class="storage-head">
      <span class="storage-ic">${icon('hardDrive', 16)}</span>
      <span class="storage-label" title="${escapeHtml(disk.label || disk.name)}">${escapeHtml(disk.label || disk.name || 'Storage')}</span>
      <span class="storage-pct">${pct.toFixed(pct % 1 === 0 ? 0 : 1)}%</span>
    </div>
    <div class="meter" data-level="${levelOf(pct)}"><i style="width:${pct}%"></i></div>
    <div class="storage-foot">
      <span>${fmtBytes(disk.free)} free of ${fmtBytes(disk.total)}</span>
      <a class="storage-link" href="#/system" title="Open the System dashboard">Details</a>
    </div>`;
}

function openSidebar() {
  document.body.classList.add('sidebar-open');
  $('sidebar')?.classList.add('open');
  $('sidebar-scrim')?.classList.add('open');
  $('menu-btn')?.setAttribute('aria-expanded', 'true');
}

function closeSidebar() {
  if (!document.body.classList.contains('sidebar-open')) return;
  document.body.classList.remove('sidebar-open');
  $('sidebar')?.classList.remove('open');
  $('sidebar-scrim')?.classList.remove('open');
  $('menu-btn')?.setAttribute('aria-expanded', 'false');
}

function setTrashCount(n) {
  trashCount = Math.max(0, Number(n) || 0);
  const badge = $('trash-badge');
  if (!badge) return;
  badge.hidden = trashCount === 0;
  badge.textContent = trashCount > 99 ? '99+' : String(trashCount);
}

function adjustTrashCount(delta) {
  setTrashCount(trashCount + (Number(delta) || 0));
}

/* ------------------------------------------------------------------ */
/*  Routing                                                            */
/* ------------------------------------------------------------------ */

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  if (!raw) return { name: '', path: null };
  const qi = raw.indexOf('?');
  const head = (qi === -1 ? raw : raw.slice(0, qi)).toLowerCase().replace(/\/+$/, '');
  const params = new URLSearchParams(qi === -1 ? '' : raw.slice(qi + 1));
  if (head === 'files') {
    const p = params.get('path');
    return { name: 'files', path: p || lastFilesPath || BOOT.initialPath };
  }
  if (head === 'system') return { name: 'system', path: null };
  if (head === 'trash') return { name: 'trash', path: null };
  return { name: '', path: null };
}

function cleanupActive() {
  if (files?.isActive()) files.unmount();
  if (activeSystem) { activeSystem.unmount(); activeSystem = null; }
  if (activeTrash) { activeTrash.cleanup(); activeTrash = null; }
  closeMenu();
}

function updateNavActive() {
  const route = currentRoute.name;
  for (const link of document.querySelectorAll('.sidebar .side-link')) {
    const nav = link.dataset.nav;
    let active = false;
    if (nav === 'files') {
      active = route === 'files' && Boolean(link.dataset.sidePath) && normPath(link.dataset.sidePath) === normPath(currentRoute.path);
    } else {
      active = route === nav;
    }
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
  }
}

function updateDocTitle() {
  let title = 'Atlas · Local workspace';
  if (currentRoute.name === 'files') title = `${leafName(currentRoute.path)} · Files — Atlas`;
  else if (currentRoute.name === 'system') title = 'System — Atlas';
  else if (currentRoute.name === 'trash') title = 'Trash — Atlas';
  document.title = title;
}

function handleRoute() {
  if (!BOOT) return;
  if (paletteOpen) closePalette();
  closeSidebar();
  const parsed = parseHash();

  if (!parsed.name) {
    const target = filesHash(lastFilesPath || BOOT.initialPath);
    if (location.hash === target) { handleRoute(); return; }
    try {
      history.replaceState(null, '', target);
    } catch {
      location.hash = target;
      return;
    }
    handleRoute();
    return;
  }

  if (parsed.name === 'files') {
    lastFilesPath = parsed.path;
    if (currentRoute.name === 'files' && files.isActive()) {
      currentRoute = { name: 'files', path: files.currentPath || parsed.path };
      if (parsed.path !== files.currentPath) {
        files.load(parsed.path);
      } else {
        updateNavActive();
        updateDocTitle();
      }
      return;
    }
    cleanupActive();
    currentRoute = { name: 'files', path: parsed.path };
    files.mount(viewRoot, parsed.path);
    updateNavActive();
    updateDocTitle();
    return;
  }

  cleanupActive();
  currentRoute = { name: parsed.name, path: null };
  viewRoot.scrollTop = 0;
  viewRoot.innerHTML = '';
  if (parsed.name === 'system') activeSystem = mountSystem(viewRoot, ctx);
  else if (parsed.name === 'trash') activeTrash = mountTrash(viewRoot, ctx);
  updateNavActive();
  updateDocTitle();
}

function navigate(target) {
  if (!BOOT) return;
  closeSidebar();
  if (typeof target === 'string' && target.startsWith('#/')) {
    if (location.hash === target) handleRoute();
    else location.hash = target;
    return;
  }
  const hash = filesHash(target);
  if (location.hash === hash) {
    if (currentRoute.name === 'files' && files.isActive()) files.refresh();
    else handleRoute();
  } else {
    location.hash = hash;
  }
}

function onPathChange(path) {
  lastFilesPath = path;
  if (currentRoute.name === 'files') {
    currentRoute.path = path;
    const target = filesHash(path);
    if (location.hash !== target) {
      try { history.replaceState(null, '', target); } catch { /* ignore */ }
    }
  }
  updateNavActive();
  updateDocTitle();
}

const ctx = {
  boot: () => BOOT,
  navigate,
  onPathChange,
  setTrashCount,
  adjustTrashCount,
};

/* ------------------------------------------------------------------ */
/*  Command palette                                                    */
/* ------------------------------------------------------------------ */

function buildCommands() {
  const b = BOOT;
  const cmds = [];
  const add = (c) => cmds.push(c);

  add({ group: 'Go to', title: 'System dashboard', sub: 'Live CPU, memory, storage and processes', icon: 'activity', keywords: 'monitor performance task manager processes disks', run: () => navigate('#/system') });
  add({ group: 'Go to', title: 'Trash', sub: trashCount ? `${trashCount} item${trashCount === 1 ? '' : 's'} waiting` : 'Restore or permanently delete items', icon: 'trash', keywords: 'recycle bin deleted restore', run: () => navigate('#/trash') });

  for (const l of b.quickLinks || []) {
    if (l.id === 'home') continue;
    add({ group: 'Places', title: l.name, sub: l.path, icon: LINK_ICONS[l.id] || 'folder', keywords: `folder place ${l.id}`, run: () => navigate(l.path) });
  }
  for (const d of b.disks || []) {
    add({
      group: 'Drives', title: d.label || d.name || d.mount, sub: d.total > 0 ? `${fmtBytes(d.free)} free of ${fmtBytes(d.total)}` : d.mount,
      icon: 'hardDrive', keywords: `drive disk volume ${d.id} ${d.type || ''} ${d.fs || ''} ${d.mount}`, run: () => navigate(d.mount),
    });
  }

  if (currentRoute.name === 'files' && files?.isActive()) {
    const listMode = readPref('atlas.view', 'list') !== 'grid';
    add({ group: 'Actions', title: 'New folder', sub: 'Create a folder in this location', icon: 'folderPlus', shortcut: `${modKey()}+Shift+N`, keywords: 'create directory mkdir', run: () => files.openNewFolder() });
    add({ group: 'Actions', title: 'Upload files', sub: 'Copy files from this computer into this folder', icon: 'upload', keywords: 'import copy add', run: () => files.openUploadPicker() });
    add({ group: 'Actions', title: 'Filter this folder', sub: 'Type to filter — press Enter to search subfolders', icon: 'search', shortcut: `${modKey()}+F`, keywords: 'find search', run: () => files.focusSearch() });
    add({
      group: 'Actions', title: listMode ? 'Switch to grid view' : 'Switch to list view', sub: 'Change how items in this folder are shown',
      icon: listMode ? 'grid' : 'list', keywords: 'layout cards tiles view', run: () => { files.toggleViewMode(); },
    });
    add({
      group: 'Actions', title: 'Toggle hidden files', sub: 'Show or hide dotfiles and system items here',
      icon: 'eye', keywords: 'dotfiles show hide visibility', run: () => { files.toggleHidden(); },
    });
    add({ group: 'Actions', title: 'Refresh folder', sub: 'Reload this folder from disk', icon: 'refresh', keywords: 'reload update', run: () => files.refresh() });
  }

  const dark = document.documentElement.dataset.theme !== 'light';
  add({
    group: 'General', title: dark ? 'Switch to light theme' : 'Switch to dark theme', sub: 'Change Atlas appearance',
    icon: dark ? 'sun' : 'moon', keywords: 'appearance color mode contrast', run: () => toggleTheme(),
  });
  add({ group: 'General', title: 'Keyboard shortcuts', sub: 'See every shortcut Atlas supports', icon: 'keyboard', keywords: 'keys hotkeys help', run: () => openShortcuts() });
  add({ group: 'General', title: 'About Atlas', sub: `Version ${b.version} · runs only on this computer`, icon: 'info', keywords: 'version help privacy', run: () => openAbout() });

  return cmds.map((c) => ({
    ...c,
    search: `${c.title} ${c.sub || ''} ${c.keywords || ''} ${c.group}`.toLowerCase(),
  }));
}

function ensurePalette() {
  if (palette) return palette;
  const backdrop = document.createElement('div');
  backdrop.className = 'palette-backdrop';
  backdrop.innerHTML = `
    <div class="palette" role="dialog" aria-modal="true" aria-label="Command palette">
      <div class="palette-input-row">
        <span class="palette-search-ic">${icon('search', 19)}</span>
        <input id="palette-input" type="text" placeholder="Search places, drives and actions…" autocomplete="off" spellcheck="false"
          role="combobox" aria-expanded="true" aria-controls="palette-list" aria-autocomplete="list" aria-label="Search commands">
        <kbd>Esc</kbd>
      </div>
      <div class="palette-list" id="palette-list" role="listbox" aria-label="Commands"></div>
      <div class="palette-foot">
        <span><kbd>↑</kbd><kbd>↓</kbd> Navigate</span>
        <span><kbd>↵</kbd> Run</span>
        <span><kbd>Esc</kbd> Close</span>
        <span class="palette-foot-brand">${icon('sparkles', 13)} Atlas command bar</span>
      </div>
    </div>`;
  document.body.appendChild(backdrop);
  const input = backdrop.querySelector('#palette-input');
  const list = backdrop.querySelector('#palette-list');

  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) closePalette(); });
  input.addEventListener('input', () => { palette.index = 0; refreshPaletteList(); });
  input.addEventListener('keydown', onPaletteKey);
  list.addEventListener('click', (e) => {
    const item = e.target.closest('[data-pidx]');
    if (item) executePaletteItem(Number(item.dataset.pidx));
  });
  list.addEventListener('mousemove', (e) => {
    const item = e.target.closest('[data-pidx]');
    if (!item) return;
    const idx = Number(item.dataset.pidx);
    if (idx !== palette.index) { palette.index = idx; syncPaletteActive(false); }
  });

  palette = { backdrop, input, list, items: [], filtered: [], index: 0, opener: null };
  return palette;
}

function openPalette() {
  ensurePalette();
  palette.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  palette.items = buildCommands();
  palette.input.value = '';
  palette.index = 0;
  filterPalette();
  paletteOpen = true;
  palette.backdrop.classList.add('open');
  document.body.classList.add('palette-open');
  $('command-trigger')?.setAttribute('aria-expanded', 'true');
  requestAnimationFrame(() => {
    if (!paletteOpen) return;
    palette.input.focus({ preventScroll: true });
    syncPaletteActive(true);
  });
}

function closePalette() {
  if (!paletteOpen || !palette) return;
  paletteOpen = false;
  palette.backdrop.classList.remove('open');
  document.body.classList.remove('palette-open');
  $('command-trigger')?.setAttribute('aria-expanded', 'false');
  const opener = palette.opener;
  palette.opener = null;
  if (opener && document.contains(opener)) {
    try { opener.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
}

function filterPalette() {
  const q = palette.input.value.trim().toLowerCase();
  const tokens = q.split(/\s+/).filter(Boolean);
  palette.filtered = palette.items.filter((cmd) => tokens.every((t) => cmd.search.includes(t)));
  palette.index = Math.min(Math.max(0, palette.index), Math.max(0, palette.filtered.length - 1));
  renderPaletteList();
}

function refreshPaletteList() {
  filterPalette();
}

function renderPaletteList() {
  const list = palette.list;
  if (!palette.filtered.length) {
    const q = palette.input.value.trim();
    list.innerHTML = `
      <div class="palette-empty">
        <span class="palette-empty-ic">${icon('search', 22)}</span>
        <strong>No matches${q ? ` for “${escapeHtml(q)}”` : ''}</strong>
        <span>Try a place like “Downloads”, a drive letter, or an action like “theme”.</span>
      </div>`;
    palette.input.removeAttribute('aria-activedescendant');
    return;
  }
  let html = '';
  let lastGroup = '';
  palette.filtered.forEach((cmd, i) => {
    if (cmd.group !== lastGroup) {
      html += `<div class="palette-group">${escapeHtml(cmd.group)}</div>`;
      lastGroup = cmd.group;
    }
    html += `
      <button type="button" class="palette-item${i === palette.index ? ' active' : ''}" id="palette-opt-${i}" data-pidx="${i}" role="option" aria-selected="${i === palette.index}">
        <span class="palette-ic">${icon(cmd.icon, 17)}</span>
        <span class="palette-text">
          <span class="palette-title">${escapeHtml(cmd.title)}</span>
          ${cmd.sub ? `<span class="palette-sub">${escapeHtml(cmd.sub)}</span>` : ''}
        </span>
        ${cmd.shortcut ? `<kbd class="palette-kbd">${escapeHtml(cmd.shortcut)}</kbd>` : ''}
      </button>`;
  });
  list.innerHTML = html;
  palette.input.setAttribute('aria-activedescendant', `palette-opt-${palette.index}`);
  syncPaletteActive(true);
}

function syncPaletteActive(scroll) {
  const list = palette.list;
  const items = [...list.querySelectorAll('[data-pidx]')];
  items.forEach((el, i) => {
    const on = i === palette.index;
    el.classList.toggle('active', on);
    el.setAttribute('aria-selected', on ? 'true' : 'false');
    if (on && scroll) el.scrollIntoView({ block: 'nearest' });
  });
  if (items.length) palette.input.setAttribute('aria-activedescendant', `palette-opt-${palette.index}`);
}

function onPaletteKey(e) {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePalette(); return; }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const n = palette.filtered.length;
    if (!n) return;
    const delta = e.key === 'ArrowDown' ? 1 : -1;
    palette.index = (palette.index + delta + n) % n;
    syncPaletteActive(true);
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    executePaletteItem(palette.index);
    return;
  }
  if (e.key === 'Tab') e.preventDefault();
}

function executePaletteItem(index) {
  if (!palette) return;
  const cmd = palette.filtered[index];
  if (!cmd) return;
  closePalette();
  try { cmd.run(); } catch (err) { toast(err.message || 'Could not run that command.', { type: 'error' }); }
}

/* ------------------------------------------------------------------ */
/*  Dialogs: shortcuts & about                                         */
/* ------------------------------------------------------------------ */

function openShortcuts() {
  const M = modKey();
  const alt = BOOT?.platform === 'darwin' ? '⌥' : 'Alt';
  const groups = [
    {
      title: 'Files',
      rows: [
        [[`${M}`, 'K'], 'Jump to anything (places, drives, actions)'],
        [[`${M}`, 'F'], 'Filter this folder'],
        [['Enter'], 'Search inside subfolders while filtering; otherwise open selection'],
        [[`${M}`, 'A'], 'Select all visible items'],
        [['↑', '↓'], 'Move selection (hold Shift to extend)'],
        [[`${M}`, 'C'], 'Copy selection'],
        [[`${M}`, 'X'], 'Cut selection'],
        [[`${M}`, 'V'], 'Paste into the current folder'],
        [['F2'], 'Rename the selected item'],
        [['Delete'], 'Move selection to Trash'],
        [['Esc'], 'Close preview, exit search or clear selection'],
      ],
    },
    {
      title: 'Navigation',
      rows: [
        [['Backspace'], 'Go up one folder'],
        [[`${alt}`, '←'], 'Go back in folder history'],
        [[`${alt}`, '→'], 'Go forward in folder history'],
        [['Double-click'], 'Open a folder or preview a file'],
        [['Drag & drop'], 'Move items onto a folder, or drop files from your desktop to upload'],
      ],
    },
    {
      title: 'General',
      rows: [
        [[`${M}`, 'K'], 'Close the command bar when it is open'],
        [['Esc'], 'Dismiss menus, dialogs, preview and navigation'],
        [['Tab'], 'Cycle focus inside dialogs and the command bar'],
      ],
    },
  ];
  const body = document.createElement('div');
  body.className = 'shortcuts-body';
  body.innerHTML = groups.map((g) => `
    <section class="shortcut-group">
      <h3>${escapeHtml(g.title)}</h3>
      ${g.rows.map(([keys, label]) => `
        <div class="shortcut-row">
          <span class="shortcut-keys">${keys.map((k) => `<kbd>${escapeHtml(k)}</kbd>`).join('')}</span>
          <span class="shortcut-desc">${escapeHtml(label)}</span>
        </div>`).join('')}
    </section>`).join('') + `
    <p class="shortcut-note">${icon('info', 14)}<span>Shortcuts are ignored while you are typing in a field — except ${escapeHtml(M)}+K, which always opens the command bar.</span></p>`;
  openInfoDialog({
    title: 'Keyboard shortcuts',
    subtitle: 'Work faster without leaving the keyboard',
    iconName: 'keyboard',
    size: 'md',
    body,
    actions: [{ label: 'Got it', variant: 'primary', onClick: (close) => close() }],
  });
}

function openAbout() {
  const b = BOOT;
  const body = document.createElement('div');
  body.className = 'about-body';
  body.innerHTML = `
    <div class="about-hero">
      <span class="about-logo" aria-hidden="true">
        <svg viewBox="0 0 64 64" width="52" height="52">
          <defs>
            <linearGradient id="aboutGrad" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stop-color="#a5b4fc"/><stop offset="0.55" stop-color="#6366f1"/><stop offset="1" stop-color="#2dd4bf"/>
            </linearGradient>
          </defs>
          <rect width="64" height="64" rx="18" fill="url(#aboutGrad)"/>
          <circle cx="32" cy="32" r="6.5" fill="#fff"/>
          <ellipse cx="32" cy="32" rx="21" ry="9" fill="none" stroke="#fff" stroke-width="3.2" stroke-opacity=".92" transform="rotate(-28 32 32)"/>
          <ellipse cx="32" cy="32" rx="21" ry="9" fill="none" stroke="#fff" stroke-width="3.2" stroke-opacity=".55" transform="rotate(38 32 32)"/>
          <circle cx="49" cy="21" r="3.2" fill="#fff"/>
        </svg>
      </span>
      <div class="about-hero-text">
        <h3>Atlas <span class="about-ver">v${escapeHtml(b.version)}</span></h3>
        <p>A local-first file manager and system dashboard that runs entirely on this computer.</p>
      </div>
    </div>
    <div class="about-chips">
      <span class="about-chip">${icon('shield', 14)}<span>Local-first</span></span>
      <span class="about-chip">${icon('terminal', 14)}<span>Zero dependencies</span></span>
      <span class="about-chip">${icon('zap', 14)}<span>Runs offline</span></span>
    </div>
    <dl class="about-list">
      <div class="about-row"><dt>Version</dt><dd>${escapeHtml(b.app)} ${escapeHtml(b.version)}</dd></div>
      <div class="about-row"><dt>Computer</dt><dd>${escapeHtml(b.system.hostname)} · ${escapeHtml(b.system.username || 'user')}</dd></div>
      <div class="about-row"><dt>Operating system</dt><dd>${escapeHtml(b.system.osLabel)}</dd></div>
      <div class="about-row"><dt>Processor</dt><dd>${escapeHtml(b.system.cpuCores)} logical cores</dd></div>
      <div class="about-row"><dt>Home folder</dt><dd class="mono">${escapeHtml(b.home)}</dd></div>
      <div class="about-row"><dt>Local address</dt><dd class="mono">${escapeHtml(location.origin)}</dd></div>
    </dl>
    <p class="about-note">${icon('shield', 14)}<span>Atlas only listens on this computer and never uploads your files or system information anywhere. Closing the Atlas server window or pressing ${escapeHtml(modKey())}+C in its terminal stops it.</span></p>`;
  openModal({
    title: 'About Atlas',
    iconName: 'sparkles',
    size: 'md',
    body,
    actions: [
      { label: 'Keyboard shortcuts', icon: 'keyboard', variant: 'ghost', onClick: (close) => { close(); openShortcuts(); } },
      { label: 'Done', variant: 'primary', onClick: (close) => close() },
    ],
  });
}

/* ------------------------------------------------------------------ */
/*  Shell event wiring                                                 */
/* ------------------------------------------------------------------ */

function onGlobalKey(e) {
  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && !e.altKey && key === 'k') {
    e.preventDefault();
    e.stopPropagation();
    if (paletteOpen) closePalette();
    else if (!document.querySelector('.modal-backdrop')) openPalette();
    return;
  }
  if (paletteOpen) {
    // The palette input handles its own keys; don't let app shortcuts fire behind it.
    if (e.target !== palette?.input && !e.target.closest?.('.palette')) e.stopPropagation();
    return;
  }
  if (e.key === 'Escape') {
    if (paletteOpen) {
      e.preventDefault();
      e.stopPropagation();
      closePalette();
      return;
    }
    if (document.body.classList.contains('sidebar-open')) closeSidebar();
  }
}

function bindShell() {
  $('theme-toggle').addEventListener('click', toggleTheme);
  $('shortcuts-btn').addEventListener('click', openShortcuts);
  $('avatar-btn').addEventListener('click', openAbout);
  $('command-trigger').addEventListener('click', () => { if (!paletteOpen) openPalette(); });
  $('menu-btn').addEventListener('click', openSidebar);
  $('sidebar-close').addEventListener('click', closeSidebar);
  $('sidebar-scrim').addEventListener('click', closeSidebar);
  $('sidebar').addEventListener('click', (e) => {
    if (e.target.closest('.side-link')) closeSidebar();
  });
  // Keep the sidebar storage card's Details link from opening the sidebar-close scrim behind.
  window.addEventListener('hashchange', handleRoute);
  window.addEventListener('keydown', onGlobalKey, true);
  window.addEventListener('blur', closeMenu);
}

/* ------------------------------------------------------------------ */
/*  Boot                                                               */
/* ------------------------------------------------------------------ */

function hideBoot() {
  if (!bootScreen) return;
  bootScreen.classList.add('done');
  setTimeout(() => { if (bootScreen) bootScreen.style.display = 'none'; }, 500);
}

function showBootError(err) {
  if (!bootScreen) return;
  bootScreen.classList.add('boot-error');
  const sub = $('boot-sub');
  if (sub) sub.textContent = err?.message || 'The Atlas server is not responding.';
  if (!bootScreen.querySelector('.boot-retry')) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary boot-retry';
    btn.innerHTML = `${icon('refresh', 16)}<span>Try again</span>`;
    btn.addEventListener('click', () => location.reload());
    bootScreen.querySelector('.boot-inner')?.appendChild(btn);
  }
}

async function init() {
  hydrateStaticChrome();
  initTheme();
  tickClock();
  clockTimer = setInterval(tickClock, 15000);
  bindShell();

  files = createFilesController(ctx);

  try {
    BOOT = await api('/api/bootstrap');
  } catch (err) {
    showBootError(err);
    return;
  }

  const cmdKbd = document.querySelector('.cmd-kbd');
  if (cmdKbd) cmdKbd.textContent = `${modKey()} K`;
  $('menu-btn')?.setAttribute('aria-expanded', 'false');

  renderSidebar();
  setTrashCount(BOOT.trashCount || 0);

  // Default to the home folder when no hash is present.
  lastFilesPath = BOOT.initialPath;
  const initialHash = parseHash();
  if (!initialHash.name) {
    try { history.replaceState(null, '', filesHash(BOOT.initialPath)); } catch { /* ignore */ }
  }
  handleRoute();
  hideBoot();

  // Keep the clock in sync when the tab becomes visible again.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) tickClock();
  });
}

init();
