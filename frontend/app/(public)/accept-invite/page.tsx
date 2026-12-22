'use client';
import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { api } from '@/lib/api';
import { Button, ErrorBox, Field, Input } from '@/components/ui';

function Accept() {
  const token = useSearchParams().get('token') ?? '';
  const [inv, setInv] = useState<any>(null);
  const [name, setName] = useState('');
  const [pw, setPw] = useState('');
  const [err, setErr] = useState<any>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (token) api('/auth/invitations/lookup', { query: { token } }).then(setInv, setErr);
  }, [token]);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await api('/auth/invitations/accept', { body: { token, full_name: name, password: pw } });
      setDone(true);
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  }
  if (done)
    return (
      <p>
        Account created. <Link href="/login" className="text-brand-700 underline">Sign in</Link>
      </p>
    );
  return (
    <form onSubmit={submit} className="space-y-4">
      <h1 className="text-lg font-semibold">Accept invitation</h1>
      <ErrorBox error={err} />
      {inv && <p className="text-gray-600">Joining as <b>{inv.email}</b> ({inv.role})</p>}
      <Field label="Full name">
        <Input value={name} onChange={(e) => setName(e.target.value)} required />
      </Field>
      <Field label="Password" hint="At least 10 characters with letters and numbers">
        <Input type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} required />
      </Field>
      <Button variant="primary" className="w-full" busy={busy} type="submit" disabled={!token}>
        Create account
      </Button>
    </form>
  );
}
export default function Page() {
  return (
    <Suspense>
      <Accept />
    </Suspense>
  );
}
