'use client';

import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import { apiFetch } from '@/lib/client/api';
import type { SessionPayload } from '@/lib/client/transcript';
import { allocatePersistedCopies, type RunUiState } from '@/lib/client/run-events';
import type { PermissionMode, SessionDetail, SessionSummary } from '@/lib/types';
import {
  activateDormantWatches,
  dormantTickSkipped,
  judgeDeferredWatch,
  markStreamEnded,
  refreshDormantWindowsIfDue,
  sortedDeferredWatches,
  streamGenerationEnded,
  type DeferredWatch,
} from './deferred-watch';
import { applyPollingDetail } from './polling-state';

/**
 * While a run is live but no stream is attached (page reloaded mid-run, or
 * a stream was lost), poll the session detail until the run ends so
 * counters and status converge instead of freezing at "Running · turn 0".
 * Polls are serialized and generation-checked: a response landing after
 * Stop, a newer send, or a switch is discarded, never applied.
 *
 * Deferred verdicts additionally run on detached watches: a send whose
 * stream ended unresolved keeps its own per-submission watcher, immune
 * to generation bumps, switches, and polling restarts, settling by id
 * from settled-transcript evidence when the server run terminates.
 */
export function useRunPolling({
  activeSessionRef,
  runGenerationRef,
  pendingRevisionRef,
  reconcileServerSession,
  snapshotModeVersions,
  setSession,
  setSessions,
  setUi,
}: {
  activeSessionRef: MutableRefObject<string | null>;
  runGenerationRef: MutableRefObject<number>;
  /** Bumped synchronously at every local pending-map mutation. */
  pendingRevisionRef: MutableRefObject<number>;
  reconcileServerSession: (
    sessionId: string,
    serverSession: SessionDetail,
    capturedVersion: number,
  ) => { session: SessionDetail; applied: boolean; presentedMode: PermissionMode };
  snapshotModeVersions: () => Map<string, number>;
  setSession: (session: SessionDetail) => void;
  setSessions: (updater: (previous: SessionSummary[]) => SessionSummary[]) => void;
  setUi: (updater: (previous: RunUiState) => RunUiState) => void;
}) {
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollSeqRef = useRef(0);
  const pollAbortRef = useRef<AbortController | null>(null);
  // Sequence owning the in-flight fetch (0 = none): a hung fetch from a
  // superseded poll must not block the current timer's ticks forever.
  const inFlightSeqRef = useRef(0);
  // Session the UI poller currently observes: while it owns a session,
  // its fetches are delivered to that session's watches instead of the
  // watcher issuing a second identical detail request every tick.
  const uiPollSessionRef = useRef<string | null>(null);
  const sessionWatchesRef = useRef(new Map<string, Map<string, DeferredWatch>>());
  const endedGenerationsRef = useRef(new Map<string, number>());
  const sessionTimersRef = useRef(new Map<string, ReturnType<typeof setInterval>>());
  const sessionBusyRef = useRef(new Set<string>());

  const clearRunPolling = useCallback(() => {
    pollSeqRef.current += 1;
    inFlightSeqRef.current = 0;
    uiPollSessionRef.current = null;
    pollAbortRef.current?.abort();
    pollAbortRef.current = null;
    if (pollTimer.current) {
      clearInterval(pollTimer.current);
      pollTimer.current = null;
    }
  }, []);

  useEffect(() => {
    const timers = sessionTimersRef.current;
    const watches = sessionWatchesRef.current;
    return () => {
      clearRunPolling();
      for (const timer of timers.values()) clearInterval(timer);
      timers.clear();
      watches.clear();
    };
  }, [clearRunPolling]);

  const finishWatch = useCallback(
    (sessionId: string, watch: DeferredWatch, persisted?: boolean) => {
      const bySession = sessionWatchesRef.current.get(sessionId);
      if (!bySession?.delete(watch.submissionId)) return;
      if (bySession.size === 0) {
        sessionWatchesRef.current.delete(sessionId);
        const timer = sessionTimersRef.current.get(sessionId);
        if (timer) clearInterval(timer);
        sessionTimersRef.current.delete(sessionId);
      }
      if (persisted !== undefined) watch.settle(persisted);
    },
    [],
  );

  // Feeds one fetched detail to pending watches for the session:
  // running snapshots only advance the tick cap, terminal snapshots
  // allocate persisted copies in submission order and settle watches.
  // An optional generation set scopes delivery to tagged watches only
  // (a stop snapshot whose ownership has moved on must not settle
  // watches belonging to a newer stream).
  const deliverDetailToWatches = useCallback(
    (id: string, detail: SessionDetail, generations?: ReadonlySet<number>) => {
      const bySession = sessionWatchesRef.current.get(id);
      if (!bySession || bySession.size === 0) return;
      const sorted = sortedDeferredWatches(bySession.values());
      const watches = generations
        ? sorted.filter(
            (watch) =>
              watch.streamGeneration !== undefined && generations.has(watch.streamGeneration),
          )
        : sorted;
      if (watches.length === 0) return;
      for (const watch of watches) {
        watch.lastMessages = detail.messages;
        watch.lastStatus = detail.status;
      }
      if (detail.status === 'running') {
        for (const watch of watches) {
          watch.ticks += 1;
          if (watch.ticks > 480) watch.ticks = 0;
        }
        return;
      }
      const verdicts = allocatePersistedCopies(watches, detail.messages);
      watches.forEach((watch, index) => finishWatch(id, watch, verdicts[index] ?? false));
    },
    [finishWatch],
  );

  const startRunPolling = useCallback(
    (id: string) => {
      clearRunPolling();
      const mySeq = ++pollSeqRef.current;
      uiPollSessionRef.current = id;
      // Captured at start, not per tick: a stale timer must not adopt a
      // newer send's generation and race its live stream.
      const startGeneration = runGenerationRef.current;
      pollTimer.current = setInterval(() => {
        if (inFlightSeqRef.current === mySeq) return;
        if (
          pollSeqRef.current !== mySeq ||
          runGenerationRef.current !== startGeneration ||
          activeSessionRef.current !== id
        ) {
          // Ownership moved on: stop this interval instead of polling a
          // session that is no longer on screen. A newer polling owns the
          // timer when the sequence moved, so only clear when still mine.
          if (pollSeqRef.current === mySeq) clearRunPolling();
          return;
        }
        const generation = startGeneration;
        const pendingRevisionAtFetch = pendingRevisionRef.current;
        const capturedVersions = snapshotModeVersions();
        const controller = new AbortController();
        pollAbortRef.current = controller;
        inFlightSeqRef.current = mySeq;
        void (async () => {
          try {
            const payload = await apiFetch<SessionPayload>(
              `/api/sessions/${encodeURIComponent(id)}`,
              { signal: controller.signal },
            );
            const detail = payload.session;
            if (
              pollSeqRef.current !== mySeq ||
              runGenerationRef.current !== generation ||
              activeSessionRef.current !== id
            ) {
              if (pollSeqRef.current === mySeq) clearRunPolling();
              return;
            }
            // Acceptance computed synchronously before any commit: a poll
            // fetched before a pending/run mutation is stale wholesale
            // (running or terminal) and must not touch UI, detail,
            // summary, watches, or the poll timer.
            const pendingCurrent = pendingRevisionRef.current === pendingRevisionAtFetch;
            if (!pendingCurrent) {
              // Keep the timer: the next tick fetches a current snapshot.
              return;
            }
            const { session: displayed } = reconcileServerSession(
              id,
              detail,
              capturedVersions.get(id) ?? 0,
            );
            setSession(displayed);
            setUi(
              (previous) => applyPollingDetail(previous, displayed, payload.pending, true).state,
            );
            if (payload.pending !== undefined) pendingRevisionRef.current += 1;
            // Summary merge keeps every other entry: the poll fetched one
            // detail, not the full list, so list reconciliation would
            // wrongly drop pre-existing sessions as deleted elsewhere.
            setSessions((previous) =>
              previous.map((item) =>
                item.id === id && displayed.updatedAt >= item.updatedAt
                  ? { ...item, ...displayed }
                  : item,
              ),
            );
            deliverDetailToWatches(id, displayed);
            if (displayed.status !== 'running') clearRunPolling();
          } catch (error) {
            // Transient network errors keep polling; Stop still works. A
            // permanent refusal ends the timer and surfaces the failure
            // instead of freezing the UI in running; the detached verdict
            // watch (if any) still owns record settlement.
            const status = (error as { status?: number }).status;
            if ((status === 401 || status === 404) && pollSeqRef.current === mySeq) {
              setUi((previous) =>
                previous.run.status === 'running' || previous.run.awaitingVerdict
                  ? {
                      ...previous,
                      streamingId: null,
                      run: {
                        ...previous.run,
                        status: 'error',
                        error: 'Could not refresh the run status; the session is unavailable.',
                        pendingUserIndex: null,
                        awaitingVerdict: false,
                      },
                    }
                  : previous,
              );
              clearRunPolling();
            }
          } finally {
            if (inFlightSeqRef.current === mySeq) inFlightSeqRef.current = 0;
            if (pollAbortRef.current === controller) pollAbortRef.current = null;
          }
        })();
      }, 2500);
    },
    [
      activeSessionRef,
      clearRunPolling,
      deliverDetailToWatches,
      pendingRevisionRef,
      reconcileServerSession,
      runGenerationRef,
      snapshotModeVersions,
      setSession,
      setSessions,
      setUi,
    ],
  );

  const tickSession = useCallback(
    async (id: string) => {
      // The UI poller owns this session's observations and delivers
      // each fetched detail to its watches. Skip while it is between
      // fetches; if its fetch hangs in flight, this loop resumes so a
      // stuck poller cannot stall verdicts.
      if (uiPollSessionRef.current === id && inFlightSeqRef.current === 0) return;
      // Dormant queued-steer watches cannot settle before the run ends,
      // and the healthy stream's finalizer activates them then. Until
      // activation (or the fallback, which bounds a missed activation),
      // this loop wakes without fetching.
      const existing = sessionWatchesRef.current.get(id);
      if (existing?.size && dormantTickSkipped(existing.values())) return;
      // Record the fallback attempt before fetching: a transient failure
      // must not leave the window due on every subsequent timer wake.
      if (existing?.size) refreshDormantWindowsIfDue(existing.values());
      if (sessionBusyRef.current.has(id)) return;
      sessionBusyRef.current.add(id);
      try {
        const { session: detail } = await apiFetch<SessionPayload>(
          `/api/sessions/${encodeURIComponent(id)}`,
        );
        deliverDetailToWatches(id, detail);
      } catch (error) {
        const status = (error as { status?: number }).status;
        const bySession = sessionWatchesRef.current.get(id);
        if (!bySession || bySession.size === 0) return;
        if (status === 404 || status === 410) {
          for (const watch of [...bySession.values()]) finishWatch(id, watch, false);
          return;
        }
        // Transient: absence of any snapshot is not proof of
        // non-persistence. Keep the watch pending (resetting the cap)
        // until a terminal snapshot is actually observed; a last-seen
        // running snapshot likewise keeps waiting.
        for (const watch of [...bySession.values()]) {
          watch.ticks += 1;
          if (watch.ticks > 480 && watch.lastStatus !== null && watch.lastStatus !== 'running') {
            finishWatch(id, watch, judgeDeferredWatch(watch, watch.lastMessages));
          } else if (watch.ticks > 480) {
            watch.ticks = 0;
          }
        }
      } finally {
        sessionBusyRef.current.delete(id);
      }
    },
    [deliverDetailToWatches, finishWatch],
  );

  /**
   * Activates dormant queued-steer watches owned by one stream
   * generation when that stream ends: from here the shared loop (or
   * the UI poller, if one starts) fetches terminal evidence and
   * settles them. Scoping by generation keeps a stale finalizer from
   * waking watches queued behind a newer healthy stream. Watches
   * registered after this call stay dormant until their own stream
   * ends or the fallback window in tickSession.
   */
  const activateDeferredVerdicts = useCallback(
    (id: string, streamGeneration?: number) => {
      // Record the ending even with no watches yet: a queue ack racing
      // this finalizer registers afterwards and must start active.
      if (streamGeneration !== undefined) {
        markStreamEnded(endedGenerationsRef.current, id, streamGeneration);
      }
      const bySession = sessionWatchesRef.current.get(id);
      if (!bySession || bySession.size === 0) return;
      activateDormantWatches(bySession.values(), streamGeneration);
      if (!sessionTimersRef.current.has(id)) {
        const timer = setInterval(() => {
          void tickSession(id);
        }, 2500);
        sessionTimersRef.current.set(id, timer);
      }
    },
    [tickSession],
  );

  /**
   * Detached settlement for deferred submissions, one shared fetch loop
   * per session. Independent of the run generation and the visible
   * session: survives new sends, switches, and reloads, then settles by
   * id from terminal transcript evidence. Deduped per submission. While
   * the UI poller owns the same visible session it delivers its fetches
   * to these watches and this loop stands down between its fetches.
   * Dormant watches (queued steering over a healthy stream) do not
   * fetch until activateDeferredVerdicts runs at stream end, falling
   * back to a widened fetch interval if that signal is ever missed.
   * Transient statuses (401/403/network) keep watching; only a gone
   * session settles false immediately. The tick cap never settles from
   * absence: watches with no snapshot, or a running last snapshot, keep
   * waiting for terminal evidence (stale-run reconciliation bounds the
   * running case).
   */
  const watchDeferredVerdict = useCallback(
    (
      id: string,
      submissionId: string,
      content: string,
      imageData: string[],
      settle: (persisted: boolean) => void,
      evidence?: {
        baseCount: number;
        priorOccurrences?: number;
        anchorId?: string | null;
        priorEvidenceIds?: string[];
        priorServerOccurrences?: number;
        priorLocalPrompts?: Array<{ content: string; imageData: string[] }>;
      },
      options?: { dormant?: boolean; streamGeneration?: number },
    ) => {
      let bySession = sessionWatchesRef.current.get(id);
      if (!bySession) {
        bySession = new Map();
        sessionWatchesRef.current.set(id, bySession);
      }
      if (bySession.has(submissionId)) return;
      // A dormant tag whose stream already ended (ack landed after its
      // finalizer) starts active: no later activation will ever come.
      const dormant =
        options?.dormant &&
        !streamGenerationEnded(endedGenerationsRef.current, id, options.streamGeneration);
      bySession.set(submissionId, {
        submissionId,
        content,
        imageData,
        evidence,
        settle,
        ticks: 0,
        lastMessages: null,
        lastStatus: null,
        dormant,
        dormantSince: dormant ? Date.now() : undefined,
        streamGeneration: options?.streamGeneration,
      });
      if (!sessionTimersRef.current.has(id)) {
        const timer = setInterval(() => {
          void tickSession(id);
        }, 2500);
        sessionTimersRef.current.set(id, timer);
      }
    },
    [tickSession],
  );

  // Confirmed server delete: drop the session's watches and timer without
  // settling them, mirroring the restore-record purge (a late verdict for
  // a gone session has nothing left to restore into).
  const purgeDeferredVerdicts = useCallback((id: string) => {
    sessionWatchesRef.current.delete(id);
    endedGenerationsRef.current.delete(id);
    const timer = sessionTimersRef.current.get(id);
    if (timer) clearInterval(timer);
    sessionTimersRef.current.delete(id);
  }, []);

  return {
    startRunPolling,
    clearRunPolling,
    watchDeferredVerdict,
    activateDeferredVerdicts,
    deliverDetailToWatches,
    purgeDeferredVerdicts,
  };
}
