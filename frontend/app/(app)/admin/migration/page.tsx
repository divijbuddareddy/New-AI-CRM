'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/session';
import { dt, label } from '@/lib/format';
import { Badge, Button, Card, ErrorBox, PageHeader, Select, Table } from '@/components/ui';

export default function Migration() {
  const { data: folders, reload: reloadFolders } = useApi<any>('/admin/migration/folders');
  const { data: batches, reload } = useApi<any[]>('/admin/migration/batches');
  const [folder, setFolder] = useState('');
  const [report, setReport] = useState<any>(null);
  const [load, setLoad] = useState<any>(null);
  const [approve, setApprove] = useState(false);
  const [err, setErr] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<any>) => {
    setErr(null);
    setBusy(true);
    try {
      await fn();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
      reload();
    }
  };
  const list: any[] = folders?.folders ?? [];
  return (
    <div className="space-y-4">
      <PageHeader title="Legacy CRM migration" subtitle="One-time import of the Frappe CRM export. Loads are idempotent and every batch can be rolled back." />
      <ErrorBox error={err} />
      <Card title="1. Choose the export folder">
        <p className="mb-2 text-gray-600">
          Copy the Frappe CSV export (leads, deals, contacts, organizations, tasks, notes) into a folder under <code>{folders?.root ?? 'LEGACY_IMPORT_DIR'}</code> on the server, with an optional <code>mapping.json</code> for statuses and owners.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Select className="w-auto" aria-label="Folder" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder={list.length ? 'Select folder' : 'No folders found'} options={list.map((f: any) => ({ value: f.name ?? f, label: f.name ?? f }))} />
          <Button busy={busy} onClick={() => run(async () => { const r: any = await api('/admin/migration/sample', { method: 'POST' }); await reloadFolders(); setFolder(r.folder); })}>Create sample export</Button>
          <Button variant="primary" disabled={!folder} busy={busy} onClick={() => run(async () => { const r: any = await api('/admin/migration/profile', { body: { folder } }); setReport(r.report); setLoad(null); })}>Profile (dry run)</Button>
        </div>
      </Card>
      {report && (
        <Card title="2. Data-quality report">
          <div className="mb-3">{report.ready_to_load ? <Badge tone="green">Ready to load</Badge> : <Badge tone="red">Blocked</Badge>}</div>
          {report.blockers.length > 0 && (
            <ul className="mb-3 list-disc pl-5 text-red-800">
              {report.blockers.map((b: string) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          )}
          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <h3 className="mb-1 font-medium">Files</h3>
              <Table
                rows={Object.entries(report.files).map(([k, v]: any) => ({ id: k, kind: k, rows: v.rows, missing: v.missing_columns?.join(', ') || '—', found: v.path ? '✓' : '✗ not found' }))}
                columns={[{ key: 'kind', header: 'File' }, { key: 'found', header: 'Found' }, { key: 'rows', header: 'Rows' }, { key: 'missing', header: 'Missing columns' }]}
              />
            </div>
            <div>
              <h3 className="mb-1 font-medium">Data quality</h3>
              <ul className="space-y-0.5">
                {Object.entries(report.data_quality).map(([k, v]: any) => (
                  <li key={k} className="flex justify-between"><span>{label(k)}</span><span className="tabular font-medium">{v}</span></li>
                ))}
                <li className="flex justify-between"><span>Already migrated</span><span className="tabular font-medium">{report.already_migrated}</span></li>
              </ul>
            </div>
            <div>
              <h3 className="mb-1 font-medium">Lead status mapping</h3>
              <ul>
                {Object.entries(report.lead_statuses).map(([k, v]: any) => (
                  <li key={k}>{k} ({v.count}) → <b>{v.maps_to ?? <span className="text-red-700">unmapped</span>}</b></li>
                ))}
              </ul>
            </div>
            <div>
              <h3 className="mb-1 font-medium">Deal status mapping</h3>
              <ul>
                {Object.entries(report.deal_statuses).map(([k, v]: any) => (
                  <li key={k}>{k} ({v.count}) → <b>{v.maps_to ?? <span className="text-red-700">unmapped</span>}</b></li>
                ))}
              </ul>
              {report.unmapped_owners?.length > 0 && <p className="mt-2 text-amber-800">Owners not matched to CRM users (records load unassigned): {report.unmapped_owners.join(', ')}</p>}
            </div>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2"><input type="checkbox" checked={approve} onChange={(e) => setApprove(e.target.checked)} /> Approve loading unmapped statuses with the default status</label>
            <Button variant="primary" busy={busy} onClick={() => confirm('Load this export into the CRM? It can be rolled back as a batch.') && run(async () => setLoad(await api('/admin/migration/load', { body: { folder, approve_unmapped: approve } })))}>
              Load into CRM
            </Button>
          </div>
        </Card>
      )}
      {load && (
        <Card title="3. Load result">
          <p className="mb-2"><Badge tone={load.status === 'completed' ? 'green' : 'amber'}>{load.status}</Badge> batch <code>{load.batch_id}</code></p>
          <Table rows={Object.entries(load.stats ?? {}).map(([k, v]: any) => ({ id: k, kind: k, ...v }))} columns={[{ key: 'kind', header: 'Type' }, { key: 'created', header: 'Created' }, { key: 'skipped', header: 'Already migrated' }, { key: 'failed', header: 'Failed' }]} />
          {load.errors?.length > 0 && <pre className="mt-2 max-h-60 overflow-auto rounded bg-red-50 p-2 text-xs">{load.errors.map((e: any) => `${e.doctype} ${e.legacy_id}: ${e.error}`).join('\n')}</pre>}
        </Card>
      )}
      <Card title="Batches">
        <Table
          rows={batches ?? []}
          columns={[
            { key: 'started_at', header: 'Started', render: (b: any) => dt(b.started_at) },
            { key: 'mode', header: 'Mode', render: (b: any) => label(b.mode) },
            { key: 'status', header: 'Status', render: (b: any) => <Badge>{b.status}</Badge> },
            { key: 'mapped_records', header: 'Records' },
            {
              key: 'x',
              header: '',
              render: (b: any) =>
                b.mode === 'load' && b.status !== 'rolled_back' && (
                  <Button size="sm" variant="danger" onClick={() => confirm('Remove all records created by this batch?') && run(() => api(`/admin/migration/batches/${b.id}/rollback`, { method: 'POST' }))}>
                    Roll back
                  </Button>
                ),
            },
          ]}
        />
      </Card>
    </div>
  );
}
