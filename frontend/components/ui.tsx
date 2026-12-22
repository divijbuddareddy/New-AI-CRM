'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { ApiError } from '@/lib/api';
import { label } from '@/lib/format';

export function cx(...c: Array<string | false | null | undefined>) {
  return c.filter(Boolean).join(' ');
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold text-gray-900">{title}</h1>
        {subtitle && <div className="mt-0.5 text-gray-500">{subtitle}</div>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function Card({ title, actions, children, className }: { title?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <section className={cx('rounded-lg border border-gray-200 bg-white', className)}>
      {(title || actions) && (
        <div className="flex items-center justify-between gap-2 border-b border-gray-100 px-4 py-2.5">
          <h2 className="font-semibold text-gray-800">{title}</h2>
          <div className="flex gap-2">{actions}</div>
        </div>
      )}
      <div className="p-4">{children}</div>
    </section>
  );
}

type BtnProps = React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'danger' | 'ghost'; size?: 'sm' | 'md'; busy?: boolean };
export function Button({ variant = 'secondary', size = 'md', busy, className, children, disabled, ...rest }: BtnProps) {
  const v = {
    primary: 'bg-brand-600 text-white hover:bg-brand-700 border-brand-600',
    secondary: 'bg-white text-gray-800 hover:bg-gray-50 border-gray-300',
    danger: 'bg-white text-red-700 hover:bg-red-50 border-red-300',
    ghost: 'bg-transparent text-gray-700 hover:bg-gray-100 border-transparent',
  }[variant];
  return (
    <button
      {...rest}
      disabled={disabled || busy}
      className={cx('inline-flex items-center justify-center gap-1.5 rounded-md border font-medium disabled:opacity-50', size === 'sm' ? 'px-2.5 py-1 text-xs' : 'px-3.5 py-2', v, className)}
    >
      {busy && <span className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />}
      {children}
    </button>
  );
}

export function LinkButton({ href, children, variant = 'secondary' }: { href: string; children: React.ReactNode; variant?: 'primary' | 'secondary' }) {
  return (
    <Link
      href={href}
      className={cx('inline-flex items-center rounded-md border px-3.5 py-2 font-medium', variant === 'primary' ? 'border-brand-600 bg-brand-600 text-white hover:bg-brand-700' : 'border-gray-300 bg-white hover:bg-gray-50')}
    >
      {children}
    </Link>
  );
}

export function Field({ label: l, error, hint, children, required }: { label: string; error?: string; hint?: string; children: React.ReactNode; required?: boolean }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-gray-700">
        {l}
        {required && <span className="text-red-600"> *</span>}
      </span>
      {children}
      {hint && !error && <span className="mt-1 block text-xs text-gray-500">{hint}</span>}
      {error && <span className="mt-1 block text-xs text-red-600">{error}</span>}
    </label>
  );
}

export const inputCls = 'w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm focus:border-brand-500 focus:outline-none';
/** Base field classes, letting a caller's own width class (w-auto, w-48, ...) replace the default w-full. */
const fieldCls = (extra?: string) => cx(extra && /(^|\s)w-/.test(extra) ? inputCls.replace('w-full ', '') : inputCls, extra);

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={fieldCls(props.className)} />;
}
export function Textarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea rows={3} {...props} className={fieldCls(props.className)} />;
}
export function Select({ options, placeholder, ...props }: React.SelectHTMLAttributes<HTMLSelectElement> & { options: Array<{ value: string; label: string }>; placeholder?: string }) {
  return (
    <select {...props} className={fieldCls(props.className)}>
      {placeholder !== undefined && <option value="">{placeholder}</option>}
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

const TONES: Record<string, string> = {
  gray: 'bg-gray-100 text-gray-700',
  blue: 'bg-blue-50 text-blue-700',
  green: 'bg-green-50 text-green-700',
  amber: 'bg-amber-50 text-amber-800',
  red: 'bg-red-50 text-red-700',
  violet: 'bg-violet-50 text-violet-700',
};
export function Badge({ children, tone = 'gray' }: { children: React.ReactNode; tone?: keyof typeof TONES | string }) {
  return <span className={cx('inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium whitespace-nowrap', TONES[tone] ?? TONES.gray)}>{children}</span>;
}

const STATUS_TONE: Record<string, string> = {
  new: 'blue', attempting_contact: 'amber', connected: 'violet', qualified: 'green', nurture: 'gray', disqualified: 'red', converted: 'green',
  open: 'blue', won: 'green', lost: 'red', done: 'green', cancelled: 'gray', pending: 'amber', executed: 'green', failed: 'red', rejected: 'gray', approved: 'green',
  success: 'green', error: 'red', dead: 'red', queued: 'amber', running: 'blue', retrying: 'amber', skipped: 'gray',
  urgent: 'red', high: 'amber', medium: 'gray', low: 'gray',
};
export function StatusBadge({ value }: { value?: string | null }) {
  if (!value) return <span className="text-gray-400">—</span>;
  return <Badge tone={STATUS_TONE[value] ?? 'gray'}>{label(value)}</Badge>;
}

export function ErrorBox({ error }: { error?: any }) {
  if (!error) return null;
  const msg = typeof error === 'string' ? error : error.message;
  const list = error instanceof ApiError ? error.errors.filter((e) => e?.message && e?.field !== 'duplicate') : [];
  return (
    <div role="alert" className="mb-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-red-800">
      <div>{msg}</div>
      {list.length > 0 && (
        <ul className="mt-1 list-disc pl-5 text-xs">
          {list.map((e: any, i: number) => (
            <li key={i}>
              {e.field ? <b>{label(e.field)}: </b> : null}
              {e.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <div className="py-8 text-center text-gray-500">{children}</div>;
}

export function Spinner() {
  return (
    <div className="flex justify-center py-10" aria-label="Loading">
      <span className="h-6 w-6 animate-spin rounded-full border-2 border-brand-500 border-t-transparent" />
    </div>
  );
}

export function Modal({ open, title, onClose, children, wide }: { open: boolean; title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center sm:p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={cx('max-h-[92vh] w-full overflow-y-auto rounded-t-xl bg-white shadow-xl sm:rounded-xl', wide ? 'sm:max-w-3xl' : 'sm:max-w-lg')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sticky top-0 flex items-center justify-between border-b bg-white px-4 py-3">
          <h2 className="font-semibold">{title}</h2>
          <button onClick={onClose} className="rounded p-1 text-gray-500 hover:bg-gray-100" aria-label="Close">
            ✕
          </button>
        </div>
        <div className="p-4">{children}</div>
      </div>
    </div>
  );
}

export function Tabs({ tabs, value, onChange }: { tabs: Array<{ key: string; label: React.ReactNode }>; value: string; onChange: (k: string) => void }) {
  return (
    <div className="thin-scroll mb-4 flex gap-1 overflow-x-auto overflow-y-hidden border-b border-gray-200" role="tablist">
      {tabs.map((t) => (
        <button
          key={t.key}
          role="tab"
          aria-selected={value === t.key}
          onClick={() => onChange(t.key)}
          className={cx('-mb-px border-b-2 px-3 py-2 whitespace-nowrap', value === t.key ? 'border-brand-600 font-medium text-brand-700' : 'border-transparent text-gray-600 hover:text-gray-900')}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

export interface Column<T> {
  key: string;
  header: React.ReactNode;
  render?: (row: T) => React.ReactNode;
  className?: string;
  mobileHidden?: boolean;
}
export function Table<T extends { id?: string }>({ rows, columns, onRowClick, empty = 'Nothing to show', rowHref }: { rows: T[]; columns: Column<T>[]; onRowClick?: (r: T) => void; empty?: string; rowHref?: (r: T) => string }) {
  if (!rows.length) return <Empty>{empty}</Empty>;
  return (
    <div className="-mx-4 overflow-x-auto sm:mx-0">
      <table className="min-w-full text-left">
        <thead>
          <tr className="border-b border-gray-200 text-xs text-gray-500">
            {columns.map((c) => (
              <th key={c.key} className={cx('px-3 py-2 font-medium', c.mobileHidden && 'hidden md:table-cell', c.className)}>
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={(r as any).id ?? i} className={cx('border-b border-gray-100 last:border-0', (onRowClick || rowHref) && 'cursor-pointer hover:bg-gray-50')} onClick={() => onRowClick?.(r)}>
              {columns.map((c, ci) => (
                <td key={c.key} className={cx('px-3 py-2 align-top', c.mobileHidden && 'hidden md:table-cell', c.className)}>
                  {ci === 0 && rowHref ? (
                    <Link href={rowHref(r)} className="font-medium text-brand-700 hover:underline">
                      {c.render ? c.render(r) : (r as any)[c.key]}
                    </Link>
                  ) : c.render ? (
                    c.render(r)
                  ) : (
                    (r as any)[c.key] ?? '—'
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="mt-3 flex items-center justify-between text-gray-600">
      <span className="tabular">
        {total === 0 ? 0 : (page - 1) * pageSize + 1}–{Math.min(page * pageSize, total)} of {total}
      </span>
      <div className="flex gap-2">
        <Button size="sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </Button>
        <Button size="sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>
          Next
        </Button>
      </div>
    </div>
  );
}

/** Tiny toast for success feedback. */
export function useFlash() {
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    if (!msg) return;
    const t = setTimeout(() => setMsg(null), 3000);
    return () => clearTimeout(t);
  }, [msg]);
  const node = msg ? (
    <div role="status" className="fixed right-4 bottom-20 z-50 rounded-md bg-gray-900 px-4 py-2 text-white shadow-lg md:bottom-4">
      {msg}
    </div>
  ) : null;
  return { flash: setMsg, node };
}

export function KV({ items }: { items: Array<[string, React.ReactNode]> }) {
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
      {items.map(([k, v]) => (
        <div key={k} className="min-w-0">
          <dt className="text-xs text-gray-500">{k}</dt>
          <dd className="break-words text-gray-900">{v ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}
