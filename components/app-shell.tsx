'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppConfig } from '@/lib/client/types';
import type { SessionDetail, SessionSummary } from '@/lib/types';
import { INITIAL_RUN_UI, type RunUiState } from '@/lib/client/run-events';
import { selectSelectableProviders } from '@/lib/client/provider-selection';
import { useShellCallbacks } from './app-shell/use-shell-callbacks';
import { Sidebar } from './sidebar';
import { AppFrame } from './app-shell/app-frame';
import { useSettingsProjects } from './app-shell/use-settings-projects';
import { BootScreen } from './app-shell/boot-screen';
import { useRunPanelEditor } from './run-panel-state';
import { useComposerSubmit } from './app-shell/use-composer-submit';
import { useCustomSlashCommands } from './app-shell/use-custom-slash-commands';
import { useLgUp, type MobilePanel } from './app-shell/mobile-drawers';
import { useScopedImages } from './app-shell/use-scoped-images';
import { useSessionHandlers } from './app-shell/use-session-handlers';
import { useDiscardConfirmation } from './app-shell/use-discard-confirmation';
import { RightPanel, type RightTab } from './app-shell/right-panel';
import { useRunPolling } from './app-shell/use-run-polling';
import { useBootLoader } from './app-shell/use-boot-loader';
import { useRunStream } from './app-shell/use-run-stream';
import { useStreamIntakeState } from './app-shell/use-stream-events';
import { useNewSessionShortcut } from './app-shell/use-new-session-shortcut';
import { useSessionActions } from './app-shell/use-session-actions';
import { useSessionMode } from './app-shell/use-session-mode';
import { useNoSessionComposer } from './app-shell/use-no-session-composer';
import { useContextInfo } from './app-shell/use-context-info';
export function AppShell() {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [session, setSession] = useState<SessionDetail | null>(null);
  const [ui, setUi] = useState<RunUiState>(INITIAL_RUN_UI);
  const uiMessagesRef = useRef(ui.messages);
  useEffect(() => void (uiMessagesRef.current = ui.messages), [ui.messages]);
  const [providerId, setProviderId] = useState('openai');
  const [model, setModel] = useState('gpt-6.2-sol');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draftKey = sessionId ?? 'new';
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
  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [bootAttempt, setBootAttempt] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const runStreamController = useRef<AbortController | null>(null);
  const { streamIntake, clearStreamIntake } = useStreamIntakeState();
  const activeSessionRef = useRef<string | null>(null);
  const lazyCreateProjectIdRef = useRef<() => string | null>(() => null);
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
    applyDefaultMode,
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
  const composerEdits = useNoSessionComposer({
    sessionId,
    activeSessionRef,
    config,
    setProviderId,
    setModel,
    changeMode,
    applyDefaultMode,
    setConfig,
    clampToAllowedModes,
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
    switchingRefs,
    selectSession,
    newSession,
    deleteFlow,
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
    resetNoSessionComposer: composerEdits.resetToSavedDefaults,
  });
  const scoped = useScopedImages(draftKey, setDrafts, config?.messageBodyLimitBytes, deletedIdsRef);
  const onForeignVerdict = useCallback(
    (id: string | null, persisted: boolean, submissionId?: string) =>
      scoped.restoreVerdictRef.current?.(id, persisted, submissionId) ?? false,
    [scoped.restoreVerdictRef],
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
    getLazyCreateProjectId: () => lazyCreateProjectIdRef.current(),
  });
  const runPanelEditor = useRunPanelEditor(session, handleSessionChanged, deleteInFlight);
  useEffect(() => syncEditor(runPanelEditor, sessionId), [runPanelEditor, sessionId, syncEditor]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(timer);
  }, [toast]);
  useBootLoader({
    bootAttempt,
    loadSession,
    syncModeToConfig: clampToAllowedModes,
    applyDefaultMode,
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
    () => () => (runStreamController.current?.abort(), clearRunPolling()),
    [clearRunPolling],
  );
  const { handleSelectSession, handleNewSession, deleteUi } = useSessionHandlers({
    selectSession,
    deleteFlow,
    newSession,
    purgeScope: scoped.purgeScope,
    purgeRestoreRef: scoped.purgeRestoreRef,
    purgeDeferredVerdicts,
    adoptCreatedScope: scoped.adoptCreatedScope,
    draftKey,
    drafts,
    scopedImages: scoped.images,
    setDrafts,
    setMobilePanel,
    creatingSessionRef: creatingSessionRef,
  });
  const {
    projects,
    projectFilter,
    onProjectFilterChange,
    requestNewSession,
    resolveLazyCreateProjectId,
    openSettings,
    settingsOpen,
    activeProject,
    effectiveWorkspace,
    headerSubtitle,
    overlays,
  } = useSettingsProjects({
    config,
    session,
    sessionLoadError,
    handleNewSession,
    refreshConfig: composerEdits.refreshConfig,
    setSessions,
    setSession,
    reconcileServerSessions,
    snapshotModeVersions,
    snapshotSessionIds,
    deletedIdsRef,
    setUi,
    activeSessionRef,
    onSessionsRemoved: deleteUi.handleSessionsRemoved,
    sessionDeleteDialog: deleteUi.sessionDeleteDialog,
  });
  const shellCallbacks = useShellCallbacks({ openSettings, setMobilePanel, setRightOpen });
  const customSlashCommands = useCustomSlashCommands(sessionId, ui.workspaceVersion);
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
    customSlashCommands,
    switchingRefs,
    sendMessage,
    onForeignVerdict,
    runGenerationRef,
    stop,
    changeMode: composerEdits.changeMode,
    setModel: composerEdits.setModel,
    setProviderId: composerEdits.setProviderId,
    resyncAfterRun,
    setUi,
    showToast: (message: string) => setToast(message),
  });
  useEffect(() => {
    lazyCreateProjectIdRef.current = resolveLazyCreateProjectId;
  }, [resolveLazyCreateProjectId]);
  useNewSessionShortcut({ handleNewSession: requestNewSession, showProviders: settingsOpen });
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
  const activeProvider = config.providers.find((item) => item.id === providerId);
  const sidebar = (
    <Sidebar
      sessions={sessions}
      projects={projects}
      projectFilter={projectFilter}
      onProjectFilterChange={onProjectFilterChange}
      activeId={sessionId}
      running={ui.run.status === 'running'}
      llmConfigured={config.llmConfigured}
      onSelect={handleSelectSession}
      onNew={requestNewSession}
      onRequestDelete={deleteUi.requestDeleteSession}
      onOpenSettings={shellCallbacks.onOpenSettings}
      workspaceRoot={config.workspaceRoot}
    />
  );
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
      visible={mobilePanel === 'right' || (rightOpen && lgUp)}
      running={ui.run.status === 'running'}
      onRequestDelete={deleteUi.requestDeleteSession}
      onCloseMobile={shellCallbacks.closeMobilePanel}
      workspacePath={effectiveWorkspace}
      projectName={activeProject?.name ?? null}
      sessions={sessions}
      projects={projects}
    />
  );
  return (
    <AppFrame
      sidebar={sidebar}
      rightPanel={rightPanel}
      mobilePanel={mobilePanel}
      onCloseMobilePanel={shellCallbacks.closeMobilePanel}
      toast={toast}
      overlays={overlays}
      header={{
        title: session?.title ?? (sessionLoadError ? 'Failed to load session' : 'New session'),
        subtitle: headerSubtitle,
        running: ui.run.status === 'running',
        llmConfigured: config.llmConfigured,
        rightOpen,
        onOpenSessions: shellCallbacks.onOpenSessions,
        onOpenMobileRight: shellCallbacks.onOpenMobileRight,
        onToggleRight: shellCallbacks.onToggleRight,
      }}
      sessionLoadError={sessionLoadError}
      failedSessionId={failedSessionId}
      sessionId={sessionId}
      loadSession={loadSession}
      chat={{
        hasSession: !!session,
        messages: ui.messages,
        streamingId: ui.streamingId,
        run: ui.run,
        approvals: ui.approvals,
        questions: ui.questions,
        subagentLogs: ui.subagentLogs,
        onApprove: approve,
        onAnswer: answer,
        onSuggestion: setDraft,
        workspacePath: effectiveWorkspace,
        onRewind: sessionId ? rewind : null,
        canRewind: ui.run.status !== 'running',
      }}
      composer={{
        value: drafts[draftKey] ?? '',
        onChange: setDraft,
        sessionId,
        workspacePath: effectiveWorkspace,
        images: scoped.images,
        onImagesChange: scoped.setImages,
        restoreToSessionScope: scoped.restoreToSessionScope,
        restoreVerdictRef: scoped.restoreVerdictRef,
        purgeRestoreRef: scoped.purgeRestoreRef,
        verdictSubmissionId: ui.run.submissionId,
        scopeImageWarning: scoped.scopeWarning,
        onClearScopeImageWarning: scoped.clearScopeWarning,
        running: ui.run.status === 'running',
        runStatus: ui.run.status,
        sendError: ui.run.error,
        errorPersisted: ui.run.errorPersisted,
        errorAttempt: ui.run.errorAttempt,
        providerId,
        providers: selectSelectableProviders(config.providers, providerId),
        onProviderChange: (next) => {
          composerEdits.setProviderId(next);
          const provider = config.providers.find((item) => item.id === next);
          if (provider) composerEdits.setModel(provider.defaultModel);
        },
        model,
        models: activeProvider?.models ?? [{ id: model, label: model }],
        onModelChange: composerEdits.setModel,
        mode,
        onModeChange: (next) => void composerEdits.changeMode(next),
        contextInfo,
        permissionModes: config.permissionModes,
        messageBodyLimitBytes: config.messageBodyLimitBytes,
        onSend: (content, images, submissionId) => void submit(content, images, submissionId),
        helpOpen,
        onCloseHelp: closeHelp,
        customSlashCommands,
        onStop: () => void stop(),
      }}
    />
  );
}
