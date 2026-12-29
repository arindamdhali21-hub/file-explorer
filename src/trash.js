import { promises as fsp } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError } from './http.js';
import { trashDir, dataDir, assertRemovable, isInside } from './security.js';

const ID_RE = /^[a-f0-9-]{36}$/;

async function pathExists(p) {
  try {
    await fsp.lstat(p);
    return true;
  } catch {
    return false;
  }
}

export async function ensureTrash() {
  await fsp.mkdir(trashDir(), { recursive: true });
}

async function uniquePath(dir, name) {
  let candidate = path.join(dir, name);
  if (!(await pathExists(candidate))) return candidate;
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 1; i < 10000; i++) {
    candidate = path.join(dir, `${stem} (${i})${ext}`);
    if (!(await pathExists(candidate))) return candidate;
  }
  throw new HttpError(409, 'Could not find a free name at the destination.');
}

/** Move a path, falling back to copy + delete across drives. */
export async function movePath(source, target) {
  try {
    await fsp.rename(source, target);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    await fsp.cp(source, target, { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true, verbatimSymlinks: true });
    await fsp.rm(source, { recursive: true, force: true });
  }
}

async function moveAcrossVolumesSafe(source, target) {
  return movePath(source, target);
}

export async function trashItem(sourcePath) {
  assertRemovable(sourcePath);
  if (isInside(sourcePath, trashDir())) throw new HttpError(403, 'Items already in Trash cannot be trashed again.');
  let stat;
  try {
    stat = await fsp.lstat(sourcePath);
  } catch (err) {
    if (err.code === 'ENOENT') throw new HttpError(404, 'Item no longer exists.');
    throw err;
  }
  await ensureTrash();
  const id = crypto.randomUUID();
  const dir = path.join(trashDir(), id);
  await fsp.mkdir(dir, { recursive: true });
  const payload = path.join(dir, 'content');
  const meta = {
    id,
    name: path.basename(sourcePath),
    originalPath: sourcePath,
    deletedAt: new Date().toISOString(),
    isDir: stat.isDirectory(),
    isSymlink: stat.isSymbolicLink(),
    size: stat.isDirectory() ? null : stat.size,
  };
  try {
    await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
    await moveAcrossVolumesSafe(sourcePath, payload);
  } catch (err) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  return meta;
}

export async function listTrash() {
  let names = [];
  try {
    names = await fsp.readdir(trashDir());
  } catch (err) {
    if (err.code === 'ENOENT') return { items: [], totalSize: 0 };
    throw err;
  }
  const items = [];
  for (const name of names) {
    if (!ID_RE.test(name)) continue;
    const dir = path.join(trashDir(), name);
    try {
      const meta = JSON.parse(await fsp.readFile(path.join(dir, 'meta.json'), 'utf8'));
      if (!meta || meta.id !== name) continue;
      // Repair size for files if missing; folder sizes remain null (displayed as "Folder").
      if (!meta.isDir && meta.size == null) {
        try { meta.size = (await fsp.lstat(path.join(dir, 'content'))).size; } catch { meta.size = 0; }
      }
      items.push(meta);
    } catch {
      // Ignore incomplete or foreign folders.
    }
  }
  items.sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)));
  return { items, totalSize: items.reduce((n, it) => n + (Number(it.size) || 0), 0) };
}

export async function restoreItems(ids) {
  if (!Array.isArray(ids) || ids.length === 0) throw new HttpError(400, 'No items selected.');
  const restored = [];
  const errors = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      errors.push({ id, error: 'Invalid Trash item.' });
      continue;
    }
    const dir = path.join(trashDir(), id);
    const payload = path.join(dir, 'content');
    try {
      const meta = JSON.parse(await fsp.readFile(path.join(dir, 'meta.json'), 'utf8'));
      if (!meta || meta.id !== id) throw new Error('Trash record is missing.');
      if (typeof meta.originalPath !== 'string' || !path.isAbsolute(meta.originalPath)) throw new Error('Original location is invalid.');
      if (isInside(meta.originalPath, trashDir())) throw new Error('Cannot restore into Trash.');
      if (isInside(meta.originalPath, dataDir())) throw new Error('Cannot restore into the app data folder.');
      if (!(await pathExists(payload))) throw new Error('Trashed content is missing.');
      const parent = path.dirname(meta.originalPath);
      await fsp.mkdir(parent, { recursive: true });
      const target = await uniquePath(parent, path.basename(meta.originalPath));
      await moveAcrossVolumesSafe(payload, target);
      await fsp.rm(dir, { recursive: true, force: true });
      restored.push({ id, path: target, name: path.basename(target) });
    } catch (err) {
      errors.push({ id, error: err.message || 'Could not restore item.' });
    }
  }
  return { restored, errors };
}

export async function permanentlyDelete(ids) {
  if (!Array.isArray(ids) || ids.length === 0) throw new HttpError(400, 'No items selected.');
  let removed = 0;
  for (const id of ids) {
    if (typeof id !== 'string' || !ID_RE.test(id)) continue;
    const dir = path.join(trashDir(), id);
    // Skip .tmp cleanup folders used by in-flight requests.
    if (!isInside(dir, trashDir()) || path.dirname(dir) !== path.resolve(trashDir())) continue;
    try {
      await fsp.rm(dir, { recursive: true, force: true });
      removed++;
    } catch {
      // Keep going; report count of removed entries.
    }
  }
  return { removed };
}

export async function emptyTrash() {
  await ensureTrash();
  let names = [];
  try {
    names = await fsp.readdir(trashDir());
  } catch {
    return { removed: 0 };
  }
  let removed = 0;
  for (const name of names) {
    try {
      await fsp.rm(path.join(trashDir(), name), { recursive: true, force: true });
      removed++;
    } catch {
      // Best effort for locked entries.
    }
  }
  return { removed };
}
