'use client';
import { Suspense, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { api } from '@/lib/api';
import { Button, ErrorBox, Field, Input } from '@/components/ui';

function Reset() {
  const token = useSearchParams().get('token');
  const [email, setEmail] = useState('');
  const [pw, setPw] = useState('');
  const [done, setDone] = useState<string | null>(null);
  const [err, setErr] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      if (token) {
        await api('/auth/password-reset/confirm', { body: { token, new_password: pw } });
        setDone('Password updated. You can now sign in.');
      } else {
        await api('/auth/password-reset/request', { body: { email } });
        setDone('If that account exists, a reset link has been sent.');
      }
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} className="space-y-4">
      <h1 className="text-lg font-semibold">Reset password</h1>
      <ErrorBox error={err} />
      {done ? (
        <p className="text-green-700">{done}</p>
      ) : token ? (
        <Field label="New password" hint="At least 10 characters with letters and numbers">
          <Input type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} required />
        </Field>
      ) : (
        <Field label="Email">
          <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </Field>
      )}
      {!done && (
        <Button variant="primary" className="w-full" busy={busy} type="submit">
          {token ? 'Set password' : 'Send reset link'}
        </Button>
      )}
      <div className="text-center">
        <Link href="/login" className="text-brand-700 hover:underline">
          Back to sign in
        </Link>
      </div>
    </form>
  );
}
export default function Page() {
  return (
    <Suspense>
      <Reset />
    </Suspense>
  );
}
