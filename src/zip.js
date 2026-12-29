import { createReadStream, createWriteStream, promises as fsp } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import path from 'node:path';
import { HttpError } from './http.js';
import { validateName } from './security.js';

/* ------------------------------------------------------------------ */
/*  CRC32                                                              */
/* ------------------------------------------------------------------ */

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

class Crc32 {
  constructor() { this.crc = 0xffffffff; }
  update(buf) {
    let c = this.crc;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    this.crc = c >>> 0;
  }
  digest() { return (this.crc ^ 0xffffffff) >>> 0; }
}

/* ------------------------------------------------------------------ */
/*  ZIP creation                                                       */
/* ------------------------------------------------------------------ */

const ZIP_LIMIT_BYTES = 4_000_000_000;
const ZIP_LIMIT_ENTRIES = 50_000;
const STORE_EXT = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.heic', '.mp3', '.m4a', '.aac', '.ogg', '.opus',
  '.mp4', '.m4v', '.webm', '.mov', '.mkv', '.avi', '.zip', '.gz', '.7z', '.rar', '.bz2', '.xz', '.pdf',
  '.docx', '.xlsx', '.pptx', '.apk', '.jar', '.woff', '.woff2',
]);

function dosDateTime(ms) {
  const d = new Date(ms || Date.now());
  let year = d.getFullYear();
  if (year < 1980) return { time: 0, date: (1 << 5) | 1 };
  if (year > 2107) year = 2107;
  const time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() / 2) & 31);
  const date = (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  return { time, date };
}

async function collectEntries(folderPath, rootName) {
  const entries = [];
  let totalBytes = 0;

  async function add(fullPath, archiveName) {
    if (entries.length >= ZIP_LIMIT_ENTRIES) throw new HttpError(413, `Folder has more than ${ZIP_LIMIT_ENTRIES.toLocaleString()} items and is too large to archive here.`);
    let st;
    try { st = await fsp.lstat(fullPath); } catch { return; }
    if (st.isSymbolicLink()) return; // Never follow links while archiving.
    if (st.isDirectory()) {
      entries.push({ fullPath, archiveName: archiveName.replace(/\/+$/, '') + '/', isDir: true, size: 0, mtimeMs: st.mtimeMs });
      let children = [];
      try { children = await fsp.readdir(fullPath, { withFileTypes: true }); } catch { /* skip unreadable */ }
      children.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
      for (const child of children) await add(path.join(fullPath, child.name), `${archiveName.replace(/\/+$/, '')}/${child.name}`);
    } else if (st.isFile()) {
      totalBytes += st.size;
      if (totalBytes > ZIP_LIMIT_BYTES) throw new HttpError(413, 'Folder is larger than 4 GB, which is the limit for browser downloads. Try zipping a subfolder instead.');
      const ext = path.extname(archiveName).toLowerCase();
      entries.push({ fullPath, archiveName, isDir: false, size: st.size, mtimeMs: st.mtimeMs, compress: !STORE_EXT.has(ext) });
    }
  }

  const root = await fsp.lstat(folderPath);
  if (root.isDirectory()) await add(folderPath, rootName);
  else await add(folderPath, rootName);
  return { entries, totalBytes };
}

function makeLocalHeader(entry, method, flags) {
  const nameBuf = Buffer.from(entry.archiveName, 'utf8');
  const { time, date } = dosDateTime(entry.mtimeMs);
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt16LE(flags, 6);
  h.writeUInt16LE(method, 8);
  h.writeUInt16LE(time, 10);
  h.writeUInt16LE(date, 12);
  // crc + sizes are zero; files use a trailing data descriptor.
  h.writeUInt16LE(nameBuf.length, 26);
  h.writeUInt16LE(0, 28);
  return { header: Buffer.concat([h, nameBuf]), nameBuf, time, date };
}

function makeCentralHeader(c) {
  const h = Buffer.alloc(46);
  h.writeUInt32LE(0x02014b50, 0);
  h.writeUInt16LE(0x0314, 4); // made by: Unix, v2.0
  h.writeUInt16LE(20, 6);
  h.writeUInt16LE(c.flags, 8);
  h.writeUInt16LE(c.method, 10);
  h.writeUInt16LE(c.time, 12);
  h.writeUInt16LE(c.date, 14);
  h.writeUInt32LE(c.crc >>> 0, 16);
  h.writeUInt32LE(c.compSize >>> 0, 20);
  h.writeUInt32LE(c.uncompSize >>> 0, 24);
  h.writeUInt16LE(c.nameBuf.length, 28);
  // extra len, comment len, disk start, internal attrs are zero
  h.writeUInt32LE((c.isDir ? 0o040755 : 0o100644) * 0x10000 + (c.isDir ? 0x10 : 0), 38);
  h.writeUInt32LE(c.offset >>> 0, 42);
  return Buffer.concat([h, c.nameBuf]);
}

/**
 * Stream a ZIP archive of `folderPath` to `outStream`.
 * Throws before writing if the folder is too large for a standard ZIP.
 */
export async function writeZip(folderPath, folderName, outStream) {
  const rootName = validateName(folderName || 'folder');
  const { entries } = await collectEntries(folderPath, rootName);
  if (entries.length >= 65535) throw new HttpError(413, 'Too many files for a standard ZIP archive.');

  let offset = 0;
  let aborted = false;
  const onClose = () => { aborted = true; };
  outStream.on('close', onClose);

  const write = (buf) => new Promise((resolve, reject) => {
    if (aborted || outStream.destroyed) {
      reject(new HttpError(499, 'Download cancelled.'));
      return;
    }
    const ok = outStream.write(buf, (err) => { if (err) reject(err); });
    offset += buf.length;
    if (ok) resolve();
    else outStream.once('drain', resolve);
  });

  try {
    const central = [];
    for (const entry of entries) {
      const localOffset = offset;
      if (entry.isDir || entry.size === 0) {
        const { time, date } = dosDateTime(entry.mtimeMs);
        const { header, nameBuf } = makeLocalHeader(entry, 0, 0x0800);
        await write(header);
        central.push({ nameBuf, flags: 0x0800, method: 0, time, date, crc: 0, compSize: 0, uncompSize: 0, isDir: entry.isDir, offset: localOffset });
        continue;
      }

      const method = entry.compress ? 8 : 0;
      const flags = 0x0808; // UTF-8 names + data descriptor
      const { header, nameBuf, time, date } = makeLocalHeader(entry, method, flags);
      await write(header);

      const crc = new Crc32();
      let uncompSize = 0;
      let compSize = 0;

      if (method === 0) {
        for await (const chunk of createReadStream(entry.fullPath)) {
          crc.update(chunk);
          uncompSize += chunk.length;
          compSize += chunk.length;
          await write(chunk);
        }
      } else {
        const input = createReadStream(entry.fullPath);
        const meter = new Transform({
          transform(chunk, _enc, cb) {
            crc.update(chunk);
            uncompSize += chunk.length;
            cb(null, chunk);
          },
        });
        const deflate = zlib.createDeflateRaw({ level: 6 });
        input.on('error', (e) => deflate.destroy(e));
        meter.on('error', (e) => deflate.destroy(e));
        input.pipe(meter).pipe(deflate);
        for await (const chunk of deflate) {
          compSize += chunk.length;
          await write(chunk);
        }
      }

      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc.digest(), 4);
      dd.writeUInt32LE(compSize >>> 0, 8);
      dd.writeUInt32LE(uncompSize >>> 0, 12);
      await write(dd);

      central.push({ nameBuf, flags, method, time, date, crc: crc.digest(), compSize, uncompSize, isDir: false, offset: localOffset });
    }

    const cdStart = offset;
    for (const c of central) await write(makeCentralHeader(c));
    const cdSize = offset - cdStart;
    if (offset + 22 > 0xffffffff) throw new HttpError(413, 'Archive is too large.');
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(central.length, 8);
    eocd.writeUInt16LE(central.length, 10);
    eocd.writeUInt32LE(cdSize >>> 0, 12);
    eocd.writeUInt32LE(cdStart >>> 0, 16);
    eocd.writeUInt16LE(0, 20);
    await write(eocd);
  } finally {
    outStream.off('close', onClose);
  }
}

/* ------------------------------------------------------------------ */
/*  ZIP extraction                                                     */
/* ------------------------------------------------------------------ */

const EXTRACT_LIMIT_ENTRIES = 20_000;
const EXTRACT_LIMIT_TOTAL = 4_000_000_000;
const EXTRACT_LIMIT_ENTRY = 2_000_000_000;

function safeZipSegments(rawName) {
  let name = rawName.replace(/\\/g, '/');
  const isDir = name.endsWith('/');
  name = name.replace(/\/+$/, '');
  if (!name) throw new HttpError(400, 'Archive contains an entry with an empty name.');
  if (/^[a-zA-Z]:/.test(name) || name.startsWith('/')) throw new HttpError(400, 'Archive contains an unsafe absolute path.');
  const parts = name.split('/');
  const clean = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') throw new HttpError(400, 'Archive contains an unsafe path ("..").');
    clean.push(validateName(part));
  }
  if (clean.length === 0) throw new HttpError(400, 'Archive contains an unsafe path.');
  return { parts: clean, isDir };
}

function readU64(buf, off) {
  return Number(buf.readBigUInt64LE(off));
}

async function pathExists(p) {
  try { await fsp.lstat(p); return true; } catch { return false; }
}

async function uniqueDir(parent, name) {
  let candidate = path.join(parent, name);
  if (!(await pathExists(candidate))) return candidate;
  for (let i = 2; i < 10000; i++) {
    candidate = path.join(parent, `${name} (${i})`);
    if (!(await pathExists(candidate))) return candidate;
  }
  throw new HttpError(409, 'Could not find a free folder name for extraction.');
}

/** Extract a .zip next to itself into a new folder. Returns info about the new folder. */
export async function extractZip(zipPath, { folderName } = {}) {
  const stat = await fsp.stat(zipPath);
  if (!stat.isFile()) throw new HttpError(400, 'Archive is not a file.');
  if (stat.size < 22) throw new HttpError(400, 'This is not a valid ZIP archive.');
  if (stat.size > 4_500_000_000) throw new HttpError(413, 'Archive is too large to extract here.');

  const fh = await fsp.open(zipPath, 'r');
  try {
    const tailLen = Math.min(stat.size, 65557);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, stat.size - tailLen);
    let eocdPos = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocdPos = i; break; }
    }
    if (eocdPos < 0) throw new HttpError(400, 'This is not a valid ZIP archive.');
    const diskNo = tail.readUInt16LE(eocdPos + 4);
    const cdDisk = tail.readUInt16LE(eocdPos + 6);
    const countDisk = tail.readUInt16LE(eocdPos + 8);
    const countTotal = tail.readUInt16LE(eocdPos + 10);
    const cdSize = tail.readUInt32LE(eocdPos + 12);
    const cdOffset = tail.readUInt32LE(eocdPos + 16);
    if (diskNo !== 0 || cdDisk !== 0 || countDisk !== countTotal) throw new HttpError(400, 'Multi-volume ZIP archives are not supported.');
    if (countTotal === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new HttpError(400, 'ZIP64 archives are not supported for extraction.');
    if (countTotal > EXTRACT_LIMIT_ENTRIES) throw new HttpError(413, `Archive has too many entries (limit ${EXTRACT_LIMIT_ENTRIES.toLocaleString()}).`);
    if (cdOffset + cdSize > stat.size) throw new HttpError(400, 'Archive is corrupt (bad central directory).');
    if (cdSize > 64 * 1024 * 1024) throw new HttpError(413, 'Archive index is too large.');

    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    let p = 0;
    let entries = [];
    let totalUncompressed = 0;
    const seen = new Map();
    for (let i = 0; i < countTotal; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw new HttpError(400, 'Archive is corrupt (central directory).');
      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      const crc = cd.readUInt32LE(p + 16);
      const compSize = cd.readUInt32LE(p + 20);
      const uncompSize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      const localOffset = cd.readUInt32LE(p + 42);
      if (p + 46 + nameLen + extraLen + commentLen > cd.length) throw new HttpError(400, 'Archive is corrupt (entry header).');
      const rawName = cd.subarray(p + 46, p + 46 + nameLen).toString(flags & 0x0800 ? 'utf8' : 'latin1');
      p += 46 + nameLen + extraLen + commentLen;

      if (flags & 0x0001) throw new HttpError(400, 'Password-protected ZIP archives are not supported.');
      if (method !== 0 && method !== 8) throw new HttpError(400, `Unsupported ZIP compression method (${method}).`);
      if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) throw new HttpError(400, 'ZIP64 entries are not supported.');
      if (rawName.includes('\0')) throw new HttpError(400, 'Archive contains an invalid file name.');
      if (uncompSize > EXTRACT_LIMIT_ENTRY) throw new HttpError(413, 'Archive contains a single file larger than 2 GB.');
      totalUncompressed += uncompSize;
      if (totalUncompressed > EXTRACT_LIMIT_TOTAL) throw new HttpError(413, 'Archive expands to more than 4 GB.');

      const { parts, isDir } = safeZipSegments(rawName);
      // Reject entries whose parent path is currently a file or which collide with earlier entries.
      const key = parts.join('/').toLowerCase();
      for (let k = 1; k < parts.length; k++) {
        const parentKey = parts.slice(0, k).join('/').toLowerCase();
        const parent = seen.get(parentKey);
        if (parent && !parent.isDir) throw new HttpError(400, 'Archive contains conflicting file and folder names.');
      }
      const existing = seen.get(key);
      if (existing && (!existing.isDir || !isDir)) throw new HttpError(400, 'Archive contains duplicate entries.');
      seen.set(key, { isDir });

      entries.push({ parts, isDir, method, crc, compSize, uncompSize, localOffset });
    }

    // If every entry lives inside one shared top-level folder, unwrap it so the
    // destination folder (already named after the archive) doesn't nest twice.
    let unwrappedRoot = false;
    if (entries.length > 0 && entries.some((e) => e.parts.length > 1)) {
      const top = entries[0].parts[0];
      if (entries.every((e) => e.parts[0] === top)) {
        entries = entries
          .map((e) => ({ ...e, parts: e.parts.slice(1) }))
          .filter((e) => e.parts.length > 0);
        unwrappedRoot = true;
      }
    }

    const baseNameRaw = folderName || path.basename(zipPath, path.extname(zipPath)) || 'Extracted';
    let baseName;
    try { baseName = validateName(baseNameRaw); } catch { baseName = 'Extracted'; }
    const parentDir = path.dirname(zipPath);
    const outDir = await uniqueDir(parentDir, baseName);
    await fsp.mkdir(outDir, { recursive: false });

    let fileCount = 0;
    let folderCount = unwrappedRoot ? 1 : 0;
    try {
      const header = Buffer.alloc(30);
      for (const entry of entries) {
        const dest = path.join(outDir, ...entry.parts);
        if (entry.isDir) {
          await fsp.mkdir(dest, { recursive: true });
          folderCount++;
          continue;
        }
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        // Read + validate the local header to find where file data begins.
        if (entry.localOffset + 30 > stat.size) throw new Error('bad local header offset');
        await fh.read(header, 0, 30, entry.localOffset);
        if (header.readUInt32LE(0) !== 0x04034b50) throw new Error('bad local header signature');
        const localNameLen = header.readUInt16LE(26);
        const localExtraLen = header.readUInt16LE(28);
        const dataStart = entry.localOffset + 30 + localNameLen + localExtraLen;
        if (dataStart + entry.compSize > stat.size) throw new Error('file data extends past end of archive');

        if (entry.compSize === 0) {
          if (entry.uncompSize !== 0) throw new Error('file data is missing');
          await fsp.writeFile(dest, Buffer.alloc(0));
          fileCount++;
          continue;
        }

        const crc = new Crc32();
        let written = 0;
        const meter = new Transform({
          transform(chunk, _enc, cb) {
            written += chunk.length;
            if (written > entry.uncompSize) { cb(new Error('file is larger than declared')); return; }
            crc.update(chunk);
            cb(null, chunk);
          },
        });
        const src = createReadStream(zipPath, { start: dataStart, end: dataStart + entry.compSize - 1 });
        const out = createWriteStream(dest, { flags: 'wx' });
        if (entry.method === 8) await pipeline(src, zlib.createInflateRaw(), meter, out);
        else await pipeline(src, meter, out);

        if (written !== entry.uncompSize) throw new Error('file size mismatch');
        if (crc.digest() !== entry.crc) throw new Error('CRC mismatch for ' + entry.parts.join('/'));
        fileCount++;
      }
    } catch (err) {
      await fsp.rm(outDir, { recursive: true, force: true }).catch(() => {});
      throw new HttpError(400, `Could not extract archive: ${err.message}`);
    }

    return { destPath: outDir, folderName: path.basename(outDir), files: fileCount, folders: folderCount };
  } finally {
    await fh.close().catch(() => {});
  }
}
