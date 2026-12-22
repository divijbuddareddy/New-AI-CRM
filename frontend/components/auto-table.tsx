'use client';
import Link from 'next/link';
import { inr, label, minutes } from '@/lib/format';
import { toCsvClient } from '@/lib/csv';
import { Button, Empty } from './ui';

const HIDDEN = /(^id$|_id$|^drill$|^targets$|^href$)/;
const MONEY = /(amount|value|revenue|booked|invoiced|collected|outstanding|weighted|to_invoice)/;
const RATE = /(_rate$|^rate$|share$|conversion|^lead_to_|_to_deal$|_to_won$|_pct$)/;
const MIN = /minutes/;

export function fmtCell(k: string, v: any): React.ReactNode {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'number') {
    if (RATE.test(k) && v <= 1) return `${Math.round(v * 1000) / 10}%`;
    if (MONEY.test(k)) return inr(v);
    if (MIN.test(k)) return minutes(v);
    return Math.round(v * 100) / 100;
  }
  if (typeof v === 'object') return Array.isArray(v) ? v.length : JSON.stringify(v);
  if (/^\d{4}-\d{2}-\d{2}T/.test(v)) return new Date(v).toLocaleDateString('en-IN');
  return String(v);
}

/** Render any array of flat objects as a table with formatted, labelled columns and CSV download. */
export function AutoTable({ rows, title }: { rows: any[]; title?: string }) {
  if (!rows?.length) return <Empty>No data for these filters</Empty>;
  const cols = Object.keys(rows[0]).filter((k) => !HIDDEN.test(k) && (typeof rows[0][k] !== 'object' || rows[0][k] === null));
  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        {title && <h3 className="font-medium">{title}</h3>}
        <Button size="sm" variant="ghost" onClick={() => toCsvClient(rows, cols, `${title ?? 'report'}.csv`)}>
          ⤓ CSV
        </Button>
      </div>
      <div className="-mx-4 overflow-x-auto sm:mx-0">
        <table className="min-w-full text-left">
          <thead>
            <tr className="border-b text-xs text-gray-500">
              {cols.map((c) => (
                <th key={c} className="px-3 py-2 font-medium whitespace-nowrap">
                  {label(c)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className="tabular border-b border-gray-100">
                {cols.map((c, ci) => (
                  <td key={c} className="px-3 py-1.5 whitespace-nowrap">
                    {ci === 0 && r.drill?.href ? (
                      <Link className="text-brand-700 hover:underline" href={r.drill.href}>
                        {fmtCell(c, r[c])}
                      </Link>
                    ) : (
                      fmtCell(c, r[c])
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
