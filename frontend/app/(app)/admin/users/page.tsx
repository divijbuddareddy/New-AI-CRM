'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useApi, useSession } from '@/lib/session';
import { ago, dt, label } from '@/lib/format';
import { Badge, Button, Card, ErrorBox, Field, Input, Modal, PageHeader, Select, Table, Tabs, useFlash } from '@/components/ui';

export default function Users() {
  const [tab, setTab] = useState('users');
  return (
    <div>
      <PageHeader title="Users & teams" />
      <Tabs tabs={[{ key: 'users', label: 'Users' }, { key: 'invites', label: 'Invitations' }, { key: 'teams', label: 'Teams' }, { key: 'roles', label: 'Roles' }, { key: 'keys', label: 'API keys' }]} value={tab} onChange={setTab} />
      {tab === 'users' && <UserList />}
      {tab === 'invites' && <Invites />}
      {tab === 'teams' && <Teams />}
      {tab === 'roles' && <Roles />}
      {tab === 'keys' && <ApiKeys />}
    </div>
  );
}

function UserList() {
  const { data, error, reload } = useApi<any[]>('/admin/users');
  const { data: roles } = useApi<any[]>('/admin/roles');
  const { flash, node } = useFlash();
  const [err, setErr] = useState<any>(null);
  const patch = (id: string, body: any, msg = 'Saved') => api(`/admin/users/${id}`, { method: 'PATCH', body }).then(() => { flash(msg); reload(); }, setErr);
  return (
    <Card>
      <ErrorBox error={error || err} />
      <Table
        rows={data ?? []}
        columns={[
          { key: 'full_name', header: 'Name', render: (u: any) => <div><div className="font-medium">{u.full_name}</div><div className="text-xs text-gray-500">{u.email}</div></div> },
          { key: 'role', header: 'Role', render: (u: any) => <Select aria-label="Role" className="w-auto" value={u.role} onChange={(e) => patch(u.id, { role: e.target.value }, 'Role changed')} options={(roles ?? []).map((r: any) => ({ value: r.key, label: r.name }))} /> },
          { key: 'is_sales', header: 'Sales', mobileHidden: true, render: (u: any) => <input type="checkbox" aria-label="Is salesperson" checked={!!u.is_sales} onChange={(e) => patch(u.id, { is_sales: e.target.checked })} /> },
          { key: 'last_login_at', header: 'Last login', mobileHidden: true, render: (u: any) => ago(u.last_login_at) },
          {
            key: 'state',
            header: 'Status',
            render: (u: any) => (
              <div className="flex flex-wrap items-center gap-1">
                {u.active ? <Badge tone="green">Active</Badge> : <Badge>Deactivated</Badge>}
                {u.locked_until && new Date(u.locked_until) > new Date() && <Badge tone="red">Locked</Badge>}
                {u.mfa_enabled && <Badge tone="blue">MFA</Badge>}
              </div>
            ),
          },
          {
            key: 'actions',
            header: '',
            render: (u: any) => (
              <div className="flex flex-wrap gap-1">
                <Button size="sm" variant="ghost" onClick={() => patch(u.id, { active: !u.active }, u.active ? 'User deactivated' : 'User activated')}>{u.active ? 'Deactivate' : 'Activate'}</Button>
                {u.locked_until && <Button size="sm" variant="ghost" onClick={() => patch(u.id, { unlock: true }, 'Unlocked')}>Unlock</Button>}
                <Button size="sm" variant="ghost" onClick={() => api(`/admin/users/${u.id}/revoke-sessions`, { method: 'POST' }).then(() => flash('Sessions revoked'), setErr)}>Sign out</Button>
              </div>
            ),
          },
        ]}
      />
      {node}
    </Card>
  );
}

function Invites() {
  const { data, reload } = useApi<any[]>('/admin/invitations');
  const { data: roles } = useApi<any[]>('/admin/roles');
  const { data: teams } = useApi<any[]>('/directory/teams');
  const [f, setF] = useState({ email: '', full_name: '', role: 'sales_exec', team_id: '' });
  const [link, setLink] = useState<string | null>(null);
  const [err, setErr] = useState<any>(null);
  return (
    <div className="space-y-4">
      <Card title="Invite a user">
        <ErrorBox error={err} />
        <form
          className="grid gap-2 sm:grid-cols-5 sm:items-end"
          onSubmit={async (e) => {
            e.preventDefault();
            setErr(null);
            try {
              const r: any = await api('/admin/invitations', { body: { ...f, team_id: f.team_id || null } });
              setLink(r.invite_link);
              reload();
            } catch (x) {
              setErr(x);
            }
          }}
        >
          <Field label="Email"><Input type="email" required value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field>
          <Field label="Name"><Input value={f.full_name} onChange={(e) => setF({ ...f, full_name: e.target.value })} /></Field>
          <Field label="Role"><Select value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })} options={(roles ?? []).map((r: any) => ({ value: r.key, label: r.name }))} /></Field>
          <Field label="Team"><Select value={f.team_id} onChange={(e) => setF({ ...f, team_id: e.target.value })} placeholder="—" options={(teams ?? []).map((t: any) => ({ value: t.id, label: t.name }))} /></Field>
          <Button variant="primary" type="submit">Send invite</Button>
        </form>
        {link && (
          <div className="mt-3 rounded-md bg-green-50 p-2 text-xs">
            Invitation created. The invite email is sent when an email integration is connected; you can also share this one-time link directly:
            <code className="mt-1 block break-all">{link}</code>
          </div>
        )}
      </Card>
      <Card title="Invitations">
        <Table
          rows={data ?? []}
          columns={[
            { key: 'email', header: 'Email' },
            { key: 'role', header: 'Role', render: (i: any) => label(i.role) },
            { key: 'created_at', header: 'Sent', render: (i: any) => dt(i.created_at) },
            { key: 'status', header: 'Status', render: (i: any) => (i.accepted_at ? <Badge tone="green">Accepted</Badge> : i.revoked_at ? <Badge>Revoked</Badge> : new Date(i.expires_at) < new Date() ? <Badge tone="amber">Expired</Badge> : <Badge tone="blue">Pending</Badge>) },
            { key: 'x', header: '', render: (i: any) => !i.accepted_at && !i.revoked_at && <Button size="sm" variant="ghost" onClick={() => api(`/admin/invitations/${i.id}`, { method: 'DELETE' }).then(reload)}>Revoke</Button> },
          ]}
        />
      </Card>
    </div>
  );
}

function Teams() {
  const { data, reload } = useApi<any[]>('/directory/teams');
  const { users } = useSession();
  const [edit, setEdit] = useState<any>(null);
  const [err, setErr] = useState<any>(null);
  const save = async () => {
    setErr(null);
    try {
      if (edit.id) await api(`/admin/teams/${edit.id}`, { method: 'PATCH', body: { name: edit.name, manager_id: edit.manager_id || null, member_ids: edit.member_ids } });
      else {
        const r: any = await api('/admin/teams', { body: { name: edit.name, manager_id: edit.manager_id || null } });
        if (edit.member_ids?.length) await api(`/admin/teams/${r.id}`, { method: 'PATCH', body: { member_ids: edit.member_ids } });
      }
      setEdit(null);
      reload();
    } catch (x) {
      setErr(x);
    }
  };
  return (
    <Card actions={<Button size="sm" onClick={() => setEdit({ name: '', manager_id: '', member_ids: [] })}>+ Team</Button>}>
      <Table
        rows={data ?? []}
        onRowClick={(t: any) => setEdit({ ...t, member_ids: t.member_ids ?? [] })}
        columns={[
          { key: 'name', header: 'Team' },
          { key: 'manager_id', header: 'Manager', render: (t: any) => users.find((u: any) => u.id === t.manager_id)?.full_name ?? '—' },
          { key: 'member_ids', header: 'Members', render: (t: any) => (t.member_ids ?? []).map((id: string) => users.find((u: any) => u.id === id)?.full_name).filter(Boolean).join(', ') || '—' },
        ]}
      />
      {edit && (
        <Modal open title={edit.id ? 'Edit team' : 'New team'} onClose={() => setEdit(null)}>
          <div className="space-y-3">
            <ErrorBox error={err} />
            <Field label="Name"><Input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></Field>
            <Field label="Manager"><Select value={edit.manager_id ?? ''} onChange={(e) => setEdit({ ...edit, manager_id: e.target.value })} placeholder="—" options={users.filter((u: any) => u.active).map((u: any) => ({ value: u.id, label: u.full_name }))} /></Field>
            <fieldset>
              <legend className="mb-1 text-sm font-medium">Members</legend>
              <div className="grid max-h-60 grid-cols-2 gap-1 overflow-y-auto">
                {users.filter((u: any) => u.active).map((u: any) => (
                  <label key={u.id} className="flex items-center gap-2">
                    <input type="checkbox" checked={edit.member_ids?.includes(u.id)} onChange={(e) => setEdit({ ...edit, member_ids: e.target.checked ? [...(edit.member_ids ?? []), u.id] : edit.member_ids.filter((x: string) => x !== u.id) })} />
                    {u.full_name}
                  </label>
                ))}
              </div>
            </fieldset>
            <Button variant="primary" onClick={save}>Save</Button>
          </div>
        </Modal>
      )}
    </Card>
  );
}

function Roles() {
  const { data } = useApi<any[]>('/admin/roles');
  return (
    <div className="grid gap-3 md:grid-cols-2">
      {(data ?? []).map((r) => (
        <Card key={r.key} title={`${r.name} · scope: ${r.scope}`}>
          <div className="flex flex-wrap gap-1">
            {r.permissions.map((p: string) => (
              <Badge key={p}>{p}</Badge>
            ))}
          </div>
        </Card>
      ))}
    </div>
  );
}

const SCOPES = ['lead.intake', 'lead.read', 'lead.update', 'task.write'];
function ApiKeys() {
  const { data, reload } = useApi<any[]>('/admin/api-keys');
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>(['lead.intake']);
  const [created, setCreated] = useState<any>(null);
  const [err, setErr] = useState<any>(null);
  return (
    <div className="space-y-4">
      <Card title="Create API key" >
        <ErrorBox error={err} />
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              setCreated(await api('/admin/api-keys', { body: { name, scopes } }));
              setName('');
              reload();
            } catch (x) {
              setErr(x);
            }
          }}
        >
          <Field label="Name"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Website form" required /></Field>
          <fieldset className="flex gap-3">
            {SCOPES.map((s) => (
              <label key={s} className="flex items-center gap-1">
                <input type="checkbox" checked={scopes.includes(s)} onChange={(e) => setScopes(e.target.checked ? [...scopes, s] : scopes.filter((x) => x !== s))} />
                {s}
              </label>
            ))}
          </fieldset>
          <Button variant="primary" type="submit">Create</Button>
        </form>
        {created && (
          <div className="mt-3 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs">
            {created.note}
            <code className="mt-1 block break-all">{created.api_key}</code>
          </div>
        )}
      </Card>
      <Card title="Keys">
        <Table
          rows={data ?? []}
          columns={[
            { key: 'name', header: 'Name' },
            { key: 'prefix', header: 'Prefix', render: (k: any) => <code>{k.key_prefix}</code> },
            { key: 'scopes', header: 'Scopes', render: (k: any) => (k.scopes ?? []).join(', ') },
            { key: 'last_used_at', header: 'Last used', render: (k: any) => ago(k.last_used_at) },
            { key: 'x', header: '', render: (k: any) => (k.revoked_at ? <Badge>Revoked</Badge> : <Button size="sm" variant="ghost" onClick={() => api(`/admin/api-keys/${k.id}`, { method: 'DELETE' }).then(reload)}>Revoke</Button>) },
          ]}
        />
      </Card>
    </div>
  );
}
