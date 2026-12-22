'use client';
import Link from 'next/link';
import { useState } from 'react';
import { cx } from './ui';

/**
 * Hand-rolled, accessible charts. One axis, thin marks with 4px rounded data-ends anchored
 * to the baseline, direct value labels in text ink (never series color), hover tooltip, and
 * a table view toggle so no reading depends on color alone.
 */

export function StatTile({ label, value, sub, href, tone }: { label: string; value: React.ReactNode; sub?: React.ReactNode; href?: string; tone?: 'critical' | 'warning' | 'good' }) {
  const icon = tone === 'critical' ? '⚠' : tone === 'warning' ? '!' : tone === 'good' ? '✓' : null;
  const body = (
    <div className={cx('h-full rounded-lg border bg-white p-4', href && 'transition hover:border-brand-500 hover:shadow-sm')}>
      <div className="flex items-center gap-1.5 text-xs font-medium text-gray-500">
        {icon && (
          <span aria-hidden className="inline-flex h-4 w-4 items-center justify-center rounded-full text-[10px] text-white" style={{ background: `var(--status-${tone})` }}>
            {icon}
          </span>
        )}
        {label}
      </div>
      <div className="tabular mt-1 text-2xl font-semibold text-gray-900">{value}</div>
      {sub && <div className="mt-1 text-xs text-gray-500">{sub}</div>}
    </div>
  );
  return href ? (
    <Link href={href} aria-label={`${label}: view records`}>
      {body}
    </Link>
  ) : (
    body
  );
}

export interface BarDatum {
  key: string;
  label: string;
  value: number;
  display?: string;
  detail?: string;
  href?: string;
}

function ChartFrame({ title, table, children, note }: { title: string; table: React.ReactNode; children: React.ReactNode; note?: React.ReactNode }) {
  const [asTable, setAsTable] = useState(false);
  return (
    <section className="rounded-lg border border-gray-200 bg-white">
      <div className="flex items-center justify-between border-b border-gray-100 px-4 py-2.5">
        <h2 className="font-semibold text-gray-800">{title}</h2>
        <button className="text-xs text-brand-700 hover:underline" onClick={() => setAsTable((v) => !v)} aria-pressed={asTable}>
          {asTable ? 'Chart view' : 'Table view'}
        </button>
      </div>
      <div className="p-4">
        {asTable ? table : children}
        {note && <div className="mt-3 text-xs text-gray-500">{note}</div>}
      </div>
    </section>
  );
}

function DataTable({ rows, valueHeader }: { rows: BarDatum[]; valueHeader: string }) {
  return (
    <table className="w-full text-left">
      <thead>
        <tr className="border-b text-xs text-gray-500">
          <th className="py-1.5 font-medium">Item</th>
          <th className="py-1.5 text-right font-medium">{valueHeader}</th>
          <th className="py-1.5 text-right font-medium">Detail</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.key} className="border-b border-gray-100 last:border-0">
            <td className="py-1.5">{r.href ? <Link className="text-brand-700 hover:underline" href={r.href}>{r.label}</Link> : r.label}</td>
            <td className="tabular py-1.5 text-right">{r.display ?? r.value}</td>
            <td className="py-1.5 text-right text-gray-500">{r.detail ?? ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Horizontal bars: one series, magnitude by length, labels left, values right. */
export function HBarChart({ title, rows, valueHeader = 'Value', note, empty = 'No data for this period' }: { title: string; rows: BarDatum[]; valueHeader?: string; note?: React.ReactNode; empty?: string }) {
  const [hover, setHover] = useState<string | null>(null);
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ChartFrame title={title} note={note} table={<DataTable rows={rows} valueHeader={valueHeader} />}>
      {!rows.length ? (
        <div className="py-6 text-center text-gray-500">{empty}</div>
      ) : (
        <ul className="space-y-2" role="list">
          {rows.map((r) => {
            const w = (r.value / max) * 100;
            const inner = (
              <div className="grid grid-cols-[minmax(6rem,11rem)_1fr_auto] items-center gap-3">
                <span className="truncate text-gray-700" title={r.label}>
                  {r.label}
                </span>
                <span className="relative h-3 rounded-r bg-transparent" aria-hidden>
                  <span
                    className="viz-bar absolute inset-y-0 left-0 rounded-r-[4px]"
                    style={{ width: `${Math.max(w, r.value > 0 ? 1.5 : 0)}%`, background: 'var(--series-1)', opacity: hover && hover !== r.key ? 0.45 : 1 }}
                  />
                </span>
                <span className="tabular text-right font-medium text-gray-900">{r.display ?? r.value}</span>
              </div>
            );
            return (
              <li
                key={r.key}
                className="relative rounded px-1 py-0.5 hover:bg-gray-50"
                onMouseEnter={() => setHover(r.key)}
                onMouseLeave={() => setHover(null)}
                onFocus={() => setHover(r.key)}
                onBlur={() => setHover(null)}
              >
                {r.href ? <Link href={r.href} className="block">{inner}</Link> : inner}
                {hover === r.key && r.detail && (
                  <div role="tooltip" className="pointer-events-none absolute top-full left-1/3 z-10 mt-1 rounded-md bg-gray-900 px-2.5 py-1.5 text-xs text-white shadow">
                    <b>{r.label}</b> · {r.display ?? r.value}
                    <div className="text-gray-300">{r.detail}</div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </ChartFrame>
  );
}

/** Vertical columns for an ordered dimension (months). One series, one axis. */
export function ColumnChart({ title, rows, valueHeader = 'Value', note }: { title: string; rows: BarDatum[]; valueHeader?: string; note?: React.ReactNode }) {
  const [hover, setHover] = useState<string | null>(null);
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ChartFrame title={title} note={note} table={<DataTable rows={rows} valueHeader={valueHeader} />}>
      {!rows.length ? (
        <div className="py-6 text-center text-gray-500">No data for this period</div>
      ) : (
        <div className="flex h-48 items-end gap-3 border-b border-[var(--grid)] px-1">
          {rows.map((r) => {
            const col = (
              <div className="flex h-full flex-col items-center justify-end">
                <span className="tabular mb-1 text-xs font-medium text-gray-900">{r.display ?? r.value}</span>
                <span
                  className="viz-bar w-full max-w-12 rounded-t-[4px]"
                  style={{ height: `${Math.max((r.value / max) * 75, r.value > 0 ? 2 : 0)}%`, background: 'var(--series-1)', opacity: hover && hover !== r.key ? 0.45 : 1 }}
                />
              </div>
            );
            return (
              <div key={r.key} className="relative flex h-full flex-1 flex-col" onMouseEnter={() => setHover(r.key)} onMouseLeave={() => setHover(null)}>
                {r.href ? <Link href={r.href} className="h-full">{col}</Link> : col}
                {hover === r.key && r.detail && (
                  <div role="tooltip" className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 -translate-x-1/2 rounded-md bg-gray-900 px-2.5 py-1.5 text-xs whitespace-nowrap text-white shadow">
                    <b>{r.label}</b> · {r.display ?? r.value}
                    <div className="text-gray-300">{r.detail}</div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {rows.length > 0 && (
        <div className="mt-1.5 flex gap-3 px-1">
          {rows.map((r) => (
            <span key={r.key} className="flex-1 truncate text-center text-xs text-gray-500">
              {r.label}
            </span>
          ))}
        </div>
      )}
    </ChartFrame>
  );
}

/** Stacked horizontal bars for an ordinal breakdown (e.g. overdue age bands). */
const ORDINAL = ['#84b9f3', '#257de0', '#0f4a96']; // blue ramp steps 250 / 450 / 650 (ordinal, >=2:1 on light)
export function StackedBars({ title, segments, rows }: { title: string; segments: Array<{ key: string; label: string }>; rows: Array<{ key: string; label: string; values: Record<string, number>; href?: string }> }) {
  const max = Math.max(1, ...rows.map((r) => segments.reduce((s, g) => s + (r.values[g.key] ?? 0), 0)));
  const table = (
    <table className="w-full text-left">
      <thead>
        <tr className="border-b text-xs text-gray-500">
          <th className="py-1.5 font-medium">Owner</th>
          {segments.map((s) => (
            <th key={s.key} className="py-1.5 text-right font-medium">
              {s.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.key} className="border-b border-gray-100">
            <td className="py-1.5">{r.label}</td>
            {segments.map((s) => (
              <td key={s.key} className="tabular py-1.5 text-right">
                {r.values[s.key] ?? 0}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
  return (
    <ChartFrame title={title} table={table}>
      {!rows.length ? (
        <div className="py-6 text-center text-gray-500">Nothing overdue</div>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap gap-4 text-xs text-gray-600" aria-label="Legend">
            {segments.map((s, i) => (
              <span key={s.key} className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm" style={{ background: ORDINAL[i] }} aria-hidden />
                {s.label}
              </span>
            ))}
          </div>
          <ul className="space-y-2">
            {rows.map((r) => {
              const total = segments.reduce((s, g) => s + (r.values[g.key] ?? 0), 0);
              return (
                <li key={r.key} className="grid grid-cols-[minmax(6rem,10rem)_1fr_auto] items-center gap-3">
                  <span className="truncate text-gray-700">{r.label}</span>
                  <span className="flex h-3 gap-[2px]" style={{ width: `${(total / max) * 100}%` }}>
                    {segments.map((s, i) =>
                      r.values[s.key] ? (
                        <span
                          key={s.key}
                          title={`${s.label}: ${r.values[s.key]}`}
                          className={cx('viz-bar h-full', i === segments.length - 1 || !segments.slice(i + 1).some((x) => r.values[x.key]) ? 'rounded-r-[4px]' : '')}
                          style={{ flex: r.values[s.key], background: ORDINAL[i] }}
                        />
                      ) : null,
                    )}
                  </span>
                  <span className="tabular text-right font-medium">{total}</span>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </ChartFrame>
  );
}
