import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'atlas-test-'));
const workDir = path.join(tmpRoot, 'work');
await fsp.mkdir(workDir, { recursive: true });
process.env.ATLAS_DATA_DIR = path.join(tmpRoot, 'appdata');

const { createAtlasServer } = await import('../server.js');
const { trashDir } = await import('../src/security.js');

const server = createAtlasServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

async function api(pathname, { method = 'GET', body, headers = {}, raw = false } = {}) {
  const h = { 'X-Atlas-Client': 'web', ...headers };
  let payload;
  if (body !== undefined) {
    if (raw) payload = body;
    else { payload = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.arrayBuffer();
  return { status: res.status, data, headers: res.headers };
}

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await fsp.rm(tmpRoot, { recursive: true, force: true });
});

test('serves the app shell and enforces local API guard', async () => {
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Atlas/);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);

  const noHeader = await fetch(base + '/api/bootstrap');
  assert.equal(noHeader.status, 403);
  const badOrigin = await api('/api/bootstrap', { headers: { Origin: 'https://evil.example' } });
  assert.equal(badOrigin.status, 403);

  const health = await api('/api/health');
  assert.deepEqual(health.data, { ok: true, app: 'Atlas', version: '1.0.0' });
});

test('bootstrap returns quick links, disks and trash count', async () => {
  const { status, data } = await api('/api/bootstrap');
  assert.equal(status, 200);
  assert.equal(data.app, 'Atlas');
  assert.ok(Array.isArray(data.quickLinks));
  assert.ok(Array.isArray(data.disks));
  assert.equal(typeof data.trashCount, 'number');
  assert.equal(data.initialPath, os.homedir());
});

test('create, rename, conflict detection and listing', async () => {
  let r = await api('/api/fs/create', { method: 'POST', body: { path: workDir, name: 'Projects', type: 'folder' } });
  assert.equal(r.status, 201);
  assert.equal(r.data.isDir, true);

  r = await api('/api/fs/create', { method: 'POST', body: { path: workDir, name: 'notes.txt', type: 'file' } });
  assert.equal(r.status, 201);

  r = await api('/api/fs/create', { method: 'POST', body: { path: workDir, name: 'notes.txt', type: 'file' } });
  assert.equal(r.status, 409);

  for (const bad of ['..', 'a/b', 'a\\b', 'con', 'trail. ', '']) {
    const badRes = await api('/api/fs/create', { method: 'POST', body: { path: workDir, name: bad, type: 'file' } });
    assert.ok([400, 409].includes(badRes.status), `expected rejection for ${JSON.stringify(bad)}, got ${badRes.status}`);
  }

  r = await api('/api/fs/rename', { method: 'POST', body: { path: path.join(workDir, 'notes.txt'), name: 'readme.txt' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.name, 'readme.txt');

  // rename collision
  await fsp.writeFile(path.join(workDir, 'other.txt'), 'x');
  r = await api('/api/fs/rename', { method: 'POST', body: { path: path.join(workDir, 'other.txt'), name: 'readme.txt' } });
  assert.equal(r.status, 409);

  r = await api('/api/fs/list?path=' + encodeURIComponent(workDir));
  assert.equal(r.status, 200);
  const names = r.data.entries.map((e) => e.name);
  assert.ok(names.includes('Projects'));
  assert.ok(names.includes('readme.txt'));
  assert.equal(r.data.entries[0].isDir, true);
  assert.equal(r.data.entries[0].kind, 'folder');
  assert.ok(r.data.crumbs.length >= 1);
});

test('file upload, relative folders, preview security and download', async () => {
  const file = await api('/api/fs/upload?path=' + encodeURIComponent(workDir) + '&name=hello.txt', {
    method: 'POST', raw: true, body: Buffer.from('hello atlas\nsecond line'), headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(file.status, 201);
  assert.equal(file.data.name, 'hello.txt');

  // Duplicate upload gets a unique name rather than overwriting.
  const dup = await api('/api/fs/upload?path=' + encodeURIComponent(workDir) + '&name=hello.txt', {
    method: 'POST', raw: true, body: Buffer.from('hello again'), headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(dup.status, 201);
  assert.equal(dup.data.name, 'hello (1).txt');

  const rel = await api('/api/fs/upload?path=' + encodeURIComponent(workDir) + '&relative=' + encodeURIComponent('Trip/Day1/photo.png'), {
    method: 'POST', raw: true, body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(rel.status, 201);
  assert.equal(rel.data.name, 'photo.png');
  const trip = await api('/api/fs/list?path=' + encodeURIComponent(path.join(workDir, 'Trip', 'Day1')));
  assert.equal(trip.status, 200);
  assert.equal(trip.data.entries[0].kind, 'image');
  assert.equal(trip.data.entries[0].thumb, true);

  // Traversal in relative upload path is rejected.
  const bad = await api('/api/fs/upload?path=' + encodeURIComponent(workDir) + '&relative=' + encodeURIComponent('../escape.txt'), {
    method: 'POST', raw: true, body: Buffer.from('nope'),
  });
  assert.equal(bad.status, 400);

  const text = await api('/api/fs/text?path=' + encodeURIComponent(path.join(workDir, 'hello.txt')));
  assert.equal(text.status, 200);
  assert.match(text.data.text, /hello atlas/);
  assert.equal(text.data.truncated, false);

  const png = await api('/api/fs/raw?path=' + encodeURIComponent(path.join(workDir, 'Trip', 'Day1', 'photo.png')));
  assert.equal(png.status, 200);
  assert.equal(png.headers.get('content-type'), 'image/png');

  // HTML is never served inline on our origin.
  await fsp.writeFile(path.join(workDir, 'xss.html'), '<script>alert(1)</script>');
  const htmlRaw = await api('/api/fs/raw?path=' + encodeURIComponent(path.join(workDir, 'xss.html')));
  assert.equal(htmlRaw.status, 415);

  const download = await api('/api/fs/download?path=' + encodeURIComponent(path.join(workDir, 'hello.txt')));
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /^attachment;/);
  assert.equal(Buffer.from(download.data).toString(), 'hello atlas\nsecond line');

  const binary = await api('/api/fs/text?path=' + encodeURIComponent(path.join(workDir, 'Trip', 'Day1', 'photo.png')));
  assert.equal(binary.status, 415);
});

test('copy, move, unique naming and self-nesting guard', async () => {
  const srcFile = path.join(workDir, 'hello.txt');
  const dest = path.join(workDir, 'Dest');
  await fsp.mkdir(dest);
  await fsp.mkdir(path.join(dest, 'Sub'));

  let r = await api('/api/fs/transfer', { method: 'POST', body: { sources: [srcFile], destDir: dest, mode: 'copy' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.errors.length, 0);
  assert.equal(path.basename(r.data.done[0].to), 'hello.txt');

  r = await api('/api/fs/transfer', { method: 'POST', body: { sources: [srcFile], destDir: dest, mode: 'copy' } });
  assert.equal(path.basename(r.data.done[0].to), 'hello (1).txt');

  r = await api('/api/fs/transfer', { method: 'POST', body: { sources: [path.join(dest, 'hello.txt')], destDir: path.join(dest, 'Sub'), mode: 'move' } });
  assert.equal(r.data.errors.length, 0);
  assert.equal(r.data.done[0].mode, 'move');
  await assert.rejects(fsp.stat(path.join(dest, 'hello.txt')));
  assert.equal(await fsp.readFile(path.join(dest, 'Sub', 'hello.txt'), 'utf8'), 'hello atlas\nsecond line');

  // Moving a folder into itself must be rejected.
  r = await api('/api/fs/transfer', { method: 'POST', body: { sources: [dest], destDir: path.join(dest, 'Sub'), mode: 'move' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.done.length, 0);
  assert.equal(r.data.errors.length, 1);
  assert.match(r.data.errors[0].error, /inside itself/i);
});

test('search finds nested files', async () => {
  const r = await api('/api/fs/search?path=' + encodeURIComponent(workDir) + '&q=photo');
  assert.equal(r.status, 200);
  assert.ok(r.data.results.some((e) => e.name === 'photo.png' && e.relativePath.includes('Trip')));
  assert.ok(r.data.results[0].path.startsWith(workDir));
});

test('trash, restore, permanent delete and empty trash', async () => {
  const victim = path.join(workDir, 'trash-me.txt');
  await fsp.writeFile(victim, 'trash me');
  let r = await api('/api/fs/delete', { method: 'POST', body: { paths: [victim] } });
  assert.equal(r.status, 200);
  assert.equal(r.data.done.length, 1);
  await assert.rejects(fsp.stat(victim));
  const id = r.data.done[0].id;
  assert.ok((await fsp.stat(path.join(trashDir(), id, 'content'))).isFile());

  r = await api('/api/trash');
  assert.equal(r.status, 200);
  assert.ok(r.data.items.some((it) => it.id === id && it.name === 'trash-me.txt'));

  r = await api('/api/trash/restore', { method: 'POST', body: { ids: [id] } });
  assert.equal(r.data.restored.length, 1);
  assert.equal(await fsp.readFile(victim, 'utf8'), 'trash me');

  // Delete and restore collision yields " (1)".
  await fsp.writeFile(path.join(workDir, 'readme.txt'), 'new content');
  r = await api('/api/fs/delete', { method: 'POST', body: { paths: [victim] } });
  const id2 = r.data.done[0].id;
  await fsp.writeFile(victim, 'replacement');
  r = await api('/api/trash/restore', { method: 'POST', body: { ids: [id2] } });
  assert.equal(r.data.restored.length, 1);
  assert.equal(path.basename(r.data.restored[0].path), 'trash-me (1).txt');

  // Permanent delete.
  r = await api('/api/fs/delete', { method: 'POST', body: { paths: [path.join(workDir, 'readme.txt')] } });
  const id3 = r.data.done[0].id;
  r = await api('/api/trash/delete', { method: 'POST', body: { ids: [id3] } });
  assert.equal(r.data.removed, 1);
  await assert.rejects(fsp.stat(path.join(trashDir(), id3)));

  // Empty trash.
  await fsp.writeFile(path.join(workDir, 'a.txt'), 'a');
  await api('/api/fs/delete', { method: 'POST', body: { paths: [path.join(workDir, 'a.txt')] } });
  r = await api('/api/trash/empty', { method: 'POST' });
  assert.ok(r.data.removed >= 1);
  r = await api('/api/trash');
  assert.equal(r.data.items.length, 0);
});

test('protected system paths cannot be deleted or written', async () => {
  const target = process.platform === 'win32' ? (process.env.SystemRoot || 'C:\\Windows') : '/etc';
  let r = await api('/api/fs/delete', { method: 'POST', body: { paths: [target] } });
  assert.equal(r.status, 200);
  assert.equal(r.data.done.length, 0);
  assert.equal(r.data.errors[0].code, 'PROTECTED_PATH');
  await assert.rejects(fsp.stat(path.join(trashDir(), '..', 'Windows')));

  const root = path.parse(workDir).root;
  r = await api('/api/fs/create', { method: 'POST', body: { path: root, name: 'atlas-should-not-exist', type: 'folder' } });
  assert.equal(r.status, 403);
  assert.equal(r.data.code, 'PROTECTED_PATH');

  r = await api('/api/fs/rename', { method: 'POST', body: { path: target, name: 'renamed-by-test' } });
  assert.equal(r.status, 403);
});

test('zip download and extraction round-trip', async () => {
  const folder = path.join(workDir, 'ArchiveMe');
  await fsp.mkdir(path.join(folder, 'nested'), { recursive: true });
  await fsp.writeFile(path.join(folder, 'one.txt'), 'first file '.repeat(400));
  await fsp.writeFile(path.join(folder, 'nested', 'two.txt'), 'second file');
  await fsp.mkdir(path.join(folder, 'empty-dir'));
  const bin = Buffer.alloc(2048);
  for (let i = 0; i < bin.length; i++) bin[i] = i % 251;
  await fsp.writeFile(path.join(folder, 'nested', 'blob.bin'), bin);

  const zipRes = await api('/api/fs/download?path=' + encodeURIComponent(folder));
  assert.equal(zipRes.status, 200);
  assert.match(zipRes.headers.get('content-type'), /application\/zip/);
  const zipBuf = Buffer.from(zipRes.data);
  assert.equal(zipBuf.subarray(0, 4).toString('hex'), '504b0304');

  // Upload the zip into an ExtractHere folder and extract through the API.
  const target = path.join(workDir, 'ExtractHere');
  await fsp.mkdir(target);
  const up = await api('/api/fs/upload?path=' + encodeURIComponent(target) + '&name=ArchiveMe.zip', {
    method: 'POST', raw: true, body: zipBuf,
  });
  assert.equal(up.status, 201);
  const ex = await api('/api/fs/extract', { method: 'POST', body: { path: up.data.path } });
  assert.equal(ex.status, 200, JSON.stringify(ex.data));
  const outDir = ex.data.destPath;
  assert.equal(ex.data.files, 3);
  assert.equal(await fsp.readFile(path.join(outDir, 'one.txt'), 'utf8'), 'first file '.repeat(400));
  assert.equal(await fsp.readFile(path.join(outDir, 'nested', 'two.txt'), 'utf8'), 'second file');
  assert.deepEqual(await fsp.readFile(path.join(outDir, 'nested', 'blob.bin')), bin);
  assert.equal((await fsp.stat(path.join(outDir, 'empty-dir'))).isDirectory(), true);

  // Extracting again creates a uniquely named sibling folder.
  const ex2 = await api('/api/fs/extract', { method: 'POST', body: { path: up.data.path } });
  assert.equal(ex2.status, 200);
  assert.equal(ex2.data.folderName, 'ArchiveMe (2)');
});

test('zip-slip archives are rejected', async () => {
  // Build a tiny malicious zip manually: one entry named "../escape.txt".
  const name = Buffer.from('../escape.txt', 'utf8');
  const content = Buffer.from('owned');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8);
  local.writeUInt32LE(0, 14); local.writeUInt32LE(content.length, 18); local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8);
  central.writeUInt32LE(0, 16); central.writeUInt32LE(content.length, 20); central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(name.length, 28); central.writeUInt32LE(0, 42);
  const cdOffset = local.length + name.length + content.length;
  const cdSize = central.length + name.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(cdSize, 12); eocd.writeUInt32LE(cdOffset, 16);
  const evil = Buffer.concat([local, name, content, central, name, eocd]);
  const up = await api('/api/fs/upload?path=' + encodeURIComponent(workDir) + '&name=evil.zip', { method: 'POST', raw: true, body: evil });
  assert.equal(up.status, 201);
  const ex = await api('/api/fs/extract', { method: 'POST', body: { path: up.data.path } });
  assert.equal(ex.status, 400);
  assert.match(ex.data.error, /unsafe path/i);
  await assert.rejects(fsp.stat(path.join(workDir, 'escape.txt')));
});

test('system endpoints return live data', async () => {
  const overview = await api('/api/system/overview');
  assert.equal(overview.status, 200);
  assert.equal(overview.data.hostname, os.hostname());
  assert.ok(overview.data.cpuCores >= 1);

  const stats = await api('/api/system/stats');
  assert.equal(stats.status, 200);
  assert.ok(stats.data.mem.total > 0);
  assert.ok(Array.isArray(stats.data.history));
  assert.ok(stats.data.cpu >= 0 && stats.data.cpu <= 100);

  const disks = await api('/api/system/disks');
  assert.equal(disks.status, 200);
  assert.ok(Array.isArray(disks.data.disks));
  assert.ok(disks.data.disks.length >= 1);
  assert.ok(disks.data.disks[0].total > 0);

  const procs = await api('/api/system/processes');
  assert.equal(procs.status, 200);
  assert.ok(Array.isArray(procs.data.processes));
  assert.ok(procs.data.processes.length > 5);
  const self = procs.data.processes.find((p) => p.pid === process.pid);
  assert.ok(self, 'own process should be listed');
  assert.equal(self.protected, true);

  const killSelf = await api('/api/system/processes/kill', { method: 'POST', body: { pid: process.pid } });
  assert.equal(killSelf.status, 403);
});
