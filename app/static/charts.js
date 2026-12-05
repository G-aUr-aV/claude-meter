// Small SVG chart kit. Thin marks, 2px surface gaps between stacked fills, 4px rounded data ends,
// hairline recessive grid, one y-axis, and a hover layer on every chart. Labels go in via textContent.

const NS = 'http://www.w3.org/2000/svg';

export function el(tag, attrs = {}, parent) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, v);
  if (parent) parent.appendChild(n);
  return n;
}

function text(parent, x, y, str, cls, anchor = 'start') {
  const t = el('text', { x, y, class: cls, 'text-anchor': anchor }, parent);
  t.textContent = str;
  return t;
}

export function niceTicks(max, count = 4) {
  if (!(max > 0)) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const ticks = [];
  for (let v = 0; v <= max + step * 0.999; v += step) ticks.push(+v.toPrecision(12));
  return ticks;
}

// Rounded top corners only: data end rounded, baseline end square.
function topRounded(x, y, w, h, r) {
  r = Math.max(0, Math.min(r, h, w / 2));
  return `M${x},${y + h}V${y + r}A${r},${r} 0 0 1 ${x + r},${y}H${x + w - r}A${r},${r} 0 0 1 ${x + w},${y + r}V${y + h}Z`;
}

// ------------------------------------------------------------------ tooltip

const tipEl = () => document.getElementById('tooltip');

export function showTip(evt, build) {
  const tip = tipEl();
  if (!tip) return;
  tip.replaceChildren();
  build(tip);
  tip.hidden = false;
  placeTip(evt);
}

export function placeTip(evt) {
  const tip = tipEl();
  if (!tip || tip.hidden) return;
  const pad = 14;
  const r = tip.getBoundingClientRect();
  let x = evt.clientX + pad;
  let y = evt.clientY + pad;
  if (x + r.width > window.innerWidth - 8) x = evt.clientX - r.width - pad;
  if (y + r.height > window.innerHeight - 8) y = evt.clientY - r.height - pad;
  tip.style.transform = `translate(${Math.max(8, x)}px, ${Math.max(8, y)}px)`;
}

export function hideTip() {
  const tip = tipEl();
  if (tip) tip.hidden = true;
}

// rows: [{ value, label, color, key: 'line' | 'rect' | 'none', strong }]
export function tipContent(tip, title, rows, note) {
  if (title) {
    const h = document.createElement('div');
    h.className = 'tip-title';
    h.textContent = title;
    tip.appendChild(h);
  }
  for (const r of rows) {
    const row = document.createElement('div');
    row.className = 'tip-row' + (r.strong ? ' strong' : '');
    const k = document.createElement('i');
    k.className = 'tip-key ' + (r.key || 'line');
    if (r.color) k.style.background = r.color;
    const v = document.createElement('b');
    v.textContent = r.value;
    const l = document.createElement('span');
    l.textContent = r.label;
    row.append(k, v, l);
    tip.appendChild(row);
  }
  if (note) {
    const n = document.createElement('div');
    n.className = 'tip-note';
    n.textContent = note;
    tip.appendChild(n);
  }
}

function bindHover(target, onEnter, onLeave) {
  target.addEventListener('pointerenter', onEnter);
  target.addEventListener('pointermove', (e) => placeTip(e));
  target.addEventListener('pointerleave', (e) => { hideTip(); onLeave && onLeave(e); });
}

// ------------------------------------------------------------------ stacked columns

export function columnChart(host, opts) {
  const {
    buckets, series, values, color, fmtY, fmtValue, fmtX, fmtXLong,
    height = 260, partialIndex = -1, emptyText = 'No usage in this range',
  } = opts;
  host.replaceChildren();
  const W = Math.max(280, host.clientWidth || 600);
  const H = height;
  const m = { t: 10, r: 4, b: 26, l: 52 };
  const n = buckets.length;
  const pw = W - m.l - m.r;
  const ph = H - m.t - m.b;
  const totals = buckets.map((_, i) => series.reduce((a, s) => a + (values(s)[i] || 0), 0));
  const max = Math.max(0, ...totals);
  const ticks = niceTicks(max);
  const yMax = ticks[ticks.length - 1] || 1;
  const svg = el('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img' }, host);
  const y = (v) => m.t + ph - (v / yMax) * ph;

  for (const t of ticks) {
    el('line', { x1: m.l, x2: W - m.r, y1: y(t), y2: y(t), class: t === 0 ? 'axis' : 'grid' }, svg);
    text(svg, m.l - 10, y(t) + 4, fmtY(t), 'tick num', 'end');
  }
  if (!n || max <= 0) {
    text(svg, m.l + pw / 2, m.t + ph / 2, emptyText, 'empty-label', 'middle');
    return;
  }
  const band = pw / n;
  const bw = Math.max(1.5, Math.min(24, band * 0.7));
  const hover = el('g', {}, svg);
  const bars = el('g', {}, svg);

  const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(pw / 72))));
  for (let i = 0; i < n; i += every) {
    text(svg, m.l + band * i + band / 2, H - 8, fmtX(buckets[i]), 'tick', 'middle');
  }

  for (let i = 0; i < n; i++) {
    const cx = m.l + band * i + band / 2;
    const x0 = cx - bw / 2;
    let base = y(0);
    const nonzero = series.map((s) => values(s)[i] || 0);
    const topIdx = nonzero.reduce((acc, v, si) => (v > 0 ? si : acc), -1);
    const g = el('g', { class: i === partialIndex ? 'partial' : null }, bars);
    series.forEach((s, si) => {
      const v = nonzero[si];
      if (!(v > 0)) return;
      const h = (v / yMax) * ph;
      const gap = si === topIdx ? 0 : Math.min(2, h * 0.5);
      const top = base - h;
      if (si === topIdx) {
        el('path', { d: topRounded(x0, top, bw, Math.max(h, 1), 4), fill: color(s) }, g);
      } else {
        el('rect', { x: x0, y: top + gap, width: bw, height: Math.max(h - gap, 0.75), fill: color(s) }, g);
      }
      base = top;
    });

    const hit = el('rect', { x: m.l + band * i, y: m.t, width: band, height: ph, class: 'hit' }, svg);
    const wash = el('rect', { x: m.l + band * i, y: m.t, width: band, height: ph, class: 'wash', rx: 4 }, hover);
    wash.style.opacity = 0;
    bindHover(hit, (e) => {
      wash.style.opacity = 1;
      const rows = series.map((s) => ({ v: values(s)[i] || 0, s })).filter((r) => r.v > 0).reverse()
        .map(({ v, s }) => ({ value: fmtValue(v), label: s.label, color: color(s), key: 'line' }));
      rows.push({ value: fmtValue(totals[i]), label: 'Total', key: 'none', strong: true });
      showTip(e, (tip) => tipContent(tip, fmtXLong(buckets[i]), rows, i === partialIndex ? 'In progress' : null));
    }, () => { wash.style.opacity = 0; });
  }
}

// ------------------------------------------------------------------ cumulative line (month to date)

export function cumulativeChart(host, opts) {
  const { days, daily, nowIndex, projected, reference, fmtValue, fmtX, fmtXLong, height = 200 } = opts;
  host.replaceChildren();
  const W = Math.max(260, host.clientWidth || 400);
  const H = height;
  const m = { t: 14, r: 8, b: 24, l: 52 };
  const n = days.length;
  const pw = W - m.l - m.r;
  const ph = H - m.t - m.b;
  const cum = [];
  daily.forEach((v, i) => cum.push((cum[i - 1] || 0) + (i <= nowIndex ? v : 0)));
  const actual = cum.slice(0, nowIndex + 1);
  const max = Math.max(actual[actual.length - 1] || 0, projected || 0, reference ? reference.value : 0);
  const ticks = niceTicks(max * 1.05);
  const yMax = ticks[ticks.length - 1] || 1;
  const x = (i) => m.l + (n <= 1 ? pw / 2 : (i / (n - 1)) * pw);
  const y = (v) => m.t + ph - (v / yMax) * ph;
  const svg = el('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img' }, host);
  for (const t of ticks) {
    el('line', { x1: m.l, x2: W - m.r, y1: y(t), y2: y(t), class: t === 0 ? 'axis' : 'grid' }, svg);
    text(svg, m.l - 10, y(t) + 4, fmtValue(t, true), 'tick num', 'end');
  }
  const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(pw / 56))));
  for (let i = 0; i < n; i += every) text(svg, x(i), H - 6, fmtX(days[i]), 'tick', 'middle');

  if (reference && reference.value > 0) {
    const ry = y(reference.value);
    el('line', { x1: m.l, x2: W - m.r, y1: ry, y2: ry, class: 'ref' }, svg);
    text(svg, W - m.r, ry - 6, reference.label, 'ref-label', 'end');
  }
  if (actual.length) {
    const pts = actual.map((v, i) => `${x(i)},${y(v)}`);
    el('path', { d: `M${x(0)},${y(0)}L${pts.join('L')}L${x(actual.length - 1)},${y(0)}Z`, class: 'area', fill: 'var(--s1)' }, svg);
    el('path', { d: `M${pts.join('L')}`, class: 'line', stroke: 'var(--s1)' }, svg);
    if (projected != null && nowIndex < n - 1) {
      el('path', { d: `M${x(nowIndex)},${y(actual[nowIndex])}L${x(n - 1)},${y(projected)}`, class: 'projection' }, svg);
      el('circle', { cx: x(n - 1), cy: y(projected), r: 3, class: 'proj-dot' }, svg);
    }
    el('circle', { cx: x(nowIndex), cy: y(actual[nowIndex]), r: 4.5, class: 'end-dot', fill: 'var(--s1)' }, svg);
  }
  const cross = el('line', { x1: 0, x2: 0, y1: m.t, y2: m.t + ph, class: 'crosshair' }, svg);
  cross.style.opacity = 0;
  const hit = el('rect', { x: m.l, y: m.t, width: pw, height: ph, class: 'hit' }, svg);
  const move = (e) => {
    const rect = svg.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const i = Math.max(0, Math.min(n - 1, Math.round(((px - m.l) / pw) * (n - 1))));
    cross.setAttribute('x1', x(i));
    cross.setAttribute('x2', x(i));
    cross.style.opacity = 1;
    const rows = i <= nowIndex
      ? [{ value: fmtValue(cum[i]), label: 'Month to date', color: 'var(--s1)' },
         { value: fmtValue(daily[i] || 0), label: 'That day', key: 'none' }]
      : [{ value: fmtValue(projected), label: 'Projected month end', key: 'none' }];
    if (reference && reference.value > 0) rows.push({ value: fmtValue(reference.value), label: reference.label, key: 'none' });
    showTip(e, (tip) => tipContent(tip, fmtXLong(days[i]), rows));
  };
  hit.addEventListener('pointermove', move);
  hit.addEventListener('pointerenter', move);
  hit.addEventListener('pointerleave', () => { cross.style.opacity = 0; hideTip(); });
}

// ------------------------------------------------------------------ sparkline

export function sparkline(host, values, { height = 36, color = 'var(--ink-3)', accent = 'var(--s1)' } = {}) {
  host.replaceChildren();
  const W = Math.max(60, host.clientWidth || 160);
  const H = height;
  const n = values.length;
  if (n < 2) return;
  const max = Math.max(...values, 0) || 1;
  const x = (i) => 2 + (i / (n - 1)) * (W - 6);
  const y = (v) => H - 3 - (v / max) * (H - 8);
  const svg = el('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: 'spark', 'aria-hidden': 'true' }, host);
  const pts = values.map((v, i) => `${x(i)},${y(v)}`);
  el('path', { d: `M${x(0)},${H}L${pts.join('L')}L${x(n - 1)},${H}Z`, fill: color, class: 'spark-area' }, svg);
  el('path', { d: `M${pts.join('L')}`, stroke: color, class: 'spark-line' }, svg);
  el('circle', { cx: x(n - 1), cy: y(values[n - 1]), r: 3, fill: accent, class: 'spark-dot' }, svg);
}

// ------------------------------------------------------------------ heat helpers

function levels(values, steps = 6) {
  const nz = values.filter((v) => v > 0).sort((a, b) => a - b);
  if (!nz.length) return () => 0;
  const q = [];
  for (let i = 1; i < steps; i++) q.push(nz[Math.min(nz.length - 1, Math.floor((i / steps) * nz.length))]);
  return (v) => {
    if (!(v > 0)) return 0;
    let l = 1;
    for (const t of q) if (v > t) l++;
    return Math.min(l, steps);
  };
}

export function heatLegend(host, steps = 6) {
  host.replaceChildren();
  const less = document.createElement('span');
  less.textContent = 'Less';
  host.appendChild(less);
  for (let i = 0; i <= steps; i++) {
    const c = document.createElement('i');
    c.style.background = `var(--heat-${i})`;
    host.appendChild(c);
  }
  const more = document.createElement('span');
  more.textContent = 'More';
  host.appendChild(more);
}

// ------------------------------------------------------------------ calendar

export function calendar(host, { days, cost }, { fmtValue, fmtDay, fmtMonth }) {
  host.replaceChildren();
  const W = Math.max(300, host.clientWidth || 800);
  const weeks = Math.ceil(days.length / 7);
  const left = 30;
  const top = 18;
  const gap = 3;
  const cell = Math.max(6, Math.min(14, Math.floor((W - left) / weeks) - gap));
  const H = top + 7 * (cell + gap);
  const svg = el('svg', { width: left + weeks * (cell + gap), height: H, class: 'chart calendar', role: 'img' }, host);
  const lvl = levels(cost);
  ['Mon', '', 'Wed', '', 'Fri', '', ''].forEach((d, i) => d && text(svg, 0, top + i * (cell + gap) + cell - 2, d, 'tick'));
  let lastMonth = null;
  let labelEnd = -Infinity;
  days.forEach((ms, i) => {
    const w = Math.floor(i / 7);
    const d = i % 7;
    const x = left + w * (cell + gap);
    const yy = top + d * (cell + gap);
    const mon = fmtMonth(ms);
    if (d === 0 && mon !== lastMonth) {
      // A month label needs room; a partial first month too close to the next one goes unlabelled.
      const nextMonthSoon = w === 0 && fmtMonth(days[Math.min(days.length - 1, 14)]) !== mon;
      if (x >= labelEnd && !nextMonthSoon) { text(svg, x, 11, mon, 'tick'); labelEnd = x + 30; }
      lastMonth = mon;
    }
    const r = el('rect', { x, y: yy, width: cell, height: cell, rx: 2.5, class: 'cell', fill: `var(--heat-${lvl(cost[i])})` }, svg);
    bindHover(r, (e) => {
      r.classList.add('on');
      showTip(e, (tip) => tipContent(tip, fmtDay(ms), [{ value: fmtValue(cost[i]), label: 'spent', key: 'none' }]));
    }, () => r.classList.remove('on'));
  });
}

// ------------------------------------------------------------------ punchcard

export function punchcard(host, grid, counts, { fmtValue }) {
  host.replaceChildren();
  const W = Math.max(260, host.clientWidth || 420);
  const left = 34;
  const top = 4;
  const gap = 3;
  const cell = Math.max(6, Math.min(22, Math.floor((W - left) / 24) - gap));
  const H = top + 7 * (cell + gap) + 18;
  const svg = el('svg', { width: left + 24 * (cell + gap), height: H, class: 'chart', role: 'img' }, host);
  const flat = grid.flat();
  const lvl = levels(flat);
  const names = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  names.forEach((d, i) => text(svg, 0, top + i * (cell + gap) + cell - 3, d, 'tick'));
  for (let h = 0; h < 24; h += 3) text(svg, left + h * (cell + gap), H - 4, String(h).padStart(2, '0'), 'tick');
  grid.forEach((row, d) => row.forEach((v, h) => {
    const r = el('rect', {
      x: left + h * (cell + gap), y: top + d * (cell + gap), width: cell, height: cell, rx: 3,
      class: 'cell', fill: `var(--heat-${lvl(v)})`,
    }, svg);
    bindHover(r, (e) => {
      r.classList.add('on');
      const span = `${names[d]} ${String(h).padStart(2, '0')}:00–${String((h + 1) % 24).padStart(2, '0')}:00`;
      showTip(e, (tip) => tipContent(tip, span, [
        { value: fmtValue(v), label: 'spent', key: 'none' },
        { value: String(counts[d][h]), label: 'API calls', key: 'none' },
      ]));
    }, () => r.classList.remove('on'));
  }));
}

// ------------------------------------------------------------------ mini columns (one series)

export function miniColumns(host, items, { height = 64, color = 'var(--ink-3)', accent = 'var(--s1)', tip } = {}) {
  host.replaceChildren();
  const W = Math.max(120, host.clientWidth || 300);
  const H = height;
  const n = items.length;
  if (!n) return;
  const max = Math.max(...items.map((d) => d.value), 0) || 1;
  const band = W / n;
  const bw = Math.max(2, Math.min(14, band * 0.66));
  const svg = el('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img' }, host);
  el('line', { x1: 0, x2: W, y1: H - 0.5, y2: H - 0.5, class: 'axis' }, svg);
  items.forEach((d, i) => {
    const h = Math.max(d.value > 0 ? 2 : 0, (d.value / max) * (H - 6));
    const x = band * i + (band - bw) / 2;
    if (h > 0) el('path', { d: topRounded(x, H - 1 - h, bw, h, 3), fill: d.accent ? accent : color, class: d.accent ? 'accent' : null }, svg);
    const hit = el('rect', { x: band * i, y: 0, width: band, height: H, class: 'hit' }, svg);
    if (tip) bindHover(hit, (e) => showTip(e, (t) => tip(t, d)));
  });
}

// ------------------------------------------------------------------ odometer

// Digits on rolling wheels; the cents wheels are red. Leading zeros stay on the wheels but dim.
export function odometer(host, value, { digits = 4, unit = '', label } = {}) {
  const v = Math.max(0, value || 0);
  const intDigits = Math.max(digits, String(Math.floor(v)).length);
  const ds = v.toFixed(2).padStart(intDigits + 3, '0').replace('.', '').split('').map(Number);
  if (!host._w || host._w.length !== ds.length) {
    host.replaceChildren();
    host._w = [];
    ds.forEach((_, i) => {
      if (i === intDigits) {
        const p = document.createElement('span');
        p.className = 'pt';
        p.textContent = '.';
        host.appendChild(p);
      }
      const w = document.createElement('span');
      w.className = 'wheel' + (i >= intDigits ? ' red' : '');
      const strip = document.createElement('span');
      strip.className = 'strip';
      for (let d = 0; d < 10; d++) {
        const s = document.createElement('span');
        s.textContent = String(d);
        strip.appendChild(s);
      }
      w.appendChild(strip);
      host.appendChild(w);
      host._w.push(strip);
    });
    if (unit) {
      const u = document.createElement('span');
      u.className = 'unit';
      u.textContent = unit;
      host.appendChild(u);
    }
  }
  const firstSignificant = ds.slice(0, intDigits - 1).findIndex((d) => d !== 0);
  const lead = firstSignificant < 0 ? intDigits - 1 : firstSignificant;
  host._w.forEach((strip, i) => {
    strip.style.transform = `translateY(${-ds[i] * 10}%)`;
    strip.parentNode.classList.toggle('lead', i < lead);
  });
  host.setAttribute('aria-label', label || `$${v.toFixed(2)}`);
}

// ------------------------------------------------------------------ gauge

function polar(cx, cy, r, t) {
  const a = Math.PI * (1 - t);
  return [cx + r * Math.cos(a), cy - r * Math.sin(a)];
}

function arc(cx, cy, r, t0, t1) {
  const [x0, y0] = polar(cx, cy, r, t0);
  const [x1, y1] = polar(cx, cy, r, t1);
  return `M${x0},${y0} A${r},${r} 0 0 1 ${x1},${y1}`;
}

// A half dial in a 220×124 viewBox. With a limit, the scale runs to 125% of it and the red zone starts at 85%.
export function gauge(svg, value, limit, label) {
  const cx = 110;
  const cy = 112;
  const r = 88;
  const max = limit > 0 ? limit * 1.25 : Math.max(value * 1.25, 1);
  if (svg._limit !== limit) {
    svg.replaceChildren();
    el('path', { class: 'arc', d: arc(cx, cy, r, 0, 1) }, svg);
    if (limit > 0) el('path', { class: 'zone', d: arc(cx, cy, r, 0.85 / 1.25, 1) }, svg);
    for (let i = 0; i <= 25; i++) {
      const t = i / 25;
      const major = i % 5 === 0;
      const [x0, y0] = polar(cx, cy, r - 14, t);
      const [x1, y1] = polar(cx, cy, r - (major ? 26 : 20), t);
      el('line', { class: `tick${major ? ' major' : ''}`, x1: x0, y1: y0, x2: x1, y2: y1 }, svg);
    }
    text(svg, cx - r - 12, cy + 4, '$0', 'lbl', 'end');  // outside the arc's start, clear of a needle resting near zero
    if (limit > 0) {
      const [lx, ly] = polar(cx, cy, r - 40, 1 / 1.25);
      text(svg, lx, ly + 4, 'limit', 'lbl', 'middle');
    }
    svg._f = el('path', { class: 'fill', d: arc(cx, cy, r + 12, 0, 0.001) }, svg);
    svg._n = el('g', { class: 'needle' }, svg);
    el('line', { x1: cx, y1: cy, x2: cx, y2: cy - r + 6 }, svg._n);
    el('circle', { class: 'hub', cx, cy, r: 6 }, svg);
    svg._limit = limit;
  }
  const t = Math.min(Math.max(value, 0) / max, 1);
  svg._n.style.transform = `rotate(${-90 + 180 * t}deg)`;
  svg._f.setAttribute('d', arc(cx, cy, r + 12, 0, Math.max(t, 0.001)));
  svg.setAttribute('aria-label', label);
}
