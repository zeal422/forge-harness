import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { POST as answerQuestionRoute } from '@/app/api/questions/route';
import { getRunRegistry } from '@/lib/agent/run-registry';
import { resetStoreForTests } from '@/lib/db';

function post(body: Record<string, unknown>): Request {
  return new Request('http://localhost/api/questions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  resetStoreForTests();
});

afterEach(() => {
  resetStoreForTests();
});

describe('question session and interaction scoping', () => {
  it('resolves only the matching (sessionId, callId, interactionId) triple', async () => {
    const registry = getRunRegistry();
    registry.start('qa', 'ra');
    registry.start('qb', 'rb');
    try {
      const promiseA = registry.requestQuestion(
        'qa',
        {
          callId: 'shared',
          interactionId: 'int-qa',
          toolCallInstanceId: 'inst-qa',
          question: 'one?',
          options: ['first-raw'],
          optionIds: ['oid-first'],
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      const promiseB = registry.requestQuestion(
        'qb',
        {
          callId: 'shared',
          interactionId: 'int-qb',
          toolCallInstanceId: 'inst-qb',
          question: 'two?',
          options: ['second-raw'],
          optionIds: ['oid-second'],
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      const wrongSession = await answerQuestionRoute(
        post({
          sessionId: 'qb',
          callId: 'shared',
          interactionId: 'int-qa',
          answer: 'label',
          optionId: 'oid-first',
        }),
      );
      expect(wrongSession.status).toBe(404);
      await expect(wrongSession.json()).resolves.toMatchObject({
        code: 'interaction-not-found',
      });
      const wrongInteraction = await answerQuestionRoute(
        post({
          sessionId: 'qa',
          callId: 'shared',
          interactionId: 'int-nope',
          answer: 'label',
          optionId: 'oid-first',
        }),
      );
      expect(wrongInteraction.status).toBe(404);
      expect(registry.listPending('qa').questions).toHaveLength(1);
      expect(registry.listPending('qb').questions).toHaveLength(1);
      const wrongCall = await answerQuestionRoute(
        post({
          sessionId: 'qa',
          callId: 'other',
          interactionId: 'int-qa',
          answer: 'label',
          optionId: 'oid-first',
        }),
      );
      expect(wrongCall.status).toBe(404);
      await expect(wrongCall.json()).resolves.toMatchObject({
        code: 'interaction-not-found',
      });
      expect(registry.listPending('qa').questions).toHaveLength(1);
      expect(registry.listPending('qb').questions).toHaveLength(1);
      const ok = await answerQuestionRoute(
        post({
          sessionId: 'qa',
          callId: 'shared',
          interactionId: 'int-qa',
          answer: 'label',
          optionId: 'oid-first',
        }),
      );
      expect(ok.status).toBe(200);
      await expect(promiseA).resolves.toBe('first-raw');
      expect(registry.listPending('qb').questions).toHaveLength(1);
      void promiseB;
    } finally {
      registry.finish('qa', 'completed');
      registry.finish('qb', 'completed');
    }
  });

  it('answers 400 for missing or empty identity fields without resolving', async () => {
    const registry = getRunRegistry();
    registry.start('s1', 'r1');
    try {
      void registry.requestQuestion(
        's1',
        {
          callId: 'q1',
          interactionId: 'int-q1',
          toolCallInstanceId: 'inst-q1',
          question: 'pick?',
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      for (const body of [
        { callId: 'q1', interactionId: 'int-q1', answer: 'x' },
        { sessionId: 's1', interactionId: 'int-q1', answer: 'x' },
        { sessionId: 's1', callId: 'q1', answer: 'x' },
        { sessionId: '', callId: 'q1', interactionId: 'int-q1', answer: 'x' },
        { sessionId: 's1', callId: 'q1', interactionId: '', answer: 'x' },
      ]) {
        const res = await answerQuestionRoute(post(body));
        expect(res.status).toBe(400);
      }
      expect(registry.listPending('s1').questions).toHaveLength(1);
    } finally {
      registry.finish('s1', 'completed');
    }
  });
});
