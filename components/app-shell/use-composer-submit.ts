'use client';

import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { apiFetch } from '@/lib/client/api';
import type { ConfigProviderSummary } from '@/lib/client/types';
import type { RunUiState } from '@/lib/client/run-events';
import { parseSlashCommand } from '@/lib/client/slash';
import {
  executeSlashCommand,
  type CompactResponse,
  type SlashCommandContext,
} from '@/lib/client/slash-commands';
import type { SessionDetail } from '@/lib/types';
import type { PermissionMode } from '@/lib/types';
import type { ComposerImage } from '../composer';

/**
 * Composer submit routing: creation/load guards first, then slash commands
 * or a plain send. Extracted from AppShell to keep it within budget.
 */
export function useComposerSubmit({
  sessionId,
  session,
  sessionLoadError,
  creatingRef,
  selectionPending,
  running,
  model,
  providers,
  sendMessage,
  stop,
  setMode,
  setModel,
  setProviderId,
  resyncAfterRun,
  setUi,
  showToast,
}: {
  sessionId: string | null;
  session: SessionDetail | null;
  sessionLoadError: string | null;
  creatingRef: MutableRefObject<boolean>;
  /** A session switch is in flight; sending now would race its commit. */
  selectionPending: boolean;
  running: boolean;
  model: string;
  providers: ConfigProviderSummary[];
  sendMessage: (content: string, images: ComposerImage[]) => Promise<void>;
  stop: () => Promise<void>;
  setMode: Dispatch<SetStateAction<PermissionMode>>;
  setModel: Dispatch<SetStateAction<string>>;
  setProviderId: Dispatch<SetStateAction<string>>;
  resyncAfterRun: (id: string) => Promise<number | null>;
  setUi: Dispatch<SetStateAction<RunUiState>>;
  showToast: (message: string) => void;
}) {
  return useCallback(
    async (content: string, images: ComposerImage[]) => {
      // Creation and load failures reject through the same error state the
      // composer restore listens to, so the draft comes back instead of
      // being cleared into a void. Slash commands included: none of them
      // may mutate state against the old session mid-flight.
      const rejection = creatingRef.current
        ? 'Still creating the new session.'
        : selectionPending
          ? 'Session switch in progress. Wait for it to finish, then send again.'
          : sessionLoadError && !session
            ? 'Failed to load session. Retry before sending.'
            : null;
      if (rejection) {
        setUi((previous) => ({
          ...previous,
          run: {
            ...previous.run,
            status: 'error',
            error: rejection,
            errorPersisted: false,
            errorAttempt: (previous.run.errorAttempt ?? 0) + 1,
          },
        }));
        return;
      }
      const parsed = parseSlashCommand(content);
      if (!parsed) {
        await sendMessage(content, images);
        return;
      }
      const context: SlashCommandContext = {
        sessionId,
        running,
        model,
        providers: providers,
        sendMessage: (text) => sendMessage(text, []),
        stop,
        setMode,
        setModel,
        setProvider: (nextProvider, nextModel) => {
          setProviderId(nextProvider);
          setModel(nextModel);
        },
        resync: async () => {
          await resyncAfterRun(sessionId ?? '');
        },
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
    [
      creatingRef,
      model,
      providers,
      resyncAfterRun,
      running,
      sendMessage,
      selectionPending,
      session,
      sessionId,
      sessionLoadError,
      setMode,
      setModel,
      setProviderId,
      setUi,
      showToast,
      stop,
    ],
  );
}
