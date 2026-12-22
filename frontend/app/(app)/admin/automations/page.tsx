'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/session';
import { ago, dt, label } from '@/lib/format';
import { Badge, Button, Card, ErrorBox, Input, Modal, PageHeader, Pager, Select, StatusBadge, Table, Tabs, useFlash } from '@/components/ui';
import { JsonEditor } from '@/components/json-editor';

const NEW_RULE = {
  name: 'New rule',
  description: '',
  trigger_event: 'lead.created',
  conditions: [{ field: 'lead.source_slug', op: 'eq', value: 'website' }],
  actions: [{ type: 'notify', to: 'owner', title: 'New website lead: {{lead.full_name}}', body: '{{lead.company_name}}' }],
  enabled: false,
  priority: 100,
};

export default function Automations() {
  const [tab, setTab] = useState('rules');
  const { flash, node } = useFlash();
  return (
    <div>
      <PageHeader
        title="Automations"
        subtitle="Rules run from the event outbox with retries and idempotency. New and AI-designed rules start disabled."
        actions={<Button onClick={() => api<any>('/automations/scan-now', { method: 'POST' }).then((r) => flash(`Scheduled scan: ${r.runs_started} run(s) started`))}>Run scheduled scan now</Button>}
      />
      <Tabs tabs={[{ key: 'rules', label: 'Rules' }, { key: 'runs', label: 'Run history' }, { key: 'jobs', label: 'Jobs' }, { key: 'outbox', label: 'Event outbox' }]} value={tab} onChange={setTab} />
      {tab === 'rules' && <Rules />}
      {tab === 'runs' && <Runs />}
      {tab === 'jobs' && <Queue path="/automations/jobs" kind="jobs" statuses={['queued', 'running', 'failed', 'dead', 'done']} />}
      {tab === 'outbox' && <Queue path="/automations/outbox" kind="outbox" statuses={['pending', 'failed', 'processed']} />}
      {node}
    </div>
  );
}

function Rules() {
  const { data, error, reload } = useApi<any[]>('/automations');
  const { data: meta } = useApi<any>('/automations/meta');
  const [edit, setEdit] = useState<any>(null);
  const [dry, setDry] = useState<any>(null);
  const [err, setErr] = useState<any>(null);
  const toggle = (r: any) => api(`/automations/${r.id}`, { method: 'PATCH', body: { enabled: !r.enabled } }).then(reload, setErr);
  const names = (xs: any[], k: string) => (xs ?? []).map((a) => (typeof a === 'string' ? a : a[k])).join(', ');
  return (
    <Card actions={<Button size="sm" onClick={() => setEdit({ ...NEW_RULE })}>+ Rule</Button>}>
      <ErrorBox error={error || err} />
      <Table
        rows={data ?? []}
        columns={[
          { key: 'key', header: 'Key', render: (r: any) => <code>{r.key}</code> },
          { key: 'name', header: 'Rule', render: (r: any) => <div><div className="font-medium">{r.name}</div><div className="text-xs text-gray-500">on {r.trigger_event}</div></div> },
          { key: 'runs_7d', header: 'Runs 7d', mobileHidden: true },
          { key: 'failures_7d', header: 'Failures 7d', mobileHidden: true, render: (r: any) => (r.failures_7d ? <Badge tone="red">{r.failures_7d}</Badge> : 0) },
          { key: 'last_run_at', header: 'Last run', mobileHidden: true, render: (r: any) => ago(r.last_run_at) },
          { key: 'enabled', header: 'Enabled', render: (r: any) => <input type="checkbox" aria-label={`Enable ${r.key}`} checked={r.enabled} onChange={() => toggle(r)} /> },
          {
            key: 'x',
            header: '',
            render: (r: any) => (
              <div className="flex gap-1">
                <Button size="sm" variant="ghost" onClick={() => setEdit(r)}>Edit</Button>
                <Button size="sm" variant="ghost" onClick={() => setDry({ rule: r, entity_type: r.trigger_event.split('.')[0] === 'deal' ? 'deal' : 'lead', entity_id: '' })}>Dry run</Button>
              </div>
            ),
          },
        ]}
      />
      {edit && (
        <Modal open wide title={edit.id ? `Edit ${edit.key}` : 'New rule'} onClose={() => setEdit(null)}>
          {meta && (
            <details className="mb-2 text-xs text-gray-600">
              <summary className="cursor-pointer">Reference: events, operators, actions</summary>
              <p><b>Events:</b> {meta.events.join(', ')}</p>
              <p><b>Operators:</b> {names(meta.condition_ops, 'op')}</p>
              <p><b>Actions:</b> {names(meta.action_types, 'type')}</p>
              <p><b>Notify targets:</b> {names(meta.notify_targets, 'key')}</p>
              <p><b>Scan selectors:</b> {names(meta.selectors, 'name')}</p>
            </details>
          )}
          <JsonEditor
            rows={20}
            value={pick(edit)}
            onSave={async (v) => {
              if (edit.id) await api(`/automations/${edit.id}`, { method: 'PATCH', body: v });
              else await api('/automations', { body: v });
              setEdit(null);
              reload();
            }}
          />
        </Modal>
      )}
      {dry && (
        <Modal open wide title={`Dry run ${dry.rule.key} (nothing is changed)`} onClose={() => setDry(null)}>
          <div className="space-y-3">
            {dry.rule.trigger_event !== 'schedule.scan' && (
              <div className="flex flex-wrap items-end gap-2">
                <Select aria-label="Record type" className="w-auto" value={dry.entity_type} onChange={(e) => setDry({ ...dry, entity_type: e.target.value })} options={['lead', 'deal', 'task'].map((v) => ({ value: v, label: label(v) }))} />
                <Input aria-label="Record id" className="w-80" placeholder="Record id (blank = latest matching event)" value={dry.entity_id} onChange={(e) => setDry({ ...dry, entity_id: e.target.value.trim() })} />
              </div>
            )}
            <Button
              variant="primary"
              onClick={() =>
                api(`/automations/${dry.rule.id}/dry-run`, { body: dry.entity_id ? { entity_type: dry.entity_type, entity_id: dry.entity_id } : {} }).then(
                  (result) => setDry({ ...dry, result, error: null }),
                  (error) => setDry({ ...dry, error, result: null }),
                )
              }
            >
              Run dry run
            </Button>
            <ErrorBox error={dry.error} />
            {dry.result && <pre className="max-h-[50vh] overflow-auto rounded bg-gray-50 p-2 text-xs">{JSON.stringify(dry.result, null, 2)}</pre>}
          </div>
        </Modal>
      )}
    </Card>
  );
}

function pick(r: any) {
  const { name, description, trigger_event, selector, conditions, actions, enabled, priority } = r;
  return { name, description, trigger_event, ...(selector ? { selector } : {}), conditions, actions, enabled, priority };
}

function Runs() {
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState('');
  const { data, reload } = useApi<any>('/automations/runs', { page, page_size: 50, status: status || undefined });
  const [open, setOpen] = useState<any>(null);
  return (
    <Card>
      <Select className="mb-3 w-auto" aria-label="Status" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }} placeholder="All statuses" options={['succeeded', 'failed', 'dead', 'skipped', 'running'].map((s) => ({ value: s, label: label(s) }))} />
      <Table
        rows={data?.items ?? []}
        onRowClick={setOpen}
        columns={[
          { key: 'started_at', header: 'Started', render: (r: any) => dt(r.started_at) },
          { key: 'rule_key', header: 'Rule', render: (r: any) => <span><code>{r.rule_key}</code> {r.rule_name}</span> },
          { key: 'entity_type', header: 'Record', mobileHidden: true, render: (r: any) => r.entity_type ?? '—' },
          { key: 'attempt', header: 'Attempt', mobileHidden: true },
          { key: 'status', header: 'Status', render: (r: any) => <StatusBadge value={r.status} /> },
          {
            key: 'x',
            header: '',
            render: (r: any) =>
              ['failed', 'dead'].includes(r.status) && (
                <Button size="sm" variant="ghost" onClick={(e) => { e.stopPropagation(); api(`/automations/runs/${r.id}/replay`, { method: 'POST' }).then(reload); }}>
                  Replay
                </Button>
              ),
          },
        ]}
      />
      {data && <Pager page={page} pageSize={50} total={data.total} onPage={setPage} />}
      {open && (
        <Modal open wide title={`Run ${open.rule_key}`} onClose={() => setOpen(null)}>
          <pre className="max-h-[60vh] overflow-auto rounded bg-gray-50 p-2 text-xs">{JSON.stringify(open, null, 2)}</pre>
        </Modal>
      )}
    </Card>
  );
}

function Queue({ path, kind, statuses }: { path: string; kind: 'jobs' | 'outbox'; statuses: string[] }) {
  const [status, setStatus] = useState('');
  const { data, reload } = useApi<any[]>(path, { status: status || undefined });
  return (
    <Card>
      <Select className="mb-3 w-auto" aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} placeholder="Needs attention" options={statuses.map((s) => ({ value: s, label: label(s) }))} />
      <Table
        rows={data ?? []}
        empty="Nothing queued or failing"
        columns={[
          { key: 'created_at', header: 'Created', render: (r: any) => dt(r.created_at) },
          { key: 'name', header: kind === 'jobs' ? 'Job' : 'Event', render: (r: any) => r.name ?? r.event_type },
          { key: 'status', header: 'Status', render: (r: any) => <StatusBadge value={r.status} /> },
          { key: 'attempts', header: 'Attempts', render: (r: any) => (kind === 'jobs' ? `${r.attempts}/${r.max_attempts}` : r.retry_count) },
          { key: 'last_error', header: 'Last error', render: (r: any) => <span className="text-xs text-red-700">{r.last_error}</span> },
          { key: 'x', header: '', render: (r: any) => ['failed', 'dead'].includes(r.status) && <Button size="sm" variant="ghost" onClick={() => api(`${path}/${r.id}/replay`, { method: 'POST' }).then(reload)}>Retry</Button> },
        ]}
      />
    </Card>
  );
}
