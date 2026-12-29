import { icon, fileKindIcon, fileTypeLabel } from './icons.js';
import { api, rawUrl, escapeHtml, fmtBytes, fmtDate, toast, copyText } from './ui.js';

/**
 * Slide-in preview drawer. Owns its DOM inside #preview-root and delegates
 * file operations back to the files controller.
 */
export function createPreview(handlers) {
  const root = document.getElementById('preview-root');
  let drawer = null;
  let scrim = null;
  let bodyEl = null;
  let footEl = null;
  let iconEl = null;
  let kindEl = null;
  let titleEl = null;
  let current = null;
  let openState = false;
  let token = 0;

  function ensureDom() {
    if (drawer) return;
    root.innerHTML = `
      <div class="preview-scrim" data-pv-close></div>
      <aside class="preview-drawer" role="dialog" aria-modal="false" aria-label="File preview">
        <div class="pv-head">
          <span class="ficon pv-kind-icon" id="pv-icon"></span>
          <div class="pv-title-wrap">
            <span class="pv-kind" id="pv-kind"></span>
            <h2 class="pv-title" id="pv-title"></h2>
          </div>
          <button class="icon-btn" type="button" data-pv-close aria-label="Close preview" title="Close (Esc)">${icon('x', 18)}</button>
        </div>
        <div class="pv-body" id="pv-body"></div>
        <div class="pv-foot" id="pv-foot"></div>
      </aside>`;
    scrim = root.querySelector('.preview-scrim');
    drawer = root.querySelector('.preview-drawer');
    bodyEl = root.querySelector('.pv-body');
    footEl = root.querySelector('.pv-foot');
    iconEl = root.querySelector('#pv-icon');
    kindEl = root.querySelector('#pv-kind');
    titleEl = root.querySelector('#pv-title');
    root.addEventListener('click', (e) => {
      const closeBtn = e.target.closest('[data-pv-close]');
      if (closeBtn) { close(); return; }
      const actionEl = e.target.closest('[data-pv-action]');
      if (!actionEl || !current) return;
      const action = actionEl.dataset.pvAction;
      if (action === 'retry') { load(current, token); return; }
      const entry = current;
      if (action === 'open') handlers.openExternal(entry);
      else if (action === 'rename') handlers.rename(entry);
      else if (action === 'delete') handlers.remove(entry);
      else if (action === 'download') handlers.download(entry);
      else if (action === 'copy') {
        copyText(entry.path).then(() => toast('Path copied to clipboard', { type: 'success', duration: 2200 })).catch(() => toast('Could not copy the path.', { type: 'error' }));
      }
    });
  }

  function footerHtml(entry) {
    return `
      <button class="btn btn-ghost pv-act" type="button" data-pv-action="open" title="Open with your system's default app">${icon('externalLink', 16)}<span>Open</span></button>
      <button class="btn btn-ghost pv-act" type="button" data-pv-action="copy" title="Copy full path">${icon('copy', 16)}<span>Copy path</span></button>
      <button class="btn btn-ghost pv-act" type="button" data-pv-action="download" title="Download">${icon('download', 16)}<span>Download</span></button>
      <button class="btn btn-ghost pv-act" type="button" data-pv-action="rename" title="Rename">${icon('pencil', 16)}<span>Rename</span></button>
      <button class="btn btn-ghost pv-act pv-del" type="button" data-pv-action="delete" title="Move to Trash">${icon('trash', 16)}<span>Delete</span></button>`;
  }

  function metaHtml(entry, extraRows = '') {
    return `
      <dl class="pv-meta">
        <div class="pv-meta-row"><dt>Type</dt><dd>${escapeHtml(fileTypeLabel(entry))}</dd></div>
        <div class="pv-meta-row"><dt>Size</dt><dd>${entry.isDir ? 'Folder' : fmtBytes(entry.size)}</dd></div>
        <div class="pv-meta-row"><dt>Modified</dt><dd title="${escapeHtml(fmtDate(entry.mtimeMs))}">${escapeHtml(fmtDate(entry.mtimeMs))}</dd></div>
        ${extraRows}
        <div class="pv-meta-row pv-meta-loc"><dt>Location</dt><dd><code title="${escapeHtml(entry.path)}">${escapeHtml(entry.path)}</code></dd></div>
      </dl>`;
  }

  function unsupportedHtml(entry, message) {
    return `
      <div class="pv-unsupported">
        <div class="pv-art ficon big" data-kind="${escapeHtml(entry.kind)}">${icon(fileKindIcon(entry.kind), 44)}</div>
        <h3>No preview available</h3>
        <p>${escapeHtml(message || "Atlas can't preview this file type in the browser. Open it with your system's default app instead.")}</p>
        <button class="btn btn-primary" type="button" data-pv-action="open">${icon('externalLink', 16)}<span>Open with default app</span></button>
      </div>
      ${metaHtml(entry)}`;
  }

  function errorHtml(entry, message) {
    return `
      <div class="pv-unsupported">
        <div class="pv-art pv-art-error">${icon('alertCircle', 40)}</div>
        <h3>Couldn't load this preview</h3>
        <p>${escapeHtml(message || 'Something went wrong while reading the file.')}</p>
        <button class="btn btn-ghost" type="button" data-pv-action="retry">${icon('refresh', 16)}<span>Try again</span></button>
      </div>
      ${metaHtml(entry)}`;
  }

  function applyEntry(entry) {
    iconEl.dataset.kind = entry.kind || 'other';
    iconEl.innerHTML = icon(fileKindIcon(entry.kind), 20);
    kindEl.textContent = fileTypeLabel(entry);
    titleEl.textContent = entry.name;
    titleEl.title = entry.name;
    footEl.innerHTML = footerHtml(entry);
  }

  async function load(entry, myToken) {
    bodyEl.innerHTML = `<div class="pv-loading"><span class="spinner lg"></span><span>Preparing preview…</span></div>${metaHtml(entry)}`;
    const kind = entry.preview;
    if (!kind) {
      bodyEl.innerHTML = unsupportedHtml(entry);
      return;
    }
    if (kind === 'image') {
      bodyEl.innerHTML = `
        <div class="pv-stage pv-image-stage">
          <img class="pv-image" src="${rawUrl(entry.path)}" alt="${escapeHtml(entry.name)}" draggable="false">
        </div>
        <div class="pv-dim" id="pv-dim"></div>
        ${metaHtml(entry)}`;
      const img = bodyEl.querySelector('.pv-image');
      const dim = bodyEl.querySelector('#pv-dim');
      img.addEventListener('load', () => {
        if (myToken !== token) return;
        if (img.naturalWidth && dim) dim.textContent = `${img.naturalWidth} × ${img.naturalHeight} px`;
      });
      img.addEventListener('error', () => {
        if (myToken !== token) return;
        bodyEl.innerHTML = unsupportedHtml(entry, "This image couldn't be decoded by your browser. It may be damaged or use an unsupported format.");
      });
      return;
    }
    if (kind === 'video') {
      bodyEl.innerHTML = `
        <div class="pv-stage pv-video-stage">
          <video class="pv-video" controls preload="metadata" src="${rawUrl(entry.path)}"></video>
        </div>
        ${metaHtml(entry)}`;
      return;
    }
    if (kind === 'audio') {
      bodyEl.innerHTML = `
        <div class="pv-audio-card">
          <div class="pv-audio-art">${icon('music', 34)}</div>
          <div class="pv-audio-name">${escapeHtml(entry.name)}</div>
          <div class="pv-audio-sub">${escapeHtml(fileTypeLabel(entry))} · ${fmtBytes(entry.size)}</div>
          <audio class="pv-audio" controls preload="metadata" src="${rawUrl(entry.path)}"></audio>
        </div>
        ${metaHtml(entry)}`;
      return;
    }
    if (kind === 'pdf') {
      bodyEl.innerHTML = `
        <div class="pv-pdf-stage">
          <iframe class="pv-pdf" src="${rawUrl(entry.path)}#view=FitH&navpanes=0" title="PDF preview of ${escapeHtml(entry.name)}"></iframe>
        </div>
        ${metaHtml(entry, `<div class="pv-meta-row"><dt>Hint</dt><dd>Use the built-in viewer controls to zoom or print.</dd></div>`)}`;
      return;
    }
    if (kind === 'text') {
      try {
        const data = await api(`/api/fs/text?path=${encodeURIComponent(entry.path)}&maxBytes=524288`);
        if (myToken !== token) return;
        const lines = data.text.length ? data.text.split(/\r\n|\r|\n/).length : 0;
        const truncNote = data.truncated
          ? `<div class="pv-trunc">${icon('info', 15)}<span>Showing the first ${fmtBytes(data.bytesRead)} of ${fmtBytes(data.size)}. Open the file in an app to see everything.</span></div>`
          : '';
        bodyEl.innerHTML = `
          <div class="pv-code-head">
            <span class="pv-code-info">${lines.toLocaleString()} line${lines === 1 ? '' : 's'} · ${escapeHtml(data.encoding.toUpperCase())}</span>
            <button class="btn btn-ghost btn-xs" type="button" data-pv-action="copy-text">${icon('copy', 14)}<span>Copy text</span></button>
          </div>
          <pre class="pv-code" tabindex="0"><code></code></pre>
          ${truncNote}
          ${metaHtml(entry)}`;
        const codeEl = bodyEl.querySelector('.pv-code code');
        if (codeEl) codeEl.textContent = data.text;
        const copyBtn = bodyEl.querySelector('[data-pv-action="copy-text"]');
        copyBtn?.addEventListener('click', () => {
          copyText(data.text).then(() => toast('File text copied to clipboard', { type: 'success', duration: 2200 })).catch(() => toast('Could not copy the text.', { type: 'error' }));
        });
      } catch (err) {
        if (myToken !== token) return;
        if (err.status === 415) {
          bodyEl.innerHTML = unsupportedHtml(entry, "This file contains binary data, so it can't be shown as text. Open it with its default app instead.");
        } else {
          bodyEl.innerHTML = errorHtml(entry, err.message);
        }
      }
      return;
    }
    bodyEl.innerHTML = unsupportedHtml(entry);
  }

  function open(entry) {
    ensureDom();
    token++;
    current = entry;
    openState = true;
    applyEntry(entry);
    root.classList.add('open');
    scrim.classList.add('open');
    drawer.classList.add('open');
    bodyEl.scrollTop = 0;
    load(entry, token);
    // Move focus to the drawer close button for keyboard users without losing scroll.
    requestAnimationFrame(() => drawer.querySelector('.pv-head [data-pv-close]')?.focus({ preventScroll: true }));
  }

  function close() {
    if (!openState) return;
    openState = false;
    token++;
    current = null;
    if (bodyEl) bodyEl.innerHTML = '';
    if (footEl) footEl.innerHTML = '';
    root.classList.remove('open');
    scrim?.classList.remove('open');
    drawer?.classList.remove('open');
  }

  function destroy() {
    openState = false;
    token++;
    current = null;
    drawer = null; scrim = null; bodyEl = null; footEl = null;
    root.classList.remove('open');
    root.innerHTML = '';
  }

  return {
    open,
    close,
    destroy,
    isOpen: () => openState,
    getPath: () => current?.path || null,
    getEntry: () => current,
  };
}
