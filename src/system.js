import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as fsp } from 'node:fs';
import { HttpError } from './http.js';

const execFileAsync = promisify(execFile);
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const APP_STARTED = Date.now();

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

async function run(command, args, { timeout = 15000, maxBuffer = 24 * 1024 * 1024 } = {}) {
  return execFileAsync(command, args, { timeout, maxBuffer, windowsHide: true, encoding: 'utf8' });
}

async function powershell(script, options = {}) {
  const wrapped = `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $ErrorActionPreference='SilentlyContinue'; ${script}`;
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', wrapped], { timeout: 20000, ...options });
}

function parsePowerShellJson(stdout) {
  const text = String(stdout || '').replace(/^\uFEFF/, '').trim();
  if (!text) return [];
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function round(n, digits = 1) {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

function osLabel() {
  if (IS_WIN) {
    const v = typeof os.version === 'function' ? os.version() : os.release();
    const build = os.release().split('.')[2];
    return `${v}${build ? ` · Build ${build}` : ''}`;
  }
  if (IS_MAC) return `macOS ${os.release()}`;
  const pretty = { linux: 'Linux' }[process.platform] || process.platform;
  return `${pretty} ${os.release()}`;
}

/* ------------------------------------------------------------------ */
/*  CPU / memory sampler                                               */
/* ------------------------------------------------------------------ */

let prevCpuTimes = os.cpus().map((c) => ({ ...c.times }));
let lastCpu = 0;

function memoryInfo() {
  const total = os.totalmem();
  const free = os.freemem();
  const used = total - free;
  return { total, free, used, percent: total ? round((used / total) * 100, 1) : 0 };
}

function computeCpu() {
  const cur = os.cpus();
  let idle = 0;
  let total = 0;
  for (let i = 0; i < cur.length && i < prevCpuTimes.length; i++) {
    const a = prevCpuTimes[i];
    const b = cur[i].times;
    idle += b.idle - a.idle;
    total += (b.user - a.user) + (b.nice - a.nice) + (b.sys - a.sys) + (b.irq - a.irq) + (b.idle - a.idle);
  }
  prevCpuTimes = cur.map((c) => ({ ...c.times }));
  if (total <= 0) return lastCpu;
  const pct = Math.max(0, Math.min(100, (1 - idle / total) * 100));
  lastCpu = round(pct, 1);
  return lastCpu;
}

const history = [];
let lastSampleAt = 0;

function addHistoryPoint(forceCpu = null) {
  const cpu = forceCpu ?? computeCpu();
  const mem = memoryInfo();
  const point = { t: Date.now(), cpu, mem: mem.percent };
  history.push(point);
  if (history.length > 60) history.splice(0, history.length - 60);
  lastSampleAt = point.t;
  return point;
}

addHistoryPoint();
const sampler = setInterval(() => addHistoryPoint(), 1000);
sampler.unref?.();

export function getStats() {
  if (Date.now() - lastSampleAt >= 900) {
    const latest = addHistoryPoint();
    lastCpu = latest.cpu;
  }
  const mem = memoryInfo();
  const loads = (() => { try { return os.loadavg(); } catch { return [0, 0, 0]; } })();
  return {
    cpu: lastCpu,
    mem,
    uptime: Math.round(os.uptime()),
    appUptime: Math.round((Date.now() - APP_STARTED) / 1000),
    history: history.slice(),
    cores: os.cpus().length,
    load: process.platform === 'win32' ? null : loads.map((n) => round(n, 2)),
    sampledAt: Date.now(),
  };
}

/* ------------------------------------------------------------------ */
/*  Overview                                                           */
/* ------------------------------------------------------------------ */

function networkAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ name, address: a.address, mac: a.mac });
    }
  }
  return out;
}

let overviewCache = null;

export function getOverview() {
  if (overviewCache) return overviewCache;
  const cpus = os.cpus();
  let username = '';
  try { username = os.userInfo().username; } catch { /* ignore */ }
  overviewCache = {
    app: 'Atlas',
    version: '1.0.0',
    hostname: os.hostname(),
    username,
    home: os.homedir(),
    platform: process.platform,
    arch: process.arch,
    osLabel: osLabel(),
    kernel: os.release(),
    cpuModel: (cpus[0]?.model || 'Unknown processor').replace(/\s+/g, ' ').trim(),
    cpuCores: cpus.length,
    cpuSpeedGhz: cpus[0]?.speed ? round(cpus[0].speed / 1000, 2) : null,
    totalMem: os.totalmem(),
    nodeVersion: process.version,
    serverPid: process.pid,
    serverStartedAt: APP_STARTED,
    addresses: networkAddresses(),
    systemDrive: IS_WIN ? (process.env.SystemDrive || 'C:') : '/',
  };
  return overviewCache;
}

/* ------------------------------------------------------------------ */
/*  Disks                                                              */
/* ------------------------------------------------------------------ */

let diskCache = { at: 0, data: null };

function diskTypeLabel(n) {
  if (IS_WIN) {
    return { 0: 'Unknown', 1: 'No root', 2: 'Removable', 3: 'Local Disk', 4: 'Network', 5: 'Optical', 6: 'RAM Disk' }[Number(n)] || 'Drive';
  }
  return 'Volume';
}

async function statfsDisk(mount, extra = {}) {
  const s = await fsp.statfs(mount);
  const total = Number(s.blocks) * Number(s.bsize);
  const free = Number(s.bavail) * Number(s.bsize);
  const used = Math.max(0, total - free);
  return {
    id: extra.id || mount,
    name: extra.name || 'Local Disk',
    label: extra.label || mount,
    mount,
    fs: extra.fs || '',
    type: extra.type || 'Local Disk',
    total,
    free,
    used,
    percent: total > 0 ? round((used / total) * 100, 1) : 0,
  };
}

async function windowsDisks() {
  try {
    const { stdout } = await powershell(
      'Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,VolumeName,FileSystem,DriveType,Size,FreeSpace | ConvertTo-Json -Compress -Depth 2'
    );
    const rows = parsePowerShellJson(stdout);
    const seen = new Set();
    const disks = [];
    for (const row of rows) {
      const id = String(row.DeviceID || '').trim();
      if (!/^[A-Z]:$/i.test(id) || seen.has(id)) continue;
      seen.add(id);
      const mount = id + '\\';
      const type = diskTypeLabel(row.DriveType);
      let total = Number(row.Size) || 0;
      let free = Number(row.FreeSpace) || 0;
      if (!total) {
        try {
          const s = await statfsDisk(mount);
          total = s.total;
          free = s.free;
        } catch { /* e.g. empty optical drive */ }
      }
      const used = Math.max(0, total - free);
      disks.push({
        id,
        name: row.VolumeName || type,
        label: row.VolumeName ? `${row.VolumeName} (${id})` : `${type} (${id})`,
        mount,
        fs: row.FileSystem || '',
        type,
        total,
        free,
        used,
        percent: total > 0 ? round((used / total) * 100, 1) : 0,
      });
    }
    if (disks.length) return disks.sort((a, b) => a.id.localeCompare(b.id));
  } catch { /* fall through */ }
  // Fallback: system drive only.
  const mount = (process.env.SystemDrive || 'C:') + '\\';
  try {
    const d = await statfsDisk(mount, { id: mount.slice(0, 2), name: 'Local Disk', label: `Local Disk (${mount.slice(0, 2)})`, type: 'Local Disk' });
    return [d];
  } catch {
    return [];
  }
}

async function unixDisks() {
  try {
    const { stdout } = await run('df', ['-kP']);
    const lines = String(stdout).trim().split(/\r?\n/).slice(1);
    const disks = [];
    for (const line of lines) {
      const m = line.match(/^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/);
      if (!m) continue;
      const [, fsName, blocks, usedK, availK, , mount] = m;
      if (!mount.startsWith('/') || /^\/(dev|proc|sys|run|snap|boot\/efi)(\/|$)/.test(mount)) continue;
      const total = Number(blocks) * 1024;
      const free = Number(availK) * 1024;
      const used = Number(usedK) * 1024;
      if (total <= 0) continue;
      disks.push({
        id: mount, name: fsName, label: mount === '/' ? 'System Volume (/)' : mount, mount, fs: fsName, type: 'Volume',
        total, free, used, percent: total > 0 ? round((used / total) * 100, 1) : 0,
      });
    }
    if (disks.length) return disks;
  } catch { /* fall through */ }
  try { return [await statfsDisk('/', { id: '/', label: 'System Volume (/)' })]; } catch { return []; }
}

export async function getDisks(force = false) {
  if (!force && diskCache.data && Date.now() - diskCache.at < 15000) return diskCache.data;
  const data = IS_WIN ? await windowsDisks() : await unixDisks();
  diskCache = { at: Date.now(), data };
  return data;
}

/* ------------------------------------------------------------------ */
/*  Processes                                                          */
/* ------------------------------------------------------------------ */

const CRITICAL_PROCESSES = new Set([
  'system', 'system idle process', 'idle', 'registry', 'memory compression', 'secure system',
  'csrss', 'wininit', 'winlogon', 'services', 'lsass', 'smss', 'fontdrvhost', 'dwm', 'lsaiso',
  'msmpeng', 'securityhealthservice', 'audiodg', 'sihost', 'init', 'systemd', 'launchd', 'kernel_task',
]);

function parsePsDate(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  if (typeof v === 'object' && v.value) return Date.parse(v.value) || null;
  const s = String(v);
  const m = /\/Date\((-?\d+)/.exec(s);
  if (m) return Number(m[1]);
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

let procCache = { at: 0, data: null };
let procPrev = null;

async function windowsProcesses() {
  const script = 'Get-Process -ErrorAction SilentlyContinue | Select-Object Id,ProcessName,CPU,WorkingSet64,PrivateMemorySize64,StartTime,Path,MainWindowTitle | ConvertTo-Json -Compress -Depth 2';
  const { stdout } = await powershell(script);
  const rows = parsePowerShellJson(stdout);
  return rows.map((r) => ({
    pid: Number(r.Id),
    name: String(r.ProcessName || 'Unknown'),
    cpuSec: r.CPU == null ? null : Number(r.CPU),
    mem: Number(r.WorkingSet64) || 0,
    privateMem: Number(r.PrivateMemorySize64) || 0,
    startMs: parsePsDate(r.StartTime),
    path: r.Path || null,
    title: r.MainWindowTitle || null,
  })).filter((p) => Number.isInteger(p.pid) && p.pid > 0);
}

async function unixProcesses() {
  const { stdout } = await run('ps', ['-eo', 'pid=,comm=,pcpu=,rss=,etime=']);
  const out = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(\S+)$/);
    if (!m) continue;
    out.push({
      pid: Number(m[1]), name: m[2], cpuSec: null, cpu: Number(m[3]), mem: Number(m[4]) * 1024,
      privateMem: 0, startMs: null, path: null, title: null, elapsed: m[5],
    });
  }
  return out;
}

function normaliseProcesses(list, now = Date.now()) {
  const cores = Math.max(1, os.cpus().length);
  const prev = procPrev;
  const map = new Map();
  const out = list.map((p) => {
    let cpu = p.cpu ?? null;
    if (p.cpuSec != null) {
      if (prev) {
        const before = prev.map.get(p.pid);
        const elapsed = (now - prev.time) / 1000;
        if (before != null && elapsed > 0.25 && elapsed < 60) {
          const delta = p.cpuSec - before;
          cpu = delta >= 0 ? Math.min(100, round((delta / (elapsed * cores)) * 100, 1)) : 0;
        } else {
          cpu = null;
        }
      } else {
        cpu = null;
      }
    }
    map.set(p.pid, p.cpuSec);
    return {
      pid: p.pid,
      name: p.name,
      cpu,
      cpuSec: p.cpuSec,
      mem: p.mem,
      privateMem: p.privateMem || 0,
      startMs: p.startMs,
      path: p.path,
      title: p.title,
      protected: p.pid <= 4 || CRITICAL_PROCESSES.has(p.name.toLowerCase()) || p.pid === process.pid,
      self: p.pid === process.pid,
    };
  });
  procPrev = { time: now, map };
  out.sort((a, b) => b.mem - a.mem || a.name.localeCompare(b.name));
  return out;
}

export async function getProcesses(force = false) {
  if (!force && procCache.data && Date.now() - procCache.at < 1500) return procCache.data;
  let list;
  try {
    list = IS_WIN ? await windowsProcesses() : await unixProcesses();
  } catch (err) {
    throw new HttpError(500, `Could not read the process list: ${err.message}`);
  }
  const data = normaliseProcesses(list);
  procCache = { at: Date.now(), data };
  return data;
}

export async function killProcess(pidRaw) {
  const pid = Number(pidRaw);
  if (!Number.isInteger(pid) || pid <= 4) throw new HttpError(400, 'Invalid process id.');
  if (pid === process.pid) throw new HttpError(403, 'Atlas will not end its own server process.');
  let list;
  try { list = await getProcesses(true); } catch { list = []; }
  const target = list.find((p) => p.pid === pid);
  if (!target) throw new HttpError(404, 'That process is no longer running.');
  if (CRITICAL_PROCESSES.has(target.name.toLowerCase())) {
    throw new HttpError(403, `"${target.name}" is a critical system process and cannot be ended from Atlas.`);
  }
  if (pid === process.pid) throw new HttpError(403, 'Atlas will not end its own server process.');
  try {
    if (IS_WIN) {
      await run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { timeout: 10000 });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch (err) {
    const msg = String(err.stderr || err.message || 'Could not end the process.').trim();
    if (/not found|no running instance/i.test(msg)) throw new HttpError(404, 'That process is no longer running.');
    if (/access is denied|operation not permitted|not permitted/i.test(msg)) throw new HttpError(403, 'Permission denied. This process may require administrator rights.');
    throw new HttpError(500, msg.split(/\r?\n/)[0] || 'Could not end the process.');
  }
  procCache = { at: 0, data: null };
  procPrev = null;
  return { ended: true, pid, name: target.name };
}
