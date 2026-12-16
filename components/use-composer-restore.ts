'use client';

import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { fitsImageBudget, MAX_MESSAGE_BODY_BYTES } from '@/lib/agent/images';
import { MAX_IMAGES, type ComposerImage } from './composer-images';

/**
 * Restores failed sends' payloads into the composer when their persistence
 * verdict lands. Stream verdicts settle the matching submission by id
 * (even after a switch, into its own scope); run-state verdicts settle
 * the record stamped on the run state, never merely the newest queued
 * one, so a by-id callback landing first cannot expose an older record
 * to the passive effect.
 */
export function useComposerRestore({
  onChange,
  sessionId,
  runStatus,
  sendError,
  errorPersisted,
  errorAttempt,
  verdictSubmissionId,
  messageBodyLimitBytes,
  setImages,
  setImageError,
  restoreToSessionScope,
}: {
  onChange: Dispatch<SetStateAction<string>>;
  /** Session the composer currently belongs to; pending payloads are scoped to it. */
  sessionId: string | null;
  runStatus: string;
  sendError?: string | null;
  errorPersisted?: boolean;
  errorAttempt?: number;
  /** Submission owning the current run state; its verdict settles that record. */
  verdictSubmissionId?: string | null;
  messageBodyLimitBytes?: number;
  setImages: Dispatch<SetStateAction<ComposerImage[]>>;
  setImageError: Dispatch<SetStateAction<string | null>>;
  /**
   * Writes a failed payload into another session's draft/image scope when
   * its verdict arrives after the user switched away. Owned by the shell,
   * which holds the per-session draft records.
   */
  restoreToSessionScope?: (sessionId: string, content: string, images: ComposerImage[]) => number;
}) {
  type PendingSubmit = {
    submissionId: string;
    steering: boolean;
    content: string;
    images: ComposerImage[];
    attemptAtSubmit: number | undefined;
    sessionId: string | null;
  };
  // Per-session queues: a rapid resend must not overwrite the earlier
  // failed send's record before its verdict arrives.
  const pendingBySessionRef = useRef(new Map<string | null, PendingSubmit[]>());
  const prevRunStatusRef = useRef(runStatus);
  const prevSessionIdRef = useRef(sessionId);

  const removePending = useCallback((key: string | null, target: PendingSubmit) => {
    const queue = pendingBySessionRef.current.get(key);
    if (!queue) return;
    const index = queue.indexOf(target);
    if (index >= 0) queue.splice(index, 1);
    if (queue.length === 0) pendingBySessionRef.current.delete(key);
  }, []);

  // Local (current-scope) restore: text appends through a functional draft
  // update against the latest value, and images merge against the latest
  // attachment list inside the updater (Composer's setter evaluates it
  // synchronously against its ref, so the omission count is exact).
  const restorePayloadLocally = useCallback(
    (pending: PendingSubmit) => {
      if (pending.content) {
        onChange((previous) => (previous ? `${previous}\n\n${pending.content}` : pending.content));
      }
      if (pending.images.length > 0) {
        let omitted = 0;
        setImages((previous) => {
          const kept: ComposerImage[] = [];
          for (const image of pending.images) {
            if (previous.length + kept.length >= MAX_IMAGES) break;
            if (
              messageBodyLimitBytes !== undefined &&
              messageBodyLimitBytes < MAX_MESSAGE_BODY_BYTES &&
              !fitsImageBudget([...previous, ...kept, image], messageBodyLimitBytes)
            ) {
              break;
            }
            kept.push(image);
          }
          omitted = pending.images.length - kept.length;
          return [...previous, ...kept];
        });
        if (omitted > 0) {
          setImageError(
            'Some restored images were dropped because the attachment limit was reached.',
          );
        }
      }
    },
    [messageBodyLimitBytes, onChange, setImageError, setImages],
  );

  useEffect(() => {
    const previousStatus = prevRunStatusRef.current;
    prevRunStatusRef.current = runStatus;
    // A load on a newly entered session resets run state to idle; that is
    // not this pending send concluding, so it must not clear the record
    // (its verdict may still be in flight and route back by session id).
    const sessionChanged = prevSessionIdRef.current !== sessionId;
    prevSessionIdRef.current = sessionId;
    // Adopt pre-creation records once the created session id lands.
    if (sessionId !== null && pendingBySessionRef.current.has(null)) {
      const adopted = pendingBySessionRef.current.get(null)!;
      pendingBySessionRef.current.delete(null);
      for (const record of adopted) record.sessionId = sessionId;
      const existing = pendingBySessionRef.current.get(sessionId);
      pendingBySessionRef.current.set(sessionId, [...adopted, ...(existing ?? [])]);
    }
    // Run-state verdicts belong to the send stamped on the run state;
    // stream verdicts settle by submission id through the callback below.
    // An unstamped transition (load reset, poll-after-reload) is not a
    // verdict for any queued record and must settle nothing.
    const queue = pendingBySessionRef.current.get(sessionId);
    const pending = verdictSubmissionId
      ? queue?.find((record) => record.submissionId === verdictSubmissionId)
      : undefined;
    if (!pending) return;
    if (!sessionChanged && previousStatus !== runStatus) {
      if (runStatus === 'idle' || runStatus === 'completed') {
        // Only the concluding send's record settles here; older queued
        // records keep their payloads until their own verdicts arrive.
        removePending(sessionId, pending);
        return;
      }
      // Aborted settles only with persisted evidence in hand: Stop can
      // land before the server appends the prompt, and the stream
      // finalizer (or verdict watch) owns the real verdict then.
      if (runStatus === 'aborted' && errorPersisted === true) {
        removePending(sessionId, pending);
        return;
      }
    }
    const attemptChanged = errorAttempt !== pending.attemptAtSubmit;
    if (runStatus === 'error' && attemptChanged) {
      if (errorPersisted === false) {
        removePending(sessionId, pending);
        restorePayloadLocally(pending);
        return;
      }
      if (errorPersisted === true) {
        removePending(sessionId, pending);
      }
    }
  }, [
    errorAttempt,
    errorPersisted,
    removePending,
    restorePayloadLocally,
    runStatus,
    sendError,
    sessionId,
    verdictSubmissionId,
  ]);

  const recordSubmit = (
    content: string,
    images: ComposerImage[],
    steering: boolean,
  ): string | null => {
    // Steering always records: an escalated steer whose main record
    // exists still needs its own verdict path, and the stamped-owner
    // effect above keeps the two records from settling each other.
    const submissionId =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `sub-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const record: PendingSubmit = {
      submissionId,
      steering,
      content,
      images,
      attemptAtSubmit: errorAttempt,
      sessionId,
    };
    const queue = pendingBySessionRef.current.get(sessionId);
    if (queue) queue.push(record);
    else pendingBySessionRef.current.set(sessionId, [record]);
    return submissionId;
  };

  // Verdict for a send whose session was switched away from mid-flight:
  // restore into that session's own draft scope, never the current one.
  // An id-less verdict settles nothing: guessing would remove the wrong
  // queued record (e.g. a steer's settlement consuming the main prompt).
  const applyForeignVerdict = useCallback(
    (targetSessionId: string | null, persisted: boolean, submissionId?: string) => {
      if (submissionId === undefined) return false;
      // A first send's verdict can beat the passive adoption effect: move
      // the null-keyed queue to the created id on demand so it settles.
      // Only when the queue actually holds this submission: a late verdict
      // from a deleted session must not kidnap the next creation's record.
      if (
        targetSessionId !== null &&
        (pendingBySessionRef.current.get(null)?.some((r) => r.submissionId === submissionId) ??
          false) &&
        !pendingBySessionRef.current.has(targetSessionId)
      ) {
        const adopted = pendingBySessionRef.current.get(null)!;
        pendingBySessionRef.current.delete(null);
        for (const record of adopted) record.sessionId = targetSessionId;
        pendingBySessionRef.current.set(targetSessionId, adopted);
      }
      const queue = pendingBySessionRef.current.get(targetSessionId);
      if (!queue || queue.length === 0) return false;
      const index = queue.findIndex((record) => record.submissionId === submissionId);
      if (index < 0) return false;
      const [pending] = queue.splice(index, 1);
      if (!pending) return false;
      if (queue.length === 0) pendingBySessionRef.current.delete(targetSessionId);
      if (!persisted) {
        if (targetSessionId === sessionId) {
          restorePayloadLocally(pending);
        } else {
          restoreToSessionScope?.(targetSessionId ?? 'new', pending.content, pending.images);
        }
      }
      return true;
    },
    [restorePayloadLocally, restoreToSessionScope, sessionId],
  );

  // Confirmed server delete: drop the session's queued payloads so late
  // verdicts find nothing to resurrect into the deleted scope.
  const purgeSession = useCallback((targetId: string) => {
    pendingBySessionRef.current.delete(targetId);
  }, []);

  return { recordSubmit, applyForeignVerdict, purgeSession };
}
