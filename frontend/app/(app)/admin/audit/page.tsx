'use client';
import { useState } from 'react';
import { useApi, useSession } from '@/lib/session';
import { dt, label } from '@/lib/format';
import { Card, Modal, PageHeader, Pager, Select, Table } from '@/components/ui';

const TYPES = ['lead', 'deal', 'contact', 'organization', 'task', 'user', 'setting', 'automation_rule', 'integration', 'export', 'auth', 'ai_approval', 'import'];

export default function Audit() {
  const [page, setPage] = useState(1);
  const [f, setF] = useState({ entity_type: '', actor_id: '' });
  const { users } = useSession();
  const { data } = useApi<any>('/admin/audit-logs', { page, page_size: 50, entity_type: f.entity_type || undefined, actor_id: f.actor_id || undefined });
  const [open, setOpen] = useState<any>(null);
  return (
    <div>
      <PageHeader title="Audit log" subtitle="Immutable record of security events and changes to records, configuration and permissions." />
      <div className="mb-3 flex flex-wrap gap-2">
        <Select className="w-auto" aria-label="Record type" value={f.entity_type} onChange={(e) => { setF({ ...f, entity_type: e.target.value }); setPage(1); }} placeholder="All record types" options={TYPES.map((v) => ({ value: v, label: label(v) }))} />
        <Select className="w-auto" aria-label="Actor" value={f.actor_id} onChange={(e) => { setF({ ...f, actor_id: e.target.value }); setPage(1); }} placeholder="All users" options={users.map((u: any) => ({ value: u.id, label: u.full_name }))} />
      </div>
      <Card>
        <Table
          rows={data?.items ?? []}
          onRowClick={setOpen}
          columns={[
            { key: 'occurred_at', header: 'When', render: (a: any) => dt(a.occurred_at) },
            { key: 'actor_name', header: 'Who', render: (a: any) => a.actor_name ?? a.actor_kind ?? 'system' },
            { key: 'action', header: 'Action' },
            { key: 'entity_type', header: 'Record', render: (a: any) => `${label(a.entity_type)} ${a.entity_id ? String(a.entity_id).slice(0, 8) : ''}` },
            { key: 'reason', header: 'Reason', mobileHidden: true },
          ]}
        />
        {data && <Pager page={page} pageSize={50} total={data.total} onPage={setPage} />}
      </Card>
      {open && (
        <Modal open wide title={open.action} onClose={() => setOpen(null)}>
          <div className="grid gap-2 md:grid-cols-2">
            <div>
              <h3 className="text-xs font-medium text-gray-500">Before</h3>
              <pre className="max-h-96 overflow-auto rounded bg-gray-50 p-2 text-xs">{JSON.stringify(open.before_json, null, 2)}</pre>
            </div>
            <div>
              <h3 className="text-xs font-medium text-gray-500">After</h3>
              <pre className="max-h-96 overflow-auto rounded bg-gray-50 p-2 text-xs">{JSON.stringify(open.after_json, null, 2)}</pre>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
