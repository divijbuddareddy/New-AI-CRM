'use client';
import Link from 'next/link';
import { Suspense, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useApi, useSession } from '@/lib/session';
import { download } from '@/lib/api';
import { dt, label } from '@/lib/format';
import { Button, Card, ErrorBox, PageHeader, Pager, Select, StatusBadge, Table, useFlash, cx } from '@/components/ui';
import { CompleteTaskModal, NewTaskModal } from '@/components/activity';

const VIEWS = [['open', 'Open'], ['due_today', 'Due today'], ['overdue', 'Overdue'], ['upcoming_meetings', 'Meetings'], ['done', 'Completed']];

function Tasks() {
  const sp = useSearchParams();
  const router = useRouter();
  const query = useMemo(() => Object.fromEntries(sp.entries()), [sp]);
  const { users, me, can } = useSession();
  const page = Number(query.page ?? 1);
  const q = { page_size: 25, ...(query.view || query.status ? {} : { status: 'open' }), ...query };
  if (query.view === 'open') { delete (q as any).view; (q as any).status = 'open'; }
  if (query.view === 'done') { delete (q as any).view; (q as any).status = 'done'; }
  const { data, error, reload } = useApi<any>('/tasks', q);
  const [complete, setComplete] = useState<any>(null);
  const [creating, setCreating] = useState(false);
  const { flash, node } = useFlash();
  const set = (patch: Record<string, string | undefined>) => {
    const p = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) v ? p.set(k, v) : p.delete(k);
    if (!('page' in patch)) p.delete('page');
    router.push(`/tasks?${p.toString()}`);
  };
  const current = query.view ?? (query.status === 'done' ? 'done' : 'open');
  return (
    <div>
      <PageHeader
        title="Tasks & follow-ups"
        actions={
          <>
            {can('data.export') && <Button onClick={() => download('/exports/tasks.csv', q, 'tasks.csv')}>Export CSV</Button>}
            {can('task.write') && <Button variant="primary" onClick={() => setCreating(true)}>+ Task</Button>}
          </>
        }
      />
      <div className="mb-3 flex flex-wrap gap-2">
        <div className="flex gap-1 overflow-x-auto">
          {VIEWS.map(([v, l]) => (
            <button key={v} onClick={() => router.push(`/tasks?view=${v}${query.owner_id ? `&owner_id=${query.owner_id}` : ''}`)} className={cx('rounded-full border px-3 py-1 whitespace-nowrap', current === v ? 'border-brand-600 bg-brand-50 text-brand-700' : 'border-gray-300 bg-white')}>
              {l}
            </button>
          ))}
        </div>
        {me?.scope !== 'own' && (
          <Select aria-label="Owner" className="w-auto" value={query.owner_id ?? ''} onChange={(e) => set({ owner_id: e.target.value || undefined })} placeholder="All owners" options={users.map((u: any) => ({ value: u.id, label: u.full_name }))} />
        )}
      </div>
      <Card>
        <ErrorBox error={error} />
        <Table
          rows={data?.items ?? []}
          empty="No tasks here — nice work"
          columns={[
            {
              key: 'subject',
              header: 'Task',
              render: (t: any) => (
                <div>
                  <div className="font-medium">{t.subject}</div>
                  {t.reference_id && (
                    <Link className="text-xs text-brand-700 hover:underline" href={`/${t.reference_type === 'organization' ? 'organizations' : t.reference_type + 's'}/${t.reference_id}`}>
                      {label(t.reference_type)}: {t.reference_label ?? 'open record'}
                    </Link>
                  )}
                </div>
              ),
            },
            { key: 'due_at', header: 'Due', render: (t: any) => <span className={t.status === 'open' && t.due_at && new Date(t.due_at) < new Date() ? 'font-medium text-red-700' : ''}>{dt(t.due_at)}</span> },
            { key: 'task_type', header: 'Type', mobileHidden: true, render: (t: any) => label(t.task_type) },
            { key: 'priority', header: 'Priority', mobileHidden: true, render: (t: any) => <StatusBadge value={t.priority} /> },
            { key: 'owner_name', header: 'Owner', mobileHidden: true },
            {
              key: 'action',
              header: '',
              render: (t: any) =>
                t.status === 'open' && can('task.write') ? (
                  <Button size="sm" onClick={() => setComplete(t)}>Complete</Button>
                ) : (
                  <span className="text-xs text-gray-500">{t.outcome ? label(t.outcome) : <StatusBadge value={t.status} />}</span>
                ),
            },
          ]}
        />
        {data && <Pager page={page} pageSize={25} total={data.total} onPage={(p) => set({ page: String(p) })} />}
      </Card>
      {complete && <CompleteTaskModal task={complete} onClose={() => setComplete(null)} onDone={() => { setComplete(null); flash('Task completed'); reload(); }} />}
      {creating && <NewTaskModal open onClose={() => setCreating(false)} onDone={() => { setCreating(false); flash('Task created'); reload(); }} />}
      {node}
    </div>
  );
}
export default function Page() {
  return (
    <Suspense>
      <Tasks />
    </Suspense>
  );
}
