import { describe, expect, it } from 'vitest';
import {
  INITIAL_RUN_UI,
  applyRunEvent,
  submissionPersisted,
  type RunUiState,
} from '@/lib/client/run-events';

function state(overrides: Partial<RunUiState> = {}): RunUiState {
  return { ...INITIAL_RUN_UI, ...overrides };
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
