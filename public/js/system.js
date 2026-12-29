import {
  api, fmtBytes, fmtUptime, fmtClock, escapeHtml, toast, confirmDialog, setButtonBusy,
} from './ui.js';
import { icon } from './icons.js';

/**
 * System dashboard: live CPU / memory metrics, hardware overview, disks and a
 * filterable process list with guarded "end task".
 */
export function mountSystem(container, ctx) {
  let alive = true;
  let statsBusy = false;
  let procBusy = false;
  let disksBusy = false;

  const state = {
    overview: null,
    stats: null,
    history: [],
    disks: null,          // null = loading
    disksError: null,
    processes: null,      // null = loading
    procError: null,
    procAt: 0,
    procFilter: '',
    procSort: { key: 'mem', dir: 'desc' },
    hoverIndex: -1,
    chartPoints: [],
    chartGeom: null,
  };

  container.innerHTML = `
    <div class="sys-view">
      <div class="page-head">
        <div class="page-head-text">
          <div class="eyebrow"><span class="eyebrow-dot teal"></span>System monitor</div>
          <h1 class="page-title">System</h1>
          <p class="page-sub" id="sys-sub">Loading this computer's details…</p>
        </div>
        <div class="page-actions">
          <span class="live-chip" id="sys-live" title="Live data updates automatically"><i class="pulse-dot"></i>Live</span>
          <button class="btn btn-ghost" id="sys-refresh" type="button" title="Refresh all system data">${icon('refresh', 16)}<span>Refresh</span></button>
        </div>
      </div>

      <div class="sys-banner" id="sys-banner" hidden></div>

      <div class="metric-grid" id="sys-metrics">
        <article class="metric-card" data-tone="indigo">
          <div class="metric-top">
            <span class="metric-ic">${icon('cpu', 17)}</span>
            <span class="metric-label">CPU load</span>
            <span class="metric-tag" id="m-cpu-tag">—</span>
          </div>
          <div class="metric-value"><span id="m-cpu">—</span><span class="metric-unit">%</span></div>
          <div class="meter"><i id="m-cpu-bar" style="width:0%"></i></div>
          <div class="metric-sub" id="m-cpu-sub">Reading processor activity…</div>
        </article>

        <article class="metric-card" data-tone="teal">
          <div class="metric-top">
            <span class="metric-ic">${icon('memory', 17)}</span>
            <span class="metric-label">Memory</span>
            <span class="metric-tag" id="m-mem-tag">—</span>
          </div>
          <div class="metric-value"><span id="m-mem">—</span><span class="metric-unit">%</span></div>
          <div class="meter"><i id="m-mem-bar" style="width:0%"></i></div>
          <div class="metric-sub" id="m-mem-sub">Reading memory usage…</div>
        </article>

        <article class="metric-card" data-tone="amber">
          <div class="metric-top">
            <span class="metric-ic">${icon('activity', 17)}</span>
            <span class="metric-label">Processes</span>
            <span class="metric-tag" id="m-proc-tag">—</span>
          </div>
          <div class="metric-value"><span id="m-proc">—</span><span class="metric-unit">running</span></div>
          <div class="metric-sub" id="m-proc-sub">Reading the process list…</div>
        </article>

        <article class="metric-card" data-tone="violet">
          <div class="metric-top">
            <span class="metric-ic">${icon('clock', 17)}</span>
            <span class="metric-label">Uptime</span>
            <span class="metric-tag" id="m-up-tag">—</span>
          </div>
          <div class="metric-value small"><span id="m-uptime">—</span></div>
          <div class="metric-sub" id="m-uptime-sub">Atlas has just started.</div>
        </article>
      </div>

      <div class="sys-top-grid">
        <section class="panel chart-panel" aria-label="Performance history">
          <div class="panel-head">
            <div class="panel-head-text">
              <h2 class="panel-title">Performance</h2>
              <p class="panel-sub">CPU and memory over the last minute</p>
            </div>
            <div class="chart-legend">
              <span class="legend-item"><i class="legend-dot cpu"></i>CPU <b id="legend-cpu">—</b></span>
              <span class="legend-item"><i class="legend-dot mem"></i>Memory <b id="legend-mem">—</b></span>
            </div>
          </div>
          <div class="chart-wrap" id="sys-chart-wrap">
            <canvas id="sys-chart" role="img" aria-label="Line chart of CPU and memory usage over the last minute"></canvas>
            <div class="chart-tip" id="sys-chart-tip" hidden></div>
          </div>
        </section>

        <section class="panel details-panel" aria-label="Computer details">
          <div class="panel-head">
            <div class="panel-head-text">
              <h2 class="panel-title">This computer</h2>
              <p class="panel-sub" id="sys-details-sub">Hardware &amp; software</p>
            </div>
            <span class="panel-badge">${icon('monitor', 14)}<span id="sys-os-short">—</span></span>
          </div>
          <div id="sys-details" class="details-body"></div>
        </section>
      </div>

      <section class="panel disks-panel" aria-label="Disks and storage">
        <div class="panel-head">
          <div class="panel-head-text">
            <h2 class="panel-title">Storage</h2>
            <p class="panel-sub" id="sys-disks-sub">Drives and volumes on this computer</p>
          </div>
          <button class="icon-btn" id="sys-disks-refresh" type="button" title="Rescan drives" aria-label="Rescan drives">${icon('refresh', 16)}</button>
        </div>
        <div class="disk-grid" id="sys-disks"></div>
      </section>

      <section class="panel proc-panel" aria-label="Running processes">
        <div class="panel-head proc-head">
          <div class="panel-head-text">
            <h2 class="panel-title">Processes</h2>
            <p class="panel-sub" id="proc-sub">Loading running processes…</p>
          </div>
          <div class="proc-tools">
            <label class="proc-filter" for="proc-filter-input">
              ${icon('search', 15)}
              <input type="text" id="proc-filter-input" placeholder="Filter by name, PID or window…" autocomplete="off" spellcheck="false" aria-label="Filter processes">
              <button type="button" class="proc-filter-x" id="proc-filter-clear" aria-label="Clear process filter" title="Clear filter" hidden>${icon('x', 13)}</button>
            </label>
            <button class="icon-btn" id="proc-refresh" type="button" title="Refresh process list" aria-label="Refresh process list">${icon('refresh', 16)}</button>
          </div>
        </div>
        <div class="proc-table-wrap" id="proc-table-wrap">
          <div class="proc-loading" id="proc-loading">
            ${Array.from({ length: 6 }, () => `<div class="sk-row proc-sk"><div class="sk sk-box"></div><div class="sk sk-line" style="width:26%"></div><div class="sk sk-line w50"></div><div class="sk sk-line w50"></div></div>`).join('')}
          </div>
        </div>
        <div class="proc-foot">
          <span id="proc-foot-left">Processes refresh automatically every few seconds.</span>
          <span class="proc-foot-note">${icon('shield', 13)}<span>System processes and Atlas itself are protected.</span></span>
        </div>
      </section>
    </div>`;

  const $ = (s) => container.querySelector(s);
  const el = {
    sub: $('#sys-sub'),
    banner: $('#sys-banner'),
    live: $('#sys-live'),
    refresh: $('#sys-refresh'),
    cpu: $('#m-cpu'), cpuTag: $('#m-cpu-tag'), cpuBar: $('#m-cpu-bar'), cpuSub: $('#m-cpu-sub'),
    mem: $('#m-mem'), memTag: $('#m-mem-tag'), memBar: $('#m-mem-bar'), memSub: $('#m-mem-sub'),
    proc: $('#m-proc'), procTag: $('#m-proc-tag'), procSub: $('#m-proc-sub'),
    uptime: $('#m-uptime'), uptimeTag: $('#m-up-tag'), uptimeSub: $('#m-uptime-sub'),
    legendCpu: $('#legend-cpu'), legendMem: $('#legend-mem'),
    chartWrap: $('#sys-chart-wrap'), canvas: $('#sys-chart'), chartTip: $('#sys-chart-tip'),
    details: $('#sys-details'), detailsSub: $('#sys-details-sub'), osShort: $('#sys-os-short'),
    disks: $('#sys-disks'), disksSub: $('#sys-disks-sub'), disksRefresh: $('#sys-disks-refresh'),
    procSub: $('#proc-sub'), procCardSub: $('#m-proc-sub'), procWrap: $('#proc-table-wrap'), procFilter: $('#proc-filter-input'),
    procFilterClear: $('#proc-filter-clear'), procRefresh: $('#proc-refresh'), procFootLeft: $('#proc-foot-left'),
  };

  /* ---------------------------------------------------------------- */
  /*  Overview & metrics                                              */
  /* ---------------------------------------------------------------- */

  function renderOverview() {
    const ov = state.overview;
    if (!ov) return;
    el.sub.textContent = `${ov.hostname} · ${ov.osLabel}`;
    el.osShort.textContent = ov.platform === 'win32' ? 'Windows' : ov.platform === 'darwin' ? 'macOS' : 'Linux';
    el.detailsSub.textContent = `${ov.hostname} · ${ov.arch}`;
    const rows = [
      ['Host name', ov.hostname],
      ['User', ov.username || '—'],
      ['Operating system', ov.osLabel],
      ['Processor', ov.cpuModel],
      ['Cores', `${ov.cpuCores} logical core${ov.cpuCores === 1 ? '' : 's'}${ov.cpuSpeedGhz ? ` · ${ov.cpuSpeedGhz} GHz` : ''}`],
      ['Memory', fmtBytes(ov.totalMem)],
      ['Architecture', ov.arch],
      ['Node.js', `${ov.nodeVersion} · Atlas v${ov.version}`],
    ];
    const addrs = Array.isArray(ov.addresses) ? ov.addresses : [];
    el.details.innerHTML = `
      <dl class="info-list">
        ${rows.map(([k, v]) => `<div class="info-row"><dt>${escapeHtml(k)}</dt><dd title="${escapeHtml(v)}">${escapeHtml(v)}</dd></div>`).join('')}
      </dl>
      <div class="net-block">
        <div class="net-title">${icon('wifi', 14)}<span>Network addresses</span></div>
        ${addrs.length
          ? `<div class="net-chips">${addrs.map((a) => `<span class="net-chip" title="${escapeHtml(a.name)} · ${escapeHtml(a.mac || '')}"><b>${escapeHtml(a.address)}</b><span>${escapeHtml(a.name)}</span></span>`).join('')}</div>`
          : `<div class="net-none">No active network interfaces found.</div>`}
      </div>`;
  }

  function applyStats(stats) {
    state.stats = stats;
    state.history = Array.isArray(stats.history) ? stats.history : [];
    const cpu = Math.max(0, Math.min(100, Number(stats.cpu) || 0));
    const mem = stats.mem || { percent: 0, used: 0, total: 0, free: 0 };
    const memPct = Math.max(0, Math.min(100, Number(mem.percent) || 0));

    el.cpu.textContent = cpu.toFixed(1);
    el.cpuBar.style.width = `${cpu}%`;
    el.cpuBar.parentElement.dataset.level = levelOf(cpu);
    el.cpuTag.textContent = loadWord(cpu);
    el.cpuSub.textContent = `${stats.cores} logical core${stats.cores === 1 ? '' : 's'}${state.overview?.cpuSpeedGhz ? ` · ${state.overview.cpuSpeedGhz} GHz` : ''}`;
    el.chartWrap.parentElement.dataset.cpuLevel = levelOf(cpu);
    el.legendCpu.textContent = `${cpu.toFixed(1)}%`;

    el.mem.textContent = memPct.toFixed(1);
    el.memBar.style.width = `${memPct}%`;
    el.memBar.parentElement.dataset.level = levelOf(memPct);
    el.memTag.textContent = loadWord(memPct);
    el.memSub.textContent = `${fmtBytes(mem.used)} of ${fmtBytes(mem.total)} used · ${fmtBytes(mem.free)} free`;
    el.legendMem.textContent = `${memPct.toFixed(1)}%`;

    el.uptime.textContent = fmtUptime(stats.uptime);
    el.uptimeTag.textContent = 'System';
    el.uptimeSub.textContent = `Atlas has been running for ${fmtClock(stats.appUptime)}`;
  }

  function applyProcessSummary() {
    const list = state.processes;
    if (!list) return;
    el.proc.textContent = list.length.toLocaleString();
    el.procTag.textContent = 'Live';
    const top = [...list].sort((a, b) => (b.mem || 0) - (a.mem || 0))[0];
    el.procCardSub.textContent = top
      ? `Top memory: ${top.name} (PID ${top.pid}) · ${fmtBytes(top.mem)}`
      : 'No processes reported.';
    el.procFootLeft.textContent = `Updated ${new Date(state.procAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })} · refreshes automatically`;
  }

  function levelOf(pct) {
    if (pct >= 85) return 'high';
    if (pct >= 65) return 'medium';
    return 'low';
  }
  function loadWord(pct) {
    if (pct >= 85) return 'Heavy';
    if (pct >= 65) return 'Busy';
    if (pct >= 35) return 'Moderate';
    if (pct >= 8) return 'Light';
    return 'Idle';
  }

  /* ---------------------------------------------------------------- */
  /*  Chart                                                           */
  /* ---------------------------------------------------------------- */

  const chart = {
    cssW: 0, cssH: 0, padL: 36, padR: 14, padT: 16, padB: 26,
  };

  function readChartColors() {
    const cs = getComputedStyle(document.documentElement);
    const get = (name, fb) => (cs.getPropertyValue(name) || '').trim() || fb;
    return {
      cpu: get('--chart-cpu', '#818cf8'),
      cpuFill: get('--chart-cpu-fill', 'rgba(129,140,248,.28)'),
      mem: get('--chart-mem', '#2dd4bf'),
      grid: get('--chart-grid', 'rgba(148,163,184,.14)'),
      label: get('--chart-label', '#7c89a8'),
      axis: get('--chart-axis', 'rgba(148,163,184,.22)'),
      surface: get('--menu-bg', '#12182c'),
      text: get('--text', '#eef2ff'),
      text2: get('--text-2', '#c7d2e8'),
      border: get('--border-strong', 'rgba(148,163,184,.24)'),
    };
  }

  function sizeCanvas() {
    const rect = el.chartWrap.getBoundingClientRect();
    const w = Math.max(0, Math.floor(rect.width));
    const h = Math.max(0, Math.floor(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    if (w === 0 || h === 0) { chart.cssW = 0; chart.cssH = 0; return false; }
    chart.cssW = w;
    chart.cssH = h;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (el.canvas.width !== pw || el.canvas.height !== ph) {
      el.canvas.width = pw;
      el.canvas.height = ph;
    }
    return true;
  }

  function traceSmooth(ctx2d, pts) {
    ctx2d.moveTo(pts[0].x, pts[0].y);
    if (pts.length === 2) { ctx2d.lineTo(pts[1].x, pts[1].y); return; }
    for (let i = 1; i < pts.length - 1; i++) {
      const xc = (pts[i].x + pts[i + 1].x) / 2;
      const yc = (pts[i].y + pts[i + 1].y) / 2;
      ctx2d.quadraticCurveTo(pts[i].x, pts[i].y, xc, yc);
    }
    const last = pts[pts.length - 1];
    ctx2d.lineTo(last.x, last.y);
  }

  function drawChart() {
    const ctx2d = el.canvas.getContext('2d');
    if (!ctx2d) return;
    if (!sizeCanvas()) return;
    const { cssW: w, cssH: h, padL, padR, padT, padB } = chart;
    const colors = readChartColors();
    ctx2d.clearRect(0, 0, w, h);
    const plotW = Math.max(10, w - padL - padR);
    const plotH = Math.max(10, h - padT - padB);
    const baseY = padT + plotH;
    const yOf = (v) => padT + plotH * (1 - Math.max(0, Math.min(100, v)) / 100);

    // Horizontal grid + percentage labels.
    ctx2d.font = '500 10.5px ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';
    ctx2d.textBaseline = 'middle';
    ctx2d.textAlign = 'right';
    for (const v of [0, 25, 50, 75, 100]) {
      const y = Math.round(yOf(v)) + 0.5;
      ctx2d.beginPath();
      ctx2d.strokeStyle = v === 0 ? colors.axis : colors.grid;
      ctx2d.lineWidth = 1;
      ctx2d.setLineDash(v === 0 ? [] : [3, 5]);
      ctx2d.moveTo(padL, y);
      ctx2d.lineTo(padL + plotW, y);
      ctx2d.stroke();
      ctx2d.setLineDash([]);
      ctx2d.fillStyle = colors.label;
      ctx2d.fillText(`${v}%`, padL - 9, y);
    }

    // X axis labels.
    const pts = state.history;
    ctx2d.textAlign = 'center';
    ctx2d.textBaseline = 'top';
    ctx2d.fillStyle = colors.label;
    if (pts.length >= 2) {
      const span = Math.max(1, Math.round((pts[pts.length - 1].t - pts[0].t) / 1000));
      const labels = [
        [padL, `${Math.round(span)}s ago`],
        [padL + plotW / 2, `${Math.round(span / 2)}s ago`],
        [padL + plotW, 'now'],
      ];
      ctx2d.textAlign = 'left'; ctx2d.fillText(labels[0][1], padL, baseY + 8);
      ctx2d.textAlign = 'center'; ctx2d.fillText(labels[1][1], labels[1][0], baseY + 8);
      ctx2d.textAlign = 'right'; ctx2d.fillText(labels[2][1], padL + plotW, baseY + 8);
    }

    if (!pts.length) {
      chart.chartPoints = [];
      ctx2d.fillStyle = colors.label;
      ctx2d.textAlign = 'center';
      ctx2d.textBaseline = 'middle';
      ctx2d.font = '500 12px ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';
      ctx2d.fillText('Waiting for the first sample…', padL + plotW / 2, padT + plotH / 2);
      return;
    }

    const n = pts.length;
    const xAt = (i) => padL + (n === 1 ? plotW : (i / (n - 1)) * plotW);
    const cpuPts = pts.map((p, i) => ({ x: xAt(i), y: yOf(p.cpu) }));
    const memPts = pts.map((p, i) => ({ x: xAt(i), y: yOf(p.mem) }));
    chart.chartPoints = { cpu: cpuPts, mem: memPts, n };

    // CPU area fill.
    if (cpuPts.length > 1) {
      const grad = ctx2d.createLinearGradient(0, padT, 0, baseY);
      grad.addColorStop(0, colors.cpuFill);
      grad.addColorStop(1, 'rgba(129,140,248,0)');
      ctx2d.beginPath();
      traceSmooth(ctx2d, cpuPts);
      ctx2d.lineTo(cpuPts[cpuPts.length - 1].x, baseY);
      ctx2d.lineTo(cpuPts[0].x, baseY);
      ctx2d.closePath();
      ctx2d.fillStyle = grad;
      ctx2d.fill();
    }

    // Lines.
    const strokeLine = (list, color, width) => {
      if (!list.length) return;
      ctx2d.beginPath();
      if (list.length === 1) {
        ctx2d.arc(list[0].x, list[0].y, width / 2 + 0.5, 0, Math.PI * 2);
        ctx2d.fillStyle = color;
        ctx2d.fill();
        return;
      }
      ctx2d.lineWidth = width;
      ctx2d.lineJoin = 'round';
      ctx2d.lineCap = 'round';
      ctx2d.strokeStyle = color;
      traceSmooth(ctx2d, list);
      ctx2d.stroke();
    };
    strokeLine(cpuPts, colors.cpu, 2.1);
    strokeLine(memPts, colors.mem, 1.8);

    // Latest value markers.
    const drawDot = (pt, color) => {
      if (!pt) return;
      ctx2d.beginPath();
      ctx2d.arc(pt.x, pt.y, 4.2, 0, Math.PI * 2);
      ctx2d.fillStyle = colors.surface;
      ctx2d.fill();
      ctx2d.beginPath();
      ctx2d.arc(pt.x, pt.y, 2.8, 0, Math.PI * 2);
      ctx2d.fillStyle = color;
      ctx2d.fill();
    };
    drawDot(cpuPts[cpuPts.length - 1], colors.cpu);
    drawDot(memPts[memPts.length - 1], colors.mem);

    // Hover crosshair.
    const hi = state.hoverIndex;
    if (hi >= 0 && hi < n) {
      const x = xAt(hi);
      ctx2d.beginPath();
      ctx2d.strokeStyle = colors.axis;
      ctx2d.lineWidth = 1;
      ctx2d.setLineDash([3, 4]);
      ctx2d.moveTo(x + 0.5, padT);
      ctx2d.lineTo(x + 0.5, baseY);
      ctx2d.stroke();
      ctx2d.setLineDash([]);
      drawDot(cpuPts[hi], colors.cpu);
      drawDot(memPts[hi], colors.mem);
    }
  }

  function onChartMove(e) {
    const pts = state.history;
    if (!pts.length || !chart.cssW) return;
    const rect = el.chartWrap.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const plotW = Math.max(10, chart.cssW - chart.padL - chart.padR);
    const n = pts.length;
    let idx;
    if (n === 1) idx = 0;
    else idx = Math.round(((x - chart.padL) / plotW) * (n - 1));
    idx = Math.max(0, Math.min(n - 1, idx));
    state.hoverIndex = idx;
    drawChart();
    showChartTip(idx);
  }

  function showChartTip(idx) {
    const pts = state.history;
    const p = pts[idx];
    if (!p) { el.chartTip.hidden = true; return; }
    const time = new Date(p.t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
    el.chartTip.innerHTML = `
      <div class="chart-tip-head">${escapeHtml(time)}</div>
      <div class="chart-tip-row"><i class="legend-dot cpu"></i><span>CPU</span><b>${(Number(p.cpu) || 0).toFixed(1)}%</b></div>
      <div class="chart-tip-row"><i class="legend-dot mem"></i><span>Memory</span><b>${(Number(p.mem) || 0).toFixed(1)}%</b></div>`;
    el.chartTip.hidden = false;
    const geo = chart.chartPoints;
    const plotW = Math.max(10, chart.cssW - chart.padL - chart.padR);
    const n = pts.length;
    const x = chart.padL + (n === 1 ? plotW : (idx / (n - 1)) * plotW);
    const tipW = el.chartTip.offsetWidth || 150;
    const tipH = el.chartTip.offsetHeight || 74;
    let left = x + 14;
    if (left + tipW > chart.cssW - 6) left = x - tipW - 14;
    left = Math.max(6, Math.min(chart.cssW - tipW - 6, left));
    let top = chart.padT + 4;
    if (geo && geo.cpu[idx]) {
      const topY = Math.min(geo.cpu[idx].y, geo.mem[idx]?.y ?? geo.cpu[idx].y);
      top = Math.max(6, Math.min(chart.cssH - tipH - 6, topY - 12));
    }
    el.chartTip.style.left = `${Math.round(left)}px`;
    el.chartTip.style.top = `${Math.round(top)}px`;
  }

  function onChartLeave() {
    if (state.hoverIndex === -1) return;
    state.hoverIndex = -1;
    el.chartTip.hidden = true;
    drawChart();
  }

  /* ---------------------------------------------------------------- */
  /*  Loaders                                                         */
  /* ---------------------------------------------------------------- */

  function setBanner(message) {
    if (!message) { el.banner.hidden = true; el.banner.innerHTML = ''; return; }
    el.banner.hidden = false;
    el.banner.innerHTML = `${icon('alertTriangle', 16)}<span></span><button type="button" class="btn btn-ghost btn-xs" id="sys-banner-retry">${icon('refresh', 13)}<span>Retry</span></button>`;
    el.banner.querySelector('span').textContent = message;
    el.banner.querySelector('#sys-banner-retry')?.addEventListener('click', () => hardRefresh());
  }

  async function loadOverview() {
    try {
      const ov = await api('/api/system/overview');
      if (!alive) return;
      state.overview = ov;
      renderOverview();
      if (state.stats) applyStats(state.stats);
    } catch (err) {
      if (!alive) return;
      el.details.innerHTML = `<div class="panel-inline-error">${icon('alertCircle', 16)}<span>${escapeHtml(err.message || 'Could not load computer details.')}</span></div>`;
    }
  }

  async function loadStats() {
    if (!alive || statsBusy) return;
    statsBusy = true;
    try {
      const stats = await api('/api/system/stats');
      if (!alive) return;
      if (state.stats === null) setBanner('');
      applyStats(stats);
      drawChart();
      el.live.classList.remove('stale');
    } catch (err) {
      if (!alive) return;
      if (!state.stats) setBanner(err.message || 'Could not read live system stats.');
      el.live.classList.add('stale');
    } finally {
      statsBusy = false;
    }
  }

  function diskLevel(percent) {
    if (percent >= 92) return 'high';
    if (percent >= 78) return 'medium';
    return 'low';
  }

  function renderDisks() {
    if (!state.disks) return;
    if (state.disksError) {
      el.disks.innerHTML = `<div class="panel-inline-error">${icon('alertCircle', 16)}<span>${escapeHtml(state.disksError)}</span><button type="button" class="btn btn-ghost btn-xs" data-disk-retry>${icon('refresh', 13)}<span>Retry</span></button></div>`;
      return;
    }
    const disks = state.disks;
    if (!disks.length) {
      el.disks.innerHTML = `<div class="panel-empty">${icon('hardDrive', 22)}<span>No mounted drives were found.</span></div>`;
      return;
    }
    el.disksSub.textContent = `${disks.length} drive${disks.length === 1 ? '' : 's'} · click Open to browse files`;
    el.disks.innerHTML = disks.map((d) => {
      const pct = Math.max(0, Math.min(100, Number(d.percent) || 0));
      const hasSize = d.total > 0;
      return `
        <div class="disk-card" data-level="${diskLevel(pct)}">
          <div class="disk-top">
            <span class="disk-ic">${icon('hardDrive', 20)}</span>
            <div class="disk-title">
              <strong title="${escapeHtml(d.label || d.name)}">${escapeHtml(d.label || d.name || d.id)}</strong>
              <span>${escapeHtml([d.type, d.fs].filter(Boolean).join(' · ') || 'Drive')}</span>
            </div>
            <button type="button" class="btn btn-ghost btn-xs disk-open" data-disk-open="${escapeHtml(d.mount)}" title="Browse ${escapeHtml(d.label || d.mount)} in Files">${icon('folderOpen', 14)}<span>Open</span></button>
          </div>
          <div class="disk-bar-row">
            <div class="meter"><i style="width:${hasSize ? pct : 0}%"></i></div>
            <b class="disk-pct">${hasSize ? `${pct.toFixed(pct % 1 === 0 ? 0 : 1)}%` : '—'}</b>
          </div>
          <div class="disk-meta">
            <span>${hasSize ? `<b>${fmtBytes(d.used)}</b> used` : 'Size unavailable'}</span>
            <span>${hasSize ? `${fmtBytes(d.free)} free of ${fmtBytes(d.total)}` : escapeHtml(d.mount)}</span>
          </div>
          <div class="disk-mount" title="${escapeHtml(d.mount)}">${escapeHtml(d.mount)}</div>
        </div>`;
    }).join('');
  }

  async function loadDisks(force = false) {
    if (!alive || disksBusy) return;
    disksBusy = true;
    state.disksError = null;
    if (!state.disks) {
      el.disks.innerHTML = Array.from({ length: 2 }, () => `<div class="disk-card disk-card-sk"><div class="sk sk-line" style="width:42%;height:14px"></div><div class="sk sk-line" style="width:100%;height:8px;margin:18px 0 12px"></div><div class="sk sk-line" style="width:66%"></div></div>`).join('');
    }
    try {
      const data = await api(`/api/system/disks${force ? '?force=1' : ''}`);
      if (!alive) return;
      state.disks = data.disks || [];
      state.disksError = null;
      renderDisks();
    } catch (err) {
      if (!alive) return;
      state.disks = state.disks || [];
      state.disksError = err.message || 'Could not read drives.';
      renderDisks();
    } finally {
      disksBusy = false;
    }
  }

  /* ---------------------------------------------------------------- */
  /*  Processes                                                       */
  /* ---------------------------------------------------------------- */

  function filteredProcesses() {
    const list = state.processes || [];
    const tokens = state.procFilter.toLowerCase().trim().split(/\s+/).filter(Boolean);
    let out = list;
    if (tokens.length) {
      out = list.filter((p) => {
        const hay = `${p.name} ${p.pid} ${p.title || ''} ${p.path || ''}`.toLowerCase();
        return tokens.every((t) => hay.includes(t));
      });
    }
    const { key, dir } = state.procSort;
    const mult = dir === 'asc' ? 1 : -1;
    out = [...out].sort((a, b) => {
      let c = 0;
      if (key === 'name') c = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      else if (key === 'pid') c = a.pid - b.pid;
      else if (key === 'cpu') c = (a.cpu ?? -1) - (b.cpu ?? -1);
      else c = (a.mem || 0) - (b.mem || 0);
      if (c !== 0) return c * mult;
      return (b.mem || 0) - (a.mem || 0) || a.name.localeCompare(b.name);
    });
    return out;
  }

  function psortIcon(key) {
    if (state.procSort.key !== key) return `<span class="th-sort-ic dim">${icon('chevronsUpDown', 12)}</span>`;
    return `<span class="th-sort-ic on">${icon(state.procSort.dir === 'asc' ? 'chevronUp' : 'chevronDown', 12)}</span>`;
  }

  function psortAria(key) {
    if (state.procSort.key !== key) return '';
    return ` aria-sort="${state.procSort.dir === 'asc' ? 'ascending' : 'descending'}"`;
  }

  function procRowHtml(p) {
    const cpu = p.cpu == null ? null : Math.max(0, Math.min(100, Number(p.cpu) || 0));
    const sub = p.title || p.path || '';
    const tags = [];
    if (p.self) tags.push('<span class="mini-tag accent">Atlas</span>');
    else if (p.protected) tags.push('<span class="mini-tag">System</span>');
    const disabled = p.protected ? 'disabled' : '';
    return `
      <tr class="proc-row${p.self ? ' is-self' : ''}" data-pid="${p.pid}">
        <td class="proc-col-name">
          <div class="proc-name-wrap">
            <span class="proc-ic">${icon(p.self ? 'sparkles' : 'exe', 15)}</span>
            <div class="proc-name-text">
              <span class="proc-title-line"><span class="proc-name">${escapeHtml(p.name)}</span>${tags.join('')}</span>
              <span class="proc-sub" title="${escapeHtml(sub)}">${escapeHtml(sub || `PID ${p.pid}`)}</span>
            </div>
          </div>
        </td>
        <td class="proc-col-pid">${p.pid}</td>
        <td class="proc-col-cpu">
          <div class="proc-cpu-wrap">
            <span class="proc-cpu-num">${cpu == null ? '—' : `${cpu.toFixed(1)}%`}</span>
            <span class="proc-cpu-bar"><i style="width:${cpu == null ? 0 : Math.max(cpu, cpu > 0 ? 3 : 0)}%"></i></span>
          </div>
        </td>
        <td class="proc-col-mem" title="${escapeHtml(fmtBytes(p.privateMem || p.mem))}">${fmtBytes(p.mem)}</td>
        <td class="proc-col-act">
          <button type="button" class="btn btn-ghost btn-xs proc-end" data-end="${p.pid}" ${disabled} title="${p.protected ? (p.self ? 'Atlas protects its own server process' : 'Protected system process') : `End ${escapeHtml(p.name)}`}">${icon('power', 13)}<span>End</span></button>
        </td>
      </tr>`;
  }

  function renderProcesses() {
    if (state.processes === null && state.procError) {
      el.procSub.textContent = 'Process list unavailable';
      el.procWrap.innerHTML = `
        <div class="proc-empty">
          <span class="empty-art danger">${icon('alertCircle', 24)}</span>
          <strong>Couldn't read the process list</strong>
          <p>${escapeHtml(state.procError)}</p>
          <button type="button" class="btn btn-ghost btn-xs" data-proc-retry>${icon('refresh', 13)}<span>Try again</span></button>
        </div>`;
      el.procFootLeft.textContent = 'Process list unavailable.';
      return;
    }
    if (!state.processes) return;
    const all = state.processes;
    const rows = filteredProcesses();
    const MAX_ROWS = 150;
    const shown = rows.slice(0, MAX_ROWS);
    const isFiltering = state.procFilter.trim().length > 0;
    if (!all.length) {
      el.procWrap.innerHTML = `<div class="proc-empty"><span class="empty-art">${icon('inbox', 24)}</span><strong>No processes reported</strong><p>Your operating system didn't return any processes.</p></div>`;
    } else if (!rows.length) {
      el.procWrap.innerHTML = `<div class="proc-empty"><span class="empty-art">${icon('search', 24)}</span><strong>No processes match “${escapeHtml(state.procFilter.trim())}”</strong><p>Try a shorter name or clear the filter to see everything.</p><button type="button" class="btn btn-ghost btn-xs" data-proc-clear>${icon('x', 13)}<span>Clear filter</span></button></div>`;
    } else {
      el.procWrap.innerHTML = `
        <table class="proc-table" aria-label="Running processes">
          <thead>
            <tr>
              <th class="proc-col-name"${psortAria('name')}><button type="button" class="th-sort" data-psort="name">Process ${psortIcon('name')}</button></th>
              <th class="proc-col-pid"${psortAria('pid')}><button type="button" class="th-sort" data-psort="pid">PID ${psortIcon('pid')}</button></th>
              <th class="proc-col-cpu"${psortAria('cpu')}><button type="button" class="th-sort" data-psort="cpu">CPU ${psortIcon('cpu')}</button></th>
              <th class="proc-col-mem"${psortAria('mem')}><button type="button" class="th-sort" data-psort="mem">Memory ${psortIcon('mem')}</button></th>
              <th class="proc-col-act"><span class="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>${shown.map(procRowHtml).join('')}</tbody>
        </table>`;
    }
    const total = all.length;
    const matched = rows.length;
    const unit = (n) => `${n.toLocaleString()} process${n === 1 ? '' : 'es'}`;
    let sub = `${unit(total)}`;
    if (isFiltering) sub = `${matched.toLocaleString()} of ${unit(total)} match “${state.procFilter.trim()}”`;
    if (matched > MAX_ROWS) sub += ` · showing top ${MAX_ROWS}`;
    el.procSub.textContent = sub;
    el.procFilterClear.hidden = !isFiltering;
  }

  async function loadProcesses({ quiet = false } = {}) {
    if (!alive || procBusy) return;
    procBusy = true;
    if (!quiet) el.procRefresh.classList.add('spinning');
    try {
      const data = await api('/api/system/processes');
      if (!alive) return;
      state.processes = data.processes || [];
      state.procError = null;
      state.procAt = Date.now();
      renderProcesses();
      applyProcessSummary();
    } catch (err) {
      if (!alive) return;
      state.procError = err.message || 'Could not read the process list.';
      if (state.processes === null) {
        el.procCardSub.textContent = 'Process list unavailable';
        renderProcesses();
      }
      else {
        // Keep the previous list; surface the problem softly.
        el.procFootLeft.textContent = `Couldn't refresh: ${state.procError}`;
      }
    } finally {
      procBusy = false;
      el.procRefresh.classList.remove('spinning');
    }
  }

  async function endProcess(pid) {
    const p = (state.processes || []).find((x) => x.pid === pid);
    if (!p) { toast('That process is no longer running.', { type: 'warning' }); return; }
    if (p.protected) {
      toast(p.self ? 'Atlas protects its own server process.' : `“${p.name}” is protected and cannot be ended from Atlas.`, { type: 'warning', title: 'Protected process' });
      return;
    }
    let succeeded = false;
    const ok = await confirmDialog({
      title: `End “${p.name}”?`,
      message: `This forcefully ends ${p.name} (PID ${p.pid}). Any unsaved work in that program will be lost.`,
      confirmLabel: 'End task',
      danger: true,
      iconName: 'power',
      onConfirm: async () => {
        await api('/api/system/processes/kill', { method: 'POST', body: { pid } });
        succeeded = true;
      },
    });
    if (!ok) return;
    if (succeeded) toast(`Ended “${p.name}” (PID ${p.pid})`, { type: 'success', duration: 3200 });
    await loadProcesses({ quiet: true });
  }

  /* ---------------------------------------------------------------- */
  /*  Events                                                          */
  /* ---------------------------------------------------------------- */

  async function hardRefresh() {
    if (!alive) return;
    setButtonBusy(el.refresh, true, 'Refreshing…');
    try {
      await Promise.all([loadOverview(), loadStats(), loadDisks(true), loadProcesses()]);
    } finally {
      if (alive) setButtonBusy(el.refresh, false);
    }
  }

  el.refresh.addEventListener('click', hardRefresh);
  el.disksRefresh.addEventListener('click', async () => {
    el.disksRefresh.classList.add('spinning');
    await loadDisks(true);
    el.disksRefresh.classList.remove('spinning');
  });
  el.disks.addEventListener('click', (e) => {
    const openBtn = e.target.closest('[data-disk-open]');
    if (openBtn) { ctx.navigate(openBtn.dataset.diskOpen); return; }
    if (e.target.closest('[data-disk-retry]')) loadDisks(true);
  });
  el.procRefresh.addEventListener('click', () => loadProcesses());
  el.procFilter.addEventListener('input', () => {
    state.procFilter = el.procFilter.value;
    renderProcesses();
  });
  el.procFilter.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && el.procFilter.value) {
      e.preventDefault();
      e.stopPropagation();
      el.procFilter.value = '';
      state.procFilter = '';
      renderProcesses();
    }
  });
  el.procFilterClear.addEventListener('click', () => {
    el.procFilter.value = '';
    state.procFilter = '';
    renderProcesses();
    el.procFilter.focus();
  });
  el.procWrap.addEventListener('click', (e) => {
    const sortBtn = e.target.closest('[data-psort]');
    if (sortBtn) {
      const key = sortBtn.dataset.psort;
      if (state.procSort.key === key) state.procSort = { key, dir: state.procSort.dir === 'asc' ? 'desc' : 'asc' };
      else state.procSort = { key, dir: key === 'cpu' || key === 'mem' ? 'desc' : 'asc' };
      renderProcesses();
      return;
    }
    const endBtn = e.target.closest('[data-end]');
    if (endBtn) {
      if (endBtn.disabled) return;
      endProcess(Number(endBtn.dataset.end));
      return;
    }
    if (e.target.closest('[data-proc-retry]')) { loadProcesses(); return; }
    if (e.target.closest('[data-proc-clear]')) {
      el.procFilter.value = '';
      state.procFilter = '';
      renderProcesses();
      el.procFilter.focus();
    }
  });

  el.chartWrap.addEventListener('pointermove', onChartMove);
  el.chartWrap.addEventListener('pointerleave', onChartLeave);

  /* ---------------------------------------------------------------- */
  /*  Timers / observers                                              */
  /* ---------------------------------------------------------------- */

  const ro = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => { if (alive) drawChart(); })
    : null;
  ro?.observe(el.chartWrap);
  const onWinResize = () => { if (alive) drawChart(); };
  window.addEventListener('resize', onWinResize);

  const themeObs = new MutationObserver(() => { if (alive) drawChart(); });
  themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  const statsTimer = setInterval(() => { if (!document.hidden) loadStats(); }, 2000);
  const procTimer = setInterval(() => { if (!document.hidden) loadProcesses({ quiet: true }); }, 4500);
  const diskTimer = setInterval(() => { if (!document.hidden) loadDisks(false); }, 30000);

  // Kick everything off.
  loadOverview();
  loadStats();
  loadDisks(false);
  loadProcesses();

  return {
    unmount() {
      alive = false;
      clearInterval(statsTimer);
      clearInterval(procTimer);
      clearInterval(diskTimer);
      ro?.disconnect();
      themeObs.disconnect();
      window.removeEventListener('resize', onWinResize);
    },
    refresh: hardRefresh,
  };
}
