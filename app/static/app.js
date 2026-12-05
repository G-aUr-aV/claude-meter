import {
  columnChart, cumulativeChart, sparkline, calendar, punchcard, miniColumns, heatLegend, odometer, gauge,
  showTip, hideTip, tipContent, placeTip,
} from './charts.js';
import * as fmt from './format.js';

// ------------------------------------------------------------------ helpers

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
const DAY = 86_400_000;
const HOUR = 3_600_000;
const MIN = 60_000;
const THEME_COLOR = { light: '#d3d9d7', dark: '#202427' };  // the housing behind the top bar

const store = {
  get(k, d) { try { const v = localStorage.getItem('cm.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('cm.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

const slotColor = (slot) => (slot >= 0 && slot < 8 ? `var(--s${slot + 1})` : 'var(--other)');
const typeColor = (k) => `var(--t-${k})`;
const TYPE_ORDER = ['cache_read', 'input', 'cache_write', 'output', 'tools'];
const TYPE_NAMES = { cache_read: 'Cache read', input: 'Input', cache_write: 'Cache write', output: 'Output', tools: 'Web search' };
const UNLOGGED_TIP = "Claude Code's own cost tracker counts some calls it never writes to a transcript (classifiers, titles, summaries, background work). This estimate is the tracker's total minus every logged call in the same app run, per model. It can't be traced to individual responses, so it's left out unless you turn on Unlogged calls.";

function modelLabel(m) {
  if (!m) return 'Unknown';
  let r = m.match(/^claude-(\d+)-(\d+)-([a-z]+)/);
  if (r) return `${cap(r[3])} ${r[1]}.${r[2]}`;
  r = m.match(/^claude-(\d+)-([a-z]+)/);
  if (r) return `${cap(r[2])} ${r[1]}`;
  r = m.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-|$)/);
  if (r) return `${cap(r[1])} ${r[2]}${r[3] ? '.' + r[3] : ''}`;
  return m;
}
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const about = (v) => `about ${fmt.usd(Math.round(v))}`;

function deltaHtml(cur, prev, label) {
  if (!prev) return cur > 0 ? esc(label === 'yesterday' ? 'No spend yesterday to compare with' : `No spend in ${label} to compare with`) : '';
  const d = (cur - prev) / prev;
  const up = d >= 0;
  return `<b class="${up ? 'up' : 'down'}">${up ? 'Up' : 'Down'} ${esc(fmt.pct(Math.abs(d)))}</b> from ${esc(label)} (${esc(fmt.usd(prev))})`;
}

// Open rows and registers with Enter or Space as well as a click.
function activate(node, fn) {
  node.addEventListener('click', fn);
  node.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(e); } });
}

// ------------------------------------------------------------------ state

const state = {
  tab: 'overview',
  preset: store.get('preset', '30d'),
  custom: store.get('custom', null),
  project: '',
  model: '',
  // Transcript-only by default: every dollar traces to a logged API response. The tracker estimate is opt-in.
  unlogged: store.get('include_tracker_extra', false),
  metric: store.get('metric', 'cost'),
  split: store.get('split', 'model'),
  unit: store.get('unit', 'auto'),
  tableView: false,
  options: null,
  settings: null,
  plans: {},
  dataVersion: null,
  status: null,
  lastCallTs: null,
  cache: {},
  sessions: { q: '', sort: 'cost', offset: 0, limit: 50 },
  projectsExpanded: false,
  drawer: null,
  drawerReturn: null,
};

// ------------------------------------------------------------------ range

function startOfDay(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }

function currentRange() {
  const now = new Date();
  const today = startOfDay(now);
  switch (state.preset) {
    case 'today': return { start: +today, end: null, label: 'Today', compare: 'yesterday' };
    case '7d': return { start: +addDays(today, -6), end: null, label: 'Last 7 days', compare: 'the previous 7 days' };
    case '30d': return { start: +addDays(today, -29), end: null, label: 'Last 30 days', compare: 'the previous 30 days' };
    case '90d': return { start: +addDays(today, -89), end: null, label: 'Last 90 days', compare: 'the previous 90 days' };
    case 'mtd': return { start: +new Date(now.getFullYear(), now.getMonth(), 1), end: null, label: 'Month to date', compare: 'the same span before it' };
    case 'ytd': return { start: +new Date(now.getFullYear(), 0, 1), end: null, label: 'Year to date', compare: 'the same span before it' };
    case 'custom': {
      const c = state.custom;
      if (c && c.from && c.to) {
        const [fy, fm, fd] = c.from.split('-').map(Number);
        const [ty, tm, td] = c.to.split('-').map(Number);
        const s = new Date(fy, fm - 1, fd);
        const e = addDays(new Date(ty, tm - 1, td), 1);
        return { start: +s, end: +e, label: `${fmt.fmtDayShort(+s)} to ${fmt.fmtDayShort(+e - 1)}`, compare: 'the same span before it' };
      }
      return { start: +addDays(today, -29), end: null, label: 'Last 30 days', compare: 'the previous 30 days' };
    }
    default: return { start: null, end: null, label: 'All time', compare: 'the same span before it' };
  }
}

const rangePhrase = (r) => (state.preset === 'custom' ? r.label : r.label.charAt(0).toLowerCase() + r.label.slice(1));

function baseParams(extra = {}) {
  const r = currentRange();
  return { start: r.start, end: r.end, project: state.project, model: state.model, unlogged: state.unlogged, tz: fmt.TZ, ...extra };
}

function qs(params) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== '') u.set(k, String(v));
  return u.toString();
}

async function api(path, params = {}, init) {
  const res = await fetch(`api/${path}${Object.keys(params).length ? '?' + qs(params) : ''}`, init);
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

// ------------------------------------------------------------------ filter bar

function syncControls() {
  $$('#presets button').forEach((b) => b.classList.toggle('on', b.dataset.preset === state.preset));
  $('#custom-range').hidden = state.preset !== 'custom';
  $$('#metric-seg button').forEach((b) => b.classList.toggle('on', b.dataset.metric === state.metric));
  $$('#split-seg button').forEach((b) => b.classList.toggle('on', b.dataset.split === state.split));
  $$('#unit-seg button').forEach((b) => b.classList.toggle('on', b.dataset.unit === state.unit));
  $('#f-unlogged').checked = state.unlogged;
  $('#f-project').value = state.project;
  $('#f-model').value = state.model;
  $('#table-toggle').setAttribute('aria-pressed', String(state.tableView));
  $('#export').href = 'api/export.csv?' + qs(baseParams());
}

function fillFilterOptions() {
  const o = state.options;
  if (!o) return;
  $('#f-project').innerHTML = '<option value="">All projects</option>' + o.projects.map((x) =>
    `<option value="${esc(x.value)}">${esc(x.label)}</option>`).join('');
  $('#f-model').innerHTML = '<option value="">All models</option>' + o.models.map((x) =>
    `<option value="${esc(x.value)}">${esc(x.label)}</option>`).join('');
  $('#f-project').value = state.project;
  $('#f-model').value = state.model;
}

function projectColor(project) {
  const list = state.options ? state.options.projects : [];
  const i = list.findIndex((p) => p.value === project);
  return slotColor(i >= 0 && i < 8 ? i : -1);
}

function onFiltersChanged() {
  store.set('preset', state.preset);
  store.set('include_tracker_extra', state.unlogged);
  state.sessions.offset = 0;
  syncControls();
  refresh();
}

function setTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  $('meta[name="theme-color"]').setAttribute('content', THEME_COLOR[theme]);
}

function wireFilters() {
  $('#presets').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    state.preset = b.dataset.preset;
    if (state.preset === 'custom') {
      const c = state.custom || {};
      const r = currentRange();
      $('#custom-from').value = c.from || new Date(r.start || Date.now() - 29 * DAY).toISOString().slice(0, 10);
      $('#custom-to').value = c.to || new Date().toISOString().slice(0, 10);
      syncControls();
      return;
    }
    onFiltersChanged();
  });
  $('#custom-apply').addEventListener('click', () => {
    const from = $('#custom-from').value;
    const to = $('#custom-to').value;
    if (!from || !to) return;
    state.custom = from <= to ? { from, to } : { from: to, to: from };
    store.set('custom', state.custom);
    onFiltersChanged();
  });
  $('#f-project').addEventListener('change', (e) => { state.project = e.target.value; onFiltersChanged(); });
  $('#f-model').addEventListener('change', (e) => { state.model = e.target.value; onFiltersChanged(); });
  $('#f-unlogged').addEventListener('change', (e) => { state.unlogged = e.target.checked; onFiltersChanged(); });
  $('#metric-seg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    state.metric = b.dataset.metric;
    store.set('metric', state.metric);
    syncControls();
    renderMain();
  });
  $('#split-seg').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    state.split = b.dataset.split;
    store.set('split', state.split);
    syncControls();
    await loadMain();
  });
  $('#unit-seg').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    state.unit = b.dataset.unit;
    store.set('unit', state.unit);
    syncControls();
    await loadMain();
  });
  $('#table-toggle').addEventListener('click', () => {
    state.tableView = !state.tableView;
    syncControls();
    renderMain();
  });
  $('#theme-toggle').addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    setTheme(next);
    store.set('theme', next);
    rerenderCharts();
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
    if (store.get('theme', null)) return;
    setTheme(e.matches ? 'dark' : 'light');
  });
}

// ------------------------------------------------------------------ routing

function setTab(tab) {
  if (!['overview', 'sessions', 'pricing', 'system'].includes(tab)) tab = 'overview';
  if (state.drawer) closeDrawer();
  state.tab = tab;
  $$('.tabs a').forEach((a) => {
    a.classList.toggle('active', a.dataset.tab === tab);
    if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  $$('.view').forEach((v) => { v.hidden = v.dataset.view !== tab; });
  $('#filterbar').hidden = tab === 'pricing' || tab === 'system';
  refresh();
}

async function refresh(silent = false) {
  const main = $('#main');
  if (silent) main.classList.add('refreshing');
  try {
    if (state.tab === 'overview') await loadOverview();
    else if (state.tab === 'sessions') await loadSessions();
    else if (state.tab === 'pricing') await loadPricing();
    else if (state.tab === 'system') await loadSystem();
  } catch (err) {
    console.error(err);
  } finally {
    main.classList.remove('refreshing');
  }
}

// ------------------------------------------------------------------ overview

async function loadOverview() {
  const p = baseParams();
  const now = new Date();
  const m0 = +new Date(now.getFullYear(), now.getMonth(), 1);
  const m1 = +new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const hour0 = Math.floor(Date.now() / HOUR) * HOUR;
  const [ov, ts, br, act, mts, lim, tape] = await Promise.all([
    api('overview', p),
    api('timeseries', { ...p, split: state.split, unit: state.unit }),
    api('breakdown', p),
    api('activity', p),
    api('timeseries', { ...p, start: m0, end: m1, unit: 'day', split: 'type' }),
    api('limits', { unlogged: state.unlogged }),
    api('timeseries', { ...p, start: hour0 - 23 * HOUR, end: null, unit: 'hour', split: 'model' }),
  ]);
  Object.assign(state.cache, { ov, ts, br, act, mts, lim, tape });
  renderOverview();
  updateBadge();
}

async function loadMain() {
  state.cache.ts = await api('timeseries', { ...baseParams(), split: state.split, unit: state.unit });
  renderMain();
}

async function loadLimits() {
  state.cache.lim = await api('limits', { unlogged: state.unlogged });
  updateBadge();
}

function renderOverview() {
  if (!state.cache.ov) return;
  renderHero();
  renderGauges();
  renderMain();
  renderMonth();
  renderEconomics();
  renderModels();
  renderProjects();
  renderActivity();
  renderAttribution();
  renderTools();
  renderTape();  // last: it fills the height the gauge column ends up with
}

function rerenderCharts() {
  if (state.tab === 'overview' && state.cache.ov) {
    renderGauges();
    renderMain();
    renderMonth();
    renderProjects();
    renderActivity();
    renderTape();
  }
  if (state.drawer) renderDrawerChart();
}

function renderHero() {
  const { ov, br } = state.cache;
  const r = currentRange();
  const c = ov.current;
  $('#hero-title').textContent = `Spend at API prices, ${rangePhrase(r)}`;
  odometer($('#hero-odo'), c.cost, { digits: 4, unit: 'USD', label: `${fmt.usd(c.cost)} at API prices, ${rangePhrase(r)}` });
  $('#hero-delta').innerHTML = state.preset === 'all'
    ? (c.first_ts ? `Since ${esc(fmt.fmtDay(c.first_ts))}` : '')
    : deltaHtml(c.cost, ov.previous.cost, r.compare);
  const info = `<span class="info" tabindex="0" data-tip="${esc(UNLOGGED_TIP)}" aria-label="${esc(UNLOGGED_TIP)}">?</span>`;
  const parts = [];
  if (state.unlogged) parts.push(`Logged API calls <b>${esc(fmt.usd(c.cost - c.unlogged_cost))}</b>, unlogged calls estimated at <b>${esc(fmt.usd(c.unlogged_cost))}</b> ${info}`);
  else if (ov.unlogged_available > 0.005) parts.push(`About <b>${esc(fmt.usd(ov.unlogged_available))}</b> more in unlogged calls is left out ${info}`);
  if (c.fast_cost > 0) parts.push(`Fast mode cost <b>${esc(fmt.usd(c.fast_cost))}</b>.`);
  $('#hero-split').innerHTML = parts.join(' ');
  renderDisc();
  renderRegisters(br.models.slice(0, 4));
  const foot = [];
  if (c.messages) {
    foot.push(`${fmt.int(c.messages)} API calls in ${fmt.int(c.sessions)} sessions over ${ov.active_days} active day${ov.active_days === 1 ? '' : 's'}, about ${fmt.usd(ov.avg_per_active_day)} a day.`);
    if (ov.peak_day) foot.push(`Busiest: ${fmt.fmtDayShort(ov.peak_day.day)}, ${fmt.usd(ov.peak_day.cost)}.`);
  }
  $('#hero-foot').textContent = foot.join(' ');
}

function renderDisc() {
  const lim = state.cache.lim;
  const latest = state.status && state.status.latest;
  const burn = lim ? lim.burn_per_hour : 0;
  const disc = $('#disc');
  disc.classList.toggle('still', !(burn > 0));
  if (burn > 0) disc.style.setProperty('--spin', `${Math.max(1.2, Math.min(12, 48 / burn)).toFixed(2)}s`);
  $('#disc-cap').innerHTML = burn > 0
    ? `Turning at <b>${esc(fmt.usd(burn))}</b> an hour`
    : latest ? `Standing still. Last call ${esc(fmt.relTime(latest.ts))}.` : 'Standing still. No calls yet.';
}

// The recorder tape: spend in each of the last 24 hours, whatever the date range.
function renderTape() {
  const { tape } = state.cache;
  const host = $('#tape');
  const cost = tape.buckets.map((_, i) => tape.series.reduce((a, s) => a + (s.cost[i] || 0), 0));
  columnChart(host, {
    buckets: tape.buckets, series: [{ label: 'Spent', cost }], values: (s) => s.cost, color: () => 'var(--ink-3)',
    fmtY: fmt.usdAxis, fmtValue: fmt.usd, fmtX: (b) => fmt.bucketLabel(b, 'hour'), fmtXLong: (b) => fmt.bucketLabel(b, 'hour', true),
    partialIndex: tape.buckets.length - 1, height: host.clientHeight, emptyText: 'No calls in the last 24 hours',
  });
  const total = cost.reduce((a, b) => a + b, 0);
  $('#tape-cap').textContent = `The last 24 hours, by hour: ${fmt.usd(total)}`;
}

// Registers keep their elements between refreshes, so the wheels roll to the new value.
function renderRegisters(models) {
  const host = $('#regs');
  const key = models.map((m) => m.model).join('|');
  if (host.dataset.key !== key) {
    host.dataset.key = key;
    host.innerHTML = models.map((m) => `<button type="button" class="reg" data-model="${esc(m.model)}" title="Show only ${esc(m.label)}">
      <span class="nm"><i class="swatch" style="background:${slotColor(m.slot)}"></i>${esc(m.label)}</span>
      <span class="odo" role="img"></span><span class="rate"></span></button>`).join('');
    $$('.reg', host).forEach((b) => b.addEventListener('click', () => {
      state.model = state.model === b.dataset.model ? '' : b.dataset.model;
      onFiltersChanged();
    }));
  }
  models.forEach((m, i) => {
    const b = host.children[i];
    b.setAttribute('aria-pressed', String(state.model === m.model));
    odometer($('.odo', b), m.cost, { digits: 4, label: `${m.label}: ${fmt.usd(m.cost)}` });
    $('.rate', b).textContent = m.rates ? `${fmt.usdRate(m.rates.input)} in, ${fmt.usdRate(m.rates.output)} out` : 'No price found';
  });
  host.hidden = !models.length;
}

function renderGauges() {
  const lim = state.cache.lim;
  if (!lim) return;
  const now = Date.now();
  const f = lim.five_hour;
  gauge($('#g5'), f.cost, f.limit, `5-hour window: ${fmt.usd(f.cost)} used${f.limit ? `, ${about(f.limit)} limit` : ''}`);
  $('#g5-value').textContent = fmt.usd(f.cost);
  const of5 = f.limit ? `of ${about(f.limit)}` : '';
  $('#g5-of').innerHTML = f.start
    ? `${esc(of5)}<br>resets ${esc(fmt.fmtTime(f.end))}, in ${esc(fmt.duration(f.end - now))}`
    : `${esc(of5)}${of5 ? '<br>' : ''}no window open`;
  const foot5 = [];
  if (f.basis === 'hits') foot5.push(f.samples === 1 ? 'The mark is where Claude refused your requests last time.' : `The mark is the median of your last ${f.samples} limit hits.`);
  else if (f.basis === 'heavy') foot5.push('No limit hits yet, so the mark is a heavy window for you: the 90th percentile of the last 30 days.');
  else foot5.push('Not enough history yet to place a limit.');
  if (f.start && f.limit && f.cost > 0) {
    if (f.cost >= f.limit) foot5.push("You're past the usual mark.");
    else {
      const rate = f.cost / Math.max(now - f.start, 15 * MIN);
      const eta = now + (f.limit - f.cost) / rate;
      foot5.push(eta < f.end ? `At this pace you reach it around ${fmt.fmtTime(eta)}.` : `At this pace the window ends near ${fmt.usd(f.projected)}.`);
    }
  } else if (!f.start) foot5.push('The next window opens with your next message.');
  $('#g5-foot').textContent = foot5.join(' ');

  const w = lim.seven_day;
  gauge($('#gw'), w.cost, w.limit, `This week: ${fmt.usd(w.cost)} used${w.limit ? `, ${about(w.limit)} limit` : ''}`);
  $('#gw-value').textContent = fmt.usd(w.cost);
  const ofw = w.limit ? `of ${about(w.limit)}` : '';
  $('#gw-of').innerHTML = `${esc(ofw)}${ofw ? '<br>' : ''}${w.resets_known ? `resets ${esc(fmt.fmtWeekday(w.end))} ${esc(fmt.fmtTime(w.end))}` : 'the last 7 days'}`;
  const footw = [];
  if (w.basis === 'hits') footw.push(w.samples === 1 ? 'The mark is where you hit the weekly limit last time.' : `The mark is the median of your last ${w.samples} weekly limit hits.`);
  else if (w.basis === 'heavy') footw.push('No weekly limit hits yet, so the mark is a heavy week for you: the 90th percentile of the last 8.');
  else footw.push('Not enough history yet to place a limit.');
  footw.push(w.resets_known ? `${fmt.duration(w.end - now)} left.` : 'The reset time shows after your first weekly limit.');
  $('#gw-foot').textContent = footw.join(' ');
}

function updateBadge() {
  const f = state.cache.lim && state.cache.lim.five_hour;
  if (!navigator.setAppBadge || !navigator.clearAppBadge) return;
  const pct = f && f.start && f.limit ? Math.min(999, Math.round((f.cost / f.limit) * 100)) : 0;
  (pct > 0 ? navigator.setAppBadge(pct) : navigator.clearAppBadge()).catch(() => undefined);
}

function addSlip(call) {
  const host = $('#slips');
  const s = document.createElement('div');
  s.className = 'slip';
  const b = document.createElement('b');
  b.textContent = `+$${call.cost.toFixed(3)}`;
  s.append(b, ` ${call.label}, ${call.project_label}`);
  host.prepend(s);
  while (host.children.length > 3) host.lastChild.remove();
  setTimeout(() => s.remove(), 2900);
}

function orderSeries(ts) {
  if (state.split === 'type') return [...ts.series].sort((a, b) => TYPE_ORDER.indexOf(a.key) - TYPE_ORDER.indexOf(b.key));
  return ts.series;
}

function seriesColor(s) {
  if (state.split === 'type') return typeColor(s.key);
  if (state.split === 'project') return s.key === '__other__' ? 'var(--other)' : projectColor(s.key);
  return slotColor(s.slot);
}

function renderMain() {
  const { ts } = state.cache;
  if (!ts) return;
  const series = orderSeries(ts).filter((s) => s[state.metric].some((v) => v > 0));
  const isCost = state.metric === 'cost';
  const fv = isCost ? fmt.usd : (v) => fmt.num(v);
  const now = Date.now();
  let partial = -1;
  ts.buckets.forEach((b, i) => { if (b <= now && (ts.buckets[i + 1] ?? Infinity) > now) partial = i; });
  const unitName = { hour: 'Hourly', day: 'Daily', week: 'Weekly', month: 'Monthly' }[ts.unit];
  const by = { model: 'model', type: 'token type', project: 'project' }[state.split];
  $('#main-sub').textContent = `${unitName} ${isCost ? 'cost at API prices' : 'tokens'}, by ${by}.${partial >= 0 ? ' The last bar is still filling.' : ''}`;

  const chartHost = $('#main-chart');
  const tableHost = $('#main-table');
  chartHost.hidden = state.tableView;
  tableHost.hidden = !state.tableView;
  if (state.tableView) {
    const rows = ts.buckets.map((b, i) => {
      const total = series.reduce((a, s) => a + (s[state.metric][i] || 0), 0);
      return total > 0 ? `<tr><td>${esc(fmt.bucketLabel(b, ts.unit, true))}</td>${series.map((s) =>
        `<td class="r">${esc(fv(s[state.metric][i] || 0))}</td>`).join('')}<td class="r strong">${esc(fv(total))}</td></tr>` : '';
    }).join('');
    tableHost.innerHTML = `<div class="table-wrap"><table class="data"><thead><tr><th>${esc(cap(ts.unit))}</th>${series.map((s) =>
      `<th class="r">${esc(s.label)}</th>`).join('')}<th class="r">Total</th></tr></thead><tbody>${rows ||
      '<tr><td class="dim">No usage in this range</td></tr>'}</tbody></table></div>`;
  } else {
    columnChart(chartHost, {
      buckets: ts.buckets, series, values: (s) => s[state.metric], color: seriesColor,
      fmtY: isCost ? fmt.usdAxis : fmt.num, fmtValue: fv,
      fmtX: (b) => fmt.bucketLabel(b, ts.unit), fmtXLong: (b) => fmt.bucketLabel(b, ts.unit, true),
      partialIndex: partial, height: 270,
    });
  }
  $('#main-legend').innerHTML = series.map((s) => {
    const total = s[state.metric].reduce((a, b) => a + b, 0);
    return `<span class="item"><i class="swatch" style="background:${seriesColor(s)}"></i>${esc(s.label)} <b>${esc(fv(total))}</b></span>`;
  }).join('');
}

function renderMonth() {
  const { ov, mts } = state.cache;
  const mo = ov.month;
  const s = state.settings || {};
  const days = mts.buckets;
  const daily = days.map((_, i) => mts.series.reduce((a, x) => a + (x.cost[i] || 0), 0));
  const now = Date.now();
  let nowIndex = days.findIndex((d, i) => d <= now && (days[i + 1] ?? Infinity) > now);
  if (nowIndex < 0) nowIndex = days.length - 1;
  const planLabel = ((state.plans[s.plan] || {}).label || 'your plan').replace(/ \(.*\)$/, '');  // drop "(was Max 20×)" in sentences
  const reference = s.monthly_budget ? { value: s.monthly_budget, label: `Budget ${fmt.usd(s.monthly_budget)}` }
    : s.plan_price > 0 ? { value: s.plan_price, label: `${planLabel} ${fmt.usd(s.plan_price)}` } : null;
  const monthName = fmt.fmtMonth(mo.start).split(' ')[0];
  $('#month-title').textContent = `${monthName} so far`;
  $('#month-sub').textContent = state.project || state.model ? 'Running total for the filtered project or model' : 'Running total against your plan';
  $('#month-stats').innerHTML = `
    <div><span><i class="line-key"></i>Month to date</span><b>${esc(fmt.usd(mo.mtd))}</b></div>
    <div><span><i class="line-key dash"></i>Projected</span><b>${mo.projected != null ? esc(fmt.usd(mo.projected)) : '—'}</b></div>
    <div><span><i class="line-key ${reference ? 'ref' : ''}"></i>${reference ? (s.monthly_budget ? 'Budget' : 'Plan price') : 'Last month'}</span><b>${esc(fmt.usd(reference ? reference.value : mo.last_month))}</b></div>`;
  cumulativeChart($('#month-chart'), {
    days, daily, nowIndex, projected: mo.projected, reference,
    fmtValue: (v, axis) => (axis ? fmt.usdAxis(v) : fmt.usd(v)),
    fmtX: (d) => String(new Date(d).getDate()), fmtXLong: fmt.fmtDay, height: 190,
  });
  const pv = $('#plan-value');
  const price = s.plan_price;
  pv.hidden = !(price > 0);
  if (price > 0) {
    const mult = mo.mtd / price;
    pv.innerHTML = `<div class="stat-big">${mult >= 10 ? Math.round(mult) : mult.toFixed(1)}<small>×</small></div>
      <p>${esc(monthName)} so far is worth ${esc(fmt.usd(mo.mtd))} at API prices, against ${esc(fmt.usd(price))} for ${esc(planLabel)}.${mult >= 1 ? ' The plan has paid for itself.' : ''}
      Last month came to ${esc(fmt.usd(mo.last_month))}.</p>`;
  }
}

function renderEconomics() {
  const c = state.cache.ov.current;
  const rows = [
    { k: 'cache_read', tokens: c.cache_read, cost: c.cost_cache_read },
    { k: 'input', tokens: c.input, cost: c.cost_input },
    { k: 'cache_write', tokens: c.cache_write, cost: c.cost_cache_write },
    { k: 'output', tokens: c.output, cost: c.cost_output },
  ];
  if (c.web_search > 0) rows.push({ k: 'tools', tokens: 0, cost: c.cost_tools, searches: c.web_search });
  const tokTotal = rows.reduce((a, r) => a + r.tokens, 0) || 1;
  const costTotal = rows.reduce((a, r) => a + r.cost, 0) || 1;
  const stack = (field, total) => rows.filter((r) => r[field] > 0).map((r) =>
    `<i data-k="${r.k}" style="flex:${(r[field] / total).toFixed(6)};background:${typeColor(r.k)}"></i>`).join('');
  const ratio = c.cost > 0 ? c.nocache_cost / c.cost : 0;
  const tr = rows.map((r) => `<tr>
      <td><span class="name-cell"><i class="swatch" style="background:${typeColor(r.k)}"></i>${esc(TYPE_NAMES[r.k])}</span></td>
      <td class="r">${r.searches ? esc(fmt.int(r.searches)) + ' searches' : esc(fmt.num(r.tokens))}</td>
      <td class="r dim">${r.searches ? '—' : esc(fmt.pct(r.tokens / tokTotal, 1))}</td>
      <td class="r strong">${esc(fmt.usd(r.cost))}</td>
      <td class="r dim">${esc(fmt.pct(r.cost / costTotal, 1))}</td>
      <td class="r">${r.tokens ? esc(fmt.usdRate((r.cost / r.tokens) * 1e6)) : '—'}</td>
    </tr>`).join('');
  const cr = rows[0];
  const out = rows[3];
  const insight = c.tokens > 0
    ? `Cache reads are <b>${esc(fmt.pct(cr.tokens / tokTotal))}</b> of your tokens but <b>${esc(fmt.pct(cr.cost / costTotal))}</b> of the cost.
       Output is <b>${esc(fmt.pct(out.tokens / tokTotal, 1))}</b> of tokens and <b>${esc(fmt.pct(out.cost / costTotal))}</b> of the cost.`
    : 'No usage in this range.';
  $('#econ').innerHTML = `
    <div class="econ-top">
      <div><h4>Saved by prompt caching</h4><div class="stat-big">${esc(fmt.usd(c.cache_savings))}</div>
        <p>${esc(fmt.pct(c.cache_hit_rate))} of prompt tokens came from cache${ratio > 1.05 ? `, ${ratio.toFixed(1)}× cheaper than without it` : ''}.</p></div>
      <div><h4>Tokens processed</h4><div class="stat-big">${esc(fmt.num(c.tokens))}</div>
        <p>${esc(fmt.num(c.output))} of them output, thinking included.</p></div>
    </div>
    <div class="econ-bars">
      <div class="econ-row"><span class="lbl">Tokens</span><div class="stack">${stack('tokens', tokTotal)}</div><span class="tot">${esc(fmt.num(c.tokens))}</span></div>
      <div class="econ-row"><span class="lbl">Cost</span><div class="stack">${stack('cost', costTotal)}</div><span class="tot">${esc(fmt.usd(c.cost))}</span></div>
    </div>
    <div class="table-wrap"><table class="data">
      <thead><tr><th>Type</th><th class="r">Tokens</th><th class="r">Share</th><th class="r">Cost</th><th class="r">Share</th><th class="r">Per million</th></tr></thead>
      <tbody>${tr}</tbody></table></div>
    <p class="insight">${insight}</p>`;
  $$('#econ .stack i').forEach((seg) => {
    const r = rows.find((x) => x.k === seg.dataset.k);
    seg.addEventListener('pointerenter', (e) => showTip(e, (t) => tipContent(t, TYPE_NAMES[r.k], [
      { value: r.searches ? `${fmt.int(r.searches)} searches` : fmt.num(r.tokens), label: r.searches ? '' : `tokens, ${fmt.pct(r.tokens / tokTotal, 1)}`, color: typeColor(r.k), key: 'rect' },
      { value: fmt.usd(r.cost), label: `cost, ${fmt.pct(r.cost / costTotal, 1)}`, key: 'none' },
    ])));
    seg.addEventListener('pointermove', placeTip);
    seg.addEventListener('pointerleave', hideTip);
  });
}

function renderModels() {
  const rows = state.cache.br.models;
  const total = rows.reduce((a, r) => a + r.cost, 0) || 1;
  if (!rows.length) { $('#models').innerHTML = '<p class="list-empty">No usage in this range.</p>'; return; }
  $('#models').innerHTML = `<table class="data">
    <thead><tr><th>Model</th><th class="r">Cost</th><th>Share</th><th class="r">Tokens</th><th class="r">Calls</th><th class="r">Cache hit</th><th class="r">Per call</th></tr></thead>
    <tbody>${rows.map((r) => {
      const prompt = r.input + r.cache_write + r.cache_read;
      return `<tr class="click${state.model === r.model ? ' on' : ''}" tabindex="0" data-model="${esc(r.model)}" title="Show only ${esc(r.label)}">
        <td><span class="name-cell"><i class="swatch" style="background:${slotColor(r.slot)}"></i><b>${esc(r.label)}</b>
          ${r.rates ? '' : '<span class="tag">no price</span>'}</span></td>
        <td class="r strong">${esc(fmt.usd(r.cost))}</td>
        <td><div class="share"><div class="trough"><i style="width:${(r.cost / total * 100).toFixed(1)}%"></i></div><span>${esc(fmt.pct(r.cost / total))}</span></div></td>
        <td class="r">${esc(fmt.num(r.tokens))}</td>
        <td class="r">${esc(fmt.int(r.messages))}</td>
        <td class="r">${esc(fmt.pct(prompt ? r.cache_read / prompt : 0))}</td>
        <td class="r dim">${esc(fmt.usd(r.messages ? (r.cost - r.unlogged_cost) / r.messages : 0))}</td>
      </tr>`;
    }).join('')}</tbody></table>`;
  $$('#models tr.click').forEach((tr) => activate(tr, () => {
    state.model = state.model === tr.dataset.model ? '' : tr.dataset.model;
    onFiltersChanged();
  }));
}

function renderProjects() {
  const rows = state.cache.br.projects;
  const host = $('#projects');
  if (!rows.length) { host.innerHTML = '<p class="list-empty">No usage in this range.</p>'; return; }
  const max = rows[0].cost || 1;
  const total = rows.reduce((a, r) => a + r.cost, 0) || 1;
  const shown = state.projectsExpanded ? rows : rows.slice(0, 7);
  host.innerHTML = shown.map((r, i) => `
    <div class="rank-row${state.project === r.project ? ' active' : ''}" tabindex="0" role="button" data-project="${esc(r.project ?? '')}" title="${esc(r.project ?? '')}">
      <div style="min-width:0"><div class="title">${esc(r.label)}</div>
        <div class="meta">${esc(fmt.pct(r.cost / total))} of spend, ${esc(fmt.int(r.sessions))} sessions, mostly ${esc(modelLabel(r.top_model))}, last ${esc(fmt.relTime(r.last_ts))}</div></div>
      <div class="spark-host" data-i="${i}"></div>
      <div class="cost">${esc(fmt.usd(r.cost))}</div>
      <div class="trough"><i style="width:${(r.cost / max * 100).toFixed(1)}%"></i></div>
    </div>`).join('') + (rows.length > 7 ? `<button class="btn ghost small" id="proj-more" type="button" style="margin-top:8px;justify-self:start">${state.projectsExpanded ? 'Show fewer' : `Show all ${rows.length}`}</button>` : '');
  $$('#projects .spark-host').forEach((h) => sparkline(h, shown[+h.dataset.i].trend, { height: 28, color: 'var(--ink-3)', accent: 'var(--ink-2)' }));
  $$('#projects .rank-row').forEach((row) => activate(row, () => {
    state.project = state.project === row.dataset.project ? '' : row.dataset.project;
    onFiltersChanged();
  }));
  const more = $('#proj-more');
  if (more) more.addEventListener('click', () => { state.projectsExpanded = !state.projectsExpanded; renderProjects(); });
}

function renderActivity() {
  const h = state.cache.act.heatmap;
  punchcard($('#punchcard'), h.punchcard, h.punchcard_messages, { fmtValue: fmt.usd });
  heatLegend($('#punch-legend'));
  calendar($('#calendar'), h.calendar, { fmtValue: fmt.usd, fmtDay: fmt.fmtDay, fmtMonth: fmt.fmtMonthShort });
  heatLegend($('#cal-legend'));
  const total = h.calendar.cost.reduce((a, b) => a + b, 0);
  const active = h.calendar.cost.filter((v) => v > 0).length;
  $('#calendar-sub').textContent = `${fmt.usd(total)} across ${active} active days in the 12 months to ${fmt.fmtDay(h.calendar.days[h.calendar.days.length - 1])}`;
  renderWindows();
}

// The last twelve 5-hour windows under the gauge; red where Claude refused requests.
function renderWindows() {
  const lim = state.cache.lim;
  const host = $('#g5-windows');
  if (!lim || !host) return;
  miniColumns(host, lim.windows.map((w) => ({ ...w, value: w.cost, accent: w.hit })), {
    height: 40, color: 'var(--ink-3)', accent: 'var(--red)',
    tip: (t, d) => tipContent(t, `${fmt.fmtDateTime(d.start)} to ${fmt.fmtTime(d.end)}`, [
      { value: fmt.usd(d.cost), label: 'spent', key: 'none' },
      { value: fmt.int(d.messages), label: 'API calls', key: 'none' },
    ], d.hit ? 'Claude refused requests in this window' : null),
  });
}

function listBlock(title, items, fmtV = fmt.usd, empty = 'Nothing yet') {
  const max = Math.max(...items.map((x) => x.value), 0) || 1;
  return `<div class="list"><h4>${esc(title)}</h4>${items.length ? items.map((x) => `
    <div class="list-row" title="${esc(x.title || x.name)}"><span class="n">${esc(x.name)}</span><span class="v">${esc(fmtV(x.value))}</span>
    <div class="trough"><i style="width:${(x.value / max * 100).toFixed(1)}%"></i></div></div>`).join('') : `<div class="list-empty">${esc(empty)}</div>`}</div>`;
}

function renderAttribution() {
  const a = state.cache.br.attribution;
  const sp = a.split;
  const parts = [
    { k: 'Main conversation', v: sp.main, c: 'var(--s1)' },
    { k: 'Subagents', v: sp.subagents, c: 'var(--s3)' },
    ...(state.unlogged ? [{ k: 'Unlogged calls', v: sp.unlogged, c: 'var(--other)' }] : []),
  ].filter((p) => p.v > 0);
  const tot = parts.reduce((x, p) => x + p.v, 0) || 1;
  $('#attribution').innerHTML = `
    <div class="split-bar">${parts.map((p) => `<i style="flex:${p.v / tot};background:${p.c}"></i>`).join('')}</div>
    <div class="split-legend">${parts.map((p) => `<span><i class="swatch" style="background:${p.c}"></i>${esc(p.k)} <b>${esc(fmt.usd(p.v))}</b> <span class="muted">${esc(fmt.pct(p.v / tot))}</span></span>`).join('')}</div>
    <div class="cols">
      ${listBlock('Subagent types', a.agents.map((x) => ({ name: x.name, value: x.cost })), fmt.usd, 'No subagents')}
      ${listBlock('Skills', a.skills.map((x) => ({ name: x.name, value: x.cost })), fmt.usd, 'No skill-attributed calls')}
      ${listBlock('MCP servers', a.mcp.map((x) => ({ name: x.name, value: x.cost })), fmt.usd, 'No MCP-attributed calls')}
      ${listBlock('Effort level', a.effort.map((x) => ({ name: cap(x.name), value: x.cost })), fmt.usd)}
    </div>`;
}

function renderTools() {
  const t = state.cache.br.tools;
  $('#tools-sub').textContent = `${fmt.int(t.total)} tool calls in this range`;
  const clean = (n) => (n.startsWith('mcp__') ? `${n.split('__').slice(2).join('__')} (${n.split('__')[1]})` : n);
  $('#tools').innerHTML = `<div class="cols">
    ${listBlock('Most used tools', t.tools.slice(0, 10).map((x) => ({ name: clean(x.name), title: x.name, value: x.calls })), fmt.int, 'No tool calls')}
    ${listBlock('MCP servers', t.servers.map((x) => ({ name: x.name, value: x.calls })), fmt.int, 'No MCP tool calls')}
  </div>`;
}

// ------------------------------------------------------------------ sessions

let searchTimer = null;

async function loadSessions() {
  const s = state.sessions;
  state.cache.sessions = await api('sessions', { ...baseParams(), q: s.q, sort: s.sort, limit: s.limit, offset: s.offset });
  renderSessions();
}

function renderSessions() {
  const data = state.cache.sessions;
  const r = currentRange();
  $('#sessions-sub').textContent = `${fmt.int(data.total)} sessions, ${rangePhrase(r)}${state.project ? ', one project' : ''}${state.model ? ', one model' : ''}`;
  const max = Math.max(...data.rows.map((x) => x.cost), 0) || 1;
  const body = $('#sessions-body');
  if (!data.rows.length) {
    body.innerHTML = '<tr><td colspan="8" class="dim" style="padding:28px 6px">No sessions match. Try a wider range or a shorter search.</td></tr>';
  } else {
    const slots = state.options ? state.options.models : [];
    body.innerHTML = data.rows.map((x) => {
      const dots = x.models.map((m) => {
        const o = slots.find((y) => y.value === m);
        return `<i class="swatch" title="${esc(modelLabel(m))}" style="background:${slotColor(o ? o.slot : -1)}"></i>`;
      }).join('');
      return `<tr class="click" tabindex="0" data-sid="${esc(x.session_id)}">
        <td class="title-cell"><div class="s-title">${esc(x.display_title)}</div>
          <div class="s-meta"><span class="chip">${esc(x.project_label)}</span>${x.branch && x.branch !== 'HEAD' ? `<span>⎇ ${esc(x.branch)}</span>` : ''}${x.agents ? `<span>${x.agents} subagent${x.agents === 1 ? '' : 's'}</span>` : ''}</div></td>
        <td class="dim">${esc(fmt.fmtDateTime(x.first_ts))}</td>
        <td class="r">${esc(fmt.duration(x.last_ts - x.first_ts))}</td>
        <td class="r">${esc(fmt.int(x.messages))}</td>
        <td><span class="dots">${dots}</span></td>
        <td class="r">${esc(fmt.num(x.tokens))}</td>
        <td class="r dim">${esc(fmt.pct(x.cache_hit_rate))}</td>
        <td class="r"><span class="cost-cell"><b>${esc(fmt.usd(x.cost))}</b><span class="trough"><i style="width:${(x.cost / max * 100).toFixed(1)}%"></i></span>
          ${x.unlogged_cost > 0.005 && state.unlogged ? `<span class="unl">incl. ${esc(fmt.usd(x.unlogged_cost))} unlogged</span>` : ''}</span></td>
      </tr>`;
    }).join('');
  }
  $$('#sessions-body tr.click').forEach((tr) => activate(tr, () => openDrawer(tr.dataset.sid)));
  const from = data.total ? data.offset + 1 : 0;
  const to = Math.min(data.total, data.offset + data.rows.length);
  $('#pager').innerHTML = `<span>${from} to ${to} of ${fmt.int(data.total)}</span>
    <span class="btns"><button class="btn ghost small" id="pg-prev" type="button" ${data.offset <= 0 ? 'disabled' : ''}>Previous</button>
    <button class="btn ghost small" id="pg-next" type="button" ${to >= data.total ? 'disabled' : ''}>Next</button></span>`;
  $('#pg-prev').addEventListener('click', () => { state.sessions.offset = Math.max(0, data.offset - data.limit); loadSessions(); });
  $('#pg-next').addEventListener('click', () => { state.sessions.offset = data.offset + data.limit; loadSessions(); });
}

function wireSessions() {
  $('#s-q').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.sessions.q = e.target.value; state.sessions.offset = 0; loadSessions(); }, 220);
  });
  $('#s-sort').addEventListener('change', (e) => { state.sessions.sort = e.target.value; state.sessions.offset = 0; loadSessions(); });
}

// ------------------------------------------------------------------ session drawer

async function openDrawer(sid) {
  state.drawerReturn = document.activeElement;
  $('#drawer').hidden = false;
  $('#drawer-backdrop').hidden = false;
  $('#d-title').textContent = 'Loading session';
  $('#d-meta').innerHTML = '';
  $('#d-body').innerHTML = '';
  $('#drawer-close').focus();
  try {
    state.drawer = await api(`sessions/${encodeURIComponent(sid)}`);
  } catch {
    $('#d-title').textContent = 'Session not found';
    return;
  }
  renderDrawer();
}

function closeDrawer() {
  $('#drawer').hidden = true;
  $('#drawer-backdrop').hidden = true;
  state.drawer = null;
  hideTip();
  if (state.drawerReturn && document.contains(state.drawerReturn)) state.drawerReturn.focus();
}

function renderDrawer() {
  const d = state.drawer;
  const t = d.totals;
  $('#d-title').textContent = d.title;
  $('#d-meta').innerHTML = [
    `<span class="chip" title="${esc(d.cwd)}">${esc(d.project_label)}</span>`,
    d.branch && d.branch !== 'HEAD' ? `<span class="chip">⎇ ${esc(d.branch)}</span>` : '',
    `<span class="chip">${esc(fmt.fmtDateTime(t.first_ts))}, ${esc(fmt.duration(t.last_ts - t.first_ts))}</span>`,
    d.version ? `<span class="chip">Claude Code ${esc(d.version)}</span>` : '',
    `<button class="chip" id="d-copy" title="Copy the session id" type="button"><span class="mono">${esc(d.session_id.slice(0, 8))}</span> Copy id</button>`,
  ].join('');
  $('#d-copy').addEventListener('click', (e) => {
    if (!navigator.clipboard) return;
    navigator.clipboard.writeText(d.session_id).then(() => { e.currentTarget.lastChild.textContent = ' Copied'; }, () => undefined);
  });
  const tr = d.tracker;
  const run = d.run;
  const listFace = (title, items, fv) => `<article class="face">${listBlock(title, items, fv)}</article>`;
  $('#d-body').innerHTML = `
    <div class="mini-kpis">
      <div><span>Cost at API prices</span><b>${esc(fmt.usd(t.cost))}</b></div>
      <div><span>Unlogged calls</span><b>${esc(fmt.usd(t.unlogged_cost))}</b></div>
      <div><span>Tokens</span><b>${esc(fmt.num(t.tokens))}</b></div>
      <div><span>Cache hit, saved</span><b>${esc(fmt.pct(t.cache_hit_rate))}, ${esc(fmt.usd(t.cache_savings))}</b></div>
    </div>
    ${tr && run ? `<article class="face"><header class="face-head"><div><h3>Claude Code's own tracker</h3>
      <p class="sub">The client's cost counter covers the whole app run${run.sessions > 1 ? `, which hosted ${run.sessions} sessions` : ''}, so compare it with every logged call in that run</p></div></header>
      <div class="compare">
        <div><span>Tracker, whole run</span><b>${esc(fmt.usd(run.total_cost))}</b></div>
        <div><span>Logged calls in the run</span><b>${esc(fmt.usd(run.logged_cost))}</b></div>
        <div><span>Gap, the unlogged estimate</span><b>${esc(fmt.usd(run.unlogged_cost))}</b></div>
        <div><span>Lines changed</span><b>+${esc(fmt.int(tr.lines_added || 0))} / −${esc(fmt.int(tr.lines_removed || 0))}</b></div>
        <div><span>API time</span><b>${esc(fmt.duration(tr.api_ms))}</b></div>
        <div><span>Subagent spend</span><b>${esc(fmt.usd(t.subagent_cost))}</b></div>
        <div><span>API calls</span><b>${esc(fmt.int(t.messages))}</b></div>
      </div></article>` : ''}
    <article class="face"><header class="face-head"><div><h3>Spend over the session</h3>
      <p class="sub" id="d-chart-sub">By model</p></div></header>
      <div class="chart-host" id="d-chart"></div><div class="legend" id="d-legend"></div></article>
    <div class="cols">
      ${listFace('Models', d.models.map((m) => ({ name: m.label, value: m.cost })), fmt.usd)}
      ${listFace('Subagents', d.agents.map((a) => ({ name: `${a.agent_type || 'subagent'} ${a.agent_id ? a.agent_id.slice(0, 7) : ''}`.trim(), value: a.cost })), fmt.usd)}
      ${listFace('Tools', d.tools.map((x) => ({ name: x.name, value: x.calls })), fmt.int)}
    </div>
    ${d.first_prompt ? `<article class="face"><h3>First prompt</h3><div class="prompt" style="margin-top:10px">${esc(d.first_prompt)}</div>
      ${d.last_prompt && d.last_prompt !== d.first_prompt ? `<h3 style="margin-top:14px">Last prompt</h3><div class="prompt" style="margin-top:10px">${esc(d.last_prompt)}</div>` : ''}</article>` : ''}
  `;
  renderDrawerChart();
}

function renderDrawerChart() {
  const d = state.drawer;
  if (!d || !$('#d-chart')) return;
  const rows = d.timeline.filter((r) => state.unlogged || r[8] === 'logged');
  if (!rows.length) return;
  const t0 = rows[0][0];
  const t1 = rows[rows.length - 1][0] + 1;
  const span = Math.max(t1 - t0, MIN);
  const steps = [MIN, 5 * MIN, 15 * MIN, 30 * MIN, 60 * MIN, 180 * MIN, 360 * MIN, 720 * MIN, DAY];
  const step = steps.find((s) => span / s <= 72) || DAY;
  const start = t0 - (t0 % step);
  const n = Math.ceil((t1 - start) / step);
  const models = d.models.map((m) => ({ key: m.price_model, label: m.label, slot: m.slot, cost: new Array(n).fill(0) }));
  const idx = Object.fromEntries(models.map((m, i) => [m.key, i]));
  for (const r of rows) {
    const i = Math.min(n - 1, Math.floor((r[0] - start) / step));
    const m = models[idx[r[1]]];
    if (m) m.cost[i] += r[2];
  }
  const buckets = Array.from({ length: n }, (_, i) => start + i * step);
  const series = models.filter((m) => m.cost.some((v) => v > 0)).reverse();
  const long = step >= DAY;
  columnChart($('#d-chart'), {
    buckets, series, values: (s) => s.cost, color: (s) => slotColor(s.slot), fmtY: fmt.usdAxis, fmtValue: fmt.usd,
    fmtX: (b) => (long ? fmt.fmtDayShort(b) : fmt.fmtTime(b)), fmtXLong: (b) => `${fmt.fmtDateTime(b)}, ${fmt.duration(step)}`, height: 200,
  });
  $('#d-chart-sub').textContent = `Cost per ${fmt.duration(step)}, by model`;
  $('#d-legend').innerHTML = series.slice().reverse().map((s) => `<span class="item"><i class="swatch" style="background:${slotColor(s.slot)}"></i>${esc(s.label)} <b>${esc(fmt.usd(s.cost.reduce((a, b) => a + b, 0)))}</b></span>`).join('');
}

// ------------------------------------------------------------------ pricing & plan

async function loadSettings() {
  const r = await api('settings');
  state.settings = r.settings;
  state.plans = r.plans;
}

async function loadPricing() {
  const [p] = await Promise.all([api('pricing'), loadSettings()]);
  renderSettingsForm();
  const fetched = p.fetched_at ? `fetched ${fmt.fmtDay(Date.parse(p.fetched_at))}` : 'bundled';
  const checked = p.checked_at ? `, last checked ${fmt.relTime(Date.parse(p.checked_at))}` : '';
  $('#pricing-sub').textContent = `USD per million tokens for ${p.models.length} models, ${fetched}${checked}`;
  const notes = [];
  if (p.error) notes.push(`The last refresh failed (${p.error}), so the stored table is in use.`);
  if (p.estimated.length) {
    notes.push(`Priced as a close relative until the price table lists them: ${p.estimated.map((e) =>
      `${modelLabel(e.model)} as ${modelLabel(e.priced_as)} (${fmt.int(e.messages)} calls)`).join(', ')}. Treat their cost as an estimate.`);
  }
  if (p.unpriced.length) {
    notes.push(`No price found for ${p.unpriced.map((u) => `${u.model} (${fmt.int(u.messages)} calls)`).join(', ')}, so those calls count as $0. Add them to a PRICING_OVERRIDES file.`);
  }
  notes.push(`Source: ${p.source}`);
  const notice = $('#pricing-notice');
  notice.hidden = false;
  notice.className = 'notice' + (p.error || p.unpriced.length || p.estimated.length ? ' warn' : '');
  notice.innerHTML = notes.map((n) => `<p>${esc(n)}</p>`).join('');
  const tier = (m) => (m.tiers || []).map((t) => `above ${fmt.num(t.above)}: ${fmt.usdRate(t.input)} in, ${fmt.usdRate(t.output)} out`).join('; ');
  $('#pricing-table').innerHTML = `<table class="data">
    <thead><tr><th>Model</th><th class="r">Input</th><th class="r">Output</th><th class="r">5m cache write</th><th class="r">1h cache write</th>
      <th class="r">Cache read</th><th>Long prompts</th><th class="r">Fast</th><th class="r">US-only</th><th class="r">Your spend</th></tr></thead>
    <tbody>${p.models.map((m) => `<tr class="${m.used ? '' : 'unused'}">
      <td><span class="name-cell"><b>${esc(m.label)}</b><span class="muted mono">${esc(m.model)}</span></span></td>
      <td class="r">${esc(fmt.usdRate(m.input))}</td><td class="r">${esc(fmt.usdRate(m.output))}</td>
      <td class="r">${esc(fmt.usdRate(m.cache_write_5m))}</td><td class="r">${esc(fmt.usdRate(m.cache_write_1h))}</td>
      <td class="r">${esc(fmt.usdRate(m.cache_read))}</td>
      <td class="dim">${esc(tier(m) || '—')}</td>
      <td class="r dim">${m.fast ? esc(m.fast + '×') : '—'}</td>
      <td class="r dim">${m.geo_us && m.geo_us !== 1 ? esc(m.geo_us + '×') : '—'}</td>
      <td class="r ${m.used ? 'strong' : ''}">${m.used ? esc(fmt.usd(m.cost)) : '—'}</td></tr>`).join('')}</tbody></table>`;
}

function renderSettingsForm() {
  const s = state.settings;
  const sel = $('#set-plan');
  sel.innerHTML = Object.entries(state.plans).map(([k, v]) => `<option value="${esc(k)}">${esc(v.label)}${v.price ? `, $${v.price} a month` : ''}</option>`).join('');
  sel.value = s.plan;
  $('#set-price').value = s.plan_price ?? '';
  $('#set-budget').value = s.monthly_budget ?? '';
}

function wireSettings() {
  $('#set-plan').addEventListener('change', (e) => {
    const p = state.plans[e.target.value];
    if (p && p.price != null) $('#set-price').value = p.price;
  });
  $('#settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = { plan: $('#set-plan').value, plan_price: $('#set-price').value, monthly_budget: $('#set-budget').value };
    try {
      const r = await api('settings', {}, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      state.settings = r.settings;
      $('#settings-saved').textContent = 'Plan saved';
    } catch {
      $('#settings-saved').textContent = 'Not saved. Check that the prices are numbers.';
    }
    setTimeout(() => { $('#settings-saved').textContent = ''; }, 2400);
  });
  $('#pricing-refresh').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    b.textContent = 'Refreshing';
    await api('pricing/refresh', {}, { method: 'POST' });
    setTimeout(async () => { await loadPricing(); b.disabled = false; b.textContent = 'Refresh from LiteLLM'; }, 2500);
  });
}

// ------------------------------------------------------------------ system

async function loadSystem() {
  const s = await api('status');
  state.status = s;
  const i = s.ingest;
  const stat = (label, value) => `<div class="stat"><span>${esc(label)}</span><b>${esc(value)}</b></div>`;
  $('#sys-stats').innerHTML = [
    stat('State', cap(i.state)),
    stat('Last scan', fmt.relTime(i.last_cycle_at)),
    stat('Scan took', i.last_cycle_ms != null ? `${fmt.int(i.last_cycle_ms)} ms` : '—'),
    stat('Files tracked', fmt.int(s.files.n)),
    stat('Pruned by Claude Code', fmt.int(s.files.missing)),
    stat('Lines read', fmt.num(s.files.lines)),
    stat('Bytes read', fmt.num(s.files.bytes) + 'B'),
    stat('API calls indexed', fmt.int(s.messages.n - s.messages.unlogged)),
    stat('Unlogged slices', fmt.int(s.messages.unlogged)),
    stat('Sessions', fmt.int(s.messages.sessions)),
    stat('Sessions with tracker', fmt.int(s.trackers)),
    stat('Database', s.db_bytes != null ? fmt.num(s.db_bytes) + 'B' : '—'),
    stat('Poll interval', `${s.poll_seconds} s`),
    stat('Data version', String(s.data_version)),
    stat('Prices', `${s.pricing.models} models`),
    stat('Version', s.version),
  ].join('');
  const ok = '<svg class="status-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="var(--ok)"/><path d="M4.8 8.2l2.1 2.1 4.3-4.6" stroke="#fff" stroke-width="1.6" fill="none" stroke-linecap="round"/></svg>';
  const bad = '<svg class="status-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="var(--red)"/><path d="M5.5 5.5l5 5M10.5 5.5l-5 5" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/></svg>';
  $('#sys-sources').innerHTML = s.sources.map((x) => `<div class="src-row">${x.exists ? ok : bad}<span class="mono">${esc(x.path)}</span>
    <span class="muted" style="margin-left:auto">${x.exists ? 'Mounted' : 'Not found'}</span></div>`).join('')
    + `<div class="src-row"><span class="muted">Database</span><span class="mono" style="margin-left:auto">${esc(s.db_path)}</span></div>`;
  $('#sys-errors').innerHTML = i.errors.length ? i.errors.slice().reverse().map((e) => `<div class="err-row"><span class="muted">${esc(fmt.relTime(e.at))}</span><span class="mono">${esc(e.message)}</span></div>`).join('')
    : '<p class="list-empty">No errors.</p>';
}

// ------------------------------------------------------------------ status polling

function renderSync(s) {
  const pill = $('#sync');
  const label = $('#sync-label');
  pill.classList.remove('live', 'busy', 'down');
  if (!s) { pill.classList.add('down'); label.textContent = 'Offline'; return; }
  const i = s.ingest;
  if (i.progress && i.progress.total) {
    pill.classList.add('busy');
    label.textContent = `Indexing, ${fmt.pct(i.progress.done / i.progress.total)}`;
  } else if (i.state === 'starting') {
    pill.classList.add('busy');
    label.textContent = 'Starting';
  } else {
    pill.classList.add('live');
    label.textContent = `Read ${fmt.relTime(i.last_cycle_at)}`;
  }
  const empty = s.messages.n === 0;
  $('#empty-state').hidden = !empty || state.tab !== 'overview';
  if (empty) {
    const noSource = s.sources.every((x) => !x.exists);
    $('#empty-title').textContent = noSource ? 'No transcript folder found' : i.cycles > 0 ? 'No Claude Code usage yet' : 'Reading your transcripts';
    $('#empty-body').innerHTML = noSource
      ? `Mount <code>~/.claude/projects</code> into the container at <code>${esc(s.sources.map((x) => x.path).join(', '))}</code>, then restart it.`
      : i.cycles > 0 ? 'Start a Claude Code session. It shows up here within seconds.'
        : 'The first pass indexes every session once. After that only new lines are read.';
    // The disc turns and the bar shows only while the first pass runs.
    $('#empty-progress').parentElement.hidden = noSource || i.cycles > 0;
    $('#empty-state .disc').classList.toggle('still', noSource || i.cycles > 0);
    $('#empty-progress').style.width = i.progress && i.progress.total ? `${(i.progress.done / i.progress.total) * 100}%` : '8%';
  }
}

async function poll() {
  try {
    const s = await api('status');
    state.status = s;
    renderSync(s);
    const latest = s.latest;
    if (latest && state.lastCallTs !== null && latest.ts > state.lastCallTs && state.tab === 'overview' && !document.hidden) addSlip(latest);
    state.lastCallTs = latest ? latest.ts : 0;
    if (state.dataVersion !== null && s.data_version !== state.dataVersion && !document.hidden) {
      state.dataVersion = s.data_version;
      state.options = await api('filters');
      fillFilterOptions();
      if (state.tab !== 'overview') await loadLimits();
      await refresh(true);
    } else if (state.cache.lim && state.cache.lim.five_hour.end && Date.now() > state.cache.lim.five_hour.end) {
      await loadLimits();  // the window closed with no new data
      if (state.tab === 'overview') renderGauges();
    }
    state.dataVersion = s.data_version;
    if (state.tab === 'overview' && state.cache.lim) renderDisc();
  } catch {
    renderSync(null);
  }
}

// ------------------------------------------------------------------ tooltips for [data-tip]

function wireInfoTips() {
  const show = (e) => {
    const t = e.target.closest('[data-tip]');
    if (!t) return;
    showTip(e, (tip) => { const p = document.createElement('div'); p.className = 'tip-note'; p.style.margin = 0; p.style.color = 'var(--ink-2)'; p.textContent = t.dataset.tip; tip.appendChild(p); });
  };
  document.addEventListener('pointerover', show);
  document.addEventListener('pointerout', (e) => { if (e.target.closest('[data-tip]')) hideTip(); });
  document.addEventListener('pointermove', (e) => { if (e.target.closest('[data-tip]')) placeTip(e); });
  document.addEventListener('focusin', (e) => {
    const t = e.target.closest('[data-tip]');
    if (!t) return;
    const r = t.getBoundingClientRect();
    show({ target: t, clientX: r.right, clientY: r.bottom });
  });
  document.addEventListener('focusout', (e) => { if (e.target.closest('[data-tip]')) hideTip(); });
}

// ------------------------------------------------------------------ init

async function init() {
  wireFilters();
  wireSessions();
  wireSettings();
  wireInfoTips();
  $('#drawer-close').addEventListener('click', closeDrawer);
  $('#drawer-backdrop').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.drawer) closeDrawer(); });
  $('#sync').addEventListener('click', () => { location.hash = '#system'; });
  $('#rescan').addEventListener('click', async () => { await api('rescan', {}, { method: 'POST' }); setTimeout(loadSystem, 1200); });
  window.addEventListener('hashchange', () => setTab(location.hash.slice(1)));
  let rt = null;
  let lastWidth = window.innerWidth;
  window.addEventListener('resize', () => {
    if (window.innerWidth === lastWidth) return;
    lastWidth = window.innerWidth;
    clearTimeout(rt);
    rt = setTimeout(rerenderCharts, 120);
  });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => undefined);

  try {
    const [opts] = await Promise.all([api('filters'), loadSettings()]);
    state.options = opts;
  } catch { /* server still starting */ }
  fillFilterOptions();
  syncControls();
  await poll();
  setTab(location.hash.slice(1) || 'overview');
  setInterval(poll, 5000);
}

init();
