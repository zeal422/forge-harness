'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/client/api';
import type { AppConfig, EffectiveAppSettings } from '@/lib/client/types';
import type { PermissionMode } from '@/lib/types';
import { selectSelectableProviders } from '@/lib/client/provider-selection';
import { MODE_LABELS } from '../permission-modes';
import { Button, Spinner } from '../ui';
import { Select } from '../ui/select';

const labelClass = 'text-muted-2 block font-mono text-[9px] tracking-widest uppercase';

function useAppSettings(seed?: EffectiveAppSettings | null): {
  settings: EffectiveAppSettings | null;
  error: string | null;
  loaded: boolean;
  refresh: () => Promise<EffectiveAppSettings | null>;
} {
  // A seed from config (already loaded before Settings renders) makes the
  // form usable while the first GET is still pending; the GET response
  // reconciles over it when it arrives.
  const [settings, setSettings] = useState<EffectiveAppSettings | null>(seed ?? null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Monotonic refresh sequence: superseded responses must not overwrite
  // fresher settings or errors (same guard as SettingsProviders.refresh).
  const refreshSeqRef = useRef(0);
  const refresh = useCallback(async () => {
    const mySeq = ++refreshSeqRef.current;
    try {
      const result = await apiFetch<{ settings: EffectiveAppSettings }>('/api/settings');
      if (refreshSeqRef.current !== mySeq) return null;
      setSettings(result.settings);
      setLoaded(true);
      setError(null);
      return result.settings;
    } catch (caught) {
      if (refreshSeqRef.current !== mySeq) return null;
      setError(caught instanceof Error ? caught.message : 'Failed to load settings.');
      return null;
    }
  }, []);
  useEffect(() => {
    void (async () => {
      await refresh();
    })();
  }, [refresh]);
  return { settings, error, loaded, refresh };
}

function SettingsFeedback({ error, note }: { error: string | null; note: string | null }) {
  return (
    <>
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
    </>
  );
}

export function SettingsModels({
  config,
  onChanged,
}: {
  config: AppConfig;
  onChanged: () => void;
}) {
  const {
    settings,
    error: loadError,
    loaded,
    refresh,
  } = useAppSettings({
    defaultProviderId: config.defaultProvider,
    defaultModel: config.defaultModel,
    defaultPermissionMode: config.defaultPermissionMode ?? 'default',
    lastProjectId: null,
  });
  const [providerDraft, setProviderDraft] = useState<string | null>(null);
  const [modelDraft, setModelDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (!settings) {
    if (loadError) {
      return (
        <div className="w-full">
          <SettingsFeedback error={loadError} note={null} />
          <Button size="sm" variant="outline" onClick={() => void refresh()}>
            Retry
          </Button>
        </div>
      );
    }
    return (
      <div className="text-muted flex items-center gap-2 p-6 text-xs">
        <Spinner /> Loading defaults…
      </div>
    );
  }

  const providerId = providerDraft ?? settings.defaultProviderId;
  const model = modelDraft ?? settings.defaultModel;
  const provider = config.providers.find((item) => item.id === providerId);
  const models = provider?.models ?? [];
  const dirty = providerId !== settings.defaultProviderId || model !== settings.defaultModel;

  const save = async () => {
    setSaving(true);
    setError(null);
    setNote(null);
    try {
      await apiFetch('/api/settings', {
        method: 'PATCH',
        body: JSON.stringify({ defaultProviderId: providerId, defaultModel: model }),
      });
      await refresh();
      onChanged();
      setNote(
        'Default provider and model saved. New sessions will use them; existing sessions keep theirs.',
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Failed to save defaults.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="w-full">
      <SettingsFeedback error={error ?? loadError} note={note} />
      {loadError && !loaded ? (
        <div className="mb-3">
          <Button size="sm" variant="outline" onClick={() => void refresh()}>
            Retry
          </Button>
        </div>
      ) : null}
      <p className="text-muted text-xs leading-relaxed">
        Choose the provider and model for new sessions. Per-session provider and model dropdowns in
        the composer still override these defaults, and existing sessions keep the provider and
        model they were created with.
      </p>
      <div className="mt-4 grid gap-3 md:grid-cols-2">
        <div>
          <span className={labelClass}>Default provider</span>
          <Select
            id="settings-default-provider"
            ariaLabel="Default provider"
            size="md"
            className="mt-1 w-full"
            value={providerId}
            onChange={(next) => {
              setProviderDraft(next);
              const nextProvider = config.providers.find((item) => item.id === next);
              setModelDraft(nextProvider?.defaultModel ?? nextProvider?.models[0]?.id ?? '');
            }}
            options={selectSelectableProviders(config.providers, [
              providerId,
              settings.defaultProviderId,
            ]).map((item) => ({
              value: item.id,
              label: item.label,
            }))}
          />
        </div>
        <div>
          <span className={labelClass}>Default model</span>
          <Select
            id="settings-default-model"
            ariaLabel="Default model"
            size="md"
            className="mt-1 w-full"
            value={model}
            onChange={(next) => setModelDraft(next)}
            options={models.map((item) => ({ value: item.id, label: item.label }))}
          />
        </div>
      </div>
      <Button
        variant="primary"
        size="sm"
        className="mt-3"
        onClick={() => void save()}
        loading={saving}
        disabled={!dirty}
      >
        Save defaults
      </Button>
    </div>
  );
}

export function SettingsGeneral({
  config,
  onChanged,
  onOpenModels,
}: {
  config: AppConfig;
  onChanged: () => void;
  onOpenModels: () => void;
}) {
  const { settings, error: loadError, refresh } = useAppSettings();
  const [modeDraft, setModeDraft] = useState<PermissionMode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (!settings) {
    if (loadError) {
      return (
        <div className="w-full">
          <SettingsFeedback error={loadError} note={null} />
          <Button size="sm" variant="outline" onClick={() => void refresh()}>
            Retry
          </Button>
        </div>
      );
    }
    return (
      <div className="text-muted flex items-center gap-2 p-6 text-xs">
        <Spinner /> Loading defaults…
      </div>
    );
  }

  const mode = modeDraft ?? settings.defaultPermissionMode;
  const save = async () => {
    setSaving(true);
    setError(null);
    setNote(null);
    try {
      await apiFetch('/api/settings', {
        method: 'PATCH',
        body: JSON.stringify({ defaultPermissionMode: mode }),
      });
      await refresh();
      onChanged();
      setNote('Default permission mode saved for new sessions.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Failed to save the default mode.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="w-full">
      <SettingsFeedback error={error ?? loadError} note={note} />
      <div className="grid gap-3 lg:grid-cols-2">
        <div
          id="settings-current-defaults"
          className="border-line bg-surface-2 flex flex-col rounded-xl border p-3"
        >
          <p className="text-muted-2 font-mono text-[9px] tracking-widest uppercase">
            current new-session defaults
          </p>
          <p className="text-fg mt-1 font-mono text-[11px] break-all">
            {settings.defaultProviderId} · {settings.defaultModel} ·{' '}
            {settings.defaultPermissionMode}
          </p>
          <Button size="sm" variant="outline" className="mt-auto w-fit pt-2" onClick={onOpenModels}>
            Open Models defaults
          </Button>
        </div>
        <div className="border-line bg-surface-2 rounded-xl border p-3">
          <span className={labelClass}>Default permission mode</span>
          <Select
            id="settings-default-permission-mode"
            ariaLabel="Default permission mode"
            size="md"
            className="mt-1 w-full"
            value={mode}
            onChange={(next) => setModeDraft(next as PermissionMode)}
            options={config.permissionModes.map((item) => ({
              value: item,
              label: MODE_LABELS[item],
            }))}
          />
          <p className="text-muted-2 mt-2 text-[11px] leading-relaxed">
            Applies to sessions created after saving. The composer mode dropdown still overrides it
            per session
            {config.deployTarget === 'vercel' ? '; hosted deployments only allow auto' : ''}.
          </p>
          <Button
            variant="primary"
            size="sm"
            className="mt-3"
            onClick={() => void save()}
            loading={saving}
            disabled={mode === settings.defaultPermissionMode}
          >
            Save mode default
          </Button>
        </div>
      </div>
    </div>
  );
}

interface HealthBody {
  ok: boolean;
  db: boolean;
  llmConfigured: boolean;
  strandedCredentials: number;
  gate: boolean;
  schemaApplied: number;
  sweeper: boolean;
}

export function SettingsRuntime({
  config,
  projectCount,
}: {
  config: AppConfig;
  projectCount: number;
}) {
  const [health, setHealth] = useState<HealthBody | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    apiFetch<HealthBody>('/api/health')
      .then((result) => {
        if (!cancelled) {
          setHealth(result);
          setError(null);
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof Error ? caught.message : 'Failed to load runtime status.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const rows: Array<[string, string]> = [
    ['app version', `v${config.version}`],
    ['runtime', config.deployTarget === 'vercel' ? 'Vercel (hybrid, ephemeral)' : 'local'],
    ['workspace root', config.workspaceRoot],
    ['projects', String(projectCount)],
    ['thinking', config.thinking ? 'enabled' : 'disabled'],
    ['model credentials', config.llmConfigured ? 'configured' : 'missing'],
    ['access gate', health ? (health.gate ? 'token required' : 'loopback only') : '…'],
    [
      'database',
      health ? (health.db ? `ok, schema v${health.schemaApplied}` : 'unavailable') : '…',
    ],
    ['stale-run sweeper', health ? (health.sweeper ? 'running' : 'stopped') : '…'],
  ];

  return (
    <div className="w-full">
      <SettingsFeedback error={error} note={null} />
      {error ? (
        <Button
          size="sm"
          variant="outline"
          className="mb-3"
          onClick={() => {
            setError(null);
            setAttempt((value) => value + 1);
          }}
        >
          Retry
        </Button>
      ) : null}
      <p className="text-muted text-xs leading-relaxed">
        Read-only diagnostics for this Forge instance. No secrets, tokens, or key values are shown
        here.
      </p>
      <dl className="border-line bg-surface-2 mt-4 grid gap-x-6 rounded-xl border md:grid-cols-2">
        {rows.map(([label, value]) => (
          <div
            key={label}
            id={`settings-runtime-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
            className="border-line flex items-center justify-between gap-4 border-b px-3 py-2"
          >
            <dt className="text-muted-2 font-mono text-[10px] tracking-widest uppercase">
              {label}
            </dt>
            <dd className="text-fg truncate font-mono text-[11px]" title={value}>
              {value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
