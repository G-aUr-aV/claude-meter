export const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const nf0 = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const nf1 = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

export function usd(v, { compact = false } = {}) {
  if (v == null || Number.isNaN(v)) return '—';
  const a = Math.abs(v);
  const sign = v < 0 ? '−' : '';
  if (compact && a >= 10_000) return sign + '$' + compactNum(a);
  if (a >= 1000) return sign + '$' + nf0.format(a);
  if (a >= 100 && Math.abs(a - Math.round(a)) < 0.005) return sign + '$' + nf0.format(a);  // $200, not $200.00
  if (a >= 0.01 || a === 0) return sign + '$' + a.toFixed(2);
  return sign + '<$0.01';
}

export function usdAxis(v) {
  if (v === 0) return '$0';
  if (v >= 1000) return '$' + compactNum(v);
  if (v >= 10) return '$' + nf0.format(v);
  if (v >= 1) return '$' + nf1.format(v);
  return '$' + v.toFixed(2);
}

export function usdRate(v) {
  if (v == null) return '—';
  if (v >= 1) return '$' + (Math.round(v * 100) / 100).toString();
  const s = Number(v.toPrecision(3)).toString();
  const decimals = (s.split('.')[1] || '').length;
  return '$' + (decimals < 2 ? Number(s).toFixed(2) : s);
}

export function compactNum(v) {
  const a = Math.abs(v);
  const units = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
  for (const [n, s] of units) {
    if (a >= n) {
      const x = v / n;
      return (Math.abs(x) >= 100 ? nf0.format(x) : nf1.format(x)) + s;
    }
  }
  return nf0.format(v);
}

export const num = (v) => (v == null ? '—' : compactNum(v));
export const int = (v) => (v == null ? '—' : nf0.format(v));

export function pct(v, digits = 0) {
  if (v == null || !Number.isFinite(v)) return '—';
  const p = v * 100;
  if (p > 0 && p < 1 && digits === 0) return '<1%';
  return p.toFixed(digits) + '%';
}

export function duration(ms) {
  if (ms == null || ms < 0) return '—';
  const m = Math.round(ms / 60000);
  if (m < 1) return '<1m';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60 ? (m % 60) + 'm' : ''}`.trim();
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24 ? (h % 24) + 'h' : ''}`.trim();
}

export function relTime(ms) {
  if (!ms) return 'never';
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

const dtf = (opts) => new Intl.DateTimeFormat(undefined, { timeZone: TZ, ...opts });
const F = {
  hour: dtf({ hour: 'numeric' }),
  hourLong: dtf({ weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }),
  day: dtf({ day: 'numeric', month: 'short' }),
  dayLong: dtf({ weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }),
  month: dtf({ month: 'short', year: '2-digit' }),
  monthLong: dtf({ month: 'long', year: 'numeric' }),
  monthShort: dtf({ month: 'short' }),
  time: dtf({ hour: 'numeric', minute: '2-digit' }),
  dateTime: dtf({ day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }),
  weekday: dtf({ weekday: 'short' }),
};

export function bucketLabel(ms, unit, long = false) {
  if (unit === 'hour') return long ? F.hourLong.format(ms) : F.hour.format(ms);
  if (unit === 'day') return long ? F.dayLong.format(ms) : F.day.format(ms);
  if (unit === 'week') return long ? `Week of ${F.dayLong.format(ms)}` : F.day.format(ms);
  return long ? F.monthLong.format(ms) : F.month.format(ms);
}

export const fmtTime = (ms) => F.time.format(ms);
export const fmtDateTime = (ms) => F.dateTime.format(ms);
export const fmtDay = (ms) => F.dayLong.format(ms);
export const fmtDayShort = (ms) => F.day.format(ms);
export const fmtMonth = (ms) => F.monthLong.format(ms);
export const fmtMonthShort = (ms) => F.monthShort.format(ms);
export const fmtWeekday = (ms) => F.weekday.format(ms);

export function deltaPct(cur, prev) {
  if (!prev) return null;
  return (cur - prev) / prev;
}
