'use client';
import Link from 'next/link';
import { useState } from 'react';
import { useApi, useSession } from '@/lib/session';
import { inr, label, minutes, num } from '@/lib/format';
import { Card, ErrorBox, Input, PageHeader, Select, Spinner } from '@/components/ui';
import { CampaignCards } from '@/components/sales';
import { ColumnChart, HBarChart, StackedBars, StatTile } from '@/components/charts';

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const monthStart = () => today().slice(0, 8) + '01';
const PRESETS: Record<string, () => [string, string]> = {
  today: () => [today(), today()],
  this_month: () => [monthStart(), today()],
  last_30: () => {
    const d = new Date(Date.now() - 29 * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    return [d, today()];
  },
  this_quarter: () => {
    const t = today();
    const m = Math.floor((+t.slice(5, 7) - 1) / 3) * 3 + 1;
    return [`${t.slice(0, 4)}-${String(m).padStart(2, '0')}-01`, t];
  },
};

export default function Dashboard() {
  const { me, users } = useSession();
  const [preset, setPreset] = useState('this_month');
  const [range, setRange] = useState<[string, string]>(PRESETS.this_month());
  const [owner, setOwner] = useState('');
  const { data: d, error, loading } = useApi<any>('/dashboard/summary', { from: range[0], to: range[1], owner_id: owner || undefined });

  const setP = (p: string) => {
    setPreset(p);
    if (PRESETS[p]) setRange(PRESETS[p]());
  };
  const t = d?.tiles ?? {};
  const sales = users.filter((u: any) => u.is_sales);

  return (
    <div>
      <PageHeader
        title={d ? `${label(d.level)} dashboard` : 'Dashboard'}
        subtitle={d ? `${d.filters.from} → ${d.filters.to} · ${d.timezone}` : undefined}
      />
      {/* Filters: one row above the charts */}
      <div className="mb-4 flex flex-wrap items-end gap-2">
        <Select
          aria-label="Date range"
          className="w-auto"
          value={preset}
          onChange={(e) => setP(e.target.value)}
          options={[
            { value: 'today', label: 'Today' },
            { value: 'this_month', label: 'This month' },
            { value: 'last_30', label: 'Last 30 days' },
            { value: 'this_quarter', label: 'This quarter' },
            { value: 'custom', label: 'Custom…' },
          ]}
        />
        {preset === 'custom' && (
          <>
            <Input type="date" aria-label="From" className="w-auto" value={range[0]} onChange={(e) => setRange([e.target.value, range[1]])} />
            <Input type="date" aria-label="To" className="w-auto" value={range[1]} onChange={(e) => setRange([range[0], e.target.value])} />
          </>
        )}
        {me?.scope !== 'own' && (
          <Select aria-label="Salesperson" className="w-auto" value={owner} onChange={(e) => setOwner(e.target.value)} placeholder="All salespeople" options={sales.map((u: any) => ({ value: u.id, label: u.full_name }))} />
        )}
      </div>
      <div className="mb-4">
        <CampaignCards from={range[0]} to={range[1]} owner={owner} />
      </div>
      <ErrorBox error={error} />
      {loading && !d ? (
        <Spinner />
      ) : d ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatTile label="New leads" value={num(t.new_leads?.value)} href={t.new_leads?.drill?.href} sub={`${num(t.total_leads?.value)} total to date`} />
            <StatTile
              label="Unassigned leads"
              value={num(t.unassigned_leads?.value)}
              href={t.unassigned_leads?.drill?.href}
              tone={t.unassigned_leads?.value ? 'critical' : 'good'}
              sub={t.unassigned_leads?.oldest?.[0] ? `Oldest: ${t.unassigned_leads.oldest[0].full_name}` : 'All leads have an owner'}
            />
            <StatTile label="Missing next action" value={num(t.missing_next_action?.value)} href={t.missing_next_action?.drill?.href} tone={t.missing_next_action?.value ? 'warning' : 'good'} sub="Active leads with no follow-up" />
            <StatTile label="Overdue follow-ups" value={num(t.overdue_followups?.value)} href={t.overdue_followups?.drill?.href} tone={t.overdue_followups?.value ? 'critical' : 'good'} />
            <StatTile
              label="First response (median)"
              value={minutes(t.first_response?.median_minutes)}
              href={t.first_response?.drill?.href}
              sub={`P90 ${minutes(t.first_response?.p90_minutes)} · ${t.first_response?.within_sla ?? 0}/${t.first_response?.responded ?? 0} within ${t.first_response?.sla_minutes}m SLA · ${t.first_response?.pending ?? 0} awaiting`}
            />
            <StatTile label="Open pipeline" value={inr(t.pipeline_by_stage?.total_amount, true)} href={t.pipeline_by_stage?.drill?.href} sub={`${num(t.pipeline_by_stage?.total_count)} deals · weighted ${inr(t.pipeline_by_stage?.total_weighted, true)}`} />
            <StatTile label="Won deals" value={num(t.won_deals?.count)} href={t.won_deals?.drill?.href} sub={`Booked ${inr(t.won_deals?.booked_value, true)}`} />
            <StatTile label="Close date overdue" value={num(t.expected_closures?.overdue?.count)} href={t.expected_closures?.overdue?.drill?.href} tone={t.expected_closures?.overdue?.count ? 'warning' : 'good'} sub="Open deals past expected close" />
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <HBarChart
              title="Open pipeline by stage"
              valueHeader="Amount"
              rows={(t.pipeline_by_stage?.rows ?? []).map((r: any) => ({
                key: r.stage_id,
                label: r.stage_name,
                value: r.amount ?? r.count,
                display: r.amount !== undefined && r.amount !== null ? inr(r.amount, true) : String(r.count),
                detail: `${r.count} deal${r.count === 1 ? '' : 's'}${r.weighted !== undefined ? ` · weighted ${inr(r.weighted, true)}` : ''}`,
                href: r.drill?.href,
              }))}
              empty="No open deals"
            />
            <ColumnChart
              title="Expected closures by month"
              valueHeader="Amount"
              rows={(t.expected_closures?.months ?? []).map((m: any) => ({
                key: m.month,
                label: new Date(m.month + '-01T00:00:00').toLocaleDateString('en-IN', { month: 'short', year: '2-digit' }),
                value: m.amount ?? m.count,
                display: m.amount !== undefined && m.amount !== null ? inr(m.amount, true) : String(m.count),
                detail: `${m.count} deals${m.weighted !== undefined ? ` · weighted ${inr(m.weighted, true)}` : ''}`,
                href: m.drill?.href,
              }))}
            />
            <HBarChart
              title="Leads by lifecycle status"
              valueHeader="Leads"
              rows={(t.lifecycle?.rows ?? []).map((r: any) => ({ key: r.status, label: label(r.status), value: r.count, href: `/leads?status=${r.status}&created_from=${d.filters.from}&created_to=${d.filters.to}${owner ? `&owner_id=${owner}` : ''}` }))}
              note="Leads created in the selected period"
            />
            <StackedBars
              title="Overdue follow-ups by owner and age"
              segments={[
                { key: 'age_0_1', label: '0–1 days' },
                { key: 'age_2_7', label: '2–7 days' },
                { key: 'age_8_plus', label: '8+ days' },
              ]}
              rows={(t.overdue_followups?.by_owner ?? []).map((r: any) => ({ key: r.owner_id ?? 'none', label: r.owner_name ?? 'Unassigned', values: r }))}
            />
            <HBarChart
              title="Sales activity"
              valueHeader="Count"
              rows={(t.activity_summary?.by_type ?? []).map((r: any) => ({ key: r.activity_type, label: label(r.activity_type), value: r.count }))}
              note={
                <>
                  {num(t.activity_summary?.tasks_completed)} follow-ups completed ·{' '}
                  <Link className="text-brand-700 hover:underline" href={t.activity_summary?.drill?.href ?? '/tasks'}>
                    view
                  </Link>
                </>
              }
            />
            {t.revenue && (
              <Card title="Revenue">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                  <StatTile label="Booked (won)" value={inr(t.revenue.booked, true)} />
                  <StatTile label="Invoiced (verified)" value={inr(t.revenue.invoiced_verified, true)} sub={`+ ${inr(t.revenue.invoiced_manual, true)} manual`} />
                  <StatTile label="Collected (verified)" value={inr(t.revenue.collected_verified, true)} sub={`+ ${inr(t.revenue.collected_manual, true)} manual`} />
                </div>
                {t.revenue.note && <p className="mt-3 text-xs text-amber-800">⚠ {t.revenue.note}</p>}
              </Card>
            )}
          </div>

          {(t.team_scorecard || t.my_scorecard) && (
            <Card title={t.team_scorecard ? 'Team scorecard' : 'My scorecard'}>
              <div className="-mx-4 overflow-x-auto sm:mx-0">
                <table className="min-w-full text-left">
                  <thead>
                    <tr className="border-b text-xs text-gray-500">
                      {['Salesperson', 'Assigned', 'Handled', 'Median response', 'Meetings', 'Proposals', 'Wins', 'Revenue', 'Lead→deal', 'Win rate'].map((h) => (
                        <th key={h} className="px-3 py-2 font-medium">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {(t.team_scorecard ?? t.my_scorecard).rows.map((r: any) => (
                      <tr key={r.user_id} className="tabular border-b border-gray-100">
                        <td className="px-3 py-2">{r.drill?.href ? <Link className="text-brand-700 hover:underline" href={r.drill.href}>{r.full_name}</Link> : r.full_name}</td>
                        <td className="px-3 py-2">{r.leads_assigned}{r.targets?.new_leads ? ` / ${r.targets.new_leads}` : ''}</td>
                        <td className="px-3 py-2">{r.leads_handled}</td>
                        <td className="px-3 py-2">{minutes(r.response_median_minutes)}</td>
                        <td className="px-3 py-2">{r.meetings}{r.targets?.meetings ? ` / ${r.targets.meetings}` : ''}</td>
                        <td className="px-3 py-2">{r.proposals_sent}</td>
                        <td className="px-3 py-2">{r.wins}</td>
                        <td className="px-3 py-2">{inr(r.revenue_booked, true)}{r.targets?.revenue ? ` / ${inr(r.targets.revenue, true)}` : ''}</td>
                        <td className="px-3 py-2">{r.lead_to_deal_rate === null ? '—' : `${Math.round(r.lead_to_deal_rate * 100)}%`}</td>
                        <td className="px-3 py-2">{r.win_rate === null ? '—' : `${Math.round(r.win_rate * 100)}%`}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
        </div>
      ) : null}
    </div>
  );
}
