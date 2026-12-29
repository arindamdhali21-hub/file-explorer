import { icon } from './icons.js';

/* ------------------------------------------------------------------ */
/*  API client                                                         */
/* ------------------------------------------------------------------ */

const CLIENT_HEADER = { 'X-Atlas-Client': 'web' };

export async function api(path, { method = 'GET', body, signal } = {}) {
  const headers = { ...CLIENT_HEADER };
  const init = { method, headers, signal };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new Error('Cannot reach the Atlas server. Is it still running?');
  }
  let data = null;
  try { data = await res.json(); } catch { /* not json */ }
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data?.code;
    throw err;
  }
  return data;
}

export function rawUrl(path) {
  return `/api/fs/raw?path=${encodeURIComponent(path)}`;
}

export function downloadUrl(path) {
  return `/api/fs/download?path=${encodeURIComponent(path)}`;
}

/* ------------------------------------------------------------------ */
/*  Formatting helpers                                                 */
/* ------------------------------------------------------------------ */

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function fmtBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  const v = n / 1024 ** i;
  if (i === 0) return `${Math.round(v)} B`;
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function fmtDate(ms, withTime = true) {
  if (!ms || !Number.isFinite(Number(ms))) return '—';
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat(undefined, withTime
      ? { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }
      : { month: 'short', day: 'numeric', year: 'numeric' }).format(d);
  } catch {
    return d.toLocaleString();
  }
}

export function fmtRelative(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return '—';
  const diff = Date.now() - n;
  if (diff < 0) return fmtDate(n, false);
  const sec = Math.floor(diff / 1000);
  if (sec < 45) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${Math.max(1, min)} min ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} hr${hr === 1 ? '' : 's'} ago`;
  const day = Math.floor(hr / 24);
  if (day === 1) return 'Yesterday';
  if (day < 7) return `${day} days ago`;
  return fmtDate(n, false);
}

export function fmtUptime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

export function fmtClock(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
export function naturalCompare(a, b) {
  return collator.compare(String(a), String(b));
}

export function debounce(fn, ms = 200) {
  let timer = null;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; fn(...args); }, ms);
  };
  wrapped.cancel = () => { clearTimeout(timer); timer = null; };
  return wrapped;
}

export function isTypingTarget(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export function copyText(text) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  return new Promise((resolve, reject) => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); resolve(); } catch (err) { reject(err); } finally { ta.remove(); }
  });
}

/* ------------------------------------------------------------------ */
/*  Toasts                                                             */
/* ------------------------------------------------------------------ */

const TOAST_ICONS = { success: 'checkCircle', error: 'alertCircle', warning: 'alertTriangle', info: 'info', progress: 'uploadCloud' };
const toastRoot = () => document.getElementById('toast-root');

export function toast(message, { title = '', type = 'info', duration, progress = false } = {}) {
  const root = toastRoot();
  if (!root) return { close() {}, update() {} };
  const isProgress = progress || type === 'progress';
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  const ico = document.createElement('span');
  ico.className = 'toast-ico';
  ico.innerHTML = icon(TOAST_ICONS[type] || 'info', 18);
  const content = document.createElement('div');
  content.className = 'toast-body';
  const titleEl = document.createElement('div');
  titleEl.className = 'toast-title';
  const msgEl = document.createElement('div');
  msgEl.className = 'toast-msg';
  const barWrap = document.createElement('div');
  barWrap.className = 'toast-bar';
  const bar = document.createElement('i');
  barWrap.appendChild(bar);
  content.append(titleEl, msgEl, barWrap);
  const closeBtn = document.createElement('button');
  closeBtn.className = 'toast-x';
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Dismiss notification');
  closeBtn.innerHTML = icon('x', 14);
  el.append(ico, content, closeBtn);

  let timer = null;
  let closed = false;
  function dismiss() {
    clearTimeout(timer);
    if (closed) return;
    closed = true;
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 220);
  }
  function schedule(ms) {
    clearTimeout(timer);
    if (Number.isFinite(ms) && ms > 0) timer = setTimeout(dismiss, ms);
  }

  function apply({ message: m = message, title: t = title, type: ty = type, progress: pct, duration: dur } = {}) {
    const curType = ty || (pct !== undefined ? 'progress' : type);
    el.className = `toast toast-${isProgress && pct !== undefined ? 'progress' : curType}`;
    ico.innerHTML = icon(pct !== undefined ? 'uploadCloud' : (TOAST_ICONS[curType] || 'info'), 18);
    titleEl.textContent = t || '';
    titleEl.hidden = !t;
    msgEl.textContent = m || '';
    if (pct !== undefined) {
      barWrap.classList.add('on');
      bar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    } else {
      barWrap.classList.remove('on');
    }
    if (dur !== undefined) schedule(dur);
  }

  closeBtn.addEventListener('click', dismiss);
  el.addEventListener('mouseenter', () => clearTimeout(timer));
  el.addEventListener('mouseleave', () => { if (!isProgress && !closed) schedule(2600); });
  root.appendChild(el);
  while (root.children.length > 4) root.firstElementChild?.remove();
  apply({});
  schedule(duration ?? (isProgress ? Infinity : type === 'error' ? 7000 : 4200));
  return { el, dismiss, update: apply };
}

/* ------------------------------------------------------------------ */
/*  Modals                                                             */
/* ------------------------------------------------------------------ */

const modalStack = [];

function trapFocus(e, container) {
  if (e.key !== 'Tab') return;
  const focusables = [...container.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
    .filter((el) => el.offsetParent !== null || el === document.activeElement);
  if (!focusables.length) { e.preventDefault(); return; }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

export function openModal({ title = '', subtitle = '', iconName = '', size = 'md', body = null, actions = [], dismissible = true, onClose = null, className = '' }) {
  const root = document.getElementById('modal-root');
  const opener = document.activeElement;
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const modal = document.createElement('div');
  modal.className = `modal modal-${size} ${className}`.trim();
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', title || 'Dialog');
  modal.tabIndex = -1;

  const head = document.createElement('div');
  head.className = 'modal-head';
  if (iconName) {
    const ic = document.createElement('span');
    ic.className = 'modal-head-ic';
    ic.innerHTML = icon(iconName, 20);
    head.appendChild(ic);
  }
  const heading = document.createElement('div');
  heading.className = 'modal-heading';
  const h = document.createElement('h2');
  h.className = 'modal-title';
  h.textContent = title;
  heading.appendChild(h);
  if (subtitle) {
    const sub = document.createElement('p');
    sub.className = 'modal-sub';
    sub.textContent = subtitle;
    heading.appendChild(sub);
  }
  head.appendChild(heading);
  if (dismissible) {
    const x = document.createElement('button');
    x.className = 'icon-btn modal-x';
    x.type = 'button';
    x.setAttribute('aria-label', 'Close dialog');
    x.innerHTML = icon('x', 18);
    x.addEventListener('click', () => handle.close());
    head.appendChild(x);
  }
  modal.appendChild(head);

  const bodyEl = document.createElement('div');
  bodyEl.className = 'modal-body';
  if (body instanceof Node) bodyEl.appendChild(body);
  else if (typeof body === 'string') bodyEl.innerHTML = body;
  modal.appendChild(bodyEl);

  const footerEl = document.createElement('div');
  footerEl.className = 'modal-foot';
  for (const action of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn ${action.variant === 'primary' ? 'btn-primary' : action.variant === 'danger' ? 'btn-danger' : 'btn-ghost'} ${action.className || ''}`.trim();
    btn.innerHTML = `${action.icon ? icon(action.icon, 16) : ''}<span>${escapeHtml(action.label)}</span>`;
    if (action.id) btn.dataset.action = action.id;
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      try {
        await action.onClick?.(handle.close, handle, btn);
      } catch (err) {
        showModalError(bodyEl, err?.message || 'Something went wrong.');
      }
    });
    footerEl.appendChild(btn);
  }
  if (actions.length) modal.appendChild(footerEl);

  backdrop.appendChild(modal);
  root.appendChild(backdrop);
  document.body.classList.add('modal-open');

  const previousFocus = opener instanceof HTMLElement ? opener : null;
  const entry = { backdrop, modal, bodyEl, footerEl, onClose };
  modalStack.push(entry);

  function onKey(e) {
    if (e.key === 'Escape' && dismissible) {
      e.stopPropagation();
      e.preventDefault();
      handle.close();
    } else {
      trapFocus(e, modal);
    }
  }
  function onBackdrop(e) {
    if (e.target === backdrop && dismissible) handle.close();
  }
  document.addEventListener('keydown', onKey, true);
  backdrop.addEventListener('mousedown', onBackdrop);

  const handle = {
    el: modal,
    backdrop,
    bodyEl,
    footerEl,
    close(result) {
      const idx = modalStack.indexOf(entry);
      if (idx === -1) return;
      modalStack.splice(idx, 1);
      document.removeEventListener('keydown', onKey, true);
      backdrop.classList.add('leaving');
      setTimeout(() => {
        backdrop.remove();
        if (!modalStack.length) document.body.classList.remove('modal-open');
      }, 160);
      if (typeof entry.onClose === 'function') {
        try { entry.onClose(result); } catch { /* ignore */ }
      }
      if (previousFocus && document.contains(previousFocus)) setTimeout(() => previousFocus.focus({ preventScroll: true }), 0);
    },
  };

  requestAnimationFrame(() => {
    const first = modal.querySelector('[data-autofocus]') || footerEl.querySelector('.btn-primary, .btn-danger') || modal.querySelector('input, button');
    (first || modal).focus({ preventScroll: true });
  });
  return handle;
}

function showModalError(container, message) {
  let box = container.querySelector(':scope > .modal-error');
  if (!box) {
    box = document.createElement('div');
    box.className = 'modal-error';
    container.appendChild(box);
  }
  box.innerHTML = `${icon('alertCircle', 15)}<span></span>`;
  box.querySelector('span').textContent = message;
}

export function setButtonBusy(btn, busy, busyLabel) {
  if (!btn) return;
  if (busy) {
    if (!btn.dataset.label) btn.dataset.label = btn.innerHTML;
    btn.disabled = true;
    btn.classList.add('is-busy');
    btn.innerHTML = `<span class="spinner"></span><span>${escapeHtml(busyLabel || 'Working…')}</span>`;
  } else {
    btn.disabled = false;
    btn.classList.remove('is-busy');
    if (btn.dataset.label) btn.innerHTML = btn.dataset.label;
  }
}

export function confirmDialog({ title, message, confirmLabel = 'Confirm', cancelLabel = 'Cancel', danger = false, iconName = danger ? 'alertTriangle' : 'info', onConfirm = null, size = 'sm' }) {
  return new Promise((resolve) => {
    let settled = false;
    const body = document.createElement('div');
    body.className = 'confirm-body';
    const p = document.createElement('p');
    p.className = 'dialog-message';
    p.textContent = message;
    body.appendChild(p);

    const modal = openModal({
      title, iconName, size, body,
      className: danger ? 'modal-danger' : '',
      actions: [
        { label: cancelLabel, variant: 'ghost', onClick: (close) => { settled = true; close(false); } },
        {
          label: confirmLabel, variant: danger ? 'danger' : 'primary', id: 'confirm',
          onClick: async (close, _h, btn) => {
            if (onConfirm) {
              setButtonBusy(btn, true, 'Working…');
              try { await onConfirm(); } catch (err) {
                setButtonBusy(btn, false);
                showModalError(body, err?.message || 'Something went wrong.');
                return;
              }
            }
            settled = true;
            close(true);
          },
        },
      ],
      onClose: (result) => { if (!settled) { settled = true; resolve(false); } else resolve(Boolean(result)); },
    });
    if (!danger && iconName === 'info') modal.el.classList.add('modal-plain');
  });
}

export function promptDialog({ title, message = '', label = 'Name', value = '', placeholder = '', confirmLabel = 'Save', iconName = 'pencil', selectStem = false, onSubmit }) {
  return new Promise((resolve) => {
    let settled = false;
    const form = document.createElement('form');
    form.className = 'prompt-form';
    form.noValidate = true;
    if (message) {
      const p = document.createElement('p');
      p.className = 'dialog-message';
      p.textContent = message;
      form.appendChild(p);
    }
    const field = document.createElement('label');
    field.className = 'field';
    const lab = document.createElement('span');
    lab.className = 'field-label';
    lab.textContent = label;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'input';
    input.value = value;
    input.placeholder = placeholder;
    input.maxLength = 255;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.dataset.autofocus = '1';
    input.setAttribute('aria-label', label);
    const err = document.createElement('span');
    err.className = 'field-error';
    err.setAttribute('role', 'alert');
    field.append(lab, input, err);
    form.appendChild(field);

    const modal = openModal({
      title, iconName, size: 'sm', body: form, dismissible: true,
      actions: [
        { label: 'Cancel', variant: 'ghost', onClick: (close) => { settled = true; close(null); } },
        {
          label: confirmLabel, variant: 'primary', id: 'submit',
          onClick: async (_close, _h, btn) => {
            err.textContent = '';
            const v = input.value;
            if (!v.trim()) { err.textContent = 'Please enter a name.'; input.focus(); return; }
            if (onSubmit) {
              setButtonBusy(btn, true, 'Saving…');
              try { await onSubmit(v.trim()); } catch (e2) {
                setButtonBusy(btn, false);
                err.textContent = e2?.message || 'Could not save.';
                input.focus();
                input.select();
                return;
              }
            }
            settled = true;
            modal.close(v.trim());
          },
        },
      ],
      onClose: (result) => { if (!settled) { settled = true; resolve(null); } else resolve(result ?? null); },
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      modal.footerEl.querySelector('[data-action="submit"]')?.click();
    });
    const submitBtn = modal.footerEl.querySelector('[data-action="submit"]');
    if (submitBtn) submitBtn.type = 'submit';
    submitBtn?.setAttribute('form', '');
    form.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submitBtn?.click(); }
    });
    // Button lives outside the form; wire native form submit manually.
    requestAnimationFrame(() => {
      input.focus();
      if (selectStem) {
        const dot = value.lastIndexOf('.');
        if (dot > 0) input.setSelectionRange(0, dot); else input.select();
      } else {
        input.select();
      }
    });
  });
}

export function closeAllModals() {
  [...modalStack].forEach((m) => {
    const idx = modalStack.indexOf(m);
    if (idx !== -1) modalStack.splice(idx, 1);
    m.backdrop.remove();
  });
  document.body.classList.remove('modal-open');
}

export function openInfoDialog({ title, subtitle = '', iconName = 'info', body, actions = [], size = 'md', className = '' }) {
  return openModal({ title, subtitle, iconName, body, size, className, dismissible: true, actions: actions.length ? actions : [{ label: 'Done', variant: 'primary', onClick: (close) => close() }] });
}

/* ------------------------------------------------------------------ */
/*  Context menu                                                       */
/* ------------------------------------------------------------------ */

let menuState = null;

export function closeMenu() {
  if (!menuState) return;
  const { el, cleanup } = menuState;
  menuState = null;
  cleanup();
  el.classList.add('leaving');
  setTimeout(() => el.remove(), 120);
}

export function openMenu(x, y, items) {
  closeMenu();
  const root = document.getElementById('menu-root');
  const el = document.createElement('div');
  el.className = 'ctx-menu';
  el.setAttribute('role', 'menu');

  const buttons = [];
  for (const item of items) {
    if (!item) continue;
    if (item.separator) {
      const sep = document.createElement('div');
      sep.className = 'ctx-sep';
      el.appendChild(sep);
      continue;
    }
    if (item.header) {
      const hd = document.createElement('div');
      hd.className = 'ctx-header';
      hd.textContent = item.header;
      el.appendChild(hd);
      continue;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `ctx-item${item.danger ? ' danger' : ''}`;
    btn.setAttribute('role', 'menuitem');
    btn.disabled = Boolean(item.disabled);
    btn.innerHTML = `<span class="ctx-ic">${item.icon ? icon(item.icon, 16) : ''}</span><span class="ctx-label">${escapeHtml(item.label)}</span>${item.shortcut ? `<span class="ctx-key">${escapeHtml(item.shortcut)}</span>` : ''}`;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (btn.disabled) return;
      closeMenu();
      item.onClick?.();
    });
    el.appendChild(btn);
    buttons.push(btn);
  }

  root.appendChild(el);
  const rect = el.getBoundingClientRect();
  const pad = 8;
  let left = x;
  let top = y;
  if (left + rect.width > window.innerWidth - pad) left = Math.max(pad, x - rect.width);
  if (top + rect.height > window.innerHeight - pad) top = Math.max(pad, y - rect.height);
  if (left + rect.width > window.innerWidth - pad) left = Math.max(pad, window.innerWidth - rect.width - pad);
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;

  const onPointerDown = (e) => { if (!el.contains(e.target)) closeMenu(); };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const enabled = buttons.filter((b) => !b.disabled);
      if (!enabled.length) return;
      const idx = enabled.indexOf(document.activeElement);
      const next = e.key === 'ArrowDown' ? (idx + 1) % enabled.length : (idx - 1 + enabled.length) % enabled.length;
      enabled[next]?.focus();
    }
  };
  const close = () => closeMenu();
  setTimeout(() => {
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
  }, 0);
  document.addEventListener('keydown', onKey, true);
  const cleanup = () => {
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', close);
    window.removeEventListener('resize', close);
  };
  menuState = { el, cleanup };
  requestAnimationFrame(() => buttons.find((b) => !b.disabled)?.focus({ preventScroll: true }));
  return closeMenu;
}
