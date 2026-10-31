import {
  columnChart, cumulativeChart, sparkline, calendar, punchcard, miniColumns, heatLegend,
  showTip, hideTip, tipContent, placeTip,
} from './charts.js';
import * as fmt from './format.js';

// ------------------------------------------------------------------ helpers

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
const DAY = 86_400_000;

const store = {
  get(k, d) { try { const v = localStorage.getItem('cm.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('cm.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

const slotColor = (slot) => (slot >= 0 && slot < 8 ? `var(--s${slot + 1})` : 'var(--other)');
const typeColor = (k) => `var(--t-${k})`;
const TYPE_ORDER = ['cache_read', 'input', 'cache_write', 'output', 'tools'];
const TYPE_NAMES = { cache_read: 'Cache read', input: 'Input', cache_write: 'Cache write', output: 'Output', tools: 'Web search' };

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

function money(v) {
  // Hero figure: whole dollars large, cents recessive.
  if (v == null) return '—';
  if (v >= 100000 || v < 1) return esc(fmt.usd(v));
  const [d, c] = v.toFixed(2).split('.');
  return `$${Number(d).toLocaleString()}<span class="cents">.${c}</span>`;
}

function deltaHtml(cur, prev, label) {
  if (!prev) return cur > 0 ? `<span class="muted">No spend in the ${esc(label)}</span>` : '';
  const d = (cur - prev) / prev;
  const up = d >= 0;
  const arrow = up ? '▲' : '▼';
  return `<span class="delta ${up ? 'up' : 'down'}">${arrow} ${esc(fmt.pct(Math.abs(d)))}</span> vs ${esc(label)} <span class="muted">(${esc(fmt.usd(prev))})</span>`;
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
  loaded: {},
  cache: {},
  sessions: { q: '', sort: 'cost', offset: 0, limit: 50 },
  projectsExpanded: false,
};

// ------------------------------------------------------------------ range

function startOfDay(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }

function currentRange() {
  const now = new Date();
  const today = startOfDay(now);
  switch (state.preset) {
    case 'today': return { start: +today, end: null, label: 'Today', compare: 'yesterday' };
    case '7d': return { start: +addDays(today, -6), end: null, label: 'Last 7 days', compare: 'previous 7 days' };
    case '30d': return { start: +addDays(today, -29), end: null, label: 'Last 30 days', compare: 'previous 30 days' };
    case '90d': return { start: +addDays(today, -89), end: null, label: 'Last 90 days', compare: 'previous 90 days' };
    case 'mtd': return { start: +new Date(now.getFullYear(), now.getMonth(), 1), end: null, label: 'Month to date', compare: 'previous period' };
    case 'ytd': return { start: +new Date(now.getFullYear(), 0, 1), end: null, label: 'Year to date', compare: 'previous period' };
    case 'custom': {
      const c = state.custom;
      if (c && c.from && c.to) {
        const [fy, fm, fd] = c.from.split('-').map(Number);
        const [ty, tm, td] = c.to.split('-').map(Number);
        const s = new Date(fy, fm - 1, fd);
        const e = addDays(new Date(ty, tm - 1, td), 1);
        return { start: +s, end: +e, label: `${fmt.fmtDayShort(+s)} – ${fmt.fmtDayShort(+e - 1)}`, compare: 'previous period' };
      }
      return { start: +addDays(today, -29), end: null, label: 'Last 30 days', compare: 'previous 30 days' };
    }
    default: return { start: null, end: null, label: 'All time', compare: 'previous period' };
  }
}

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
  const p = $('#f-project');
  p.innerHTML = '<option value="">All projects</option>' + o.projects.map((x) =>
    `<option value="${esc(x.value)}">${esc(x.label)}</option>`).join('');
  const m = $('#f-model');
  m.innerHTML = '<option value="">All models</option>' + o.models.map((x) =>
    `<option value="${esc(x.value)}">${esc(x.label)}</option>`).join('');
  p.value = state.project;
  m.value = state.model;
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
    document.documentElement.setAttribute('data-theme', next);
    store.set('theme', next);
    rerenderCharts();
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
    if (store.get('theme', null)) return;
    document.documentElement.setAttribute('data-theme', e.matches ? 'dark' : 'light');
  });
}

// ------------------------------------------------------------------ routing

function setTab(tab) {
  if (!['overview', 'sessions', 'pricing', 'system'].includes(tab)) tab = 'overview';
  if (state.drawer) closeDrawer();
  state.tab = tab;
  $$('.tabs a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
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
  const [ov, ts, br, act, mts] = await Promise.all([
    api('overview', p),
    api('timeseries', { ...p, split: state.split, unit: state.unit }),
    api('breakdown', p),
    api('activity', p),
    api('timeseries', { ...p, start: m0, end: m1, unit: 'day', split: 'type' }),
  ]);
  Object.assign(state.cache, { ov, ts, br, act, mts });
  renderOverview();
}

async function loadMain() {
  state.cache.ts = await api('timeseries', { ...baseParams(), split: state.split, unit: state.unit });
  renderMain();
}

function renderOverview() {
  const { ov } = state.cache;
  if (!ov) return;
  renderHero();
  renderKpis();
  renderMain();
  renderEconomics();
  renderBlock();
  renderModels();
  renderMonth();
  renderProjects();
  renderActivity();
  renderAttribution();
  renderTools();
}

function rerenderCharts() {
  if (state.tab === 'overview' && state.cache.ov) {
    renderHero();
    renderMain();
    renderBlock();
    renderMonth();
    renderProjects();
    renderActivity();
  }
  if (state.drawer) renderDrawerChart();
}

function renderHero() {
  const { ov } = state.cache;
  const r = currentRange();
  const c = ov.current;
  $('#hero-range').textContent = r.label;
  $('#hero-value').innerHTML = money(c.cost);
  $('#hero-delta').innerHTML = state.preset === 'all'
    ? (c.first_ts ? `<span class="muted">Since ${esc(fmt.fmtDay(c.first_ts))}</span>` : '')
    : deltaHtml(c.cost, ov.previous.cost, r.compare);
  const tip = "Claude Code's own cost tracker counts some calls it never writes to a transcript (classifiers, titles, summaries, background work). This estimate is the tracker's total minus every logged call in the same app run, per model. It can't be traced to individual responses, so it's excluded unless you turn on 'Unlogged calls'.";
  const parts = [`<span class="k">Logged API calls <b>${esc(fmt.usd(c.cost - c.unlogged_cost))}</b></span>`];
  if (state.unlogged) {
    parts.push(`<span class="k">Unlogged calls (estimate) <b>${esc(fmt.usd(c.unlogged_cost))}</b> <span class="info" data-tip="${esc(tip)}">?</span></span>`);
  } else if (ov.unlogged_available > 0.005) {
    parts.push(`<span class="k muted">Plus about <b>${esc(fmt.usd(ov.unlogged_available))}</b> in unlogged calls, not included <span class="info" data-tip="${esc(tip)}">?</span></span>`);
  }
  if (c.fast_cost > 0) parts.push(`<span class="k">Fast mode <b>${esc(fmt.usd(c.fast_cost))}</b></span>`);
  $('#hero-split').innerHTML = parts.join('');
  const spark = $('#hero-spark');
  sparkline(spark, ov.daily.cost.length > 1 ? ov.daily.cost : [0, ...ov.daily.cost],
    { height: Math.max(52, Math.min(150, spark.clientHeight - 16)), color: 'var(--s1)', accent: 'var(--s1)' });
  const span = c.first_ts ? `${fmt.fmtDayShort(ov.start)} – ${fmt.fmtDayShort(Math.min(ov.end, Date.now()))}` : '';
  $('#hero-foot').textContent = `${fmt.int(c.messages)} API calls · ${fmt.int(c.sessions)} sessions · ${span}`;
}

function kpi(label, value, sub, foot = '', tip = '') {
  return `<div class="kpi">
    <div class="kpi-label">${esc(label)}${tip ? ` <span class="info" data-tip="${esc(tip)}">?</span>` : ''}</div>
    <div class="kpi-value">${value}</div>
    <div class="kpi-sub">${sub}</div>
    ${foot ? `<div class="kpi-foot">${foot}</div>` : ''}
  </div>`;
}

function meter(fraction, left, right, { overIsGood = false } = {}) {
  const f = Math.max(0, fraction);
  const cls = overIsGood ? (f >= 1 ? 'good' : '') : f > 1 ? 'over' : f > 0.85 ? 'warn' : '';
  return `<div class="meter-track"><div class="meter-fill ${cls}" style="width:${Math.min(100, f * 100).toFixed(1)}%"></div></div>
    <div class="meter-label"><span>${left}</span><span>${right}</span></div>`;
}

function renderKpis() {
  const { ov } = state.cache;
  const c = ov.current;
  const s = state.settings || {};
  const tiles = [];
  const cacheShare = c.tokens ? c.cache_read / c.tokens : 0;
  tiles.push(kpi('Tokens processed', esc(fmt.num(c.tokens)),
    `${esc(fmt.pct(cacheShare))} cache reads · ${esc(fmt.num(c.output))} output`, '',
    'Input, output, cache writes and cache reads together. Thinking tokens are billed as output.'));
  const ratio = c.cost > 0 ? c.nocache_cost / c.cost : 0;
  tiles.push(kpi('Saved by prompt caching', esc(fmt.usd(c.cache_savings)),
    `${esc(fmt.pct(c.cache_hit_rate))} of prompt tokens read from cache${ratio > 1.05 ? ` · ${ratio.toFixed(1)}× cheaper` : ''}`, '',
    'What the same requests would cost if every prompt token were billed as plain input, minus what they did cost (net of cache-write premiums).'));
  tiles.push(kpi('Average active day', esc(fmt.usd(ov.avg_per_active_day)),
    `${ov.active_days} active day${ov.active_days === 1 ? '' : 's'}${ov.peak_day ? ` · peak ${esc(fmt.usd(ov.peak_day.cost))} on ${esc(fmt.fmtDayShort(ov.peak_day.day))}` : ''}`));
  tiles.push(kpi('Sessions', esc(fmt.int(c.sessions)),
    `${esc(fmt.int(c.messages))} API calls · ${esc(fmt.usd(c.sessions ? c.cost / c.sessions : 0))} per session`));

  const mo = ov.month;
  const budget = s.monthly_budget;
  tiles.push(kpi(`${fmt.fmtMonth(mo.start).split(' ')[0]} so far`, esc(fmt.usd(mo.mtd)),
    `${mo.projected != null ? `On pace for ${esc(fmt.usd(mo.projected))}` : 'Too early to project'} · last month ${esc(fmt.usd(mo.last_month))}`,
    budget ? meter(mo.mtd / budget, `${esc(fmt.pct(mo.mtd / budget))} of budget`, esc(fmt.usd(budget))) : ''));

  const price = s.plan_price;
  const planLabel = (state.plans[s.plan] || {}).label || 'plan';
  if (price > 0) {
    const mult = mo.mtd / price;
    tiles.push(kpi('Plan value this month', `${mult >= 10 ? Math.round(mult) : mult.toFixed(1)}<small>×</small>`,
      `API price of this month's usage versus your ${esc(fmt.usd(price))} ${esc(planLabel)}`,
      meter(mult, mult >= 1 ? 'Paid for itself' : `${esc(fmt.pct(mult))} of plan price`, esc(fmt.usd(price)), { overIsGood: true })));
  } else {
    tiles.push(kpi('Subagent share', esc(fmt.pct(c.cost ? c.subagent_cost / c.cost : 0)),
      `${esc(fmt.usd(c.subagent_cost))} spent by subagents and workflows`));
  }
  $('#kpis').innerHTML = tiles.join('');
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
  const unitName = { hour: 'hourly', day: 'daily', week: 'weekly', month: 'monthly' }[ts.unit];
  const by = { model: 'model', type: 'token type', project: 'project' }[state.split];
  $('#main-sub').textContent = `${isCost ? 'API-equivalent cost' : 'Tokens'} by ${by}, ${unitName} buckets`;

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
  const legend = series.map((s) => {
    const total = s[state.metric].reduce((a, b) => a + b, 0);
    return `<span class="item"><i class="swatch" style="background:${seriesColor(s)}"></i>${esc(s.label)} <b>${esc(fv(total))}</b></span>`;
  });
  $('#main-legend').innerHTML = legend.join('');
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
    `<i data-k="${r.k}" data-f="${field}" style="flex:${(r[field] / total).toFixed(6)};background:${typeColor(r.k)}"></i>`).join('');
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
    ? `Cache reads are <b>${esc(fmt.pct(cr.tokens / tokTotal))}</b> of your tokens but <b>${esc(fmt.pct(cr.cost / costTotal))}</b> of the cost;
       output is <b>${esc(fmt.pct(out.tokens / tokTotal, 1))}</b> of tokens and <b>${esc(fmt.pct(out.cost / costTotal))}</b> of the cost.
       Without prompt caching this range would have cost <b>${esc(fmt.usd(c.nocache_cost))}</b>.`
    : 'No usage in this range.';
  $('#econ').innerHTML = `
    <div class="econ-bars">
      <div class="econ-row"><span class="lbl">Tokens</span><div class="stack">${stack('tokens', tokTotal)}</div><span class="tot">${esc(fmt.num(c.tokens))}</span></div>
      <div class="econ-row"><span class="lbl">Cost</span><div class="stack">${stack('cost', costTotal)}</div><span class="tot">${esc(fmt.usd(c.cost))}</span></div>
    </div>
    <div class="table-wrap"><table class="data">
      <thead><tr><th>Type</th><th class="r">Tokens</th><th class="r">Share</th><th class="r">Cost</th><th class="r">Share</th><th class="r">Per MTok</th></tr></thead>
      <tbody>${tr}</tbody></table></div>
    <p class="insight">${insight}</p>`;
  $$('#econ .stack i').forEach((seg) => {
    const r = rows.find((x) => x.k === seg.dataset.k);
    seg.addEventListener('pointerenter', (e) => showTip(e, (t) => tipContent(t, TYPE_NAMES[r.k], [
      { value: r.searches ? `${fmt.int(r.searches)} searches` : fmt.num(r.tokens), label: r.searches ? '' : `tokens · ${fmt.pct(r.tokens / tokTotal, 1)}`, color: typeColor(r.k), key: 'rect' },
      { value: fmt.usd(r.cost), label: `cost · ${fmt.pct(r.cost / costTotal, 1)}`, key: 'none' },
    ])));
    seg.addEventListener('pointermove', placeTip);
    seg.addEventListener('pointerleave', hideTip);
  });
}

function renderBlock() {
  const b = state.cache.act.blocks;
  const host = $('#block');
  const a = b.active;
  const st = b.stats;
  let html = '';
  if (a) {
    const frac = st && st.p90 > 0 ? a.cost / st.p90 : null;
    html += `<div class="block-value"><span class="v">${esc(fmt.usd(a.cost))}</span><span class="s">in the current window</span></div>`;
    if (frac != null) html += `<div style="margin-top:12px">${meter(frac, `${esc(fmt.pct(frac))} of a heavy window for you`, `p90 ${esc(fmt.usd(st.p90))}`)}</div>`;
    html += `<div class="kv">
      <div><span>Window</span><b>${esc(fmt.fmtTime(a.start))} – ${esc(fmt.fmtTime(a.end))}</b></div>
      <div><span>Resets in</span><b>${esc(fmt.duration(a.remaining_ms))}</b></div>
      <div><span>Burn rate</span><b>${esc(fmt.usd(a.burn_per_hour))}/h</b></div>
      <div><span>Projected by reset</span><b>${esc(fmt.usd(a.projected))}</b></div>
      <div><span>API calls</span><b>${esc(fmt.int(a.messages))}</b></div>
      <div><span>Tokens</span><b>${esc(fmt.num(a.tokens))}</b></div>
    </div>`;
  } else {
    const last = b.blocks[b.blocks.length - 1];
    html += `<div class="block-value"><span class="v">No active window</span></div>
      <p class="sub muted" style="margin:6px 0 0">${last ? `Last window ${esc(fmt.usd(last.cost))}, ended ${esc(fmt.relTime(last.last))}` : 'No usage in the last 30 days.'}</p>`;
    if (st) {
      html += `<div class="kv">
        <div><span>Windows, last 30 days</span><b>${st.count}</b></div>
        <div><span>Median window</span><b>${esc(fmt.usd(st.median))}</b></div>
        <div><span>Heavy window (p90)</span><b>${esc(fmt.usd(st.p90))}</b></div>
        <div><span>Largest window</span><b>${esc(fmt.usd(st.max))}</b></div>
      </div>`;
    }
  }
  html += `<div class="mini-head"><span>Recent windows</span><span>${b.blocks.length ? esc(fmt.fmtDayShort(b.blocks[Math.max(0, b.blocks.length - 40)].start)) + ' → now' : ''}</span></div><div class="chart-host" id="block-chart"></div>`;
  host.innerHTML = html;
  const items = b.blocks.slice(-40).map((x) => ({ ...x, value: x.cost, accent: a && x.start === a.start }));
  miniColumns($('#block-chart'), items, {
    height: 56, color: 'var(--ink-3)', accent: 'var(--s1)',
    tip: (t, d) => tipContent(t, `${fmt.fmtDateTime(d.start)} – ${fmt.fmtTime(d.end)}`, [
      { value: fmt.usd(d.cost), label: 'spent', key: 'none' },
      { value: fmt.int(d.messages), label: 'API calls', key: 'none' },
      ...d.models.slice(0, 3).map((m) => ({ value: fmt.usd(m.cost), label: m.label, key: 'none' })),
    ], d.accent ? 'Current window' : null),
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
      return `<tr class="click" data-model="${esc(r.model)}" title="Filter to ${esc(r.label)}">
        <td><span class="name-cell"><i class="swatch" style="background:${slotColor(r.slot)}"></i><b>${esc(r.label)}</b>
          ${r.rates ? `<span class="muted num" style="font-size:11.5px">${esc(fmt.usdRate(r.rates.input))} / ${esc(fmt.usdRate(r.rates.output))}</span>` : '<span class="tag">unpriced</span>'}</span></td>
        <td class="r strong">${esc(fmt.usd(r.cost))}</td>
        <td><div class="share"><div class="bar"><i style="width:${(r.cost / total * 100).toFixed(1)}%;background:${slotColor(r.slot)}"></i></div><span>${esc(fmt.pct(r.cost / total))}</span></div></td>
        <td class="r">${esc(fmt.num(r.tokens))}</td>
        <td class="r">${esc(fmt.int(r.messages))}</td>
        <td class="r">${esc(fmt.pct(prompt ? r.cache_read / prompt : 0))}</td>
        <td class="r dim">${esc(fmt.usd(r.messages ? (r.cost - r.unlogged_cost) / r.messages : 0))}</td>
      </tr>`;
    }).join('')}</tbody></table>`;
  $$('#models tr.click').forEach((tr) => tr.addEventListener('click', () => {
    state.model = state.model === tr.dataset.model ? '' : tr.dataset.model;
    onFiltersChanged();
  }));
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
  const planLabel = (state.plans[s.plan] || {}).label || 'Plan';
  const reference = s.monthly_budget ? { value: s.monthly_budget, label: `Budget ${fmt.usd(s.monthly_budget)}` }
    : s.plan_price > 0 ? { value: s.plan_price, label: `${planLabel} ${fmt.usd(s.plan_price)}` } : null;
  $('#month-title').textContent = fmt.fmtMonth(mo.start);
  $('#month-sub').textContent = state.project || state.model ? 'Cumulative spend, filtered' : 'Cumulative spend against your plan';
  $('#month-stats').innerHTML = `
    <div><span><i class="line-key"></i>Month to date</span><b>${esc(fmt.usd(mo.mtd))}</b></div>
    <div><span><i class="line-key dash"></i>Projected</span><b>${mo.projected != null ? esc(fmt.usd(mo.projected)) : '—'}</b></div>
    <div><span><i class="line-key ref"></i>${reference ? (s.monthly_budget ? 'Budget' : 'Plan price') : 'Last month'}</span><b>${esc(fmt.usd(reference ? reference.value : mo.last_month))}</b></div>`;
  cumulativeChart($('#month-chart'), {
    days, daily, nowIndex, projected: mo.projected, reference,
    fmtValue: (v, axis) => (axis ? fmt.usdAxis(v) : fmt.usd(v)),
    fmtX: (d) => String(new Date(d).getDate()), fmtXLong: fmt.fmtDay, height: 190,
  });
}

function renderProjects() {
  const rows = state.cache.br.projects;
  const host = $('#projects');
  if (!rows.length) { host.innerHTML = '<p class="list-empty">No usage in this range.</p>'; return; }
  const max = rows[0].cost || 1;
  const total = rows.reduce((a, r) => a + r.cost, 0) || 1;
  const shown = state.projectsExpanded ? rows : rows.slice(0, 8);
  host.innerHTML = shown.map((r, i) => `
    <div class="rank-row${state.project === r.project ? ' active' : ''}" data-project="${esc(r.project ?? '')}" title="${esc(r.project ?? '')}">
      <div style="min-width:0"><div class="title">${esc(r.label)}</div>
        <div class="meta">${esc(fmt.int(r.sessions))} sessions · ${esc(fmt.pct(r.cost / total))} of spend · ${esc(modelLabel(r.top_model))} · ${esc(fmt.relTime(r.last_ts))}</div></div>
      <div class="spark-host" data-i="${i}"></div>
      <div class="bar-cell"><div class="bar"><i style="width:${(r.cost / max * 100).toFixed(1)}%"></i></div></div>
      <div class="cost">${esc(fmt.usd(r.cost))}</div>
    </div>`).join('') + (rows.length > 8 ? `<button class="btn ghost small" id="proj-more" style="margin-top:8px;justify-self:start">${state.projectsExpanded ? 'Show fewer' : `Show all ${rows.length}`}</button>` : '');
  $$('#projects .spark-host').forEach((h) => sparkline(h, shown[+h.dataset.i].trend, { height: 28 }));
  $$('#projects .rank-row').forEach((row) => row.addEventListener('click', () => {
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
}

function listBlock(title, items, fmtV = fmt.usd, empty = 'Nothing yet') {
  const max = Math.max(...items.map((x) => x.value), 0) || 1;
  return `<div class="list"><h4>${esc(title)}</h4>${items.length ? items.map((x) => `
    <div class="list-row" title="${esc(x.title || x.name)}"><span class="n">${esc(x.name)}</span><span class="v">${esc(fmtV(x.value))}</span>
    <div class="bar"><i style="width:${(x.value / max * 100).toFixed(1)}%"></i></div></div>`).join('') : `<div class="list-empty">${esc(empty)}</div>`}</div>`;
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
    <div class="split-legend">${parts.map((p) => `<span><i class="swatch" style="background:${p.c}"></i> ${esc(p.k)} <b>${esc(fmt.usd(p.v))}</b> <span class="muted">${esc(fmt.pct(p.v / tot))}</span></span>`).join('')}</div>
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
  const clean = (n) => (n.startsWith('mcp__') ? n.split('__').slice(2).join('__') + ' · ' + n.split('__')[1] : n);
  $('#tools').innerHTML = `<div class="cols">
    ${listBlock('Most used tools', t.tools.slice(0, 10).map((x) => ({ name: clean(x.name), title: x.name, value: x.calls })), fmt.int, 'No tool calls')}
    ${listBlock('MCP servers', t.servers.map((x) => ({ name: x.name, value: x.calls })), fmt.int, 'No MCP tool calls')}
  </div>`;
}

// ------------------------------------------------------------------ sessions

let searchTimer = null;

async function loadSessions() {
  const s = state.sessions;
  const data = await api('sessions', { ...baseParams(), q: s.q, sort: s.sort, limit: s.limit, offset: s.offset });
  state.cache.sessions = data;
  renderSessions();
}

function renderSessions() {
  const data = state.cache.sessions;
  const r = currentRange();
  $('#sessions-sub').textContent = `${fmt.int(data.total)} sessions · ${r.label}${state.project ? ' · filtered by project' : ''}`;
  const max = Math.max(...data.rows.map((x) => x.cost), 0) || 1;
  const body = $('#sessions-body');
  if (!data.rows.length) {
    body.innerHTML = `<tr><td colspan="8" class="dim" style="padding:28px 6px">No sessions match.</td></tr>`;
  } else {
    body.innerHTML = data.rows.map((x) => {
      const slots = state.options ? state.options.models : [];
      const dots = x.models.map((m) => {
        const o = slots.find((y) => y.value === m);
        return `<i class="swatch" title="${esc(modelLabel(m))}" style="background:${slotColor(o ? o.slot : -1)}"></i>`;
      }).join('');
      return `<tr class="click" data-sid="${esc(x.session_id)}">
        <td class="title-cell"><div class="s-title">${esc(x.display_title)}</div>
          <div class="s-meta"><span class="chip">${esc(x.project_label)}</span>${x.branch && x.branch !== 'HEAD' ? `<span>⎇ ${esc(x.branch)}</span>` : ''}${x.agents ? `<span>${x.agents} subagent${x.agents === 1 ? '' : 's'}</span>` : ''}</div></td>
        <td class="dim">${esc(fmt.fmtDateTime(x.first_ts))}</td>
        <td class="r">${esc(fmt.duration(x.last_ts - x.first_ts))}</td>
        <td class="r">${esc(fmt.int(x.messages))}</td>
        <td><span class="dots">${dots}</span></td>
        <td class="r">${esc(fmt.num(x.tokens))}</td>
        <td class="r dim">${esc(fmt.pct(x.cache_hit_rate))}</td>
        <td class="r"><span class="cost-cell"><b>${esc(fmt.usd(x.cost))}</b><span class="bar"><i style="width:${(x.cost / max * 100).toFixed(1)}%"></i></span>
          ${x.unlogged_cost > 0.005 && state.unlogged ? `<span class="unl">incl. ${esc(fmt.usd(x.unlogged_cost))} unlogged</span>` : ''}</span></td>
      </tr>`;
    }).join('');
  }
  $$('#sessions-body tr.click').forEach((tr) => tr.addEventListener('click', () => openDrawer(tr.dataset.sid)));
  const from = data.total ? data.offset + 1 : 0;
  const to = Math.min(data.total, data.offset + data.rows.length);
  $('#pager').innerHTML = `<span>Showing ${from}–${to} of ${fmt.int(data.total)}</span>
    <span class="btns"><button class="btn ghost small" id="pg-prev" ${data.offset <= 0 ? 'disabled' : ''}>Previous</button>
    <button class="btn ghost small" id="pg-next" ${to >= data.total ? 'disabled' : ''}>Next</button></span>`;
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
  $('#drawer').hidden = false;
  $('#drawer-backdrop').hidden = false;
  $('#d-title').textContent = 'Loading…';
  $('#d-meta').innerHTML = '';
  $('#d-body').innerHTML = '';
  try {
    state.drawer = await api(`sessions/${encodeURIComponent(sid)}`);
  } catch (err) {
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
}

function renderDrawer() {
  const d = state.drawer;
  const t = d.totals;
  $('#d-title').textContent = d.title;
  const chips = [
    `<span class="chip" title="${esc(d.cwd)}">${esc(d.project_label)}</span>`,
    d.branch && d.branch !== 'HEAD' ? `<span class="chip">⎇ ${esc(d.branch)}</span>` : '',
    `<span class="chip">${esc(fmt.fmtDateTime(t.first_ts))} · ${esc(fmt.duration(t.last_ts - t.first_ts))}</span>`,
    d.version ? `<span class="chip">Claude Code ${esc(d.version)}</span>` : '',
    `<button class="chip mono" id="d-copy" title="Copy session id" type="button">${esc(d.session_id.slice(0, 8))}…</button>`,
  ];
  $('#d-meta').innerHTML = chips.join('');
  $('#d-copy').addEventListener('click', () => navigator.clipboard && navigator.clipboard.writeText(d.session_id));
  const tr = d.tracker;
  const run = d.run;
  const listCard = (title, items, fv) => `<article class="card">${listBlock(title, items, fv)}</article>`;
  $('#d-body').innerHTML = `
    <div class="mini-kpis">
      <div><span>API-equivalent cost</span><b>${esc(fmt.usd(t.cost))}</b></div>
      <div><span>Unlogged calls</span><b>${esc(fmt.usd(t.unlogged_cost))}</b></div>
      <div><span>Tokens</span><b>${esc(fmt.num(t.tokens))}</b></div>
      <div><span>Cache hit · saved</span><b>${esc(fmt.pct(t.cache_hit_rate))} · ${esc(fmt.usd(t.cache_savings))}</b></div>
    </div>
    ${tr && run ? `<article class="card"><header class="card-head" style="margin-bottom:12px"><div><h3>Claude Code's own tracker</h3>
      <p class="sub">The client's cost counter covers the whole app run${run.sessions > 1 ? `, which hosted ${run.sessions} sessions` : ''}, so compare it with every logged call in that run</p></div></header>
      <div class="compare">
        <div><span>Tracker, whole run</span><b>${esc(fmt.usd(run.total_cost))}</b></div>
        <div><span>Logged calls in the run</span><b>${esc(fmt.usd(run.logged_cost))}</b></div>
        <div><span>Gap (unlogged estimate)</span><b>${esc(fmt.usd(run.unlogged_cost))}</b></div>
        <div><span>Lines changed</span><b>+${esc(fmt.int(tr.lines_added || 0))} / −${esc(fmt.int(tr.lines_removed || 0))}</b></div>
        <div><span>API time</span><b>${esc(fmt.duration(tr.api_ms))}</b></div>
        <div><span>Subagent spend</span><b>${esc(fmt.usd(t.subagent_cost))}</b></div>
        <div><span>API calls</span><b>${esc(fmt.int(t.messages))}</b></div>
      </div></article>` : ''}
    <article class="card"><header class="card-head" style="margin-bottom:10px"><div><h3>Spend over the session</h3>
      <p class="sub" id="d-chart-sub">Per time slice, by model</p></div></header>
      <div class="chart-host" id="d-chart"></div><div class="legend" id="d-legend"></div></article>
    <div class="cols">
      ${listCard('Models', d.models.map((m) => ({ name: m.label, value: m.cost })), fmt.usd)}
      ${listCard('Subagents', d.agents.map((a) => ({ name: `${a.agent_type || 'subagent'} · ${a.agent_id ? a.agent_id.slice(0, 7) : ''}`, value: a.cost })), fmt.usd)}
      ${listCard('Tools', d.tools.map((x) => ({ name: x.name, value: x.calls })), fmt.int)}
    </div>
    ${d.first_prompt ? `<article class="card"><h3 style="font-size:13px;margin-bottom:10px">First prompt</h3><div class="prompt">${esc(d.first_prompt)}</div>
      ${d.last_prompt && d.last_prompt !== d.first_prompt ? `<h3 style="font-size:13px;margin:14px 0 10px">Last prompt</h3><div class="prompt">${esc(d.last_prompt)}</div>` : ''}</article>` : ''}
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
  const span = Math.max(t1 - t0, 60000);
  const steps = [60e3, 5 * 60e3, 15 * 60e3, 30 * 60e3, 3600e3, 3 * 3600e3, 6 * 3600e3, 12 * 3600e3, 86400e3];
  const step = steps.find((s) => span / s <= 72) || 86400e3;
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
  const long = step >= 86400e3;
  columnChart($('#d-chart'), {
    buckets, series, values: (s) => s.cost, color: (s) => slotColor(s.slot), fmtY: fmt.usdAxis, fmtValue: fmt.usd,
    fmtX: (b) => (long ? fmt.fmtDayShort(b) : fmt.fmtTime(b)), fmtXLong: (b) => `${fmt.fmtDateTime(b)} (+${fmt.duration(step)})`, height: 200,
  });
  $('#d-chart-sub').textContent = `Cost per ${fmt.duration(step)} slice, by model`;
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
  const checked = p.checked_at ? ` · last checked ${fmt.relTime(Date.parse(p.checked_at))}` : '';
  $('#pricing-sub').textContent = `USD per million tokens · ${p.models.length} models · ${fetched}${checked}`;
  const notice = $('#pricing-notice');
  const notes = [];
  if (p.error) notes.push(`Last refresh failed: ${p.error}. Using the stored table.`);
  if (p.unpriced.length) notes.push(`No price found for: ${p.unpriced.map((u) => `${u.model} (${u.messages} calls)`).join(', ')}. Those calls count as $0 — add them to a PRICING_OVERRIDES file.`);
  notes.push(`Source: ${p.source}`);
  notice.hidden = false;
  notice.className = 'notice' + (p.error || p.unpriced.length ? ' warn' : '');
  notice.textContent = notes.join(' ');
  const tier = (m) => (m.tiers || []).map((t) => `>${fmt.num(t.above)}: ${fmt.usdRate(t.input)} / ${fmt.usdRate(t.output)}`).join(', ');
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
  sel.innerHTML = Object.entries(state.plans).map(([k, v]) => `<option value="${esc(k)}">${esc(v.label)}${v.price ? ` — $${v.price}/mo` : ''}</option>`).join('');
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
    const r = await api('settings', {}, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    state.settings = r.settings;
    $('#settings-saved').textContent = 'Saved';
    setTimeout(() => { $('#settings-saved').textContent = ''; }, 1800);
  });
  $('#pricing-refresh').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    b.textContent = 'Refreshing…';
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
    stat('Poll interval', `${s.poll_seconds}s`),
    stat('Data version', String(s.data_version)),
    stat('Prices', `${s.pricing.models} models`),
    stat('Version', s.version),
  ].join('');
  const ok = '<svg class="status-icon" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="var(--status-good)"/><path d="M4.8 8.2l2.1 2.1 4.3-4.6" stroke="#fff" stroke-width="1.6" fill="none" stroke-linecap="round"/></svg>';
  const bad = '<svg class="status-icon" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="var(--status-critical)"/><path d="M5.5 5.5l5 5M10.5 5.5l-5 5" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/></svg>';
  $('#sys-sources').innerHTML = s.sources.map((x) => `<div class="src-row">${x.exists ? ok : bad}<span class="mono">${esc(x.path)}</span>
    <span class="muted" style="margin-left:auto">${x.exists ? 'mounted' : 'not found'}</span></div>`).join('')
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
    label.textContent = `Indexing ${fmt.pct(i.progress.done / i.progress.total)}`;
  } else if (i.state === 'starting') {
    pill.classList.add('busy');
    label.textContent = 'Starting…';
  } else {
    pill.classList.add('live');
    label.textContent = `Live · ${fmt.relTime(i.last_cycle_at)}`;
  }
  const empty = s.messages.n === 0;
  $('#empty-state').hidden = !empty || state.tab !== 'overview';
  if (empty) {
    const noSource = s.sources.every((x) => !x.exists);
    $('#empty-title').textContent = noSource ? 'No transcript folder found' : i.cycles > 0 ? 'No Claude Code usage yet' : 'Reading your transcripts…';
    $('#empty-body').textContent = noSource
      ? `Mount ~/.claude/projects into the container at ${s.sources.map((x) => x.path).join(', ')}.`
      : i.cycles > 0 ? 'Start a Claude Code session; it will show up here within seconds.'
        : 'The first pass indexes every session once. After that only new lines are read.';
    $('#empty-progress').style.width = i.progress && i.progress.total ? `${(i.progress.done / i.progress.total) * 100}%` : '8%';
  }
}

async function poll() {
  try {
    const s = await api('status');
    state.status = s;
    renderSync(s);
    if (state.dataVersion !== null && s.data_version !== state.dataVersion && !document.hidden) {
      state.dataVersion = s.data_version;
      state.options = await api('filters');
      fillFilterOptions();
      await refresh(true);
    }
    state.dataVersion = s.data_version;
  } catch {
    renderSync(null);
  }
}

// ------------------------------------------------------------------ global tooltips for [data-tip]

function wireInfoTips() {
  document.addEventListener('pointerover', (e) => {
    const t = e.target.closest('[data-tip]');
    if (!t) return;
    showTip(e, (tip) => { const p = document.createElement('div'); p.className = 'tip-note'; p.style.margin = 0; p.style.color = 'var(--ink-2)'; p.textContent = t.dataset.tip; tip.appendChild(p); });
  });
  document.addEventListener('pointerout', (e) => { if (e.target.closest('[data-tip]')) hideTip(); });
  document.addEventListener('pointermove', (e) => { if (e.target.closest('[data-tip]')) placeTip(e); });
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
