import { describe, expect, it } from 'vitest';
import { RunRegistry } from '@/lib/agent/run-registry';
import type { ApprovalRequest, QuestionRequest, ToolName } from '@/lib/types';

const approval = (callId: string, tool: ToolName = 'bash'): ApprovalRequest => ({
  callId,
  interactionId: `int-${callId}`,
  toolCallInstanceId: `inst-${callId}`,
  tool,
  args: { command: 'ls' },
  reason: 'shell command',
  createdAt: new Date().toISOString(),
});

const question = (callId: string): QuestionRequest => ({
  callId,
  interactionId: `int-${callId}`,
  toolCallInstanceId: `inst-${callId}`,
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
    expect(registry.resolveApproval('s1', 'c1', 'int-c1', 'allow')).toBe(true);
    await expect(promise).resolves.toEqual({ decision: 'allow' });

    const second = registry.requestApproval(
      's1',
      approval('c2', 'web_search'),
      new AbortController().signal,
    );
    registry.resolveApproval('s1', 'c2', 'int-c2', 'allow', true);
    await expect(second).resolves.toEqual({ decision: 'allow' });
    // Tools with no scoped specifier still remember the bare tool.
    expect(run.allowedTools.has('web_search')).toBe(true);

    // A scoped tool whose proposal failed must not widen to the bare tool.
    const third = registry.requestApproval(
      's1',
      approval('c3', 'edit_file'),
      new AbortController().signal,
    );
    registry.resolveApproval('s1', 'c3', 'int-c3', 'allow', true);
    await expect(third).resolves.toEqual({ decision: 'allow' });
    expect(run.allowedTools.has('edit_file')).toBe(false);
  });

  it('resolves deny decisions and unknown calls', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const promise = registry.requestApproval('s1', approval('c1'), new AbortController().signal);
    expect(registry.resolveApproval('s1', 'c1', 'int-c1', 'deny')).toBe(true);
    await expect(promise).resolves.toEqual({ decision: 'deny' });
    expect(registry.resolveApproval('s1', 'missing', 'int-missing', 'allow')).toBe(false);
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
    expect(registry.answerQuestion('s1', 'q1', 'int-q1', 'red')).toBe('resolved');
    await expect(promise).resolves.toBe('red');
    expect(registry.answerQuestion('s1', 'missing', 'int-missing', 'blue')).toBe('not-found');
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

  it('lists pending interactions without exposing resolvers', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const pending: Promise<unknown>[] = [
      registry.requestApproval('s1', approval('c1'), new AbortController().signal),
      registry.requestQuestion('s1', question('q1'), new AbortController().signal),
      registry.requestApproval('s1', approval('c2', 'edit_file'), new AbortController().signal),
      registry.requestQuestion('s1', question('q2'), new AbortController().signal),
    ];
    try {
      const listed = registry.listPending('s1');
      expect(listed.approvals.map((item) => item.callId)).toEqual(['c1', 'c2']);
      expect(listed.approvals[1]).toMatchObject({ tool: 'edit_file' });
      expect(listed.questions.map((item) => item.callId)).toEqual(['q1', 'q2']);
      expect(JSON.stringify(listed)).not.toContain('resolve');
      registry.finish('s1', 'completed');
      expect(registry.listPending('s1').approvals).toHaveLength(0);
    } finally {
      // finish() settles the pending interactions; settle every promise so
      // no request or timer leaks even when an assertion above throws.
      registry.finish('s1', 'completed');
      await Promise.allSettled(pending);
    }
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
    expect(registry.getPendingApproval('s1', 'c1', 'int-c1')?.ruleArgs).toEqual({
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
    expect(registry.resolveApproval('s1', 'c1', 'int-c1', 'allow')).toBe(true);
    await expect(promise).resolves.toEqual({ decision: 'allow' });
  });

  it('peeks at pending approvals without resolving them', () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    void registry.requestApproval('s1', approval('c1'), new AbortController().signal);
    expect(registry.getPendingApproval('s1', 'c1', 'int-c1')).toMatchObject({
      callId: 'c1',
      interactionId: 'int-c1',
      toolCallInstanceId: 'inst-c1',
      tool: 'bash',
      sessionId: 's1',
    });
    expect(registry.getPendingApproval('s1', 'missing', 'int-missing')).toBeNull();
  });
});

describe('approval comments and pending lookup', () => {
  it('delivers the comment with the decision', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const promise = registry.requestApproval('s1', approval('c9'), new AbortController().signal);
    expect(
      registry.resolveApproval('s1', 'c9', 'int-c9', 'deny', false, 'use the staging db'),
    ).toBe(true);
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

describe('question option ids and scoped answers', () => {
  const signal = () => new AbortController().signal;

  function pendingWith(
    registry: RunRegistry,
    sessionId: string,
    request: QuestionRequest,
    displayOptions?: string[],
  ): Promise<string> {
    return registry.requestQuestion(sessionId, request, signal(), displayOptions);
  }

  it('redacts pending questions at listing while preserving ids and stored state', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const secret = 'pendingquestionsecret1';
    const promise = pendingWith(
      registry,
      's1',
      {
        callId: 'q1',
        interactionId: 'int-q1',
        toolCallInstanceId: 'inst-q1',
        question: `which ${secret}?`,
        options: [`opt ${secret}`, 'plain'],
        optionIds: ['oid-1', 'oid-2'],
        createdAt: new Date().toISOString(),
      },
      [`opt [redacted]`, 'plain'],
    );
    const pending = registry.listPending('s1', [secret]);
    expect(pending.questions[0]!.question).not.toContain(secret);
    expect(pending.questions[0]!.options?.[0]).not.toContain(secret);
    expect(pending.questions[0]!.options?.[1]).toBe('plain');
    expect(pending.questions[0]!.optionIds).toEqual(['oid-1', 'oid-2']);
    expect(pending.questions[0]).not.toHaveProperty('displayOptions');
    // Stored state is untouched: answering by id still resolves the raw option.
    expect(registry.answerQuestion('s1', 'q1', 'int-q1', 'ignored', 'oid-1')).toBe('resolved');
    await expect(promise).resolves.toBe(`opt ${secret}`);
  });

  it('resolves colliding redacted labels distinctly by option id regardless of length', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const first = 'alpha-secret-value-111';
    const second = 'beta-secret-value-222';
    const promise = pendingWith(
      registry,
      's1',
      {
        callId: 'q1',
        interactionId: 'int-q1',
        toolCallInstanceId: 'inst-q1',
        question: 'pick',
        options: [`key=${first}`, `key=${second}`],
        optionIds: ['oid-first', 'oid-second'],
        createdAt: new Date().toISOString(),
      },
      ['key=[redacted]', 'key=[redacted]'],
    );
    // The submitted label exceeds the literal limit, but the id decides.
    expect(registry.answerQuestion('s1', 'q1', 'int-q1', 'x'.repeat(9_000), 'oid-second')).toBe(
      'resolved',
    );
    await expect(promise).resolves.toBe(`key=${second}`);
  });

  it('falls back to the literal answer for malformed or unknown ids', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const malformed: unknown[] = ['', 42, {}, 'x'.repeat(200), 'unknown-id'];
    for (const [index, optionId] of malformed.entries()) {
      const callId = `q-${index}`;
      const promise = pendingWith(registry, 's1', {
        ...question(callId),
        options: ['raw-secret-option'],
        optionIds: ['oid-real'],
      });
      expect(
        registry.answerQuestion('s1', callId, `int-${callId}`, 'literal answer', optionId),
      ).toBe('resolved');
      await expect(promise).resolves.toBe('literal answer');
    }
  });

  it('resolves the literal redacted label for old clients, never the raw secret', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const secret = 'oldtabsecretvalue99';
    const promise = pendingWith(registry, 's1', {
      callId: 'q1',
      interactionId: 'int-q1',
      toolCallInstanceId: 'inst-q1',
      question: 'pick',
      options: [`code ${secret}`],
      optionIds: ['oid-1'],
      createdAt: new Date().toISOString(),
    });
    const redactedLabel = 'code [redacted]';
    expect(registry.answerQuestion('s1', 'q1', 'int-q1', redactedLabel)).toBe('resolved');
    await expect(promise).resolves.toBe(redactedLabel);
  });

  it('rejects over-long literals that are not display labels and keeps the question pending', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const promise = pendingWith(registry, 's1', question('q1'));
    expect(registry.answerQuestion('s1', 'q1', 'int-q1', 'x'.repeat(8_001))).toBe(
      'answer-too-long',
    );
    expect(registry.listPending('s1').questions).toHaveLength(1);
    expect(registry.answerQuestion('s1', 'q1', 'int-q1', 'short enough')).toBe('resolved');
    await expect(promise).resolves.toBe('short enough');
  });

  it('recovers expanded display labels through captured and current-secret labels', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const secret = 'abc123';
    const rawOption = Array.from({ length: 800 }, () => secret).join(' ');
    const expanded = rawOption.split(secret).join('[redacted]');
    expect(expanded.length).toBeGreaterThan(8_000);

    // Captured-label recovery needs no current secrets.
    const captured = pendingWith(
      registry,
      's1',
      {
        callId: 'q-captured',
        interactionId: 'int-q-captured',
        toolCallInstanceId: 'inst-q-captured',
        question: 'pick',
        options: [rawOption],
        optionIds: ['oid-1'],
        createdAt: new Date().toISOString(),
      },
      [expanded],
    );
    expect(registry.answerQuestion('s1', 'q-captured', 'int-q-captured', expanded)).toBe(
      'resolved',
    );
    await expect(captured).resolves.toBe(expanded);

    // Current-secrets recovery covers labels without a captured copy.
    const current = pendingWith(registry, 's1', {
      callId: 'q-current',
      interactionId: 'int-q-current',
      toolCallInstanceId: 'inst-q-current',
      question: 'pick',
      options: [rawOption],
      optionIds: ['oid-1'],
      createdAt: new Date().toISOString(),
    });
    expect(
      registry.answerQuestion('s1', 'q-current', 'int-q-current', expanded, undefined, [secret]),
    ).toBe('resolved');
    await expect(current).resolves.toBe(expanded);

    // Whitespace-padded submissions still match on trimmed equality.
    const padded = pendingWith(
      registry,
      's1',
      {
        callId: 'q-padded',
        interactionId: 'int-q-padded',
        toolCallInstanceId: 'inst-q-padded',
        question: 'pick',
        options: [rawOption],
        optionIds: ['oid-1'],
        createdAt: new Date().toISOString(),
      },
      [expanded],
    );
    const submitted = `  ${expanded}  `;
    expect(registry.answerQuestion('s1', 'q-padded', 'int-q-padded', submitted)).toBe('resolved');
    await expect(padded).resolves.toBe(submitted);
  });

  it('recovers labels issued by a listing after secrets rotate again', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const secret = 'abc123';
    const rawOption = Array.from({ length: 800 }, () => secret).join(' ');
    const promise = pendingWith(
      registry,
      's1',
      {
        callId: 'q-rehydrated',
        interactionId: 'int-q-rehydrated',
        toolCallInstanceId: 'inst-q-rehydrated',
        question: 'pick',
        options: [rawOption],
        optionIds: ['oid-1'],
        createdAt: new Date().toISOString(),
      },
      [rawOption],
    );
    const issued = registry.listPending('s1', [secret]).questions[0]!.options![0]!;
    expect(issued.length).toBeGreaterThan(8_000);
    // A repeat listing issues the same label without duplicating retention.
    expect(registry.listPending('s1', [secret]).questions[0]!.options![0]).toBe(issued);
    expect(registry.listPending('s1', [secret]).questions[0]).not.toHaveProperty('issuedLabels');
    // After rotation the label matches neither captured nor current labels.
    expect(
      registry.answerQuestion('s1', 'q-rehydrated', 'int-q-rehydrated', issued, undefined, []),
    ).toBe('resolved');
    await expect(promise).resolves.toBe(issued);
  });

  it('binds answers to the addressed session when call ids collide across runs', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    registry.start('s2', 'r2');
    const first = pendingWith(registry, 's1', {
      callId: 'shared',
      interactionId: 'int-s1-shared',
      toolCallInstanceId: 'inst-shared',
      question: 'one',
      options: ['first-raw'],
      optionIds: ['oid-first'],
      createdAt: new Date().toISOString(),
    });
    const second = pendingWith(registry, 's2', {
      callId: 'shared',
      interactionId: 'int-s2-shared',
      toolCallInstanceId: 'inst-shared',
      question: 'two',
      options: ['second-raw'],
      optionIds: ['oid-second'],
      createdAt: new Date().toISOString(),
    });
    // A mismatched session resolves nothing and leaves both pendings intact.
    expect(registry.answerQuestion('ghost', 'shared', 'int-s2-shared', 'nope', 'oid-second')).toBe(
      'not-found',
    );
    expect(registry.listPending('s1').questions).toHaveLength(1);
    expect(registry.listPending('s2').questions).toHaveLength(1);
    // Scoped by session and id resolves only the addressed question.
    expect(registry.answerQuestion('s2', 'shared', 'int-s2-shared', 'label', 'oid-second')).toBe(
      'resolved',
    );
    await expect(second).resolves.toBe('second-raw');
    expect(registry.listPending('s1').questions).toHaveLength(1);
    // Scoped free text resolves the addressed session too.
    expect(registry.answerQuestion('s1', 'shared', 'int-s1-shared', 'free text')).toBe('resolved');
    await expect(first).resolves.toBe('free text');
  });

  it('never falls back to a global scan: wrong session or interaction resolves nothing', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    registry.start('s2', 'r2');
    const first = pendingWith(registry, 's1', question('shared'));
    const second = pendingWith(registry, 's2', question('shared'));
    expect(registry.answerQuestion('s2', 'shared', 'int-wrong', 'nope')).toBe('not-found');
    expect(registry.answerQuestion('ghost', 'shared', 'int-shared', 'nope')).toBe('not-found');
    expect(registry.answerQuestion('s1', 'shared', 'int-shared', 'scoped')).toBe('resolved');
    await expect(first).resolves.toBe('scoped');
    expect(registry.listPending('s2').questions).toHaveLength(1);
    registry.finish('s2', 'completed');
    await expect(second).resolves.toBe('');
  });
});

describe('RunRegistry workspace use and stale finishes', () => {
  it('reports a workspace in use only for other running sessions', () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1', '/tmp/forge-ws-shared');
    expect(registry.isWorkspaceInUse('/tmp/forge-ws-shared')).toBe(true);
    expect(registry.isWorkspaceInUse('/tmp/forge-ws-shared', 's1')).toBe(false);
    expect(registry.isWorkspaceInUse('/tmp/forge-ws-other')).toBe(false);
    registry.finish('s1', 'completed');
    expect(registry.isWorkspaceInUse('/tmp/forge-ws-shared')).toBe(false);
  });

  it('keeps a replaced question pending when the superseded attempt aborts', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const first = new AbortController();
    const second = new AbortController();
    const firstPromise = registry.requestQuestion('s1', question('q1'), first.signal);
    const secondPromise = registry.requestQuestion(
      's1',
      { ...question('q2'), interactionId: 'int-q1' },
      second.signal,
    );
    first.abort();
    await expect(firstPromise).resolves.toBe('');
    // The newer pending question sharing the interaction id survived the
    // superseded attempt's cleanup and can still be answered.
    expect(registry.answerQuestion('s1', 'q2', 'int-q1', 'blue')).toBe('resolved');
    await expect(secondPromise).resolves.toBe('blue');
    registry.finish('s1', 'completed');
  });

  it('keeps a replaced approval pending when the superseded attempt aborts', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const first = new AbortController();
    const second = new AbortController();
    const firstPromise = registry.requestApproval('s1', approval('c1'), first.signal);
    const secondPromise = registry.requestApproval(
      's1',
      { ...approval('c2'), interactionId: 'int-c1' },
      second.signal,
    );
    first.abort();
    await expect(firstPromise).resolves.toEqual({ decision: 'deny' });
    expect(registry.resolveApproval('s1', 'c2', 'int-c1', 'allow')).toBe(true);
    await expect(secondPromise).resolves.toEqual({ decision: 'allow' });
    registry.finish('s1', 'completed');
  });

  it('rejects an over-long literal answer to a question without options', async () => {
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const promise = registry.requestQuestion(
      's1',
      { ...question('q1'), options: undefined },
      new AbortController().signal,
    );
    expect(registry.answerQuestion('s1', 'q1', 'int-q1', 'x'.repeat(8_001))).toBe(
      'answer-too-long',
    );
    expect(registry.answerQuestion('s1', 'q1', 'int-q1', 'short')).toBe('resolved');
    await expect(promise).resolves.toBe('short');
    registry.finish('s1', 'completed');
  });
});

describe('run interaction callbacks', () => {
  it('defaults the question instance id to the call id', async () => {
    const { createRunInteractionCallbacks } = await import('@/lib/agent/run-interactions');
    const registry = new RunRegistry();
    registry.start('s1', 'r1');
    const callbacks = createRunInteractionCallbacks({
      registry,
      sessionId: 's1',
      signal: new AbortController().signal,
    });
    const promise = callbacks.askUser(
      'Which?',
      ['red'],
      'call-9',
      undefined,
      undefined,
      'int-9',
      undefined,
    );
    const pending = registry.listPending('s1').questions[0]!;
    expect(pending.toolCallInstanceId).toBe('call-9');
    expect(registry.answerQuestion('s1', 'call-9', 'int-9', 'red')).toBe('resolved');
    await expect(promise).resolves.toBe('red');
    registry.finish('s1', 'completed');
  });
});
