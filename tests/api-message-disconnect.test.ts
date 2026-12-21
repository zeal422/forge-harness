import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const llmHolder = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('@/lib/providers/llm-factory', () => ({
  createLLMClientFor: async () => llmHolder.current,
}));

import { POST as postMessage } from '@/app/api/sessions/[id]/messages/route';
import { POST as postAnswer } from '@/app/api/questions/route';
import { POST as postAbort } from '@/app/api/sessions/[id]/abort/route';
import { GET as getSessionDetail } from '@/app/api/sessions/[id]/route';
import { isSessionRunning } from '@/lib/agent/session-runner';
import { getStore, resetStoreForTests } from '@/lib/db';
import type { AgentEvent, LLMClient } from '@/lib/agent/types';

let workspacesRoot: string;
let previousWorkspaces: string | undefined;

beforeEach(() => {
  resetStoreForTests();
  workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-disconnect-ws-'));
  previousWorkspaces = process.env.HARNESS_WORKSPACES;
  process.env.HARNESS_WORKSPACES = workspacesRoot;
});

afterEach(() => {
  resetStoreForTests();
  if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
  else process.env.HARNESS_WORKSPACES = previousWorkspaces;
  fs.rmSync(workspacesRoot, { recursive: true, force: true });
  vi.useRealTimers();
});

function post(id: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  return postMessage(
    new Request(`http://localhost/api/sessions/${id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    }),
    { params: Promise.resolve({ id }) },
  );
}

async function readUntil(
  res: Response,
  predicate: (events: AgentEvent[]) => boolean,
): Promise<{ events: AgentEvent[]; reader: ReadableStreamDefaultReader<Uint8Array> }> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events: AgentEvent[] = [];
  while (!predicate(events)) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index: number;
    while ((index = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const line = frame.split('\n').find((part) => part.startsWith('data: '));
      if (line) events.push(JSON.parse(line.slice(6)) as AgentEvent);
    }
  }
  return { events, reader };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('message stream disconnect semantics', () => {
  it('keeps a claimed run alive after consumer cancellation and resolves its question', async () => {
    let turn = 0;
    const client: LLMClient = {
      stream: async function* () {
        turn += 1;
        if (turn === 1) {
          yield {
            type: 'tool_call',
            call: {
              id: 'ask-1',
              name: 'ask_user',
              arguments: JSON.stringify({
                question: 'Which colour?',
                options: ['red', 'blue'],
              }),
            },
          } as const;
        } else {
          yield { type: 'text', delta: 'Using your answer.' } as const;
        }
        yield {
          type: 'usage',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        } as const;
        yield { type: 'finish', reason: turn === 1 ? 'tool_calls' : 'stop' } as const;
      },
    };
    llmHolder.current = client;
    const session = getStore().createSession({ permissionMode: 'auto' });
    const res = await post(session.id, { content: 'pick a colour' });
    expect(res.status).toBe(200);
    const { events, reader } = await readUntil(res, (all) =>
      all.some((event) => event.type === 'question'),
    );
    const question = events.find((event) => event.type === 'question')!;
    expect(question).toMatchObject({ callId: 'ask-1' });
    await reader.cancel();
    // Detached, not aborted: the run is still claimed and pending.
    expect(isSessionRunning(session.id)).toBe(true);
    const detailRes = await getSessionDetail(
      new Request(`http://localhost/api/sessions/${session.id}`),
      { params: Promise.resolve({ id: session.id }) },
    );
    const detail = (await detailRes.json()) as {
      pending: {
        questions: Array<{ callId: string; interactionId: string; optionIds?: string[] }>;
      };
    };
    expect(detail.pending.questions).toHaveLength(1);
    expect(detail.pending.questions[0]).toMatchObject({
      callId: 'ask-1',
      interactionId: question.interactionId,
    });
    const answered = await postAnswer(
      new Request('http://localhost/api/questions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: session.id,
          callId: 'ask-1',
          interactionId: question.interactionId,
          answer: 'blue',
          optionId: question.optionIds![1],
        }),
      }),
    );
    expect(answered.status).toBe(200);
    await waitFor(() => !isSessionRunning(session.id));
    const stored = getStore().getSession(session.id)!;
    expect(JSON.stringify(stored.messages)).toContain('User answered: blue');
    expect(stored.status).not.toBe('running');
  });

  it('keeps the run alive on request-signal abort and still closes the response at the end', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const client: LLMClient = {
      stream: async function* () {
        yield { type: 'text', delta: 'before abort ' } as const;
        await gate;
        yield { type: 'text', delta: 'after release' } as const;
        yield {
          type: 'usage',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        } as const;
        yield { type: 'finish', reason: 'stop' } as const;
      },
    };
    llmHolder.current = client;
    const session = getStore().createSession({ permissionMode: 'auto' });
    const controller = new AbortController();
    const res = await post(session.id, { content: 'slow reply' }, controller.signal);
    expect(res.status).toBe(200);
    await waitFor(() => isSessionRunning(session.id));
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    // The claim registers before the loop emits run_started, so abort
    // only after the event is actually delivered; a delayed factory or
    // setup phase must not let the abort suppress it first.
    while (!text.includes('run_started')) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    controller.abort();
    expect(isSessionRunning(session.id)).toBe(true);
    release();
    // The finalizer closes the response even though the consumer never
    // cancelled and the request aborted: the reader reaches done.
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    // Writes stopped at disconnect; the finalizer closing the controller
    // is what lets this reader reach done. Output persists server-side.
    expect(text).toContain('run_started');
    expect(text).not.toContain('after release');
    await waitFor(() => !isSessionRunning(session.id));
    expect(JSON.stringify(getStore().getSession(session.id)!.messages)).toContain('after release');
  });

  it('explicit abort route still stops the run', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sawAbortSignal = false;
    // Provider-entry checkpoint: the claim is registered before the
    // generator body runs, so aborting on isSessionRunning alone can
    // land before stream() starts and miss the signal entirely.
    let markProviderEntered!: () => void;
    const providerEntered = new Promise<void>((resolve) => {
      markProviderEntered = resolve;
    });
    const client: LLMClient = {
      stream: async function* (request) {
        markProviderEntered();
        yield { type: 'text', delta: 'starting ' } as const;
        await gate;
        sawAbortSignal = request.signal.aborted;
        if (request.signal.aborted) throw new Error('Aborted');
        yield { type: 'text', delta: 'finished' } as const;
        yield { type: 'finish', reason: 'stop' } as const;
      },
    };
    llmHolder.current = client;
    const session = getStore().createSession({ permissionMode: 'auto' });
    const res = await post(session.id, { content: 'slow reply' });
    expect(res.status).toBe(200);
    await waitFor(() => isSessionRunning(session.id));
    await providerEntered;
    const aborted = await postAbort(
      new Request(`http://localhost/api/sessions/${session.id}/abort`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
      { params: Promise.resolve({ id: session.id }) },
    );
    expect(aborted.status).toBe(200);
    release();
    await waitFor(() => !isSessionRunning(session.id));
    expect(sawAbortSignal).toBe(true);
    const stored = getStore().getSession(session.id)!;
    expect(stored.status).toBe('idle');
    await res.body?.cancel().catch(() => undefined);
  });

  it('aborts a just-claimed run when the request was already aborted before claim', async () => {
    llmHolder.current = {
      stream: async function* () {
        yield { type: 'text', delta: 'never' } as const;
        yield { type: 'finish', reason: 'stop' } as const;
      },
    } satisfies LLMClient;
    const originalFactory = llmHolder.current;
    void originalFactory;
    const session = getStore().createSession({ permissionMode: 'auto' });
    const controller = new AbortController();
    controller.abort();
    let res: Response | undefined;
    let thrown: unknown;
    try {
      res = await post(session.id, { content: 'orphan check' }, controller.signal);
    } catch (error) {
      thrown = error;
    }
    // Node may reject reading a pre-aborted request body before the route
    // runs; only an abort-shaped transport error is acceptable there, and
    // either way no run, prompt, or tool row may persist.
    if (thrown !== undefined) {
      expect(String((thrown as { name?: string }).name ?? thrown)).toMatch(/abort/i);
    }
    expect(isSessionRunning(session.id)).toBe(false);
    const stored = getStore().getSession(session.id)!;
    expect(stored.status).not.toBe('running');
    expect(JSON.stringify(stored.messages)).not.toContain('orphan check');
    if (!thrown) {
      expect(res!.status).toBeLessThan(500);
      await res!.body?.cancel().catch(() => undefined);
    }
  });
});
