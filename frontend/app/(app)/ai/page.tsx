'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useApi, useSession } from '@/lib/session';
import { dt, label } from '@/lib/format';
import { Button, Card, ErrorBox, Field, PageHeader, Spinner, Tabs, Textarea } from '@/components/ui';
import { ProposalList } from '@/components/ai-panel';

export default function AiPage() {
  const { can, boot } = useSession();
  const [tab, setTab] = useState('copilot');
  const tabs = [
    { key: 'copilot', label: 'Analytics copilot' },
    { key: 'approvals', label: 'Approvals' },
    ...(can('automation.manage') ? [{ key: 'agent', label: 'Automation designer' }] : []),
  ];
  return (
    <div className="max-w-4xl">
      <PageHeader title="AI assistant" subtitle="Answers use only data you are allowed to see. Changes are proposed, never applied without approval. Every call is logged." />
      {!boot?.ai?.enabled ? (
        <Card>
          <p className="text-gray-600">AI features are disabled for this workspace. An administrator can enable them under Admin → Settings → AI.</p>
        </Card>
      ) : (
        <>
          <Tabs tabs={tabs} value={tab} onChange={setTab} />
          {tab === 'copilot' && <Ask path="/ai/copilot" field="question" placeholder="e.g. Which sources produced qualified leads this month, and where are follow-ups slipping?" />}
          {tab === 'agent' && <Ask path="/ai/automation-agent" field="goal" placeholder="e.g. Remind the owner when a proposal has had no response for 3 working days" />}
          {tab === 'approvals' && <Approvals />}
        </>
      )}
    </div>
  );
}

function Ask({ path, field, placeholder }: { path: string; field: string; placeholder: string }) {
  const [q, setQ] = useState('');
  const [out, setOut] = useState<any>(null);
  const [err, setErr] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Card>
      <form
        className="space-y-3"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setErr(null);
          try {
            setOut(await api(path, { body: { [field]: q } }));
          } catch (x) {
            setErr(x);
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field label={field === 'question' ? 'Ask a question about your sales data' : 'Describe the automation you want'}>
          <Textarea rows={3} value={q} onChange={(e) => setQ(e.target.value)} placeholder={placeholder} required minLength={3} />
        </Field>
        <Button variant="primary" type="submit" busy={busy}>
          {field === 'question' ? 'Ask' : 'Design rule'}
        </Button>
      </form>
      <ErrorBox error={err} />
      {out && (
        <div className="mt-4 rounded-md bg-gray-50 p-3">
          <div className="whitespace-pre-wrap">{out.output}</div>
          {out.tool_calls?.length > 0 && <div className="mt-2 text-xs text-gray-500">Data looked up: {out.tool_calls.map((t: any) => label(t.name)).join(', ')}</div>}
          <ProposalList proposals={out.proposals ?? []} />
        </div>
      )}
    </Card>
  );
}

function Approvals() {
  const { data, error, reload } = useApi<any[]>('/ai/approvals', { status: 'pending' });
  const { data: recent } = useApi<any[]>('/ai/approvals');
  if (!data) return <Spinner />;
  return (
    <div className="space-y-4">
      <ErrorBox error={error} />
      <Card title={`Pending (${data.length})`}>
        {data.length ? <ProposalList proposals={data} onDecided={reload} /> : <p className="text-gray-500">Nothing waiting for approval</p>}
      </Card>
      <Card title="History">
        <ul className="space-y-1 text-xs">
          {(recent ?? []).filter((a) => a.status !== 'pending').slice(0, 50).map((a) => (
            <li key={a.id}>
              {dt(a.created_at)} · {label(a.feature)} · {label(a.tool.replace('propose_', ''))} · <b>{a.status}</b> {a.decided_by_name ? `by ${a.decided_by_name}` : ''} (requested by {a.requested_by_name})
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
