'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/client/api';
import type { AppConfig } from '@/lib/client/types';
import type { PermissionMode, SessionDetail, SessionSummary } from '@/lib/types';
import { estimateCharsToTokens } from '@/lib/utils';
import { INITIAL_RUN_UI, type RunUiState } from '@/lib/client/run-events';
import { ChatView } from './chat-view';
import { Composer } from './composer';
import { Sidebar } from './sidebar';
import { ProvidersModal } from './providers/providers-modal';
import { BootScreen, SessionLoadAlert } from './app-shell/boot-screen';
import { useRunPanelEditor } from './run-panel-state';
import { useComposerSubmit } from './app-shell/use-composer-submit';
import { MobileDrawers, useLgUp, type MobilePanel } from './app-shell/mobile-drawers';
import { useScopedImages } from './app-shell/use-scoped-images';
import { useDiscardConfirmation } from './app-shell/use-discard-confirmation';
import { RightPanel, type RightTab } from './app-shell/right-panel';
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
  // Drafts are scoped per session so a draft cannot cross into another chat.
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
  const { images: scopedImages, setImages: setScopedImages } = useScopedImages(draftKey);
  const creatingSessionRef = useRef(false);
  const { confirmLeave, syncEditor } = useDiscardConfirmation();
  const lgUp = useLgUp();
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
    failedSessionId,
    switchingToSessionId,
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
    confirmLeave,
    allowedModesRef,
    creatingRef: creatingSessionRef,
    showToast: setToast,
    startRunPolling,
    clearRunPolling,
  });
  // Editor state lives here so hiding the panel cannot discard edits.
  const runPanelEditor = useRunPanelEditor(session, handleSessionChanged);
  useEffect(() => {
    syncEditor(runPanelEditor);
  }, [runPanelEditor, syncEditor]);

  const { resyncAfterRun, sendMessage, stop } = useRunStream({
    sessionId,
    running: ui.run.status === 'running',
    messageCount: ui.messages.length,
    creatingRef: creatingSessionRef,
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
    onSteerFailed: (_id, content) =>
      setDraft((previous) => (previous ? `${previous}\n\n${content}` : content)),
    startRunPolling,
    clearRunPolling,
  });

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(timer);
  }, [toast]);

  const showToast = useCallback((message: string) => setToast(message), []);

  // Never leave local state pointing at a mode the server refuses (Vercel auto-only).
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

  const runEditorDirty = runPanelEditor.dirty;
  const handleSelectSession = useCallback(
    (id: string) => {
      // Switching sessions reseeds the editor; confirm discarding dirty edits.
      if (id !== sessionId && runEditorDirty && !confirmLeave()) {
        return;
      }
      setMobilePanel('none');
      selectSession(id);
    },
    [confirmLeave, runEditorDirty, selectSession, sessionId],
  );
  const handleDeleteSession = useCallback((id: string) => void deleteSession(id), [deleteSession]);
  const handleNewSession = useCallback(async () => {
    if (creatingSessionRef.current) return;
    if (runEditorDirty && !confirmLeave()) return;
    creatingSessionRef.current = true;
    setMobilePanel('none');
    try {
      await newSession();
    } finally {
      creatingSessionRef.current = false;
    }
  }, [confirmLeave, newSession, runEditorDirty]);

  const handleComposerSubmit = useComposerSubmit({
    sessionId,
    session,
    sessionLoadError,
    creatingRef: creatingSessionRef,
    selectionPending:
      switchingToSessionId !== null && switchingToSessionId !== sessionId && session !== null,
    running: ui.run.status === 'running',
    model,
    providers: config?.providers ?? [],
    sendMessage,
    stop,
    setMode,
    setModel,
    setProviderId,
    resyncAfterRun,
    setUi,
    showToast,
  });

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

  // Context meter: a rough estimate of the next run's size (transcript +
  // system prompt) against the model's window, from store/config only.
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
      onDelete={handleDeleteSession}
      onOpenProviders={() => setShowProviders(true)}
    />
  );

  // Exactly one right-panel instance exists; hidden ones must not fetch.
  const rightVisible = mobilePanel === 'right' || (rightOpen && lgUp);
  const rightPanel = (
    <RightPanel
      rightTab={rightTab}
      onTabChange={setRightTab}
      sessionId={sessionId}
      session={session}
      config={config}
      editor={runPanelEditor}
      todos={ui.todos}
      workspaceVersion={ui.workspaceVersion}
      visible={rightVisible}
      running={running}
      onDelete={handleDeleteSession}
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
        rightPanel={mobilePanel === 'right' ? rightPanel : null}
      />

      <main className="flex min-w-0 flex-1 flex-col">
        {/* Screen-reader-only level-one heading, stable across session states. */}
        <h1 className="sr-only">Forge coding harness</h1>
        <TopBar
          title={session?.title ?? (sessionLoadError ? 'Failed to load session' : 'New session')}
          subtitle={
            session
              ? `${session.providerId} · ${session.model} · ${session.permissionMode} mode · ${session.messageCount} messages`
              : sessionLoadError
                ? 'Failed to load session'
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
          <SessionLoadAlert
            message={sessionLoadError}
            onRetry={() => {
              const retryId = failedSessionId ?? sessionId;
              if (retryId) void loadSession(retryId).catch(() => undefined);
            }}
          />
        ) : null}

        {sessionLoadError && !session ? (
          // A failed load is not an empty session: suppress the hero.
          <div data-chat-scroll="" tabIndex={-1} className="min-h-0 flex-1" />
        ) : (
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
        )}

        <Composer
          value={draft}
          onChange={setDraft}
          sessionId={sessionId}
          images={scopedImages}
          onImagesChange={setScopedImages}
          running={running}
          runStatus={ui.run.status}
          sendError={ui.run.error}
          messageCount={ui.messages.length}
          errorPersisted={ui.run.errorPersisted}
          errorAttempt={ui.run.errorAttempt}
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

      <aside
        aria-label="Session details"
        className={`border-line bg-surface w-[356px] shrink-0 border-l ${
          rightOpen && mobilePanel !== 'right' ? 'hidden lg:block' : 'hidden'
        }`}
      >
        {mobilePanel === 'right' ? null : rightPanel}
      </aside>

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
