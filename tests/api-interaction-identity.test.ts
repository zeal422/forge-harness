import { describe, expect, it } from 'vitest';
import { POST as resolveApproval } from '@/app/api/approvals/route';
import { POST as answerQuestionRoute } from '@/app/api/questions/route';
import { RunRegistry } from '@/lib/agent/run-registry';
import type { ApprovalRequest, QuestionRequest } from '@/lib/types';

const approval = (callId: string, interactionId: string): ApprovalRequest => ({
  callId,
  interactionId,
  toolCallInstanceId: `inst-${interactionId}`,
  tool: 'bash',
  args: { command: 'ls' },
  reason: 'r',
  createdAt: new Date().toISOString(),
});

const question = (callId: string, interactionId: string): QuestionRequest => ({
  callId,
  interactionId,
  toolCallInstanceId: `inst-${interactionId}`,
  question: 'which?',
  createdAt: new Date().toISOString(),
});

function post(url: string, body: Record<string, unknown>): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('same-session reused callId interactions', () => {
  it('keeps two approvals with one callId independently pending and resolvable', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const first = registry.requestApproval(
      's1',
      approval('shared', 'int-1'),
      new AbortController().signal,
    );
    const second = registry.requestApproval(
      's1',
      approval('shared', 'int-2'),
      new AbortController().signal,
    );
    // Registration of the second completes neither.
    expect(registry.listPending('s1').approvals.map((item) => item.interactionId)).toEqual([
      'int-1',
      'int-2',
    ]);
    expect(registry.resolveApproval('s1', 'shared', 'int-wrong', 'allow')).toBe(false);
    expect(registry.resolveApproval('s1', 'shared', 'int-1', 'allow')).toBe(true);
    await expect(first).resolves.toEqual({ decision: 'allow' });
    expect(registry.listPending('s1').approvals.map((item) => item.interactionId)).toEqual([
      'int-2',
    ]);
    expect(registry.resolveApproval('s1', 'shared', 'int-2', 'deny')).toBe(true);
    await expect(second).resolves.toEqual({ decision: 'deny' });
    registry.finish('s1', 'completed');
  });

  it('keeps approval and question with one callId independent in both directions', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const approvalPromise = registry.requestApproval(
      's1',
      approval('shared', 'int-a'),
      new AbortController().signal,
    );
    const questionPromise = registry.requestQuestion(
      's1',
      question('shared', 'int-q'),
      new AbortController().signal,
    );
    expect(registry.listPending('s1').approvals).toHaveLength(1);
    expect(registry.listPending('s1').questions).toHaveLength(1);
    expect(registry.answerQuestion('s1', 'shared', 'int-q', 'blue')).toBe('resolved');
    await expect(questionPromise).resolves.toBe('blue');
    // The approval survives the question cleanup.
    expect(registry.listPending('s1').approvals).toHaveLength(1);
    expect(registry.resolveApproval('s1', 'shared', 'int-a', 'allow')).toBe(true);
    await expect(approvalPromise).resolves.toEqual({ decision: 'allow' });

    const questionFirst = registry.requestQuestion(
      's1',
      question('shared', 'int-q2'),
      new AbortController().signal,
    );
    const approvalSecond = registry.requestApproval(
      's1',
      approval('shared', 'int-a2'),
      new AbortController().signal,
    );
    expect(registry.resolveApproval('s1', 'shared', 'int-a2', 'deny')).toBe(true);
    await expect(approvalSecond).resolves.toEqual({ decision: 'deny' });
    expect(registry.listPending('s1').questions).toHaveLength(1);
    expect(registry.answerQuestion('s1', 'shared', 'int-q2', 'red')).toBe('resolved');
    await expect(questionFirst).resolves.toBe('red');
    registry.finish('s1', 'completed');
  });

  it('timeout cleanup removes only the timed-out interaction', async () => {
    const registry = new RunRegistry({ approvalTimeoutMs: 40, questionTimeoutMs: 40 });
    registry.start('s1', 'r1');
    const first = registry.requestApproval(
      's1',
      approval('shared', 'int-1'),
      new AbortController().signal,
    );
    // Register the second after a head start so its timeout lands later:
    // expiring the first must leave the second pending and resolvable.
    await new Promise((resolve) => setTimeout(resolve, 25));
    const second = registry.requestApproval(
      's1',
      approval('shared', 'int-2'),
      new AbortController().signal,
    );
    await expect(first).resolves.toEqual({ decision: 'deny' });
    expect(registry.listPending('s1').approvals.map((item) => item.interactionId)).toEqual([
      'int-2',
    ]);
    expect(registry.resolveApproval('s1', 'shared', 'int-2', 'allow')).toBe(true);
    await expect(second).resolves.toEqual({ decision: 'allow' });
    expect(registry.listPending('s1').approvals).toHaveLength(0);
    registry.finish('s1', 'completed');
  });

  it('route submissions with a stale interaction leave the newer pending intact', async () => {
    const { getRunRegistry } = await import('@/lib/agent/run-registry');
    const registry = getRunRegistry();
    registry.start('route-s1', 'rr1');
    try {
      const first = registry.requestApproval(
        'route-s1',
        approval('shared', 'int-old'),
        new AbortController().signal,
      );
      const second = registry.requestApproval(
        'route-s1',
        approval('shared', 'int-new'),
        new AbortController().signal,
      );
      const stale = await resolveApproval(
        post('http://localhost/api/approvals', {
          sessionId: 'route-s1',
          callId: 'shared',
          interactionId: 'int-gone',
          decision: 'allow',
        }),
      );
      expect(stale.status).toBe(404);
      await expect(stale.json()).resolves.toMatchObject({ code: 'interaction-not-found' });
      expect(registry.listPending('route-s1').approvals).toHaveLength(2);
      const ok = await resolveApproval(
        post('http://localhost/api/approvals', {
          sessionId: 'route-s1',
          callId: 'shared',
          interactionId: 'int-old',
          decision: 'allow',
        }),
      );
      expect(ok.status).toBe(200);
      await expect(first).resolves.toEqual({ decision: 'allow' });
      expect(registry.listPending('route-s1').approvals.map((item) => item.interactionId)).toEqual([
        'int-new',
      ]);
      const answered = await answerQuestionRoute(
        post('http://localhost/api/questions', {
          sessionId: 'route-s1',
          callId: 'shared',
          interactionId: 'int-new',
          answer: 'x',
        }),
      );
      // Cross-kind miss is still a miss: the approval stays pending.
      expect(answered.status).toBe(404);
      expect(registry.resolveApproval('route-s1', 'shared', 'int-new', 'deny')).toBe(true);
      await expect(second).resolves.toEqual({ decision: 'deny' });
    } finally {
      registry.finish('route-s1', 'completed');
    }
  });
});
