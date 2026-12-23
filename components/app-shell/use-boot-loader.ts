'use client';

import { useEffect, type Dispatch, type SetStateAction } from 'react';
import { apiFetch } from '@/lib/client/api';
import type { SessionSummary } from '@/lib/types';
import type { AppConfig } from '@/lib/client/types';
import type { PermissionMode } from '@/lib/types';

/**
 * Initial load: config (with mode narrowing) and the newest session.
 * Split out of AppShell so the shell stays within its file budget.
 */
export function useBootLoader({
  bootAttempt,
  loadSession,
  syncModeToConfig,
  applyDefaultMode,
  reconcileServerSessions,
  setConfig,
  setProviderId,
  setModel,
  setSessions,
  setSessionId,
  setBootError,
  setLoading,
}: {
  bootAttempt: number;
  loadSession: (id: string) => Promise<void>;
  syncModeToConfig: (modes: PermissionMode[]) => void;
  applyDefaultMode: (mode: PermissionMode) => void;
  reconcileServerSessions: (
    serverSessions: SessionSummary[],
    capturedVersions: ReadonlyMap<string, number>,
  ) => SessionSummary[];
  setConfig: Dispatch<SetStateAction<AppConfig | null>>;
  setProviderId: Dispatch<SetStateAction<string>>;
  setModel: Dispatch<SetStateAction<string>>;
  setSessions: Dispatch<SetStateAction<SessionSummary[]>>;
  setSessionId: Dispatch<SetStateAction<string | null>>;
  setBootError: Dispatch<SetStateAction<string | null>>;
  setLoading: Dispatch<SetStateAction<boolean>>;
}) {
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
        if (appConfig.defaultPermissionMode) applyDefaultMode(appConfig.defaultPermissionMode);
        setProviderId(appConfig.defaultProvider);
        setModel(appConfig.defaultModel);
        setSessions(reconcileServerSessions(sessionList.sessions, new Map()));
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
  }, [
    bootAttempt,
    loadSession,
    setBootError,
    setConfig,
    setLoading,
    setModel,
    setProviderId,
    setSessionId,
    setSessions,
    reconcileServerSessions,
    syncModeToConfig,
    applyDefaultMode,
  ]);
}
