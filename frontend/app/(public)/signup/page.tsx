'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { api, ApiError, setAccessToken } from '@/lib/api';
import { Button, ErrorBox, Field, Input } from '@/components/ui';

export default function SignupPage() {
  const router = useRouter();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [f, setF] = useState({ full_name: '', email: '', password: '', confirm: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<any>(null);

  useEffect(() => {
    api<{ enabled: boolean }>('/auth/signup-status')
      .then((r) => setEnabled(r.enabled))
      .catch(() => setEnabled(false));
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (f.password !== f.confirm) return setErr(new Error('Passwords do not match'));
    setBusy(true);
    setErr(null);
    try {
      const r: any = await api('/auth/signup', { body: { full_name: f.full_name, email: f.email, password: f.password } });
      setAccessToken(r.access_token);
      router.replace('/dashboard');
    } catch (x) {
      setErr(x);
    } finally {
      setBusy(false);
    }
  }
  const fe = err instanceof ApiError ? err.fieldErrors() : {};
  const up = (k: string) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });

  if (enabled === false)
    return (
      <div className="space-y-3">
        <h1 className="text-lg font-semibold">Sign-up is closed</h1>
        <p className="text-gray-600">New accounts are by invitation. Ask an administrator to invite you.</p>
        <Link href="/login" className="text-brand-700 hover:underline">Back to sign in</Link>
      </div>
    );

  return (
    <form onSubmit={submit} className="space-y-4">
      <h1 className="text-lg font-semibold">Create your account</h1>
      <ErrorBox error={err} />
      <Field label="Full name" error={fe.full_name}><Input autoComplete="name" value={f.full_name} onChange={up('full_name')} autoFocus required /></Field>
      <Field label="Work email" error={fe.email}><Input type="email" autoComplete="username" value={f.email} onChange={up('email')} required /></Field>
      <Field label="Password" error={fe.password} hint="At least 10 characters, with letters and numbers"><Input type="password" autoComplete="new-password" value={f.password} onChange={up('password')} required /></Field>
      <Field label="Confirm password"><Input type="password" autoComplete="new-password" value={f.confirm} onChange={up('confirm')} required /></Field>
      <Button variant="primary" className="w-full" busy={busy} type="submit" disabled={enabled === null}>Create account</Button>
      <div className="text-center">
        <Link href="/login" className="text-brand-700 hover:underline">Already have an account? Sign in</Link>
      </div>
    </form>
  );
}
