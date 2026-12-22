'use client';
import Link from 'next/link';
import { Suspense, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useApi, useSession } from '@/lib/session';
import { download } from '@/lib/api';
import { dt, inr } from '@/lib/format';
import { opt } from '@/lib/options';
import { Badge, Button, Card, ErrorBox, Input, PageHeader, Pager, Select, Spinner, StatusBadge, Table, useFlash, cx } from '@/components/ui';
import { StageMoveModal } from '@/components/stage-move';

const VIEWS = [['open', 'Open'], ['my_open', 'My open'], ['closing_this_month', 'Closing this month'], ['close_overdue', 'Close date overdue'], ['missing_next_action', 'Missing next action'], ['won', 'Won'], ['lost', 'Lost'], ['', 'All']];

function Deals() {
  const sp = useSearchParams();
  const router = useRouter();
  const query = useMemo(() => Object.fromEntries(sp.entries()), [sp]);
  const mode = query.mode ?? (Object.keys(query).length ? 'list' : 'board');
  const { can, users, me } = useSession();
  const set = (patch: Record<string, string | undefined>) => {
    const p = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) v ? p.set(k, v) : p.delete(k);
    if (!('page' in patch)) p.delete('page');
    router.push(`/deals?${p.toString()}`);
  };
  return (
    <div>
      <PageHeader
        title="Deals"
        actions={
          <>
            <div className="inline-flex rounded-md border border-gray-300 bg-white p-0.5" role="group" aria-label="View mode">
              {['board', 'list'].map((m) => (
                <button key={m} onClick={() => set({ mode: m })} className={cx('rounded px-3 py-1.5', mode === m ? 'bg-brand-600 text-white' : 'text-gray-700')} aria-pressed={mode === m}>
                  {m === 'board' ? 'Board' : 'List'}
                </button>
              ))}
            </div>
            {can('data.export') && <Button onClick={() => download('/exports/deals.csv', query, 'deals.csv')}>Export CSV</Button>}
          </>
        }
      />
      {me?.scope !== 'own' && (
        <div className="mb-3 max-w-xs">
          <Select aria-label="Owner" value={query.owner_id ?? ''} onChange={(e) => set({ owner_id: e.target.value || undefined })} placeholder="All owners" options={users.filter((u: any) => u.is_sales).map((u: any) => ({ value: u.id, label: u.full_name }))} />
        </div>
      )}
      {mode === 'board' ? <Board ownerId={query.owner_id} /> : <List query={query} set={set} />}
    </div>
  );
}

function Board({ ownerId }: { ownerId?: string }) {
  const { data, error, reload } = useApi<any>('/deals/board', { owner_id: ownerId });
  const { can } = useSession();
  const [move, setMove] = useState<{ deal: any; target?: string } | null>(null);
  const [drag, setDrag] = useState<any>(null);
  const { flash, node } = useFlash();
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const stages = data.columns.map((c: any) => c.stage);
  return (
    <>
      <div className="-mx-3 flex snap-x gap-3 overflow-x-auto px-3 pb-3 md:mx-0 md:px-0">
        {data.columns.map((c: any) => (
          <section
            key={c.stage.id}
            className="w-72 shrink-0 snap-start rounded-lg border border-gray-200 bg-gray-50"
            onDragOver={(e) => drag && !c.stage.is_won && !c.stage.is_lost && e.preventDefault()}
            onDrop={() => {
              if (drag && drag.stage_id !== c.stage.id) setMove({ deal: drag, target: c.stage.id });
              setDrag(null);
            }}
            aria-label={c.stage.name}
          >
            <header className="border-b border-gray-200 px-3 py-2">
              <div className="flex items-center justify-between font-semibold">
                <span className="truncate">{c.stage.name}</span>
                <Badge>{c.count}</Badge>
              </div>
              {c.amount !== null && (
                <div className="tabular text-xs text-gray-500">
                  {inr(c.amount, true)} · weighted {inr(c.weighted, true)} · {c.stage.probability}%
                </div>
              )}
            </header>
            <ul className="max-h-[65vh] space-y-2 overflow-y-auto p-2">
              {c.deals.map((d: any) => (
                <li
                  key={d.id}
                  draggable={can('deal.update') && d.outcome === 'open'}
                  onDragStart={() => setDrag(d)}
                  className={cx('rounded-md border bg-white p-2.5 shadow-sm', d.outcome !== 'open' && 'opacity-70')}
                >
                  <Link href={`/deals/${d.id}`} className="font-medium text-gray-900 hover:text-brand-700">
                    {d.title}
                  </Link>
                  <div className="mt-0.5 text-xs text-gray-500">{d.company_name ?? d.contact_name ?? '—'} · {d.owner_name ?? 'Unassigned'}</div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
                    {d.amount !== undefined && d.amount !== null && <span className="tabular font-medium">{inr(d.amount, true)}</span>}
                    {d.expected_close_at && <span className={d.close_overdue ? 'font-medium text-red-700' : 'text-gray-600'}>{d.close_overdue ? '⚠ ' : ''}close {d.expected_close_at}</span>}
                    <span className="text-gray-500">{d.days_in_stage}d in stage</span>
                    {d.outcome !== 'open' && <StatusBadge value={d.outcome} />}
                    {!d.next_action_at && d.outcome === 'open' && <Badge tone="amber">⚑ No next action</Badge>}
                  </div>
                  {can('deal.update') && d.outcome === 'open' && (
                    <button className="mt-2 text-xs text-brand-700 hover:underline" onClick={() => setMove({ deal: d })}>
                      Move stage →
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      {move && (
        <StageMoveModal
          deal={move.deal}
          stages={stages}
          target={move.target}
          onClose={() => setMove(null)}
          onDone={() => {
            setMove(null);
            flash('Stage updated');
            reload();
          }}
        />
      )}
      {node}
    </>
  );
}

function List({ query, set }: { query: Record<string, string>; set: (p: Record<string, string | undefined>) => void }) {
  const { boot } = useSession();
  const page = Number(query.page ?? 1);
  const { mode, ...q } = query;
  const { data, error } = useApi<any>('/deals', { page_size: 25, view: 'open', ...q });
  return (
    <Card>
      <div className="mb-3 flex gap-1 overflow-x-auto">
        {VIEWS.map(([v, l]) => (
          <button key={v} onClick={() => set({ view: v || 'all', mode: 'list' })} className={cx('rounded-full border px-3 py-1 whitespace-nowrap', (query.view ?? 'open') === (v || 'all') ? 'border-brand-600 bg-brand-50 text-brand-700' : 'border-gray-300')}>
            {l}
          </button>
        ))}
      </div>
      <form
        className="mb-3 grid grid-cols-2 gap-2 md:grid-cols-4"
        onSubmit={(e) => {
          e.preventDefault();
          set({ q: (new FormData(e.currentTarget).get('q') as string) || undefined, mode: 'list' });
        }}
      >
        <Input name="q" placeholder="Search deals" defaultValue={query.q ?? ''} className="col-span-2" aria-label="Search" />
        <Select aria-label="Stage" value={query.stage_id ?? ''} onChange={(e) => set({ stage_id: e.target.value || undefined, mode: 'list' })} placeholder="Any stage" options={opt(boot?.deal_stages)} />
        <Select aria-label="Service" value={query.service_id ?? ''} onChange={(e) => set({ service_id: e.target.value || undefined, mode: 'list' })} placeholder="Any service" options={opt(boot?.service_categories)} />
      </form>
      <ErrorBox error={error} />
      <Table
        rows={data?.items ?? []}
        rowHref={(r: any) => `/deals/${r.id}`}
        empty="No deals match"
        columns={[
          { key: 'title', header: 'Deal', render: (r: any) => <span>{r.title}<span className="block text-xs font-normal text-gray-500">{r.company_name}</span></span> },
          { key: 'stage_name', header: 'Stage', render: (r: any) => <span>{r.stage_name} {r.outcome !== 'open' && <StatusBadge value={r.outcome} />}</span> },
          { key: 'amount', header: 'Amount', className: 'tabular text-right', render: (r: any) => inr(r.amount) },
          { key: 'probability', header: 'Prob.', mobileHidden: true, className: 'tabular', render: (r: any) => `${r.probability}%` },
          { key: 'expected_close_at', header: 'Expected close', render: (r: any) => <span className={r.close_overdue ? 'text-red-700' : ''}>{r.expected_close_at ?? '—'}</span> },
          { key: 'owner_name', header: 'Owner', mobileHidden: true },
          { key: 'next_action_at', header: 'Next action', mobileHidden: true, render: (r: any) => (r.outcome === 'open' && !r.next_action_at ? <Badge tone="amber">⚑ Missing</Badge> : dt(r.next_action_at)) },
        ]}
      />
      {data && <Pager page={page} pageSize={25} total={data.total} onPage={(p) => set({ page: String(p), mode: 'list' })} />}
    </Card>
  );
}

export default function Page() {
  return (
    <Suspense>
      <Deals />
    </Suspense>
  );
}
