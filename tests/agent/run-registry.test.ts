import { describe, expect, it } from 'vitest';
import { RunRegistry } from '@/lib/agent/run-registry';
import type { ApprovalRequest, QuestionRequest, ToolName } from '@/lib/types';

const approval = (callId: string, tool: ToolName = 'bash'): ApprovalRequest => ({
  callId,
  tool,
  args: { command: 'ls' },
  reason: 'shell command',
  createdAt: new Date().toISOString(),
});

const question = (callId: string): QuestionRequest => ({
  callId,
  question: 'Which colour?',
  options: ['red'],
  createdAt: new Date().toISOString(),
});

describe('RunRegistry', () => {
  it('tracks active runs and refuses concurrent starts', () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    expect(registry.isRunning('s1')).toBe(true);
    expect(() => registry.start('s1', 'r2')).toThrow(/already active/);
    registry.finish('s1', 'completed');
    expect(registry.isRunning('s1')).toBe(false);
    expect(registry.start('s1', 'r3')).toBeDefined();
  });

  it('resolves approvals with allow and always-allow', async () => {
    const registry = new RunRegistry();
    const run = registry.start('s1', 'r1');
    const promise = registry.requestApproval('s1', approval('c1'), new AbortController().signal);
    expect(registry.resolveApproval('c1', 'allow')).toBe(true);
    await expect(promise).resolves.toEqual({ decision: 'allow' });

    const second = registry.requestApproval(
      's1',
      approval('c2', 'edit_file'),
      new AbortController().signal,
    );
    registry.resolveApproval('c2', 'allow', true);
    await expect(second).resolves.toEqual({ decision: 'allow' });
    expect(run.allowedTools.has('edit_file')).toBe(true);
  });

  it('resolves deny decisions and unknown calls', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const promise = registry.requestApproval('s1', approval('c1'), new AbortController().signal);
    expect(registry.resolveApproval('c1', 'deny')).toBe(true);
    await expect(promise).resolves.toEqual({ decision: 'deny' });
    expect(registry.resolveApproval('missing', 'allow')).toBe(false);
  });

  it('denies pending approvals when the run aborts or finishes', async () => {
    const registry = new RunRegistry();
    const run = registry.start('s1', 'r1');
    const pending = registry.requestApproval('s1', approval('c1'), run.controller.signal);
    registry.abort('s1');
    await expect(pending).resolves.toEqual({ decision: 'deny' });
    expect(registry.abort('s1')).toBe(false);

    registry.finish('s1', 'aborted');
    const run2 = registry.start('s2', 'r2');
    const pending2 = registry.requestApproval('s2', approval('c2'), run2.controller.signal);
    registry.finish('s2', 'error');
    await expect(pending2).resolves.toEqual({ decision: 'deny' });
  });

  it('delivers answers to pending questions', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const promise = registry.requestQuestion('s1', question('q1'), new AbortController().signal);
    expect(registry.answerQuestion('q1', 'red')).toBe(true);
    await expect(promise).resolves.toBe('red');
    expect(registry.answerQuestion('missing', 'blue')).toBe(false);
  });

  it('expires approvals and questions after the timeout', async () => {
    const registry = new RunRegistry({ approvalTimeoutMs: 50, questionTimeoutMs: 40 });
    registry.start('s1', 'r1');
    const approvalPromise = registry.requestApproval(
      's1',
      approval('c1'),
      new AbortController().signal,
    );
    const questionPromise = registry.requestQuestion(
      's1',
      question('q1'),
      new AbortController().signal,
    );
    await expect(approvalPromise).resolves.toEqual({ decision: 'deny' });
    await expect(questionPromise).resolves.toBe('');
  });

  it('rejects requests for sessions that are not running', async () => {
    const registry = new RunRegistry();
    await expect(
      registry.requestApproval('ghost', approval('c1'), new AbortController().signal),
    ).resolves.toEqual({ decision: 'deny' });
    await expect(
      registry.requestQuestion('ghost', question('q1'), new AbortController().signal),
    ).resolves.toBe('');
  });

  it('handles finished runs, pre-aborted signals and unknown ids', async () => {
    const registry = new RunRegistry();
    expect(registry.get('ghost')).toBeUndefined();
    expect(registry.finish('ghost', 'error')).toEqual([]);

    registry.start('s1', 'r1');
    expect(registry.get('s1')?.runId).toBe('r1');
    registry.finish('s1', 'completed');
    expect(registry.isRunning('s1')).toBe(false);
    await expect(
      registry.requestApproval('s1', approval('c1'), new AbortController().signal),
    ).resolves.toEqual({ decision: 'deny' });

    registry.start('s2', 'r2');
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      registry.requestApproval('s2', approval('c2'), preAborted.signal),
    ).resolves.toEqual({ decision: 'deny' });
    await expect(registry.requestQuestion('s2', question('q2'), preAborted.signal)).resolves.toBe(
      '',
    );
  });

  it('lists pending interactions without exposing resolvers', () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    void registry.requestApproval('s1', approval('c1'), new AbortController().signal);
    void registry.requestQuestion('s1', question('q1'), new AbortController().signal);
    void registry.requestApproval('s1', approval('c2', 'edit_file'), new AbortController().signal);
    void registry.requestQuestion('s1', question('q2'), new AbortController().signal);
    const pending = registry.listPending('s1');
    expect(pending.approvals.map((item) => item.callId)).toEqual(['c1', 'c2']);
    expect(pending.approvals[1]).toMatchObject({ tool: 'edit_file' });
    expect(pending.questions.map((item) => item.callId)).toEqual(['q1', 'q2']);
    expect(JSON.stringify(pending)).not.toContain('resolve');
    registry.finish('s1', 'completed');
    expect(registry.listPending('s1').approvals).toHaveLength(0);
  });

  it('keeps ruleArgs server-only: pending lists strip it, peeks return it', () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    void registry.requestApproval(
      's1',
      { ...approval('c1'), ruleArgs: { command: 'hunter2secretvalue99 deploy' } },
      new AbortController().signal,
    );
    const pending = registry.listPending('s1');
    expect(JSON.stringify(pending)).not.toContain('hunter2secretvalue99');
    expect(pending.approvals[0]).not.toHaveProperty('ruleArgs');
    expect(registry.getPendingApproval('c1')?.ruleArgs).toEqual({
      command: 'hunter2secretvalue99 deploy',
    });
    registry.finish('s1', 'completed');
  });

  it('redacts pending args and reason at response time with current secrets', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const secret = 'pendingsecretvalue99';
    const promise = registry.requestApproval(
      's1',
      {
        ...approval('c1'),
        args: { command: `deploy ${secret}` },
        reason: `needs approval for ${secret}`,
      },
      new AbortController().signal,
    );
    const pending = registry.listPending('s1', [secret]);
    expect(JSON.stringify(pending.approvals[0]!.args)).not.toContain(secret);
    expect(pending.approvals[0]!.reason).not.toContain(secret);
    expect(registry.resolveApproval('c1', 'allow')).toBe(true);
    await expect(promise).resolves.toEqual({ decision: 'allow' });
  });

  it('peeks at pending approvals without resolving them', () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    void registry.requestApproval('s1', approval('c1'), new AbortController().signal);
    expect(registry.getPendingApproval('c1')).toMatchObject({
      callId: 'c1',
      tool: 'bash',
      sessionId: 's1',
    });
    expect(registry.getPendingApproval('missing')).toBeNull();
  });
});

describe('approval comments and pending lookup', () => {
  it('delivers the comment with the decision', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const promise = registry.requestApproval('s1', approval('c9'), new AbortController().signal);
    expect(registry.resolveApproval('c9', 'deny', false, 'use the staging db')).toBe(true);
    await expect(promise).resolves.toEqual({ decision: 'deny', comment: 'use the staging db' });
  });

  it('lists nothing for sessions without an active run', () => {
    const registry = new RunRegistry();
    expect(registry.listPending('ghost')).toEqual({ approvals: [], questions: [] });
  });
});

describe('queued steering messages', () => {
  it('queues into running runs and drains in FIFO order', () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    expect(registry.queueUserMessage('s1', 'first')).toBe(true);
    expect(registry.queueUserMessage('s1', 'second')).toBe(true);
    expect(registry.drainQueuedMessages('s1')).toEqual(['first', 'second']);
    expect(registry.drainQueuedMessages('s1')).toEqual([]);
  });

  it('returns undelivered queued steering from finish so callers can persist it', () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    expect(registry.queueUserMessage('s1', 'late steer')).toBe(true);
    expect(registry.finish('s1', 'completed')).toEqual(['late steer']);
    // The entry is gone: nothing queued after finish can be captured.
    expect(registry.queueUserMessage('s1', 'too late')).toBe(false);
    expect(registry.finish('s1', 'completed')).toEqual([]);
  });

  it('resolves a pending question with an empty answer when the signal aborts', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const controller = new AbortController();
    const promise = registry.requestQuestion('s1', question('q1'), controller.signal);
    controller.abort();
    await expect(promise).resolves.toBe('');
    registry.finish('s1', 'completed');
  });

  it('refuses steering into an aborted run that is still unwinding', () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    expect(registry.abort('s1', 'r1')).toBe(true);
    // The entry still exists until finish, but its loop will not turn again.
    expect(registry.queueUserMessage('s1', 'too late')).toBe(false);
    expect(registry.finish('s1', 'aborted')).toEqual([]);
  });

  it('refuses queues and drains for sessions without an active run', () => {
    const registry = new RunRegistry();
    expect(registry.queueUserMessage('ghost', 'hi')).toBe(false);
    expect(registry.drainQueuedMessages('ghost')).toEqual([]);
    registry.start('s1', 'r1');
    registry.finish('s1', 'completed');
    expect(registry.queueUserMessage('s1', 'hi')).toBe(false);
  });
});
