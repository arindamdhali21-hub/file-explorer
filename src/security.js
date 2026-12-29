import path from 'node:path';
import os from 'node:os';
import { HttpError } from './http.js';

export const IS_WIN = process.platform === 'win32';
export const IS_MAC = process.platform === 'darwin';

export const APP_ROOT = path.resolve(import.meta.dirname, '..');

export function dataDir() {
  if (process.env.ATLAS_DATA_DIR) return path.resolve(process.env.ATLAS_DATA_DIR);
  if (IS_WIN) {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'AtlasLocal');
  }
  if (IS_MAC) return path.join(os.homedir(), 'Library', 'Application Support', 'AtlasLocal');
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'atlas-local');
}

export function trashDir() {
  return path.join(dataDir(), 'trash');
}

/** Normalize a client supplied path. Relative paths resolve against home. */
export function resolveInput(input) {
  if (typeof input !== 'string' || !input.trim()) throw new HttpError(400, 'A path is required.');
  if (input.includes('\0')) throw new HttpError(400, 'Invalid path.');
  let p = input;
  if (p === '~') p = os.homedir();
  else if (p.startsWith('~/') || p.startsWith('~\\')) p = path.join(os.homedir(), p.slice(2));
  if (!path.isAbsolute(p)) p = path.resolve(os.homedir(), p);
  return path.resolve(p);
}

function cmp(p) {
  const r = path.resolve(p);
  return IS_WIN ? r.toLowerCase() : r;
}

export function samePath(a, b) {
  return cmp(a) === cmp(b);
}

/** True when child equals parent or lives inside it. */
export function isInside(child, parent) {
  const c = cmp(child);
  const p = cmp(parent);
  if (c === p) return true;
  const withSep = p.endsWith(path.sep) ? p : p + path.sep;
  return c.startsWith(withSep);
}

export function isRoot(p) {
  return path.resolve(p) === path.parse(path.resolve(p)).root;
}

function systemRoots() {
  const roots = [];
  if (IS_WIN) {
    const sysDrive = (process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '');
    roots.push(sysDrive + path.sep);
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const pd = process.env.ProgramData || 'C:\\ProgramData';
    roots.push(path.dirname(pf), path.dirname(pf86), path.dirname(pd));
  } else {
    roots.push('/');
  }
  return roots;
}

const WIN_PROTECTED_TOP = new Set([
  'windows', 'program files', 'program files (x86)', 'programdata', 'users', 'system volume information',
  '$recycle.bin', 'recovery', 'boot', 'documents and settings', 'perflogs', 'config.msi',
]);

const WIN_ALWAYS_PROTECTED_TOP = new Set(['$recycle.bin', 'system volume information', 'recovery']);

const NIX_PROTECTED = ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib32', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var', '/opt', '/home', '/Users', '/System', '/Library', '/Applications', '/private/etc'];

/**
 * System locations that may never be renamed, moved or deleted.
 * Browsing and reading them stays available.
 */
export function isRemovalProtected(p) {
  const abs = path.resolve(p);
  if (isRoot(abs)) return true;
  if (isInside(abs, dataDir())) return true;
  if (samePath(abs, APP_ROOT)) return true;

  if (samePath(abs, os.homedir())) return true;
  if (isInside(APP_ROOT, abs) && samePath(abs, APP_ROOT)) return true;

  // Never allow the trash location or its ancestors at drive level to be touched.
  for (const root of systemRoots()) {
    if (samePath(abs, root)) return true;
    const directChild = samePath(path.dirname(abs), root);
    if (!directChild) continue;
    const base = path.basename(abs).toLowerCase();
    if (IS_WIN) {
      const isSysDrive = samePath(root, (process.env.SystemDrive || 'C:') + path.sep);
      if (WIN_ALWAYS_PROTECTED_TOP.has(base)) return true;
      if (isSysDrive && WIN_PROTECTED_TOP.has(base)) return true;
    } else if (NIX_PROTECTED.some((q) => samePath(q, abs))) {
      return true;
    }
  }
  return false;
}

/** Directories inside which nothing may be created/modified via Atlas. */
export function isWriteProtectedDir(dir) {
  const abs = path.resolve(dir);
  if (isRoot(abs) && IS_WIN) {
    // Writing to the root of a drive is almost always accidental.
    return true;
  }
  if (isRoot(abs) && !IS_WIN) return true;
  if (isInside(abs, dataDir())) return true;

  if (IS_WIN) {
    const envDirs = [
      process.env.SystemRoot || 'C:\\Windows',
      process.env.ProgramFiles || 'C:\\Program Files',
      process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
      process.env.ProgramData || 'C:\\ProgramData',
    ];
    for (const d of envDirs) if (isInside(abs, d)) return true;
    const sysDrive = (process.env.SystemDrive || 'C:') + path.sep;
    const home = os.homedir();
    // Writing directly in C:\Users is disallowed, inside the user's own profile is fine.
    if (samePath(abs, path.dirname(home)) || samePath(abs, 'C:\\Users')) return true;
  } else {
    for (const q of ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib32', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/System', '/Library', '/Applications']) {
      if (isInside(abs, q)) return true;
    }
  }
  return false;
}

export function assertRemovable(p) {
  if (isRemovalProtected(p)) {
    throw new HttpError(403, 'This is a protected system location and cannot be renamed, moved or deleted here.', 'PROTECTED_PATH');
  }
}

export function assertWritableDir(dir) {
  if (isWriteProtectedDir(dir)) {
    throw new HttpError(403, 'Atlas does not modify protected system folders. Choose another location.', 'PROTECTED_PATH');
  }
}

const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/** Validate a single file/folder name. Returns the trimmed name. */
export function validateName(name, { allowEmpty = false } = {}) {
  if (typeof name !== 'string') throw new HttpError(400, 'A name is required.');
  const trimmed = name.trim();
  if (!trimmed) {
    if (allowEmpty) return '';
    throw new HttpError(400, 'Name cannot be empty.');
  }
  if (trimmed === '.' || trimmed === '..') throw new HttpError(400, 'That name is reserved.');
  if (trimmed.length > 255) throw new HttpError(400, 'Name is too long (max 255 characters).');
  if (/[\\/\0]/.test(trimmed)) throw new HttpError(400, 'Names cannot contain / or \\.');
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f<>:"|?*]/.test(trimmed)) throw new HttpError(400, 'Names cannot contain < > : " | ? * or control characters.');
  if (IS_WIN) {
    if (/[. ]$/.test(trimmed)) throw new HttpError(400, 'Windows names cannot end with a space or a period.');
    if (WIN_RESERVED.test(trimmed)) throw new HttpError(400, 'That name is reserved by Windows.');
  }
  return trimmed;
}

/** Validate a relative upload path (Folder/Sub/file.txt). */
export function validateRelativePath(rel) {
  if (!rel) return [];
  if (typeof rel !== 'string' || rel.length > 1024) throw new HttpError(400, 'Invalid upload path.');
  const parts = rel.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.map((part) => validateName(part));
}

/** Resolve and validate a path inside the user's home directory. */
export function resolveInHome(input) {
  const home = os.homedir();
  const abs = resolveInput(input);
  if (!isInside(abs, home)) throw new HttpError(403, 'Path is outside the home directory.');
  return abs;
}
