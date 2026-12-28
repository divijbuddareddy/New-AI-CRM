'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/session';
import { ago, dt, label } from '@/lib/format';
import { Badge, Button, Card, ErrorBox, Field, Input, Modal, PageHeader, Select, Table, Textarea, useFlash } from '@/components/ui';

const HELP: Record<string, string> = {
  console: 'Development only: messages are logged, not sent.',
  http_webhook: 'Posts each message to your relay URL (config.url) with an HMAC signature.',
  sendgrid: 'SendGrid. Secret = API key. Config: {"from_email": "sales@yourdomain.com", "from_name": "Your Company"}. The sender must be verified in SendGrid.',
  resend: 'Resend. Secret = API key. Config: {"from_email": "sales@yourdomain.com", "from_name": "Your Company", "test_recipient": "you@yourdomain.com"}. The domain must be verified in Resend. Press Test to send a test email.',
  meta_whatsapp: 'WhatsApp Cloud API. Config: {"phone_number_id": "...", "verify_token": "any-string-you-choose"}. Secret: either the access token, or JSON {"access_token": "...", "app_secret": "..."} so incoming messages can be verified. Add "leads_only_interested": true to the configuration to create leads only when someone taps Interested.',
  signed_webhook: 'Sends CRM events to config.url, signed with the secret (X-CRM-Signature).',
  web_form: 'Public form / landing-page intake. Use an API key with the lead.intake scope.',
  ics_feed: 'Per-user read-only calendar feed of tasks and meetings.',
  salesblink: 'SalesBlink. Secret = API key (with activity.read scope). Email campaign numbers are pulled every hour; press Test to pull them now. Config: {"import_leads": true} also adds everyone emailed as a lead.',
  raisedhand: 'Raised Hand (LinkedIn leads). Secret = API key from Raised Hand → Integrations → API. No configuration needed. New leads are added every hour; press Test to fetch now.',
  sandbox: 'Accounting sandbox: generates sample invoices and payments marked unverified, to test reconciliation.',
};

export default function Integrations() {
  const { data, error, reload } = useApi<any[]>('/integrations');
  const { data: cat } = useApi<Record<string, string[]>>('/integrations/catalogue');
  const [form, setForm] = useState<any>(null);
  const [detail, setDetail] = useState<any>(null);
  const [err, setErr] = useState<any>(null);
  const { flash, node } = useFlash();
  const save = async () => {
    setErr(null);
    try {
      let config: any;
      try {
        config = JSON.parse(form.config || '{}');
      } catch {
        throw new Error('Configuration must be valid JSON');
      }
      const body: any = { kind: form.kind, provider: form.provider, name: form.name, status: form.status ?? 'active', config };
      if (form.secret) body.secret = form.secret;
      if (form.id) await api(`/integrations/${form.id}`, { method: 'PATCH', body });
      else await api('/integrations', { body });
      setForm(null);
      reload();
    } catch (x) {
      setErr(x);
    }
  };
  return (
    <div>
      <PageHeader
        title="Integrations"
        subtitle="Secrets are encrypted at rest and never shown again after saving."
        actions={<Button variant="primary" onClick={() => setForm({ kind: 'email', provider: 'console', name: '', config: '{}' })}>+ Connection</Button>}
      />
      <Card>
        <ErrorBox error={error || (!form && err)} />
        <Table
          rows={data ?? []}
          empty="No connections yet. Without them, messages are only logged and revenue figures show as unverified."
          columns={[
            { key: 'name', header: 'Name', render: (c: any) => <button className="font-medium text-brand-700 hover:underline" onClick={() => setDetail(c)}>{c.name}</button> },
            { key: 'kind', header: 'Type', render: (c: any) => label(c.kind) },
            { key: 'provider', header: 'Provider', render: (c: any) => label(c.provider) },
            { key: 'status', header: 'Status', render: (c: any) => <div className="flex gap-1"><Badge tone={c.status === 'active' ? 'green' : 'gray'}>{c.status}</Badge>{c.last_error && <Badge tone="red">error</Badge>}</div> },
            { key: 'last_sync_at', header: 'Last sync', mobileHidden: true, render: (c: any) => ago(c.last_sync_at) },
            {
              key: 'x',
              header: '',
              render: (c: any) => (
                <div className="flex flex-wrap gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setForm({ ...c, config: JSON.stringify(c.config ?? {}, null, 2), secret: '' })}>Edit</Button>
                  <Button size="sm" variant="ghost" onClick={() => api<any>(`/integrations/${c.id}/test`, { method: 'POST' }).then((r) => flash(r?.ok === false ? `Test failed: ${r.error ?? ''}` : 'Connection OK'), setErr)}>Test</Button>
                  {c.kind === 'accounting' && <Button size="sm" variant="ghost" onClick={() => api(`/integrations/${c.id}/reconcile-revenue`, { method: 'POST' }).then(() => flash('Sync queued'), setErr)}>Sync now</Button>}
                </div>
              ),
            },
          ]}
        />
      </Card>
      {form && cat && (
        <Modal open wide title={form.id ? 'Edit connection' : 'New connection'} onClose={() => setForm(null)}>
          <div className="space-y-3">
            <ErrorBox error={err} />
            <div className="grid grid-cols-2 gap-2">
              <Field label="Type"><Select disabled={!!form.id} value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value, provider: cat[e.target.value][0] })} options={Object.keys(cat).map((k) => ({ value: k, label: label(k) }))} /></Field>
              <Field label="Provider"><Select disabled={!!form.id} value={form.provider} onChange={(e) => setForm({ ...form, provider: e.target.value })} options={(cat[form.kind] ?? []).map((p) => ({ value: p, label: label(p) }))} /></Field>
            </div>
            {HELP[form.provider] && <p className="text-xs text-gray-600">{HELP[form.provider]}</p>}
            <Field label="Name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></Field>
            <Field label="Configuration (JSON)"><Textarea rows={5} className="font-mono text-xs" value={form.config} onChange={(e) => setForm({ ...form, config: e.target.value })} /></Field>
            <Field label={form.secret_set ? 'Secret (leave blank to keep the saved one)' : 'Secret / API key'}><Input type="password" autoComplete="off" value={form.secret ?? ''} onChange={(e) => setForm({ ...form, secret: e.target.value })} /></Field>
            {form.id && (
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={form.status === 'active'} onChange={(e) => setForm({ ...form, status: e.target.checked ? 'active' : 'disabled' })} /> Active
              </label>
            )}
            <Button variant="primary" onClick={save}>Save</Button>
          </div>
        </Modal>
      )}
      {detail && <Detail c={detail} onClose={() => setDetail(null)} />}
      {node}
    </div>
  );
}

function Detail({ c, onClose }: { c: any; onClose: () => void }) {
  const { data: out } = useApi<any[]>(`/integrations/${c.id}/deliveries`);
  const { data: inb } = useApi<any[]>(`/integrations/${c.id}/inbound-events`);
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return (
    <Modal open wide title={c.name} onClose={onClose}>
      <div className="space-y-4">
        <p className="text-xs">
          Inbound webhook URL: <code className="break-all">{origin}/api/v1/webhooks/{c.provider}</code>
        </p>
        {c.last_error && <p className="text-xs text-red-700">Last error: {c.last_error}</p>}
        <div>
          <h3 className="mb-1 font-medium">Outbound deliveries</h3>
          <Table rows={out ?? []} empty="None" columns={[{ key: 'created_at', header: 'When', render: (d: any) => dt(d.created_at) }, { key: 'event_type', header: 'Event' }, { key: 'status', header: 'Status' }, { key: 'attempts', header: 'Attempts' }, { key: 'response_status', header: 'HTTP' }]} />
        </div>
        <div>
          <h3 className="mb-1 font-medium">Inbound events</h3>
          <Table rows={inb ?? []} empty="None" columns={[{ key: 'received_at', header: 'When', render: (d: any) => dt(d.received_at) }, { key: 'external_event_id', header: 'Event id' }, { key: 'signature_valid', header: 'Signature', render: (d: any) => (d.signature_valid ? '✓ valid' : '✗ invalid') }, { key: 'status', header: 'Status' }, { key: 'error', header: 'Error' }]} />
        </div>
      </div>
    </Modal>
  );
}
