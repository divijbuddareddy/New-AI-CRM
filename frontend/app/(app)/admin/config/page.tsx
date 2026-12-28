'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useApi, useSession } from '@/lib/session';
import { label } from '@/lib/format';
import { Badge, Button, Card, ErrorBox, Field, Input, Modal, PageHeader, Select, Spinner, Table, Tabs, Textarea, useFlash } from '@/components/ui';
import { JsonEditor } from '@/components/json-editor';
import { MeetingReminderSettings, ReminderSettings } from '@/components/sales';

const TAXA: Array<[string, string, string]> = [
  ['service-categories', 'service_categories', 'Service categories'],
  ['lead-sources', 'lead_sources', 'Lead sources'],
  ['campaigns', 'campaigns', 'Campaigns'],
  ['tags', 'tags', 'Tags'],
];

export default function Config() {
  const [tab, setTab] = useState('taxonomy');
  return (
    <div>
      <PageHeader title="Configuration" subtitle="Changes are audited and take effect immediately. Values in use are deactivated, never deleted." />
      <Tabs tabs={[{ key: 'taxonomy', label: 'Services & sources' }, { key: 'lookups', label: 'Picklists' }, { key: 'stages', label: 'Pipeline stages' }, { key: 'templates', label: 'Message templates' }, { key: 'ai', label: 'AI' }, { key: 'settings', label: 'SLAs & policies' }]} value={tab} onChange={setTab} />
      {tab === 'taxonomy' && <Taxonomies />}
      {tab === 'lookups' && <Lookups />}
      {tab === 'stages' && <Stages />}
      {tab === 'templates' && <Templates />}
      {tab === 'ai' && <AiSettings />}
      {tab === 'settings' && <Settings />}
    </div>
  );
}

function Taxonomies() {
  const { boot, reload } = useSession();
  const [err, setErr] = useState<any>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  if (!boot) return <Spinner />;
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <ErrorBox error={err} />
      {TAXA.map(([kind, key, title]) => (
        <Card key={kind} title={title}>
          <ul className="mb-3 space-y-1">
            {(boot as any)[key].map((t: any) => (
              <li key={t.id} className="flex items-center justify-between gap-2">
                <span className={t.active === false ? 'text-gray-400 line-through' : ''}>{t.name}</span>
                {t.active !== undefined && (
                  <Button size="sm" variant="ghost" onClick={() => api(`/config/taxonomy/${kind}/${t.id}`, { method: 'PATCH', body: { active: !t.active } }).then(reload, setErr)}>
                    {t.active ? 'Deactivate' : 'Activate'}
                  </Button>
                )}
              </li>
            ))}
          </ul>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              api(`/config/taxonomy/${kind}`, { body: { name: names[kind] } }).then(() => { setNames({ ...names, [kind]: '' }); reload(); }, setErr);
            }}
          >
            <Input aria-label={`New ${title}`} placeholder="Add new…" value={names[kind] ?? ''} onChange={(e) => setNames({ ...names, [kind]: e.target.value })} required />
            <Button type="submit">Add</Button>
          </form>
        </Card>
      ))}
    </div>
  );
}

function Lookups() {
  const { boot, reload } = useSession();
  const [err, setErr] = useState<any>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  if (!boot) return <Spinner />;
  return (
    <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
      <ErrorBox error={err} />
      {Object.entries(boot.lookups as Record<string, any[]>).map(([kind, items]) => (
        <Card key={kind} title={label(kind)}>
          <ul className="mb-3 space-y-1">
            {items.map((t) => (
              <li key={t.id} className="flex items-center justify-between gap-2">
                <span className={!t.active ? 'text-gray-400 line-through' : ''}>{t.name}</span>
                <Button size="sm" variant="ghost" onClick={() => api(`/config/lookups/${kind}/${t.id}`, { method: 'PATCH', body: { active: !t.active } }).then(reload, setErr)}>
                  {t.active ? 'Deactivate' : 'Activate'}
                </Button>
              </li>
            ))}
          </ul>
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); api(`/config/lookups/${kind}`, { body: { name: names[kind] } }).then(() => { setNames({ ...names, [kind]: '' }); reload(); }, setErr); }}>
            <Input aria-label={`New ${label(kind)}`} placeholder="Add new…" value={names[kind] ?? ''} onChange={(e) => setNames({ ...names, [kind]: e.target.value })} required />
            <Button type="submit">Add</Button>
          </form>
        </Card>
      ))}
    </div>
  );
}

function Stages() {
  const { boot, reload } = useSession();
  const [edit, setEdit] = useState<any>(null);
  const [err, setErr] = useState<any>(null);
  if (!boot) return <Spinner />;
  const pipeline = boot.pipelines[0];
  const stages = boot.deal_stages.filter((s: any) => s.pipeline_id === pipeline?.id);
  const save = async () => {
    setErr(null);
    const body = { name: edit.name, sort: Number(edit.sort), probability: Number(edit.probability), entry_requirements: edit.entry_requirements ?? [] };
    try {
      if (edit.id) await api(`/config/stages/${edit.id}`, { method: 'PATCH', body: { ...body, active: edit.active } });
      else await api('/config/stages', { body: { ...body, pipeline_id: pipeline.id } });
      setEdit(null);
      reload();
    } catch (x) {
      setErr(x);
    }
  };
  return (
    <Card title={pipeline?.name} actions={<Button size="sm" onClick={() => setEdit({ name: '', sort: (stages.at(-1)?.sort ?? 0) + 10, probability: 50, entry_requirements: [], active: true })}>+ Stage</Button>}>
      <Table
        rows={stages}
        onRowClick={(s: any) => !s.is_won && !s.is_lost && setEdit({ ...s })}
        columns={[
          { key: 'sort', header: '#' },
          { key: 'name', header: 'Stage', render: (s: any) => <span className={!s.active ? 'text-gray-400 line-through' : ''}>{s.name}</span> },
          { key: 'probability', header: 'Probability', render: (s: any) => `${s.probability}%` },
          { key: 'entry_requirements', header: 'Required to enter', render: (s: any) => (s.entry_requirements ?? []).map((r: string) => <Badge key={r}>{label(r)}</Badge>) },
          { key: 'kind', header: '', render: (s: any) => (s.is_won ? <Badge tone="green">Won</Badge> : s.is_lost ? <Badge tone="red">Lost</Badge> : null) },
        ]}
      />
      {edit && (
        <Modal open title={edit.id ? 'Edit stage' : 'New stage'} onClose={() => setEdit(null)}>
          <div className="space-y-3">
            <ErrorBox error={err} />
            <Field label="Name"><Input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Order"><Input type="number" value={edit.sort} onChange={(e) => setEdit({ ...edit, sort: e.target.value })} /></Field>
              <Field label="Probability %"><Input type="number" min={0} max={100} value={edit.probability} onChange={(e) => setEdit({ ...edit, probability: e.target.value })} /></Field>
            </div>
            <fieldset>
              <legend className="mb-1 text-sm font-medium">Required before a deal can enter this stage</legend>
              {boot.stage_requirements.map((r: string) => (
                <label key={r} className="flex items-center gap-2">
                  <input type="checkbox" checked={edit.entry_requirements?.includes(r)} onChange={(e) => setEdit({ ...edit, entry_requirements: e.target.checked ? [...(edit.entry_requirements ?? []), r] : edit.entry_requirements.filter((x: string) => x !== r) })} />
                  {label(r)}
                </label>
              ))}
            </fieldset>
            {edit.id && (
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={edit.active} onChange={(e) => setEdit({ ...edit, active: e.target.checked })} /> Active
              </label>
            )}
            <Button variant="primary" onClick={save}>Save</Button>
          </div>
        </Modal>
      )}
    </Card>
  );
}

function Templates() {
  const { boot, reload } = useSession();
  const [edit, setEdit] = useState<any>(null);
  const [err, setErr] = useState<any>(null);
  if (!boot) return <Spinner />;
  const save = async () => {
    setErr(null);
    try {
      if (edit.id) await api(`/config/templates/${edit.id}`, { method: 'PATCH', body: { name: edit.name, subject: edit.subject || null, body: edit.body, approved: edit.approved } });
      else await api('/config/templates', { body: { channel: edit.channel, name: edit.name, subject: edit.subject || null, body: edit.body } });
      setEdit(null);
      reload();
    } catch (x) {
      setErr(x);
    }
  };
  return (
    <Card actions={<Button size="sm" onClick={() => setEdit({ channel: 'email', name: '', subject: '', body: '', approved: false })}>+ Template</Button>}>
      <p className="mb-2 text-xs text-gray-500">Placeholders: {'{{lead.full_name}}'}, {'{{lead.company_name}}'}, {'{{owner.full_name}}'}, {'{{deal.title}}'}. WhatsApp templates must also be approved in WhatsApp Business.</p>
      <Table
        rows={boot.message_templates}
        onRowClick={(t: any) => setEdit({ ...t })}
        columns={[
          { key: 'channel', header: 'Channel', render: (t: any) => label(t.channel) },
          { key: 'name', header: 'Name' },
          { key: 'approved', header: 'Approved', render: (t: any) => (t.approved ? <Badge tone="green">Approved</Badge> : <Badge tone="amber">Draft</Badge>) },
        ]}
      />
      {edit && (
        <Modal open wide title={edit.id ? 'Edit template' : 'New template'} onClose={() => setEdit(null)}>
          <div className="space-y-3">
            <ErrorBox error={err} />
            {!edit.id && <Field label="Channel"><Select value={edit.channel} onChange={(e) => setEdit({ ...edit, channel: e.target.value })} options={['email', 'whatsapp', 'sms'].map((c) => ({ value: c, label: label(c) }))} /></Field>}
            <Field label="Name"><Input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></Field>
            {edit.channel === 'email' && <Field label="Subject"><Input value={edit.subject ?? ''} onChange={(e) => setEdit({ ...edit, subject: e.target.value })} /></Field>}
            <Field label="Body"><Textarea rows={8} value={edit.body} onChange={(e) => setEdit({ ...edit, body: e.target.value })} /></Field>
            {edit.id && (
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={!!edit.approved} onChange={(e) => setEdit({ ...edit, approved: e.target.checked })} /> Approved for use
              </label>
            )}
            <Button variant="primary" onClick={save}>Save</Button>
          </div>
        </Modal>
      )}
    </Card>
  );
}

function AiSettings() {
  const { data: all, error, reload } = useApi<any>('/config/settings');
  const data = all?.ai;
  const { reload: reloadSession } = useSession();
  const { flash, node } = useFlash();
  const [err, setErr] = useState<any>(null);
  if (!data) return <ErrorBox error={error} />;
  const save = (patch: any) =>
    api('/config/settings/ai', { method: 'PUT', body: { value: { ...data, ...patch } } }).then(() => { flash('AI settings saved'); reload(); reloadSession(); }, setErr);
  return (
    <div className="max-w-2xl space-y-4">
      <ErrorBox error={err} />
      <Card title="AI assistant">
        <div className="space-y-3">
          <label className="flex items-center gap-2 font-medium">
            <input type="checkbox" checked={data.enabled} onChange={(e) => save({ enabled: e.target.checked })} /> Enable AI features
          </label>
          <Field label="Provider" hint="“mock” runs locally with deterministic answers — use it to try the workflow. “anthropic” uses Claude and needs ANTHROPIC_API_KEY (or `ant auth login`) on the server.">
            <Select value={data.provider} onChange={(e) => save({ provider: e.target.value })} options={[{ value: 'mock', label: 'Built-in mock (no data leaves the server)' }, { value: 'anthropic', label: 'Anthropic Claude' }]} />
          </Field>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={data.allow_external_providers} onChange={(e) => save({ allow_external_providers: e.target.checked })} /> Allow sending CRM data to an external AI provider
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={data.redact_pii} onChange={(e) => save({ redact_pii: e.target.checked })} /> Mask emails and phone numbers before sending
          </label>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Model"><Input defaultValue={data.model} onBlur={(e) => e.target.value !== data.model && save({ model: e.target.value })} /></Field>
            <Field label="Effort"><Select value={data.effort} onChange={(e) => save({ effort: e.target.value })} options={['low', 'medium', 'high', 'xhigh'].map((v) => ({ value: v, label: label(v) }))} /></Field>
          </div>
        </div>
      </Card>
      <Card title="Features">
        <div className="grid grid-cols-2 gap-1">
          {Object.entries(data.features ?? {}).map(([k, v]) => (
            <label key={k} className="flex items-center gap-2">
              <input type="checkbox" checked={!!v} onChange={(e) => save({ features: { ...data.features, [k]: e.target.checked } })} /> {label(k)}
            </label>
          ))}
        </div>
      </Card>
      {node}
    </div>
  );
}

const SETTING_KEYS = ['signup', 'sla', 'assignment', 'working_hours', 'qualification_required_fields', 'win_policy', 'digest', 'company', 'communication'];
function Settings() {
  const { data, error, reload } = useApi<any>('/config/settings');
  const { reload: reloadSession } = useSession();
  const { flash, node } = useFlash();
  if (!data) return <ErrorBox error={error} />;
  const value = (k: string) => (Array.isArray(data) ? data.find((s: any) => s.key === k)?.value : data[k]);
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <ReminderSettings value={value('payment_reminders')} onSaved={reload} />
      <MeetingReminderSettings value={value('meeting_reminders')} onSaved={reload} />
      {SETTING_KEYS.map((k) => (
        <Card key={k} title={label(k)}>
          <JsonEditor
            rows={8}
            value={value(k)}
            onSave={async (v) => {
              await api(`/config/settings/${k}`, { method: 'PUT', body: { value: v } });
              flash(`${label(k)} saved`);
              reload();
              reloadSession();
            }}
          />
        </Card>
      ))}
      {node}
    </div>
  );
}
