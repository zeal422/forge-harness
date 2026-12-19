import { describe, expect, it } from 'vitest';
import { INITIAL_RUN_UI, applyRunEvent } from '@/lib/client/run-events';
import type { AgentEvent } from '@/lib/agent/types';

describe('question option ids in run events', () => {
  it('copies optionIds into the stored question and clears them when answered', () => {
    const withIds: AgentEvent = {
      type: 'question',
      callId: 'q1',
      question: 'Pick',
      options: ['[redacted]', '[redacted]'],
      optionIds: ['oid-1', 'oid-2'],
    };
    const asked = applyRunEvent(INITIAL_RUN_UI, withIds);
    expect(asked.questions.q1?.optionIds).toEqual(['oid-1', 'oid-2']);
    expect(asked.questions.q1?.options).toEqual(['[redacted]', '[redacted]']);

    const answered = applyRunEvent(asked, { type: 'question_answered', callId: 'q1', answer: 'x' });
    expect(answered.questions.q1).toBeUndefined();
  });

  it('stores questions without optionIds for compatibility', () => {
    const asked = applyRunEvent(INITIAL_RUN_UI, {
      type: 'question',
      callId: 'q2',
      question: 'Pick',
      options: ['red', 'blue'],
    });
    expect(asked.questions.q2?.options).toEqual(['red', 'blue']);
    expect(asked.questions.q2?.optionIds).toBeUndefined();
  });
});
