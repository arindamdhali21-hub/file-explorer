import { createWriteStream, promises as fsp } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { HttpError, extOf, SAFE_INLINE_TYPES } from './http.js';
import {
  IS_WIN, IS_MAC, resolveInput, assertRemovable, assertWritableDir, validateName,
  validateRelativePath, isInside, samePath, trashDir, APP_ROOT,
} from './security.js';
import { movePath } from './trash.js';

const MAX_LIST_ENTRIES = 5000;
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024 * 1024;

/* ------------------------------------------------------------------ */
/*  File type classification                                           */
/* ------------------------------------------------------------------ */

const EXT = {
  image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif', 'ico', 'tif', 'tiff', 'heic', 'heif', 'svg'],
  video: ['mp4', 'm4v', 'webm', 'mkv', 'mov', 'avi', 'wmv', 'flv', 'ogv', 'mpg', 'mpeg', '3gp', 'ts'],
  audio: ['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus', 'wma', 'aiff', 'mid', 'midi'],
  pdf: ['pdf'],
  doc: ['doc', 'docx', 'odt', 'rtf', 'pages', 'epub', 'md', 'markdown'],
  sheet: ['xls', 'xlsx', 'ods', 'csv', 'tsv', 'numbers'],
  slides: ['ppt', 'pptx', 'odp', 'key'],
  archive: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'iso', 'cab', 'zst', 'lz', 'jar'],
  code: [
    'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'html', 'htm', 'css', 'scss', 'sass', 'less', 'vue', 'svelte',
    'py', 'rb', 'php', 'java', 'kt', 'kts', 'go', 'rs', 'c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'cs', 'swift',
    'sh', 'bash', 'zsh', 'ps1', 'psm1', 'bat', 'cmd', 'sql', 'json', 'jsonc', 'xml', 'yaml', 'yml', 'toml',
    'ini', 'cfg', 'conf', 'env', 'graphql', 'gql', 'lua', 'r', 'pl', 'dart', 'scala', 'gradle', 'make', 'dockerfile',
  ],
  text: ['txt', 'log', 'nfo', 'text', 'csv', 'srt', 'vtt', 'asc', 'rst'],
  executable: ['exe', 'msi', 'dll', 'so', 'dylib', 'com', 'app', 'appimage', 'deb', 'rpm', 'apk', 'dmg', 'pkg', 'lnk', 'sys'],
  font: ['ttf', 'otf', 'woff', 'woff2', 'eot', 'fon'],
  disk: ['img', 'vhd', 'vhdx', 'vmdk', 'dmg', 'bin'],
};

const KIND_SET = new Map();
for (const [kind, list] of Object.entries(EXT)) for (const e of list) if (!KIND_SET.has(e)) KIND_SET.set(e, kind);

const TEXT_EXTS = new Set([...EXT.code, ...EXT.text, 'md', 'markdown', 'srt', 'vtt', 'rst', 'gitignore', 'editorconfig', 'properties', 'log']);
const TEXT_NAMES = new Set(['readme', 'license', 'licence', 'changelog', 'makefile', 'dockerfile', 'procfile', 'gemfile', 'rakefile', 'cmakelists.txt', '.gitignore', '.gitattributes', '.editorconfig', '.env', '.npmrc', '.prettierrc', '.eslintrc']);
const FULL_EXT_RE = /\.(tar\.gz|tar\.bz2|tar\.xz|d\.ts)$/i;

export function isHiddenName(name) {
  const lower = name.toLowerCase();
  return name.startsWith('.') || lower === 'desktop.ini' || lower === 'thumbs.db' || lower === '$recycle.bin' || lower === 'system volume information';
}

export function classify(name, isDir, size = 0) {
  if (isDir) return { kind: 'folder', preview: null, thumb: false };
  const lower = name.toLowerCase();
  if (FULL_EXT_RE.test(lower) && lower.endsWith('d.ts')) return { kind: 'code', preview: 'text', thumb: false };
  const extDot = extOf(lower);
  const ext = extDot.slice(1);
  let kind = KIND_SET.get(ext);
  if (!kind) {
    if (TEXT_NAMES.has(lower) || (!ext && /^(readme|license|changelog|makefile|dockerfile)/i.test(lower))) kind = 'text';
    else kind = 'other';
  }
  if ((ext === 'csv' || ext === 'tsv') && kind === 'sheet') {
    // Spreadsheets are listed as sheets, but plain-text CSV previews nicely.
    return { kind: 'sheet', preview: 'text', thumb: false };
  }
  if ((ext === 'md' || ext === 'markdown') && kind === 'doc') return { kind: 'doc', preview: 'text', thumb: false };
  if (ext === 'svg') return { kind: 'image', preview: 'text', thumb: false };
  if (ext === 'zip' || ext === 'tar' || ext === 'tgz' || ext === 'gz' || ext === '7z' || ext === 'rar' || FULL_EXT_RE.test(lower)) {
    return { kind: 'archive', preview: null, thumb: false };
  }
  if (extDot in SAFE_INLINE_TYPES) return { kind, preview: kind === 'image' ? 'image' : kind, thumb: kind === 'image' };
  if (TEXT_EXTS.has(ext) || kind === 'code' || kind === 'text') return { kind, preview: 'text', thumb: false };
  if (kind === 'other') return { kind: 'other', preview: size <= 512 * 1024 ? 'text' : null, thumb: false };
  return { kind, preview: null, thumb: false };
}

/* ------------------------------------------------------------------ */
/*  Entries and listing                                                */
/* ------------------------------------------------------------------ */

async function buildEntry(parentDir, name, knownLstat = null) {
  const fullPath = path.join(parentDir, name);
  const lst = knownLstat || await fsp.lstat(fullPath);
  let isDir = lst.isDirectory();
  let isFile = lst.isFile();
  let isSymlink = lst.isSymbolicLink();
  let size = lst.size;
  let mtimeMs = lst.mtimeMs;
  let birthtimeMs = lst.birthtimeMs;
  let targetType = null;
  if (isSymlink) {
    try {
      const st = await fsp.stat(fullPath);
      isDir = st.isDirectory();
      isFile = st.isFile();
      size = st.size;
      mtimeMs = st.mtimeMs;
      targetType = st.isDirectory() ? 'folder' : 'file';
    } catch {
      isFile = false;
      targetType = 'broken';
    }
  }
  const { kind, preview, thumb } = classify(name, isDir, size);
  return {
    name,
    path: fullPath,
    isDir,
    isFile,
    isSymlink,
    symlinkTargetType: targetType,
    size: isDir ? 0 : size,
    mtimeMs,
    birthtimeMs,
    ext: isDir ? '' : extOf(name),
    kind,
    preview,
    thumb,
    hidden: isHiddenName(name),
  };
}

export function parentOf(abs) {
  const root = path.parse(abs).root;
  return samePath(abs, root) ? null : path.dirname(abs);
}

export function makeCrumbs(abs) {
  const parsed = path.parse(abs);
  const root = parsed.root;
  const crumbs = [{ name: IS_WIN ? root.replace(/[\\/]+$/, '') : '/', path: root }];
  const rel = abs.slice(root.length).split(/[\\/]+/).filter(Boolean);
  let cur = root;
  for (const part of rel) {
    cur = path.join(cur, part);
    crumbs.push({ name: part, path: cur });
  }
  return crumbs;
}

export async function listDirectory(inputPath) {
  const abs = resolveInput(inputPath);
  let st;
  try { st = await fsp.stat(abs); } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') throw new HttpError(404, 'Folder not found.');
    if (err.code === 'EACCES' || err.code === 'EPERM') throw new HttpError(403, 'Permission denied for this folder.');
    throw err;
  }
  if (!st.isDirectory()) throw new HttpError(400, 'This path is not a folder.');
  let dirents;
  try {
    dirents = await fsp.readdir(abs, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'EACCES' || err.code === 'EPERM') throw new HttpError(403, 'Permission denied for this folder.');
    throw err;
  }
  const truncated = dirents.length > MAX_LIST_ENTRIES;
  dirents = dirents.slice(0, MAX_LIST_ENTRIES);
  const entries = [];
  for (const d of dirents) {
    try {
      entries.push(await buildEntry(abs, d.name));
    } catch {
      // Entry vanished or is inaccessible; skip it.
    }
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
  return {
    path: abs,
    name: path.basename(abs) || abs,
    parent: parentOf(abs),
    crumbs: makeCrumbs(abs),
    entries,
    truncated,
    total: dirents.length,
  };
}

export async function folderUsage(root) {
  let files = 0, folders = 0, bytes = 0, visited = 0, truncated = false;
  const started = Date.now();
  const stack = [root];
  while (stack.length) {
    if (visited >= 15000 || Date.now() - started > 1200) { truncated = true; break; }
    const dir = stack.pop();
    let list;
    try { list = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const d of list) {
      visited++;
      if (visited > 15000) { truncated = true; break; }
      const full = path.join(dir, d.name);
      try {
        const st = await fsp.lstat(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) { folders++; stack.push(full); }
        else { files++; bytes += st.size; }
      } catch { /* skip */ }
    }
  }
  return { files, folders, bytes, truncated };
}

export async function statPath(inputPath) {
  const abs = resolveInput(inputPath);
  let lst;
  try { lst = await fsp.lstat(abs); } catch (err) {
    if (err.code === 'ENOENT') throw new HttpError(404, 'Item not found.');
    if (err.code === 'EACCES' || err.code === 'EPERM') throw new HttpError(403, 'Permission denied.');
    throw err;
  }
  let st = lst;
  let target = null;
  let linkTarget = null;
  let broken = false;
  if (lst.isSymbolicLink()) {
    try { target = await fsp.stat(abs); st = target; linkTarget = await fsp.readlink(abs); }
    catch { broken = true; }
  }
  const isDir = !broken && st.isDirectory();
  const name = path.basename(abs) || abs;
  const cls = classify(name, isDir, st.size);
  const out = {
    path: abs,
    name,
    parent: parentOf(abs),
    isDir,
    isFile: !broken && st.isFile(),
    isSymlink: lst.isSymbolicLink(),
    linkTarget,
    broken,
    size: isDir ? 0 : st.size,
    mtimeMs: st.mtimeMs,
    birthtimeMs: st.birthtimeMs,
    ctimeMs: st.ctimeMs,
    atimeMs: st.atimeMs,
    mode: st.mode,
    permissions: (st.mode & 0o777).toString(8).padStart(3, '0'),
    readonly: false,
    ext: extOf(name),
    kind: cls.kind,
    hidden: isHiddenName(name),
  };
  try { await fsp.access(abs, 2); out.readonly = false; } catch { out.readonly = true; }
  if (isDir) {
    try {
      const children = await fsp.readdir(abs);
      out.childCount = children.length;
      out.usage = await folderUsage(abs);
    } catch { out.childCount = null; out.usage = null; }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/*  Text preview                                                       */
/* ------------------------------------------------------------------ */

export async function readText(inputPath, maxBytes = 512 * 1024) {
  const abs = resolveInput(inputPath);
  const st = await fsp.stat(abs);
  if (!st.isFile()) throw new HttpError(400, 'Not a file.');
  const cls = classify(path.basename(abs), false, st.size);
  if (cls.preview !== 'text') throw new HttpError(415, 'This file type cannot be shown as text.');
  const take = Math.min(st.size, Math.max(1024, Math.min(maxBytes, 1024 * 1024)));
  const fh = await fsp.open(abs, 'r');
  let buf;
  try {
    buf = Buffer.alloc(take);
    const { bytesRead } = await fh.read(buf, 0, take, 0);
    buf = buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
  let encoding = 'utf-8';
  let text;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    encoding = 'utf-16le';
    const even = buf.length - (buf.length % 2);
    text = new TextDecoder('utf-16le').decode(buf.subarray(2, even));
  } else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    encoding = 'utf-16be';
    const even = buf.length - (buf.length % 2);
    text = new TextDecoder('utf-16be').decode(buf.subarray(2, even));
  } else {
    const probe = buf.subarray(0, Math.min(buf.length, 8192));
    let zeros = 0, weird = 0;
    for (let i = 0; i < probe.length; i++) {
      const b = probe[i];
      if (b === 0) zeros++;
      else if (b < 8 || (b > 13 && b < 32 && b !== 27)) weird++;
    }
    if (zeros > 0 || (probe.length > 0 && weird / probe.length > 0.15)) {
      throw new HttpError(415, 'This looks like a binary file and cannot be shown as text.');
    }
    text = new TextDecoder('utf-8').decode(buf);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return {
    text,
    encoding,
    size: st.size,
    truncated: st.size > take,
    bytesRead: buf.length,
  };
}

/* ------------------------------------------------------------------ */
/*  Mutations                                                          */
/* ------------------------------------------------------------------ */

async function exists(p) {
  try { await fsp.lstat(p); return true; } catch { return false; }
}

export async function uniquePath(dir, name) {
  let candidate = path.join(dir, name);
  if (!(await exists(candidate))) return candidate;
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 1; i < 10000; i++) {
    candidate = path.join(dir, `${stem} (${i})${ext}`);
    if (!(await exists(candidate))) return candidate;
  }
  throw new HttpError(409, 'Could not find a free name at the destination.');
}

export async function createEntry({ dir, name, type = 'folder' }) {
  const parent = resolveInput(dir);
  const clean = validateName(name);
  if (type !== 'folder' && type !== 'file') throw new HttpError(400, 'Unsupported entry type.');
  assertWritableDir(parent);
  let pst;
  try { pst = await fsp.stat(parent); } catch { throw new HttpError(404, 'Destination folder not found.'); }
  if (!pst.isDirectory()) throw new HttpError(400, 'Destination is not a folder.');
  const target = path.join(parent, clean);
  try {
    if (type === 'folder') {
      await fsp.mkdir(target);
    } else {
      const fh = await fsp.open(target, 'wx');
      await fh.close();
    }
  } catch (err) {
    if (err.code === 'EEXIST') throw new HttpError(409, `"${clean}" already exists here.`);
    if (err.code === 'EACCES' || err.code === 'EPERM') throw new HttpError(403, 'Permission denied.');
    throw err;
  }
  return { path: target, name: clean, isDir: type === 'folder' };
}

export async function renamePath(inputPath, newNameRaw) {
  const src = resolveInput(inputPath);
  const newName = validateName(newNameRaw);
  assertRemovable(src);
  let lst;
  try { lst = await fsp.lstat(src); } catch {
    if (!(await exists(src))) throw new HttpError(404, 'Item not found.');
    throw new HttpError(403, 'Could not access this item.');
  }
  const parent = path.dirname(src);
  assertWritableDir(parent);
  const oldName = path.basename(src);
  if (newName === oldName) return { path: src, name: newName, unchanged: true };
  const target = path.join(parent, newName);
  const caseOnly = IS_WIN && newName.toLowerCase() === oldName.toLowerCase();
  if (!caseOnly && await exists(target)) throw new HttpError(409, `"${newName}" already exists in this folder.`);
  try {
    await fsp.rename(src, target);
  } catch (err) {
    if (err.code === 'EEXIST' || err.code === 'EPERM' || err.code === 'EACCES') {
      if (err.code === 'EPERM' && IS_WIN) {
        // On Windows a case-only rename can fail if the name is locked; try via temp name.
        if (caseOnly) {
          const tmp = path.join(parent, `.atlas-rename-${crypto.randomUUID()}`);
          await fsp.rename(src, tmp);
          try { await fsp.rename(tmp, target); }
          catch (e2) { await fsp.rename(tmp, src).catch(() => {}); throw e2; }
        } else {
          throw new HttpError(403, 'The item may be open in another program.');
        }
      } else {
        throw new HttpError(409, `Could not rename: "${newName}" may already exist.`);
      }
    } else {
      throw err;
    }
  }
  return { path: target, oldPath: src, name: newName, isDir: lst.isDirectory() };
}

async function copyOne(src, dest) {
  const lst = await fsp.lstat(src);
  if (lst.isSymbolicLink()) {
    const link = await fsp.readlink(src);
    await fsp.symlink(link, dest);
    return;
  }
  await fsp.cp(src, dest, { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true, verbatimSymlinks: true });
}

export async function transferPaths({ sources, destDir, mode }) {
  if (!Array.isArray(sources) || sources.length === 0) throw new HttpError(400, 'No items selected.');
  if (sources.length > 500) throw new HttpError(400, 'Too many items in one operation (max 500).');
  if (mode !== 'copy' && mode !== 'move') throw new HttpError(400, 'Mode must be copy or move.');
  const dest = resolveInput(destDir);
  let dst;
  try { dst = await fsp.stat(dest); } catch { throw new HttpError(404, 'Destination folder not found.'); }
  if (!dst.isDirectory()) throw new HttpError(400, 'Destination is not a folder.');
  assertWritableDir(dest);

  const done = [];
  const errors = [];
  for (const raw of sources) {
    let src;
    try {
      src = resolveInput(raw);
      if (isInside(src, trashDir())) throw new HttpError(403, 'Items in Trash cannot be copied or moved from here.');
      const st = await fsp.lstat(src);
      if (mode === 'move') {
        assertRemovable(src);
        if (samePath(path.dirname(src), dest)) { done.push({ from: src, to: src, skipped: true, mode }); continue; }
      }
      const srcIsDir = st.isDirectory() || (st.isSymbolicLink() && (await fsp.stat(src).catch(() => null))?.isDirectory());
      if (srcIsDir && isInside(dest, src)) {
        throw new HttpError(400, 'A folder cannot be copied or moved inside itself.');
      }
      if (mode === 'move' && isInside(dest, src)) {
        throw new HttpError(400, 'A folder cannot be moved inside itself.');
      }
      const target = await uniquePath(dest, path.basename(src));
      // Destination safety: resolved real parent should not be protected.
      assertWritableDir(dest);
      if (mode === 'copy') await copyOne(src, target);
      else await movePath(src, target);
      done.push({ from: src, to: target, mode });
    } catch (err) {
      errors.push({ path: typeof raw === 'string' ? raw : String(raw), error: err instanceof HttpError ? err.message : (err.message || 'Operation failed.'), code: err.code });
    }
  }
  return { done, errors };
}

/* ------------------------------------------------------------------ */
/*  Upload                                                             */
/* ------------------------------------------------------------------ */

export async function receiveUpload(req, { dir, name, relative }) {
  const dest = resolveInput(dir);
  assertWritableDir(dest);
  let dst;
  try { dst = await fsp.stat(dest); } catch { throw new HttpError(404, 'Destination folder not found.'); }
  if (!dst.isDirectory()) throw new HttpError(400, 'Destination is not a folder.');

  let relParts = [];
  let fileName;
  if (relative) {
    relParts = validateRelativePath(relative);
    if (relParts.length === 0) throw new HttpError(400, 'Invalid upload path.');
    fileName = relParts.pop();
  } else {
    fileName = validateName(name);
  }
  if (!fileName) throw new HttpError(400, 'A file name is required.');
  const targetDir = relParts.length ? path.join(dest, ...relParts) : dest;
  if (!isInside(targetDir, dest)) throw new HttpError(400, 'Invalid upload path.');
  if (relParts.length) await fsp.mkdir(targetDir, { recursive: true });
  // Resolve symlinked subfolders so uploads can never escape into protected locations.
  const realDir = await fsp.realpath(targetDir);
  const realDest = await fsp.realpath(dest);
  if (!isInside(realDir, realDest)) throw new HttpError(403, 'Upload target resolves outside the destination folder.');
  assertWritableDir(realDir);

  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) throw new HttpError(413, 'File is larger than the 20 GB upload limit.');

  const target = await uniquePath(targetDir, fileName);
  const tmp = path.join(targetDir, `.atlas-upload-${crypto.randomUUID()}.part`);
  let size = 0;
  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      size += chunk.length;
      if (size > MAX_UPLOAD_BYTES) cb(new HttpError(413, 'File is larger than the 20 GB upload limit.'));
      else cb(null, chunk);
    },
  });
  try {
    await pipeline(req, limiter, createWriteStream(tmp, { flags: 'wx' }));
    try {
      await fsp.rename(tmp, target);
    } catch (err) {
      if (err.code === 'EEXIST' || err.code === 'EPERM') {
        const alt = await uniquePath(targetDir, fileName);
        await fsp.rename(tmp, alt);
        return { path: alt, name: path.basename(alt), dir: targetDir, size };
      }
      throw err;
    }
    return { path: target, name: path.basename(target), dir: targetDir, size };
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    if (err instanceof HttpError) throw err;
    if (err.code === 'ECONNRESET' || err.code === 'ERR_STREAM_PREMATURE_CLOSE') throw new HttpError(400, 'Upload was interrupted.');
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/*  Search                                                             */
/* ------------------------------------------------------------------ */

export async function searchFiles(inputPath, query, limit = 200) {
  const base = resolveInput(inputPath);
  const q = String(query || '').trim();
  if (!q) throw new HttpError(400, 'Enter something to search for.');
  if (q.length > 256) throw new HttpError(400, 'Search query is too long.');
  const needle = q.toLowerCase();
  const max = Math.max(1, Math.min(Number(limit) || 200, 500));
  let rootStat;
  try { rootStat = await fsp.stat(base); } catch { throw new HttpError(404, 'Search folder not found.'); }
  if (!rootStat.isDirectory()) throw new HttpError(400, 'Search location must be a folder.');

  const queue = [base];
  const results = [];
  let scanned = 0;
  let dirsVisited = 0;
  let truncated = false;
  const started = Date.now();
  const trash = trashDir();

  while (queue.length) {
    if (results.length >= max || dirsVisited >= 8000 || Date.now() - started > 3500) { truncated = true; break; }
    const dir = queue.shift();
    dirsVisited++;
    let list;
    try { list = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    list.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    for (const d of list) {
      const full = path.join(dir, d.name);
      if (isInside(full, trash)) continue;
      scanned++;
      let lst;
      try { lst = await fsp.lstat(full); } catch { continue; }
      if (lst.isSymbolicLink()) {
        if (d.name.toLowerCase().includes(needle)) {
          try {
            const entry = await buildEntry(dir, d.name, lst);
            entry.relativePath = path.relative(base, full);
            entry.inSearch = true;
            results.push(entry);
          } catch { /* skip */ }
        }
        continue;
      }
      if (d.name.toLowerCase().includes(needle)) {
        try {
          const entry = await buildEntry(dir, d.name, lst);
          entry.relativePath = path.relative(base, full);
          entry.inSearch = true;
          results.push(entry);
        } catch { /* skip */ }
        if (results.length >= max) { truncated = true; break; }
      }
      if (lst.isDirectory()) queue.push(full);
      if (scanned >= 60000 || Date.now() - started > 3500) { truncated = true; break; }
    }
  }
  results.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
  return { base, query: q, results, truncated, scanned, foldersSearched: dirsVisited };
}

/* ------------------------------------------------------------------ */
/*  Streams / downloads / open                                         */
/* ------------------------------------------------------------------ */

export async function resolveExisting(inputPath) {
  const abs = resolveInput(inputPath);
  let st;
  try { st = await fsp.lstat(abs); } catch (err) {
    if (err.code === 'ENOENT') throw new HttpError(404, 'Item not found.');
    if (err.code === 'EACCES' || err.code === 'EPERM') throw new HttpError(403, 'Permission denied.');
    throw err;
  }
  return { abs, stat: st, name: path.basename(abs) || abs };
}

export async function openWithDefaultApp(inputPath) {
  const { abs, stat } = await resolveExisting(inputPath);
  if (stat.isSymbolicLink()) {
    try { await fsp.stat(abs); } catch { throw new HttpError(400, 'This shortcut points to a missing item.'); }
  }
  let cmd, args;
  if (IS_WIN) {
    const b64 = Buffer.from(abs, 'utf8').toString('base64');
    const script = `$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')); Start-Process -LiteralPath $p`;
    cmd = 'powershell.exe';
    args = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script];
  } else if (IS_MAC) {
    cmd = 'open';
    args = [abs];
  } else {
    cmd = 'xdg-open';
    args = [abs];
  }
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    throw new HttpError(500, 'Could not launch the system file handler.');
  }
  return { opened: true, path: abs };
}

export { MAX_UPLOAD_BYTES, exists };
