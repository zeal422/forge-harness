'use client';

import {
  useCallback,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { apiFetch } from '@/lib/client/api';
import type { ConfigProviderSummary } from '@/lib/client/types';
import type { RunUiState } from '@/lib/client/run-events';
import { parseSlashCommand } from '@/lib/client/slash';
import {
  executeSlashCommand,
  type CompactResponse,
  type SlashCommandContext,
} from '@/lib/client/slash-commands';
import type { ChatMessage, SessionDetail } from '@/lib/types';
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
  onForeignVerdict,
  activeSessionRef,
  runGenerationRef,
  stop,
  changeMode,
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
  sendMessage: (content: string, images: ComposerImage[], submissionId?: string) => Promise<void>;
  /** Settles a guard-rejected submission by id, independent of run state. */
  onForeignVerdict?: (
    sessionId: string | null,
    persisted: boolean,
    submissionId?: string,
  ) => boolean;
  activeSessionRef: MutableRefObject<string | null>;
  /** Current run generation, captured before slash work for its resync. */
  runGenerationRef: MutableRefObject<number>;
  stop: () => Promise<void>;
  changeMode: (
    mode: PermissionMode,
  ) => Promise<
    { ok: true; mode: PermissionMode } | { ok: false; mode: PermissionMode; error: string }
  >;
  setModel: Dispatch<SetStateAction<string>>;
  setProviderId: Dispatch<SetStateAction<string>>;
  resyncAfterRun: (
    id: string,
    runGeneration?: number,
    apply?: boolean,
  ) => Promise<{ messages: ChatMessage[]; status: string } | null>;
  setUi: Dispatch<SetStateAction<RunUiState>>;
  showToast: (message: string) => void;
}) {
  const [helpOpen, setHelpOpen] = useState(false);
  const closeHelp = useCallback(() => setHelpOpen(false), []);
  const submit = useCallback(
    async (content: string, images: ComposerImage[], submissionId?: string) => {
      // Creation and load failures reject through the same error state the
      // composer restore listens to, so the draft comes back instead of
      // being cleared into a void. Slash commands included: none of them
      // may mutate state against the old session mid-flight.
      const rejection = creatingRef.current
        ? 'Still creating the new session.'
        : sessionId !== null && !session
          ? 'Session is still loading. Wait for it to finish, then send again.'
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
            errorPersisted: undefined,
            errorAttempt: (previous.run.errorAttempt ?? 0) + 1,
          },
        }));
        // Settle by id now: a load committing in the same batch would
        // reset the error state before the restore effect could consume
        // the run-state verdict.
        if (submissionId) onForeignVerdict?.(sessionId, false, submissionId);
        return;
      }
      const parsed = parseSlashCommand(content);
      if (!parsed) {
        await sendMessage(content, images, submissionId);
        return;
      }
      const slashGeneration = runGenerationRef.current;
      // /init delegates settlement to the stream path, which settles by
      // submission id synchronously or through its deferred verdict
      // watch. This flag keeps the finally below from preempting a watch
      // verdict that has not landed yet.
      let delegatedToStream = false;
      const context: SlashCommandContext = {
        sessionId,
        running,
        model,
        providers: providers,
        sendMessage: (text) => {
          delegatedToStream = true;
          return sendMessage(text, [], submissionId);
        },
        stop,
        changeMode,
        setModel,
        setProvider: (nextProvider, nextModel) => {
          setProviderId(nextProvider);
          setModel(nextModel);
        },
        resync: async () => {
          await resyncAfterRun(sessionId ?? '', slashGeneration);
        },
        refreshWorkspace: () => {
          // The bump targets the visible session: a switch or new send
          // while compaction ran makes this result someone else's.
          if (
            activeSessionRef.current !== sessionId ||
            runGenerationRef.current !== slashGeneration
          ) {
            return;
          }
          setUi((previous) => ({
            ...previous,
            workspaceVersion: previous.workspaceVersion + 1,
          }));
        },
        showToast,
        showSlashHelp: () => setHelpOpen(true),
        compactSession: (id) =>
          apiFetch<CompactResponse>(`/api/sessions/${id}/compact`, {
            method: 'POST',
            body: '{}',
          }),
      };
      try {
        await executeSlashCommand(parsed, context);
      } finally {
        // Local slash paths settle their own record here silently, so
        // nothing stale stays queued for a later error to resurrect.
        // A delegated /init send is owned by the stream path instead:
        // settling true here would discard the record before a deferred
        // verdict watch can restore it, and the synchronous stream
        // verdicts have already removed it when they apply.
        if (submissionId && !delegatedToStream) {
          onForeignVerdict?.(sessionId, true, submissionId);
        }
      }
    },
    [
      activeSessionRef,
      creatingRef,
      model,
      onForeignVerdict,
      providers,
      resyncAfterRun,
      runGenerationRef,
      running,
      sendMessage,
      selectionPending,
      session,
      sessionId,
      sessionLoadError,
      changeMode,
      setModel,
      setProviderId,
      setUi,
      showToast,
      stop,
    ],
  );
  return { submit, helpOpen, closeHelp };
}
