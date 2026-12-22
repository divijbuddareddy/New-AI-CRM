'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';
import { Button, ErrorBox, Modal, Select } from './ui';

export function ShareModal({ entity, record, onClose, onDone }: { entity: 'leads' | 'deals'; record: any; onClose: () => void; onDone: () => void }) {
  const { users } = useSession();
  const [uid, setUid] = useState('');
  const [err, setErr] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const add = {
    err: null as any,
    busy,
    submit: async (e: React.FormEvent) => {
      e.preventDefault();
      setBusy(true);
      try {
        await api(`/${entity}/${record.id}/share`, { body: { user_ids: [uid], mode: 'add' } });
        onDone();
      } catch (x) {
        setErr(x);
      } finally {
        setBusy(false);
      }
    },
  };
  return (
    <Modal open title="Share record" onClose={onClose}>
      <ErrorBox error={add.err || err} />
      <p className="mb-2 text-gray-600">Shared users can view and work this record even if it is outside their scope.</p>
      <ul className="mb-3 space-y-1">
        {(record.shared_with ?? []).map((s: any) => (
          <li key={s.user_id} className="flex items-center justify-between">
            {s.full_name}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => api(`/${entity}/${record.id}/share`, { body: { user_ids: [s.user_id], mode: 'remove' } }).then(onDone, setErr)}
            >
              Remove
            </Button>
          </li>
        ))}
      </ul>
      <form onSubmit={add.submit} className="flex gap-2">
        <Select value={uid} onChange={(e) => setUid(e.target.value)} placeholder="Choose user…" options={users.filter((u: any) => u.active).map((u: any) => ({ value: u.id, label: u.full_name }))} required />
        <Button variant="primary" type="submit" busy={add.busy}>Share</Button>
      </form>
    </Modal>
  );
}
