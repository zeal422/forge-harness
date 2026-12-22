'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/client/api';
import type { AppConfig } from '@/lib/client/types';
import type { SessionDetail, SessionSummary } from '@/lib/types';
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
import { useSessionHandlers } from './app-shell/use-session-handlers';
import { useDiscardConfirmation } from './app-shell/use-discard-confirmation';
import { RightPanel, type RightTab } from './app-shell/right-panel';
import { Toast } from './app-shell/toast';
import { TopBar } from './app-shell/top-bar';
import { useRunPolling } from './app-shell/use-run-polling';
import { useBootLoader } from './app-shell/use-boot-loader';
import { useRunStream } from './app-shell/use-run-stream';
import { useStreamIntakeState } from './app-shell/use-stream-events';
import { useNewSessionShortcut } from './app-shell/use-new-session-shortcut';
import { useSessionActions } from './app-shell/use-session-actions';
import { useSessionMode } from './app-shell/use-session-mode';
import { useContextInfo } from './app-shell/use-context-info';
export function AppShell() {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [session, setSession] = useState<SessionDetail | null>(null);
  const [ui, setUi] = useState<RunUiState>(INITIAL_RUN_UI);
  const uiMessagesRef = useRef(ui.messages);
  useEffect(() => {
    uiMessagesRef.current = ui.messages;
  }, [ui.messages]);
  const [providerId, setProviderId] = useState('zai');
  const [model, setModel] = useState('glm-4-plus');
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
  const {
    confirmLeave,
    resetConfirmation: resetDiscardConfirmation,
    syncEditor,
  } = useDiscardConfirmation();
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
  const { streamIntake, clearStreamIntake } = useStreamIntakeState();
  const activeSessionRef = useRef<string | null>(null);
  const runGenerationRef = useRef(0);
  const pendingRevisionRef = useRef(0);
  const {
    mode,
    changeMode,
    settleMode,
    seedFromSession,
    recordRunStart,
    revertRunStart,
    reconcileServerSession,
    reconcileServerSessions,
    clampToAllowedModes,
    getModeVersion,
    snapshotModeVersions,
    snapshotSessionIds,
  } = useSessionMode({
    activeSessionRef,
    session,
    sessions,
    setSession,
    setSessions,
    showToast: setToast,
  });
  const contextInfo = useContextInfo({ session, model, providerId, config });
  const {
    startRunPolling,
    clearRunPolling,
    watchDeferredVerdict,
    activateDeferredVerdicts,
    deliverDetailToWatches,
    purgeDeferredVerdicts,
  } = useRunPolling({
    activeSessionRef,
    runGenerationRef,
    pendingRevisionRef,
    reconcileServerSession,
    snapshotModeVersions,
    setSession,
    setSessions,
    setUi,
  });
  const {
    deletedIdsRef,
    loadSession,
    sessionLoadError,
    failedSessionId,
    switchingToSessionId,
    selectSession,
    newSession,
    deleteSession,
    deleteInFlight,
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
    activeSessionRef,
    confirmLeave,
    resetDiscardConfirmation,
    runGenerationRef,
    reconcileServerSession,
    reconcileServerSessions,
    seedFromSession,
    getModeVersion,
    snapshotModeVersions,
    snapshotSessionIds,
    creatingRef: creatingSessionRef,
    showToast: setToast,
    startRunPolling,
    clearRunPolling,
    clearStreamIntake,
    pendingRevisionRef,
  });
  const {
    images: scopedImages,
    setImages: setScopedImages,
    restoreToSessionScope,
    restoreVerdictRef,
    purgeScope,
    purgeRestoreRef,
    adoptCreatedScope,
    scopeWarning: scopedImageWarning,
    clearScopeWarning,
  } = useScopedImages(draftKey, setDrafts, config?.messageBodyLimitBytes, deletedIdsRef);
  const onForeignVerdict = useCallback(
    (id: string | null, persisted: boolean, submissionId?: string) =>
      restoreVerdictRef.current?.(id, persisted, submissionId) ?? false,
    [restoreVerdictRef],
  );
  const { resyncAfterRun, sendMessage, stop } = useRunStream({
    sessionId,
    running: ui.run.status === 'running',
    runGenerationRef,
    messageCount: ui.messages.length,
    creatingRef: creatingSessionRef,
    model,
    providerId,
    mode,
    settleMode,
    recordRunStart,
    revertRunStart,
    seedFromSession,
    reconcileServerSession,
    reconcileServerSessions,
    getModeVersion,
    snapshotModeVersions,
    snapshotSessionIds,
    setSessionId,
    setSession,
    setSessions,
    setUi,
    activeSessionRef,
    runStreamController,
    streamIntake,
    clearStreamIntake,
    pendingRevisionRef,
    showToast: setToast,
    onSteerFailed: (id, content) => {
      if (deletedIdsRef.current.has(id)) return;
      setDrafts((previous) => ({
        ...previous,
        [id]: previous[id] ? `${previous[id]}\n\n${content}` : content,
      }));
    },
    onForeignVerdict,
    startRunPolling,
    clearRunPolling,
    watchDeferredVerdict,
    activateDeferredVerdicts,
    deliverDetailToWatches,
    messagesRef: uiMessagesRef,
    deletedIdsRef,
  });
  const runPanelEditor = useRunPanelEditor(session, handleSessionChanged, deleteInFlight);
  useEffect(() => {
    syncEditor(runPanelEditor, sessionId);
  }, [runPanelEditor, sessionId, syncEditor]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(timer);
  }, [toast]);
  const refreshConfig = useCallback(async () => {
    const appConfig = await apiFetch<AppConfig>('/api/config');
    setConfig(appConfig);
    clampToAllowedModes(appConfig.permissionModes);
    return appConfig;
  }, [clampToAllowedModes]);
  useBootLoader({
    bootAttempt,
    loadSession,
    syncModeToConfig: clampToAllowedModes,
    reconcileServerSessions,
    setConfig,
    setProviderId,
    setModel,
    setSessions,
    setSessionId,
    setBootError,
    setLoading,
  });
  useEffect(
    () => () => {
      runStreamController.current?.abort();
      clearRunPolling();
    },
    [clearRunPolling],
  );
  const { handleSelectSession, handleDeleteSession, handleNewSession } = useSessionHandlers({
    selectSession,
    deleteSession,
    newSession,
    purgeScope,
    purgeRestoreRef,
    purgeDeferredVerdicts,
    adoptCreatedScope,
    draftKey,
    drafts,
    scopedImages,
    setDrafts,
    setMobilePanel,
    creatingSessionRef: creatingSessionRef,
  });
  const { submit, helpOpen, closeHelp } = useComposerSubmit({
    sessionId,
    session,
    sessionLoadError,
    creatingRef: creatingSessionRef,
    activeSessionRef,
    selectionPending:
      deleteInFlight ||
      (switchingToSessionId !== null && switchingToSessionId !== sessionId && session !== null),
    running: ui.run.status === 'running',
    model,
    providers: config?.providers ?? [],
    sendMessage,
    onForeignVerdict,
    runGenerationRef,
    stop,
    changeMode,
    setModel,
    setProviderId,
    resyncAfterRun,
    setUi,
    showToast: (message: string) => setToast(message),
  });
  useNewSessionShortcut({ handleNewSession, showProviders });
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
          restoreToSessionScope={restoreToSessionScope}
          restoreVerdictRef={restoreVerdictRef}
          purgeRestoreRef={purgeRestoreRef}
          verdictSubmissionId={ui.run.submissionId}
          scopeImageWarning={scopedImageWarning}
          onClearScopeImageWarning={clearScopeWarning}
          running={running}
          runStatus={ui.run.status}
          sendError={ui.run.error}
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
          onModeChange={(next) => {
            void changeMode(next);
          }}
          contextInfo={contextInfo}
          permissionModes={config.permissionModes}
          messageBodyLimitBytes={config.messageBodyLimitBytes}
          onSend={(content, images, submissionId) => void submit(content, images, submissionId)}
          helpOpen={helpOpen}
          onCloseHelp={closeHelp}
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
