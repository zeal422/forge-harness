import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { HarnessStore, getStore, resetStoreForTests } from '@/lib/db';
import {
  startSessionRun,
  queueSessionMessage,
  formatLateSubagentResult,
} from '@/lib/agent/session-runner';
import { getRunRegistry } from '@/lib/agent/run-registry';
import type { AgentEvent, LLMChunk, LLMClient, LLMRequest } from '@/lib/agent/types';
import type { ProviderToolCall } from '@/lib/agent/types';

const SERVER_SCRIPT = fileURLToPath(new URL('../helpers/mcp-fake-server.mjs', import.meta.url));

interface RoutingResponse {
  text?: string;
  calls?: ProviderToolCall[];
}

/**
 * LLM that routes by conversation marker: subagent loops get their own
 * response queue, which keeps the interleaving of nested runs deterministic
 * no matter which microtask order the event loop picks.
 */
class RoutingLLM implements LLMClient {
  mainIndex = 0;
  subIndex = 0;

  constructor(
    private mainResponses: RoutingResponse[],
    private subResponses: RoutingResponse[],
    private marker = 'BG ',
  ) {}

  async *stream(request: LLMRequest): AsyncGenerator<LLMChunk> {
    const isSub = request.messages.some(
      (message) => message.role === 'user' && message.content.startsWith(this.marker),
    );
    const queue = isSub ? this.subResponses : this.mainResponses;
    const index = isSub ? this.subIndex++ : this.mainIndex++;
    const response = queue[index] ?? { text: isSub ? 'sub summary' : 'done' };
    if (response.text) yield { type: 'text', delta: response.text };
    for (const call of response.calls ?? []) yield { type: 'tool_call', call };
    yield {
      type: 'usage',
      usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
    };
    yield { type: 'finish', reason: 'stop' };
  }
}

function call(id: string, name: string, args: Record<string, unknown>): ProviderToolCall {
  return { id, name, arguments: JSON.stringify(args) };
}

let workspace: string;
let store: HarnessStore;
let sessionId: string;
let events: AgentEvent[];

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-runner2-'));
  store = new HarnessStore(':memory:');
  // First-seen workspaces are untrusted by default now; this suite
  // exercises trusted forge.json execution.
  store.setWorkspaceTrust(workspace, true);
  sessionId = store.createSession({ model: 'test-model' }).id;
  events = [];
});

afterEach(() => {
  store.close();
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(path.join(workspace, '..', 'forge-runner2-cfg'), { recursive: true, force: true });
});

function emit(event: AgentEvent): void {
  events.push(event);
}

function writeForgeConfig(content: string): void {
  fs.writeFileSync(path.join(workspace, 'forge.json'), content, 'utf8');
}

const runOptions = (overrides: Record<string, unknown> = {}) => ({
  sessionId,
  prompt: 'go',
  emit,
  store,
  workspace,
  dataDir: path.join(workspace, '.data'),
  ...overrides,
});

describe('forge.json integration in startSessionRun', () => {
  it('reports invalid forge.json as a config warning and keeps running', async () => {
    writeForgeConfig('{"permissions": {"allow": ["not-a-tool-rule"]}, "bogus": 1}');
    const result = await startSessionRun(
      runOptions({
        llmFactory: async () => new RoutingLLM([{ text: 'ok' }], []),
      }),
    );
    expect(result.status).toBe('completed');
    const warning = events.find((event) => event.type === 'config_warning');
    expect(warning).toBeDefined();
    expect((warning as { messages: string[] }).messages.length).toBeGreaterThan(0);
  });
  it('warns and keeps running when forge.json cannot be read', async () => {
    fs.mkdirSync(path.join(workspace, 'forge.json'));
    const options = runOptions({ llmFactory: async () => new RoutingLLM([{ text: 'ok' }], []) });
    const result = await startSessionRun(options);
    expect(result.status).toBe('completed');
    expect(JSON.stringify(events)).toContain('forge.json could not be read:');
  });
  it('runs the sandbox setup phase unsandboxed before the loop', async () => {
    writeForgeConfig(
      JSON.stringify({
        sandbox: { mode: 'namespace', network: false, setup: ['printf setup-ran > setup.txt'] },
      }),
    );
    const result = await startSessionRun(
      runOptions({ llmFactory: async () => new RoutingLLM([{ text: 'ok' }], []) }),
    );
    expect(result.status).toBe('completed');
    expect(fs.readFileSync(path.join(workspace, 'setup.txt'), 'utf8')).toBe('setup-ran');
    const logs = events.filter(
      (event) => event.type === 'subagent_log' && event.callId === 'setup',
    );
    expect(logs.length).toBeGreaterThan(0);
  });

  it('skips forge.json setup and MCP startup in plan mode', async () => {
    writeForgeConfig(
      JSON.stringify({
        sandbox: { setup: ['printf setup-ran > setup-marker.txt'] },
        mcpServers: { demo: { command: process.execPath, args: [SERVER_SCRIPT] } },
      }),
    );
    const seenTools: string[] = [];
    const capturingLlm: LLMClient = {
      async *stream(request: LLMRequest): AsyncGenerator<LLMChunk> {
        seenTools.push(...request.tools.map((tool) => tool.function.name));
        yield { type: 'text', delta: 'ok' };
        yield { type: 'finish', reason: 'stop' };
      },
    };
    const result = await startSessionRun(
      runOptions({ permissionMode: 'plan', llmFactory: async () => capturingLlm }),
    );
    expect(result.status).toBe('completed');
    expect(fs.existsSync(path.join(workspace, 'setup-marker.txt'))).toBe(false);
    expect(seenTools.some((name) => name.startsWith('mcp_'))).toBe(false);
    const warning = events.find((event) => event.type === 'config_warning') as
      { messages: string[] } | undefined;
    expect(warning?.messages.join('\n')).toContain('skipped in plan mode');
  });

  it('runs no project hooks in plan mode but fires them in auto mode', async () => {
    // Real loopback hook server: private destinations need the operator
    // opt-in, and the pinned transport replaces the old global-fetch stub.
    const hookCalls: string[] = [];
    const hookServer = http.createServer((req, res) => {
      hookCalls.push(`${req.method} ${req.url}`);
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ decision: 'allow' }));
    });
    await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
    const { port } = hookServer.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const previousAllowPrivate = process.env.FORGE_HOOK_ALLOW_PRIVATE;
    process.env.FORGE_HOOK_ALLOW_PRIVATE = '1';
    try {
      const hookConfig = {
        sandbox: { setup: ['printf setup-ran > setup-marker.txt'] },
        mcpServers: { demo: { command: process.execPath, args: [SERVER_SCRIPT] } },
        hooks: {
          preToolUse: [`${base}/pre`],
          postToolUse: [`${base}/post`],
          runEnd: [`${base}/end`],
        },
      };
      fs.writeFileSync(path.join(workspace, 'seed.txt'), 'seed-content', 'utf8');
      const readResponses = () => [
        { calls: [call('read-1', 'read_file', { path: 'seed.txt' })] },
        { text: 'read it' },
      ];

      writeForgeConfig(JSON.stringify(hookConfig));
      const planResult = await startSessionRun(
        runOptions({
          permissionMode: 'plan',
          llmFactory: async () => new RoutingLLM(readResponses(), []),
        }),
      );
      expect(planResult.status).toBe('completed');
      expect(hookCalls).toEqual([]);
      expect(fs.existsSync(path.join(workspace, 'setup-marker.txt'))).toBe(false);
      const readResult = events.find(
        (event) =>
          event.type === 'tool_result' &&
          (event as { output?: string }).output?.includes('seed-content'),
      );
      expect(readResult).toBeDefined();
      const warning = events.find((event) => event.type === 'config_warning') as
        { messages: string[] } | undefined;
      expect(warning?.messages.join('\n')).toContain('HTTP hooks are skipped in plan mode');

      events.length = 0;
      const secondSession = store.createSession({ model: 'test-model' }).id;
      const autoResult = await startSessionRun(
        runOptions({
          sessionId: secondSession,
          permissionMode: 'auto',
          llmFactory: async () => new RoutingLLM(readResponses(), []),
        }),
      );
      expect(autoResult.status).toBe('completed');
      expect(hookCalls.some((url) => url.endsWith('/pre'))).toBe(true);
      expect(hookCalls.some((url) => url.endsWith('/post'))).toBe(true);
      expect(hookCalls.some((url) => url.endsWith('/end'))).toBe(true);
      const autoWarnings = events.filter((event) => event.type === 'config_warning');
      expect(JSON.stringify(autoWarnings)).not.toContain('skipped in plan mode');
    } finally {
      if (previousAllowPrivate === undefined) delete process.env.FORGE_HOOK_ALLOW_PRIVATE;
      else process.env.FORGE_HOOK_ALLOW_PRIVATE = previousAllowPrivate;
      hookServer.closeAllConnections();
      await new Promise<void>((resolve) => hookServer.close(() => resolve()));
    }
  });

  it('carries the real tool call id on background subagent logs with a redacted message', async () => {
    const secret = 'backgroundlogsecret99';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    process.env.FORGE_ACCESS_TOKEN = secret;
    try {
      const llm = new RoutingLLM(
        [
          {
            calls: [
              call('sub-bg-1', 'subagent', {
                description: `BG research ${secret}`,
                prompt: 'look around',
                background: true,
              }),
            ],
          },
          { text: 'main done' },
        ],
        [{ text: 'sub summary' }],
      );
      const result = await startSessionRun(
        runOptions({ permissionMode: 'auto', llmFactory: async () => llm }),
      );
      expect(result.status).toBe('completed');
      const started = events.find(
        (event) =>
          event.type === 'subagent_log' &&
          (event as { message: string }).message.startsWith('Background subagent started:'),
      ) as { callId: string; message: string } | undefined;
      expect(started).toBeDefined();
      expect(started!.callId).toBe('sub-bg-1');
      expect(started!.message).toContain('[redacted]');
      expect(JSON.stringify(started)).not.toContain(secret);
    } finally {
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });

  it('writes setup logs under the run dataDir under the deployment predicate', async () => {
    writeForgeConfig(
      JSON.stringify({
        sandbox: { mode: 'namespace', network: false, setup: ['echo setup-log-marker'] },
      }),
    );
    const sentinel = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-setup-env-'));
    const saved = {
      VERCEL: process.env.VERCEL,
      VERCEL_ENV: process.env.VERCEL_ENV,
      HARNESS_DATA: process.env.HARNESS_DATA,
    };
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'production';
    process.env.HARNESS_DATA = sentinel;
    try {
      const result = await startSessionRun(
        runOptions({ llmFactory: async () => new RoutingLLM([{ text: 'ok' }], []) }),
      );
      expect(result.status).toBe('completed');
      const logsDir = path.join(workspace, '.data', 'outputs');
      expect(fs.existsSync(logsDir)).toBe(true);
      const contents = fs
        .readdirSync(logsDir)
        .map((name) => fs.readFileSync(path.join(logsDir, name), 'utf8'))
        .join('\n');
      expect(contents).toContain('setup-log-marker');
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(sentinel, { recursive: true, force: true });
    }
  });

  it('redacts configured secrets from setup phase output', async () => {
    // Setup output reaches subagent_log events and the bash log directly,
    // never through the tool choke point, so it must redact inside runBash.
    process.env.FORGE_ACCESS_TOKEN = 'setup-secret-value-123456';
    writeForgeConfig(
      JSON.stringify({
        sandbox: {
          mode: 'namespace',
          network: false,
          setup: ['echo "token: setup-secret-value-123456"'],
        },
      }),
    );
    try {
      const result = await startSessionRun(
        runOptions({ llmFactory: async () => new RoutingLLM([{ text: 'ok' }], []) }),
      );
      expect(result.status).toBe('completed');
      const logs = events
        .filter((event) => event.type === 'subagent_log' && event.callId === 'setup')
        .map((event) => (event as { message: string }).message);
      expect(logs.length).toBeGreaterThan(0);
      for (const message of logs) {
        expect(message).not.toContain('setup-secret-value-123456');
      }
    } finally {
      delete process.env.FORGE_ACCESS_TOKEN;
    }
  });

  it('seeds secrets before startup awaits so rotated credentials mask setup output and log', async () => {
    const oldSecret = 'rotatedsetupsecret1';
    const previous = process.env.FORGE_ACCESS_TOKEN;
    process.env.FORGE_ACCESS_TOKEN = oldSecret;
    writeForgeConfig(
      JSON.stringify({
        sandbox: { setup: [`printf ${oldSecret}`] },
      }),
    );
    try {
      const result = await startSessionRun(
        runOptions({
          llmFactory: async () => {
            // Rotation lands during a startup await after the seed point:
            // the retained set must still mask the old credential below.
            process.env.FORGE_ACCESS_TOKEN = 'rotatedinsetupsecret2';
            return new RoutingLLM([{ text: 'ok' }], []);
          },
        }),
      );
      expect(result.status).toBe('completed');
      const logs = events
        .filter((event) => event.type === 'subagent_log' && event.callId === 'setup')
        .map((event) => (event as { message: string }).message);
      expect(logs.length).toBeGreaterThan(0);
      for (const message of logs) {
        expect(message).not.toContain(oldSecret);
      }
      const outputsDir = path.join(workspace, '.data', 'outputs');
      const contents = fs
        .readdirSync(outputsDir)
        .map((name) => fs.readFileSync(path.join(outputsDir, name), 'utf8'))
        .join('\n');
      expect(contents).not.toContain(oldSecret);
      expect(contents).toContain('[redacted]');
    } finally {
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });

  it('redacts configured secrets from late background subagent results', async () => {
    // A background result is persisted verbatim as a transcript message, so
    // it gets the same redaction contract as a tool result before the store.
    process.env.FORGE_ACCESS_TOKEN = 'bg-secret-value-12345678';
    const llm = new RoutingLLM(
      [
        {
          calls: [
            call('s1', 'subagent', {
              description: 'BG leak check',
              prompt: 'find it',
              background: true,
            }),
          ],
        },
        { text: 'main done' },
      ],
      [{ text: 'the answer is bg-secret-value-12345678' }],
    );
    try {
      const result = await startSessionRun(
        runOptions({ permissionMode: 'auto', llmFactory: async () => llm }),
      );
      expect(result.status).toBe('completed');
      const injected = events.find(
        (event) =>
          event.type === 'user_message' &&
          (event as { content: string }).content.includes('[Background subagent completed]'),
      ) as { content: string } | undefined;
      expect(injected).toBeDefined();
      expect(injected!.content).not.toContain('bg-secret-value-12345678');
      expect(injected!.content).toContain('[redacted]');
      const detail = store.getSession(sessionId)!;
      const persisted = detail.messages.find((message) =>
        message.content.includes('[Background subagent completed]'),
      );
      expect(persisted).toBeDefined();
      expect(persisted!.content).not.toContain('bg-secret-value-12345678');
    } finally {
      delete process.env.FORGE_ACCESS_TOKEN;
    }
  });

  it('formats late background results for completed and failed tasks', () => {
    // The subagent runner throws a generic error on non-completed
    // statuses and on pre-status rejections, so a failed background
    // subagent reaches the queue as a rejection; the formatter is
    // exercised directly for both arms.
    expect(formatLateSubagentResult({ description: 'BG done', ok: true, result: 'all good' })).toBe(
      '[Background subagent completed] BG done\n\nall good',
    );
    expect(
      formatLateSubagentResult({ description: 'BG fails', ok: false, result: 'subagent exploded' }),
    ).toBe('[Background subagent failed] BG fails\n\nsubagent exploded');
    expect(
      formatLateSubagentResult({ description: 'BG long', ok: false, result: 'x'.repeat(5000) }),
    ).toContain('x'.repeat(4000));
    expect(
      formatLateSubagentResult({ description: 'BG long', ok: false, result: 'x'.repeat(5000) }),
    ).not.toContain('x'.repeat(4001));
  });

  it('registers MCP tools from forge.json and the model can call them', async () => {
    writeForgeConfig(
      JSON.stringify({
        mcpServers: { demo: { command: process.execPath, args: [SERVER_SCRIPT] } },
      }),
    );
    const result = await startSessionRun(
      runOptions({
        permissionMode: 'auto',
        llmFactory: async () =>
          new RoutingLLM(
            [
              { calls: [call('m1', 'mcp_demo_echo', { text: 'wired through' })] },
              { text: 'finished with the mcp tool' },
            ],
            [],
          ),
      }),
    );
    expect(result.status).toBe('completed');
    expect(result.toolCalls).toBe(1);
    const toolResult = events.find((event) => event.type === 'tool_result');
    expect(toolResult).toMatchObject({ status: 'success' });
    expect((toolResult as { output: string }).output).toContain('echo: wired through');
  });

  it('starts background subagents via the tool and delivers their results', async () => {
    const llm = new RoutingLLM(
      [
        {
          calls: [
            call('s1', 'subagent', {
              description: 'BG research the flaky test',
              prompt: 'find the root cause',
              background: true,
            }),
          ],
        },
        { text: 'main done' },
      ],
      [{ text: 'ROOT CAUSE: off-by-one' }],
    );
    const result = await startSessionRun(
      runOptions({ permissionMode: 'auto', llmFactory: async () => llm }),
    );
    expect(result.status).toBe('completed');

    const started = events.find(
      (event) =>
        event.type === 'tool_result' &&
        (event as { output: string }).output.includes('started in the background'),
    );
    expect(started).toBeDefined();

    const injected = events.filter(
      (event) =>
        event.type === 'user_message' &&
        (event as { content: string }).content.includes(
          '[Background subagent completed] BG research',
        ),
    );
    expect(injected).toHaveLength(1);
    expect((injected[0] as { content: string }).content).toContain('ROOT CAUSE: off-by-one');

    // Late results land before the terminal event: clients that treat
    // run_completed as end-of-stream still receive the synthetic message.
    const injectedIndex = events.indexOf(injected[0]!);
    const completedIndex = events.findIndex((event) => event.type === 'run_completed');
    expect(completedIndex).toBeGreaterThan(injectedIndex);
    expect(events.filter((event) => event.type === 'run_completed')).toHaveLength(1);
    // The loop run id is the claimed run id surfaced by run_started.
    const startedEvent = events.find((event) => event.type === 'run_started') as
      { runId?: string } | undefined;
    expect(startedEvent?.runId).toBe(result.runId);

    // The result is persisted so the transcript stays complete.
    const detail = store.getSession(sessionId)!;
    expect(detail.messages.some((message) => message.content.includes('ROOT CAUSE'))).toBe(true);
  });

  it('cancels background subagents that outlive the post-run grace window', async () => {
    const main = new RoutingLLM(
      [
        {
          calls: [
            call('s1', 'subagent', {
              description: 'BG hang task',
              prompt: 'never finishes',
              background: true,
            }),
          ],
        },
        { text: 'main done' },
      ],
      [],
    );
    const hanging = {
      async *stream(request: LLMRequest): AsyncGenerator<LLMChunk> {
        const isSub = request.messages.some(
          (message) => message.role === 'user' && message.content.startsWith('BG hang task'),
        );
        if (isSub) {
          await new Promise<never>((_resolve, reject) => {
            request.signal.addEventListener('abort', () => reject(new Error('Aborted')), {
              once: true,
            });
          });
          return;
        }
        yield* main.stream(request);
      },
    } satisfies LLMClient;
    vi.useFakeTimers();
    try {
      const promise = startSessionRun(
        runOptions({ permissionMode: 'auto', llmFactory: async () => hanging }),
      );
      // Fire the 30s post-run grace timeout: the runner cancels the task,
      // the abort settles its loop, and a cancelled note lands instead.
      await vi.advanceTimersByTimeAsync(31_000);
      const result = await promise;
      expect(result.status).toBe('completed');
      const detail = store.getSession(sessionId)!;
      const cancelled = detail.messages.find((message) =>
        message.content.includes('[Background subagent failed] BG hang task'),
      );
      expect(cancelled).toBeDefined();
      // The abort settles the loop during the cancel grace, so the record
      // arrives as a grace-period failure rather than the bare still-running note.
      expect(cancelled!.content).toContain(
        'Cancelled after exceeding the post-run grace period. Failure:',
      );
      expect(cancelled!.content).toContain('Subagent was aborted.');
      const cancelledIndex = events.findIndex(
        (event) =>
          event.type === 'user_message' &&
          (event as { content: string }).content.includes('BG hang task'),
      );
      const completedIndex = events.findIndex((event) => event.type === 'run_completed');
      expect(completedIndex).toBeGreaterThan(cancelledIndex);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses background subagents past the concurrency limit', async () => {
    const llm = new RoutingLLM(
      [
        {
          calls: [
            call('s1', 'subagent', { description: 'BG a', prompt: 'x', background: true }),
            call('s2', 'subagent', { description: 'BG b', prompt: 'x', background: true }),
            call('s3', 'subagent', { description: 'BG c', prompt: 'x', background: true }),
            call('s4', 'subagent', { description: 'BG d', prompt: 'x', background: true }),
          ],
        },
        { text: 'main done' },
      ],
      [],
    );
    const result = await startSessionRun(
      runOptions({ permissionMode: 'auto', llmFactory: async () => llm }),
    );
    expect(result.status).toBe('completed');
    const results = events.filter(
      (event) => event.type === 'tool_result' && (event as { tool: string }).tool === 'subagent',
    );
    const outputs = results.map((event) => (event as { output: string }).output);
    expect(outputs.filter((output) => output.includes('started in the background'))).toHaveLength(
      3,
    );
    expect(outputs.some((output) => output.includes('limit reached'))).toBe(true);
  });

  it('delivers queued steering messages through the registry', async () => {
    const registry = getRunRegistry();
    let queued = false;
    const llm = new RoutingLLM([{ calls: [call('t1', 'list_dir', {})] }, { text: 'steered' }], []);
    const result = await startSessionRun(
      runOptions({
        permissionMode: 'auto',
        llmFactory: async () => llm,
        emit: (event: AgentEvent) => {
          events.push(event);
          // Queue a steering message while the run is definitely active.
          if (event.type === 'tool_call' && !queued) {
            queued = true;
            expect(queueSessionMessage(sessionId, 'switch to plan mode')).toBe(true);
          }
        },
      }),
    );
    expect(result.status).toBe('completed');
    expect(queued).toBe(true);
    const injected = events.filter(
      (event) =>
        event.type === 'user_message' &&
        (event as { content: string }).content === 'switch to plan mode',
    );
    expect(injected).toHaveLength(1);
    const detail = store.getSession(sessionId)!;
    expect(detail.messages.some((message) => message.content === 'switch to plan mode')).toBe(true);
    expect(registry.get(sessionId)?.queuedMessages ?? []).toHaveLength(0);
  });

  it('logs a leftover steer whose persistence insert fails instead of swallowing it', async () => {
    const realAppend = store.appendMessage.bind(store);
    store.appendMessage = ((sid: string, role: never, content: string, meta: never) => {
      if (content === 'leftover steer') throw new Error('simulated SQLITE_FULL');
      return realAppend(sid, role, content, meta);
    }) as typeof store.appendMessage;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let queued = false;
    try {
      const result = await startSessionRun(
        runOptions({
          llmFactory: async () => new RoutingLLM([{ text: 'done' }], []),
          emit: (event: AgentEvent) => {
            events.push(event);
            // Queue after the loop's final drain has already run: the
            // steer lands in the finish sweep's leftover set.
            if (event.type === 'run_completed' && !queued) {
              queued = true;
              expect(queueSessionMessage(sessionId, 'leftover steer')).toBe(true);
            }
          },
        }),
      );
      expect(result.status).toBe('completed');
      expect(queued).toBe(true);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to persist queued steering message'),
        expect.any(Error),
      );
      const detail = store.getSession(sessionId)!;
      expect(detail.messages.map((message) => message.content)).toEqual(['go', 'done']);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('failure paths', () => {
  it('stringifies non-Error failures from the provider factory', async () => {
    const result = await startSessionRun(
      runOptions({
        llmFactory: async () => {
          throw 'not even an error';
        },
      }),
    );
    expect(result.status).toBe('error');
    expect(result.error).toBe('not even an error');
    const error = events.find((event) => event.type === 'error');
    expect((error as { message: string }).message).toBe('not even an error');
    const completed = events.at(-1);
    expect(completed).toMatchObject({ type: 'run_completed', status: 'error' });
  });

  it('emits exactly one run_completed when setup throws before the loop', async () => {
    const original = store.listPermissionRules.bind(store);
    store.listPermissionRules = () => {
      throw new Error('simulated rules store failure');
    };
    try {
      const result = await startSessionRun(
        runOptions({ llmFactory: async () => new RoutingLLM([{ text: 'ok' }], []) }),
      );
      expect(result.status).toBe('error');
      expect(result.error).toBe('simulated rules store failure');
      const completions = events.filter((event) => event.type === 'run_completed');
      expect(completions).toHaveLength(1);
      expect(completions[0]).toMatchObject({ type: 'run_completed', status: 'error' });
    } finally {
      store.listPermissionRules = original;
    }
    // The claim released: a follow-up run can proceed.
    const second = await startSessionRun(
      runOptions({ llmFactory: async () => new RoutingLLM([{ text: 'ok' }], []) }),
    );
    expect(second.status).toBe('completed');
  });

  it('logs setup commands that fail instead of aborting the run', async () => {
    writeForgeConfig(
      JSON.stringify({
        sandbox: {
          mode: 'off',
          network: false,
          setup: ['printf ok > setup-ok.txt', 'mkfs.ext4 /dev/sda'],
        },
      }),
    );
    const result = await startSessionRun(
      runOptions({ llmFactory: async () => new RoutingLLM([{ text: 'ok' }], []) }),
    );
    expect(result.status).toBe('completed');
    expect(fs.existsSync(path.join(workspace, 'setup-ok.txt'))).toBe(true);
    const failure = events.find(
      (event) =>
        event.type === 'subagent_log' &&
        (event as { message: string }).message.includes('Setup command failed'),
    );
    expect(failure).toBeDefined();
    expect((failure as { message: string }).message).toContain('blocked');
  });

  it('reports a failed run when the session disappears mid-start', async () => {
    const result = await startSessionRun(
      runOptions({
        llmFactory: async () => {
          store.deleteSession(sessionId);
          return new RoutingLLM([{ text: 'never' }], []);
        },
      }),
    );
    expect(result.status).toBe('error');
    const error = events.find((event) => event.type === 'error');
    expect(error).toBeDefined();
    expect((error as { message: string }).message).toContain('Session not found');
  });
});

describe('startSessionRun default resolution', () => {
  it('falls back to the default store and workspace and persists model overrides', async () => {
    const defaultStore = getStore();
    const fallbackSession = defaultStore.createSession({ model: 'test-model' });
    try {
      const result = await startSessionRun({
        sessionId: fallbackSession.id,
        prompt: 'go',
        emit,
        model: 'override-model',
        permissionMode: 'auto',
        llmFactory: async () => new RoutingLLM([{ text: 'ok' }], []),
      } as never);
      expect(result.status).toBe('completed');
      expect(defaultStore.getSession(fallbackSession.id)!.model).toBe('override-model');
      expect(defaultStore.getSession(fallbackSession.id)!.permissionMode).toBe('auto');
    } finally {
      defaultStore.deleteSession(fallbackSession.id);
      resetStoreForTests();
    }
  });
});
