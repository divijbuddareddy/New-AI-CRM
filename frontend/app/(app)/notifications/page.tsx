'use client';
import Link from 'next/link';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/session';
import { ago } from '@/lib/format';
import { Button, Card, Empty, ErrorBox, PageHeader, Pager, cx } from '@/components/ui';

export default function Notifications() {
  const [page, setPage] = useState(1);
  const [unread, setUnread] = useState(false);
  const { data, error, reload } = useApi<any>('/notifications', { page, page_size: 30, status: unread ? 'unread' : undefined });
  const read = (id: string) => api(`/notifications/${id}/read`, { method: 'POST' }).then(reload);
  return (
    <div className="max-w-3xl">
      <PageHeader
        title="Notifications"
        subtitle={data ? `${data.unread} unread` : undefined}
        actions={
          <>
            <Button onClick={() => setUnread((u) => !u)}>{unread ? 'Show all' : 'Unread only'}</Button>
            <Button onClick={() => api('/notifications/read-all', { method: 'POST' }).then(reload)}>Mark all read</Button>
          </>
        }
      />
      <ErrorBox error={error} />
      <Card>
        {!data?.items?.length ? (
          <Empty>You are all caught up</Empty>
        ) : (
          <ul className="divide-y divide-gray-100">
            {data.items.map((n: any) => (
              <li key={n.id} className={cx('flex gap-3 py-3', n.status === 'unread' && 'font-medium')}>
                <span className={cx('mt-1.5 h-2 w-2 shrink-0 rounded-full', n.status === 'unread' ? 'bg-brand-600' : 'bg-transparent')} aria-hidden />
                <div className="min-w-0 flex-1">
                  {n.link ? <Link href={n.link} onClick={() => read(n.id)} className="text-gray-900 hover:text-brand-700">{n.title}</Link> : n.title}
                  {n.body && <div className="font-normal whitespace-pre-wrap text-gray-600">{n.body}</div>}
                  <div className="text-xs font-normal text-gray-400">{ago(n.created_at)}</div>
                </div>
                {n.status === 'unread' && <Button size="sm" variant="ghost" onClick={() => read(n.id)}>Mark read</Button>}
              </li>
            ))}
          </ul>
        )}
        {data && <Pager page={page} pageSize={30} total={data.total} onPage={setPage} />}
      </Card>
    </div>
  );
}
