'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useApi, useSession } from '@/lib/session';
import { inr, label } from '@/lib/format';
import { Button, Card, ErrorBox, Field, Input, PageHeader, Select, Table, useFlash } from '@/components/ui';

const METRICS = ['new_leads', 'leads_handled', 'meetings', 'proposals', 'wins', 'revenue'];
const ACTUAL: Record<string, string> = { new_leads: 'leads_assigned', leads_handled: 'leads_handled', meetings: 'meetings', proposals: 'proposals_sent', wins: 'wins', revenue: 'revenue_booked' };

export default function Targets() {
  const { can, users } = useSession();
  const month = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 8) + '01';
  const [period, setPeriod] = useState(month);
  const { data: targets, reload } = useApi<any[]>('/targets', { period_start: period });
  const end = (() => {
    const d = new Date(period + 'T00:00:00');
    d.setMonth(d.getMonth() + 1);
    d.setDate(0);
    return d.toLocaleDateString('en-CA');
  })();
  const { data: progress, error } = useApi<any>('/targets/progress', { from: period, to: end });
  const [f, setF] = useState<any>({ user_id: '', metric: 'new_leads', target_value: '' });
  const [err, setErr] = useState<any>(null);
  const { flash, node } = useFlash();
  const manage = can('target.manage');
  async function save(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    try {
      await api('/targets', { body: { period_type: 'month', period_start: period, user_id: f.user_id || null, metric: f.metric, target_value: Number(f.target_value), currency: f.metric === 'revenue' ? 'INR' : null } });
      flash('Target saved');
      reload();
    } catch (x) {
      setErr(x);
    }
  }
  return (
    <div className="space-y-4">
      <PageHeader title="Targets" subtitle="Monthly targets per salesperson and progress against them." />
      <Input type="month" className="w-auto" aria-label="Month" value={period.slice(0, 7)} onChange={(e) => e.target.value && setPeriod(e.target.value + '-01')} />
      <Card title="Progress">
        <ErrorBox error={error} />
        <div className="-mx-4 overflow-x-auto sm:mx-0">
          <table className="min-w-full text-left">
            <thead>
              <tr className="border-b text-xs text-gray-500">
                <th className="px-3 py-2 font-medium">Salesperson</th>
                {METRICS.map((m) => (
                  <th key={m} className="px-3 py-2 font-medium">{label(m)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(progress?.rows ?? []).map((r: any) => (
                <tr key={r.user_id} className="tabular border-b border-gray-100">
                  <td className="px-3 py-2">{r.full_name}</td>
                  {METRICS.map((m) => {
                    const actual = r[ACTUAL[m]] ?? 0;
                    const target = r.targets?.[m];
                    const pct = target ? Math.min(100, Math.round((actual / target) * 100)) : null;
                    const fmt = (v: number) => (m === 'revenue' ? inr(v, true) : v);
                    return (
                      <td key={m} className="px-3 py-2">
                        {fmt(actual)}
                        {target ? <span className="text-gray-500"> / {fmt(target)}</span> : null}
                        {pct !== null && (
                          <div className="mt-1 h-1.5 w-20 rounded bg-gray-100" role="meter" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={`${label(m)} ${pct}% of target`}>
                            <div className="h-1.5 rounded" style={{ width: `${pct}%`, background: pct >= 100 ? 'var(--status-good)' : 'var(--series-1)' }} />
                          </div>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      {manage && (
        <Card title="Set target">
          <ErrorBox error={err} />
          <form onSubmit={save} className="grid gap-2 sm:grid-cols-4 sm:items-end">
            <Field label="Salesperson"><Select value={f.user_id} onChange={(e) => setF({ ...f, user_id: e.target.value })} placeholder="Whole company" options={users.filter((u: any) => u.is_sales).map((u: any) => ({ value: u.id, label: u.full_name }))} /></Field>
            <Field label="Metric"><Select value={f.metric} onChange={(e) => setF({ ...f, metric: e.target.value })} options={METRICS.map((m) => ({ value: m, label: label(m) }))} /></Field>
            <Field label="Target"><Input type="number" min={0} value={f.target_value} onChange={(e) => setF({ ...f, target_value: e.target.value })} required /></Field>
            <Button variant="primary" type="submit">Save</Button>
          </form>
        </Card>
      )}
      <Card title="Targets this month">
        <Table
          rows={targets ?? []}
          empty="No targets set"
          columns={[
            { key: 'user_name', header: 'For', render: (t: any) => t.user_name ?? t.team_name ?? 'Company' },
            { key: 'metric', header: 'Metric', render: (t: any) => label(t.metric) },
            { key: 'target_value', header: 'Target', render: (t: any) => (t.metric === 'revenue' ? inr(t.target_value) : t.target_value) },
            ...(manage ? [{ key: 'x', header: '', render: (t: any) => <Button size="sm" variant="ghost" onClick={() => api(`/targets/${t.id}`, { method: 'DELETE' }).then(reload)}>Remove</Button> }] : []),
          ]}
        />
      </Card>
      {node}
    </div>
  );
}
