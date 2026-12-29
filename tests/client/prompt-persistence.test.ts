import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '@/lib/types';
import {
  allocatePersistedCopies,
  countPromptOccurrences,
  messageMatchesPrompt,
  pollingErrorPersisted,
  promptEvidenceAtSteer,
  promptFoundInTranscript,
  promptPersistedInSettled,
  promptTextMatches,
} from '@/lib/client/run-events';

function assistant(id = 'a1', content = ''): ChatMessage {
  return {
    id,
    sessionId: '',
    role: 'assistant',
    content,
    meta: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    toolCalls: [],
  };
}

function user(id = 'u1', content = 'prompt'): ChatMessage {
  return {
    id,
    sessionId: '',
    role: 'user',
    content,
    meta: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    toolCalls: [],
  };
}

describe('redaction-aware prompt matching', () => {
  it('matches raw prompts against redacted settled copies', () => {
    const raw = 'open https://alice:hunter2@example.com';
    const redactedForm = 'open https://alice:[redacted]@example.com';
    expect(promptTextMatches(raw, redactedForm)).toBe(true);
    expect(promptTextMatches(raw, raw)).toBe(true);
    // A configured secret the browser shape redactor cannot see rides
    // inside the settled `[redacted]` span.
    expect(
      promptTextMatches('use mango violet cello furnace harbor please', 'use [redacted] please'),
    ).toBe(true);
    expect(promptTextMatches('set password=swordfish99 now', 'set password=[redacted] now')).toBe(
      true,
    );
    // Anchors outside the masked span still distinguish different prompts.
    expect(promptTextMatches('open sesame https://alice:hunter2@example.com', redactedForm)).toBe(
      false,
    );
    expect(promptTextMatches(raw, 'open https://alice:[redacted]@other.example.com')).toBe(false);
    expect(promptTextMatches('hi [redacted] there', 'hi hunter2 there')).toBe(false);
    // Span-edge shapes: leading span, adjacent spans, a missing middle
    // segment, and a trailing span.
    expect(promptTextMatches('secretvalue please', '[redacted] please')).toBe(true);
    expect(promptTextMatches('a xyz b', 'a [redacted][redacted] b')).toBe(true);
    expect(promptTextMatches('a xyz b', 'a [redacted] MIDDLE [redacted] b')).toBe(false);
    expect(promptTextMatches('use secretval', 'use [redacted]')).toBe(true);
    // Two raw copies differing only inside a shape-masked span normalize
    // to the same settled form.
    expect(promptTextMatches(raw, 'open https://alice:other99@example.com')).toBe(true);

    const localPrompt = user('local-1', raw);
    const older = user('c1', redactedForm);
    const between = assistant('a1');
    const newer = user('c2', redactedForm);
    expect(messageMatchesPrompt(localPrompt, newer)).toBe(true);
    // Images still compare exactly.
    const withImages: ChatMessage = {
      ...localPrompt,
      meta: { images: [{ mediaType: 'image/png', data: 'img-a' }] },
    };
    expect(messageMatchesPrompt(withImages, { ...newer, meta: withImages.meta })).toBe(true);
    expect(
      messageMatchesPrompt(withImages, {
        ...newer,
        meta: { images: [{ mediaType: 'image/png', data: 'img-b' }] },
      }),
    ).toBe(false);
    // Missing meta and missing image data degrade to empty lists.
    expect(messageMatchesPrompt(localPrompt, { ...newer, meta: undefined as never })).toBe(true);
    expect(
      messageMatchesPrompt(withImages, {
        ...newer,
        meta: { images: [{ mediaType: 'image/png', data: undefined as never }] },
      }),
    ).toBe(false);

    const base = { content: raw, imageData: [] as string[], baseCount: 2 };
    expect(
      promptPersistedInSettled({
        ...base,
        settledMessages: [older, between, newer],
        priorOccurrences: 1,
        anchorId: 'a1',
      }),
    ).toBe(true);
    expect(
      promptPersistedInSettled({
        ...base,
        settledMessages: [older, between],
        priorOccurrences: 1,
        anchorId: 'a1',
      }),
    ).toBe(false);
    // Occurrence growth judges when the anchor was compacted away.
    expect(
      promptPersistedInSettled({
        ...base,
        settledMessages: [newer],
        priorOccurrences: 0,
        anchorId: 'a1',
      }),
    ).toBe(true);
    expect(countPromptOccurrences([older, localPrompt], raw, [])).toBe(1);
    expect(pollingErrorPersisted([assistant('a0'), localPrompt], [assistant('a0'), newer], 1)).toBe(
      true,
    );

    const first = {
      content: raw,
      imageData: [] as string[],
      evidence: { baseCount: 2, priorOccurrences: 1, anchorId: 'a1' },
    };
    const second = {
      content: raw,
      imageData: [] as string[],
      evidence: { baseCount: 3, priorOccurrences: 1, anchorId: 'a1' },
    };
    expect(allocatePersistedCopies([first, second], [older, between, newer])).toEqual([
      true,
      false,
    ]);
    expect(
      allocatePersistedCopies([first, second], [older, between, newer, user('c3', redactedForm)]),
    ).toEqual([true, true]);
  });

  it('ignores prior rows that only match after a later redacted read copy', () => {
    const drifted = user('old', 'ship [redacted]');
    const fresh = user('new', 'ship green');
    const args = {
      content: 'ship green',
      imageData: [] as string[],
      baseCount: 1,
      priorOccurrences: 0,
      priorEvidenceIds: ['old'],
      priorServerOccurrences: 0,
    };
    // The older row began matching only when its read copy acquired the
    // [redacted] span; presence at send time is not growth evidence.
    expect(promptPersistedInSettled({ ...args, settledMessages: [drifted] })).toBe(false);
    expect(promptPersistedInSettled({ ...args, settledMessages: [drifted, fresh] })).toBe(true);
    expect(
      allocatePersistedCopies(
        [{ content: 'ship green', imageData: [], evidence: args }],
        [drifted],
      ),
    ).toEqual([false]);
    expect(
      allocatePersistedCopies(
        [{ content: 'ship green', imageData: [], evidence: args }],
        [drifted, fresh],
      ),
    ).toEqual([true]);
  });

  it('allocator agrees with growth proof when trimming removes the prior copy', () => {
    // At send an identical server row existed (u-old) and then trimmed
    // away; the fresh copy now sits at match position 0, below the old
    // priorOccurrences slice. Both judges must call it persisted.
    const evidence = {
      baseCount: 1,
      priorOccurrences: 1,
      priorServerOccurrences: 1,
      priorEvidenceIds: ['u-old'],
      anchorId: null,
    };
    const settled = [user('u-new', 'ship green')];
    expect(
      promptPersistedInSettled({
        settledMessages: settled,
        content: 'ship green',
        imageData: [],
        ...evidence,
      }),
    ).toBe(true);
    expect(
      allocatePersistedCopies([{ content: 'ship green', imageData: [], evidence }], settled),
    ).toEqual([true]);
  });

  it('reserves still-local prompts whose settled copy redacted into the new prompt', () => {
    // The still-local main prompt holds an operator secret the browser
    // cannot match literally; its settled copy wears [redacted] and
    // wildcard-matches the unrelated steer. Reservation must stop the
    // steer from claiming that row as growth.
    const evidence = {
      ...promptEvidenceAtSteer([user('local-main', 'ship hunter2')], 'ship green', []),
      baseCount: 1,
    };
    const settledMain = [user('srv-main', 'ship [redacted]')];
    expect(
      promptPersistedInSettled({
        settledMessages: settledMain,
        content: 'ship green',
        imageData: [],
        ...evidence,
      }),
    ).toBe(false);
    expect(
      allocatePersistedCopies([{ content: 'ship green', imageData: [], evidence }], settledMain),
    ).toEqual([false]);
    // A genuinely persisted steer copy after the main copy proves it.
    const settledBoth = [user('srv-main', 'ship [redacted]'), user('srv-steer', 'ship green')];
    expect(
      promptPersistedInSettled({
        settledMessages: settledBoth,
        content: 'ship green',
        imageData: [],
        ...evidence,
      }),
    ).toBe(true);
    expect(
      allocatePersistedCopies([{ content: 'ship green', imageData: [], evidence }], settledBoth),
    ).toEqual([true]);
    // A nonmatching local main never blocks a persisted steer.
    const helloEvidence = {
      ...promptEvidenceAtSteer([user('local-main', 'hello')], 'continue', []),
      baseCount: 1,
    };
    const settledHello = [user('srv-main', 'hello'), user('srv-steer', 'continue')];
    expect(
      promptPersistedInSettled({
        settledMessages: settledHello,
        content: 'continue',
        imageData: [],
        ...helloEvidence,
      }),
    ).toBe(true);
    expect(
      allocatePersistedCopies(
        [{ content: 'continue', imageData: [], evidence: helloEvidence }],
        settledHello,
      ),
    ).toEqual([true]);
  });

  it('reservation skips prior server rows already excluded by evidence ids', () => {
    // An older server row matches the local main prompt after redaction
    // drift, but it predates the send: reserving it would leave the new
    // main row free to satisfy the rejected steer.
    const messages = [user('old', 'ship [redacted]'), user('local-main', 'ship hunter2')];
    const evidence = {
      ...promptEvidenceAtSteer(messages, 'ship green', []),
      baseCount: 2,
    };
    const settled = [user('old', 'ship [redacted]'), user('srv-main', 'ship [redacted]')];
    expect(
      promptPersistedInSettled({
        settledMessages: settled,
        content: 'ship green',
        imageData: [],
        ...evidence,
      }),
    ).toBe(false);
    expect(
      allocatePersistedCopies([{ content: 'ship green', imageData: [], evidence }], settled),
    ).toEqual([false]);
    // A genuine steer copy after the reserved main row still proves it.
    const settledBoth = [...settled, user('srv-steer', 'ship green')];
    expect(
      promptPersistedInSettled({
        settledMessages: settledBoth,
        content: 'ship green',
        imageData: [],
        ...evidence,
      }),
    ).toBe(true);
    expect(
      allocatePersistedCopies([{ content: 'ship green', imageData: [], evidence }], settledBoth),
    ).toEqual([true]);
  });
});

describe('prompt matching branch coverage', () => {
  it('requires every non-empty middle settled segment to appear in order', () => {
    const settled = 'start [redacted] middle [redacted] end';
    expect(promptTextMatches('start SECRET middle OTHER end', settled)).toBe(true);
    expect(promptTextMatches('start end', settled)).toBe(false);
    expect(
      promptTextMatches('start SECRETmiddleOTHER end', 'start [redacted]middle[redacted] end'),
    ).toBe(true);
  });

  it('falls back to the latest user prompt when the pending index is not a user row', () => {
    const previous = [user('u1', 'hello'), assistant('a1')];
    const settled = [user('s1', 'hello')];
    expect(promptFoundInTranscript(previous, settled, 1)).toBe(true);
    expect(promptFoundInTranscript(previous, settled, 99)).toBe(true);
    expect(promptFoundInTranscript([assistant('a0')], settled, 0)).toBe(false);
    expect(promptFoundInTranscript(previous, settled, null)).toBe(true);
  });

  it('matches image attachment data per image when counting occurrences', () => {
    const withImages: ChatMessage = {
      ...user('srv1', 'look'),
      meta: {
        images: [
          { data: 'img-1', mediaType: 'image/png' },
          { data: 'img-2', mediaType: 'image/png' },
        ],
      },
    };
    expect(countPromptOccurrences([withImages], 'look', ['img-1', 'img-2'])).toBe(1);
    expect(countPromptOccurrences([withImages], 'look', ['img-1', 'other'])).toBe(0);
    expect(countPromptOccurrences([withImages], 'look', ['img-1'])).toBe(0);
  });

  it('treats a prior-local prompt without evidence ids as an empty exclusion set', () => {
    const settled = [user('n1', 'ship green')];
    expect(
      promptPersistedInSettled({
        settledMessages: settled,
        content: 'ship green',
        imageData: [],
        baseCount: 5,
        priorOccurrences: 0,
        priorLocalPrompts: [{ content: 'unrelated', imageData: [] }],
      }),
    ).toBe(true);
    const evidence = {
      baseCount: 0,
      priorOccurrences: 1,
      priorLocalPrompts: [{ content: 'ship green', imageData: [] }],
    };
    expect(
      allocatePersistedCopies([{ content: 'ship green', imageData: [], evidence }], settled),
    ).toEqual([false]);
  });

  it('defaults server-occurrence padding to the prior count in the allocator', () => {
    const evidence = {
      baseCount: 0,
      priorOccurrences: 1,
      priorEvidenceIds: ['old'],
    };
    const settled = [user('old', 'ship green'), user('new', 'ship green')];
    expect(
      allocatePersistedCopies([{ content: 'ship green', imageData: [], evidence }], settled),
    ).toEqual([true]);
    expect(
      allocatePersistedCopies([{ content: 'ship green', imageData: [], evidence }], [settled[0]!]),
    ).toEqual([false]);
  });
});

describe('persisted-copy padding defaults', () => {
  it('defaults prior server occurrences to the prior count in the growth proof', () => {
    const settled = [user('old', 'ship green'), user('new', 'ship green')];
    const args = {
      content: 'ship green',
      imageData: [] as string[],
      baseCount: 99,
      priorOccurrences: 1,
      priorEvidenceIds: ['old'],
    };
    expect(promptPersistedInSettled({ ...args, settledMessages: settled })).toBe(true);
    expect(promptPersistedInSettled({ ...args, settledMessages: [settled[0]!] })).toBe(false);
  });

  it('allocates by base count when no prior-occurrence evidence exists', () => {
    const settled = [user('m1', 'ship green'), user('m2', 'ship green')];
    expect(
      allocatePersistedCopies(
        [{ content: 'ship green', imageData: [], evidence: { baseCount: 1 } }],
        settled,
      ),
    ).toEqual([true]);
    expect(
      allocatePersistedCopies(
        [{ content: 'ship green', imageData: [], evidence: { baseCount: 1 } }],
        [settled[0]!],
      ),
    ).toEqual([false]);
    expect(
      allocatePersistedCopies([{ content: 'ship green', imageData: [] }], [settled[0]!]),
    ).toEqual([true]);
  });
});
