'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useApi, useSession } from '@/lib/session';
import { dt, inr, label, num, toLocalInput } from '@/lib/format';
import { Badge, Button, Card, ErrorBox, Field, Input, KV, Modal, Select, Textarea, useFlash } from '@/components/ui';

export const CHANNELS = [
  { value: 'email', label: 'Email' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'linkedin', label: 'LinkedIn' },
];
export const STAGES = ['new', 'interested', 'demo_done', 'proposal_sent', 'closed_won', 'closed_lost'];
const stageOptions = STAGES.map((s) => ({ value: s, label: label(s) }));

/** Dashboard: one card per campaign channel, never merged. */
export function CampaignCards({ from, to, owner }: { from: string; to: string; owner: string }) {
  const { data, error } = useApi<any>('/dashboard/campaigns', { from, to, owner_id: owner || undefined });
  if (error) return <ErrorBox error={error} />;
  if (!data) return null;
  const qs = (channel: string, extra = '') => `/leads?campaign_source=${channel}&created_from=${from}&created_to=${to}${owner ? `&owner_id=${owner}` : ''}${extra}`;
  return (
    <div className="grid gap-3 md:grid-cols-3">
      {data.channels.map((c: any) => (
        <Card key={c.channel} title={`${CHANNELS.find((x) => x.value === c.channel)?.label} campaign`}>
          <dl className="grid grid-cols-3 gap-2 text-center">
            {[
              ['Total leads', c.total, ''],
              ['Interested', c.interested, '&interested=1'],
              ['Proposals sent', c.proposals_sent, '&proposal_sent=1'],
            ].map(([name, value, extra]) => (
              <Link key={name as string} href={qs(c.channel, extra as string)} className="rounded-md p-1 hover:bg-gray-50">
                <dd className="tabular text-2xl font-semibold">{num(value as number)}</dd>
                <dt className="text-xs text-gray-500">{name}</dt>
              </Link>
            ))}
          </dl>
          {c.activity && (
            <p className="mt-3 border-t pt-2 text-xs text-gray-600">
              Sent <b>{num(c.activity.sent)}</b> · Opened <b>{num(c.activity.opens)}</b> · Clicked <b>{num(c.activity.clicks)}</b> · Replied <b>{num(c.activity.replies)}</b>
            </p>
          )}
          {c.closed_value !== null && (
            <p className="mt-3 border-t pt-2 text-xs text-gray-600">
              Open proposals <b>{inr(c.open_proposal_value)}</b> · Closed revenue <b>{inr(c.closed_value)}</b>
            </p>
          )}
        </Card>
      ))}
    </div>
  );
}

function useSave(onDone: () => void) {
  const [err, setErr] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const save = async (e: React.FormEvent, fn: () => Promise<any>) => {
    e.preventDefault();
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
  };
  return { err, busy, save };
}

/** Lead page: pipeline stage and values, next actions, demo log and payment reminders. */
export function SalesCards({ lead, onDone }: { lead: any; onDone: (msg: string) => void }) {
  const { can } = useSession();
  const [modal, setModal] = useState<any>(null);
  const finish = (msg: string) => {
    setModal(null);
    onDone(msg);
  };
  const active = !lead.merged_into_id && lead.lifecycle_status !== 'disqualified' && !lead.pipeline_stage.startsWith('closed_');
  const money = can('deal.financials');
  return (
    <>
      <Card title="Pipeline & proposal" actions={(can('lead.update') || money) && !lead.merged_into_id && <Button size="sm" onClick={() => setModal({ type: 'sales' })}>Update</Button>}>
        <KV
          items={[
            ['Stage', <Badge key="s" tone={lead.pipeline_stage === 'closed_won' ? 'green' : lead.pipeline_stage === 'closed_lost' ? 'red' : 'blue'}>{label(lead.pipeline_stage)}</Badge>],
            ['Campaign channel', CHANNELS.find((c) => c.value === lead.campaign_source)?.label ?? null],
            ...(money
              ? ([
                  ['Quoted proposal value', lead.quoted_value === null ? null : inr(lead.quoted_value)],
                  ['Closed deal value', lead.closed_value === null ? null : inr(lead.closed_value)],
                  ['Payment', label(lead.payment_status)],
                  ['Payment link', lead.payment_link ? <a className="break-all text-brand-700" href={lead.payment_link} target="_blank" rel="noreferrer">{lead.payment_link}</a> : null],
                ] as Array<[string, React.ReactNode]>)
              : []),
          ]}
        />
      </Card>

      <Card title="Next action" actions={active && can('task.write') && <Button size="sm" onClick={() => setModal({ type: 'action' })}>Add</Button>}>
        {lead.open_actions?.length ? (
          <ul className="space-y-2">
            {lead.open_actions.map((a: any) => (
              <li key={a.id} className="flex items-start justify-between gap-2">
                <span>
                  {a.subject}
                  <span className="block text-xs text-gray-500">
                    {a.owner_name ?? 'No owner'} · due {dt(a.due_at, false)} {a.due_at && new Date(a.due_at) < new Date() && <Badge tone="red">Overdue</Badge>}
                  </span>
                </span>
                {active && can('task.write') && <Button size="sm" variant="ghost" onClick={() => setModal({ type: 'action', action: a })}>Edit</Button>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-gray-500">{active ? 'No next action set.' : 'This lead is no longer in the active pipeline.'}</p>
        )}
      </Card>

      <DemoCard lead={lead} onDone={onDone} />
      <FilesCard lead={lead} />
      {money && <ReminderCard lead={lead} />}

      {modal?.type === 'sales' && <SalesModal lead={lead} onClose={() => setModal(null)} onDone={() => finish('Pipeline updated')} />}
      {modal?.type === 'action' && <ActionModal lead={lead} action={modal.action} onClose={() => setModal(null)} onDone={() => finish('Next action saved')} />}
    </>
  );
}

function SalesModal({ lead, onClose, onDone }: { lead: any; onClose: () => void; onDone: () => void }) {
  const { can } = useSession();
  const money = can('deal.financials');
  const [f, setF] = useState<any>({
    pipeline_stage: lead.pipeline_stage, campaign_source: lead.campaign_source ?? '', quoted_value: lead.quoted_value ?? '', closed_value: lead.closed_value ?? '',
    payment_status: lead.payment_status, payment_link: lead.payment_link ?? '',
  });
  const up = (k: string) => (e: any) => setF((s: any) => ({ ...s, [k]: e.target.value }));
  const s = useSave(onDone);
  const submit = (e: React.FormEvent) =>
    s.save(e, () => {
      const body: any = {};
      if (can('lead.update')) {
        if (f.campaign_source) body.campaign_source = f.campaign_source;
        if (f.pipeline_stage !== lead.pipeline_stage) body.pipeline_stage = f.pipeline_stage;
      }
      if (money) {
        body.quoted_value = f.quoted_value === '' ? null : Number(f.quoted_value);
        if (f.pipeline_stage === 'closed_won') body.closed_value = f.closed_value === '' ? null : Number(f.closed_value);
        body.payment_link = f.payment_link.trim() || null;
        // Only send the status when it was changed, so a stage change can set it automatically.
        if (f.payment_status !== lead.payment_status) body.payment_status = f.payment_status;
      }
      return api(`/leads/${lead.id}/sales`, { method: 'PATCH', body });
    });
  return (
    <Modal open title="Pipeline & proposal" onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        <ErrorBox error={s.err} />
        {can('lead.update') && (
          <div className="grid grid-cols-2 gap-2">
            <Field label="Pipeline stage" hint={lead.converted_deal_id ? 'Follows the deal' : undefined}>
              <Select value={f.pipeline_stage} onChange={up('pipeline_stage')} options={stageOptions} disabled={!!lead.converted_deal_id} />
            </Field>
            <Field label="Campaign channel">
              <Select value={f.campaign_source} onChange={up('campaign_source')} placeholder="Not set" options={CHANNELS} />
            </Field>
          </div>
        )}
        {money && (
          <>
            <Field label="Quoted proposal value (₹)" required={f.pipeline_stage === 'proposal_sent'}>
              <Input type="number" min={0} step="0.01" value={f.quoted_value} onChange={up('quoted_value')} />
            </Field>
            {f.pipeline_stage === 'closed_won' && (
              <Field label="Closed deal value (₹)" required>
                <Input type="number" min={0} step="0.01" value={f.closed_value} onChange={up('closed_value')} />
              </Field>
            )}
            <Field label="Payment link">
              <Input type="url" placeholder="https://…" value={f.payment_link} onChange={up('payment_link')} />
            </Field>
            <Field label="Payment status">
              <Select value={f.payment_status} onChange={up('payment_status')} options={[{ value: 'not_applicable', label: 'Not applicable' }, { value: 'pending', label: 'Pending' }, { value: 'paid', label: 'Paid' }]} />
            </Field>
          </>
        )}
        <Button variant="primary" type="submit" busy={s.busy}>Save</Button>
      </form>
    </Modal>
  );
}

function ActionModal({ lead, action, onClose, onDone }: { lead: any; action?: any; onClose: () => void; onDone: () => void }) {
  const { users, me } = useSession();
  const [step, setStep] = useState(action?.subject ?? '');
  const [owner, setOwner] = useState(action?.owner_id ?? me?.id ?? '');
  const [mode, setMode] = useState(action ? 'date' : 'days');
  const [days, setDays] = useState('3');
  const [date, setDate] = useState(action?.due_at ? new Date(action.due_at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : '');
  const s = useSave(onDone);
  return (
    <Modal open title={action ? 'Edit next action' : 'Add next action'} onClose={onClose}>
      <form
        className="space-y-3"
        onSubmit={(e) =>
          s.save(e, () =>
            api(`/leads/${lead.id}/next-action`, {
              method: 'PUT',
              body: { task_id: action?.id ?? null, step, owner_id: owner, ...(mode === 'days' ? { due_in_days: Number(days) } : { due_date: date }) },
            }),
          )
        }
      >
        <ErrorBox error={s.err} />
        <Field label="Next action step" required>
          <Input list="action-steps" value={step} onChange={(e) => setStep(e.target.value)} required minLength={2} />
          <datalist id="action-steps">
            {['Call back', 'Send proposal', 'Follow up on proposal', 'Schedule demo', 'Send details by email', 'Follow up on payment'].map((x) => (
              <option key={x} value={x} />
            ))}
          </datalist>
        </Field>
        <Field label="Action owner" required>
          <Select value={owner} onChange={(e) => setOwner(e.target.value)} options={users.filter((u: any) => u.active !== false).map((u: any) => ({ value: u.id, label: u.full_name }))} />
        </Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Timeline">
            <Select value={mode} onChange={(e) => setMode(e.target.value)} options={[{ value: 'days', label: 'In a number of days' }, { value: 'date', label: 'On a date' }]} />
          </Field>
          {mode === 'days' ? (
            <Field label="Days" hint={`Due ${dt(new Date(Date.now() + Number(days || 0) * 86400000).toISOString(), false)}`}>
              <Input type="number" min={0} value={days} onChange={(e) => setDays(e.target.value)} required />
            </Field>
          ) : (
            <Field label="Due date">
              <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
            </Field>
          )}
        </div>
        <Button variant="primary" type="submit" busy={s.busy}>Save</Button>
      </form>
    </Modal>
  );
}

function DemoCard({ lead, onDone }: { lead: any; onDone: (msg: string) => void }) {
  const { can } = useSession();
  const { data, error, reload } = useApi<any[]>(`/leads/${lead.id}/demo-meetings`);
  const [open, setOpen] = useState(false);
  const [when, setWhen] = useState('');
  const [notes, setNotes] = useState('');
  const s = useSave(() => {
    setOpen(false);
    setNotes('');
    reload();
    onDone('Demo meeting logged');
  });
  return (
    <Card
      title="Demo meetings"
      actions={can('task.write') && !lead.merged_into_id && <Button size="sm" onClick={() => { setWhen(toLocalInput(new Date())); setOpen(true); }}>Log demo</Button>}
    >
      <ErrorBox error={error} />
      {data?.length ? (
        <ul className="space-y-3">
          {data.map((d) => (
            <li key={d.id}>
              <div className="text-xs text-gray-500">
                {dt(d.meeting_datetime)} · {d.created_by_name ?? 'System'}
              </div>
              <div className="whitespace-pre-wrap">{d.notes}</div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-gray-500">No demos logged.</p>
      )}
      {open && (
        <Modal open title="Log demo meeting" onClose={() => setOpen(false)}>
          <form className="space-y-3" onSubmit={(e) => s.save(e, () => api(`/leads/${lead.id}/demo-meetings`, { body: { meeting_datetime: new Date(when).toISOString(), notes } }))}>
            <ErrorBox error={s.err} />
            <Field label="Meeting date & time" required>
              <Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} required />
            </Field>
            <Field label="Meeting notes" required>
              <Textarea rows={5} value={notes} onChange={(e) => setNotes(e.target.value)} required minLength={2} />
            </Field>
            <Button variant="primary" type="submit" busy={s.busy}>Save</Button>
          </form>
        </Modal>
      )}
    </Card>
  );
}

function ReminderCard({ lead }: { lead: any }) {
  const { data, reload } = useApi<any>(`/leads/${lead.id}/payment-reminders`);
  useEffect(() => {
    reload();
  }, [lead.payment_status, lead.pipeline_stage, reload]);
  if (!data || (lead.payment_status === 'not_applicable' && !data.items.length)) return null;
  const waiting = lead.pipeline_stage === 'proposal_sent' && lead.payment_status === 'pending';
  const blocker = !waiting
    ? null
    : !data.enabled
      ? 'Reminders are switched off (Admin → Configuration → SLAs & policies).'
      : !data.email_connected
        ? 'No email connection is set up (Admin → Integrations).'
        : !lead.email
          ? 'This lead has no email address.'
          : !lead.payment_link
            ? 'Add a payment link to start reminders.'
            : lead.consent_status === 'opt_out'
              ? 'This person has opted out of messages.'
              : null;
  return (
    <Card title="Payment reminders">
      {waiting ? (
        <p className={blocker ? 'text-amber-800' : 'text-gray-600'}>{blocker ?? `Every ${data.interval_days} day(s), up to ${data.max_reminders} emails, until paid.`}</p>
      ) : (
        <p className="text-gray-500">Stopped: {lead.payment_status === 'paid' ? 'payment received' : label(lead.pipeline_stage)}.</p>
      )}
      {data.items.length > 0 && (
        <ul className="mt-2 space-y-1 text-xs">
          {data.items.map((r: any) => (
            <li key={r.id}>
              <Badge tone={r.status === 'sent' ? 'green' : 'red'}>{label(r.status)}</Badge> {dt(r.sent_at)} to {r.recipient_email}
              {r.error && <span className="text-red-700"> — {r.error}</span>}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** Admin: reminder schedule and wording. */
export function ReminderSettings({ value, onSaved }: { value: any; onSaved: () => void }) {
  const [f, setF] = useState<any>(value);
  const { flash, node } = useFlash();
  const s = useSave(() => {
    flash('Payment reminders saved');
    onSaved();
  });
  return (
    <Card title="Payment reminders (email)">
      <form
        className="space-y-3"
        onSubmit={(e) => s.save(e, () => api('/config/settings/payment_reminders', { method: 'PUT', body: { value: { ...f, interval_days: Number(f.interval_days), max_reminders: Number(f.max_reminders) } } }))}
      >
        <ErrorBox error={s.err} />
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} /> Send reminders automatically
        </label>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Days between reminders">
            <Input type="number" min={1} max={90} value={f.interval_days} onChange={(e) => setF({ ...f, interval_days: e.target.value })} required />
          </Field>
          <Field label="Maximum reminders">
            <Input type="number" min={1} max={50} value={f.max_reminders} onChange={(e) => setF({ ...f, max_reminders: e.target.value })} required />
          </Field>
        </div>
        <Field label="Subject">
          <Input value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} required />
        </Field>
        <Field label="Message" hint="Placeholders: {{name}} {{company}} {{amount}} {{payment_link}}">
          <Textarea rows={8} value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} required />
        </Field>
        <Button variant="primary" type="submit" busy={s.busy}>Save</Button>
      </form>
      {node}
    </Card>
  );
}

/** Admin: email sent to the client before a scheduled meeting. */
export function MeetingReminderSettings({ value, onSaved }: { value: any; onSaved: () => void }) {
  const [f, setF] = useState<any>(value);
  const { flash, node } = useFlash();
  const s = useSave(() => {
    flash('Meeting reminders saved');
    onSaved();
  });
  return (
    <Card title="Meeting reminders to clients (email)">
      <form
        className="space-y-3"
        onSubmit={(e) => s.save(e, () => api('/config/settings/meeting_reminders', { method: 'PUT', body: { value: { ...f, hours_before: Number(f.hours_before) } } }))}
      >
        <ErrorBox error={s.err} />
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} /> Send reminders automatically
        </label>
        <Field label="Hours before the meeting" hint="Applies to open tasks of type Meeting">
          <Input type="number" min={1} max={168} value={f.hours_before} onChange={(e) => setF({ ...f, hours_before: e.target.value })} required />
        </Field>
        <Field label="Subject">
          <Input value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} required />
        </Field>
        <Field label="Message" hint="Placeholders: {{name}} {{when}}">
          <Textarea rows={8} value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} required />
        </Field>
        <Button variant="primary" type="submit" busy={s.busy}>Save</Button>
      </form>
      {node}
    </Card>
  );
}

/** Documents attached to a lead (proposals, briefs, screenshots). */
function FilesCard({ lead }: { lead: any }) {
  const { can } = useSession();
  const { data, error, reload } = useApi<any[]>('/files', { entity_type: 'lead', entity_id: lead.id });
  const [err, setErr] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  async function upload(e: React.ChangeEvent<HTMLInputElement>) {
    const input = e.target;
    const file = input.files?.[0];
    if (!file) return;
    setErr(null);
    setBusy(true);
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error('Files can be at most 20 MB');
      const form = new FormData();
      form.append('entity_type', 'lead');
      form.append('entity_id', lead.id);
      form.append('file', file);
      await api('/files', { form });
      reload();
    } catch (x) {
      setErr(x);
    } finally {
      input.value = '';
      setBusy(false);
    }
  }
  const download = async (id: string) => {
    setErr(null);
    try {
      window.location.assign((await api<any>(`/files/${id}/url`)).url);
    } catch (x) {
      setErr(x);
    }
  };
  return (
    <Card title="Files">
      <ErrorBox error={err || error} />
      {data?.length ? (
        <ul className="mb-2 space-y-1">
          {data.map((f: any) => (
            <li key={f.id}>
              <button type="button" className="break-all text-left text-brand-700 hover:underline" onClick={() => download(f.id)}>{f.filename}</button>
              <span className="text-xs text-gray-500"> · {Math.max(1, Math.round(f.size_bytes / 1024))} KB · {f.uploaded_by_name ?? 'System'} · {dt(f.created_at)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mb-2 text-gray-500">No files yet.</p>
      )}
      {can('file.upload') && <input type="file" aria-label="Upload a file" disabled={busy} onChange={upload} className="w-full text-sm" />}
      {busy && <p className="mt-1 text-xs text-gray-500">Uploading…</p>}
    </Card>
  );
}
