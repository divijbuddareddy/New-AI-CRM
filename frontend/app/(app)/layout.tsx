'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { SessionProvider, useSession } from '@/lib/session';
import { api } from '@/lib/api';
import { cx, Spinner } from '@/components/ui';

const NAV: Array<{ href: string; label: string; perm?: string; icon: string; mobile?: boolean }> = [
  { href: '/dashboard', label: 'Dashboard', perm: 'dashboard.read', icon: '▦', mobile: true },
  { href: '/leads', label: 'Leads', perm: 'lead.read', icon: '☰', mobile: true },
  { href: '/deals', label: 'Deals', perm: 'deal.read', icon: '◆', mobile: true },
  { href: '/tasks', label: 'Tasks', perm: 'task.read', icon: '✓', mobile: true },
  { href: '/contacts', label: 'Contacts', perm: 'contact.read', icon: '☺' },
  { href: '/organizations', label: 'Organizations', perm: 'contact.read', icon: '▣' },
  { href: '/reports', label: 'Reports', perm: 'report.read', icon: '▤' },
  { href: '/targets', label: 'Targets', perm: 'report.read', icon: '◎' },
  { href: '/ai', label: 'AI assistant', perm: 'ai.use', icon: '✦' },
  { href: '/admin', label: 'Admin', icon: '⚙' },
];
const ADMIN_PERMS = ['user.manage', 'config.manage', 'automation.manage', 'integration.manage', 'data.import', 'audit.read', 'ai.manage'];

function Shell({ children }: { children: React.ReactNode }) {
  const { me, loading, can, logout } = useSession();
  const path = usePathname();
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState(0);

  useEffect(() => setOpen(false), [path]);
  useEffect(() => {
    if (!me) return;
    const load = () => api('/notifications', { query: { unread: 1, page_size: 1 } }).then((r: any) => setUnread(r.unread ?? r.total ?? 0)).catch(() => undefined);
    load();
    const t = setInterval(load, 60000);
    return () => clearInterval(t);
  }, [me, path]);

  if (loading || !me) return <Spinner />;
  const items = NAV.filter((n) => (n.href === '/admin' ? ADMIN_PERMS.some(can) : !n.perm || can(n.perm)));
  const active = (h: string) => path === h || path.startsWith(h + '/');

  const nav = (
    <nav className="flex flex-col gap-0.5 p-2" aria-label="Main">
      {items.map((n) => (
        <Link key={n.href} href={n.href} className={cx('flex items-center gap-2.5 rounded-md px-3 py-2', active(n.href) ? 'bg-brand-50 font-medium text-brand-700' : 'text-gray-700 hover:bg-gray-100')}>
          <span aria-hidden className="w-4 text-center">{n.icon}</span>
          {n.label}
        </Link>
      ))}
    </nav>
  );

  return (
    <div className="min-h-screen md:flex">
      <aside className="hidden w-56 shrink-0 border-r border-gray-200 bg-white md:flex md:flex-col">
        <div className="flex h-14 items-center gap-2 border-b px-4 font-semibold">
          <span className="flex h-7 w-7 items-center justify-center rounded bg-brand-600 text-xs text-white">AI</span> Sales CRM
        </div>
        <div className="flex-1 overflow-y-auto">{nav}</div>
      </aside>
      {open && (
        <div className="fixed inset-0 z-40 bg-black/30 md:hidden" onClick={() => setOpen(false)}>
          <aside className="h-full w-64 bg-white" onClick={(e) => e.stopPropagation()}>
            <div className="flex h-14 items-center border-b px-4 font-semibold">Sales CRM</div>
            {nav}
          </aside>
        </div>
      )}
      <div className="min-w-0 flex-1">
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-2 border-b border-gray-200 bg-white px-3 md:px-6">
          <button className="rounded p-2 md:hidden" onClick={() => setOpen(true)} aria-label="Open menu">
            ☰
          </button>
          <div className="hidden text-gray-500 md:block">{me.role_name}</div>
          <div className="flex items-center gap-1">
            <Link href="/notifications" className="relative rounded-md px-3 py-2 hover:bg-gray-100" aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`}>
              🔔
              {unread > 0 && <span className="absolute top-1 right-1 rounded-full bg-red-600 px-1 text-[10px] text-white">{unread > 99 ? '99+' : unread}</span>}
            </Link>
            <Link href="/account" className="rounded-md px-3 py-2 hover:bg-gray-100">
              {me.full_name}
            </Link>
            <button onClick={logout} className="rounded-md px-3 py-2 text-gray-600 hover:bg-gray-100">
              Sign out
            </button>
          </div>
        </header>
        <main className="mx-auto max-w-7xl p-3 pb-24 md:p-6">{children}</main>
        <nav className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t border-gray-200 bg-white md:hidden" aria-label="Quick">
          {items.filter((n) => n.mobile).map((n) => (
            <Link key={n.href} href={n.href} className={cx('flex flex-col items-center py-2 text-xs', active(n.href) ? 'text-brand-700' : 'text-gray-600')}>
              <span aria-hidden className="text-base">{n.icon}</span>
              {n.label}
            </Link>
          ))}
        </nav>
      </div>
    </div>
  );
}

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <SessionProvider>
      <Shell>{children}</Shell>
    </SessionProvider>
  );
}
