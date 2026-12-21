import type { SessionDetail } from '@/lib/types';
import { promptPersistedInSettled, type PriorLocalPrompt } from '@/lib/client/prompt-persistence';

/**
 * One deferred verdict watch: a submission whose persistence verdict is
 * owned by terminal transcript evidence instead of its stream. Dormant
 * watches are queued steering acknowledged over a healthy stream: they
 * do not fetch until activated at stream end, with a widened fallback
 * fetch bounding any missed activation.
 */
export interface DeferredWatch {
  submissionId: string;
  content: string;
  imageData: string[];
  evidence?: {
    baseCount: number;
    priorOccurrences?: number;
    anchorId?: string | null;
    priorEvidenceIds?: string[];
    priorServerOccurrences?: number;
    priorLocalPrompts?: PriorLocalPrompt[];
  };
  settle: (persisted: boolean) => void;
  ticks: number;
  lastMessages: SessionDetail['messages'] | null;
  lastStatus: string | null;
  dormant?: boolean;
  dormantSince?: number;
  /** Run generation of the stream this watch queues behind, when dormant. */
  streamGeneration?: number;
}

export const DORMANT_FALLBACK_MS = 30_000;

/** Single-watch persistence judgement from a settled snapshot (tick-cap fallback). */
export function judgeDeferredWatch(
  watch: DeferredWatch,
  messages: SessionDetail['messages'] | null,
): boolean {
  return (
    messages != null &&
    promptPersistedInSettled({
      settledMessages: messages,
      content: watch.content,
      imageData: watch.imageData,
      baseCount: watch.evidence?.baseCount ?? 0,
      priorOccurrences: watch.evidence?.priorOccurrences,
      anchorId: watch.evidence?.anchorId,
      priorEvidenceIds: watch.evidence?.priorEvidenceIds,
      priorServerOccurrences: watch.evidence?.priorServerOccurrences,
      priorLocalPrompts: watch.evidence?.priorLocalPrompts,
    })
  );
}

export function sortedDeferredWatches(watches: Iterable<DeferredWatch>): DeferredWatch[] {
  return [...watches].sort((a, b) => (a.evidence?.baseCount ?? 0) - (b.evidence?.baseCount ?? 0));
}

export function allDormant(watches: Iterable<DeferredWatch>): boolean {
  return [...watches].every((watch) => watch.dormant);
}

export function dormantFallbackDue(watches: Iterable<DeferredWatch>, now = Date.now()): boolean {
  return [...watches].some(
    (watch) => watch.dormant && now - (watch.dormantSince ?? now) >= DORMANT_FALLBACK_MS,
  );
}

/** True when every watch is dormant and none has reached its fallback fetch time. */
export function dormantTickSkipped(watches: Iterable<DeferredWatch>, now = Date.now()): boolean {
  const list = [...watches];
  return list.length > 0 && allDormant(list) && !dormantFallbackDue(list, now);
}

export function refreshDormantWindows(watches: Iterable<DeferredWatch>, now = Date.now()): void {
  for (const watch of watches) {
    if (watch.dormant) watch.dormantSince = now;
  }
}

/**
 * Records a fallback attempt time before the fetch, whether or not it
 * succeeds. Returns true when a window was refreshed. Recording after
 * success only would leave a failing fallback due on every timer wake.
 */
export function refreshDormantWindowsIfDue(
  watches: Iterable<DeferredWatch>,
  now = Date.now(),
): boolean {
  const list = [...watches];
  if (!dormantFallbackDue(list, now)) return false;
  refreshDormantWindows(list, now);
  return true;
}

/**
 * Flips dormant watches owned by one stream generation. A stale
 * finalizer from an older run must not wake watches queued behind a
 * newer healthy stream. Returns how many watches were flipped.
 */
export function activateDormantWatches(
  watches: Iterable<DeferredWatch>,
  streamGeneration?: number,
): number {
  let flipped = 0;
  for (const watch of watches) {
    if (!watch.dormant) continue;
    if (streamGeneration !== undefined && watch.streamGeneration !== streamGeneration) continue;
    watch.dormant = false;
    flipped += 1;
  }
  return flipped;
}

/**
 * Records the highest ended stream generation per session. A dormant
 * watch can register after its finalizer already activated (the queue
 * acknowledgement racing stream end); generations are monotonic, so a
 * registration tagged at or below the ended mark belongs to a stream
 * that is already over and must start active instead of dormant.
 */
export function markStreamEnded(
  ended: Map<string, number>,
  sessionId: string,
  generation: number,
): void {
  const current = ended.get(sessionId);
  if (current === undefined || generation > current) ended.set(sessionId, generation);
}

export function streamGenerationEnded(
  ended: Map<string, number>,
  sessionId: string,
  generation?: number,
): boolean {
  if (generation === undefined) return false;
  return generation <= (ended.get(sessionId) ?? -1);
}
