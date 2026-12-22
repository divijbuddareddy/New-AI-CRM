'use client';

/** API client: access token lives in memory only; the refresh token is an httpOnly cookie. */
let accessToken: string | null = null;
let refreshing: Promise<boolean> | null = null;
const listeners = new Set<() => void>();

export function setAccessToken(t: string | null) {
  accessToken = t;
}
export function onSessionExpired(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export class ApiError extends Error {
  constructor(public status: number, message: string, public errors: any[] = [], public code?: string) {
    super(message);
  }
  fieldErrors(): Record<string, string> {
    const o: Record<string, string> = {};
    for (const e of this.errors ?? []) if (e?.field && e?.message) o[e.field] = e.message;
    return o;
  }
}

export async function refreshSession(): Promise<boolean> {
  if (!refreshing) {
    refreshing = fetch('/api/v1/auth/refresh', { method: 'POST', credentials: 'include' })
      .then(async (r) => {
        if (!r.ok) return false;
        const j = await r.json();
        setAccessToken(j.data?.access_token ?? null);
        return !!j.data?.access_token;
      })
      .catch(() => false)
      .finally(() => setTimeout(() => (refreshing = null), 0));
  }
  return refreshing;
}

type Opts = { method?: string; body?: any; query?: Record<string, any>; raw?: boolean; form?: FormData };

export function qs(query?: Record<string, any>) {
  if (!query) return '';
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}

export async function api<T = any>(path: string, opts: Opts = {}, retried = false): Promise<T> {
  const headers: Record<string, string> = {};
  if (accessToken) headers.authorization = `Bearer ${accessToken}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`/api/v1${path}${qs(opts.query)}`, {
    method: opts.method ?? (opts.body !== undefined || opts.form ? 'POST' : 'GET'),
    headers,
    credentials: 'include',
    body: opts.form ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
  });
  if (res.status === 401 && !retried && !path.startsWith('/auth/login')) {
    if (await refreshSession()) return api<T>(path, opts, true);
    listeners.forEach((l) => l());
  }
  if (opts.raw) {
    if (!res.ok) throw new ApiError(res.status, `Request failed (${res.status})`);
    return res as any;
  }
  const j = await res.json().catch(() => null);
  if (!res.ok || j?.success === false) {
    throw new ApiError(res.status, j?.message ?? `Request failed (${res.status})`, j?.errors ?? [], j?.code);
  }
  return (j?.data ?? j) as T;
}

/** Authenticated file download (CSV exports etc.). */
export async function download(path: string, query: Record<string, any> | undefined, filename: string) {
  const res: Response = await api(path, { query, raw: true });
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
