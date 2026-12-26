'use client';

import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { apiFetch } from '@/lib/client/api';
import type { ConfigProviderSummary } from '@/lib/client/types';
import type { RunUiState } from '@/lib/client/run-events';
import { parseSlashCommand, type SlashCommand } from '@/lib/client/slash';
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
  customSlashCommands,
  switchingRefs,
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
  /** Custom commands for the active session's workspace (palette metadata). */
  customSlashCommands: readonly SlashCommand[];
  /** Synchronous session-switch signals (see the stale-send guard below). */
  switchingRefs: {
    switchingToRef: MutableRefObject<string | null>;
    loadGenerationRef: MutableRefObject<number>;
    deletingIdsRef: MutableRefObject<Set<string>>;
  };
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
  // A custom expansion in flight for one session: later submits in that
  // same session are rejected (and their drafts restored) until it
  // settles, so nothing can persist or start ahead of the earlier
  // command and the delayed send never runs on stale run state.
  const pendingCustomRef = useRef<{
    sessionId: string | null;
    id: string;
    /** Set by /abort while the expansion is in flight: the delayed send
     * must refuse instead of starting a run after the stop. */
    cancelled: boolean;
  } | null>(null);
  const submit = useCallback(
    async (content: string, images: ComposerImage[], submissionId?: string) => {
      // Creation and load failures reject through the same error state the
      // composer restore listens to, so the draft comes back instead of
      // being cleared into a void. Slash commands included: none of them
      // may mutate state against the old session mid-flight.
      const parsed = parseSlashCommand(content, customSlashCommands);
      // A pending custom command in this session rejects later submits
      // separately: the run state must stay untouched (an active run
      // keeps its running status and controls), so this path only
      // toasts and settles the rejected submission for draft restore.
      // Built-in /abort is the one bypass: it cancels the reservation
      // (its delayed send then refuses below) and falls through to stop.
      if (
        pendingCustomRef.current !== null &&
        pendingCustomRef.current.sessionId === sessionId &&
        pendingCustomRef.current.id !== submissionId
      ) {
        if (parsed?.kind === 'command' && parsed.command.name === 'abort') {
          pendingCustomRef.current.cancelled = true;
        } else {
          showToast('Still sending the previous command. Wait for it to finish, then send again.');
          if (submissionId) onForeignVerdict?.(sessionId, false, submissionId);
          return;
        }
      }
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
      if (!parsed) {
        await sendMessage(content, images, submissionId);
        return;
      }
      const slashGeneration = runGenerationRef.current;
      const pendingCustomId =
        parsed.kind === 'custom' ? (submissionId ?? 'custom-no-submission') : null;
      const loadGenerationAtSubmit = switchingRefs.loadGenerationRef.current;
      if (pendingCustomId !== null) {
        pendingCustomRef.current = { sessionId, id: pendingCustomId, cancelled: false };
      }
      // /init delegates settlement to the stream path, which settles by
      // submission id synchronously or through its deferred verdict
      // watch. This flag keeps the finally below from preempting a watch
      // verdict that has not landed yet.
      let delegatedToStream = false;
      // A custom command that fails before anything was sent (expansion
      // error, or the session switched mid-expansion) never reached the
      // stream, so its record must settle as not persisted (the keyed
      // verdict path restores the typed draft) instead of the usual
      // local-command settle-as-persisted below.
      let expansionFailed = false;
      const context: SlashCommandContext = {
        sessionId,
        running,
        model,
        providers: providers,
        sendMessage: (text) => {
          // The session switched (or started loading) while this command
          // was expanding: the stream send would mutate the now-active
          // session's run generation and intake, so refuse it here and
          // let the finally settle the submission as not persisted,
          // restoring the typed draft in its own session scope.
          // activeSessionRef lags until the detail fetch resolves, so
          // also check the synchronous signals: switchingToRef is set by
          // selectSession before any await, loadGeneration bumps at
          // every loadSession start (switch or same-session refresh),
          // and deletingIdsRef holds the session while its DELETE is in
          // flight (activeSessionRef stays until that succeeds). A
          // changed generation means a load now owns the run generation
          // this send would otherwise increment.
          // /abort (or any stop) landed while this expansion was in
          // flight: the reservation is cancelled, or the run generation
          // moved, so the delayed prompt must never start a run or
          // steer after the cancellation.
          if (
            pendingCustomId !== null &&
            pendingCustomRef.current?.id === pendingCustomId &&
            pendingCustomRef.current.cancelled
          ) {
            expansionFailed = true;
            throw new Error('Custom command cancelled; your draft was kept.');
          }
          if (
            activeSessionRef.current !== sessionId ||
            switchingRefs.switchingToRef.current !== null ||
            switchingRefs.loadGenerationRef.current !== loadGenerationAtSubmit ||
            (sessionId !== null && switchingRefs.deletingIdsRef.current.has(sessionId)) ||
            runGenerationRef.current !== slashGeneration
          ) {
            expansionFailed = true;
            throw new Error('Session changed before the command could send; your draft was kept.');
          }
          // Delegating now: the stream send claims its run generation
          // synchronously, so the reservation has done its job and later
          // submits follow the normal run/steering ordering instead of
          // waiting for the whole stream to settle.
          if (pendingCustomId !== null && pendingCustomRef.current?.id === pendingCustomId) {
            pendingCustomRef.current = null;
          }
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
        // Expansion re-reads the template server-side for this session, so
        // a stale palette entry fails cleanly instead of sending old text.
        // While a run is active the expanded prompt rides the normal send
        // path, which queues it as steering text like any typed message.
        expandCustomCommand: async (name, args) => {
          try {
            const result = await apiFetch<{ prompt: string }>(
              '/api/workspace/slash-commands/expand',
              {
                method: 'POST',
                body: JSON.stringify({ sessionId, name, args }),
              },
            );
            return result.prompt;
          } catch (error) {
            expansionFailed = true;
            throw error;
          }
        },
      };
      try {
        await executeSlashCommand(parsed, context);
      } finally {
        if (pendingCustomId !== null && pendingCustomRef.current?.id === pendingCustomId) {
          pendingCustomRef.current = null;
        }
        // Local slash paths settle their own record here silently, so
        // nothing stale stays queued for a later error to resurrect.
        // A delegated send (/init, a successful custom expansion) is
        // owned by the stream path instead: settling here would discard
        // the record before a deferred verdict watch can restore it, and
        // the synchronous stream verdicts have already removed it when
        // they apply. A failed expansion sent nothing, so it settles as
        // not persisted and the typed draft is restored through the same
        // keyed verdict path, even after a mid-flight session switch.
        if (submissionId && !delegatedToStream) {
          onForeignVerdict?.(sessionId, !expansionFailed, submissionId);
        }
      }
    },
    [
      activeSessionRef,
      creatingRef,
      customSlashCommands,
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
      switchingRefs,
    ],
  );
  return { submit, helpOpen, closeHelp };
}
