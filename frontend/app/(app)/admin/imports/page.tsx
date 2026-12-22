'use client';
import { useState } from 'react';
import { api, download } from '@/lib/api';
import { useApi } from '@/lib/session';
import { dt, label } from '@/lib/format';
import { Badge, Button, Card, ErrorBox, PageHeader, Select, Table } from '@/components/ui';

export default function Imports() {
  const { data: fields } = useApi<any>('/imports/fields');
  const { data: history, reload } = useApi<any>('/imports');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<any>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [opts, setOpts] = useState({ include_duplicates: false, run_automations: false });
  const [result, setResult] = useState<any>(null);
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
    }
  };
  const doPreview = (m?: Record<string, string>) =>
    run(async () => {
      const fd = new FormData();
      fd.append('file', file!);
      if (m) fd.append('mapping', JSON.stringify(m));
      const p: any = await api('/imports/leads/preview', { form: fd });
      setPreview(p);
      setMapping(p.mapping);
      setResult(null);
    });
  const fieldList: any[] = Array.isArray(fields) ? fields : fields?.fields ?? [];
  const items: any[] = Array.isArray(history) ? history : history?.items ?? [];
  return (
    <div className="space-y-4">
      <PageHeader title="Import leads from CSV" actions={<Button onClick={() => download('/imports/template.csv', {}, 'lead-import-template.csv')}>Download template</Button>} />
      <ErrorBox error={err} />
      <Card title="1. Upload">
        <div className="flex flex-wrap items-center gap-2">
          <input type="file" accept=".csv,text/csv" aria-label="CSV file" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          <Button variant="primary" disabled={!file} busy={busy} onClick={() => doPreview()}>Validate</Button>
        </div>
        <p className="mt-2 text-xs text-gray-500">Nothing is saved until you commit. Duplicates are checked against existing leads and within the file.</p>
      </Card>
      {preview && (
        <>
          <Card title="2. Map columns">
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {preview.headers.map((h: string) => (
                <label key={h} className="flex items-center gap-2">
                  <span className="w-1/2 truncate" title={h}>{h}</span>
                  <Select
                    aria-label={`Map ${h}`}
                    value={mapping[h] ?? ''}
                    onChange={(e) => setMapping({ ...mapping, [h]: e.target.value })}
                    placeholder="(skip)"
                    options={fieldList.map((f: any) => ({ value: f.key ?? f, label: f.label ?? label(f.key ?? f) }))}
                  />
                </label>
              ))}
            </div>
            <Button className="mt-3" busy={busy} onClick={() => doPreview(mapping)}>Re-validate with this mapping</Button>
          </Card>
          <Card title="3. Review and import">
            <div className="mb-3 flex flex-wrap gap-2">
              <Badge>{preview.total_rows} rows</Badge>
              <Badge tone="green">{preview.valid_rows} valid</Badge>
              {preview.error_rows > 0 && <Badge tone="red">{preview.error_rows} with errors</Badge>}
              {preview.duplicate_rows > 0 && <Badge tone="amber">{preview.duplicate_rows} possible duplicates</Badge>}
              {preview.error_rows > 0 && <Button size="sm" variant="ghost" onClick={() => download(`/imports/${preview.import_id}/errors.csv`, {}, 'import-errors.csv')}>Download error report</Button>}
            </div>
            {preview.errors?.length > 0 && (
              <Table rows={preview.errors.slice(0, 50)} columns={[{ key: 'row', header: 'Row' }, { key: 'field', header: 'Field' }, { key: 'error', header: 'Problem', render: (e: any) => e.error ?? e.message }]} />
            )}
            <div className="mt-3 space-y-1">
              <label className="flex items-center gap-2"><input type="checkbox" checked={opts.include_duplicates} onChange={(e) => setOpts({ ...opts, include_duplicates: e.target.checked })} /> Also import rows flagged as possible duplicates (marked for review)</label>
              <label className="flex items-center gap-2"><input type="checkbox" checked={opts.run_automations} onChange={(e) => setOpts({ ...opts, run_automations: e.target.checked })} /> Run automations (assignment, first-contact tasks, notifications)</label>
            </div>
            <Button className="mt-3" variant="primary" busy={busy} disabled={!preview.valid_rows} onClick={() => run(async () => { setResult(await api(`/imports/${preview.import_id}/commit`, { body: opts })); setPreview(null); reload(); })}>
              Import {preview.valid_rows} leads
            </Button>
          </Card>
        </>
      )}
      {result && (
        <Card title="Import complete">
          <pre className="text-xs">{JSON.stringify(result, null, 2)}</pre>
        </Card>
      )}
      <Card title="Import history">
        <Table
          rows={items}
          columns={[
            { key: 'created_at', header: 'When', render: (i: any) => dt(i.created_at) },
            { key: 'filename', header: 'File', render: (i: any) => i.filename ?? i.file_name ?? '—' },
            { key: 'status', header: 'Status', render: (i: any) => <Badge>{i.status}</Badge> },
            { key: 'total_rows', header: 'Rows', render: (i: any) => `${i.ok_rows ?? 0} imported / ${i.total_rows ?? 0}${i.error_rows ? ` · ${i.error_rows} errors` : ''}` },
            {
              key: 'x',
              header: '',
              render: (i: any) =>
                i.status === 'committed' && (
                  <Button size="sm" variant="ghost" onClick={() => confirm('Archive the leads created by this import and cancel their open tasks? Leads that already have logged activity are kept.') && api(`/imports/${i.id}/rollback`, { method: 'POST' }).then(reload, setErr)}>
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
