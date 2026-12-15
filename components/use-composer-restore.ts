'use client';

import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { fitsImageBudget, MAX_MESSAGE_BODY_BYTES } from '@/lib/agent/images';
import { MAX_IMAGES, type ComposerImage } from './composer-images';

/**
 * Restores a failed send's payload into the composer when the run stream
 * reports the message was never persisted. Persistence decides: the
 * explicit stream verdict wins, with the settled transcript count as
 * fallback for error paths that never settle one.
 */
export function useComposerRestore({
  value,
  onChange,
  sessionId,
  runStatus,
  sendError,
  messageCount,
  errorPersisted,
  errorAttempt,
  messageBodyLimitBytes,
  images,
  setImages,
  setImageError,
}: {
  value: string;
  onChange: (value: string) => void;
  /** Session the composer currently belongs to; pending payloads are scoped to it. */
  sessionId: string | null;
  images: ComposerImage[];
  runStatus: string;
  sendError?: string | null;
  messageCount?: number;
  errorPersisted?: boolean;
  errorAttempt?: number;
  messageBodyLimitBytes?: number;
  setImages: Dispatch<SetStateAction<ComposerImage[]>>;
  setImageError: Dispatch<SetStateAction<string | null>>;
}) {
  // Last submitted payload. Persistence decides restoration: the explicit
  // stream verdict wins, with the settled transcript count as fallback.
  const pendingSubmitRef = useRef<{
    content: string;
    images: ComposerImage[];
    baseCount: number;
    countAtError: number | null;
    attemptAtSubmit: number | undefined;
    // Session the send ran on. A verdict arriving after a switch must not
    // restore this payload into another session's composer.
    sessionId: string | null;
  } | null>(null);
  const prevRunStatusRef = useRef(runStatus);

  useEffect(() => {
    const previousStatus = prevRunStatusRef.current;
    prevRunStatusRef.current = runStatus;
    const pending = pendingSubmitRef.current;
    if (!pending) return;
    if (pending.sessionId !== null && pending.sessionId !== sessionId) {
      // The composer now belongs to a different session than the failed
      // send: drop the stale record instead of restoring across sessions.
      pendingSubmitRef.current = null;
      return;
    }
    if (pending.sessionId === null && sessionId !== null) {
      // First-message send created its session mid-flight; adopt it.
      pending.sessionId = sessionId;
    }
    if (
      (runStatus === 'idle' || runStatus === 'completed' || runStatus === 'aborted') &&
      previousStatus !== runStatus
    ) {
      pendingSubmitRef.current = null;
      return;
    }
    const attemptChanged = errorAttempt !== pending.attemptAtSubmit;
    // Record once per pending send: re-recording on every effect run while
    // attemptChanged stays true would keep chasing the latest count and
    // the count-change fallback below could never fire.
    if (
      runStatus === 'error' &&
      pending.countAtError === null &&
      (previousStatus !== 'error' || attemptChanged)
    ) {
      pending.countAtError = messageCount ?? pending.baseCount;
    }
    const restorePending = () => {
      if (value === '') {
        onChange(pending.content);
      } else if (pending.content) {
        // Keep both texts: the new draft stays first, the failed one is
        // appended below it instead of silently disappearing.
        onChange(`${value}\n\n${pending.content}`);
      }
      // Images always merge ahead of silently replacing attachments the
      // user made while the failed send was settling.
      if (pending.images.length > 0) {
        // Judge the merge against the attachments at decision time and
        // keep the state updater pure; the append re-checks the count.
        const room = MAX_IMAGES - images.length;
        const kept: ComposerImage[] = [];
        for (const image of pending.images) {
          if (kept.length >= room) break;
          if (
            messageBodyLimitBytes !== undefined &&
            messageBodyLimitBytes < MAX_MESSAGE_BODY_BYTES &&
            !fitsImageBudget([...images, ...kept, image], messageBodyLimitBytes)
          ) {
            break;
          }
          kept.push(image);
        }
        if (kept.length < pending.images.length) {
          setImageError(
            'Some restored images were dropped because the attachment limit was reached.',
          );
        }
        if (kept.length > 0) {
          setImages((previous) => [
            ...previous,
            ...kept.slice(0, Math.max(0, MAX_IMAGES - previous.length)),
          ]);
        }
      }
    };
    if (runStatus === 'error' && pending.countAtError !== null && attemptChanged) {
      // The run stream settles persistence explicitly after its resync;
      // that verdict also covers a resync that itself failed.
      if (errorPersisted === false) {
        pendingSubmitRef.current = null;
        restorePending();
        return;
      }
      if (errorPersisted === true) {
        pendingSubmitRef.current = null;
        return;
      }
    }
    if (
      runStatus === 'error' &&
      pending.countAtError !== null &&
      messageCount !== undefined &&
      messageCount !== pending.countAtError
    ) {
      pendingSubmitRef.current = null;
      if (messageCount <= pending.baseCount) {
        restorePending();
      }
    }
  }, [
    runStatus,
    sessionId,
    sendError,
    value,
    onChange,
    messageCount,
    errorPersisted,
    errorAttempt,
    messageBodyLimitBytes,
    images,
    setImages,
    setImageError,
  ]);

  const recordSubmit = (content: string, images: ComposerImage[], steering: boolean) => {
    // A steer must not clobber the main prompt's pending restore record.
    if (steering && pendingSubmitRef.current !== null) return;
    pendingSubmitRef.current = {
      content,
      images,
      baseCount: messageCount ?? 0,
      countAtError: null,
      attemptAtSubmit: errorAttempt,
      sessionId,
    };
  };

  return { recordSubmit };
}
