'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { apiFetch } from '@/lib/client/api';
import { cx } from '@/lib/utils';
import { Button, Spinner } from '../ui';
import { Select } from '../ui/select';
import {
  SettingsProviderDetail,
  SOURCE_LABELS,
  type ProviderRow,
} from './settings-provider-detail';

interface TestResult {
  ok: boolean;
  detail: string;
}

/**
 * Providers master-detail editor for Settings. Every capability from the old
 * Providers modal lives here: encrypted BYOK save/delete, OAuth popup flow
 * with cleanup, connection tests, docs links, env fallback notice, and the
 * model list. Secrets are only ever sent to the server; the masked preview
 * is the only credential material rendered.
 */
export function SettingsProviders({
  onChanged,
  initialSelectedId,
  focusedProviderId,
  focusedNonce,
}: {
  onChanged: () => void;
  initialSelectedId?: string | null;
  /** Search-driven selection applied without remounting (drafts survive). */
  focusedProviderId?: string | null;
  focusedNonce?: number | null;
}) {
  const [providers, setProviders] = useState<ProviderRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [tests, setTests] = useState<Record<string, TestResult>>({});
  const [note, setNote] = useState<string | null>(null);
  const [oauthPending, setOauthPending] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'connected' | 'missing'>('all');
  const [selectedId, setSelectedId] = useState<string | null>(
    focusedProviderId ?? initialSelectedId ?? null,
  );
  const [appliedFocusNonce, setAppliedFocusNonce] = useState<number | null>(null);
  // Search selection syncs during render (no remount), preserving key drafts
  // for the previously selected provider.
  if (focusedNonce !== null && focusedNonce !== undefined && focusedNonce !== appliedFocusNonce) {
    setAppliedFocusNonce(focusedNonce);
    if (focusedProviderId) {
      // A focus jump must not be hidden by list filters from earlier manual
      // browsing; API key drafts stay untouched.
      setQuery('');
      setStatusFilter('all');
      setSelectedId(focusedProviderId);
    }
  }
  const oauthCleanupRef = useRef<(() => void) | null>(null);
  const oauthPendingRef = useRef<string | null>(null);
  const oauthGenerationRef = useRef(0);
  const updateOauthPending = useCallback((id: string | null) => {
    oauthPendingRef.current = id;
    setOauthPending(id);
  }, []);

  // Unmount (Settings closed or section switched away) cancels any pending
  // OAuth popup handling exactly like the modal cleanup did.
  useEffect(() => {
    oauthGenerationRef.current += 1;
    return () => {
      oauthGenerationRef.current += 1;
      oauthCleanupRef.current?.();
      oauthCleanupRef.current = null;
    };
  }, []);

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
    void (async () => {
      await refresh();
    })();
  }, [refresh]);

  const filtered = useMemo(() => {
    if (!providers) return [];
    const needle = query.trim().toLowerCase();
    return providers.filter((provider) => {
      const matchesQuery =
        !needle ||
        provider.label.toLowerCase().includes(needle) ||
        provider.id.toLowerCase().includes(needle);
      const connected = provider.credential.source !== 'none';
      const matchesStatus =
        statusFilter === 'all' || (statusFilter === 'connected' ? connected : !connected);
      return matchesQuery && matchesStatus;
    });
  }, [providers, query, statusFilter]);

  const selected = filtered.find((provider) => provider.id === selectedId) ?? filtered[0] ?? null;

  const setBusyFor = (id: string, value: boolean) =>
    setBusy((previous) => ({ ...previous, [id]: value }));

  // A credential change invalidates only that provider's cached test result.
  const clearTestFor = (id: string) =>
    setTests((previous) => {
      if (!(id in previous)) return previous;
      const next = { ...previous };
      delete next[id];
      return next;
    });

  const saveKey = async (id: string) => {
    if (oauthPendingRef.current) return;
    const submittedDraft = keyDrafts[id] ?? '';
    const apiKey = submittedDraft.trim();
    if (!apiKey) return;
    setBusyFor(id, true);
    try {
      await apiFetch(`/api/providers/${id}/credentials`, {
        method: 'POST',
        body: JSON.stringify({ kind: 'api-key', apiKey }),
      });
      // Clear only when the draft is still the submitted text; newer typing
      // made while the save was in flight must survive.
      setKeyDrafts((previous) =>
        previous[id] === submittedDraft ? { ...previous, [id]: '' } : previous,
      );
      clearTestFor(id);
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
      clearTestFor(id);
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
        if (event.origin !== window.location.origin) return;
        const data = event.data as { source?: string; ok?: boolean; message?: string } | null;
        if (!data || data.source !== 'forge-oauth') return;
        finish();
        if (data.ok) clearTestFor(id);
        setNote(data.message ?? (data.ok ? 'Connected.' : 'OAuth failed.'));
        void refresh();
        onChanged();
        setBusyFor(id, false);
      };
      window.addEventListener('message', handler);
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

  if (!providers) {
    if (error) {
      return (
        <div className="max-w-xl">
          <p
            role="alert"
            className="border-danger/30 bg-danger/[0.08] text-danger mb-3 rounded-lg border px-3 py-2 text-xs"
          >
            {error}
          </p>
          <Button size="sm" variant="outline" onClick={() => void refresh()}>
            Retry
          </Button>
        </div>
      );
    }
    return (
      <div className="text-muted flex items-center gap-2 p-6 text-xs">
        <Spinner /> Loading providers…
      </div>
    );
  }

  return (
    <div>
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
      <p className="text-muted-2 mb-3 font-mono text-[9px] tracking-widest uppercase">
        byok api keys · oauth · local runtimes
      </p>
      <div className="flex flex-col gap-3 lg:flex-row">
        <div className="w-full shrink-0 lg:w-64">
          <label className="border-line focus-within:border-lime/60 focus-within:ring-lime/40 flex h-8 items-center gap-2 rounded-lg border bg-[#0b0f14] px-2.5 focus-within:ring-2">
            <Search className="text-muted-2 h-3.5 w-3.5" />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search providers"
              aria-label="Search providers"
              className="text-fg placeholder:text-muted-2 w-full bg-transparent text-xs focus:outline-none"
            />
          </label>
          <div className="mt-2">
            <span className="text-muted-2 block font-mono text-[9px] tracking-widest uppercase">
              status
            </span>
            <Select
              ariaLabel="Filter providers by status"
              size="md"
              className="mt-1 w-full"
              value={statusFilter}
              onChange={(next) => setStatusFilter(next as typeof statusFilter)}
              options={[
                { value: 'all', label: 'all statuses' },
                { value: 'connected', label: 'connected' },
                { value: 'missing', label: 'not connected' },
              ]}
            />
          </div>
          <ul className="mt-3 max-h-56 space-y-1 overflow-y-auto lg:max-h-[52vh]">
            {filtered.map((provider) => {
              const isConnected = provider.credential.source !== 'none';
              const isSelected = selected?.id === provider.id;
              return (
                <li key={provider.id}>
                  <button
                    type="button"
                    aria-current={isSelected ? 'true' : undefined}
                    onClick={() => setSelectedId(provider.id)}
                    className={cx(
                      'w-full rounded-lg border px-2.5 py-2 text-left transition-colors',
                      isSelected
                        ? 'border-lime/30 bg-lime/[0.07]'
                        : 'hover:bg-surface-3 border-transparent',
                    )}
                  >
                    <span className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-medium text-[#e4ebf1]">
                        {provider.label}
                      </span>
                      <span
                        className={cx(
                          'h-1.5 w-1.5 shrink-0 rounded-full',
                          isConnected ? 'bg-mint' : 'bg-danger',
                        )}
                      />
                    </span>
                    <span className="text-muted-2 mt-0.5 block truncate font-mono text-[9px]">
                      {SOURCE_LABELS[provider.credential.source] ?? 'not connected'}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {filtered.length === 0 ? (
            <p className="text-muted-2 px-2 py-4 text-[11px]">No providers match.</p>
          ) : null}
        </div>

        <div
          id="settings-provider-detail"
          className="border-line bg-surface-2 min-w-0 flex-1 rounded-xl border p-4"
        >
          {selected ? (
            <SettingsProviderDetail
              provider={selected}
              testResult={tests[selected.id]}
              busy={busy[selected.id] === true}
              oauthPending={oauthPending !== null}
              keyDraft={keyDrafts[selected.id] ?? ''}
              onKeyDraftChange={(value) =>
                setKeyDrafts((previous) => ({ ...previous, [selected.id]: value }))
              }
              onSave={() => void saveKey(selected.id)}
              onDisconnect={() => void disconnect(selected.id)}
              onTest={() => void test(selected.id)}
              onConnectOAuth={() => void connectOAuth(selected.id)}
            />
          ) : (
            <p className="text-muted-2 text-xs">Select a provider to see its details.</p>
          )}
        </div>
      </div>
      <p className="text-muted-2 border-line mt-3 border-t pt-2.5 font-mono text-[9px] leading-relaxed">
        Keys are encrypted with AES-256-GCM before they touch the database. Environment variables
        are read but never saved. See docs/providers.md for OAuth setup.
      </p>
    </div>
  );
}
