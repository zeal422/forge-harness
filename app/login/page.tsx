'use client';

import { useEffect, useState } from 'react';

export default function LoginPage() {
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [gateEnabled, setGateEnabled] = useState<boolean | null>(null);

  // With the access gate off this page is a dead end: the config endpoint
  // answers without a cookie, so bounce straight home instead of offering
  // a token form that can only fail.
  useEffect(() => {
    let cancelled = false;
    fetch('/api/config', { cache: 'no-store' })
      .then((response) => {
        if (cancelled) return;
        if (response.ok) {
          const params = new URLSearchParams(window.location.search);
          window.location.replace(params.get('next') || '/');
          return;
        }
        setGateEnabled(true);
      })
      .catch(() => {
        if (!cancelled) setGateEnabled(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? 'Sign-in failed.');
      }
      const params = new URLSearchParams(window.location.search);
      window.location.href = params.get('next') || '/';
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Sign-in failed.');
      setBusy(false);
    }
  };

  if (gateEnabled === null) return null;

  return (
    <div className="bg-canvas grid-bg flex min-h-dvh items-center justify-center px-6">
      <form
        onSubmit={(event) => void submit(event)}
        className="border-line bg-surface w-full max-w-sm rounded-xl border p-6 shadow-2xl"
      >
        <div className="bg-lime mb-4 flex h-9 w-9 items-center justify-center rounded-lg font-mono text-base font-bold text-[#0b0e05]">
          F
        </div>
        <h1 className="text-fg text-sm font-semibold">Sign in to Forge</h1>
        <p className="text-muted mt-1 text-xs leading-relaxed">
          This instance requires an access token. Ask the operator for the value configured in
          <code className="text-muted-2 mx-1 font-mono text-[10px]">FORGE_ACCESS_TOKEN</code>.
        </p>
        <label className="mt-4 block">
          <span className="text-muted mb-1 block text-[10px]">Access token</span>
          <input
            type="password"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            className="border-line-strong text-fg focus:border-lime/50 h-9 w-full rounded-md border bg-[#0a0e13] px-2.5 text-xs focus:outline-none"
            autoFocus
            autoComplete="current-password"
          />
        </label>
        {error ? <p className="text-danger mt-2 text-[11px]">{error}</p> : null}
        <button
          type="submit"
          disabled={busy || token.length === 0}
          className="bg-lime mt-4 h-9 w-full rounded-md font-mono text-xs font-semibold text-[#0b0e05] transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {busy ? 'Signing in…' : 'Continue'}
        </button>
      </form>
    </div>
  );
}
