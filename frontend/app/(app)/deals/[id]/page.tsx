'use client';
import Link from 'next/link';
import { use, useState } from 'react';
import { api } from '@/lib/api';
import { useApi, useSession } from '@/lib/session';
import { dt, inr, label } from '@/lib/format';
import { lookup } from '@/lib/options';
import { Badge, Button, Card, ErrorBox, Field, Input, KV, Modal, Select, Spinner, StatusBadge, Textarea, useFlash, cx } from '@/components/ui';
import { Timeline } from '@/components/activity';
import { AiPanel } from '@/components/ai-panel';
import { StageMoveModal } from '@/components/stage-move';
import { ShareModal } from '@/components/share-modal';

function useAct(fn: () => Promise<any>, onDone: () => void) {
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

export default function DealDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data: d, error, reload } = useApi<any>(`/deals/${id}`);
  const { can } = useSession();
  const [modal, setModal] = useState<string | null>(null);
  const [tl, setTl] = useState(0);
  const { flash, node } = useFlash();
  const done = (m: string) => {
    setModal(null);
    flash(m);
    reload();
    setTl((k) => k + 1);
  };
  if (error) return <ErrorBox error={error} />;
  if (!d) return <Spinner />;
  const open = d.outcome === 'open';
  const fin = d.amount !== undefined;
  const stages = (d.stages ?? []).filter((s: any) => !s.is_won && !s.is_lost);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link href="/deals" className="text-xs text-brand-700 hover:underline">← Deals</Link>
          <h1 className="text-xl font-semibold">{d.title}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-gray-600">
            <StatusBadge value={d.outcome} />
            <span>{d.stage_name}</span>
            {fin && <span className="tabular">· {inr(d.amount)} · {d.probability}%{d.probability_override ? ' (override)' : ''}</span>}
            <span>· Owner {d.owner_name ?? '—'}</span>
            {d.organization_id && <Link className="text-brand-700 hover:underline" href={`/organizations/${d.organization_id}`}>· {d.company_name}</Link>}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {open && can('deal.update') && <Button variant="primary" onClick={() => setModal('move')}>Move stage</Button>}
          {open && can('deal.close') && <Button onClick={() => setModal('won')}>Mark won</Button>}
          {open && can('deal.close') && <Button variant="danger" onClick={() => setModal('lost')}>Mark lost</Button>}
          {!open && can('deal.reopen') && <Button onClick={() => setModal('reopen')}>Reopen</Button>}
          {can('deal.update') && <Button onClick={() => setModal('edit')}>Edit</Button>}
          {can('record.share') && <Button variant="ghost" onClick={() => setModal('share')}>Share</Button>}
        </div>
      </div>

      {/* Stage progress */}
      <ol className="flex gap-1 overflow-x-auto" aria-label="Pipeline stages">
        {stages.map((s: any) => {
          const state = d.outcome === 'won' ? 'done' : s.sort < d.stage_sort ? 'done' : s.id === d.stage_id ? 'current' : 'todo';
          return (
            <li key={s.id} className={cx('min-w-28 flex-1 rounded px-2 py-1.5 text-center text-xs whitespace-nowrap', state === 'done' ? 'bg-brand-100 text-brand-700' : state === 'current' ? 'bg-brand-600 font-medium text-white' : 'bg-gray-100 text-gray-500')} aria-current={state === 'current' ? 'step' : undefined}>
              {s.name}
            </li>
          );
        })}
      </ol>
      {open && d.stage_requirements_unmet?.length > 0 && (
        <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-amber-900">
          To reach the next stage: {d.stage_requirements_unmet.map((r: any) => label(typeof r === 'string' ? r : r.requirement ?? r.message)).join(', ')}
        </div>
      )}
      {open && d.close_overdue && <div className="rounded-md border border-red-200 bg-red-50 p-3 text-red-800">⚠ Expected close date {d.expected_close_at} has passed. Update the date or close the deal.</div>}
      {d.outcome === 'lost' && <div className="rounded-md border border-red-200 bg-red-50 p-3 text-red-800">Lost {dt(d.closed_at, false)} — {d.loss_reason}{d.loss_notes ? `: ${d.loss_notes}` : ''}</div>}
      {d.outcome === 'won' && <div className="rounded-md border border-green-200 bg-green-50 p-3 text-green-900">Won {dt(d.closed_at, false)} · {inr(d.final_value)} · evidence: {d.win_evidence}{d.win_evidence_ref ? ` (${d.win_evidence_ref})` : ''}</div>}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
        <div className="space-y-4">
          <Card title="Details">
            <KV
              items={[
                ['Expected close', d.expected_close_at],
                ['Days in stage', d.days_in_stage],
                ...(fin ? ([['Value', `${inr(d.amount)} ${d.currency}`], ['Weighted', inr(d.weighted_amount)], ['Recurring', d.recurring_value ? `${inr(d.recurring_value)} × ${d.term_months ?? '?'} months` : null]] as any) : []),
                ['Service', d.service_name],
                ['Primary contact', d.contact_name],
                ['Source lead', d.lead ? <Link className="text-brand-700" href={`/leads/${d.lead.id}`}>{d.lead.full_name}</Link> : null],
                ['Competitor', d.competitor],
                ['Created', dt(d.created_at)],
              ]}
            />
            {[['Needs summary', d.needs_summary], ['Scope summary', d.scope_summary], ['Decision process', d.decision_process], ['Risks', d.risks]].map(([k, v]) =>
              v ? (
                <div key={k as string} className="mt-3">
                  <div className="text-xs text-gray-500">{k}</div>
                  <p className="whitespace-pre-wrap">{v}</p>
                </div>
              ) : null,
            )}
          </Card>
          <Stakeholders deal={d} onDone={() => done('Stakeholders updated')} />
          <Proposals deal={d} onDone={(m) => done(m)} />
          <AiPanel refType="deal" refId={id} onChanged={() => done('Applied')} />
          <Card title="Stage history">
            <ol className="space-y-1.5 text-xs">
              {(d.stage_history ?? []).map((h: any) => (
                <li key={h.id}>
                  <b>{h.from_stage_name ?? 'Created'}</b> → <b>{h.to_stage_name}</b> · {h.changed_by_name ?? 'system'} · {dt(h.changed_at ?? h.created_at)}
                  {h.reason && <span className="text-gray-500"> — {h.reason}</span>}
                </li>
              ))}
            </ol>
          </Card>
          {d.external_revenue_references?.length > 0 && (
            <Card title="Accounting references">
              <ul className="space-y-1 text-xs">
                {d.external_revenue_references.map((r: any) => (
                  <li key={r.id}>
                    {label(r.doc_type)} {r.external_record_id} · {inr(r.amount)} · <Badge tone={r.verification_status === 'verified' ? 'green' : 'amber'}>{r.verification_status}</Badge> · {r.external_system}
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
        <Timeline key={tl} refObj={{ type: 'deal', id }} canWrite={can('task.write')} onChanged={reload} />
      </div>

      {modal === 'move' && <StageMoveModal deal={d} stages={d.stages ?? []} onClose={() => setModal(null)} onDone={() => done('Stage updated')} />}
      {modal === 'won' && <WonModal deal={d} onClose={() => setModal(null)} onDone={() => done('Deal won 🎉')} />}
      {modal === 'lost' && <LostModal deal={d} onClose={() => setModal(null)} onDone={() => done('Deal marked lost')} />}
      {modal === 'reopen' && <ReopenModal deal={d} onClose={() => setModal(null)} onDone={() => done('Deal reopened')} />}
      {modal === 'edit' && <EditDeal deal={d} onClose={() => setModal(null)} onDone={() => done('Saved')} />}
      {modal === 'share' && <ShareModal entity="deals" record={d} onClose={() => setModal(null)} onDone={() => done('Sharing updated')} />}
      {node}
    </div>
  );
}

function WonModal({ deal, onClose, onDone }: { deal: any; onClose: () => void; onDone: () => void }) {
  const { boot } = useSession();
  const [f, setF] = useState<any>({ final_value: deal.amount ?? '', win_evidence: '', win_evidence_ref: '', closed_on: new Date().toLocaleDateString('en-CA'), handover_notes: '' });
  const up = (k: string) => (e: any) => setF((s: any) => ({ ...s, [k]: e.target.value }));
  const a = useAct(
    () => api(`/deals/${deal.id}/won`, { body: { ...f, final_value: f.final_value === '' ? null : Number(f.final_value), win_evidence: f.win_evidence || null, win_evidence_ref: f.win_evidence_ref || null, handover_notes: f.handover_notes || null, confirm: true } }),
    onDone,
  );
  const pol = boot?.win_policy ?? {};
  return (
    <Modal open title="Mark as won" onClose={onClose}>
      <form onSubmit={a.submit} className="space-y-3">
        <ErrorBox error={a.err} />
        <div className="grid grid-cols-2 gap-2">
          <Field label="Final value (₹, excl. tax)" required={pol.require_final_value}>
            <Input type="number" min={0} value={f.final_value} onChange={up('final_value')} required={pol.require_final_value} />
          </Field>
          <Field label="Closed on">
            <Input type="date" value={f.closed_on} onChange={up('closed_on')} />
          </Field>
        </div>
        <Field label="Win evidence" required={pol.require_evidence}>
          <Select value={f.win_evidence} onChange={up('win_evidence')} placeholder="Select…" options={lookup(boot, 'win_evidence')} required={pol.require_evidence} />
        </Field>
        <Field label="Evidence reference" hint="PO number, agreement link, invoice number…">
          <Input value={f.win_evidence_ref} onChange={up('win_evidence_ref')} />
        </Field>
        <Field label="Handover notes for delivery">
          <Textarea value={f.handover_notes} onChange={up('handover_notes')} />
        </Field>
        <Button variant="primary" type="submit" busy={a.busy}>Confirm win</Button>
      </form>
    </Modal>
  );
}

function LostModal({ deal, onClose, onDone }: { deal: any; onClose: () => void; onDone: () => void }) {
  const { boot } = useSession();
  const [f, setF] = useState<any>({ loss_reason: '', loss_notes: '', competitor: '' });
  const up = (k: string) => (e: any) => setF((s: any) => ({ ...s, [k]: e.target.value }));
  const a = useAct(() => api(`/deals/${deal.id}/lost`, { body: { loss_reason: f.loss_reason || null, loss_notes: f.loss_notes || null, competitor: f.competitor || null, confirm: true } }), onDone);
  return (
    <Modal open title="Mark as lost" onClose={onClose}>
      <form onSubmit={a.submit} className="space-y-3">
        <ErrorBox error={a.err} />
        <Field label="Loss reason" required>
          <Select value={f.loss_reason} onChange={up('loss_reason')} placeholder="Select…" options={lookup(boot, 'loss_reason')} required />
        </Field>
        <Field label="Competitor (if any)">
          <Input value={f.competitor} onChange={up('competitor')} />
        </Field>
        <Field label="Notes">
          <Textarea value={f.loss_notes} onChange={up('loss_notes')} />
        </Field>
        <Button variant="danger" type="submit" busy={a.busy}>Confirm lost</Button>
      </form>
    </Modal>
  );
}

function ReopenModal({ deal, onClose, onDone }: { deal: any; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const a = useAct(() => api(`/deals/${deal.id}/reopen`, { body: { reason } }), onDone);
  return (
    <Modal open title="Reopen deal" onClose={onClose}>
      <form onSubmit={a.submit} className="space-y-3">
        <ErrorBox error={a.err} />
        <Field label="Reason" required>
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} required minLength={3} />
        </Field>
        <Button variant="primary" type="submit" busy={a.busy}>Reopen</Button>
      </form>
    </Modal>
  );
}

function EditDeal({ deal, onClose, onDone }: { deal: any; onClose: () => void; onDone: () => void }) {
  const { can, users } = useSession();
  const fin = deal.amount !== undefined;
  const [f, setF] = useState<any>({
    title: deal.title, amount: deal.amount ?? '', recurring_value: deal.recurring_value ?? '', term_months: deal.term_months ?? '', expected_close_at: deal.expected_close_at ?? '',
    needs_summary: deal.needs_summary ?? '', scope_summary: deal.scope_summary ?? '', decision_process: deal.decision_process ?? '', risks: deal.risks ?? '', competitor: deal.competitor ?? '',
    owner_id: deal.owner_id ?? '', probability: '', probability_reason: '',
  });
  const up = (k: string) => (e: any) => setF((s: any) => ({ ...s, [k]: e.target.value }));
  const a = useAct(() => {
    const n = (v: any) => (v === '' ? null : Number(v));
    const s = (v: any) => (v === '' ? null : v);
    const body: any = {
      version: deal.version, title: f.title, expected_close_at: s(f.expected_close_at), needs_summary: s(f.needs_summary), scope_summary: s(f.scope_summary),
      decision_process: s(f.decision_process), risks: s(f.risks), competitor: s(f.competitor),
    };
    if (fin) Object.assign(body, { amount: n(f.amount), recurring_value: n(f.recurring_value), term_months: n(f.term_months) });
    if (f.owner_id && f.owner_id !== deal.owner_id) body.owner_id = f.owner_id;
    if (f.probability !== '') Object.assign(body, { probability: Number(f.probability), probability_reason: f.probability_reason });
    return api(`/deals/${deal.id}`, { method: 'PATCH', body });
  }, onDone);
  return (
    <Modal open wide title="Edit deal" onClose={onClose}>
      <form onSubmit={a.submit} className="space-y-3">
        <ErrorBox error={a.err} />
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Title"><Input value={f.title} onChange={up('title')} required /></Field>
          <Field label="Expected close"><Input type="date" value={f.expected_close_at} onChange={up('expected_close_at')} /></Field>
          {fin && <Field label="Value (₹, excl. tax)"><Input type="number" min={0} value={f.amount} onChange={up('amount')} /></Field>}
          {fin && <Field label="Recurring value (₹/month)"><Input type="number" min={0} value={f.recurring_value} onChange={up('recurring_value')} /></Field>}
          {fin && <Field label="Term (months)"><Input type="number" min={0} value={f.term_months} onChange={up('term_months')} /></Field>}
          <Field label="Competitor"><Input value={f.competitor} onChange={up('competitor')} /></Field>
          {can('lead.assign') && (
            <Field label="Owner"><Select value={f.owner_id} onChange={up('owner_id')} options={users.filter((u: any) => u.is_sales && u.active).map((u: any) => ({ value: u.id, label: u.full_name }))} /></Field>
          )}
          {can('deal.probability_override') && (
            <>
              <Field label={`Probability override (stage default ${deal.probability}%)`}><Input type="number" min={0} max={100} value={f.probability} onChange={up('probability')} /></Field>
              {f.probability !== '' && <Field label="Override reason" required><Input value={f.probability_reason} onChange={up('probability_reason')} required /></Field>}
            </>
          )}
        </div>
        <Field label="Needs summary"><Textarea value={f.needs_summary} onChange={up('needs_summary')} /></Field>
        <Field label="Scope summary"><Textarea value={f.scope_summary} onChange={up('scope_summary')} /></Field>
        <Field label="Decision process"><Textarea value={f.decision_process} onChange={up('decision_process')} /></Field>
        <Field label="Risks"><Textarea value={f.risks} onChange={up('risks')} /></Field>
        <Button variant="primary" type="submit" busy={a.busy}>Save</Button>
      </form>
    </Modal>
  );
}

function Stakeholders({ deal, onDone }: { deal: any; onDone: () => void }) {
  const { can } = useSession();
  const [adding, setAdding] = useState(false);
  const [q, setQ] = useState('');
  const [role, setRole] = useState('decision_maker');
  const { data: found } = useApi<any>(adding && q.length >= 2 ? '/contacts' : null, { q, page_size: 8 });
  const [err, setErr] = useState<any>(null);
  const call = (contact_id: string, remove = false) => api(`/deals/${deal.id}/stakeholders`, { body: { contact_id, role, remove } }).then(() => { setAdding(false); onDone(); }, setErr);
  return (
    <Card title="Stakeholders" actions={can('deal.update') && <Button size="sm" onClick={() => setAdding(true)}>Add</Button>}>
      <ErrorBox error={err} />
      {deal.stakeholders?.length ? (
        <ul className="space-y-1">
          {deal.stakeholders.map((s: any) => (
            <li key={s.contact_id} className="flex items-center justify-between gap-2">
              <span>
                <Link className="text-brand-700 hover:underline" href={`/contacts/${s.contact_id}`}>{s.full_name}</Link> <span className="text-gray-500">{s.designation}</span> {s.role && <Badge>{label(s.role)}</Badge>}
              </span>
              {can('deal.update') && <Button size="sm" variant="ghost" onClick={() => call(s.contact_id, true)}>Remove</Button>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-gray-500">No stakeholders recorded</p>
      )}
      <Modal open={adding} title="Add stakeholder" onClose={() => setAdding(false)}>
        <div className="space-y-3">
          <Field label="Role">
            <Select value={role} onChange={(e) => setRole(e.target.value)} options={['decision_maker', 'economic_buyer', 'champion', 'influencer', 'technical_evaluator', 'user', 'blocker'].map((v) => ({ value: v, label: label(v) }))} />
          </Field>
          <Field label="Search contacts">
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Type a name or email" autoFocus />
          </Field>
          <ul className="divide-y">
            {(found?.items ?? []).map((c: any) => (
              <li key={c.id} className="flex items-center justify-between py-1.5">
                <span>{c.full_name} <span className="text-xs text-gray-500">{c.email}</span></span>
                <Button size="sm" onClick={() => call(c.id)}>Add</Button>
              </li>
            ))}
          </ul>
        </div>
      </Modal>
    </Card>
  );
}

const NEXT_ACTIONS: Record<string, string[]> = {
  draft: ['submit', 'new_version', 'withdrawn'],
  pending_approval: ['approve', 'reject_internal'],
  approved: ['send', 'new_version'],
  rejected_internal: ['new_version'],
  sent: ['accepted', 'rejected', 'expired', 'new_version', 'withdrawn'],
};

function Proposals({ deal, onDone }: { deal: any; onDone: (m: string) => void }) {
  const { can } = useSession();
  const [creating, setCreating] = useState(false);
  const [f, setF] = useState<any>({ title: `Proposal - ${deal.title}`, amount: deal.amount ?? '', link_url: '', valid_until: '', notes: '' });
  const [err, setErr] = useState<any>(null);
  const create = useAct(
    () => api(`/deals/${deal.id}/proposals`, { body: { title: f.title, amount: f.amount === '' ? null : Number(f.amount), link_url: f.link_url || null, valid_until: f.valid_until || null, notes: f.notes || null } }),
    () => {
      setCreating(false);
      onDone('Proposal created');
    },
  );
  const act = (p: any, action: string) => api(`/proposals/${p.id}/actions`, { body: { action } }).then(() => onDone(`Proposal ${label(action).toLowerCase()}`), setErr);
  return (
    <Card title="Proposals" actions={can('deal.update') && deal.outcome === 'open' && <Button size="sm" onClick={() => setCreating(true)}>New</Button>}>
      <ErrorBox error={err} />
      {deal.proposals?.length ? (
        <ul className="divide-y divide-gray-100">
          {deal.proposals.map((p: any) => (
            <li key={p.id} className="py-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{p.title}</span>
                <Badge tone={p.status === 'accepted' ? 'green' : p.status === 'sent' ? 'blue' : p.status?.includes('reject') ? 'red' : 'gray'}>{label(p.status)}</Badge>
                <span className="text-xs text-gray-500">v{p.version ?? p.current_version ?? 1}{p.amount !== undefined && p.amount !== null ? ` · ${inr(p.amount)}` : ''}{p.sent_at ? ` · sent ${dt(p.sent_at, false)}` : ''}</span>
                {p.link_url && <a className="text-xs text-brand-700 underline" href={p.link_url} target="_blank" rel="noreferrer noopener">open</a>}
              </div>
              <div className="mt-1 flex flex-wrap gap-1">
                {(NEXT_ACTIONS[p.status] ?? [])
                  .filter((a) => (['approve', 'reject_internal'].includes(a) ? can('proposal.approve') : can('deal.update')))
                  .map((a) => (
                    <Button key={a} size="sm" variant="ghost" onClick={() => act(p, a)}>
                      {label(a)}
                    </Button>
                  ))}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-gray-500">No proposals yet</p>
      )}
      <Modal open={creating} title="New proposal" onClose={() => setCreating(false)}>
        <form onSubmit={create.submit} className="space-y-3">
          <ErrorBox error={create.err} />
          <Field label="Title"><Input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} required /></Field>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Amount (₹)"><Input type="number" min={0} value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
            <Field label="Valid until"><Input type="date" value={f.valid_until} onChange={(e) => setF({ ...f, valid_until: e.target.value })} /></Field>
          </div>
          <Field label="Document link"><Input type="url" value={f.link_url} onChange={(e) => setF({ ...f, link_url: e.target.value })} placeholder="https://…" /></Field>
          <Field label="Notes"><Textarea value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
          <Button variant="primary" type="submit" busy={create.busy}>Create draft</Button>
        </form>
      </Modal>
    </Card>
  );
}
