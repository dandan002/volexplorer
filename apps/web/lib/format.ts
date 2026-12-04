export const MINUS = '−';

export function fx(v: number | null | undefined, d = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const s = Math.abs(v).toFixed(d);
  return v < 0 && Number(s) !== 0 ? MINUS + s : s;
}

/** Signed: +1.23 / −1.23. */
export function fs(v: number | null | undefined, d = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const s = Math.abs(v).toFixed(d);
  if (Number(s) === 0) return s;
  return (v < 0 ? MINUS : '+') + s;
}

export function famt(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  let s: string;
  if (a >= 1e9) s = (a / 1e9).toFixed(2) + 'bn';
  else if (a >= 1e6) s = (a / 1e6).toFixed(2) + 'm';
  else if (a >= 1e3) s = (a / 1e3).toFixed(1) + 'k';
  else s = a.toFixed(0);
  return (v < 0 ? MINUS : '') + s;
}

const pad = (n: number) => String(n).padStart(2, '0');

export function hhmm(t: number): string {
  const d = new Date(t * 1000);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export function hhmmss(t: number): string {
  const d = new Date(t * 1000);
  return `${hhmm(t)}:${pad(d.getUTCSeconds())}`;
}

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function dmy(t: number): string {
  const d = new Date(t * 1000);
  return `${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}`;
}

export function dayLbl(t: number): string {
  const d = new Date(t * 1000);
  return `${DOW[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]}`;
}

export function ago(sec: number): string {
  if (!Number.isFinite(sec)) return '—';
  if (sec < 90) return `${Math.round(sec)}s`;
  if (sec < 5400) return `${Math.round(sec / 60)}m`;
  if (sec < 172800) return `${(sec / 3600).toFixed(1)}h`;
  return `${Math.round(sec / 86400)}d`;
}

export const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
