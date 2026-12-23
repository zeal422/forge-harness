'use client';

import { Cable, KeyRound, Trash2 } from 'lucide-react';
import type { ProviderCredentialSummary } from '@/lib/providers/types';
import { cx } from '@/lib/utils';
import { Badge, Button } from '../ui';

export interface ProviderRow {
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

export interface ProviderTestResult {
  ok: boolean;
  detail: string;
}

export const SOURCE_LABELS: Record<string, string> = {
  stored: 'saved credential',
  environment: 'environment variable',
  none: 'not connected',
};

/** Detail pane for the selected provider in Settings > Providers. */
export function SettingsProviderDetail({
  provider,
  testResult,
  busy,
  oauthPending,
  keyDraft,
  onKeyDraftChange,
  onSave,
  onDisconnect,
  onTest,
  onConnectOAuth,
}: {
  provider: ProviderRow;
  testResult?: ProviderTestResult;
  busy: boolean;
  oauthPending: boolean;
  keyDraft: string;
  onKeyDraftChange: (value: string) => void;
  onSave: () => void;
  onDisconnect: () => void;
  onTest: () => void;
  onConnectOAuth: () => void;
}) {
  const connected = provider.credential.source !== 'none';
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-fg text-base font-semibold">{provider.label}</p>
        <Badge variant={connected ? 'accent' : 'neutral'}>
          {SOURCE_LABELS[provider.credential.source] ?? 'not connected'}
        </Badge>
        <a
          href={provider.docsUrl}
          target="_blank"
          rel="noreferrer"
          className="text-lime font-mono text-[10px] underline-offset-2 hover:underline"
        >
          Provider docs
        </a>
      </div>
      <p className="text-muted-2 mt-1 truncate font-mono text-[10px]">
        {provider.credential.preview ?? provider.docsUrl.replace(/^https:\/\//, '')}
        {provider.credential.expiresAt
          ? ` · expires ${new Date(provider.credential.expiresAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
          : ''}
      </p>
      {provider.credential.source === 'environment' ? (
        <p className="text-muted mt-2 text-[11px] leading-relaxed">
          Connected through an environment variable. Saving a key here overrides the environment
          value; removing the saved key falls back to it.
        </p>
      ) : null}
      {testResult ? (
        <p
          role="status"
          className={cx(
            'mt-2 rounded-md px-2 py-1.5 font-mono text-[10px]',
            testResult.ok ? 'bg-mint/10 text-mint' : 'bg-danger/10 text-danger',
          )}
        >
          {testResult.detail}
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          id="settings-provider-test"
          size="sm"
          variant="ghost"
          loading={busy}
          disabled={oauthPending}
          onClick={onTest}
          aria-label={`Test ${provider.label} connection`}
          title="Test connection"
        >
          <Cable className="h-3 w-3" /> Test
        </Button>
        {connected && provider.credential.source === 'stored' ? (
          <Button
            size="sm"
            variant="danger"
            loading={busy}
            disabled={oauthPending}
            onClick={onDisconnect}
            aria-label={`Remove saved ${provider.label} credential`}
            title={`Remove saved ${provider.label} credential`}
          >
            <Trash2 className="h-3 w-3" /> Remove saved credential
          </Button>
        ) : null}
        {provider.oauthAvailable ? (
          <Button
            id="settings-provider-oauth"
            size="sm"
            variant="outline"
            loading={busy}
            disabled={oauthPending}
            onClick={onConnectOAuth}
            aria-label={`Connect ${provider.label} with OAuth`}
            title={provider.oauthNotes}
          >
            Connect with OAuth
          </Button>
        ) : null}
      </div>
      {provider.authMethods.includes('api-key') ? (
        <form
          id="settings-provider-api-key"
          className="mt-3 flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            onSave();
          }}
        >
          <div className="border-line focus-within:border-lime/60 focus-within:ring-lime/40 flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md border bg-[#0a0e13] px-2 focus-within:ring-2">
            <KeyRound className="text-muted-2 h-3 w-3 shrink-0" />
            <input
              aria-label={`${provider.label} API key`}
              value={keyDraft}
              onChange={(event) => onKeyDraftChange(event.target.value)}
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
            loading={busy}
            disabled={!keyDraft.trim() || oauthPending}
            aria-label={`Save ${provider.label} API key`}
          >
            Save
          </Button>
        </form>
      ) : null}
      {provider.oauthAvailable && provider.oauthNotes ? (
        <p className="text-warn/80 mt-2 font-mono text-[9px] leading-relaxed">
          {provider.oauthNotes}
        </p>
      ) : null}
      {!provider.oauthAvailable && provider.authMethods.includes('oauth') ? (
        <p className="text-muted-2 mt-2 font-mono text-[9px] leading-relaxed">
          {provider.oauthNotes ??
            'OAuth sign-in is not configured for this provider on this instance. See docs/providers.md for OAuth setup.'}
        </p>
      ) : null}
      <div id="settings-provider-models" className="border-line mt-4 border-t pt-3">
        <p className="text-muted-2 mb-2 font-mono text-[9px] tracking-widest uppercase">models</p>
        <ul className="flex flex-wrap gap-1.5">
          {provider.models.map((model) => (
            <li key={model.id}>
              <Badge variant={model.id === provider.defaultModel ? 'accent' : 'neutral'}>
                {model.label}
              </Badge>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}
