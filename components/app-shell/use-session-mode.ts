'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/client/api';
import type { PermissionMode, SessionDetail, SessionSummary } from '@/lib/types';
import {
  applyDefaultMode as pureApplyDefaultMode,
  changeMode as pureChangeMode,
  changeModeNoSession,
  clampToAllowedModes as pureClamp,
  createModeState,
  desiredMode as pureDesiredMode,
  getEntry as pureGetEntry,
  getModeVersion as pureGetVersion,
  onModePatchFailure,
  onModePatchSuccess,
  presentMode as purePresent,
  recordRunStart as pureRecordRunStart,
  revertRunStart as pureRevertRunStart,
  seedFromSession as pureSeed,
  settleMode as pureSettle,
  snapshotModeVersions as pureSnapshot,
  type ChangeModeResult,
  type ModePatchEffect,
} from './session-mode-state';
import {
  reconcileServerSession as pureReconcileDetail,
  reconcileServerSessions as pureReconcileList,
} from './session-mode-reconcile';

export interface SessionModeDeps {
  activeSessionRef: { current: string | null };
  session: SessionDetail | null;
  sessions: SessionSummary[];
  setSession: (updater: (previous: SessionDetail | null) => SessionDetail | null) => void;
  setSessions: (updater: (previous: SessionSummary[]) => SessionSummary[]) => void;
  showToast: (message: string) => void;
}

/**
 * Thin React wrapper over the pure mode state machine: owns visible mode
 * state and refs, PATCH transport, toasts, and committing display
 * descriptors. Callers never write permissionMode themselves.
 */
export function useSessionMode({
  activeSessionRef,
  session,
  sessions,
  setSession,
  setSessions,
  showToast,
}: SessionModeDeps) {
  const modeStateRef = useRef(createModeState());
  const [mode, setModeState] = useState<PermissionMode>('default');
  const modeRef = useRef<PermissionMode>('default');
  const sessionRef = useRef(session);
  const sessionsRef = useRef(sessions);
  useEffect(() => {
    sessionRef.current = session;
    sessionsRef.current = sessions;
  }, [session, sessions]);

  const setVisibleMode = useCallback((next: PermissionMode) => {
    modeRef.current = next;
    setModeState(next);
  }, []);

  const applyDisplay = useCallback(
    (sessionId: string, displayedMode: PermissionMode) => {
      setSessions((previous) =>
        previous.map((item) =>
          item.id === sessionId ? { ...item, permissionMode: displayedMode } : item,
        ),
      );
      if (activeSessionRef.current === sessionId) {
        setVisibleMode(displayedMode);
        setSession((previous) =>
          previous && previous.id === sessionId
            ? { ...previous, permissionMode: displayedMode }
            : previous,
        );
      }
    },
    [activeSessionRef, setSession, setSessions, setVisibleMode],
  );

  const runPatch = useCallback(
    function dispatchPatch(effect: ModePatchEffect) {
      void (async () => {
        try {
          const body = await apiFetch<{ session: SessionDetail }>(
            `/api/sessions/${encodeURIComponent(effect.sessionId)}`,
            { method: 'PATCH', body: JSON.stringify({ permissionMode: effect.mode }) },
          );
          const res = onModePatchSuccess(
            modeStateRef.current,
            effect.sessionId,
            effect.version,
            body.session.permissionMode,
            body.session.updatedAt,
          );
          if (res.displayMode !== undefined) applyDisplay(effect.sessionId, res.displayMode);
          if (res.effect) dispatchPatch(res.effect);
        } catch (error) {
          const message =
            error instanceof Error ? error.message : 'Failed to save permission mode.';
          const res = onModePatchFailure(
            modeStateRef.current,
            effect.sessionId,
            effect.version,
            message,
            modeRef.current,
          );
          if (res.displayMode !== undefined) {
            applyDisplay(effect.sessionId, res.displayMode);
            if (activeSessionRef.current === effect.sessionId) showToast(message);
          }
          if (res.effect) dispatchPatch(res.effect);
        }
      })();
    },
    [activeSessionRef, applyDisplay, showToast],
  );

  const changeMode = useCallback(
    (nextMode: PermissionMode): Promise<ChangeModeResult> => {
      const state = modeStateRef.current;
      const activeId = activeSessionRef.current;
      if (!activeId) {
        const result = changeModeNoSession(state, nextMode);
        setVisibleMode(result.mode);
        return Promise.resolve(result);
      }
      const transition = pureChangeMode(state, activeId, nextMode);
      setVisibleMode(transition.optimisticMode);
      setSession((previous) =>
        previous && previous.id === activeId
          ? { ...previous, permissionMode: transition.optimisticMode }
          : previous,
      );
      setSessions((previous) =>
        previous.map((item) =>
          item.id === activeId ? { ...item, permissionMode: transition.optimisticMode } : item,
        ),
      );
      if (transition.effect) runPatch(transition.effect);
      return transition.promise;
    },
    [activeSessionRef, runPatch, setSession, setSessions, setVisibleMode],
  );

  const settleMode = useCallback(
    (sessionId: string): Promise<PermissionMode> => {
      const transition = pureSettle(modeStateRef.current, sessionId, modeRef.current);
      if (transition.displayMode !== undefined) {
        applyDisplay(sessionId, transition.displayMode);
      }
      return transition.promise;
    },
    [applyDisplay],
  );

  const seedFromSession = useCallback(
    (
      created: { id: string; permissionMode: PermissionMode; updatedAt: string },
      options: { activate: boolean },
    ): PermissionMode => {
      const displayMode = pureSeed(modeStateRef.current, created);
      if (options.activate) setVisibleMode(displayMode);
      return displayMode;
    },
    [setVisibleMode],
  );

  const recordRunStart = useCallback(
    (sessionId: string, effectiveMode: PermissionMode): number => {
      const version = pureRecordRunStart(modeStateRef.current, sessionId, effectiveMode);
      applyDisplay(sessionId, purePresent(modeStateRef.current, effectiveMode));
      return version;
    },
    [applyDisplay],
  );

  const revertRunStart = useCallback(
    (sessionId: string, overlayVersion: number): void => {
      const displayMode = pureRevertRunStart(
        modeStateRef.current,
        sessionId,
        overlayVersion,
        modeRef.current,
      );
      if (displayMode !== undefined) applyDisplay(sessionId, displayMode);
    },
    [applyDisplay],
  );

  const reconcileServerSession = useCallback(
    (
      sessionId: string,
      serverSession: SessionDetail,
      capturedVersion: number,
      currentSession?: SessionDetail | null,
    ) => {
      const current =
        currentSession ??
        (sessionRef.current && sessionRef.current.id === sessionId ? sessionRef.current : null);
      const result = pureReconcileDetail(
        modeStateRef.current,
        sessionId,
        serverSession,
        capturedVersion,
        current,
      );
      if (activeSessionRef.current === sessionId) setVisibleMode(result.presentedMode);
      return result;
    },
    [activeSessionRef, setVisibleMode],
  );

  const reconcileServerSessions = useCallback(
    (
      serverSessions: SessionSummary[],
      capturedVersions: ReadonlyMap<string, number>,
      options?: {
        currentSessions?: SessionSummary[];
        activeSessionId?: string | null;
        currentDetail?: SessionDetail | null;
        initialIds?: ReadonlySet<string>;
      },
    ): SessionSummary[] => {
      const currentSessions = options?.currentSessions ?? sessionsRef.current;
      const activeSessionId = options?.activeSessionId ?? activeSessionRef.current;
      const currentDetail =
        options?.currentDetail ??
        (activeSessionId && sessionRef.current?.id === activeSessionId ? sessionRef.current : null);
      const initialIds = options?.initialIds ?? new Set(currentSessions.map((item) => item.id));
      const result = pureReconcileList(
        modeStateRef.current,
        serverSessions,
        capturedVersions,
        currentSessions,
        activeSessionId,
        currentDetail,
        initialIds,
      );
      const activeEntry = result.find((item) => item.id === activeSessionRef.current);
      if (activeEntry && activeSessionRef.current) setVisibleMode(activeEntry.permissionMode);
      return result;
    },
    [activeSessionRef, setVisibleMode],
  );

  // Saved Settings default becomes the no-session starting mode. With no
  // active session the visible mode follows immediately; with one active
  // it only updates the starting mode for the next new session.
  const applyDefaultMode = useCallback(
    (mode: PermissionMode): PermissionMode => {
      const presented = pureApplyDefaultMode(modeStateRef.current, mode);
      if (!activeSessionRef.current) setVisibleMode(presented);
      return presented;
    },
    [activeSessionRef, setVisibleMode],
  );

  const clampToAllowedModes = useCallback(
    (modes: PermissionMode[]) => {
      pureClamp(modeStateRef.current, modes);
      // Start from the raw desired/stored mode, never the clamped
      // display: re-expanding allowed modes must restore the raw
      // selection instead of locking in the clamped value.
      const activeId = activeSessionRef.current;
      const raw = activeId
        ? (pureDesiredMode(pureGetEntry(modeStateRef.current, activeId)) ??
          modeStateRef.current.noSessionMode)
        : modeStateRef.current.noSessionMode;
      const effective = purePresent(modeStateRef.current, raw);
      if (effective !== modeRef.current) {
        if (activeId) applyDisplay(activeId, effective);
        else setVisibleMode(effective);
      }
    },
    [activeSessionRef, applyDisplay, setVisibleMode],
  );

  const getModeVersion = useCallback(
    (sessionId: string) => pureGetVersion(modeStateRef.current, sessionId),
    [],
  );
  const snapshotModeVersions = useCallback(() => pureSnapshot(modeStateRef.current), []);
  const snapshotSessionIds = useCallback(
    () => new Set(sessionsRef.current.map((item) => item.id)),
    [],
  );
  const presentMode = useCallback(
    (raw: PermissionMode) => purePresent(modeStateRef.current, raw),
    [],
  );

  return {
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
    presentMode,
  };
}

export type SessionModeApi = ReturnType<typeof useSessionMode>;
