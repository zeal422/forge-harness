'use client';

import { memo, useMemo } from 'react';
import { Download, RefreshCw, Save, Trash2 } from 'lucide-react';
import type { AppConfig } from '@/lib/client/types';
import type { PermissionMode, SessionDetail } from '@/lib/types';
import { cx, formatCost, formatDuration, formatTokens, pluralize } from '@/lib/utils';
import { deleteSessionConfirmMessage } from '@/lib/client/workspace-delete';
import { selectSelectableProviders } from '@/lib/client/provider-selection';
import { Badge, Button } from './ui';
import { Select } from './ui/select';
import { MODE_LABELS, MODE_TOOLTIPS } from './permission-modes';
import type { useRunPanelEditor } from './run-panel-state';

function RunPanelInner({
  session,
  config,
  editor,
  running,
  onDelete,
  workspacePath,
  projectName,
  workspaceProtected = false,
}: {
  session: SessionDetail;
  config: AppConfig;
  editor: ReturnType<typeof useRunPanelEditor>;
  /** UI run state: the optimistic send is running before the detail says so. */
  running: boolean;
  onDelete: (id: string) => void;
  workspacePath?: string;
  projectName?: string | null;
  workspaceProtected?: boolean;
}) {
  const {
    title,
    setTitle,
    model,
    setModel,
    providerId,
    setProviderId,
    mode,
    setMode,
    systemPrompt,
    setSystemPrompt,
    dirty,
    saving,
    saveError,
    save,
    reload,
  } = editor;

  const stats = session.stats;
  const cards = [
    {
      label: 'tokens',
      // Zero means the provider never reported usage for this session. Show
      // that honestly instead of inventing a number.
      value: stats.totalTokens === 0 ? 'not reported' : formatTokens(stats.totalTokens),
    },
    { label: 'tool calls', value: String(stats.toolCalls) },
    { label: 'turns', value: String(stats.turns) },
    { label: 'runtime', value: formatDuration(stats.durationMs) },
    {
      label: 'est. cost',
      // 0 with no cost data at all (no reported usage, unknown pricing, or a
      // free local model) is not a measured $0.00. Show '-' instead of a
      // confident invented number.
      value: stats.costUsd === 0 ? '-' : formatCost(stats.costUsd),
    },
  ];

  // Per-tool rollup computed from the persisted transcript, so it survives a
  // reload exactly like the cards above (nothing lives in client memory).
  // Memoized on the transcript identity: AppShell rerenders on every
  // streamed delta and unrelated state change, and the rollup only needs
  // recomputing when the messages themselves changed.
  const toolRows = useMemo(() => {
    const rows = new Map<string, { runs: number; failures: number; totalMs: number }>();
    for (const message of session.messages) {
      for (const call of message.toolCalls) {
        const row = rows.get(call.tool) ?? { runs: 0, failures: 0, totalMs: 0 };
        row.runs += 1;
        if (call.status === 'error' || call.status === 'denied') row.failures += 1;
        row.totalMs += call.durationMs ?? 0;
        rows.set(call.tool, row);
      }
    }
    return rows;
  }, [session.messages]);
  // "Last run" describes the run that produced the stats, so the identity
  // comes from the persisted stats fields; the dropdowns only stand in before
  // any run has happened.
  const lastRunProviderId = stats.providerId ?? providerId;
  const providerLabel =
    config.providers.find((item) => item.id === lastRunProviderId)?.label ?? lastRunProviderId;
  const provider = config.providers.find((item) => item.id === providerId);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <p className="text-muted-2 px-3 pt-3 font-mono text-[9px] tracking-widest uppercase">
        last run
      </p>
      <p className="text-muted px-3 pb-1 font-mono text-[10px]">
        {providerLabel} · {stats.model ?? model}
      </p>
      <div className="grid grid-cols-2 gap-2 px-3">
        {cards.map((card) => (
          <div
            key={card.label}
            className={cx(
              'border-line bg-surface-2 rounded-lg border px-3 py-2',
              card.label === 'est. cost' && 'col-span-2',
            )}
          >
            <p className="text-muted-2 font-mono text-[9px] tracking-widest uppercase">
              {card.label}
            </p>
            <p className="mt-0.5 font-mono text-base text-[#e4ebf1]">{card.value}</p>
          </div>
        ))}
      </div>

      {toolRows.size > 0 ? (
        <div className="border-line mt-2 border-t px-3 py-3">
          <p className="text-muted-2 mb-2 font-mono text-[9px] tracking-widest uppercase">
            per-tool timings
          </p>
          <table className="w-full font-mono text-[10px]">
            <thead>
              <tr className="text-muted-2 text-left">
                <th className="pb-1 font-normal">tool</th>
                <th className="pb-1 text-right font-normal">calls</th>
                <th className="pb-1 text-right font-normal">failed</th>
                <th className="pb-1 text-right font-normal">time</th>
              </tr>
            </thead>
            <tbody className="text-[#b9c6d2]">
              {[...toolRows.entries()].map(([tool, row]) => (
                <tr key={tool}>
                  <td className="py-0.5">{tool}</td>
                  <td className="py-0.5 text-right">{row.runs}</td>
                  <td className={cx('py-0.5 text-right', row.failures > 0 && 'text-danger')}>
                    {row.failures}
                  </td>
                  <td className="py-0.5 text-right">{formatDuration(row.totalMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      <div className="border-line border-t px-3 py-3">
        <p className="text-muted-2 mb-2 font-mono text-[9px] tracking-widest uppercase">
          session settings
        </p>
        <div className="space-y-2.5">
          <label className="block">
            <span className="text-muted mb-1 block text-[10px]">Title</span>
            <input
              maxLength={120}
              value={title}
              onChange={(event) => {
                setTitle(event.target.value);
              }}
              className="border-line-strong text-fg focus:border-lime/50 h-8 w-full rounded-md border bg-[#0a0e13] px-2.5 text-xs focus:outline-none"
            />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="block">
              <span className="text-muted mb-1 block text-[10px]">Provider</span>
              <Select
                size="md"
                value={providerId}
                onChange={(next) => {
                  setProviderId(next);
                  const nextProvider = config.providers.find((item) => item.id === next);
                  const nextModels = nextProvider?.models ?? [];
                  const fallbackModel = nextProvider?.defaultModel ?? nextModels[0]?.id;
                  if (fallbackModel && !nextModels.some((item) => item.id === model)) {
                    setModel(fallbackModel);
                  }
                }}
                options={selectSelectableProviders(config.providers, [
                  providerId,
                  session.providerId,
                ]).map((item) => ({
                  value: item.id,
                  label: item.label,
                }))}
                ariaLabel="Provider"
              />
            </label>
            <label className="block">
              <span className="text-muted mb-1 block text-[10px]">Permissions</span>
              <Select
                size="md"
                value={mode}
                onChange={(next) => {
                  setMode(next as PermissionMode);
                }}
                options={config.permissionModes.map((item) => ({
                  value: item,
                  label: MODE_LABELS[item],
                  tooltip: MODE_TOOLTIPS[item],
                }))}
                ariaLabel="Permission mode"
              />
            </label>
          </div>
          <label className="block">
            <span className="text-muted mb-1 block text-[10px]">
              Model id {provider ? `· ${provider.label}` : ''}
            </span>
            <input
              value={model}
              onChange={(event) => {
                setModel(event.target.value);
              }}
              className="border-line-strong text-fg focus:border-lime/50 h-8 w-full rounded-md border bg-[#0a0e13] px-2.5 font-mono text-[11px] focus:outline-none"
            />
            {provider ? (
              <span className="text-muted-2 mt-1 block font-mono text-[9px]">
                suggestions: {provider.models.map((item) => item.id).join(', ')}
              </span>
            ) : null}
          </label>
          <label className="block">
            <span className="text-muted mb-1 block text-[10px]">System prompt override</span>
            <textarea
              value={systemPrompt}
              onChange={(event) => {
                setSystemPrompt(event.target.value);
              }}
              rows={4}
              placeholder="Leave empty to use the built-in Forge prompt."
              className="border-line-strong text-fg placeholder:text-muted-2 focus:border-lime/50 w-full resize-none rounded-md border bg-[#0a0e13] p-2 font-mono text-[10.5px] leading-relaxed focus:outline-none"
            />
          </label>
          <Button
            variant="primary"
            size="sm"
            onClick={() => void save()}
            loading={saving}
            disabled={!dirty || saving || running || session.status === 'running'}
          >
            <Save className="h-3 w-3" /> Save settings
          </Button>
          {running || session.status === 'running' ? (
            <p className="text-muted-2 text-[11px]">
              Settings can be saved after the run finishes.
            </p>
          ) : null}
          {saveError ? (
            <p className="border-danger/30 bg-danger/[0.06] text-danger rounded-lg border px-2.5 py-1.5 text-[11px]">
              {saveError}
            </p>
          ) : null}
        </div>
      </div>

      <div className="border-line border-t px-3 py-3">
        <p className="text-muted-2 mb-2 font-mono text-[9px] tracking-widest uppercase">session</p>
        <dl className="text-muted space-y-1 font-mono text-[10px]">
          <div className="flex justify-between gap-2">
            <dt className="text-muted-2">id</dt>
            <dd className="truncate text-[#b9c6d2]">
              {session.id.length > 18 ? `${session.id.slice(0, 18)}…` : session.id}
            </dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-muted-2">project</dt>
            <dd className="truncate text-[#b9c6d2]">{projectName ?? 'scratch'}</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-muted-2">folder</dt>
            <dd className="truncate text-[#b9c6d2]" title={workspacePath ?? config.workspaceRoot}>
              {workspacePath ?? config.workspaceRoot}
            </dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-muted-2">messages</dt>
            <dd className="text-[#b9c6d2]">{pluralize(session.messageCount, 'message')}</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-muted-2">created</dt>
            <dd className="text-[#b9c6d2]">
              {new Date(session.createdAt).toLocaleString('en-US', {
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
              })}
            </dd>
          </div>
        </dl>
        <div className="mt-3 flex flex-wrap gap-2">
          <a
            href={`/api/sessions/${session.id}/export`}
            download
            className="border-line-strong hover:border-lime/40 hover:text-lime inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs text-[#cfdae4] transition-colors"
          >
            <Download className="h-3 w-3" /> Export
          </a>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void reload()}
            disabled={saving}
            title="Reload session from the server"
          >
            <RefreshCw className="h-3 w-3" /> Reload
          </Button>
          <Button
            size="sm"
            variant="danger"
            onClick={() => {
              if (window.confirm(deleteSessionConfirmMessage(session.title, workspaceProtected))) {
                onDelete(session.id);
              }
            }}
          >
            <Trash2 className="h-3 w-3" /> Delete
          </Button>
        </div>
      </div>

      <div className="border-line border-t px-3 py-3">
        <p className="text-muted-2 mb-1.5 font-mono text-[9px] tracking-widest uppercase">
          model health
        </p>
        <div className="flex flex-wrap gap-1.5">
          <Badge variant={config.llmConfigured ? 'success' : 'danger'}>
            {config.llmConfigured ? 'credentials found' : 'credentials missing'}
          </Badge>
          <Badge variant="neutral">thinking {config.thinking ? 'on' : 'off'}</Badge>
          <Badge variant="neutral">v{config.version}</Badge>
        </div>
        <p className="text-muted-2 mt-2 font-mono text-[9px] leading-relaxed">
          Workspace: {workspacePath ?? config.workspaceRoot}
        </p>
      </div>
    </div>
  );
}

// Memoized: AppShell rerenders on every streamed delta, and this form only
// needs to re-render when its own props actually changed.
export const RunPanel = memo(RunPanelInner);
