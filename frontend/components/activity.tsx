'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useApi, useSession } from '@/lib/session';
import { dt, label, toLocalInput } from '@/lib/format';
import { lookup, TASK_TYPES } from '@/lib/options';
import { Badge, Button, Card, Empty, ErrorBox, Field, Input, Modal, Select, StatusBadge, Textarea } from './ui';

type Ref = { type: 'lead' | 'deal' | 'organization' | 'contact'; id: string };
const ICON: Record<string, string> = { call: '📞', meeting: '👥', email: '✉', whatsapp: '💬', sms: '✉', note: '📝', enquiry: '📥', stage_change: '➜', status_change: '➜', system: '⚙' };

function NextActionFields({ value, onChange }: { value: any; onChange: (v: any) => void }) {
  return (
    <fieldset className="rounded-md border border-gray-200 p-3">
      <legend className="px-1 text-xs font-medium text-gray-700">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked ? { subject: 'Follow up', due_at: toLocalInput(new Date(Date.now() + 86400000)), task_type: 'follow_up' } : null)} />
          Set next action
        </label>
      </legend>
      {value && (
        <div className="grid gap-2 sm:grid-cols-3">
          <div className="sm:col-span-3">
            <Field label="What">
              <Input value={value.subject} onChange={(e) => onChange({ ...value, subject: e.target.value })} required minLength={2} />
            </Field>
          </div>
          <Field label="When">
            <Input type="datetime-local" value={value.due_at} onChange={(e) => onChange({ ...value, due_at: e.target.value })} required />
          </Field>
          <Field label="Type">
            <Select value={value.task_type} onChange={(e) => onChange({ ...value, task_type: e.target.value })} options={TASK_TYPES} />
          </Field>
        </div>
      )}
    </fieldset>
  );
}
const naBody = (na: any) => (na ? { subject: na.subject, due_at: new Date(na.due_at).toISOString(), task_type: na.task_type } : null);

export function LogActivityModal({ open, refObj, onClose, onDone, defaultType = 'call' }: { open: boolean; refObj: Ref; onClose: () => void; onDone: () => void; defaultType?: string }) {
  const [f, setF] = useState<any>({ activity_type: defaultType, direction: 'outbound', outcome: '', body: '', subject: '', duration_min: '', occurred_at: toLocalInput(new Date()) });
  const [na, setNa] = useState<any>({ subject: 'Follow up', due_at: toLocalInput(new Date(Date.now() + 86400000)), task_type: 'follow_up' });
  const [err, setErr] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const up = (k: string) => (e: any) => setF((s: any) => ({ ...s, [k]: e.target.value }));
  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api('/activities', {
        body: {
          activity_type: f.activity_type,
          direction: f.activity_type === 'note' ? 'internal' : f.direction,
          subject: f.subject || null,
          body: f.body || null,
          outcome: f.outcome || null,
          duration_seconds: f.duration_min ? Math.round(Number(f.duration_min) * 60) : null,
          occurred_at: new Date(f.occurred_at).toISOString(),
          reference_type: refObj.type,
          reference_id: refObj.id,
          next_action: naBody(na),
        },
      });
      onDone();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal open={open} title="Log activity" onClose={onClose}>
      <form onSubmit={save} className="space-y-3">
        <ErrorBox error={err} />
        <div className="grid grid-cols-2 gap-2">
          <Field label="Type">
            <Select value={f.activity_type} onChange={up('activity_type')} options={['call', 'meeting', 'email', 'whatsapp', 'sms', 'note'].map((v) => ({ value: v, label: label(v) }))} />
          </Field>
          <Field label={f.activity_type === 'meeting' ? 'Meeting date and time' : 'Date and time'}>
            <Input type="datetime-local" value={f.occurred_at} max={toLocalInput(new Date())} onChange={up('occurred_at')} required />
          </Field>
          {f.activity_type !== 'note' && (
            <Field label="Direction">
              <Select value={f.direction} onChange={up('direction')} options={[{ value: 'outbound', label: 'Outbound' }, { value: 'inbound', label: 'Inbound' }]} />
            </Field>
          )}
          {f.activity_type !== 'note' && (
            <Field label="Outcome">
              <Select value={f.outcome} onChange={up('outcome')} placeholder="Select…" options={['connected', 'no_answer', 'busy', 'left_voicemail', 'wrong_number', 'meeting_booked', 'interested', 'not_interested', 'sent'].map((v) => ({ value: v, label: label(v) }))} />
            </Field>
          )}
          {['call', 'meeting'].includes(f.activity_type) && (
            <Field label="Duration (min)">
              <Input type="number" min={0} value={f.duration_min} onChange={up('duration_min')} />
            </Field>
          )}
        </div>
        <Field label="Notes">
          <Textarea rows={3} value={f.body} onChange={up('body')} />
        </Field>
        <NextActionFields value={na} onChange={setNa} />
        <Button variant="primary" type="submit" busy={busy} className="w-full sm:w-auto">
          Save
        </Button>
      </form>
    </Modal>
  );
}

export function CompleteTaskModal({ task, onClose, onDone }: { task: any; onClose: () => void; onDone: () => void }) {
  const { boot } = useSession();
  const [outcome, setOutcome] = useState('');
  const [notes, setNotes] = useState('');
  const [na, setNa] = useState<any>(null);
  const [err, setErr] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const outcomes = lookup(boot, 'task_outcome');
  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api(`/tasks/${task.id}/complete`, { body: { outcome, notes: notes || null, next_action: naBody(na) } });
      onDone();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal open={!!task} title={`Complete: ${task?.subject ?? ''}`} onClose={onClose}>
      <form onSubmit={save} className="space-y-3">
        <ErrorBox error={err} />
        <Field label="Outcome" required>
          {outcomes.length ? <Select value={outcome} onChange={(e) => setOutcome(e.target.value)} placeholder="Select…" options={outcomes} required /> : <Input value={outcome} onChange={(e) => setOutcome(e.target.value)} required />}
        </Field>
        <Field label="Notes">
          <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
        <NextActionFields value={na} onChange={setNa} />
        <Button variant="primary" type="submit" busy={busy}>
          Complete
        </Button>
      </form>
    </Modal>
  );
}

export function NewTaskModal({ open, refObj, onClose, onDone }: { open: boolean; refObj?: Ref; onClose: () => void; onDone: () => void }) {
  const { users, can } = useSession();
  const [f, setF] = useState<any>({ subject: '', task_type: 'follow_up', priority: 'medium', due_at: toLocalInput(new Date(Date.now() + 86400000)), owner_id: '' });
  const [err, setErr] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const up = (k: string) => (e: any) => setF((s: any) => ({ ...s, [k]: e.target.value }));
  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await api('/tasks', {
        body: { subject: f.subject, task_type: f.task_type, priority: f.priority, due_at: new Date(f.due_at).toISOString(), description: f.description || null, owner_id: f.owner_id || undefined, reference_type: refObj?.type, reference_id: refObj?.id },
      });
      onDone();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal open={open} title="New task" onClose={onClose}>
      <form onSubmit={save} className="space-y-3">
        <ErrorBox error={err} />
        <Field label="Subject" required>
          <Input value={f.subject} onChange={up('subject')} required minLength={2} />
        </Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Due">
            <Input type="datetime-local" value={f.due_at} onChange={up('due_at')} required />
          </Field>
          <Field label="Type">
            <Select value={f.task_type} onChange={up('task_type')} options={TASK_TYPES} />
          </Field>
          <Field label="Priority">
            <Select value={f.priority} onChange={up('priority')} options={['low', 'medium', 'high', 'urgent'].map((v) => ({ value: v, label: label(v) }))} />
          </Field>
          {can('lead.assign') && (
            <Field label="Owner">
              <Select value={f.owner_id} onChange={up('owner_id')} placeholder="Record owner" options={users.filter((u: any) => u.active).map((u: any) => ({ value: u.id, label: u.full_name }))} />
            </Field>
          )}
        </div>
        <Field label="Description">
          <Textarea value={f.description ?? ''} onChange={up('description')} />
        </Field>
        <Button variant="primary" type="submit" busy={busy}>
          Create task
        </Button>
      </form>
    </Modal>
  );
}

/** Activity timeline + open tasks for a record, with log / complete / add-task actions. */
export function Timeline({ refObj, canWrite = true, onChanged }: { refObj: Ref; canWrite?: boolean; onChanged?: () => void }) {
  const path = `/${refObj.type === 'organization' ? 'organizations' : refObj.type + 's'}/${refObj.id}/timeline`;
  const { data, error, reload } = useApi<any>(path);
  const [log, setLog] = useState<string | null>(null);
  const [task, setTask] = useState<any>(null);
  const [newTask, setNewTask] = useState(false);
  const done = () => {
    setLog(null);
    setTask(null);
    setNewTask(false);
    reload();
    onChanged?.();
  };
  const open = (data?.tasks ?? []).filter((t: any) => t.status === 'open');
  const closed = (data?.tasks ?? []).filter((t: any) => t.status !== 'open');
  return (
    <div className="space-y-4">
      <ErrorBox error={error} />
      {canWrite && (
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" onClick={() => setLog('call')}>📞 Log call</Button>
          <Button onClick={() => setLog('meeting')}>Log meeting</Button>
          <Button onClick={() => setLog('note')}>Add note</Button>
          <Button onClick={() => setNewTask(true)}>+ Task</Button>
        </div>
      )}
      <Card title={`Open tasks (${open.length})`}>
        {open.length ? (
          <ul className="divide-y divide-gray-100">
            {open.map((t: any) => {
              const overdue = t.due_at && new Date(t.due_at) < new Date();
              return (
                <li key={t.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <div>
                    <div className="font-medium">{t.subject}</div>
                    <div className={overdue ? 'text-xs font-medium text-red-700' : 'text-xs text-gray-500'}>
                      {overdue ? '⚠ Overdue · ' : ''}
                      {label(t.task_type)} · due {dt(t.due_at)} · {t.owner_name ?? 'unassigned'} <StatusBadge value={t.priority} />
                    </div>
                  </div>
                  {canWrite && (
                    <Button size="sm" onClick={() => setTask(t)}>
                      Complete
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <Empty>No open tasks — set a next action so this record does not go cold.</Empty>
        )}
      </Card>
      <Card title="Timeline">
        {!data?.activities?.length && !closed.length ? (
          <Empty>No activity yet</Empty>
        ) : (
          <ol className="relative space-y-4 border-l border-gray-200 pl-5">
            {[...(data?.activities ?? []).map((a: any) => ({ ...a, _k: 'a', _t: a.occurred_at })), ...closed.map((t: any) => ({ ...t, _k: 't', _t: t.completed_at ?? t.updated_at }))]
              .sort((a, b) => new Date(b._t).getTime() - new Date(a._t).getTime())
              .map((x: any) => (
                <li key={x._k + x.id}>
                  <span className="absolute -left-2.5 flex h-5 w-5 items-center justify-center rounded-full bg-white text-xs ring-1 ring-gray-200" aria-hidden>
                    {x._k === 't' ? '✓' : ICON[x.activity_type] ?? '•'}
                  </span>
                  {x._k === 'a' ? (
                    <div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium">{x.subject || label(x.activity_type)}</span>
                        {x.direction && x.direction !== 'internal' && <Badge>{x.direction}</Badge>}
                        {x.outcome && <Badge tone="blue">{label(x.outcome)}</Badge>}
                        {x.actor_kind !== 'user' && <Badge tone="violet">{x.actor_kind}</Badge>}
                      </div>
                      {x.body && <p className="mt-1 whitespace-pre-wrap text-gray-700">{x.body}</p>}
                      <div className="mt-0.5 text-xs text-gray-500">
                        {dt(x.occurred_at)} · {x.actor_name ?? 'System'}
                        {x.reference_type !== refObj.type ? ` · on ${x.reference_type}` : ''}
                      </div>
                    </div>
                  ) : (
                    <div>
                      <div className="font-medium">
                        Task {x.status === 'done' ? 'completed' : x.status}: {x.subject}
                      </div>
                      {x.outcome && <div className="text-gray-700">Outcome: {label(x.outcome)}{x.outcome_notes ? ` — ${x.outcome_notes}` : ''}</div>}
                      <div className="text-xs text-gray-500">{dt(x.completed_at ?? x.updated_at)}</div>
                    </div>
                  )}
                </li>
              ))}
          </ol>
        )}
      </Card>
      {log && <LogActivityModal open refObj={refObj} defaultType={log} onClose={() => setLog(null)} onDone={done} />}
      {task && <CompleteTaskModal task={task} onClose={() => setTask(null)} onDone={done} />}
      {newTask && <NewTaskModal open refObj={refObj} onClose={() => setNewTask(false)} onDone={done} />}
    </div>
  );
}
