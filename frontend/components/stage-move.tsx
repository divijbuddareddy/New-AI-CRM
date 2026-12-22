'use client';
import { useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { label } from '@/lib/format';
import { Button, ErrorBox, Field, Modal, Select, Textarea } from './ui';

/** Stage change with server-side entry-requirement validation; unmet requirements are listed. */
export function StageMoveModal({ deal, stages, target, onClose, onDone }: { deal: any; stages: any[]; target?: string; onClose: () => void; onDone: () => void }) {
  const open = stages.filter((s) => !s.is_won && !s.is_lost && s.active !== false);
  const [stage, setStage] = useState(target ?? open.find((s) => s.sort > (deal.stage_sort ?? 0))?.id ?? open[0]?.id);
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  async function go(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api(`/deals/${deal.id}/stage`, { method: 'PATCH', body: { stage_id: stage, reason: reason || null, version: deal.version } });
      onDone();
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  }
  const unmet = err instanceof ApiError ? err.errors.filter((e: any) => e.requirement || e.field) : [];
  return (
    <Modal open title={`Move "${deal.title}"`} onClose={onClose}>
      <form onSubmit={go} className="space-y-3">
        {err && !unmet.length && <ErrorBox error={err} />}
        {unmet.length > 0 && (
          <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-amber-900">
            <div className="font-medium">Complete these before moving to this stage:</div>
            <ul className="mt-1 list-disc pl-5">
              {unmet.map((u: any, i: number) => (
                <li key={i}>{u.message ?? label(u.requirement ?? u.field)}</li>
              ))}
            </ul>
          </div>
        )}
        <Field label="Stage">
          <Select value={stage} onChange={(e) => setStage(e.target.value)} options={open.map((s) => ({ value: s.id, label: `${s.name} (${s.probability}%)` }))} />
        </Field>
        <Field label="Note (optional)">
          <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <Button variant="primary" type="submit" busy={busy}>
          Move
        </Button>
      </form>
    </Modal>
  );
}
