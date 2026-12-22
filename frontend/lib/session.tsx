'use client';
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api, onSessionExpired, refreshSession, setAccessToken } from './api';

export interface Me {
  id: string;
  email: string;
  full_name: string;
  role: string;
  role_name: string;
  scope: 'all' | 'team' | 'own' | 'none';
  permissions: string[];
  mfa_enabled: boolean;
  timezone: string;
}

interface Session {
  me: Me | null;
  boot: any;
  loading: boolean;
  can: (perm: string) => boolean;
  reload: () => Promise<void>;
  logout: () => Promise<void>;
  users: any[];
}

const Ctx = createContext<Session>(null as any);

export function SessionProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [boot, setBoot] = useState<any>(null);
  const [users, setUsers] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    const [m, b, u] = await Promise.all([api<Me>('/auth/me'), api('/config/bootstrap'), api<any[]>('/directory/users').catch(() => [])]);
    setMe(m);
    setBoot(b);
    setUsers(u);
  }, []);

  useEffect(() => {
    let alive = true;
    (async () => {
      const ok = await refreshSession();
      if (!ok) {
        router.replace(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
        return;
      }
      try {
        await reload();
      } finally {
        if (alive) setLoading(false);
      }
    })();
    const off = onSessionExpired(() => router.replace('/login'));
    return () => {
      alive = false;
      off();
    };
  }, [reload, router]);

  const logout = useCallback(async () => {
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
    setAccessToken(null);
    router.replace('/login');
  }, [router]);

  const value = useMemo<Session>(
    () => ({ me, boot, users, loading, reload, logout, can: (p) => !!me?.permissions?.includes(p) }),
    [me, boot, users, loading, reload, logout],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useSession = () => useContext(Ctx);

/** Small data hook: refetches when deps change; exposes reload for after mutations. */
export function useApi<T = any>(path: string | null, query?: Record<string, any>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!!path);
  const key = path ? path + JSON.stringify(query ?? {}) : null;
  const load = useCallback(async () => {
    if (!path) return;
    setLoading(true);
    try {
      setData(await api<T>(path, { query }));
      setError(null);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load');
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(() => {
    load();
  }, [load]);
  return { data, error, loading, reload: load, setData };
}
