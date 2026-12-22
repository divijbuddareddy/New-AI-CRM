'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { api, ApiError } from '@/lib/api';
import { useApi, useSession } from '@/lib/session';
import { dt, inr, label } from '@/lib/format';
import { Badge, Button, Card, ErrorBox, Field, Input, KV, LinkButton, Modal, PageHeader, Pager, Select, Spinner, StatusBadge, Table } from './ui';
import { Timeline } from './activity';

type Kind = 'contacts' | 'organizations';
const isC = (k: Kind) => k === 'contacts';

export function DirectoryList({ kind }: { kind: Kind }) {
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const { can } = useSession();
  const router = useRouter();
  const { data, error } = useApi<any>(`/${kind}`, { q, page, page_size: 25 });
  return (
    <div>
      <PageHeader title={isC(kind) ? 'Contacts' : 'Organizations'} actions={can('contact.write') && <Button variant="primary" onClick={() => setCreating(true)}>+ New</Button>} />
      <Card>
        <Input className="mb-3 max-w-md" placeholder="Search…" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} aria-label="Search" />
        <ErrorBox error={error} />
        <Table
          rows={data?.items ?? []}
          rowHref={(r: any) => `/${kind}/${r.id}`}
          columns={
            isC(kind)
              ? [
                  { key: 'full_name', header: 'Name' },
                  { key: 'email', header: 'Email' },
                  { key: 'phone_raw', header: 'Phone', mobileHidden: true },
                  { key: 'organization_name', header: 'Organization', mobileHidden: true, render: (r: any) => r.organization_name ?? r.company_name ?? '—' },
                  { key: 'designation', header: 'Designation', mobileHidden: true },
                ]
              : [
                  { key: 'company_name', header: 'Company' },
                  { key: 'industry', header: 'Industry', mobileHidden: true },
                  { key: 'region', header: 'Region', mobileHidden: true },
                  { key: 'is_customer', header: 'Customer', render: (r: any) => (r.is_customer ? <Badge tone="green">Customer</Badge> : '—') },
                ]
          }
        />
        {data && <Pager page={page} pageSize={25} total={data.total} onPage={setPage} />}
      </Card>
      {creating && <EditModal kind={kind} onClose={() => setCreating(false)} onDone={(r) => router.push(`/${kind}/${r.id}`)} />}
    </div>
  );
}

function EditModal({ kind, record, onClose, onDone }: { kind: Kind; record?: any; onClose: () => void; onDone: (r: any) => void }) {
  const { users } = useSession();
  const [f, setF] = useState<any>(
    isC(kind)
      ? { full_name: record?.full_name ?? '', email: record?.email ?? '', phone: record?.phone_raw ?? '', designation: record?.designation ?? '', preferred_channel: record?.preferred_channel ?? '', consent_status: record?.consent_status ?? 'unknown' }
      : { company_name: record?.company_name ?? '', website: record?.website ?? '', industry: record?.industry ?? '', size_band: record?.size_band ?? '', region: record?.region ?? '', account_owner_id: record?.account_owner_id ?? '' },
  );
  const [err, setErr] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const up = (k: string) => (e: any) => setF((s: any) => ({ ...s, [k]: e.target.value }));
  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const body: any = {};
      for (const [k, v] of Object.entries(f)) body[k] = v === '' ? null : v;
      if (body.consent_status === null) delete body.consent_status;
      onDone(await api(record ? `/${kind}/${record.id}` : `/${kind}`, { method: record ? 'PATCH' : 'POST', body }));
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  }
  const fe = err instanceof ApiError ? err.fieldErrors() : {};
  return (
    <Modal open title={record ? 'Edit' : isC(kind) ? 'New contact' : 'New organization'} onClose={onClose}>
      <form onSubmit={save} className="space-y-3">
        <ErrorBox error={err} />
        {isC(kind) ? (
          <>
            <Field label="Full name" error={fe.full_name} required><Input value={f.full_name} onChange={up('full_name')} required /></Field>
            <Field label="Email" error={fe.email}><Input type="email" value={f.email} onChange={up('email')} /></Field>
            <Field label="Phone" error={fe.phone}><Input value={f.phone} onChange={up('phone')} /></Field>
            <Field label="Designation"><Input value={f.designation} onChange={up('designation')} /></Field>
            <Field label="Preferred channel"><Select value={f.preferred_channel} onChange={up('preferred_channel')} placeholder="—" options={['phone', 'email', 'whatsapp', 'any'].map((v) => ({ value: v, label: label(v) }))} /></Field>
            <Field label="Consent"><Select value={f.consent_status} onChange={up('consent_status')} options={[{ value: 'unknown', label: 'Unknown' }, { value: 'opt_in', label: 'Opted in' }, { value: 'opt_out', label: 'Opted out' }]} /></Field>
          </>
        ) : (
          <>
            <Field label="Company name" error={fe.company_name} required><Input value={f.company_name} onChange={up('company_name')} required /></Field>
            <Field label="Website"><Input value={f.website} onChange={up('website')} /></Field>
            <Field label="Industry"><Input value={f.industry} onChange={up('industry')} /></Field>
            <Field label="Size"><Input value={f.size_band} onChange={up('size_band')} placeholder="e.g. 11-50" /></Field>
            <Field label="Region"><Input value={f.region} onChange={up('region')} /></Field>
            <Field label="Account owner"><Select value={f.account_owner_id} onChange={up('account_owner_id')} placeholder="—" options={users.filter((u: any) => u.active).map((u: any) => ({ value: u.id, label: u.full_name }))} /></Field>
          </>
        )}
        <Button variant="primary" type="submit" busy={busy}>Save</Button>
      </form>
    </Modal>
  );
}

export function DirectoryDetail({ kind, id }: { kind: Kind; id: string }) {
  const { data: r, error, reload } = useApi<any>(`/${kind}/${id}`);
  const { can } = useSession();
  const [edit, setEdit] = useState(false);
  if (error) return <ErrorBox error={error} />;
  if (!r) return <Spinner />;
  return (
    <div className="space-y-4">
      <PageHeader
        title={r.full_name ?? r.company_name}
        subtitle={isC(kind) ? [r.designation, r.organization?.company_name].filter(Boolean).join(' · ') : [r.industry, r.region].filter(Boolean).join(' · ')}
        actions={
          <>
            {can('contact.write') && <Button onClick={() => setEdit(true)}>Edit</Button>}
            <LinkButton href={isC(kind) ? '/contacts' : '/organizations'}>Back</LinkButton>
          </>
        }
      />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
        <div className="space-y-4">
          <Card title="Details">
            <KV
              items={
                isC(kind)
                  ? [['Email', r.email], ['Phone', r.phone_raw], ['Preferred channel', label(r.preferred_channel)], ['Consent', label(r.consent_status)], ['Organization', r.organization ? <a className="text-brand-700" href={`/organizations/${r.organization.id}`}>{r.organization.company_name}</a> : null], ['Created', dt(r.created_at)]]
                  : [['Website', r.website], ['Industry', r.industry], ['Size', r.size_band], ['Region', r.region], ['Customer', r.is_customer ? 'Yes' : 'No'], ['Created', dt(r.created_at)]]
              }
            />
          </Card>
          {!isC(kind) && (
            <Card title={`Contacts (${r.contacts?.length ?? 0})`}>
              <ul className="space-y-1">
                {(r.contacts ?? []).map((c: any) => (
                  <li key={c.id}><a className="text-brand-700 hover:underline" href={`/contacts/${c.id}`}>{c.full_name}</a> <span className="text-gray-500">{c.designation}</span></li>
                ))}
              </ul>
            </Card>
          )}
          <Card title="Deals">
            <ul className="space-y-1">
              {(r.deals ?? []).map((d: any) => (
                <li key={d.id}><a className="text-brand-700 hover:underline" href={`/deals/${d.id}`}>{d.title}</a> · {d.stage_name} <StatusBadge value={d.outcome} /> {d.amount !== null && d.amount !== undefined ? inr(d.amount) : ''}</li>
              ))}
              {!r.deals?.length && <li className="text-gray-500">None</li>}
            </ul>
          </Card>
          <Card title="Leads">
            <ul className="space-y-1">
              {(r.leads ?? []).map((l: any) => (
                <li key={l.id}><a className="text-brand-700 hover:underline" href={`/leads/${l.id}`}>{l.full_name}</a> <StatusBadge value={l.lifecycle_status} /> <span className="text-xs text-gray-500">{dt(l.created_at, false)}</span></li>
              ))}
              {!r.leads?.length && <li className="text-gray-500">None</li>}
            </ul>
          </Card>
          {r.external_revenue_references?.length > 0 && (
            <Card title="Invoices & payments">
              <ul className="space-y-1 text-xs">
                {r.external_revenue_references.map((x: any) => (
                  <li key={x.id}>{label(x.doc_type)} {x.external_record_id} · {dt(x.doc_date, false)} · {inr(x.amount)} <Badge tone={x.verification_status === 'verified' ? 'green' : 'amber'}>{x.verification_status}</Badge></li>
                ))}
              </ul>
            </Card>
          )}
        </div>
        <Timeline refObj={{ type: isC(kind) ? 'contact' : 'organization', id }} canWrite={can('task.write')} />
      </div>
      {edit && <EditModal kind={kind} record={r} onClose={() => setEdit(false)} onDone={() => { setEdit(false); reload(); }} />}
    </div>
  );
}
