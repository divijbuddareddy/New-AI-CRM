'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';
import { Button, Card, ErrorBox, Field, Input, KV, PageHeader } from '@/components/ui';

export default function Account() {
  const { me, reload } = useSession();
  const [pw, setPw] = useState({ current_password: '', new_password: '' });
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<any>(null);
  const [setup, setSetup] = useState<any>(null);
  const [code, setCode] = useState('');
  const [disablePw, setDisablePw] = useState('');
  const run = async (fn: () => Promise<any>, ok: string) => {
    setErr(null);
    setMsg(null);
    try {
      await fn();
      setMsg(ok);
    } catch (e) {
      setErr(e);
    }
  };
  const [feed, setFeed] = useState<string | null>(null);
  if (!me) return null;
  return (
    <div className="max-w-2xl space-y-4">
      <PageHeader title="My account" />
      <ErrorBox error={err} />
      {msg && <div className="rounded-md border border-green-200 bg-green-50 px-3 py-2 text-green-800">{msg}</div>}
      <Card title="Profile">
        <KV items={[['Name', me.full_name], ['Email', me.email], ['Role', me.role_name], ['Record scope', me.scope], ['Timezone', me.timezone]]} />
      </Card>
      <Card title="Change password">
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); run(() => api('/auth/change-password', { body: pw }), 'Password changed. Other sessions were signed out.'); }}>
          <Field label="Current password"><Input type="password" autoComplete="current-password" value={pw.current_password} onChange={(e) => setPw({ ...pw, current_password: e.target.value })} required /></Field>
          <Field label="New password" hint="At least 10 characters with letters and numbers"><Input type="password" autoComplete="new-password" value={pw.new_password} onChange={(e) => setPw({ ...pw, new_password: e.target.value })} required /></Field>
          <Button variant="primary" type="submit">Update password</Button>
        </form>
      </Card>
      <Card title="Two-factor authentication">
        {me.mfa_enabled ? (
          <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); run(() => api('/auth/mfa/disable', { body: { password: disablePw } }).then(reload), 'Two-factor disabled'); }}>
            <p className="w-full text-green-700">✓ Enabled</p>
            <Field label="Password to disable"><Input type="password" value={disablePw} onChange={(e) => setDisablePw(e.target.value)} required /></Field>
            <Button variant="danger" type="submit">Disable</Button>
          </form>
        ) : setup ? (
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); run(() => api('/auth/mfa/enable', { body: { code } }).then(() => { setSetup(null); return reload(); }), 'Two-factor enabled'); }}>
            <p>Add this key to your authenticator app (Google Authenticator, Authy, 1Password):</p>
            <code className="block rounded bg-gray-100 p-2 break-all">{setup.secret}</code>
            <p className="text-xs break-all text-gray-500">{setup.otpauth_url}</p>
            <Field label="6-digit code"><Input inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} required /></Field>
            <Button variant="primary" type="submit">Verify & enable</Button>
          </form>
        ) : (
          <Button onClick={() => api('/auth/mfa/setup', { method: 'POST' }).then(setSetup, setErr)}>Set up two-factor</Button>
        )}
      </Card>
      <Card title="Calendar feed">
        <p className="mb-2 text-gray-600">Subscribe to your tasks and follow-ups in Google Calendar or Outlook (read-only ICS feed).</p>
        {feed ? <code className="block rounded bg-gray-100 p-2 text-xs break-all">{feed}</code> : <Button onClick={() => api('/calendar/feed-url').then((r: any) => setFeed(r.url), setErr)}>Get my feed URL</Button>}
      </Card>
    </div>
  );
}
