'use client';
import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { api, setAccessToken } from '@/lib/api';
import { Button, ErrorBox, Field, Input } from '@/components/ui';

function LoginForm() {
  const router = useRouter();
  const next = useSearchParams().get('next') || '/dashboard';
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [mfaToken, setMfaToken] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<any>(null);

  const done = (r: any) => {
    setAccessToken(r.access_token);
    router.replace(next.startsWith('/') && !next.startsWith('//') ? next : '/dashboard');
  };

  const [demo, setDemo] = useState(false);
  const [signup, setSignup] = useState(false);
  useEffect(() => {
    fetch('/api/v1/auth/signup-status')
      .then((r) => r.json())
      .then((j) => setSignup(!!j?.data?.enabled))
      .catch(() => undefined);
    fetch('/api/v1/health')
      .then((r) => r.json())
      .then((j) => setDemo(!!j?.data?.demo))
      .catch(() => undefined);
  }, []);

  async function login(em: string, pw: string) {
    setBusy(true);
    setErr(null);
    try {
      if (mfaToken) done(await api('/auth/mfa/verify', { body: { mfa_token: mfaToken, code } }));
      else {
        const r = await api('/auth/login', { body: { email: em, password: pw } });
        if (r.mfa_required) setMfaToken(r.mfa_token);
        else done(r);
      }
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  }
  function submit(e: React.FormEvent) {
    e.preventDefault();
    login(email, password);
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <h1 className="text-lg font-semibold">{mfaToken ? 'Two-factor verification' : 'Sign in'}</h1>
      <ErrorBox error={err} />
      {mfaToken ? (
        <Field label="6-digit code from your authenticator app">
          <Input inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} autoFocus required />
        </Field>
      ) : (
        <>
          <Field label="Email">
            <Input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus required />
          </Field>
          <Field label="Password">
            <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </Field>
        </>
      )}
      <Button variant="primary" className="w-full" busy={busy} type="submit">
        {mfaToken ? 'Verify' : 'Sign in'}
      </Button>
      {!mfaToken && (
        <div className="text-center">
          <Link href="/reset-password" className="text-brand-700 hover:underline">
            Forgot password?
          </Link>
          {signup && (
            <div className="mt-2">
              New here?{' '}
              <Link href="/signup" className="font-medium text-brand-700 hover:underline">
                Create an account
              </Link>
            </div>
          )}
        </div>
      )}
      {demo && !mfaToken && (
        <div className="border-t border-gray-200 pt-4">
          <p className="mb-2 text-xs font-medium text-gray-500">Demo accounts: click to sign in</p>
          <div className="grid grid-cols-2 gap-2">
            {DEMO_USERS.map(([em, role, sees]) => (
              <button
                key={em}
                type="button"
                disabled={busy}
                onClick={() => {
                  setEmail(em);
                  setPassword(DEMO_PASSWORD);
                  login(em, DEMO_PASSWORD);
                }}
                className="rounded-md border border-gray-200 px-3 py-2 text-left hover:border-brand-400 hover:bg-brand-50 disabled:opacity-50"
              >
                <div className="font-medium">{role}</div>
                <div className="text-xs text-gray-500">{sees}</div>
              </button>
            ))}
          </div>
          <p className="mt-2 text-xs text-gray-400">Password for every demo account: {DEMO_PASSWORD}</p>
        </div>
      )}
    </form>
  );
}

const DEMO_PASSWORD = 'Password@123';
const DEMO_USERS: Array<[string, string, string]> = [
  ['founder@crm.local', 'Founder', 'Whole company'],
  ['manager@crm.local', 'Sales manager', 'Team + unassigned'],
  ['swedha@crm.local', 'Sales exec · Swedha', 'Own leads & deals'],
  ['rahul@crm.local', 'Sales exec · Rahul', 'Own leads & deals'],
  ['ops@crm.local', 'Lead operations', 'Intake & assignment'],
  ['finance@crm.local', 'Finance', 'Revenue & reconciliation'],
  ['admin@crm.local', 'Admin', 'Users, settings, automations'],
];

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
