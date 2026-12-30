import { describe, expect, it } from 'vitest';
import { createStreamIntakeState } from '@/lib/client/run-event-redaction';
import {
  INITIAL_RUN_UI,
  applyRunEvent,
  applyStreamEvent,
  emptyRunProofMaps,
  submissionPersisted,
  type RunUiState,
} from '@/lib/client/run-events';
import type { ChatMessage } from '@/lib/types';

function state(overrides: Partial<RunUiState> = {}): RunUiState {
  return { ...INITIAL_RUN_UI, ...overrides };
}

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

describe('question answering and submission proof short-circuits', () => {
  it('keeps the pending question when an answer arrives for a different interaction', () => {
    const current = state({
      questions: {
        inst1: {
          callId: 'c1',
          interactionId: 'int-real',
          toolCallInstanceId: 'inst1',
          question: 'Which?',
          options: ['red'],
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });
    const afterWrong = applyRunEvent(current, {
      type: 'question_answered',
      toolCallInstanceId: 'inst1',
      interactionId: 'int-other',
      callId: 'c1',
      answer: 'red',
    });
    expect(afterWrong.questions.inst1?.interactionId).toBe('int-real');
    const afterRight = applyRunEvent(current, {
      type: 'question_answered',
      toolCallInstanceId: 'inst1',
      interactionId: 'int-real',
      callId: 'c1',
      answer: 'red',
    });
    expect(afterRight.questions.inst1).toBeUndefined();
  });

  it('counts a started or completed submission as persisted without inspecting messages', () => {
    expect(submissionPersisted(true, false, null, 0, 'anything')).toBe(true);
    expect(submissionPersisted(false, true, null, 0, 'anything')).toBe(true);
    expect(submissionPersisted(false, false, null, 0, 'anything')).toBe(false);
  });
});

describe('blank text_delta short-circuits', () => {
  it('applyRunEvent returns the same state for a blank text_delta', () => {
    const before = state({ messages: [assistant('a1', 'hi')] });
    expect(applyRunEvent(before, { type: 'text_delta', messageId: 'a1', delta: '' })).toBe(before);
    const appended = applyRunEvent(before, { type: 'text_delta', messageId: 'a1', delta: '!' });
    expect(appended).not.toBe(before);
    expect(appended.messages[0]!.content).toBe('hi!');
  });

  it('applyStreamEvent withholds blank deltas without calling setUi', () => {
    const intake = createStreamIntakeState();
    let calls = 0;
    applyStreamEvent(
      { type: 'text_delta', messageId: 'a1', delta: 'raw withheld text' },
      emptyRunProofMaps(),
      's1',
      () => {
        calls += 1;
      },
      () => undefined,
      intake,
    );
    expect(calls).toBe(0);
    expect(intake.buffers.get('a1')).toBe('raw withheld text');
  });

  it('applyStreamEvent still materializes content at assistant_end', () => {
    const intake = createStreamIntakeState();
    let current = state({ messages: [assistant('a1')] });
    const setUi = (updater: (previous: RunUiState) => RunUiState) => {
      current = updater(current);
    };
    applyStreamEvent(
      { type: 'text_delta', messageId: 'a1', delta: 'hello ' },
      emptyRunProofMaps(),
      's1',
      setUi,
      () => undefined,
      intake,
    );
    applyStreamEvent(
      { type: 'assistant_end', messageId: 'a1', content: 'hello from the end', toolCalls: [] },
      emptyRunProofMaps(),
      's1',
      setUi,
      () => undefined,
      intake,
    );
    expect(current.messages[0]!.content).toBe('hello from the end');
    expect(intake.buffers.size).toBe(0);
  });
});
