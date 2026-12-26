'use client';
import Link from 'next/link';
import { use, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api, ApiError } from '@/lib/api';
import { useApi, useSession } from '@/lib/session';
import { dt, inr, label } from '@/lib/format';
import { lookup, opt, PRIORITIES } from '@/lib/options';
import { Badge, Button, Card, ErrorBox, Field, Input, KV, Modal, Select, Spinner, StatusBadge, Textarea, useFlash } from '@/components/ui';
import { Timeline } from '@/components/activity';
import { AiPanel } from '@/components/ai-panel';
import { ShareModal } from '@/components/share-modal';
import { SalesCards } from '@/components/sales';

export default function LeadDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data: lead, error, reload } = useApi<any>(`/leads/${id}`);
  const { can, boot } = useSession();
  const [modal, setModal] = useState<string | null>(null);
  const [tlKey, setTlKey] = useState(0);
  const { flash, node } = useFlash();
  const done = (msg: string) => {
    setModal(null);
    flash(msg);
    reload();
    setTlKey((k) => k + 1);
  };

  if (error) return <ErrorBox error={error} />;
  if (!lead) return <Spinner />;
  const closed = ['converted', 'disqualified'].includes(lead.lifecycle_status) || !!lead.merged_into_id;
  const schema: any[] = lead.service?.qualification_schema ?? boot?.service_categories?.[0]?.qualification_schema ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link href="/leads" className="text-xs text-brand-700 hover:underline">
            ← Leads
          </Link>
          <h1 className="text-xl font-semibold">{lead.full_name}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-gray-600">
            <StatusBadge value={lead.lifecycle_status} />
            <StatusBadge value={lead.priority} />
            {lead.company_name && <span>{lead.company_name}</span>}
            <span>· Owner: {lead.owner?.full_name ?? <Badge tone="red">Unassigned</Badge>}</span>
            {lead.legacy_id && <Badge tone="gray">Legacy {lead.legacy_status ?? ''}</Badge>}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {lead.phone_normalized && (
            <a href={`tel:${lead.phone_normalized}`} className="rounded-md border border-gray-300 bg-white px-3.5 py-2 font-medium md:hidden">
              📞 Call
            </a>
          )}
          {can('lead.update') && !closed && <Button onClick={() => setModal('status')}>Change status</Button>}
          {can('lead.assign') && !closed && <Button onClick={() => setModal('assign')}>Assign</Button>}
          {can('lead.update') && <Button onClick={() => setModal('edit')}>Edit</Button>}
          {can('lead.convert') && !closed && (
            <Button variant="primary" onClick={() => setModal('convert')}>
              Convert to deal
            </Button>
          )}
          {can('record.share') && <Button variant="ghost" onClick={() => setModal('share')}>Share</Button>}
        </div>
      </div>

      {lead.merged_into_id && (
        <div className="rounded-md border border-gray-300 bg-gray-50 p-3">
          This lead was merged into <Link className="text-brand-700 underline" href={`/leads/${lead.merged_into_id}`}>another lead</Link>.
        </div>
      )}
      {lead.possible_duplicate_of && !lead.duplicate_reviewed_at && !lead.merged_into_id && <DuplicateBanner lead={lead} onDone={done} />}
      {!closed && !lead.next_action_at && (
        <div role="status" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-amber-900">
          ⚑ No next action is scheduled. Log an activity with a next action or add a task.
        </div>
      )}
      {lead.converted_deal_id && (
        <div className="rounded-md border border-green-200 bg-green-50 p-3 text-green-900">
          Converted {dt(lead.converted_at)} → <Link className="font-medium underline" href={`/deals/${lead.converted_deal_id}`}>open deal</Link>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
        <div className="space-y-4">
          <SalesCards lead={lead} onDone={done} />
          <Card title="Details">
            <KV
              items={[
                ['Email', lead.email ? <a className="text-brand-700" href={`mailto:${lead.email}`}>{lead.email}</a> : null],
                ['Phone', lead.phone_raw ? <a className="text-brand-700" href={`tel:${lead.phone_normalized}`}>{lead.phone_raw}</a> : null],
                ['Designation', lead.designation],
                ['Source', [lead.source?.name, lead.source_detail].filter(Boolean).join(' · ') || null],
                ['Campaign', lead.campaign?.name],
                ['Service', lead.service?.name],
                ['Region', lead.region],
                ['Consent', label(lead.consent_status)],
                ['Created', dt(lead.created_at)],
                ['SLA due', lead.first_response_at ? `Responded ${dt(lead.first_response_at)}` : dt(lead.sla_due_at)],
                ['Last activity', dt(lead.last_activity_at)],
                ['Next action', lead.next_action ? `${lead.next_action} · ${dt(lead.next_action_at)}` : null],
                ...(lead.disqualification_reason ? ([['Disqualified', `${lead.disqualification_reason}${lead.disqualification_notes ? ` — ${lead.disqualification_notes}` : ''}`]] as any) : []),
                ...(lead.nurture_reason ? ([['Nurture', `${lead.nurture_reason} · review ${dt(lead.nurture_review_at, false)}`]] as any) : []),
              ]}
            />
            {lead.message && <p className="mt-3 rounded bg-gray-50 p-2 whitespace-pre-wrap text-gray-700">{lead.message}</p>}
            {lead.tags?.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1">
                {lead.tags.map((t: any) => (
                  <Badge key={t.id} tone="blue">
                    {t.name}
                  </Badge>
                ))}
              </div>
            )}
          </Card>
          <Card
            title={
              <span>
                Qualification {lead.qualification_complete ? <Badge tone="green">Complete</Badge> : <Badge tone="amber">{lead.missing_qualification_fields?.length ?? 0} missing</Badge>}
              </span>
            }
            actions={can('lead.update') && <Button size="sm" onClick={() => setModal('qual')}>Edit</Button>}
          >
            <KV items={(schema.length ? schema : [{ key: 'problem', label: 'Problem' }, { key: 'urgency', label: 'Urgency' }, { key: 'budget_range', label: 'Budget' }, { key: 'decision_maker', label: 'Decision maker' }, { key: 'timeline', label: 'Timeline' }]).map((s: any) => [s.label + (s.required ? ' *' : ''), lead.qualification?.[s.key] ?? null])} />
          </Card>
          <AiPanel refType="lead" refId={id} onChanged={() => done('Applied')} />
          {lead.deals?.length > 0 && (
            <Card title="Deals">
              <ul className="space-y-1">
                {lead.deals.map((d: any) => (
                  <li key={d.id}>
                    <Link href={`/deals/${d.id}`} className="text-brand-700 hover:underline">
                      {d.title}
                    </Link>{' '}
                    · {d.stage_name} · <StatusBadge value={d.outcome} /> {d.amount !== undefined && d.amount !== null ? `· ${inr(d.amount)}` : ''}
                  </li>
                ))}
              </ul>
            </Card>
          )}
          <Card title="Assignment history">
            {lead.assignment_history?.length ? (
              <ul className="space-y-2 text-xs">
                {lead.assignment_history.map((h: any) => (
                  <li key={h.id}>
                    <b>{h.previous_owner_name ?? 'Unassigned'}</b> → <b>{h.new_owner_name ?? 'Unassigned'}</b> by {h.assigned_by_name ?? 'automation'} · {dt(h.assigned_at)}
                    {h.reason && <span className="text-gray-500"> — {h.reason}</span>}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-gray-500">No reassignments</p>
            )}
          </Card>
        </div>
        <Timeline key={tlKey} refObj={{ type: 'lead', id }} canWrite={can('task.write')} onChanged={reload} />
      </div>

      {modal === 'status' && <StatusModal lead={lead} onClose={() => setModal(null)} onDone={() => done('Status updated')} />}
      {modal === 'assign' && <AssignModal lead={lead} onClose={() => setModal(null)} onDone={() => done('Owner updated')} />}
      {modal === 'convert' && <ConvertModal lead={lead} onClose={() => setModal(null)} />}
      {modal === 'edit' && <EditModal lead={lead} onClose={() => setModal(null)} onDone={() => done('Saved')} />}
      {modal === 'qual' && <QualModal lead={lead} schema={schema} onClose={() => setModal(null)} onDone={() => done('Qualification saved')} />}
      {modal === 'share' && <ShareModal entity="leads" record={lead} onClose={() => setModal(null)} onDone={() => done('Sharing updated')} />}
      {node}
    </div>
  );
}

function useSubmit(fn: () => Promise<any>, onDone: () => void) {
  const [err, setErr] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  return {
    err,
    busy,
    submit: async (e?: React.FormEvent) => {
      e?.preventDefault();
      setBusy(true);
      setErr(null);
      try {
        await fn();
        onDone();
      } catch (x) {
        setErr(x);
      } finally {
        setBusy(false);
      }
    },
  };
}

function DuplicateBanner({ lead, onDone }: { lead: any; onDone: (m: string) => void }) {
  const { can } = useSession();
  const merge = useSubmit(() => api(`/leads/${lead.possible_duplicate_of}/merge`, { body: { duplicate_id: lead.id, reason: 'Duplicate review' } }), () => onDone('Merged'));
  const notDup = useSubmit(() => api(`/leads/${lead.id}/not-duplicate`, { method: 'POST' }), () => onDone('Marked as not a duplicate'));
  return (
    <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-3">
      <div className="text-amber-900">
        ⚠ Possible duplicate of <Link className="font-medium underline" href={`/leads/${lead.possible_duplicate_of}`}>an existing lead</Link>. Review before working it.
      </div>
      <ErrorBox error={merge.err || notDup.err} />
      <div className="mt-2 flex gap-2">
        {can('lead.merge') && (
          <Button size="sm" variant="primary" busy={merge.busy} onClick={() => merge.submit()}>
            Merge into existing
          </Button>
        )}
        <Button size="sm" busy={notDup.busy} onClick={() => notDup.submit()}>
          Not a duplicate
        </Button>
      </div>
    </div>
  );
}

function StatusModal({ lead, onClose, onDone }: { lead: any; onClose: () => void; onDone: () => void }) {
  const { boot } = useSession();
  const [status, setStatus] = useState(lead.allowed_transitions?.[0] ?? '');
  const [reason, setReason] = useState('');
  const [notes, setNotes] = useState('');
  const [review, setReview] = useState('');
  const s = useSubmit(
    () => api(`/leads/${lead.id}/status`, { body: { status, reason: reason || null, notes: notes || null, nurture_review_at: review ? new Date(review + 'T10:00:00+05:30').toISOString() : null, version: lead.version } }),
    onDone,
  );
  const reasons = status === 'disqualified' ? lookup(boot, 'disqualification_reason') : status === 'nurture' ? lookup(boot, 'nurture_reason') : [];
  return (
    <Modal open title="Change status" onClose={onClose}>
      <form onSubmit={s.submit} className="space-y-3">
        <ErrorBox error={s.err} />
        <Field label="New status">
          <Select value={status} onChange={(e) => setStatus(e.target.value)} options={(lead.allowed_transitions ?? []).map((t: string) => ({ value: t, label: label(t) }))} />
        </Field>
        {reasons.length > 0 && (
          <Field label="Reason" required>
            <Select value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Select…" options={reasons} required />
          </Field>
        )}
        {status === 'nurture' && (
          <Field label="Review date" required>
            <Input type="date" value={review} onChange={(e) => setReview(e.target.value)} required />
          </Field>
        )}
        {status === 'qualified' && lead.missing_qualification_fields?.length > 0 && (
          <p className="text-xs text-amber-800">Missing qualification: {lead.missing_qualification_fields.map(label).join(', ')}</p>
        )}
        <Field label="Notes">
          <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
        <Button variant="primary" type="submit" busy={s.busy}>
          Update
        </Button>
      </form>
    </Modal>
  );
}

function AssignModal({ lead, onClose, onDone }: { lead: any; onClose: () => void; onDone: () => void }) {
  const { users } = useSession();
  const [owner, setOwner] = useState(lead.owner_id ?? '');
  const [reason, setReason] = useState('');
  const s = useSubmit(() => api(`/leads/${lead.id}/assign`, { body: { owner_id: owner || null, reason: reason || null } }), onDone);
  const auto = useSubmit(() => api(`/leads/${lead.id}/auto-assign`, { method: 'POST' }), onDone);
  return (
    <Modal open title="Assign owner" onClose={onClose}>
      <form onSubmit={s.submit} className="space-y-3">
        <ErrorBox error={s.err || auto.err} />
        <Field label="Owner">
          <Select value={owner} onChange={(e) => setOwner(e.target.value)} placeholder="Unassigned" options={users.filter((u: any) => u.is_sales && u.active).map((u: any) => ({ value: u.id, label: u.full_name }))} />
        </Field>
        <Field label="Reason">
          <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Territory change" />
        </Field>
        <div className="flex gap-2">
          <Button variant="primary" type="submit" busy={s.busy}>
            Assign
          </Button>
          <Button type="button" busy={auto.busy} onClick={() => auto.submit()}>
            Use assignment rule
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function ConvertModal({ lead, onClose }: { lead: any; onClose: () => void }) {
  const router = useRouter();
  const { can } = useSession();
  const [title, setTitle] = useState(`${lead.company_name || lead.full_name} - ${lead.service?.name ?? 'Opportunity'}`);
  const [amount, setAmount] = useState('');
  const [close, setClose] = useState('');
  const [allow, setAllow] = useState(false);
  const [err, setErr] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const needsQual = lead.lifecycle_status !== 'qualified';
  async function go(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api(`/leads/${lead.id}/convert`, {
        body: { deal_title: title, amount: amount ? Number(amount) : null, expected_close_at: close || null, create_organization: true, ...(allow ? { allow_unqualified: true } : {}) },
      });
      router.push(`/deals/${r.deal.id}`);
    } catch (x) {
      setErr(x);
      setBusy(false);
    }
  }
  return (
    <Modal open title="Convert to deal" onClose={onClose}>
      <form onSubmit={go} className="space-y-3">
        <ErrorBox error={err} />
        <p className="text-gray-600">Creates one deal and links or creates the contact and organization. The lead timeline and source carry over.</p>
        {needsQual && <p className="rounded bg-amber-50 p-2 text-amber-900">This lead is not marked qualified.</p>}
        <Field label="Deal title" required>
          <Input value={title} onChange={(e) => setTitle(e.target.value)} required minLength={2} />
        </Field>
        <div className="grid grid-cols-2 gap-2">
          {can('deal.financials') && (
            <Field label="Expected value (₹, excl. tax)">
              <Input type="number" min={0} value={amount} onChange={(e) => setAmount(e.target.value)} />
            </Field>
          )}
          <Field label="Expected close">
            <Input type="date" value={close} onChange={(e) => setClose(e.target.value)} />
          </Field>
        </div>
        {needsQual && (
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={allow} onChange={(e) => setAllow(e.target.checked)} /> Convert anyway (manager override, audited)
          </label>
        )}
        <Button variant="primary" type="submit" busy={busy}>
          Convert
        </Button>
      </form>
    </Modal>
  );
}

function EditModal({ lead, onClose, onDone }: { lead: any; onClose: () => void; onDone: () => void }) {
  const { boot } = useSession();
  const [f, setF] = useState<any>({
    full_name: lead.full_name, email: lead.email ?? '', phone: lead.phone_raw ?? '', company_name: lead.company_name ?? '', designation: lead.designation ?? '',
    source_id: lead.source_id ?? '', service_category_id: lead.service_category_id ?? '', priority: lead.priority, region: lead.region ?? '', consent_status: lead.consent_status, message: lead.message ?? '',
  });
  const up = (k: string) => (e: any) => setF((s: any) => ({ ...s, [k]: e.target.value }));
  const s = useSubmit(() => {
    const body: any = { version: lead.version };
    for (const [k, v] of Object.entries(f)) body[k] = v === '' ? null : v;
    body.full_name = f.full_name;
    return api(`/leads/${lead.id}`, { method: 'PATCH', body });
  }, onDone);
  const fe = s.err instanceof ApiError ? s.err.fieldErrors() : {};
  return (
    <Modal open wide title="Edit lead" onClose={onClose}>
      <form onSubmit={s.submit} className="space-y-3">
        <ErrorBox error={s.err} />
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Full name" error={fe.full_name}><Input value={f.full_name} onChange={up('full_name')} required /></Field>
          <Field label="Company"><Input value={f.company_name} onChange={up('company_name')} /></Field>
          <Field label="Email" error={fe.email}><Input type="email" value={f.email} onChange={up('email')} /></Field>
          <Field label="Phone" error={fe.phone}><Input value={f.phone} onChange={up('phone')} /></Field>
          <Field label="Designation"><Input value={f.designation} onChange={up('designation')} /></Field>
          <Field label="Source"><Select value={f.source_id} onChange={up('source_id')} placeholder="—" options={opt(boot?.lead_sources)} /></Field>
          <Field label="Service"><Select value={f.service_category_id} onChange={up('service_category_id')} placeholder="—" options={opt(boot?.service_categories)} /></Field>
          <Field label="Priority"><Select value={f.priority} onChange={up('priority')} options={PRIORITIES} /></Field>
          <Field label="Region"><Input value={f.region} onChange={up('region')} /></Field>
          <Field label="Consent"><Select value={f.consent_status} onChange={up('consent_status')} options={[{ value: 'unknown', label: 'Unknown' }, { value: 'opt_in', label: 'Opted in' }, { value: 'opt_out', label: 'Opted out' }]} /></Field>
        </div>
        <Field label="Enquiry / notes"><Textarea value={f.message} onChange={up('message')} /></Field>
        <Button variant="primary" type="submit" busy={s.busy}>Save</Button>
      </form>
    </Modal>
  );
}

function QualModal({ lead, schema, onClose, onDone }: { lead: any; schema: any[]; onClose: () => void; onDone: () => void }) {
  const fields = schema.length ? schema : ['problem', 'urgency', 'budget_range', 'decision_maker', 'timeline'].map((k) => ({ key: k, label: label(k) }));
  const [q, setQ] = useState<any>({ ...(lead.qualification ?? {}) });
  const s = useSubmit(() => api(`/leads/${lead.id}`, { method: 'PATCH', body: { version: lead.version, qualification: q } }), onDone);
  return (
    <Modal open title="Qualification" onClose={onClose}>
      <form onSubmit={s.submit} className="space-y-3">
        <ErrorBox error={s.err} />
        {fields.map((f: any) => (
          <Field key={f.key} label={f.label} required={f.required}>
            <Textarea rows={2} value={q[f.key] ?? ''} onChange={(e) => setQ((x: any) => ({ ...x, [f.key]: e.target.value || null }))} />
          </Field>
        ))}
        <Button variant="primary" type="submit" busy={s.busy}>Save</Button>
      </form>
    </Modal>
  );
}

