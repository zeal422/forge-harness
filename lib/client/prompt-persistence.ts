import type { ChatMessage } from '@/lib/types';

/**
 * Prompt persistence evidence shared by stream finalizers, polling, and
 * detached verdict watches. One attachment-aware matcher, judged by
 * position relative to the send-time anchor and identical-prompt count,
 * never by whole-transcript presence alone.
 */

export function promptImagesOf(message: ChatMessage): string[] {
  return ((message.meta as { images?: Array<{ data?: string }> } | undefined)?.images ?? []).map(
    (image) => image.data ?? '',
  );
}

export function messageMatchesPrompt(prompt: ChatMessage, message: ChatMessage): boolean {
  if (message.role !== 'user' || message.content !== prompt.content) return false;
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

/**
 * One persistence contract for finalizers, polling, and verdict watches.
 * The new copy is found by position relative to its send-time anchor
 * (the preceding message's server id) when the anchor survives, else at
 * or after the optimistic base index, else by occurrence growth over
 * the identical prompts that already preceded this send. A whole-
 * transcript search alone is never proof: an older "continue" must not
 * satisfy a newer send that vanished.
 */
export function promptPersistedInSettled(args: {
  settledMessages: ChatMessage[];
  content: string;
  imageData: string[];
  baseCount: number;
  priorOccurrences?: number;
  anchorId?: string | null;
}): boolean {
  const matches: number[] = [];
  args.settledMessages.forEach((message, index) => {
    if (message.role !== 'user' || message.content !== args.content) return;
    const metaImages =
      (message.meta as { images?: Array<{ data?: string }> } | undefined)?.images ?? [];
    if (metaImages.length !== args.imageData.length) return;
    if (metaImages.every((image, i) => image.data === args.imageData[i])) matches.push(index);
  });
  if (args.anchorId) {
    const anchorIndex = args.settledMessages.findIndex((m) => m.id === args.anchorId);
    if (anchorIndex >= 0) return matches.some((index) => index > anchorIndex);
  }
  if (matches.some((index) => index >= args.baseCount)) return true;
  if (args.priorOccurrences !== undefined) return matches.length > args.priorOccurrences;
  return false;
}

function promptDataMatches(message: ChatMessage, content: string, imageData: string[]): boolean {
  if (message.role !== 'user' || message.content !== content) return false;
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
): { priorOccurrences: number; anchorId: string | null } {
  const last = messages[messages.length - 1];
  return {
    priorOccurrences: countPromptOccurrences(messages, content, imageData),
    anchorId: last && !last.id.startsWith('local-') ? last.id : null,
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
): { priorOccurrences: number; anchorId: string | null } {
  const evidence = promptEvidenceAtSend(messages, content, imageData);
  return {
    priorOccurrences:
      evidence.priorOccurrences + countLocalPromptOccurrences(messages, content, imageData),
    anchorId: evidence.anchorId,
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
    evidence?: { baseCount: number; priorOccurrences?: number; anchorId?: string | null };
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
    const anchorIndex = entry.evidence?.anchorId
      ? settledMessages.findIndex((m) => m.id === entry.evidence?.anchorId)
      : -1;
    if (anchorIndex >= 0) {
      eligible = allMatches.filter((index) => index > anchorIndex);
    } else if (entry.evidence?.priorOccurrences !== undefined) {
      // Copies at or before this submission's prior boundary predate it
      // and are never its evidence, claimed or not.
      eligible = allMatches.slice(entry.evidence.priorOccurrences);
    } else {
      eligible = allMatches.filter((index) => index >= (entry.evidence?.baseCount ?? 0));
    }
    const pool = eligible.filter((index) => !claimed.has(index));
    const pick = pool[0];
    if (pick === undefined) return false;
    claimed.add(pick);
    return true;
  });
}
