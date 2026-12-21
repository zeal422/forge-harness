import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '@/lib/types';
import type { PriorLocalPrompt, PromptEvidenceInput } from '@/lib/client/prompt-persistence';
import type { RunState } from '@/lib/client/types';
import {
  INITIAL_RUN_UI,
  allocatePersistedCopies,
  applyRunEvent,
  promptEvidenceAtSend,
  promptEvidenceAtSteer,
  promptPersistedInSettled,
  promptTextMatches,
  submissionPersisted,
  type RunUiState,
} from '@/lib/client/run-events';

// Compile-time completeness: adding a field to either type without
// listing it here (and wiring the hand-offs below) fails compilation.
type AssertEqual<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : never;
const evidenceComplete: AssertEqual<
  keyof PromptEvidenceInput,
  | 'priorOccurrences'
  | 'anchorId'
  | 'priorEvidenceIds'
  | 'priorServerOccurrences'
  | 'priorLocalPrompts'
> = true;
const pendingComplete: AssertEqual<
  Extract<keyof RunState, `pending${string}`>,
  | 'pendingUserIndex'
  | 'pendingAnchorId'
  | 'pendingPriorOccurrences'
  | 'pendingPriorEvidenceIds'
  | 'pendingPriorServerOccurrences'
  | 'pendingPriorLocalPrompts'
> = true;
void evidenceComplete;
void pendingComplete;

const EVIDENCE_FIELDS: Array<keyof PromptEvidenceInput> = [
  'priorOccurrences',
  'anchorId',
  'priorEvidenceIds',
  'priorServerOccurrences',
  'priorLocalPrompts',
];
const PENDING_FIELDS: Array<Extract<keyof RunState, `pending${string}`>> = [
  'pendingUserIndex',
  'pendingAnchorId',
  'pendingPriorOccurrences',
  'pendingPriorEvidenceIds',
  'pendingPriorServerOccurrences',
  'pendingPriorLocalPrompts',
];

function user(id: string, content: string, images: string[] = []): ChatMessage {
  return {
    id,
    sessionId: '',
    role: 'user',
    content,
    meta: images.length ? { images: images.map((data) => ({ mediaType: 'image/png', data })) } : {},
    createdAt: '2026-01-01T00:00:00.000Z',
    toolCalls: [],
  };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('evidence field completeness', () => {
  it('producers emit every evidence field', () => {
    const messages = [user('srv1', 'hello'), user('local-1', 'continue')];
    const atSend = promptEvidenceAtSend(messages, 'continue', []);
    const atSteer = promptEvidenceAtSteer(messages, 'continue', []);
    expect(Object.keys(atSend).sort()).toEqual([...EVIDENCE_FIELDS].sort());
    expect(Object.keys(atSteer).sort()).toEqual([...EVIDENCE_FIELDS].sort());
  });

  it('run_started preserves every pending field', () => {
    // Exhaustive sample map: a future pending* field fails compilation
    // here until it gets a distinct non-undefined sample, so the loop
    // below can never pass by comparing undefined to undefined.
    const pendingSamples = {
      pendingUserIndex: 4,
      pendingAnchorId: 'srv1',
      pendingPriorOccurrences: 2,
      pendingPriorEvidenceIds: ['srv1'],
      pendingPriorServerOccurrences: 1,
      pendingPriorLocalPrompts: [{ content: 'ship hunter2', imageData: [] }],
    } satisfies Record<Extract<keyof RunState, `pending${string}`>, unknown>;
    const before: RunUiState = {
      ...INITIAL_RUN_UI,
      run: {
        ...INITIAL_RUN_UI.run,
        ...pendingSamples,
        submissionId: 'sub-1',
      },
    };
    const after = applyRunEvent(before, {
      type: 'run_started',
      runId: 'r',
      sessionId: 's',
      model: 'm',
      permissionMode: 'default',
    });
    for (const field of PENDING_FIELDS) {
      expect(after.run[field], field).toEqual(before.run[field]);
    }
    expect(after.run.submissionId).toBe('sub-1');
  });

  it('submissionPersisted forwards every evidence field', () => {
    // Each pair differs in exactly one field and flips the verdict, so a
    // dropped forward for that field fails here.
    const driftSettled = [user('old', 'ship [redacted]')];
    const base: PromptEvidenceInput = {
      priorOccurrences: 0,
      anchorId: null,
      priorEvidenceIds: [],
      priorServerOccurrences: 0,
      priorLocalPrompts: [],
    };
    const judge = (evidence: PromptEvidenceInput) =>
      submissionPersisted(false, false, driftSettled, 5, 'ship green', [], evidence);
    // priorOccurrences (without a locals snapshot, padding decides;
    // with one, reservation supersedes padding by design)
    const noLocals: PromptEvidenceInput = {
      priorOccurrences: 0,
      anchorId: null,
      priorEvidenceIds: [],
      priorServerOccurrences: 0,
    };
    expect(judge(noLocals)).toBe(true);
    expect(judge({ ...noLocals, priorOccurrences: 1 })).toBe(false);
    // priorEvidenceIds
    expect(judge({ ...noLocals, priorEvidenceIds: ['old'] })).toBe(false);
    // priorServerOccurrences (padding: 1-1=0 proves, 1-0=1 does not)
    expect(
      judge({
        ...noLocals,
        priorOccurrences: 1,
        priorEvidenceIds: ['other'],
        priorServerOccurrences: 1,
      }),
    ).toBe(true);
    expect(
      judge({
        ...noLocals,
        priorOccurrences: 1,
        priorEvidenceIds: ['other'],
        priorServerOccurrences: 0,
      }),
    ).toBe(false);
    // anchorId: copy sits before the anchor row
    const anchored = [user('srv-copy', 'ship [redacted]'), user('anchor-row', 'unrelated')];
    expect(
      submissionPersisted(false, false, anchored, 5, 'ship green', [], {
        ...base,
        anchorId: 'anchor-row',
      }),
    ).toBe(false);
    expect(
      submissionPersisted(false, false, anchored, 5, 'ship green', [], { ...base, anchorId: null }),
    ).toBe(true);
    // priorLocalPrompts: reservation consumes the drifted main copy
    expect(
      judge({ ...base, priorLocalPrompts: [{ content: 'ship hunter2', imageData: [] }] }),
    ).toBe(false);
  });
});

interface RowSpec {
  readonly id: string;
  readonly content: string;
  readonly images: readonly string[];
}

const PRIOR_SERVERS: RowSpec[] = [
  { id: 'old1', content: 'continue', images: [] },
  { id: 'old2', content: 'ship [redacted]', images: [] },
  { id: 'old3', content: 'hello', images: [] },
];
const PRIOR_LOCALS: RowSpec[] = [
  { id: 'local-a', content: 'continue', images: [] },
  { id: 'local-b', content: 'ship hunter2', images: [] },
  { id: 'local-c', content: 'hello', images: [] },
];

function settledForm(local: RowSpec): RowSpec {
  // The browser cannot know the configured secret in the still-local
  // main prompt; its server read copy wears the redacted span.
  return {
    id: `srv-${local.id}`,
    content: local.content === 'ship hunter2' ? 'ship [redacted]' : local.content,
    images: local.images,
  };
}

function imagesOf(row: RowSpec): string[] {
  return [...row.images];
}

function localMatchesRow(local: PriorLocalPrompt, row: RowSpec): boolean {
  return (
    promptTextMatches(local.content, row.content) &&
    local.imageData.length === row.images.length &&
    local.imageData.every((data, i) => data === row.images[i])
  );
}

describe('seeded evidence/allocator model', () => {
  it('judge, finalizer, and single-entry allocator agree; rejected submissions never prove', () => {
    const rand = mulberry32(0x9e3779b9);
    for (let iter = 0; iter < 120; iter += 1) {
      const priorServers = PRIOR_SERVERS.filter(() => rand() < 0.5);
      const priorLocals = PRIOR_LOCALS.filter(() => rand() < 0.5);
      const localCopies = priorLocals.map((local) => ({ local, present: rand() < 0.65 }));
      const currentContent = ['continue', 'hello', 'ship green'][Math.floor(rand() * 3)]!;
      const currentImages: string[] = currentContent === 'continue' && rand() < 0.3 ? ['AAA'] : [];
      const genuinePresent = rand() < 0.55;

      const atSend = [
        ...priorServers.map((r) => user(r.id, r.content, imagesOf(r))),
        ...priorLocals.map((r) => user(r.id, r.content, imagesOf(r))),
      ];
      const evidence: PromptEvidenceInput & { baseCount: number } = {
        ...promptEvidenceAtSteer(atSend, currentContent, currentImages),
        baseCount: atSend.length,
      };

      let settled: RowSpec[] = [
        ...priorServers,
        ...localCopies.filter((c) => c.present).map((c) => settledForm(c.local)),
      ];
      if (genuinePresent) {
        settled = [...settled, { id: 'srv-cur', content: currentContent, images: currentImages }];
      }
      // Trim a prefix, never the genuine copy (it is last by construction).
      const trimmable = genuinePresent ? settled.length - 1 : settled.length;
      const trim = trimmable > 0 && rand() < 0.3 ? 1 : 0;
      settled = settled.slice(trim);
      const settledMessages = settled.map((r) => user(r.id, r.content, imagesOf(r)));

      const judged = promptPersistedInSettled({
        settledMessages,
        content: currentContent,
        imageData: currentImages,
        ...evidence,
      });
      const forwarded = submissionPersisted(
        false,
        false,
        settledMessages,
        evidence.baseCount,
        currentContent,
        currentImages,
        evidence,
      );
      const allocated = allocatePersistedCopies(
        [{ content: currentContent, imageData: currentImages, evidence }],
        settledMessages,
      )[0];
      const ctx = `iter=${iter} settled=${JSON.stringify(settled)} genuine=${genuinePresent}`;
      expect(forwarded, ctx).toBe(judged);
      expect(allocated, ctx).toBe(judged);

      if (!genuinePresent) {
        expect(judged, `rejected must not prove: ${ctx}`).toBe(false);
        continue;
      }
      // Genuine copy present: it proves unless attributable still-local
      // prompts outnumber the attributable rows ahead of it (their
      // reservation then consumes the genuine row, the documented
      // indistinguishable-overlap tradeoff for identical prompts).
      const priorIds = new Set(evidence.priorEvidenceIds ?? []);
      const attributableLocals = (evidence.priorLocalPrompts ?? []).filter((local) =>
        localMatchesRow(local, { id: 'srv-cur', content: currentContent, images: currentImages }),
      );
      const genuineIndex = settled.findIndex((r) => r.id === 'srv-cur');
      const attributableRowsBefore = settled
        .slice(0, genuineIndex)
        .filter(
          (row) =>
            !priorIds.has(row.id) &&
            attributableLocals.some((local) => localMatchesRow(local, row)),
        ).length;
      const expected = attributableLocals.length <= attributableRowsBefore;
      expect(judged, `genuine expectation: ${ctx}`).toBe(expected);
    }
  });

  it('identical queue entries allocate copies in submission order', () => {
    const rand = mulberry32(0x51ab);
    for (let iter = 0; iter < 30; iter += 1) {
      const copies = 1 + Math.floor(rand() * 2);
      const firstEvidence = {
        ...promptEvidenceAtSend([user('old1', 'continue')], 'continue', []),
        baseCount: 1,
      };
      const secondEvidence = {
        ...promptEvidenceAtSteer(
          [user('old1', 'continue'), user('local-first', 'continue')],
          'continue',
          [],
        ),
        baseCount: 2,
      };
      const settled = [
        user('old1', 'continue'),
        ...Array.from({ length: copies }, (_, i) => user(`srv-copy-${i}`, 'continue')),
      ];
      const result = allocatePersistedCopies(
        [
          { content: 'continue', imageData: [], evidence: firstEvidence },
          { content: 'continue', imageData: [], evidence: secondEvidence },
        ],
        settled,
      );
      expect(result, `iter=${iter} copies=${copies}`).toEqual(
        copies === 1 ? [true, false] : [true, true],
      );
    }
  });
});
