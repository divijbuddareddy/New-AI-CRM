'use client';
import { Suspense, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useApi, useSession } from '@/lib/session';
import { api, download } from '@/lib/api';
import { ago, dt, label } from '@/lib/format';
import { LIFECYCLE, opt } from '@/lib/options';
import { CHANNELS, STAGES } from '@/components/sales';
import { Badge, Button, Card, ErrorBox, Input, LinkButton, Modal, PageHeader, Pager, Select, StatusBadge, Table, useFlash, Field } from '@/components/ui';

const VIEWS = [
  ['', 'All'], ['my_active', 'My active'], ['new_today', 'New today'], ['unassigned', 'Unassigned'], ['due_today', 'Due today'], ['overdue', 'Overdue'],
  ['missing_next_action', 'Missing next action'], ['possible_duplicates', 'Possible duplicates'], ['nurture', 'Nurture'], ['disqualified', 'Disqualified'],
];

function Leads() {
  const router = useRouter();
  const sp = useSearchParams();
  const { boot, users, can, me } = useSession();
  const query = useMemo(() => Object.fromEntries(sp.entries()), [sp]);
  const page = Number(query.page ?? 1);
  const { data, error, loading, reload } = useApi<any>('/leads', { page_size: 25, ...query });
  const [sel, setSel] = useState<string[]>([]);
  const [bulk, setBulk] = useState<string | null>(null);
  const { flash, node } = useFlash();

  const set = (patch: Record<string, string | undefined>) => {
    const p = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) v ? p.set(k, v) : p.delete(k);
    if (!('page' in patch)) p.delete('page');
    router.push(`/leads?${p.toString()}`);
  };
  const filtersActive = Object.keys(query).filter((k) => !['page', 'view', 'sort'].includes(k));

  return (
    <div>
      <PageHeader
        title="Leads"
        subtitle={data ? `${data.total} matching` : undefined}
        actions={
          <>
            {can('data.export') && (
              <Button onClick={() => download('/exports/leads.csv', query, 'leads.csv')}>Export CSV</Button>
            )}
            {can('data.import') && <LinkButton href="/admin/imports">Import</LinkButton>}
            {can('lead.create') && (
              <LinkButton href="/leads/new" variant="primary">
                + New lead
              </LinkButton>
            )}
          </>
        }
      />
      <div className="mb-3 flex gap-1 overflow-x-auto pb-1">
        {VIEWS.filter(([v]) => v !== 'unassigned' || me?.scope !== 'own').map(([v, l]) => (
          <button key={v} onClick={() => set({ view: v || undefined })} className={`rounded-full border px-3 py-1 whitespace-nowrap ${(query.view ?? '') === v ? 'border-brand-600 bg-brand-50 text-brand-700' : 'border-gray-300 bg-white text-gray-700'}`}>
            {l}
          </button>
        ))}
      </div>
      <Card>
        <form
          className="mb-3 grid grid-cols-2 gap-2 md:grid-cols-6"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            set({ q: (f.get('q') as string) || undefined });
          }}
        >
          <Input name="q" placeholder="Search name, company, email, phone" defaultValue={query.q ?? ''} className="col-span-2" aria-label="Search" />
          <Select aria-label="Status" value={query.status ?? ''} onChange={(e) => set({ status: e.target.value || undefined })} placeholder="Any status" options={LIFECYCLE.map((s) => ({ value: s, label: label(s) }))} />
          <Select aria-label="Source" value={query.source_id ?? ''} onChange={(e) => set({ source_id: e.target.value || undefined })} placeholder="Any source" options={opt(boot?.lead_sources)} />
          <Select aria-label="Service" value={query.service_id ?? ''} onChange={(e) => set({ service_id: e.target.value || undefined })} placeholder="Any service" options={opt(boot?.service_categories)} />
          {me?.scope !== 'own' ? (
            <Select aria-label="Owner" value={query.owner_id ?? ''} onChange={(e) => set({ owner_id: e.target.value || undefined })} placeholder="Any owner" options={users.filter((u: any) => u.is_sales).map((u: any) => ({ value: u.id, label: u.full_name }))} />
          ) : (
            <span />
          )}
          <Select aria-label="Campaign channel" value={query.campaign_source ?? ''} onChange={(e) => set({ campaign_source: e.target.value || undefined })} placeholder="Any channel" options={CHANNELS} />
          <Select aria-label="Pipeline stage" value={query.pipeline_stage ?? ''} onChange={(e) => set({ pipeline_stage: e.target.value || undefined })} placeholder="Any stage" options={STAGES.map((s) => ({ value: s, label: label(s) }))} />
          <Select aria-label="Action owner" value={query.action_owner_id ?? ''} onChange={(e) => set({ action_owner_id: e.target.value || undefined })} placeholder="Any action owner" options={[{ value: 'me', label: 'My actions' }, ...users.filter((u: any) => u.id !== me?.id).map((u: any) => ({ value: u.id, label: u.full_name }))]} />
          <Select aria-label="Action due" value={query.due_within_days ?? ''} onChange={(e) => set({ due_within_days: e.target.value || undefined })} placeholder="Any due date" options={[{ value: '0', label: 'Due by today' }, { value: '3', label: 'Due within 3 days' }, { value: '7', label: 'Due within 7 days' }, { value: '30', label: 'Due within 30 days' }]} />
          <Select aria-label="Sort" value={query.sort ?? ''} onChange={(e) => set({ sort: e.target.value || undefined })} placeholder="Newest first" options={[{ value: 'next_action', label: 'Sort by due date' }, { value: 'action_owner', label: 'Sort by action owner' }]} />
        </form>
        {filtersActive.length > 0 && (
          <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
            {filtersActive.map((k) => (
              <Badge key={k} tone="blue">
                {label(k)}: {String(query[k]).slice(0, 24)}
              </Badge>
            ))}
            <button className="text-brand-700 hover:underline" onClick={() => router.push(query.view ? `/leads?view=${query.view}` : '/leads')}>
              Clear filters
            </button>
          </div>
        )}
        {sel.length > 0 && (
          <div className="mb-3 flex flex-wrap items-center gap-2 rounded-md bg-brand-50 px-3 py-2">
            <span>{sel.length} selected</span>
            {can('lead.bulk') && can('lead.assign') && <Button size="sm" onClick={() => setBulk('assign')}>Assign</Button>}
            {can('lead.bulk') && <Button size="sm" onClick={() => setBulk('next_task')}>Add follow-up</Button>}
            <Button size="sm" variant="ghost" onClick={() => setSel([])}>
              Clear
            </Button>
          </div>
        )}
        <ErrorBox error={error} />
        {loading && !data ? null : (
          <Table
            rows={data?.items ?? []}
            rowHref={(r: any) => `/leads/${r.id}`}
            empty="No leads match these filters"
            columns={[
              {
                key: 'full_name',
                header: 'Lead',
                render: (r: any) => (
                  <span>
                    {r.full_name}
                    <span className="block text-xs font-normal text-gray-500">{r.company_name ?? r.email ?? r.phone_raw}</span>
                  </span>
                ),
              },
              { key: 'lifecycle_status', header: 'Status', render: (r: any) => <StatusBadge value={r.lifecycle_status} /> },
              { key: 'owner_name', header: 'Owner', render: (r: any) => r.owner_name ?? <Badge tone="red">Unassigned</Badge> },
              { key: 'source_name', header: 'Source', mobileHidden: true },
              { key: 'service_name', header: 'Service', mobileHidden: true },
              { key: 'pipeline_stage', header: 'Stage', mobileHidden: true, render: (r: any) => label(r.pipeline_stage) },
              {
                key: 'next_action_at',
                header: 'Next action',
                render: (r: any) =>
                  r.action_step ? (
                    <span>
                      {r.action_step}
                      <span className={`block text-xs ${r.action_due_at && new Date(r.action_due_at) < new Date() ? 'font-medium text-red-700' : 'text-gray-500'}`}>
                        {r.action_owner_name ?? 'No owner'} · {dt(r.action_due_at, false)}
                      </span>
                    </span>
                  ) : r.missing_next_action ? (
                    <Badge tone="amber">⚑ Missing</Badge>
                  ) : (
                    '—'
                  ),
              },
              { key: 'created_at', header: 'Created', mobileHidden: true, render: (r: any) => <span title={dt(r.created_at)}>{ago(r.created_at)}</span> },
              {
                key: 'sel',
                header: <span className="sr-only">Select</span>,
                render: (r: any) => (
                  <input
                    type="checkbox"
                    aria-label={`Select ${r.full_name}`}
                    checked={sel.includes(r.id)}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setSel((s) => (e.target.checked ? [...s, r.id] : s.filter((x) => x !== r.id)))}
                  />
                ),
              },
            ]}
          />
        )}
        {data && <Pager page={page} pageSize={25} total={data.total} onPage={(p) => set({ page: String(p) })} />}
      </Card>
      <BulkModal
        mode={bulk}
        ids={sel}
        onClose={() => setBulk(null)}
        onDone={(n) => {
          setBulk(null);
          setSel([]);
          flash(`Updated ${n} leads`);
          reload();
        }}
      />
      {node}
    </div>
  );
}

function BulkModal({ mode, ids, onClose, onDone }: { mode: string | null; ids: string[]; onClose: () => void; onDone: (n: number) => void }) {
  const { users } = useSession();
  const [owner, setOwner] = useState('');
  const [reason, setReason] = useState('');
  const [subject, setSubject] = useState('Follow up');
  const [due, setDue] = useState(new Date(Date.now() + 86400000).toISOString().slice(0, 10));
  const [err, setErr] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  async function go() {
    setBusy(true);
    setErr(null);
    try {
      const body: any = { ids, action: mode };
      if (mode === 'assign') Object.assign(body, { owner_id: owner || null, reason });
      if (mode === 'next_task') body.task = { subject, due_at: new Date(due + 'T11:00:00+05:30').toISOString() };
      const r = await api('/leads/bulk', { body });
      onDone(r.succeeded ?? ids.length);
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal open={!!mode} title={mode === 'assign' ? `Assign ${ids.length} leads` : `Add follow-up to ${ids.length} leads`} onClose={onClose}>
      <ErrorBox error={err} />
      <div className="space-y-3">
        {mode === 'assign' ? (
          <>
            <Field label="New owner">
              <Select value={owner} onChange={(e) => setOwner(e.target.value)} placeholder="Unassigned" options={users.filter((u: any) => u.is_sales && u.active).map((u: any) => ({ value: u.id, label: u.full_name }))} />
            </Field>
            <Field label="Reason">
              <Input value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
          </>
        ) : (
          <>
            <Field label="Subject">
              <Input value={subject} onChange={(e) => setSubject(e.target.value)} />
            </Field>
            <Field label="Due date">
              <Input type="date" value={due} onChange={(e) => setDue(e.target.value)} />
            </Field>
          </>
        )}
        <Button variant="primary" busy={busy} onClick={go}>
          Apply
        </Button>
      </div>
    </Modal>
  );
}

export default function Page() {
  return (
    <Suspense>
      <Leads />
    </Suspense>
  );
}
