'use client';
import { useState } from 'react';
import { useApi, useSession } from '@/lib/session';
import { label } from '@/lib/format';
import { Card, ErrorBox, Input, PageHeader, Select, Spinner, Tabs } from '@/components/ui';
import { AutoTable, fmtCell } from '@/components/auto-table';

const REPORTS: Array<[string, string, string]> = [
  ['source-performance', 'Source performance', 'Leads, contact, qualification and wins by lead source.'],
  ['conversion-funnel', 'Conversion funnel', 'Leads → contacted → connected → qualified → deals → proposals → won.'],
  ['salesperson-scorecard', 'Salesperson scorecard', 'Per-rep activity, response time and outcomes against targets.'],
  ['follow-up-compliance', 'Follow-up compliance', 'Overdue and missing next actions; completion within due date.'],
  ['pipeline-ageing', 'Pipeline ageing', 'Days in stage for open deals; stalled deals.'],
  ['win-loss', 'Win / loss', 'Win rate, loss reasons and competitors.'],
  ['forecast', 'Forecast', 'Weighted pipeline by expected close month.'],
  ['revenue-reconciliation', 'Revenue reconciliation', 'Booked vs invoiced vs collected, with verification status.'],
  ['activity-quality', 'Activity quality', 'Which activity types advance deals within 14 days.'],
];

const firstOfMonth = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 8) + '01';

export default function Reports() {
  const [tab, setTab] = useState(REPORTS[0][0]);
  const [from, setFrom] = useState(firstOfMonth());
  const [to, setTo] = useState(new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }));
  const [owner, setOwner] = useState('');
  const { users, me } = useSession();
  const { data, error, loading } = useApi<any>(`/reports/${tab}`, { from, to, owner_id: owner || undefined });
  const meta = REPORTS.find((r) => r[0] === tab)!;
  return (
    <div>
      <PageHeader title="Reports" subtitle="All figures respect your record scope and use the business timezone (Asia/Kolkata)." />
      <Tabs tabs={REPORTS.map(([k, l]) => ({ key: k, label: l }))} value={tab} onChange={setTab} />
      <div className="mb-3 flex flex-wrap items-end gap-2">
        <Input type="date" className="w-auto" aria-label="From" value={from} onChange={(e) => setFrom(e.target.value)} />
        <Input type="date" className="w-auto" aria-label="To" value={to} onChange={(e) => setTo(e.target.value)} />
        {me?.scope !== 'own' && (
          <Select className="w-auto" aria-label="Salesperson" value={owner} onChange={(e) => setOwner(e.target.value)} placeholder="All salespeople" options={users.filter((u: any) => u.is_sales).map((u: any) => ({ value: u.id, label: u.full_name }))} />
        )}
      </div>
      <Card title={meta[1]}>
        <p className="mb-3 text-gray-500">{meta[2]}</p>
        <ErrorBox error={error} />
        {loading && !data ? <Spinner /> : data ? <ReportBody data={data} /> : null}
      </Card>
    </div>
  );
}

function ReportBody({ data }: { data: any }) {
  const scalars = Object.entries(data).filter(([k, v]) => k !== 'filters' && (typeof v !== 'object' || v === null));
  const objects = Object.entries(data).filter(([k, v]) => k !== 'filters' && v && typeof v === 'object' && !Array.isArray(v));
  const arrays = Object.entries(data).filter(([, v]) => Array.isArray(v) && (v as any[]).length && typeof (v as any[])[0] === 'object');
  return (
    <div className="space-y-5">
      {(scalars.length > 0 || objects.length > 0) && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {scalars.map(([k, v]) => (
            <div key={k} className="rounded-md bg-gray-50 p-3">
              <div className="text-xs text-gray-500">{label(k)}</div>
              <div className="tabular text-lg font-semibold">{fmtCell(k, v)}</div>
            </div>
          ))}
          {objects.flatMap(([ok, o]: any) =>
            Object.entries(o)
              .filter(([, v]) => typeof v !== 'object' || v === null)
              .map(([k, v]) => (
                <div key={ok + k} className="rounded-md bg-gray-50 p-3">
                  <div className="text-xs text-gray-500">{label(ok)} · {label(k)}</div>
                  <div className="tabular text-lg font-semibold">{fmtCell(k, v)}</div>
                </div>
              )),
          )}
        </div>
      )}
      {arrays.map(([k, v]) => (
        <AutoTable key={k} rows={v as any[]} title={label(k)} />
      ))}
      {!arrays.length && !scalars.length && <p className="text-gray-500">No data for these filters</p>}
      {data.note && <p className="text-xs text-amber-800">⚠ {data.note}</p>}
    </div>
  );
}
