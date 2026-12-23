'use client';

import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { apiFetch } from '@/lib/client/api';
import type { AppConfig } from '@/lib/client/types';
import {
  applyNoSessionDefaults,
  createNoSessionEdits,
  markNoSessionEdit,
  type NoSessionEdits,
} from '@/lib/client/no-session-composer';
import { createRefreshSequence } from '@/lib/client/settings-refresh';
import type { PermissionMode } from '@/lib/types';
import type { ChangeModeResult } from './session-mode-state';

/**
 * Tracks explicit no-session composer edits so config refreshes do not
 * clobber provider, model, or mode choices, and exposes a reset used after
 * deleting the last active session returns the composer to saved defaults.
 */
export function useNoSessionComposer({
  sessionId,
  activeSessionRef,
  config,
  setProviderId,
  setModel,
  changeMode,
  applyDefaultMode,
  setConfig,
  clampToAllowedModes,
}: {
  sessionId: string | null;
  activeSessionRef: MutableRefObject<string | null>;
  config: AppConfig | null;
  setProviderId: Dispatch<SetStateAction<string>>;
  setModel: Dispatch<SetStateAction<string>>;
  changeMode: (mode: PermissionMode) => Promise<ChangeModeResult>;
  applyDefaultMode: (mode: PermissionMode) => PermissionMode;
  setConfig: (config: AppConfig) => void;
  clampToAllowedModes: (modes: PermissionMode[]) => void;
}) {
  const editsRef = useRef<NoSessionEdits>(createNoSessionEdits());
  const configRef = useRef<AppConfig | null>(config);
  useEffect(() => {
    configRef.current = config;
  }, [config]);
  const refreshSequenceRef = useRef(createRefreshSequence());
  useEffect(() => {
    if (sessionId !== null) editsRef.current = createNoSessionEdits();
  }, [sessionId]);

  const setProviderIdEdit = useCallback<Dispatch<SetStateAction<string>>>(
    (value) => {
      if (!activeSessionRef.current) markNoSessionEdit(editsRef.current, 'provider');
      setProviderId(value);
    },
    [activeSessionRef, setProviderId],
  );
  const setModelEdit = useCallback<Dispatch<SetStateAction<string>>>(
    (value) => {
      if (!activeSessionRef.current) markNoSessionEdit(editsRef.current, 'model');
      setModel(value);
    },
    [activeSessionRef, setModel],
  );
  const changeModeEdit = useCallback(
    (next: PermissionMode): Promise<ChangeModeResult> => {
      if (!activeSessionRef.current) markNoSessionEdit(editsRef.current, 'mode');
      return changeMode(next);
    },
    [activeSessionRef, changeMode],
  );
  const applyDefaults = useCallback(
    (appConfig: AppConfig) => {
      applyNoSessionDefaults(
        editsRef.current,
        {
          providerId: appConfig.defaultProvider,
          model: appConfig.defaultModel,
          permissionMode: appConfig.defaultPermissionMode,
        },
        { setProviderId, setModel, applyDefaultMode },
        { activeSession: activeSessionRef.current !== null },
      );
    },
    [activeSessionRef, applyDefaultMode, setModel, setProviderId],
  );
  const resetToSavedDefaults = useCallback(() => {
    editsRef.current = createNoSessionEdits();
    const latestConfig = configRef.current;
    if (!latestConfig) return;
    setProviderId(latestConfig.defaultProvider);
    setModel(latestConfig.defaultModel);
    applyDefaultMode(latestConfig.defaultPermissionMode ?? 'default');
  }, [applyDefaultMode, setModel, setProviderId]);
  const refreshConfig = useCallback(async () => {
    const mySequence = refreshSequenceRef.current.next();
    const appConfig = await apiFetch<AppConfig>('/api/config');
    if (!refreshSequenceRef.current.isCurrent(mySequence)) return appConfig;
    configRef.current = appConfig;
    setConfig(appConfig);
    clampToAllowedModes(appConfig.permissionModes);
    applyDefaults(appConfig);
    return appConfig;
  }, [applyDefaults, clampToAllowedModes, setConfig]);

  return {
    setProviderId: setProviderIdEdit,
    setModel: setModelEdit,
    changeMode: changeModeEdit,
    resetToSavedDefaults,
    refreshConfig,
  };
}
