import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fsp, createReadStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import {
  HttpError, json, readJsonBody, extOf, SAFE_INLINE_TYPES, streamFile, contentDisposition,
} from './src/http.js';
import {
  IS_WIN, trashDir, dataDir, resolveInput, assertWritableDir, APP_ROOT,
} from './src/security.js';
import {
  listDirectory, statPath, readText, createEntry, renamePath, transferPaths, receiveUpload,
  searchFiles, resolveExisting, openWithDefaultApp, MAX_UPLOAD_BYTES,
} from './src/files.js';
import {
  trashItem, listTrash, restoreItems, permanentlyDelete, emptyTrash,
} from './src/trash.js';
import { writeZip, extractZip } from './src/zip.js';
import {
  getOverview, getStats, getDisks, getProcesses, killProcess,
} from './src/system.js';

const PUBLIC_DIR = path.join(APP_ROOT, 'public');

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "frame-src 'self' blob:",
  "connect-src 'self'",
  "font-src 'self' data:",
  "object-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/* ------------------------------------------------------------------ */
/*  Request guards                                                     */
/* ------------------------------------------------------------------ */

function allowedHostnames() {
  const names = new Set(['localhost', '127.0.0.1', '[::1]', '::1', os.hostname().toLowerCase()]);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4') names.add(a.address.toLowerCase());
      if (a.family === 'IPv6' && a.address) names.add(`[${a.address.toLowerCase()}]`);
    }
  }
  return names;
}

function requestHostname(req) {
  const raw = String(req.headers.host || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) return raw.slice(0, raw.indexOf(']') + 1);
  return raw.split(':')[0];
}

function guardRequest(req) {
  const host = String(req.headers.host || '').trim();
  const hostname = requestHostname(req);
  const allow = allowedHostnames();
  const extra = process.env.ATLAS_ALLOWED_HOST;
  if (extra) for (const h of extra.split(',')) allow.add(h.trim().toLowerCase());
  if (!host || !allow.has(hostname)) throw new HttpError(403, 'Invalid Host header.', 'BAD_HOST');

  const origin = req.headers.origin;
  if (origin) {
    let ok = false;
    try {
      const u = new URL(origin);
      ok = (u.protocol === 'http:' || u.protocol === 'https:') && u.host.toLowerCase() === host.toLowerCase();
    } catch { ok = false; }
    if (!ok) throw new HttpError(403, 'Cross-origin requests are not allowed.', 'BAD_ORIGIN');
  }
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') {
    throw new HttpError(403, 'Cross-site requests are not allowed.', 'BAD_SITE');
  }
}

function requireClient(req) {
  if (req.headers['x-atlas-client'] !== 'web') {
    throw new HttpError(403, 'Missing Atlas client header.', 'NO_CLIENT_HEADER');
  }
}

/* ------------------------------------------------------------------ */
/*  Static files                                                       */
/* ------------------------------------------------------------------ */

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
  let rel = pathname === '/' ? '/index.html' : pathname;
  try { rel = decodeURIComponent(rel); } catch { throw new HttpError(400, 'Bad path.'); }
  if (rel.includes('\0')) throw new HttpError(400, 'Bad path.');
  const abs = path.resolve(PUBLIC_DIR, '.' + rel);
  if (abs !== PUBLIC_DIR && !abs.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(404, 'Not found.');
  let stat;
  try { stat = await fsp.stat(abs); } catch { throw new HttpError(404, 'Not found.'); }
  if (stat.isDirectory()) {
    const idx = path.join(abs, 'index.html');
    try { stat = await fsp.stat(idx); } catch { throw new HttpError(404, 'Not found.'); }
    rel = path.relative(PUBLIC_DIR, idx);
  }
  const fileAbs = path.resolve(PUBLIC_DIR, '.' + (rel.startsWith('/') ? rel : '/' + rel));
  let finalStat;
  try { finalStat = await fsp.stat(fileAbs); } catch { throw new HttpError(404, 'Not found.'); }
  if (!finalStat.isFile()) throw new HttpError(404, 'Not found.');
  const ext = extOf(fileAbs);
  const headers = {
    'Content-Type': STATIC_MIME[ext] || 'application/octet-stream',
    'Content-Length': finalStat.size,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  if (ext === '.html') {
    headers['Content-Security-Policy'] = PAGE_CSP;
    headers['X-Frame-Options'] = 'DENY';
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  await new Promise((resolve, reject) => {
    const stream = createReadStream(fileAbs);
    stream.on('error', reject);
    res.on('close', () => stream.destroy());
    res.on('finish', resolve);
    stream.pipe(res);
  });
}

/* ------------------------------------------------------------------ */
/*  Bootstrap                                                          */
/* ------------------------------------------------------------------ */

const HOME = os.homedir();

async function dirExists(p) {
  try { return (await fsp.stat(p)).isDirectory(); } catch { return false; }
}

async function quickLinks() {
  const candidates = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos'];
  const oneDriveRoots = [process.env.OneDrive, process.env.OneDriveConsumer, process.env.OneDriveCommercial]
    .filter(Boolean).filter((v, i, a) => a.indexOf(v) === i);
  const links = [{ id: 'home', name: 'Home', path: HOME, icon: 'home' }];
  for (const name of candidates) {
    let found = null;
    for (const base of [HOME, ...oneDriveRoots]) {
      const p = path.join(base, name);
      if (await dirExists(p)) { found = p; break; }
    }
    if (found) links.push({ id: name.toLowerCase(), name, path: found, icon: name.toLowerCase() });
  }
  return links;
}

async function buildBootstrap() {
  const overview = getOverview();
  let trashCount = 0;
  try { trashCount = (await listTrash()).items.length; } catch { /* ignore */ }
  return {
    app: 'Atlas',
    version: '1.0.0',
    platform: process.platform,
    isWindows: IS_WIN,
    sep: path.sep,
    home: HOME,
    initialPath: HOME,
    quickLinks: await quickLinks(),
    trashCount,
    system: {
      hostname: overview.hostname,
      username: overview.username,
      osLabel: overview.osLabel,
      cpuCores: overview.cpuCores,
    },
    disks: await getDisks(),
    limits: { uploadBytes: MAX_UPLOAD_BYTES },
  };
}

/* ------------------------------------------------------------------ */
/*  API routes                                                         */
/* ------------------------------------------------------------------ */

function q(req, url, key, fallback = '') {
  const v = url.searchParams.get(key);
  return v == null ? fallback : v;
}

async function handleRaw(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
  const { abs, stat, name } = await resolveExisting(q(req, url, 'path'));
  if (stat.isDirectory()) throw new HttpError(400, 'Folders cannot be previewed directly.');
  if (stat.isSymbolicLink()) {
    const target = await fsp.stat(abs).catch(() => null);
    if (!target || !target.isFile()) throw new HttpError(400, 'This item is not a readable file.');
  }
  const mime = SAFE_INLINE_TYPES[extOf(name)];
  if (!mime) throw new HttpError(415, 'This file type has no inline preview.');
  await streamFile(req, res, abs, { mime, name, inline: true, cache: 'no-store' });
}

async function handleDownload(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
  const rawPath = q(req, url, 'path');
  const { abs, stat, name } = await resolveExisting(rawPath);
  let isDir = stat.isDirectory();
  if (stat.isSymbolicLink()) {
    const target = await fsp.stat(abs).catch(() => null);
    if (!target) throw new HttpError(404, 'This shortcut points to a missing item.');
    isDir = target.isDirectory();
  }
  if (!isDir) {
    const mime = SAFE_INLINE_TYPES[extOf(name)] || 'application/octet-stream';
    await streamFile(req, res, abs, { mime, name, inline: false, cache: 'no-store' });
    return;
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': contentDisposition('attachment', `${name}.zip`) });
    res.end();
    return;
  }
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', contentDisposition('attachment', `${name}.zip`));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    await writeZip(abs, name, res);
    res.end();
  } catch (err) {
    if (!res.headersSent) {
      for (const h of ['Content-Type', 'Content-Disposition', 'Cache-Control', 'X-Content-Type-Options']) res.removeHeader(h);
      throw err;
    }
    res.destroy();
  }
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const method = req.method || 'GET';

  // Streaming endpoints used directly by <img>, <video>, <iframe> and download links.
  if (pathname === '/api/fs/raw') return handleRaw(req, res, url);
  if (pathname === '/api/fs/download') return handleDownload(req, res, url);

  requireClient(req);

  if (method === 'OPTIONS') throw new HttpError(405, 'Method not allowed.');

  if (pathname === '/api/health' && method === 'GET') {
    return json(res, 200, { ok: true, app: 'Atlas', version: '1.0.0' });
  }

  if (pathname === '/api/bootstrap' && method === 'GET') {
    return json(res, 200, await buildBootstrap());
  }

  /* ---------------- Filesystem ---------------- */

  if (pathname === '/api/fs/list' && method === 'GET') {
    return json(res, 200, await listDirectory(q(req, url, 'path')));
  }
  if (pathname === '/api/fs/search' && method === 'GET') {
    return json(res, 200, await searchFiles(q(req, url, 'path'), q(req, url, 'q'), q(req, url, 'limit', '200')));
  }
  if (pathname === '/api/fs/stat' && method === 'GET') {
    return json(res, 200, await statPath(q(req, url, 'path')));
  }
  if (pathname === '/api/fs/text' && method === 'GET') {
    return json(res, 200, await readText(q(req, url, 'path'), Number(q(req, url, 'maxBytes', '524288')) || 524288));
  }
  if (pathname === '/api/fs/create' && method === 'POST') {
    const body = await readJsonBody(req);
    return json(res, 201, await createEntry({ dir: body.path, name: body.name, type: body.type || 'folder' }));
  }
  if (pathname === '/api/fs/rename' && method === 'POST') {
    const body = await readJsonBody(req);
    return json(res, 200, await renamePath(body.path, body.name));
  }
  if (pathname === '/api/fs/transfer' && method === 'POST') {
    const body = await readJsonBody(req);
    const result = await transferPaths({ sources: body.sources, destDir: body.destDir, mode: body.mode });
    return json(res, 200, result);
  }
  if (pathname === '/api/fs/delete' && method === 'POST') {
    const body = await readJsonBody(req);
    if (!Array.isArray(body.paths) || body.paths.length === 0) throw new HttpError(400, 'No items selected.');
    if (body.paths.length > 500) throw new HttpError(400, 'Too many items in one operation (max 500).');
    const done = [];
    const errors = [];
    for (const raw of body.paths) {
      try {
        const meta = await trashItem(resolveInput(raw));
        done.push(meta);
      } catch (err) {
        errors.push({ path: typeof raw === 'string' ? raw : String(raw), error: err instanceof HttpError ? err.message : (err.message || 'Could not delete item.'), code: err.code });
      }
    }
    return json(res, 200, { done, errors });
  }
  if (pathname === '/api/fs/upload' && method === 'POST') {
    const result = await receiveUpload(req, {
      dir: q(req, url, 'path'),
      name: q(req, url, 'name'),
      relative: q(req, url, 'relative'),
    });
    return json(res, 201, result);
  }
  if (pathname === '/api/fs/extract' && method === 'POST') {
    const body = await readJsonBody(req);
    const { abs, stat, name } = await resolveExisting(body.path);
    if (extOf(name) !== '.zip') throw new HttpError(400, 'Only .zip archives can be extracted here.');
    if (!stat.isFile()) throw new HttpError(400, 'Only .zip files can be extracted.');
    const parent = path.dirname(abs);
    assertWritableDir(parent);
    const result = await extractZip(abs, { folderName: body.folderName || undefined });
    return json(res, 200, result);
  }
  if (pathname === '/api/fs/open' && method === 'POST') {
    const body = await readJsonBody(req);
    return json(res, 200, await openWithDefaultApp(body.path));
  }

  /* ---------------- Trash ---------------- */

  if (pathname === '/api/trash' && method === 'GET') {
    return json(res, 200, await listTrash());
  }
  if (pathname === '/api/trash/restore' && method === 'POST') {
    const body = await readJsonBody(req);
    return json(res, 200, await restoreItems(body.ids));
  }
  if (pathname === '/api/trash/delete' && method === 'POST') {
    const body = await readJsonBody(req);
    return json(res, 200, await permanentlyDelete(body.ids));
  }
  if (pathname === '/api/trash/empty' && method === 'POST') {
    return json(res, 200, await emptyTrash());
  }

  /* ---------------- System ---------------- */

  if (pathname === '/api/system/overview' && method === 'GET') {
    return json(res, 200, getOverview());
  }
  if (pathname === '/api/system/stats' && method === 'GET') {
    return json(res, 200, getStats());
  }
  if (pathname === '/api/system/disks' && method === 'GET') {
    return json(res, 200, { disks: await getDisks(url.searchParams.get('force') === '1') });
  }
  if (pathname === '/api/system/processes' && method === 'GET') {
    return json(res, 200, { processes: await getProcesses(), serverPid: process.pid });
  }
  if (pathname === '/api/system/processes/kill' && method === 'POST') {
    const body = await readJsonBody(req);
    return json(res, 200, await killProcess(body.pid));
  }

  throw new HttpError(404, 'Unknown API endpoint.');
}

/* ------------------------------------------------------------------ */
/*  Server                                                             */
/* ------------------------------------------------------------------ */

function mapError(err) {
  if (err instanceof HttpError) return err;
  const code = err?.code;
  if (code === 'ENOENT') return new HttpError(404, 'Item not found.');
  if (code === 'EACCES' || code === 'EPERM') return new HttpError(403, 'Permission denied. Windows may be protecting this location.');
  if (code === 'EEXIST') return new HttpError(409, 'An item with that name already exists.');
  if (code === 'ENOTDIR') return new HttpError(400, 'A path component is not a folder.');
  if (code === 'EISDIR') return new HttpError(400, 'This path is a folder.');
  if (code === 'ENOSPC') return new HttpError(507, 'There is not enough disk space.');
  if (code === 'ENAMETOOLONG') return new HttpError(400, 'The path or name is too long.');
  if (code === 'EBUSY') return new HttpError(423, 'The item is in use by another program.');
  if (code === 'EROFS') return new HttpError(403, 'The destination is read-only.');
  return null;
}

export function createAtlasServer() {
  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
      guardRequest(req);
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
      } else {
        await serveStatic(req, res, url.pathname);
      }
    } catch (err) {
      const known = mapError(err);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (known) {
        if (known.status === 499) { res.destroy(); return; }
        json(res, known.status, { error: known.message, code: known.code || undefined });
      } else {
        console.error('[atlas] Unhandled error:', err);
        json(res, 500, { error: 'Something went wrong while handling the request.' });
      }
    }
  });
  // Large uploads and ZIP downloads may run for a while; do not cut them off at 5 minutes.
  server.requestTimeout = 0;
  server.headersTimeout = 60000;
  return server;
}

function openBrowser(url) {
  let cmd, args;
  if (IS_WIN) {
    cmd = 'powershell.exe';
    const b64 = Buffer.from(url, 'utf8').toString('base64');
    args = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', `Start-Process ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')))`];
  } else if (process.platform === 'darwin') { cmd = 'open'; args = [url]; }
  else { cmd = 'xdg-open'; args = [url]; }
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch { /* ignore */ }
}

function main() {
  const portArg = process.argv.find((a) => /^--port=\d+$/.test(a));
  const port = Number(portArg?.split('=')[1] || process.env.PORT || 4310);
  const host = process.env.HOST || '127.0.0.1';
  const server = createAtlasServer();
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\nPort ${port} is already in use. Try another port:  $env:PORT=4311; node server.js\n`);
      process.exit(1);
    }
    console.error(err);
    process.exit(1);
  });
  server.listen(port, host, () => {
    const shownHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    const url = `http://${shownHost}:${port}`;
    console.log('');
    console.log('  ATLAS  ·  local system workspace');
    console.log(`  ➜  Open:   ${url}`);
    console.log(`  ➜  Trash:  ${trashDir()}`);
    console.log(`  ➜  Stop:   Ctrl+C`);
    console.log('');
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
      console.log('  ! Listening beyond localhost. Anyone who can reach this port can manage files on this PC.');
      console.log('    Set HOST=127.0.0.1 unless you understand the risk.\n');
    }
    if (process.argv.includes('--open') && !process.env.ATLAS_NO_OPEN) openBrowser(url);
  });
  const stop = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 800).unref(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();

export { dataDir, trashDir };
