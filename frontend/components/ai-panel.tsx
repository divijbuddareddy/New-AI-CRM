'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';
import { label } from '@/lib/format';
import { Badge, Button, Card, ErrorBox, Field, Input, Modal, Select, Textarea } from './ui';

export function ProposalList({ proposals, onDecided }: { proposals: any[]; onDecided?: () => void }) {
  const [state, setState] = useState<Record<string, string>>({});
  const [err, setErr] = useState<any>(null);
  async function decide(id: string, decision: 'approve' | 'reject') {
    setErr(null);
    try {
      const r = await api(`/ai/approvals/${id}/decision`, { body: { decision } });
      setState((s) => ({ ...s, [id]: r.status }));
      onDecided?.();
    } catch (e) {
      setErr(e);
    }
  }
  if (!proposals?.length) return null;
  return (
    <div className="mt-3 space-y-2">
      <div className="text-xs font-medium text-gray-600">Proposed changes (nothing is applied until you approve)</div>
      <ErrorBox error={err} />
      {proposals.map((p) => {
        const id = p.approval_id ?? p.id;
        const st = state[id] ?? p.status;
        return (
          <div key={id} className="rounded-md border border-violet-200 bg-violet-50 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="violet">{label(p.tool.replace('propose_', ''))}</Badge>
              <Badge tone={st === 'executed' ? 'green' : st === 'pending' ? 'amber' : 'gray'}>{st}</Badge>
            </div>
            <pre className="mt-1 overflow-x-auto text-xs whitespace-pre-wrap text-gray-800">{summarize(p.tool, p.args)}</pre>
            {p.rationale && <div className="mt-1 text-xs text-gray-600">Why: {p.rationale}</div>}
            {st === 'pending' && (
              <div className="mt-2 flex gap-2">
                <Button size="sm" variant="primary" onClick={() => decide(id, 'approve')}>
                  Approve
                </Button>
                <Button size="sm" onClick={() => decide(id, 'reject')}>
                  Reject
                </Button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function summarize(tool: string, a: any) {
  if (tool === 'propose_task') return `Task: ${a.subject}\nDue: ${new Date(a.due_at).toLocaleString('en-IN')} (${a.task_type})`;
  if (tool === 'propose_lead_update') return Object.entries({ ...(a.qualification ?? {}), ...(a.priority ? { priority: a.priority } : {}) }).map(([k, v]) => `${label(k)}: ${v}`).join('\n');
  if (tool === 'propose_automation_rule') return `${a.name}\nTrigger: ${a.trigger_event}\nActions: ${(a.actions ?? []).map((x: any) => x.type).join(', ')}`;
  return JSON.stringify(a, null, 2);
}

/** AI assistant actions for a lead or deal. Every call is permission-checked and audited server-side. */
export function AiPanel({ refType, refId, onChanged }: { refType: 'lead' | 'deal'; refId: string; onChanged?: () => void }) {
  const { boot, can } = useSession();
  const [out, setOut] = useState<any>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<any>(null);
  const [draft, setDraft] = useState(false);
  const [extract, setExtract] = useState(false);
  if (!can('ai.use')) return null;
  if (!boot?.ai?.enabled)
    return (
      <Card title="✦ AI assistant">
        <p className="text-gray-500">AI features are turned off. An administrator can enable them under Admin → Settings → AI.</p>
      </Card>
    );
  const f = boot.ai.features ?? {};
  async function run(key: string, fn: () => Promise<any>) {
    setBusy(key);
    setErr(null);
    try {
      setOut({ key, ...(await fn()) });
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  }
  const ref = { reference_type: refType, reference_id: refId };
  return (
    <Card title="✦ AI assistant">
      <div className="flex flex-wrap gap-2">
        {refType === 'lead' && f.lead_summary !== false && (
          <Button size="sm" busy={busy === 'summary'} onClick={() => run('summary', () => api(`/ai/leads/${refId}/summary`, { method: 'POST' }))}>
            Summarize
          </Button>
        )}
        {refType === 'lead' && f.lead_scoring !== false && (
          <Button size="sm" busy={busy === 'score'} onClick={() => run('score', () => api(`/ai/leads/${refId}/score`))}>
            Score
          </Button>
        )}
        {refType === 'lead' && f.qualification_assistant !== false && (
          <Button size="sm" busy={busy === 'qual'} onClick={() => run('qual', () => api(`/ai/leads/${refId}/qualification`, { method: 'POST' }))}>
            Qualification gaps
          </Button>
        )}
        {f.next_best_action !== false && (
          <Button size="sm" busy={busy === 'nba'} onClick={() => run('nba', () => api('/ai/next-best-action', { body: ref }))}>
            Next best action
          </Button>
        )}
        {f.meeting_prep !== false && (
          <Button size="sm" busy={busy === 'prep'} onClick={() => run('prep', () => api('/ai/meeting-prep', { body: ref }))}>
            Meeting prep
          </Button>
        )}
        {f.message_drafting !== false && (
          <Button size="sm" onClick={() => setDraft(true)}>
            Draft message
          </Button>
        )}
        {f.call_extraction !== false && (
          <Button size="sm" onClick={() => setExtract(true)}>
            Extract from call notes
          </Button>
        )}
      </div>
      <ErrorBox error={err} />
      {out && (
        <div className="mt-3 rounded-md bg-gray-50 p-3">
          {out.key === 'score' ? (
            <div>
              <div className="flex items-baseline gap-2">
                <span className="tabular text-2xl font-semibold">{out.score}</span>
                <Badge tone={out.band === 'hot' ? 'red' : out.band === 'warm' ? 'amber' : 'gray'}>{out.band}</Badge>
                <span className="text-xs text-gray-500">explainable rules model ({out.model})</span>
              </div>
              <ul className="mt-2 space-y-0.5 text-xs">
                {out.factors.map((x: any) => (
                  <li key={x.key} className="tabular">
                    <span className={x.points >= 0 ? 'text-green-700' : 'text-red-700'}>{x.points >= 0 ? `+${x.points}` : x.points}</span> {x.label}
                  </li>
                ))}
              </ul>
            </div>
          ) : out.key === 'qual' && out.data ? (
            <div className="space-y-2">
              <p>{out.data.assessment}</p>
              {out.data.questions?.length > 0 && (
                <div>
                  <div className="text-xs font-medium text-gray-600">Ask next</div>
                  <ul className="list-disc pl-5">
                    {out.data.questions.map((q: string) => (
                      <li key={q}>{q}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : (
            <div className="whitespace-pre-wrap">{out.output}</div>
          )}
          {out.note && <div className="mt-2 text-xs text-gray-500">{out.note}</div>}
          {out.provider && <div className="mt-2 text-xs text-gray-400">via {out.provider}{out.model && out.model !== 'mock' ? ` · ${out.model}` : ''} · logged for audit</div>}
          <ProposalList proposals={out.proposals ?? []} onDecided={onChanged} />
        </div>
      )}
      <Modal open={draft} title="Draft a message" onClose={() => setDraft(false)}>
        <DraftForm
          onSubmit={(b) => {
            setDraft(false);
            run('draft', () => api('/ai/draft-message', { body: { ...ref, ...b } }));
          }}
        />
      </Modal>
      <Modal open={extract} title="Extract notes from a call" onClose={() => setExtract(false)}>
        <ExtractForm
          onSubmit={(transcript) => {
            setExtract(false);
            run('extract', () => api('/ai/call-extraction', { body: { ...ref, transcript } }));
          }}
        />
      </Modal>
    </Card>
  );
}

function DraftForm({ onSubmit }: { onSubmit: (b: any) => void }) {
  const [channel, setChannel] = useState('whatsapp');
  const [tone, setTone] = useState('friendly');
  const [purpose, setPurpose] = useState('');
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({ channel, tone, purpose });
      }}
    >
      <div className="grid grid-cols-2 gap-2">
        <Field label="Channel">
          <Select value={channel} onChange={(e) => setChannel(e.target.value)} options={[{ value: 'whatsapp', label: 'WhatsApp' }, { value: 'email', label: 'Email' }]} />
        </Field>
        <Field label="Tone">
          <Select value={tone} onChange={(e) => setTone(e.target.value)} options={['friendly', 'formal', 'concise'].map((v) => ({ value: v, label: label(v) }))} />
        </Field>
      </div>
      <Field label="Purpose" hint="e.g. Share the proposal and ask for a review call">
        <Input value={purpose} onChange={(e) => setPurpose(e.target.value)} required minLength={3} />
      </Field>
      <p className="text-xs text-gray-500">Drafts are never sent automatically.</p>
      <Button variant="primary" type="submit">
        Draft
      </Button>
    </form>
  );
}

function ExtractForm({ onSubmit }: { onSubmit: (t: string) => void }) {
  const [t, setT] = useState('');
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(t);
      }}
    >
      <Field label="Call transcript or rough notes" hint="Facts and commitments are extracted as proposals for your approval">
        <Textarea rows={8} value={t} onChange={(e) => setT(e.target.value)} required minLength={20} />
      </Field>
      <Button variant="primary" type="submit">
        Extract
      </Button>
    </form>
  );
}
