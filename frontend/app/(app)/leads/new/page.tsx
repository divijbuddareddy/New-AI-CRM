'use client';
import { CHANNELS } from '@/components/sales';
import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { api, ApiError } from '@/lib/api';
import { useSession } from '@/lib/session';
import { opt, PRIORITIES } from '@/lib/options';
import { Button, Card, ErrorBox, Field, Input, PageHeader, Select, StatusBadge, Textarea } from '@/components/ui';

export default function NewLead() {
  const router = useRouter();
  const { boot, users, can } = useSession();
  const [f, setF] = useState<any>({ priority: 'medium' });
  const [err, setErr] = useState<any>(null);
  const [dups, setDups] = useState<any[] | null>(null);
  const [busy, setBusy] = useState(false);
  const up = (k: string) => (e: any) => setF((s: any) => ({ ...s, [k]: e.target.value }));
  const fe = err instanceof ApiError ? err.fieldErrors() : {};

  async function save(confirm = false) {
    setBusy(true);
    setErr(null);
    try {
      const body: any = {};
      for (const [k, v] of Object.entries(f)) if (v !== '' && v !== undefined) body[k] = v;
      if (confirm) body.confirm_not_duplicate = true;
      const lead = await api('/leads', { body });
      router.replace(`/leads/${lead.id}`);
    } catch (e: any) {
      if (e instanceof ApiError && e.status === 409) setDups(e.errors.filter((x: any) => x.id));
      else setErr(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-3xl">
      <PageHeader title="New lead" subtitle="Duplicates are checked on email, phone and company + name before saving." />
      <ErrorBox error={err} />
      {dups && (
        <div role="alert" className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-4">
          <div className="font-semibold text-amber-900">Possible duplicate{dups.length > 1 ? 's' : ''} found</div>
          <p className="mb-2 text-amber-900">Open the existing record instead, or confirm this is a different person.</p>
          <ul className="mb-3 space-y-1">
            {dups.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-2">
                <Link href={`/${d.type === 'deal' ? 'deals' : 'leads'}/${d.id}`} className="font-medium text-brand-700 underline">
                  {d.full_name}
                </Link>
                <span className="text-gray-600">{[d.company_name, d.email, d.phone].filter(Boolean).join(' · ')}</span>
                <StatusBadge value={d.status} />
                <span className="text-xs text-gray-600">owner {d.owner_name ?? 'unassigned'} · matched on {(d.match ?? []).join(', ')}</span>
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            <Button variant="primary" busy={busy} onClick={() => save(true)}>
              Not a duplicate, create anyway
            </Button>
            <Button onClick={() => setDups(null)}>Edit details</Button>
          </div>
        </div>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <Card>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Full name" required error={fe.full_name}>
              <Input value={f.full_name ?? ''} onChange={up('full_name')} required minLength={2} />
            </Field>
            <Field label="Company" error={fe.company_name}>
              <Input value={f.company_name ?? ''} onChange={up('company_name')} />
            </Field>
            <Field label="Email" error={fe.email}>
              <Input type="email" value={f.email ?? ''} onChange={up('email')} />
            </Field>
            <Field label="Phone / WhatsApp" error={fe.phone} hint="Indian numbers default to +91">
              <Input type="tel" value={f.phone ?? ''} onChange={up('phone')} />
            </Field>
            <Field label="Designation">
              <Input value={f.designation ?? ''} onChange={up('designation')} />
            </Field>
            <Field label="Campaign channel" required error={fe.campaign_source}>
              <Select value={f.campaign_source ?? ''} onChange={up('campaign_source')} placeholder="Select…" options={CHANNELS} required />
            </Field>
            <Field label="Source" error={fe.source_id}>
              <Select value={f.source_id ?? ''} onChange={up('source_id')} placeholder="Select…" options={opt(boot?.lead_sources)} />
            </Field>
            <Field label="Service interest">
              <Select value={f.service_category_id ?? ''} onChange={up('service_category_id')} placeholder="Select…" options={opt(boot?.service_categories)} />
            </Field>
            <Field label="Campaign">
              <Select value={f.campaign_id ?? ''} onChange={up('campaign_id')} placeholder="None" options={opt(boot?.campaigns)} />
            </Field>
            <Field label="Priority">
              <Select value={f.priority} onChange={up('priority')} options={PRIORITIES} />
            </Field>
            {can('lead.assign') && (
              <Field label="Owner" hint="Leave empty to auto-assign by the active rule">
                <Select value={f.owner_id ?? ''} onChange={up('owner_id')} placeholder="Auto-assign" options={users.filter((u: any) => u.is_sales && u.active).map((u: any) => ({ value: u.id, label: u.full_name }))} />
              </Field>
            )}
            <Field label="Region / city">
              <Input value={f.region ?? ''} onChange={up('region')} />
            </Field>
            <Field label="Consent">
              <Select value={f.consent_status ?? 'unknown'} onChange={up('consent_status')} options={[{ value: 'unknown', label: 'Unknown' }, { value: 'opt_in', label: 'Opted in' }, { value: 'opt_out', label: 'Opted out' }]} />
            </Field>
            <div className="sm:col-span-2">
              <Field label="Enquiry / notes">
                <Textarea rows={4} value={f.message ?? ''} onChange={up('message')} />
              </Field>
            </div>
          </div>
          <div className="mt-4 flex gap-2">
            <Button variant="primary" busy={busy} type="submit">
              Save lead
            </Button>
            <Button type="button" onClick={() => router.back()}>
              Cancel
            </Button>
          </div>
        </Card>
      </form>
    </div>
  );
}
