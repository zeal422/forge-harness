'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Cable, KeyRound, PlugZap, Trash2, X } from 'lucide-react';
import { apiFetch } from '@/lib/client/api';
import type { ProviderCredentialSummary } from '@/lib/providers/types';
import { cx } from '@/lib/utils';
import { Badge, Button, Spinner } from '../ui';
interface ProviderRow {
  id: string;
  label: string;
  kind: string;
  docsUrl: string;
  models: Array<{ id: string; label: string }>;
  defaultModel: string;
  authMethods: Array<'api-key' | 'oauth'>;
  requiresAuth: boolean;
  oauthAvailable: boolean;
  oauthNotes?: string;
  credential: ProviderCredentialSummary;
}
interface TestResult {
  ok: boolean;
  detail: string;
}

const SOURCE_LABELS: Record<string, string> = {
  stored: 'saved credential',
  environment: 'environment variable',
  none: 'not connected',
};

export function ProvidersModal({
  open,
  onClose,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [providers, setProviders] = useState<ProviderRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [tests, setTests] = useState<Record<string, TestResult>>({});
  const [note, setNote] = useState<string | null>(null);
  const [oauthPending, setOauthPending] = useState<string | null>(null);
  const oauthCleanupRef = useRef<(() => void) | null>(null);
  const oauthPendingRef = useRef<string | null>(null);
  const oauthGenerationRef = useRef(0);
  const updateOauthPending = useCallback((id: string | null) => {
    oauthPendingRef.current = id;
    setOauthPending(id);
  }, []);
  const onCloseRef = useRef<() => void>(onClose);
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  // Escape closes; focus enters the panel, Tab stays inside, close restores it.
  useEffect(() => {
    if (!open) return;
    oauthGenerationRef.current += 1;
    const panel = panelRef.current;
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onCloseRef.current();
        return;
      }
      if (event.key === 'Tab' && panel) {
        const focusables = panel.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
        );
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (
          event.shiftKey &&
          (document.activeElement === first || document.activeElement === panel)
        ) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      oauthGenerationRef.current += 1;
      window.removeEventListener('keydown', onKeyDown);
      oauthCleanupRef.current?.();
      oauthCleanupRef.current = null;
      previouslyFocused?.focus();
    };
  }, [open]);
  // Monotonic refresh sequence: stale GETs must not overwrite fresher state.
  const refreshSeqRef = useRef(0);
  const refresh = useCallback(async () => {
    const mySeq = ++refreshSeqRef.current;
    try {
      const result = await apiFetch<{ providers: ProviderRow[] }>('/api/providers');
      if (refreshSeqRef.current !== mySeq) return;
      setProviders(result.providers);
      setError(null);
    } catch (caught) {
      if (refreshSeqRef.current !== mySeq) return;
      setError(caught instanceof Error ? caught.message : 'Failed to load providers.');
    }
  }, []);
  useEffect(() => {
    if (!open) return;
    const mySeq = ++refreshSeqRef.current;
    let cancelled = false;
    apiFetch<{ providers: ProviderRow[] }>('/api/providers')
      .then((result) => {
        if (cancelled || refreshSeqRef.current !== mySeq) return;
        setProviders(result.providers);
        setError(null);
      })
      .catch((caught: unknown) => {
        if (cancelled || refreshSeqRef.current !== mySeq) return;
        setError(caught instanceof Error ? caught.message : 'Failed to load providers.');
      });
    return () => {
      cancelled = true;
    };
  }, [open]);
  const setBusyFor = (id: string, value: boolean) =>
    setBusy((previous) => ({ ...previous, [id]: value }));
  const saveKey = async (id: string) => {
    if (oauthPendingRef.current) return;
    const apiKey = (keyDrafts[id] ?? '').trim();
    if (!apiKey) return;
    setBusyFor(id, true);
    try {
      await apiFetch(`/api/providers/${id}/credentials`, {
        method: 'POST',
        body: JSON.stringify({ kind: 'api-key', apiKey }),
      });
      setKeyDrafts((previous) => ({ ...previous, [id]: '' }));
      setNote(`Saved API key for ${id}.`);
      await refresh();
      onChanged();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Failed to save the API key.');
    } finally {
      setBusyFor(id, false);
    }
  };
  const disconnect = async (id: string) => {
    setBusyFor(id, true);
    try {
      await apiFetch(`/api/providers/${id}/credentials`, { method: 'DELETE' });
      setNote(`Disconnected ${id}.`);
      await refresh();
      onChanged();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Failed to disconnect.');
    } finally {
      setBusyFor(id, false);
    }
  };
  const test = async (id: string) => {
    if (oauthPendingRef.current) return;
    setBusyFor(id, true);
    try {
      const result = await apiFetch<TestResult>(`/api/providers/${id}/test`, { method: 'POST' });
      setTests((previous) => ({ ...previous, [id]: result }));
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : 'Connection test failed.';
      setTests((previous) => ({ ...previous, [id]: { ok: false, detail: message } }));
    } finally {
      setBusyFor(id, false);
    }
  };
  const connectOAuth = async (id: string) => {
    if (oauthPendingRef.current) return;
    setBusyFor(id, true);
    updateOauthPending(id);
    const generation = oauthGenerationRef.current;
    try {
      const { authorizeUrl } = await apiFetch<{ authorizeUrl: string }>(
        `/api/providers/${id}/oauth/start`,
        { method: 'POST' },
      );
      if (oauthGenerationRef.current !== generation) {
        updateOauthPending(null);
        setBusyFor(id, false);
        return;
      }
      const popup = window.open(authorizeUrl, 'forge-oauth', 'width=640,height=720');
      if (!popup) {
        setError(
          'The OAuth popup was blocked by the browser. Allow popups for this site, then try again.',
        );
        updateOauthPending(null);
        setBusyFor(id, false);
        return;
      }
      const release = () => {
        oauthCleanupRef.current = null;
        updateOauthPending(null);
      };
      const finish = () => {
        oauthCleanupRef.current = null;
        window.removeEventListener('message', handler);
        clearInterval(popupTimer);
        try {
          popup.close();
        } catch {}
        release();
      };
      const handler = (event: MessageEvent) => {
        // The OAuth popup posts from this app's own origin; ignore anything else.
        if (event.origin !== window.location.origin) return;
        const data = event.data as { source?: string; ok?: boolean; message?: string } | null;
        if (!data || data.source !== 'forge-oauth') return;
        finish();
        setNote(data.message ?? (data.ok ? 'Connected.' : 'OAuth failed.'));
        void refresh();
        onChanged();
        setBusyFor(id, false);
      };
      window.addEventListener('message', handler);
      // Popup closed without completing: release spinner and listener.
      const popupTimer = setInterval(() => {
        if (!popup || popup.closed) {
          finish();
          setBusyFor(id, false);
        }
      }, 1000);
      oauthCleanupRef.current = finish;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Failed to start the OAuth flow.');
      setBusyFor(id, false);
      updateOauthPending(null);
    }
  };
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center p-4">
      <button
        type="button"
        aria-label="Close providers"
        className="absolute inset-0 bg-black/70"
        onClick={onClose}
      />
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Providers"
        className="border-line-strong bg-surface relative flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border shadow-2xl outline-none"
      >
        <div className="border-line flex items-center gap-2 border-b px-4 py-3">
          <PlugZap className="text-lime h-4 w-4" />
          <div className="min-w-0 flex-1">
            <p className="text-fg text-sm font-semibold">Providers</p>
            <p className="text-muted-2 font-mono text-[9px] tracking-widest uppercase">
              byok api keys · oauth · local runtimes
            </p>
          </div>
          <Button size="icon" variant="ghost" onClick={onClose} title="Close" aria-label="Close">
            <X className="h-4 w-4" />
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          {error ? (
            <p
              role="alert"
              className="border-danger/30 bg-danger/[0.08] text-danger mb-3 rounded-lg border px-3 py-2 text-xs"
            >
              {error}
            </p>
          ) : null}
          {note ? (
            <p
              role="status"
              className="border-mint/25 bg-mint/[0.08] text-mint mb-3 rounded-lg border px-3 py-2 text-xs"
            >
              {note}
            </p>
          ) : null}
          {!providers ? (
            <div className="text-muted flex items-center gap-2 p-6 text-xs">
              <Spinner /> Loading providers…
            </div>
          ) : (
            <ul className="space-y-2">
              {providers.map((provider) => {
                const connected = provider.credential.source !== 'none';
                return (
                  <li
                    key={provider.id}
                    className={cx(
                      'bg-surface-2 rounded-xl border p-3',
                      connected ? 'border-lime/25' : 'border-line',
                    )}
                  >
                    <div className="flex items-center gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="flex items-center gap-2 text-sm font-medium text-[#e4ebf1]">
                          {provider.label}
                          <Badge variant={connected ? 'accent' : 'neutral'}>
                            {SOURCE_LABELS[provider.credential.source] ?? 'not connected'}
                          </Badge>
                        </p>
                        <p className="text-muted-2 mt-0.5 truncate font-mono text-[10px]">
                          {provider.credential.preview ??
                            provider.docsUrl.replace(/^https:\/\//, '')}
                          {provider.credential.expiresAt
                            ? ` · expires ${new Date(provider.credential.expiresAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
                            : ''}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          size="sm"
                          variant="ghost"
                          loading={busy[provider.id] === true}
                          disabled={oauthPending !== null}
                          onClick={() => void test(provider.id)}
                          aria-label={`Test ${provider.label} connection`}
                          title="Test connection"
                        >
                          <Cable className="h-3 w-3" /> Test
                        </Button>
                        {connected && provider.credential.source === 'stored' ? (
                          <Button
                            size="sm"
                            variant="danger"
                            loading={busy[provider.id] === true}
                            disabled={oauthPending !== null}
                            onClick={() => void disconnect(provider.id)}
                            aria-label={`Remove saved ${provider.label} credential`}
                            title={`Remove saved ${provider.label} credential`}
                          >
                            <Trash2 className="h-3 w-3" />
                          </Button>
                        ) : null}
                      </div>
                    </div>
                    {tests[provider.id] ? (
                      <p
                        role="status"
                        className={cx(
                          'mt-2 rounded-md px-2 py-1.5 font-mono text-[10px]',
                          tests[provider.id]!.ok
                            ? 'bg-mint/10 text-mint'
                            : 'bg-danger/10 text-danger',
                        )}
                      >
                        {tests[provider.id]!.detail}
                      </p>
                    ) : null}

                    <div className="mt-2.5 flex flex-wrap items-center gap-2">
                      {provider.authMethods.includes('api-key') ? (
                        <form
                          className="flex min-w-0 flex-1 items-center gap-1.5"
                          onSubmit={(event) => {
                            event.preventDefault();
                            void saveKey(provider.id);
                          }}
                        >
                          <div className="border-line focus-within:border-lime/60 focus-within:ring-lime/40 flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md border bg-[#0a0e13] px-2 focus-within:ring-2">
                            <KeyRound className="text-muted-2 h-3 w-3 shrink-0" />
                            <input
                              aria-label={`${provider.label} API key`}
                              value={keyDrafts[provider.id] ?? ''}
                              onChange={(event) =>
                                setKeyDrafts((previous) => ({
                                  ...previous,
                                  [provider.id]: event.target.value,
                                }))
                              }
                              placeholder={
                                provider.credential.source === 'environment'
                                  ? 'Overrides the environment key'
                                  : `${provider.id} API key`
                              }
                              type="password"
                              autoComplete="off"
                              className="text-fg placeholder:text-muted-2 w-full bg-transparent font-mono text-[10px] focus:outline-none"
                            />
                          </div>
                          <Button
                            size="sm"
                            variant="primary"
                            type="submit"
                            loading={busy[provider.id] === true}
                            disabled={
                              !(keyDrafts[provider.id] ?? '').trim() || oauthPending !== null
                            }
                            aria-label={`Save ${provider.label} API key`}
                          >
                            Save
                          </Button>
                        </form>
                      ) : null}
                      {provider.oauthAvailable ? (
                        <Button
                          size="sm"
                          variant="outline"
                          loading={busy[provider.id] === true}
                          disabled={oauthPending !== null}
                          onClick={() => void connectOAuth(provider.id)}
                          aria-label={`Connect ${provider.label} with OAuth`}
                          title={provider.oauthNotes}
                        >
                          Connect with OAuth
                        </Button>
                      ) : null}
                    </div>

                    {provider.oauthAvailable && provider.oauthNotes ? (
                      <p className="text-warn/80 mt-1.5 font-mono text-[9px] leading-relaxed">
                        {provider.oauthNotes}
                      </p>
                    ) : null}
                    {!provider.oauthAvailable && provider.authMethods.includes('oauth') ? (
                      <p className="text-muted-2 mt-1.5 font-mono text-[9px] leading-relaxed">
                        {provider.oauthNotes ??
                          'OAuth sign-in is not configured for this provider on this instance. See docs/providers.md for OAuth setup.'}
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="border-line border-t px-4 py-2.5">
          <p className="text-muted-2 font-mono text-[9px] leading-relaxed">
            Keys are encrypted with AES-256-GCM before they touch the database. Environment
            variables are read but never saved. See docs/providers.md for OAuth setup.
          </p>
        </div>
      </div>
    </div>
  );
}
