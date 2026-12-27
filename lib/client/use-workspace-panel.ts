'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { apiFetch } from './api';
import type { WorkspaceTreeNode } from '../workspace';
import {
  beginPanelRead,
  beginPanelTrustMutation,
  canApplyPanelTrust,
  createPanelCoordinator,
  hasPendingPanelTrustMutation,
  invalidatePanelTrustReads,
  isLatestPanelRead,
  pendingPanelTrustWorkspace,
  settlePanelTrustMutation,
  type PanelCoordinator,
  type PanelReadToken,
} from './workspace-panel-coordinator';
import {
  latestWorkspaceTrustChange,
  subscribeWorkspaceTrustChanges,
  workspaceTrustSyncEpoch,
} from './workspace-trust';

export interface InstructionsSummary {
  global: string | null;
  root: string | null;
  nested: string[];
  rules: string[];
}

interface WorkspaceResponse {
  tree: WorkspaceTreeNode;
  workspace?: string;
  instructionsFile: string | null;
  trusted?: boolean;
  instructions?: InstructionsSummary;
}

export interface WorkspacePanelData {
  tree: WorkspaceTreeNode | null;
  instructionsFile: string | null;
  instructionsSummary: InstructionsSummary | null;
  /** Trust loaded for the current session and displayed workspace, or null while not loaded for it. */
  trusted: boolean | null;
  /** Workspace the current session's latest applied read reported, or null until loaded. */
  workspace: string | null;
  loading: boolean;
  error: string | null;
  refresh: () => void;
  onTrustStart: (sessionId: string, workspace: string | null, optimisticTrusted: boolean) => number;
  onTrustSettled: (sessionId: string, mutationId: number, trusted: boolean | null) => void;
}

type PanelRead = PanelReadToken & { syncEpoch: number };

/**
 * Owns the workspace panel's reads and trust state. Every read runs
 * through the panel coordinator: stale reads (superseded, from a previous
 * session, or racing a trust mutation) never overwrite tree, instruction,
 * loading, or trust state. Trust state is bound to both its owning
 * session and the workspace it was loaded for, so a read that moves the
 * displayed workspace hides the previous workspace's value until trust
 * for the new one applies. Reads also reconcile against the shared
 * trust sync: when a commit published through another session on the
 * same workspace is newer than the read's start, the published value
 * wins over the read's stale trust.
 */
export function useWorkspacePanelData(
  sessionId: string | null,
  version: number,
  enabled: boolean,
  onReadBegin?: () => void,
  onReadApplied?: () => void,
): WorkspacePanelData {
  const [tree, setTree] = useState<WorkspaceTreeNode | null>(null);
  const [instructionsFile, setInstructionsFile] = useState<string | null>(null);
  const [instructionsSummary, setInstructionsSummary] = useState<InstructionsSummary | null>(null);
  const [trustState, setTrustState] = useState<{
    sessionId: string;
    workspace: string | null;
    trusted: boolean;
    loaded: boolean;
  }>({ sessionId: '', workspace: null, trusted: false, loaded: false });
  const [loadedWorkspace, setLoadedWorkspace] = useState<{
    sessionId: string;
    workspace: string;
  } | null>(null);
  const [loading, setLoading] = useState(!!sessionId);
  const [error, setError] = useState<string | null>(null);
  // Effect re-reads (session, version, or enabled changes) show loading
  // from the render that triggers them; the render-phase reset keeps this
  // out of the effect body while .finally guards below stop superseded
  // reads from clearing a newer read's loading state.
  const [readKey, setReadKey] = useState({ sessionId, version, enabled });
  if (
    readKey.sessionId !== sessionId ||
    readKey.version !== version ||
    readKey.enabled !== enabled
  ) {
    setReadKey({ sessionId, version, enabled });
    if (sessionId && enabled) setLoading(true);
  }
  const coordinatorRef = useRef<PanelCoordinator>(createPanelCoordinator());
  // The coordinator learns a new session only when its effect or a new
  // read or mutation starts for it. This layout-effect ref closes the gap
  // where a late response from the previous session resolves after the
  // hook already received the new sessionId but before any of those run:
  // layout effects land during commit, ahead of promise continuations.
  const activeSessionRef = useRef(sessionId);
  const loadedWorkspaceRef = useRef<{ sessionId: string; workspace: string } | null>(null);
  const refreshRef = useRef<(() => void) | null>(null);

  const isCurrentRead = useCallback(
    (token: PanelReadToken): boolean =>
      token.sessionId === activeSessionRef.current &&
      isLatestPanelRead(coordinatorRef.current, token),
    [],
  );

  const beginRead = useCallback(
    (targetSessionId: string): PanelRead => ({
      ...beginPanelRead(coordinatorRef.current, targetSessionId),
      syncEpoch: workspaceTrustSyncEpoch(),
    }),
    [],
  );

  // Shared success path for effect reads and refreshes. Returns false when
  // the read is no longer current and nothing may be applied.
  const applyRead = useCallback(
    (token: PanelRead, result: WorkspaceResponse): boolean => {
      if (!isCurrentRead(token)) return false;
      setTree(result.tree);
      setInstructionsFile(result.instructionsFile ?? null);
      setInstructionsSummary(result.instructions ?? null);
      const previousWorkspace =
        loadedWorkspaceRef.current?.sessionId === token.sessionId
          ? loadedWorkspaceRef.current.workspace
          : null;
      if (result.workspace) {
        loadedWorkspaceRef.current = { sessionId: token.sessionId, workspace: result.workspace };
        setLoadedWorkspace({ sessionId: token.sessionId, workspace: result.workspace });
      }
      let trustedToApply: boolean | null = canApplyPanelTrust(coordinatorRef.current, token)
        ? (result.trusted ?? false)
        : null;
      const latest =
        result.workspace && !hasPendingPanelTrustMutation(coordinatorRef.current)
          ? latestWorkspaceTrustChange(result.workspace)
          : null;
      if (latest && latest.epoch > token.syncEpoch && isCurrentRead(token)) {
        trustedToApply = latest.trusted;
      }
      if (trustedToApply !== null) {
        setTrustState({
          sessionId: token.sessionId,
          workspace: result.workspace ?? previousWorkspace,
          trusted: trustedToApply,
          loaded: true,
        });
      } else if (result.workspace && previousWorkspace && result.workspace !== previousWorkspace) {
        // The read moved this session to a different workspace but trust
        // could not apply: hide the previous workspace's value instead of
        // carrying it forward under the new folder. With no mutation
        // pending, revalidate the new workspace right away (the follow-up
        // read sees equal previous/current workspace, so it cannot loop);
        // with one pending, its settlement owns the revalidation.
        setTrustState({
          sessionId: token.sessionId,
          workspace: result.workspace,
          trusted: false,
          loaded: false,
        });
        if (!hasPendingPanelTrustMutation(coordinatorRef.current)) {
          refreshRef.current?.();
        }
      } else if (
        result.workspace &&
        !previousWorkspace &&
        latest?.trusted === null &&
        latest.epoch > token.syncEpoch &&
        isCurrentRead(token)
      ) {
        // First read raced an unknown-outcome publish: the workspace
        // binding is recorded above, and latest was only computed with
        // no mutation pending, so revalidate now instead of staying unknown.
        refreshRef.current?.();
      }
      setError(null);
      onReadApplied?.();
      return true;
    },
    [isCurrentRead, onReadApplied],
  );

  const refresh = useCallback(() => {
    if (!sessionId) return;
    setLoading(true);
    const readToken = beginRead(sessionId);
    apiFetch<WorkspaceResponse>(`/api/workspace?sessionId=${encodeURIComponent(sessionId)}`)
      .then((result) => {
        applyRead(readToken, result);
      })
      .catch(() => {
        if (!isCurrentRead(readToken)) return;
        // Keep the previous tree on transient failures.
      })
      .finally(() => {
        if (isCurrentRead(readToken)) setLoading(false);
      });
  }, [sessionId, applyRead, beginRead, isCurrentRead]);

  useLayoutEffect(() => {
    activeSessionRef.current = sessionId;
    refreshRef.current = refresh;
  }, [sessionId, refresh]);

  useEffect(() => {
    if (!sessionId || !enabled) return;
    let cancelled = false;
    // Invalidate reads opened for earlier versions at fetch start. Reads
    // opened after this point carry the current version stamp and stay valid
    // when the tree response lands; previous-version previews hide by stamp.
    onReadBegin?.();
    const readToken = beginRead(sessionId);
    apiFetch<WorkspaceResponse>(`/api/workspace?sessionId=${encodeURIComponent(sessionId)}`)
      .then((result) => {
        if (cancelled) return;
        applyRead(readToken, result);
      })
      .catch((err: unknown) => {
        if (cancelled || !isCurrentRead(readToken)) return;
        setError(err instanceof Error ? err.message : 'Failed to load workspace');
      })
      .finally(() => {
        if (!cancelled && isCurrentRead(readToken)) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, version, enabled, onReadBegin, applyRead, beginRead, isCurrentRead]);

  // Reconcile commits published through other sessions on this workspace:
  // apply the committed value to the current session and invalidate trust
  // application for reads already in flight carrying older trust.
  useEffect(() => {
    return subscribeWorkspaceTrustChanges((change) => {
      const binding = loadedWorkspaceRef.current;
      if (!binding || binding.sessionId !== activeSessionRef.current) return;
      if (change.workspace !== binding.workspace) return;
      if (hasPendingPanelTrustMutation(coordinatorRef.current)) return;
      invalidatePanelTrustReads(coordinatorRef.current);
      if (change.trusted === null) {
        // Unknown outcome elsewhere: drop the stale value to neutral and
        // revalidate against the server instead of showing it.
        setTrustState({
          sessionId: binding.sessionId,
          workspace: change.workspace,
          trusted: false,
          loaded: false,
        });
        refreshRef.current?.();
        return;
      }
      setTrustState({
        sessionId: binding.sessionId,
        workspace: change.workspace,
        trusted: change.trusted,
        loaded: true,
      });
    });
  }, []);

  const displayedWorkspace =
    loadedWorkspace?.sessionId === sessionId ? loadedWorkspace.workspace : null;

  const onTrustStart = (
    targetSessionId: string,
    workspace: string | null,
    optimisticTrusted: boolean,
  ): number => {
    // Mutation ids start at 1, so 0 never matches a pending mutation: a
    // stale-session start is a no-op that can never settle into state.
    if (targetSessionId !== activeSessionRef.current) return 0;
    const mutationId = beginPanelTrustMutation(coordinatorRef.current, targetSessionId, workspace);
    const stillDisplayed =
      workspace === null ||
      (loadedWorkspaceRef.current?.sessionId === targetSessionId &&
        loadedWorkspaceRef.current?.workspace === workspace);
    if (targetSessionId === sessionId && stillDisplayed) {
      setTrustState({
        sessionId: targetSessionId,
        workspace,
        trusted: optimisticTrusted,
        loaded: true,
      });
    }
    return mutationId;
  };

  const onTrustSettled = (
    targetSessionId: string,
    mutationId: number,
    nextTrusted: boolean | null,
  ) => {
    const recordedWorkspace = pendingPanelTrustWorkspace(coordinatorRef.current);
    // Settling always clears this mutation's pending state, even when the
    // panel has since moved to a different workspace or session.
    if (!settlePanelTrustMutation(coordinatorRef.current, targetSessionId, mutationId)) return;
    if (targetSessionId !== activeSessionRef.current) return;
    const displayed =
      loadedWorkspaceRef.current?.sessionId === targetSessionId
        ? loadedWorkspaceRef.current.workspace
        : null;
    if (recordedWorkspace !== null && displayed !== recordedWorkspace) {
      // The result belongs to a workspace this panel no longer displays:
      // revalidate the current workspace instead of applying it. The
      // stable ref lets an in-flight toggle's older callback do this too.
      refreshRef.current?.();
      return;
    }
    if (targetSessionId !== sessionId) return;
    if (nextTrusted === null) {
      // Unknown outcome (the POST result could not be confirmed): clear
      // the loaded flag so the toggle shows its neutral state until a
      // refresh revalidates, instead of a guessed value.
      setTrustState((previous) =>
        previous.sessionId === targetSessionId ? { ...previous, loaded: false } : previous,
      );
      // Unknown outcome: revalidate the current workspace automatically
      // (it may have moved, or the failure may have been transient).
      refreshRef.current?.();
      return;
    }
    setTrustState({
      sessionId: targetSessionId,
      workspace: recordedWorkspace ?? displayed,
      trusted: nextTrusted,
      loaded: true,
    });
  };

  return {
    tree,
    instructionsFile,
    instructionsSummary,
    trusted:
      trustState.sessionId === sessionId &&
      trustState.loaded &&
      trustState.workspace !== null &&
      trustState.workspace === displayedWorkspace
        ? trustState.trusted
        : null,
    workspace: displayedWorkspace,
    loading,
    error,
    refresh,
    onTrustStart,
    onTrustSettled,
  };
}
