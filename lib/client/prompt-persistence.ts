import type { ChatMessage } from '@/lib/types';
import { REDACTED, redactText } from '@/lib/security/redact-shapes';

/**
 * Prompt persistence evidence shared by stream finalizers, polling, and
 * detached verdict watches. One attachment-aware, redaction-aware
 * matcher (`promptTextMatches`), judged by position relative to the
 * send-time anchor and identical-prompt count, never by
 * whole-transcript presence alone.
 */

export function promptImagesOf(message: ChatMessage): string[] {
  return ((message.meta as { images?: Array<{ data?: string }> } | undefined)?.images ?? []).map(
    (image) => image.data ?? '',
  );
}

/**
 * Ordered segment match with `[redacted]` spans in the settled text as
 * wildcards over the raw candidate: the settled segments before, between,
 * and after the spans must appear in order, anchored at both ends.
 */
function redactedSegmentsMatch(candidate: string, settled: string): boolean {
  const segments = settled.split(REDACTED);
  if (segments.length === 1) return candidate === settled;
  let pos = 0;
  const first = segments[0]!;
  if (first) {
    if (!candidate.startsWith(first)) return false;
    pos = first.length;
  }
  for (let i = 1; i < segments.length - 1; i += 1) {
    const segment = segments[i]!;
    if (!segment) continue;
    const idx = candidate.indexOf(segment, pos);
    if (idx === -1) return false;
    pos = idx + segment.length;
  }
  const last = segments[segments.length - 1]!;
  if (!last) return true;
  if (!candidate.endsWith(last)) return false;
  return candidate.length - last.length >= pos;
}

/**
 * Redaction-aware prompt identity: a raw optimistic prompt matches its
 * settled server/read-copy form. Server copies replace credential spans
 * (shape-matched values and configured secrets alike) with `[redacted]`,
 * so equality is judged after treating those settled spans as wildcards,
 * then after normalizing both sides with the shared shape redactor. The
 * browser never needs the secret list: a configured secret the shape
 * redactor cannot see simply rides inside a settled wildcard span.
 * Anchor, occurrence-count, image, and allocator semantics stay with the
 * callers; this only decides whether two texts can be the same prompt.
 */
export function promptTextMatches(rawContent: string, settledContent: string): boolean {
  if (rawContent === settledContent) return true;
  if (redactedSegmentsMatch(rawContent, settledContent)) return true;
  const rawShaped = redactText(rawContent, { secrets: [] });
  const settledShaped = redactText(settledContent, { secrets: [] });
  if (rawShaped === settledShaped) return true;
  return redactedSegmentsMatch(rawShaped, settledShaped);
}

/**
 * Shape-normalized equality only, for streamed steering copies: the
 * `user_message` event content already passed the shape redactor (never
 * the configured-secret wildcard of `promptTextMatches`), so a local
 * optimistic copy matches exactly when its shape-redacted form equals
 * the event's shape-redacted form. No wildcard spans here: a settled
 * `[redacted]` must never let an earlier main prompt steal a steer.
 */
export function promptShapeEquals(rawContent: string, eventContent: string): boolean {
  if (rawContent === eventContent) return true;
  return redactText(rawContent, { secrets: [] }) === redactText(eventContent, { secrets: [] });
}

export function messageMatchesPrompt(prompt: ChatMessage, message: ChatMessage): boolean {
  if (message.role !== 'user' || !promptTextMatches(prompt.content, message.content)) return false;
  const data = promptImagesOf(message);
  const promptImages = promptImagesOf(prompt);
  return data.length === promptImages.length && data.every((v, i) => v === promptImages[i]);
}

function pendingPromptOf(
  previousMessages: ChatMessage[],
  pendingUserIndex: number | null | undefined,
): ChatMessage | undefined {
  if (pendingUserIndex !== null && pendingUserIndex !== undefined) {
    const prompt = previousMessages[pendingUserIndex];
    if (prompt?.role === 'user') return prompt;
  }
  for (let index = previousMessages.length - 1; index >= 0; index -= 1) {
    if (previousMessages[index]?.role === 'user') return previousMessages[index];
  }
  return undefined;
}

/** Whether the pending prompt appears anywhere in the settled transcript. */
export function promptFoundInTranscript(
  previousMessages: ChatMessage[],
  settledMessages: ChatMessage[],
  pendingUserIndex: number | null | undefined,
): boolean {
  const prompt = pendingPromptOf(previousMessages, pendingUserIndex);
  if (!prompt) return false;
  return settledMessages.some((message) => messageMatchesPrompt(prompt, message));
}

/**
 * Judges whether a poll-discovered error happened after the prompt
 * persisted. The pending send's optimistic index is authoritative:
 * steering text appended after the prompt sits later in the UI array, so
 * the last user message at polling time may not be the prompt at all.
 * Searching from the pending index forward also survives the assistant
 * placeholder shifting settled indices by one. No whole-transcript content
 * search: a repeated prompt ("continue") would match the older copy and
 * suppress restoration of the new one. Trimming that shifts the prompt
 * left of its index is therefore judged not persisted, which restores the
 * draft rather than losing it.
 */
export function pollingErrorPersisted(
  previousMessages: ChatMessage[],
  settledMessages: ChatMessage[],
  pendingUserIndex: number | null | undefined,
): boolean {
  const prompt = pendingPromptOf(previousMessages, pendingUserIndex);
  if (!prompt) return false;
  const atPendingIndex =
    pendingUserIndex !== null &&
    pendingUserIndex !== undefined &&
    previousMessages[pendingUserIndex]?.role === 'user';
  if (!atPendingIndex) {
    // No authoritative index (reload recovery): the last user message is
    // the pending one, judged at its own position with images compared.
    const lastUserIndex = previousMessages.lastIndexOf(prompt);
    const settled = settledMessages[lastUserIndex];
    return !!settled && messageMatchesPrompt(prompt, settled);
  }
  const index = pendingUserIndex!;
  if (settledMessages.slice(index).some((m) => messageMatchesPrompt(prompt, m))) return true;
  // Trimming of earlier messages shifts the prompt left of its index.
  // Only a prompt text that also appears earlier in the UI transcript
  // could be an older copy, so whole-transcript search is safe solely
  // when the prompt text is unique before the pending index.
  const repeatedEarlier = previousMessages
    .slice(0, index)
    .some((m) => messageMatchesPrompt(prompt, m));
  if (!repeatedEarlier && settledMessages.length < previousMessages.length) {
    return settledMessages.some((m) => messageMatchesPrompt(prompt, m));
  }
  return false;
}

/** One still-local prior prompt snapshot taken at send/steer time. */
export interface PriorLocalPrompt {
  content: string;
  imageData: string[];
}

/** Send-time persistence evidence shared by finalizers, polling, and watches. */
export interface PromptEvidenceInput {
  priorOccurrences?: number;
  anchorId?: string | null;
  priorEvidenceIds?: string[];
  priorServerOccurrences?: number;
  priorLocalPrompts?: PriorLocalPrompt[];
}

/**
 * Earliest attributable settled rows for still-local prior prompts, in
 * snapshot order, skipping reserved and pre-send-excluded rows, so a
 * rejected submission cannot wear a prior prompt's settled copy.
 */
function reservedLocalRows(
  settledMessages: ChatMessage[],
  locals: PriorLocalPrompt[],
  excludeIds?: ReadonlySet<string>,
): Set<number> {
  const reserved = new Set<number>();
  for (const local of locals) {
    const index = settledMessages.findIndex(
      (message, i) =>
        !reserved.has(i) &&
        !excludeIds?.has(message.id) &&
        promptDataMatches(message, local.content, local.imageData),
    );
    if (index >= 0) reserved.add(index);
  }
  return reserved;
}

/**
 * One persistence contract for finalizers, polling, and verdict watches.
 * The new copy is found by position relative to its send-time anchor
 * (the preceding message's server id) when the anchor survives, else at
 * or after the optimistic base index, else by occurrence growth over
 * the identical prompts that already preceded this send. A whole-
 * transcript search alone is never proof: an older "continue" must not
 * satisfy a newer send that vanished.
 */

export function promptPersistedInSettled(
  args: {
    settledMessages: ChatMessage[];
    content: string;
    imageData: string[];
    baseCount: number;
  } & PromptEvidenceInput,
): boolean {
  const matches: number[] = [];
  args.settledMessages.forEach((message, index) => {
    if (message.role !== 'user' || !promptTextMatches(args.content, message.content)) return;
    const metaImages =
      (message.meta as { images?: Array<{ data?: string }> } | undefined)?.images ?? [];
    if (metaImages.length !== args.imageData.length) return;
    if (metaImages.every((image, i) => image.data === args.imageData[i])) matches.push(index);
  });
  const priorIds = args.priorEvidenceIds ? new Set(args.priorEvidenceIds) : undefined;
  const reserved = args.priorLocalPrompts?.length
    ? reservedLocalRows(args.settledMessages, args.priorLocalPrompts, priorIds)
    : undefined;
  const unreserved = (index: number) => !reserved?.has(index);
  if (args.anchorId) {
    const anchorIndex = args.settledMessages.findIndex((m) => m.id === args.anchorId);
    if (anchorIndex >= 0) return matches.some((index) => index > anchorIndex && unreserved(index));
  }
  if (matches.some((index) => index >= args.baseCount && unreserved(index))) return true;
  if (args.priorOccurrences !== undefined) {
    if (args.priorLocalPrompts) {
      // Reservation supersedes padding: each prior local prompt already
      // consumed its earliest attributable settled row above, so only a
      // further fresh copy can prove this submission.
      const priorIds = new Set(args.priorEvidenceIds ?? []);
      return matches.some(
        (index) => !priorIds.has(args.settledMessages[index]!.id) && unreserved(index),
      );
    }
    if (args.priorEvidenceIds) {
      // Rows already present at send time never prove growth, even when
      // a later read copy redacts them into a match they did not have at
      // send time. Only fresh copies beyond the still-local padding
      // queued ahead of this submission count.
      const priorIds = new Set(args.priorEvidenceIds);
      const fresh = matches.filter(
        (index) => !priorIds.has(args.settledMessages[index]!.id),
      ).length;
      const padding =
        args.priorOccurrences - (args.priorServerOccurrences ?? args.priorOccurrences);
      return fresh > padding;
    }
    return matches.length > args.priorOccurrences;
  }
  return false;
}

function promptDataMatches(message: ChatMessage, content: string, imageData: string[]): boolean {
  if (message.role !== 'user' || !promptTextMatches(content, message.content)) return false;
  const metaImages =
    (message.meta as { images?: Array<{ data?: string }> } | undefined)?.images ?? [];
  return (
    metaImages.length === imageData.length &&
    metaImages.every((image, i) => image.data === imageData[i])
  );
}

/** Identical server-backed user prompts (content plus attachment data) in a UI transcript. */
export function countPromptOccurrences(
  messages: ChatMessage[],
  content: string,
  imageData: string[],
): number {
  // Local optimistic copies are not server evidence: counting a still
  // pending local twin would inflate a fresh send's prior and invert its
  // verdict when it did persist.
  return messages.filter(
    (message) => !message.id.startsWith('local-') && promptDataMatches(message, content, imageData),
  ).length;
}

/** Identical still-local user prompts in a UI transcript. */
export function countLocalPromptOccurrences(
  messages: ChatMessage[],
  content: string,
  imageData: string[],
): number {
  return messages.filter(
    (message) => message.id.startsWith('local-') && promptDataMatches(message, content, imageData),
  ).length;
}

/** Base64 attachment data carried by a message, for evidence matching. */
export function promptImageData(message: ChatMessage): string[] {
  return promptImagesOf(message);
}
/** Send-time evidence for one submission: preceding server message id plus prior identical count. */
export function promptEvidenceAtSend(
  messages: ChatMessage[],
  content: string,
  imageData: string[],
): {
  priorOccurrences: number;
  anchorId: string | null;
  priorEvidenceIds: string[];
  priorServerOccurrences: number;
  priorLocalPrompts: PriorLocalPrompt[];
} {
  const last = messages[messages.length - 1];
  const priorServerOccurrences = countPromptOccurrences(messages, content, imageData);
  return {
    priorOccurrences: priorServerOccurrences,
    anchorId: last && !last.id.startsWith('local-') ? last.id : null,
    // Every server-backed user row present at send time, matching or
    // not: a later redacted read copy can make an older row match only
    // after the fact, and presence alone must not prove this send.
    priorEvidenceIds: messages
      .filter((message) => message.role === 'user' && !message.id.startsWith('local-'))
      .map((message) => message.id),
    priorServerOccurrences,
    // Still-local prior prompts reserve their earliest attributable
    // settled rows at judgement time, so this submission cannot wear
    // a prior prompt's redacted settled copy as its own proof.
    priorLocalPrompts: messages
      .filter((message) => message.role === 'user' && message.id.startsWith('local-'))
      .map((message) => ({ content: message.content, imageData: promptImageData(message) })),
  };
}

/**
 * Send-time evidence for steering queued behind a run already in flight.
 * Still-local copies ahead of the steer (the main prompt and earlier
 * steers) are inside this steer's prior boundary even though they are
 * not server evidence yet: each is expected to consume the first
 * matching terminal copies in queue order. Counting them prevents a
 * steer whose own persistence failed from borrowing the main prompt's
 * copy, which the server-only count cannot distinguish when the main
 * prompt is still optimistic and no assistant anchor exists yet.
 */
export function promptEvidenceAtSteer(
  messages: ChatMessage[],
  content: string,
  imageData: string[],
): {
  priorOccurrences: number;
  anchorId: string | null;
  priorEvidenceIds: string[];
  priorServerOccurrences: number;
  priorLocalPrompts: PriorLocalPrompt[];
} {
  const evidence = promptEvidenceAtSend(messages, content, imageData);
  return {
    priorOccurrences:
      evidence.priorOccurrences + countLocalPromptOccurrences(messages, content, imageData),
    anchorId: evidence.anchorId,
    priorEvidenceIds: evidence.priorEvidenceIds,
    priorServerOccurrences: evidence.priorServerOccurrences,
    priorLocalPrompts: evidence.priorLocalPrompts,
  };
}

/**
 * Allocates persisted copies to deferred submissions in submission
 * order: each entry claims at most one matching settled copy from its
 * own eligible pool (after its anchor when present, else copies beyond
 * its prior-occurrence boundary, else copies at/after its base index),
 * so two identical deferred sends cannot both claim the single copy
 * that exists and a copy predating a submission is never assigned to
 * it. Identical overlapping submissions are indistinguishable from
 * transcript evidence alone (that needs a server submission id); the
 * order guarantee preserves the aggregate: one silent settle per
 * persisted copy, the rest restore. Returns flags aligned with entries.
 */
export function allocatePersistedCopies(
  entries: Array<{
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
  }>,
  settledMessages: ChatMessage[],
): boolean[] {
  const claimed = new Set<number>();
  return entries.map((entry) => {
    const prompt: ChatMessage = {
      id: 'alloc-prompt',
      sessionId: '',
      role: 'user',
      content: entry.content,
      meta: { images: entry.imageData.map((data) => ({ mediaType: '', data })) },
      createdAt: '',
      toolCalls: [],
    };
    const allMatches = settledMessages
      .map((message, index) => (messageMatchesPrompt(prompt, message) ? index : -1))
      .filter((index) => index >= 0);
    let eligible: number[];
    const priorIds = entry.evidence?.priorEvidenceIds
      ? new Set(entry.evidence.priorEvidenceIds)
      : undefined;
    const reserved = entry.evidence?.priorLocalPrompts?.length
      ? reservedLocalRows(settledMessages, entry.evidence.priorLocalPrompts, priorIds)
      : undefined;
    const anchorIndex = entry.evidence?.anchorId
      ? settledMessages.findIndex((m) => m.id === entry.evidence?.anchorId)
      : -1;
    if (anchorIndex >= 0) {
      eligible = allMatches.filter((index) => index > anchorIndex);
    } else if (entry.evidence?.priorOccurrences !== undefined) {
      // Copies at or before this submission's prior boundary predate it
      // and are never its evidence, claimed or not. With send-time row
      // ids, rows present at send stay ineligible even if a later
      // redacted read copy made them match after the fact, and only the
      // still-local padding ahead of this submission is skipped, so a
      // fresh copy at match position 0 still counts after trimming.
      if (entry.evidence.priorLocalPrompts) {
        // Reservation supersedes padding here too: rows attributable
        // to still-local prior prompts are never this entry's copy.
        const priorIds = new Set(entry.evidence.priorEvidenceIds ?? []);
        eligible = allMatches.filter(
          (index) => !priorIds.has(settledMessages[index]!.id) && !reserved?.has(index),
        );
      } else if (entry.evidence.priorEvidenceIds) {
        const priorIds = new Set(entry.evidence.priorEvidenceIds);
        const padding =
          entry.evidence.priorOccurrences -
          (entry.evidence.priorServerOccurrences ?? entry.evidence.priorOccurrences);
        eligible = allMatches
          .filter((index) => !priorIds.has(settledMessages[index]!.id))
          .slice(Math.max(0, padding));
      } else {
        eligible = allMatches.slice(entry.evidence.priorOccurrences);
      }
    } else {
      eligible = allMatches.filter((index) => index >= (entry.evidence?.baseCount ?? 0));
    }
    const pool = eligible.filter((index) => !claimed.has(index) && !reserved?.has(index));
    const pick = pool[0];
    if (pick === undefined) return false;
    claimed.add(pick);
    return true;
  });
}
