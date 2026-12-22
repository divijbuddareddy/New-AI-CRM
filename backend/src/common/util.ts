import * as crypto from 'crypto';
import { config } from '../config';

export const uuid = () => crypto.randomUUID();

// ---------------- Normalisation (duplicate detection) ----------------
/** Normalise a phone number to digits with country code. Defaults to India (+91) for 10-digit numbers. */
export function normalizePhone(raw?: string | null, defaultCountry = '91'): string | null {
  if (!raw) return null;
  let s = String(raw).trim();
  const plus = s.startsWith('+');
  s = s.replace(/[^\d]/g, '');
  if (!s) return null;
  if (!plus && s.startsWith('00')) s = s.slice(2);
  else if (!plus && s.length === 11 && s.startsWith('0')) s = defaultCountry + s.slice(1);
  else if (!plus && s.length === 10) s = defaultCountry + s;
  if (s.length < 8 || s.length > 15) return null;
  return '+' + s;
}

export function normalizeEmail(raw?: string | null): string | null {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
}

export function isValidEmail(raw?: string | null) {
  return !!normalizeEmail(raw);
}

const ORG_SUFFIXES = /\b(pvt|private|ltd|limited|llp|llc|inc|incorporated|co|company|corp|corporation|gmbh|plc)\b\.?/g;
export function normalizeOrg(raw?: string | null): string | null {
  if (!raw) return null;
  const s = String(raw)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(ORG_SUFFIXES, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return s || null;
}

export function slugify(s: string) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

// ---------------- Crypto ----------------
export function sha256(s: string | Buffer) {
  return crypto.createHash('sha256').update(s).digest('hex');
}
export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}
export function hmacSha256(secret: string, data: string | Buffer) {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}
export function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
function encKey() {
  return crypto.createHash('sha256').update('enc:' + config.appSecret).digest();
}
/** AES-256-GCM encryption for secrets at rest (integration credentials, MFA secrets). */
export function encryptSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), enc.toString('base64')].join('.');
}
export function decryptSecret(blob?: string | null): string | null {
  if (!blob) return null;
  const [v, iv, tag, data] = blob.split('.');
  if (v !== 'v1') throw new Error('Unknown secret format');
  const d = crypto.createDecipheriv('aes-256-gcm', encKey(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}

// ---------------- Time zones & business hours ----------------
/** Offset in minutes of `tz` at instant `d` (e.g. Asia/Kolkata => 330). */
export function tzOffsetMinutes(d: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(d);
  const get = (t: string) => parseInt(parts.find((p) => p.type === t)!.value, 10);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((asUtc - d.getTime()) / 60000);
}
/** UTC instant of local midnight of YYYY-MM-DD in tz. */
export function zonedDayStart(date: string, tz: string): Date {
  const [y, m, d] = date.split('-').map((x) => parseInt(x, 10));
  const guess = new Date(Date.UTC(y, m - 1, d));
  const off = tzOffsetMinutes(guess, tz);
  const first = new Date(guess.getTime() - off * 60000);
  const off2 = tzOffsetMinutes(first, tz);
  return off2 === off ? first : new Date(guess.getTime() - off2 * 60000);
}
/** Local calendar date (YYYY-MM-DD) of an instant in tz. */
export function localDate(d: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
export function addDays(date: string, n: number): string {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** Inclusive date range [from,to] in tz -> [startUtc, endUtcExclusive) */
export function dateRangeUtc(from: string | undefined, to: string | undefined, tz: string) {
  return {
    start: from ? zonedDayStart(from, tz) : null,
    end: to ? zonedDayStart(addDays(to, 1), tz) : null,
  };
}

export interface WorkingHours {
  timezone: string;
  days: number[]; // 0=Sun..6=Sat
  start: string; // HH:MM
  end: string; // HH:MM
  holidays: string[]; // YYYY-MM-DD
}
function hm(s: string) {
  const [h, m] = s.split(':').map((x) => parseInt(x, 10));
  return h * 60 + m;
}
/** Business minutes elapsed between two instants, excluding off-hours, non-working days and holidays. */
export function businessMinutesBetween(a: Date, b: Date, wh: WorkingHours): number {
  if (b <= a) return 0;
  let total = 0;
  let day = localDate(a, wh.timezone);
  const lastDay = localDate(b, wh.timezone);
  for (let guard = 0; guard < 800; guard++) {
    const dayStart = zonedDayStart(day, wh.timezone);
    const dow = new Date(day + 'T12:00:00Z').getUTCDay();
    if (wh.days.includes(dow) && !wh.holidays.includes(day)) {
      const ws = new Date(dayStart.getTime() + hm(wh.start) * 60000);
      const we = new Date(dayStart.getTime() + hm(wh.end) * 60000);
      const s = Math.max(ws.getTime(), a.getTime());
      const e = Math.min(we.getTime(), b.getTime());
      if (e > s) total += (e - s) / 60000;
    }
    if (day === lastDay) break;
    day = addDays(day, 1);
  }
  return Math.round(total);
}
/** Instant reached after `minutes` business minutes starting from `start`. */
export function addBusinessMinutes(start: Date, minutes: number, wh: WorkingHours): Date {
  let remaining = minutes;
  let day = localDate(start, wh.timezone);
  for (let guard = 0; guard < 800; guard++) {
    const dayStart = zonedDayStart(day, wh.timezone);
    const dow = new Date(day + 'T12:00:00Z').getUTCDay();
    if (wh.days.includes(dow) && !wh.holidays.includes(day)) {
      const ws = dayStart.getTime() + hm(wh.start) * 60000;
      const we = dayStart.getTime() + hm(wh.end) * 60000;
      const from = Math.max(ws, start.getTime());
      if (we > from) {
        const avail = (we - from) / 60000;
        if (avail >= remaining) return new Date(from + remaining * 60000);
        remaining -= avail;
      }
    }
    day = addDays(day, 1);
  }
  return new Date(start.getTime() + minutes * 60000);
}

/** Is the instant inside working hours? */
export function isWorkingTime(d: Date, wh: WorkingHours) {
  const day = localDate(d, wh.timezone);
  const dow = new Date(day + 'T12:00:00Z').getUTCDay();
  if (!wh.days.includes(dow) || wh.holidays.includes(day)) return false;
  const start = zonedDayStart(day, wh.timezone);
  const mins = (d.getTime() - start.getTime()) / 60000;
  return mins >= hm(wh.start) && mins < hm(wh.end);
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export function percentile(xs: number[], p: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx];
}

/** Mask personal data for diagnostics/logs. */
export function maskPii(s: string): string {
  return s
    .replace(/([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/g, '$1***@$2')
    .replace(/\+?\d[\d\s-]{7,}\d/g, (m) => m.slice(0, 3) + '****' + m.slice(-2));
}

export function pick<T extends object, K extends keyof T>(o: T, keys: K[]): Pick<T, K> {
  const r: any = {};
  for (const k of keys) if (k in o) r[k] = (o as any)[k];
  return r;
}
