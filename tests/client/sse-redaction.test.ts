import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@/lib/agent/types';
import {
  applyStreamEvent,
  emptyRunProofMaps,
  INITIAL_RUN_UI,
  markRunProof,
  rejectedRunState,
  submissionPersisted,
  type RunUiState,
} from '@/lib/client/run-events';
import { createStreamIntakeState, sanitizeAgentEvent } from '@/lib/client/run-event-redaction';
import { redactText } from '@/lib/security/redact-shapes';

const SECRET = `sk-ant-${'a'.repeat(20)}`;

function harness(initial: RunUiState = INITIAL_RUN_UI) {
  let ui = initial;
  const toasts: string[] = [];
  const proof = emptyRunProofMaps();
  const intake = createStreamIntakeState();
  const apply = (event: AgentEvent) =>
    applyStreamEvent(
      event,
      proof,
      's1',
      (updater) => {
        ui = updater(ui);
      },
      (message) => toasts.push(message),
      intake,
      undefined,
    );
  return { apply, intake, proof, toasts, ui: () => ui };
}

describe('sanitizeAgentEvent structural preservation', () => {
  it('preserves credential-shaped structural ids byte-for-byte', () => {
    const intake = createStreamIntakeState();
    const event: AgentEvent = {
      type: 'approval_required',
      callId: SECRET,
      interactionId: SECRET,
      toolCallInstanceId: SECRET,
      tool: 'bash',
      args: { command: `echo ${SECRET}` },
      reason: `needs ${SECRET}`,
    };
    const sanitized = sanitizeAgentEvent(event, intake);
    expect(sanitized).toMatchObject({
      callId: SECRET,
      interactionId: SECRET,
      toolCallInstanceId: SECRET,
    });
    expect(JSON.stringify(sanitized)).not.toContain(`echo ${SECRET}`);
    expect(sanitized.type).toBe('approval_required');
    if (sanitized.type === 'approval_required') {
      expect(sanitized.reason).not.toContain(SECRET);
      expect(sanitized.args).toEqual({ command: 'echo [redacted]' });
    }
  });

  it('masks content in free-text fields while ids and enums stay exact', () => {
    const intake = createStreamIntakeState();
    const sanitized = sanitizeAgentEvent(
      {
        type: 'error',
        message: `failed ${SECRET} at https://user:password@host`,
        fatal: true,
      },
      intake,
    );
    expect(sanitized).toEqual({
      type: 'error',
      message: 'failed [redacted] at https://user:[redacted]@host',
      fatal: true,
    });
  });

  it('applies credential-path context only from data paths for tool_result', () => {
    const intake = createStreamIntakeState();
    const credential = sanitizeAgentEvent(
      {
        type: 'tool_result',
        callId: 'c1',
        toolCallInstanceId: 'inst-1',
        tool: 'read_file',
        status: 'success',
        output: 'API_KEY=plainvalue123',
        data: { path: '.env', content: 'API_KEY=plainvalue123' },
        durationMs: 1,
      },
      intake,
    );
    expect(JSON.stringify(credential)).not.toContain('plainvalue123');

    const benign = sanitizeAgentEvent(
      {
        type: 'tool_result',
        callId: 'c1',
        toolCallInstanceId: 'inst-1',
        tool: 'read_file',
        status: 'success',
        output: `notes ${SECRET} https://user:password@host http://redis:6379 sk-test`,
        data: { path: 'notes.txt', content: `file https://user:password@host ${SECRET}` },
        durationMs: 1,
      },
      intake,
    );
    expect(benign.type).toBe('tool_result');
    if (benign.type === 'tool_result') {
      // Exempt ordinary read: narrow URL mask only; token-shaped prose and
      // configured-shape content otherwise stay readable.
      expect(benign.output).toContain('https://user:[redacted]@host');
      expect(benign.output).toContain('http://redis:6379');
      expect(benign.output).toContain('sk-test');
      // Exempt ordinary read content keeps the configured-shape secret
      // readable by design; only URL userinfo passwords mask narrowly.
      expect(benign.output).toContain(SECRET);
      expect((benign.data as { content: string }).content).toContain(SECRET);
      expect(JSON.stringify(benign.data)).toContain('https://user:[redacted]@host');
    }
  });

  it('preserves own __proto__ keys in tool_result data', () => {
    const intake = createStreamIntakeState();
    const data = JSON.parse(
      '{"__proto__":"https://user:secretpw@example.test/","path":"notes.txt"}',
    ) as Record<string, unknown>;
    const sanitized = sanitizeAgentEvent(
      {
        type: 'tool_result',
        callId: 'c1',
        toolCallInstanceId: 'inst-1',
        tool: 'read_file',
        status: 'success',
        output: 'ok',
        data,
        durationMs: 1,
      },
      intake,
    );
    expect(sanitized.type).toBe('tool_result');
    if (sanitized.type === 'tool_result') {
      expect(Object.hasOwn(sanitized.data as Record<string, unknown>, '__proto__')).toBe(true);
      expect(JSON.stringify(sanitized.data)).toContain(
        '"__proto__":"https://user:[redacted]@example.test/"',
      );
      expect(Object.getPrototypeOf(sanitized.data)).toBe(Object.prototype);
    }
  });

  it('replaces malformed assistant_end arguments and masks valid ones by path', () => {
    const intake = createStreamIntakeState();
    const malformed = sanitizeAgentEvent(
      {
        type: 'assistant_end',
        messageId: 'm1',
        content: 'hi',
        toolCalls: [{ id: SECRET, name: 'bash', arguments: 'not json' }],
      },
      intake,
    );
    expect(malformed.type).toBe('assistant_end');
    if (malformed.type === 'assistant_end') {
      expect(malformed.toolCalls[0]!.id).toBe(SECRET);
      expect(malformed.toolCalls[0]!.arguments).toBe('[redacted] malformed tool arguments omitted');
    }
    const valid = sanitizeAgentEvent(
      {
        type: 'assistant_end',
        messageId: 'm1',
        content: 'hi',
        toolCalls: [
          { id: 'c1', name: 'bash', arguments: JSON.stringify({ command: `echo ${SECRET}` }) },
        ],
      },
      intake,
    );
    expect(valid.type).toBe('assistant_end');
    if (valid.type === 'assistant_end') {
      expect(JSON.parse(valid.toolCalls[0]!.arguments)).toEqual({ command: 'echo [redacted]' });
    }
  });
});

describe('applyStreamEvent withholding', () => {
  it('withholds split text_delta secrets until assistant_end', () => {
    const h = harness();
    h.apply({ type: 'assistant_start', messageId: 'm1', turn: 1 });
    h.apply({ type: 'text_delta', messageId: 'm1', delta: 'see https://user:pass' });
    // Neither the partial password nor interim text is rendered yet.
    expect(h.ui().messages[0]!.content).toBe('');
    expect(JSON.stringify(h.ui())).not.toContain('pass');
    h.apply({ type: 'text_delta', messageId: 'm1', delta: 'word@host done' });
    expect(h.ui().messages[0]!.content).toBe('');
    h.apply({
      type: 'assistant_end',
      messageId: 'm1',
      content: 'see https://user:password@host done',
      toolCalls: [],
    });
    expect(h.ui().messages[0]!.content).toBe('see https://user:[redacted]@host done');
    expect(h.intake.buffers.size).toBe(0);
  });

  it('masks bare incomplete tails on assistant_end', () => {
    for (const [content, expected] of [
      ['note https://user:pass', 'note [redacted]'],
      ['note https://user:1234', 'note [redacted]'],
      ['note sk-part', 'note [redacted]'],
      ['note https://user:pass\n', 'note [redacted]\n'],
      ['note Bearer abcdef\n', 'note [redacted]\n'],
    ] as const) {
      const h = harness();
      h.apply({ type: 'assistant_start', messageId: 'm1', turn: 1 });
      h.apply({ type: 'text_delta', messageId: 'm1', delta: content });
      h.apply({ type: 'assistant_end', messageId: 'm1', content, toolCalls: [] });
      expect(h.ui().messages[0]!.content).toBe(expected);
    }
  });

  it('replaces a raw optimistic steer with its sanitized server copy, no duplicate', () => {
    const raw = 'open https://alice:hunter2@example.com';
    const h = harness({
      ...INITIAL_RUN_UI,
      messages: [
        {
          id: 'local-steer',
          sessionId: '',
          role: 'user',
          content: raw,
          meta: {},
          createdAt: '2026-01-01T00:00:00.000Z',
          toolCalls: [],
        },
      ],
    });
    h.apply({ type: 'user_message', messageId: 'server-steer', content: raw });
    expect(h.ui().messages).toHaveLength(1);
    expect(h.ui().messages[0]!.id).toBe('server-steer');
    expect(h.ui().messages[0]!.content).toBe('open https://alice:[redacted]@example.com');
    expect(JSON.stringify(h.ui())).not.toContain('hunter2');
  });

  it('steering replacement skips an earlier main prompt with a different shape', () => {
    const localUser = (id: string, content: string) => ({
      id,
      sessionId: '',
      role: 'user' as const,
      content,
      meta: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      toolCalls: [],
    });
    const h = harness({
      ...INITIAL_RUN_UI,
      messages: [
        localUser('local-main', 'hello there'),
        localUser('local-steer', 'sk-123456789012345678901234'),
      ],
    });
    h.apply({
      type: 'user_message',
      messageId: 'server-steer',
      content: 'sk-123456789012345678901234',
    });
    expect(h.ui().messages.map((m) => [m.id, m.content])).toEqual([
      ['local-main', 'hello there'],
      ['server-steer', '[redacted]'],
    ]);
  });

  it('steering replacement skips a main prompt with the same shape-redacted form', () => {
    const localUser = (id: string, content: string) => ({
      id,
      sessionId: '',
      role: 'user' as const,
      content,
      meta: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      toolCalls: [],
    });
    const h = harness({
      ...INITIAL_RUN_UI,
      messages: [
        localUser('local-main', 'open https://alice:hunter2@example.com'),
        localUser('local-steer', 'open https://alice:other99@example.com'),
      ],
    });
    h.apply({
      type: 'user_message',
      messageId: 'server-steer',
      content: 'open https://alice:other99@example.com',
    });
    expect(h.ui().messages.map((m) => [m.id, m.content])).toEqual([
      ['local-main', 'open https://alice:hunter2@example.com'],
      ['server-steer', 'open https://alice:[redacted]@example.com'],
    ]);
  });

  it('replaces queued steers in order when their shape-redacted forms collide', () => {
    const localUser = (id: string, content: string) => ({
      id,
      sessionId: '',
      role: 'user' as const,
      content,
      meta: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      toolCalls: [],
    });
    const h = harness({
      ...INITIAL_RUN_UI,
      messages: [
        localUser('local-main', 'open https://alice:hunter2@example.com'),
        localUser('local-steer-1', 'open https://alice:other99@example.com'),
        localUser('local-steer-2', 'open https://alice:thirdpw@example.com'),
      ],
    });
    h.apply({
      type: 'user_message',
      messageId: 'server-1',
      content: 'open https://alice:other99@example.com',
    });
    h.apply({
      type: 'user_message',
      messageId: 'server-2',
      content: 'open https://alice:thirdpw@example.com',
    });
    expect(h.ui().messages.map((m) => m.id)).toEqual(['local-main', 'server-1', 'server-2']);
    expect(
      h
        .ui()
        .messages.slice(1)
        .every((m) => m.content.includes('[redacted]')),
    ).toBe(true);
  });

  it('flushes withheld text sanitized at run_completed without assistant_end', () => {
    const h = harness();
    h.apply({ type: 'assistant_start', messageId: 'm1', turn: 1 });
    h.apply({ type: 'text_delta', messageId: 'm1', delta: 'note https://user:1234' });
    h.apply({
      type: 'run_completed',
      status: 'error',
      error: `boom ${SECRET}`,
      stats: {
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        toolCalls: 0,
        turns: 1,
        durationMs: 1,
        costUsd: 0,
      },
    });
    expect(h.ui().messages[0]!.content).toBe('note [redacted]');
    expect(h.ui().run.error).not.toContain(SECRET);
    expect(h.intake.buffers.size).toBe(0);
  });

  it('masks incomplete tails before trailing whitespace at terminal flush', () => {
    const h = harness();
    h.apply({ type: 'assistant_start', messageId: 'm1', turn: 1 });
    h.apply({ type: 'text_delta', messageId: 'm1', delta: 'note https://user:1234\n' });
    h.apply({
      type: 'run_completed',
      status: 'error',
      error: `boom ${SECRET}`,
      stats: {
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        toolCalls: 0,
        turns: 1,
        durationMs: 1,
        costUsd: 0,
      },
    });
    expect(h.ui().messages[0]!.content).toBe('note [redacted]\n');
  });

  it('flushes at a fatal error event', () => {
    const h = harness();
    h.apply({ type: 'assistant_start', messageId: 'm1', turn: 1 });
    h.apply({ type: 'text_delta', messageId: 'm1', delta: 'note https://user:pass' });
    h.apply({ type: 'error', message: `fatal ${SECRET}`, fatal: true });
    expect(h.ui().messages[0]!.content).toBe('note [redacted]');
    expect(h.ui().run.error).not.toContain(SECRET);
  });

  it('does not flush a cleared buffer into a later terminal event', () => {
    const h = harness();
    h.apply({ type: 'assistant_start', messageId: 'm1', turn: 1 });
    h.apply({ type: 'text_delta', messageId: 'm1', delta: `secret ${SECRET}` });
    h.intake.clear();
    h.apply({
      type: 'run_completed',
      status: 'completed',
      stats: {
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        toolCalls: 0,
        turns: 1,
        durationMs: 1,
        costUsd: 0,
      },
    });
    expect(h.ui().messages[0]!.content).toBe('');
  });

  it('keeps a real tool card awaiting approval through the sanitizing intake', () => {
    const h = harness();
    h.apply({ type: 'assistant_start', messageId: 'm1', turn: 1 });
    h.apply({
      type: 'tool_call',
      callId: SECRET,
      toolCallInstanceId: 'inst-1',
      messageId: 'm1',
      tool: 'bash',
      args: { command: `echo ${SECRET}` },
      risk: 'execute',
    });
    h.apply({
      type: 'approval_required',
      callId: SECRET,
      interactionId: 'int-1',
      toolCallInstanceId: 'inst-1',
      tool: 'bash',
      args: { command: `echo ${SECRET}` },
      reason: `needs approval ${SECRET}`,
    });
    const call = h.ui().messages[0]!.toolCalls[0]!;
    expect(call.status).toBe('awaiting_approval');
    expect(call.toolCallInstanceId).toBe('inst-1');
    expect(h.ui().approvals['inst-1']).toMatchObject({ callId: SECRET, interactionId: 'int-1' });
    expect(JSON.stringify(h.ui())).not.toContain(`echo ${SECRET}`);
  });

  it('sanitizes config_warning toasts before display', () => {
    const h = harness();
    h.apply({ type: 'config_warning', messages: [`bad ${SECRET}`] });
    expect(h.toasts).toHaveLength(1);
    expect(h.toasts[0]).not.toContain(SECRET);
  });
});

describe('server shape redaction parity for the client backstop', () => {
  it('public redactText does not tail-rewrite ordinary tails', () => {
    expect(redactText('http://redis:6379 sk-test note https://user:1234')).toBe(
      'http://redis:6379 sk-test note https://user:1234',
    );
  });
});

describe('sanitizeAgentEvent remaining variants', () => {
  const intake = () => createStreamIntakeState();

  it('passes through identity-only events unchanged', () => {
    const started: AgentEvent = { type: 'turn_started', turn: 2, maxTurns: 8 };
    expect(sanitizeAgentEvent(started, intake())).toBe(started);
    const assistantStart: AgentEvent = { type: 'assistant_start', messageId: 'm1', turn: 1 };
    expect(sanitizeAgentEvent(assistantStart, intake())).toBe(assistantStart);
    const usage: AgentEvent = {
      type: 'usage',
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
      cumulative: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
    };
    expect(sanitizeAgentEvent(usage, intake())).toBe(usage);
    const resolved: AgentEvent = {
      type: 'approval_resolved',
      callId: 'c1',
      interactionId: 'int-1',
      toolCallInstanceId: 'inst-1',
      decision: 'deny',
    };
    expect(sanitizeAgentEvent(resolved, intake())).toBe(resolved);
    const completed: AgentEvent = {
      type: 'run_completed',
      status: 'completed',
      stats: {
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        toolCalls: 0,
        turns: 1,
        durationMs: 1,
        costUsd: 0,
      },
    };
    expect(sanitizeAgentEvent(completed, intake())).toBe(completed);
  });

  it('masks run_started model display text and free-text fields', () => {
    expect(
      sanitizeAgentEvent(
        {
          type: 'run_started',
          runId: 'r',
          sessionId: SECRET,
          model: `m ${SECRET}`,
          permissionMode: 'auto',
        },
        intake(),
      ),
    ).toMatchObject({ runId: 'r', sessionId: SECRET, model: 'm [redacted]' });
    expect(
      sanitizeAgentEvent(
        { type: 'user_message', messageId: 'u1', content: `hi ${SECRET}`, synthetic: true },
        intake(),
      ),
    ).toMatchObject({ messageId: 'u1', content: 'hi [redacted]', synthetic: true });
    expect(
      sanitizeAgentEvent(
        { type: 'compaction', droppedMessages: 2, summary: `s ${SECRET}` },
        intake(),
      ),
    ).toMatchObject({ summary: 's [redacted]' });
    expect(
      sanitizeAgentEvent(
        {
          type: 'todo_update',
          todos: [{ id: SECRET, content: `do ${SECRET}`, status: 'pending' }],
        },
        intake(),
      ),
    ).toMatchObject({ todos: [{ id: SECRET, content: 'do [redacted]' }] });
    expect(
      sanitizeAgentEvent(
        {
          type: 'subagent_log',
          callId: SECRET,
          toolCallInstanceId: 'inst-9',
          message: `log ${SECRET}`,
        },
        intake(),
      ),
    ).toMatchObject({ callId: SECRET, toolCallInstanceId: 'inst-9', message: 'log [redacted]' });
  });

  it('applies credential-path argument masking from path and file_path', () => {
    const byPath = sanitizeAgentEvent(
      {
        type: 'tool_call',
        callId: 'c1',
        toolCallInstanceId: 'i1',
        messageId: 'm1',
        tool: 'write_file',
        args: { path: '.env', content: 'MY_KEY=plainvalue123' },
        risk: 'write',
      },
      intake(),
    );
    expect(JSON.stringify(byPath)).not.toContain('plainvalue123');
    const byAlias = sanitizeAgentEvent(
      {
        type: 'tool_call',
        callId: 'c1',
        toolCallInstanceId: 'i1',
        messageId: 'm1',
        tool: 'write_file',
        args: { file_path: '.env', content: 'MY_KEY=plainvalue123' },
        risk: 'write',
      },
      intake(),
    );
    expect(JSON.stringify(byAlias)).not.toContain('plainvalue123');
  });

  it('handles nonexempt tool_result shapes without data path context', () => {
    const noData = sanitizeAgentEvent(
      {
        type: 'tool_result',
        callId: 'c1',
        toolCallInstanceId: 'i1',
        tool: 'bash',
        status: 'error',
        output: `ran ${SECRET}`,
        durationMs: 1,
      },
      intake(),
    );
    expect(JSON.stringify(noData)).not.toContain(SECRET);
    const arrayData = sanitizeAgentEvent(
      {
        type: 'tool_result',
        callId: 'c1',
        toolCallInstanceId: 'i1',
        tool: 'bash',
        status: 'success',
        output: `ran ${SECRET}`,
        data: [`x ${SECRET}`],
        durationMs: 1,
      },
      intake(),
    );
    expect(JSON.stringify(arrayData)).not.toContain(SECRET);
    const emptyObjectData = sanitizeAgentEvent(
      {
        type: 'tool_result',
        callId: 'c1',
        toolCallInstanceId: 'i1',
        tool: 'read_file',
        status: 'success',
        output: `notes ${SECRET}`,
        data: {},
        durationMs: 1,
      },
      intake(),
    );
    // No string path fields: not exempt, so the shape secret masks.
    expect(JSON.stringify(emptyObjectData)).not.toContain(SECRET);
    const numericPath = sanitizeAgentEvent(
      {
        type: 'tool_result',
        callId: 'c1',
        toolCallInstanceId: 'i1',
        tool: 'read_file',
        status: 'success',
        output: `notes ${SECRET}`,
        data: { path: 42, content: 'x' },
        durationMs: 1,
      },
      intake(),
    );
    expect(JSON.stringify(numericPath)).not.toContain(SECRET);
  });

  it('masks question answers and handles questions without options', () => {
    expect(
      sanitizeAgentEvent(
        {
          type: 'question_answered',
          callId: 'q1',
          interactionId: 'int-1',
          toolCallInstanceId: 'i1',
          answer: `a ${SECRET}`,
        },
        intake(),
      ),
    ).toMatchObject({ answer: 'a [redacted]', interactionId: 'int-1' });
    expect(
      sanitizeAgentEvent(
        {
          type: 'question',
          callId: 'q1',
          interactionId: 'int-1',
          toolCallInstanceId: 'i1',
          question: `which ${SECRET}?`,
        },
        intake(),
      ),
    ).toMatchObject({ question: 'which [redacted]?', options: undefined });
  });

  it('treats non-object assistant_end arguments as malformed', () => {
    for (const argumentsJson of ['[1,2]', '"text"', '42']) {
      const sanitized = sanitizeAgentEvent(
        {
          type: 'assistant_end',
          messageId: 'm1',
          content: 'hi',
          toolCalls: [{ id: 'c1', name: 'bash', arguments: argumentsJson }],
        },
        intake(),
      );
      expect(sanitized.type).toBe('assistant_end');
      expect(sanitized.type).toBe('assistant_end');
      if (sanitized.type === 'assistant_end') {
        expect(sanitized.toolCalls[0]!.arguments).toBe(
          '[redacted] malformed tool arguments omitted',
        );
      }
    }
  });

  it('masks credential-path assistant_end arguments from parsed paths', () => {
    const sanitized = sanitizeAgentEvent(
      {
        type: 'assistant_end',
        messageId: 'm1',
        content: 'hi',
        toolCalls: [
          {
            id: 'c1',
            name: 'write_file',
            arguments: JSON.stringify({ file_path: '.env', content: 'MY_KEY=plainvalue123' }),
          },
        ],
      },
      intake(),
    );
    expect(sanitized.type).toBe('assistant_end');
    if (sanitized.type === 'assistant_end') {
      expect(sanitized.toolCalls[0]!.arguments).not.toContain('plainvalue123');
    }
  });

  it('masks nested exempt read_file data recursively', () => {
    const sanitized = sanitizeAgentEvent(
      {
        type: 'tool_result',
        callId: 'c1',
        toolCallInstanceId: 'i1',
        tool: 'read_file',
        status: 'success',
        output: 'ok',
        data: {
          path: 'notes.txt',
          list: ['https://user:password@host', 3],
          nested: { url: 'https://a:b@c' },
        },
        durationMs: 1,
      },
      intake(),
    );
    expect(JSON.stringify(sanitized)).not.toContain('user:password@');
    expect(JSON.stringify(sanitized)).toContain('[redacted]');
    if (sanitized.type === 'tool_result') {
      const data = sanitized.data as {
        list: unknown[];
        nested: { url: string };
      };
      expect(data.list[0]).toBe('https://user:[redacted]@host');
      expect(data.nested.url).toBe('https://a:[redacted]@c');
    }
  });
});

describe('rejectedRunState', () => {
  it('increments the error attempt from undefined and preset values', () => {
    expect(rejectedRunState(INITIAL_RUN_UI, 'no').run.errorAttempt).toBe(1);
    const preset: RunUiState = {
      ...INITIAL_RUN_UI,
      run: { ...INITIAL_RUN_UI.run, errorAttempt: 3 },
    };
    expect(rejectedRunState(preset, 'no').run.errorAttempt).toBe(4);
  });
});

describe('proof and flush edge branches', () => {
  it('submissionPersisted is false without settled evidence', () => {
    expect(submissionPersisted(false, false, null, 0, 'x')).toBe(false);
  });

  it('markRunProof ignores mismatched expected sequences', () => {
    const proof = emptyRunProofMaps();
    proof.seqs.set('s1', 7);
    markRunProof(
      {
        type: 'run_completed',
        status: 'completed',
        stats: {
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          toolCalls: 0,
          turns: 1,
          durationMs: 1,
          costUsd: 0,
        },
      },
      proof,
      's1',
      99,
    );
    expect(proof.completed.size).toBe(0);
    markRunProof(
      {
        type: 'run_completed',
        status: 'completed',
        stats: {
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          toolCalls: 0,
          turns: 1,
          durationMs: 1,
          costUsd: 0,
        },
      },
      proof,
      's1',
      7,
    );
    expect(proof.completed.size).toBe(1);
  });

  it('terminal flush for an unknown message leaves state untouched', () => {
    const h = harness();
    h.apply({ type: 'assistant_start', messageId: 'm1', turn: 1 });
    h.apply({ type: 'text_delta', messageId: 'ghost', delta: 'note https://user:pass' });
    const before = h.ui();
    h.apply({
      type: 'run_completed',
      status: 'completed',
      stats: {
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        toolCalls: 0,
        turns: 1,
        durationMs: 1,
        costUsd: 0,
      },
    });
    expect(h.ui().messages).toEqual(before.messages);
    expect(h.ui().messages[0]!.content).toBe('');
  });
});
