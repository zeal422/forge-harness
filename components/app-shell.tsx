'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/client/api';
import type { AppConfig } from '@/lib/client/types';
import type { PermissionMode, SessionDetail, SessionSummary } from '@/lib/types';
import { parseSlashCommand } from '@/lib/client/slash';
import { estimateCharsToTokens } from '@/lib/utils';
import { INITIAL_RUN_UI, type RunUiState } from '@/lib/client/run-events';
import {
  executeSlashCommand,
  type CompactResponse,
  type SlashCommandContext,
} from '@/lib/client/slash-commands';
import { ChatView } from './chat-view';
import { Composer, type ComposerImage } from './composer';
import { Sidebar } from './sidebar';
import { ProvidersModal } from './providers/providers-modal';
import { BootScreen } from './app-shell/boot-screen';
import { MobileDrawers, type MobilePanel } from './app-shell/mobile-drawers';
import { RightPanel, type RightTab } from './app-shell/right-panel';
import { Button } from './ui';
import { Toast } from './app-shell/toast';
import { TopBar } from './app-shell/top-bar';
import { useRunPolling } from './app-shell/use-run-polling';
import { useRunStream } from './app-shell/use-run-stream';
import { useSessionActions } from './app-shell/use-session-actions';

export function AppShell() {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [session, setSession] = useState<SessionDetail | null>(null);
  const [ui, setUi] = useState<RunUiState>(INITIAL_RUN_UI);
  const [providerId, setProviderId] = useState('zai');
  const [model, setModel] = useState('glm-4-plus');
  const [mode, setMode] = useState<PermissionMode>('default');
  // Drafts are scoped per session so text typed in one chat can never be
  // sent into another by switching sessions with a draft in the box.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draftKey = sessionId ?? 'new';
  const draft = drafts[draftKey] ?? '';
  const setDraft = useCallback(
    (value: string | ((previous: string) => string)) => {
      setDrafts((previous) => ({
        ...previous,
        [draftKey]: typeof value === 'function' ? value(previous[draftKey] ?? '') : value,
      }));
    },
    [draftKey],
  );
  const creatingSessionRef = useRef(false);
  const [rightTab, setRightTab] = useState<RightTab>('files');
  const [rightOpen, setRightOpen] = useState(true);
  const [mobilePanel, setMobilePanel] = useState<MobilePanel>('none');
  const [showProviders, setShowProviders] = useState(false);
  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [bootAttempt, setBootAttempt] = useState(0);
  const [toast, setToast] = useState<string | null>(null);

  const runStreamController = useRef<AbortController | null>(null);
  const activeSessionRef = useRef<string | null>(null);
  const allowedModesRef = useRef<PermissionMode[] | null>(null);

  const { startRunPolling, clearRunPolling } = useRunPolling({
    activeSessionRef,
    setSession,
    setSessions,
    setUi,
  });

  const {
    loadSession,
    sessionLoadError,
    selectSession,
    newSession,
    deleteSession,
    rewind,
    approve,
    answer,
    handleSessionChanged,
  } = useSessionActions({
    sessionId,
    sessions,
    running: ui.run.status === 'running',
    providerId,
    model,
    mode,
    setSessionId,
    setSessions,
    setSession,
    setUi,
    setProviderId,
    setModel,
    setMode,
    activeSessionRef,
    allowedModesRef,
    showToast: setToast,
    startRunPolling,
    clearRunPolling,
  });

  const { resyncAfterRun, sendMessage, stop } = useRunStream({
    sessionId,
    running: ui.run.status === 'running',
    model,
    providerId,
    mode,
    setMode,
    setSessionId,
    setSession,
    setSessions,
    setUi,
    activeSessionRef,
    runStreamController,
    showToast: setToast,
    startRunPolling,
    clearRunPolling,
  });

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(timer);
  }, [toast]);

  const showToast = useCallback((message: string) => setToast(message), []);

  // Server config may narrow offered modes (Vercel auto-only); never leave
  // local state pointing at a mode the server will refuse.
  const syncModeToConfig = useCallback((modes: PermissionMode[]) => {
    allowedModesRef.current = modes;
    setMode((previous) => (modes.includes(previous) ? previous : (modes[0] ?? previous)));
  }, []);

  const refreshConfig = useCallback(async () => {
    const appConfig = await apiFetch<AppConfig>('/api/config');
    setConfig(appConfig);
    syncModeToConfig(appConfig.permissionModes);
    return appConfig;
  }, [syncModeToConfig]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [appConfig, sessionList] = await Promise.all([
          apiFetch<AppConfig>('/api/config'),
          apiFetch<{ sessions: SessionSummary[] }>('/api/sessions'),
        ]);
        if (cancelled) return;
        setConfig(appConfig);
        syncModeToConfig(appConfig.permissionModes);
        setProviderId(appConfig.defaultProvider);
        setModel(appConfig.defaultModel);
        setSessions(sessionList.sessions);
        if (sessionList.sessions[0]) {
          setSessionId(sessionList.sessions[0].id);
          await loadSession(sessionList.sessions[0].id);
        }
      } catch (error) {
        if (!cancelled) {
          setBootError(error instanceof Error ? error.message : 'Failed to load the harness.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bootAttempt, loadSession, syncModeToConfig]);

  // Kill the stream and the polling timer when the shell unmounts.
  useEffect(() => {
    return () => {
      // Abort whichever stream is live at unmount; the controller is replaced on every send.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      runStreamController.current?.abort();
      clearRunPolling();
    };
  }, [clearRunPolling]);

  const handleSelectSession = useCallback(
    (id: string) => {
      setMobilePanel('none');
      selectSession(id);
    },
    [selectSession],
  );

  const handleNewSession = useCallback(async () => {
    if (creatingSessionRef.current) return;
    creatingSessionRef.current = true;
    setMobilePanel('none');
    try {
      await newSession();
    } finally {
      creatingSessionRef.current = false;
    }
  }, [newSession]);

  const handleComposerSubmit = useCallback(
    async (content: string, images: ComposerImage[]) => {
      const parsed = parseSlashCommand(content);
      if (!parsed) {
        await sendMessage(content, images);
        return;
      }
      const context: SlashCommandContext = {
        sessionId,
        running: ui.run.status === 'running',
        model,
        providers: config?.providers ?? [],
        sendMessage: (text) => sendMessage(text, []),
        stop,
        setMode,
        setModel,
        setProvider: (nextProvider, nextModel) => {
          setProviderId(nextProvider);
          setModel(nextModel);
        },
        resync: () => resyncAfterRun(sessionId ?? ''),
        refreshWorkspace: () =>
          setUi((previous) => ({
            ...previous,
            workspaceVersion: previous.workspaceVersion + 1,
          })),
        showToast,
        compactSession: (id) =>
          apiFetch<CompactResponse>(`/api/sessions/${id}/compact`, {
            method: 'POST',
            body: '{}',
          }),
      };
      await executeSlashCommand(parsed, context);
    },
    [config, model, resyncAfterRun, sendMessage, sessionId, showToast, stop, ui.run.status],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        const target = event.target as HTMLElement | null;
        const typing =
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target?.isContentEditable;
        if (typing || showProviders) return;
        event.preventDefault();
        void handleNewSession();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleNewSession, showProviders]);

  if (!config) {
    return (
      <BootScreen
        loading={loading}
        config={config}
        bootError={bootError}
        onRetry={() => {
          setLoading(true);
          setBootError(null);
          setBootAttempt((value) => value + 1);
        }}
      />
    );
  }

  const running = ui.run.status === 'running';
  const activeProvider = config.providers.find((item) => item.id === providerId);
  const models = activeProvider?.models ?? [{ id: model, label: model }];

  // Context meter near the composer: a rough estimate of what the next run
  // would send (persisted transcript + system prompt), against the model's
  // documented window. Both halves come from the store/config, never guesses.
  const contextChars =
    (session?.systemPrompt?.length ?? 0) +
    (session?.messages ?? []).reduce(
      (sum, message) =>
        sum +
        message.content.length +
        message.toolCalls.reduce(
          (callSum, call) =>
            callSum +
            (call.result?.length ?? 0) +
            (typeof call.data === 'string' ? call.data.length : 0),
          0,
        ),
      0,
    );
  const contextInfo = session
    ? {
        estimatedTokens: estimateCharsToTokens(contextChars),
        limitTokens:
          models.find((item) => item.id === model)?.contextWindow ??
          activeProvider?.models.find((item) => item.id === model)?.contextWindow ??
          null,
      }
    : null;

  const sidebar = (
    <Sidebar
      sessions={sessions}
      activeId={sessionId}
      running={running}
      llmConfigured={config.llmConfigured}
      onSelect={handleSelectSession}
      onNew={() => void handleNewSession()}
      onDelete={(id) => void deleteSession(id)}
      onOpenProviders={() => setShowProviders(true)}
    />
  );

  const rightPanel = (
    <RightPanel
      rightTab={rightTab}
      onTabChange={setRightTab}
      sessionId={sessionId}
      session={session}
      config={config}
      todos={ui.todos}
      workspaceVersion={ui.workspaceVersion}
      onSessionChanged={() => handleSessionChanged()}
      onDelete={(id) => void deleteSession(id)}
      onCloseMobile={() => setMobilePanel('none')}
    />
  );

  return (
    <div className="bg-canvas flex h-dvh overflow-hidden">
      <div className="border-line hidden w-[264px] shrink-0 border-r lg:block">{sidebar}</div>
      <MobileDrawers
        mobilePanel={mobilePanel}
        onClose={() => setMobilePanel('none')}
        sidebar={sidebar}
        rightPanel={rightPanel}
      />

      <main className="flex min-w-0 flex-1 flex-col">
        {/* The page needs a level-one heading for assistive tech; the brand
            mark in the sidebar is decorative, so keep this one screen-reader
            only and stable across session states. */}
        <h1 className="sr-only">Forge coding harness</h1>
        <TopBar
          title={session?.title ?? 'New session'}
          subtitle={
            session
              ? `${session.providerId} · ${session.model} · ${session.permissionMode} mode · ${session.messageCount} messages`
              : 'No session selected'
          }
          running={running}
          llmConfigured={config.llmConfigured}
          rightOpen={rightOpen}
          onOpenSessions={() => setMobilePanel('sessions')}
          onOpenMobileRight={() => setMobilePanel('right')}
          onToggleRight={() => setRightOpen((value) => !value)}
        />

        {sessionLoadError && !session ? (
          <div
            role="alert"
            className="border-danger/30 bg-danger/[0.06] mx-4 mt-3 flex items-center gap-3 rounded-lg border px-3 py-2"
          >
            <p className="text-danger flex-1 text-xs">
              Failed to load this session: {sessionLoadError}
            </p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                if (sessionId) void loadSession(sessionId).catch(() => undefined);
              }}
            >
              Retry
            </Button>
          </div>
        ) : null}

        <ChatView
          hasSession={!!session}
          messages={ui.messages}
          streamingId={ui.streamingId}
          run={ui.run}
          approvals={ui.approvals}
          questions={ui.questions}
          subagentLogs={ui.subagentLogs}
          onApprove={approve}
          onAnswer={answer}
          onSuggestion={setDraft}
          onRewind={sessionId ? rewind : null}
          canRewind={ui.run.status !== 'running'}
        />

        <Composer
          value={draft}
          onChange={setDraft}
          running={running}
          runStatus={ui.run.status}
          sendError={ui.run.error}
          providerId={providerId}
          providers={config.providers}
          onProviderChange={(next) => {
            setProviderId(next);
            const provider = config.providers.find((item) => item.id === next);
            if (provider) setModel(provider.defaultModel);
          }}
          model={model}
          models={models}
          onModelChange={setModel}
          mode={mode}
          onModeChange={setMode}
          contextInfo={contextInfo}
          permissionModes={config.permissionModes}
          messageBodyLimitBytes={config.messageBodyLimitBytes}
          onSend={(content, images) => void handleComposerSubmit(content, images)}
          onStop={() => void stop()}
        />
      </main>

      {rightOpen && mobilePanel !== 'right' ? (
        <aside
          aria-label="Session details"
          className="border-line bg-surface hidden w-[356px] shrink-0 border-l lg:block"
        >
          {rightPanel}
        </aside>
      ) : null}

      {toast ? <Toast message={toast} /> : null}

      {showProviders ? (
        <ProvidersModal
          open
          onClose={() => setShowProviders(false)}
          onChanged={() => void refreshConfig().catch(() => undefined)}
        />
      ) : null}
    </div>
  );
}
