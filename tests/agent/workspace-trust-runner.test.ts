import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HarnessStore } from '@/lib/db';
import { startSessionRun } from '@/lib/agent/session-runner';
import { getRunRegistry } from '@/lib/agent/run-registry';
import type {
  AgentEvent,
  LLMChunk,
  LLMClient,
  LLMRequest,
  ProviderToolCall,
} from '@/lib/agent/types';

const SERVER_SCRIPT = fileURLToPath(new URL('../helpers/mcp-fake-server.mjs', import.meta.url));

interface RoutingResponse {
  text?: string;
  calls?: ProviderToolCall[];
}

class RoutingLLM implements LLMClient {
  mainIndex = 0;
  subIndex = 0;
  readonly requests: LLMRequest[] = [];

  constructor(
    private mainResponses: RoutingResponse[],
    private subResponses: RoutingResponse[],
    private marker = 'BG ',
  ) {}

  async *stream(request: LLMRequest): AsyncGenerator<LLMChunk> {
    this.requests.push({ ...request, messages: [...request.messages] });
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

type ApprovalEvent = Extract<AgentEvent, { type: 'approval_required' }>;

let workspace: string;
let store: HarnessStore;
let sessionId: string;
let events: AgentEvent[];
let approvalCursor = 0;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-trust-runner-'));
  store = new HarnessStore(':memory:');
  sessionId = store.createSession({ model: 'test-model' }).id;
  events = [];
  approvalCursor = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
  store.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function emit(event: AgentEvent): void {
  events.push(event);
}

function writeForgeConfig(config: unknown): void {
  fs.writeFileSync(path.join(workspace, 'forge.json'), JSON.stringify(config), 'utf8');
}

function writeWriterAgent(extraFrontmatter = ''): void {
  const dir = path.join(workspace, '.forge', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'writer.md'),
    `---\ndescription: writes docs\nallow: [write_file(docs/**)]\n${extraFrontmatter}---\nbody`,
    'utf8',
  );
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

function approvals(): ApprovalEvent[] {
  return events.filter((event): event is ApprovalEvent => event.type === 'approval_required');
}

async function resolveNextApproval(decision: 'allow' | 'deny'): Promise<ApprovalEvent> {
  let found: ApprovalEvent | undefined;
  await vi.waitFor(() => {
    found = approvals()[approvalCursor];
    expect(found).toBeDefined();
  });
  approvalCursor += 1;
  const event = found!;
  expect(
    getRunRegistry().resolveApproval(sessionId, event.callId, event.interactionId, decision),
  ).toBe(true);
  return event;
}

function configWarnings(): string[] {
  return events
    .filter((event) => event.type === 'config_warning')
    .flatMap((event) => (event as { messages: string[] }).messages);
}

function toolOutputs(): string[] {
  return events
    .filter((event) => event.type === 'tool_result')
    .map((event) => (event as { output: string }).output);
}

describe('untrusted workspace runner enforcement', () => {
  it('skips setup, MCP, and hooks in auto mode with an untrusted warning', async () => {
    store.setWorkspaceTrust(workspace, false);
    const hookCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        hookCalls.push(String(input));
        return new Response('{}', { status: 200 });
      }),
    );
    writeForgeConfig({
      sandbox: { setup: ['printf setup-ran > setup-marker.txt'] },
      mcpServers: { demo: { command: process.execPath, args: [SERVER_SCRIPT] } },
      hooks: { preToolUse: ['http://127.0.0.1:1/pre'], runEnd: ['http://127.0.0.1:1/end'] },
    });
    fs.writeFileSync(path.join(workspace, 'seed.txt'), 'seed-content', 'utf8');
    const llm = new RoutingLLM(
      [{ calls: [call('r1', 'read_file', { path: 'seed.txt' })] }, { text: 'read it' }],
      [],
    );
    const result = await startSessionRun(runOptions({ llmFactory: async () => llm }));
    expect(result.status).toBe('completed');
    expect(fs.existsSync(path.join(workspace, 'setup-marker.txt'))).toBe(false);
    expect(hookCalls).toEqual([]);
    const toolNames = llm.requests.flatMap((request) =>
      request.tools.map((tool) => tool.function.name),
    );
    expect(toolNames.some((name) => name.startsWith('mcp_'))).toBe(false);
    const warnings = configWarnings().join('\n');
    expect(warnings).toContain('untrusted');
    expect(warnings).not.toContain('plan mode');
    expect(toolOutputs().join('\n')).toContain('seed-content');
  });

  it('prefers the untrusted warning over the plan warning when both apply', async () => {
    store.setWorkspaceTrust(workspace, false);
    writeForgeConfig({ sandbox: { setup: ['printf x > marker.txt'] } });
    const result = await startSessionRun(
      runOptions({
        permissionMode: 'plan',
        llmFactory: async () => new RoutingLLM([{ text: 'ok' }], []),
      }),
    );
    expect(result.status).toBe('completed');
    const warnings = configWarnings().join('\n');
    expect(warnings).toContain('untrusted');
    expect(warnings).not.toContain('plan mode');
  });

  it('keeps the plan warning for trusted plan runs', async () => {
    store.setWorkspaceTrust(workspace, true);
    writeForgeConfig({ sandbox: { setup: ['printf x > marker.txt'] } });
    const result = await startSessionRun(
      runOptions({
        permissionMode: 'plan',
        llmFactory: async () => new RoutingLLM([{ text: 'ok' }], []),
      }),
    );
    expect(result.status).toBe('completed');
    expect(configWarnings().join('\n')).toContain('skipped in plan mode');
  });

  it('ignores forge.json allow rules when untrusted but honors them when trusted', async () => {
    writeForgeConfig({ permissions: { allow: ['write_file(docs/**)'] } });
    const script = () =>
      new RoutingLLM(
        [
          { calls: [call('w1', 'write_file', { path: 'docs/x.md', content: 'hi' })] },
          { text: 'done' },
        ],
        [],
      );

    store.setWorkspaceTrust(workspace, false);
    const untrustedRun = startSessionRun(
      runOptions({ permissionMode: 'default', llmFactory: async () => script() }),
    );
    const event = await resolveNextApproval('deny');
    expect(event.reason).toContain('needs approval in default mode');
    expect((await untrustedRun).status).toBe('completed');
    expect(toolOutputs().join('\n')).toContain('Permission denied by the user');
    expect(fs.existsSync(path.join(workspace, 'docs', 'x.md'))).toBe(false);

    events.length = 0;
    approvalCursor = 0;
    store.setWorkspaceTrust(workspace, true);
    const trustedSession = store.createSession({ model: 'test-model' }).id;
    const trustedRun = await startSessionRun({
      ...runOptions({ permissionMode: 'default', llmFactory: async () => script() }),
      sessionId: trustedSession,
    });
    expect(trustedRun.status).toBe('completed');
    expect(approvals()).toEqual([]);
  });

  it('keeps forge.json deny and ask rules when untrusted', async () => {
    store.setWorkspaceTrust(workspace, false);
    writeForgeConfig({ permissions: { deny: ['bash(rm *)'], ask: ['bash(deploy *)'] } });
    const llm = new RoutingLLM(
      [
        { calls: [call('b1', 'bash', { command: 'rm -rf build' })] },
        { calls: [call('b2', 'bash', { command: 'deploy prod' })] },
        { text: 'done' },
      ],
      [],
    );
    const run = startSessionRun(
      runOptions({ permissionMode: 'auto', llmFactory: async () => llm }),
    );
    const askEvent = await resolveNextApproval('deny');
    expect(askEvent.reason).toContain('bash(deploy *)');
    expect((await run).status).toBe('completed');
    const outputs = toolOutputs().join('\n');
    expect(outputs).toContain('Blocked by permission rule "bash(rm *)"');
    expect(outputs).toContain('Permission denied by the user');
  });

  it('keeps saved DB allow rules effective when untrusted', async () => {
    store.setWorkspaceTrust(workspace, false);
    store.addPermissionRule({ tool: 'write_file', pattern: 'docs/**', effect: 'allow' });
    const llm = new RoutingLLM(
      [
        { calls: [call('w1', 'write_file', { path: 'docs/x.md', content: 'hi' })] },
        { text: 'done' },
      ],
      [],
    );
    const result = await startSessionRun(
      runOptions({ permissionMode: 'default', llmFactory: async () => llm }),
    );
    expect(result.status).toBe('completed');
    expect(approvals()).toEqual([]);
    expect(fs.readFileSync(path.join(workspace, 'docs', 'x.md'), 'utf8')).toBe('hi');
  });

  it('captures trust at run start: flipping mid-run does not affect the active run', async () => {
    store.setWorkspaceTrust(workspace, false);
    writeForgeConfig({ sandbox: { setup: ['printf x > marker.txt'] } });
    const llm = new RoutingLLM([{ text: 'ok' }], []);
    const originalStream = llm.stream.bind(llm);
    let flipped = false;
    llm.stream = async function* (request: LLMRequest) {
      if (!flipped) {
        flipped = true;
        store.setWorkspaceTrust(workspace, true);
      }
      yield* originalStream(request);
    };
    const result = await startSessionRun(runOptions({ llmFactory: async () => llm }));
    expect(result.status).toBe('completed');
    expect(fs.existsSync(path.join(workspace, 'marker.txt'))).toBe(false);
    expect(configWarnings().join('\n')).toContain('untrusted');
  });
  it('loads custom agents with mcp_ rules when MCP startup is skipped as untrusted', async () => {
    store.setWorkspaceTrust(workspace, false);
    writeForgeConfig({ mcpServers: { db: { command: 'demo' } } });
    const agentsDir = path.join(workspace, '.forge', 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentsDir, 'worker.md'),
      '---\ndescription: does work\ndeny: [mcp_db_query(read), bash(rm *)]\n---\nbody',
      'utf8',
    );
    const llm = new RoutingLLM([{ text: 'done' }], []);
    const result = await startSessionRun(runOptions({ llmFactory: async () => llm }));
    expect(result.status).toBe('completed');
    expect(configWarnings().join('\n')).not.toContain('mcp_db_query');
    const system = llm.requests[0]!.messages.find((message) => message.role === 'system');
    expect(system?.content).toContain('worker');
  });
});

describe('untrusted subagent inheritance', () => {
  it('drops agent allow grants for foreground subagents when untrusted', async () => {
    store.setWorkspaceTrust(workspace, false);
    writeWriterAgent();
    const llm = new RoutingLLM(
      [
        {
          calls: [
            call('s1', 'subagent', {
              description: 'write docs',
              prompt: 'write it',
              agent: 'writer',
            }),
          ],
        },
        { text: 'main done' },
      ],
      [
        { calls: [call('w1', 'write_file', { path: 'docs/x.md', content: 'hi' })] },
        { text: 'sub done' },
      ],
      'write docs',
    );
    const run = startSessionRun(
      runOptions({ permissionMode: 'default', llmFactory: async () => llm }),
    );
    // First approval is the main run's subagent tool call; allow it through.
    await resolveNextApproval('allow');
    // The write inside the subagent then needs its own approval because the
    // agent allow grant does not apply in an untrusted workspace.
    const event = await resolveNextApproval('deny');
    expect(event.tool).toBe('write_file');
    expect(event.reason).toContain('needs approval in default mode');
    expect((await run).status).toBe('completed');
    expect(fs.existsSync(path.join(workspace, 'docs', 'x.md'))).toBe(false);
  });

  it('applies agent allow grants for foreground subagents when trusted', async () => {
    store.setWorkspaceTrust(workspace, true);
    writeWriterAgent();
    const llm = new RoutingLLM(
      [
        {
          calls: [
            call('s1', 'subagent', {
              description: 'write docs',
              prompt: 'write it',
              agent: 'writer',
            }),
          ],
        },
        { text: 'main done' },
      ],
      [
        { calls: [call('w1', 'write_file', { path: 'docs/x.md', content: 'hi' })] },
        { text: 'sub done' },
      ],
      'write docs',
    );
    const run = startSessionRun(
      runOptions({ permissionMode: 'default', llmFactory: async () => llm }),
    );
    // Only the main run's subagent tool call asks; the write itself is
    // covered by the agent allow rule.
    await resolveNextApproval('allow');
    expect((await run).status).toBe('completed');
    expect(approvals().map((event) => event.tool)).toEqual(['subagent']);
    expect(fs.readFileSync(path.join(workspace, 'docs', 'x.md'), 'utf8')).toBe('hi');
  });

  it('narrows subagent mode via the agent permissionMode even when untrusted', async () => {
    store.setWorkspaceTrust(workspace, false);
    writeWriterAgent('permissionMode: plan\n');
    const llm = new RoutingLLM(
      [
        {
          calls: [
            call('s1', 'subagent', {
              description: 'write docs',
              prompt: 'write it',
              agent: 'writer',
            }),
          ],
        },
        { text: 'main done' },
      ],
      [
        { calls: [call('w1', 'write_file', { path: 'docs/x.md', content: 'hi' })] },
        { text: 'sub done' },
      ],
      'write docs',
    );
    const result = await startSessionRun(
      runOptions({ permissionMode: 'auto', llmFactory: async () => llm }),
    );
    expect(result.status).toBe('completed');
    expect(approvals()).toEqual([]);
    expect(fs.existsSync(path.join(workspace, 'docs', 'x.md'))).toBe(false);
    const subRequests = llm.requests.filter((request) =>
      request.messages.some((message) => message.content.startsWith('write docs')),
    );
    expect(JSON.stringify(subRequests.at(-1)!.messages)).toContain('Plan mode is read-only');
  });

  it('drops agent allow grants for background subagents when untrusted', async () => {
    store.setWorkspaceTrust(workspace, false);
    writeWriterAgent();
    const llm = new RoutingLLM(
      [
        {
          calls: [
            call('s1', 'subagent', {
              description: 'BG write docs',
              prompt: 'write it',
              agent: 'writer',
              background: true,
            }),
          ],
        },
        { text: 'main done' },
      ],
      [
        { calls: [call('w1', 'write_file', { path: 'docs/x.md', content: 'hi' })] },
        { text: 'sub done' },
      ],
    );
    const run = startSessionRun(
      runOptions({ permissionMode: 'default', llmFactory: async () => llm }),
    );
    // Approve starting the background task, then deny the write inside it.
    await resolveNextApproval('allow');
    const event = await resolveNextApproval('deny');
    expect(event.tool).toBe('write_file');
    expect(event.reason).toContain('needs approval in default mode');
    expect((await run).status).toBe('completed');
    expect(fs.existsSync(path.join(workspace, 'docs', 'x.md'))).toBe(false);
    const delivered = events
      .filter((e) => e.type === 'user_message')
      .map((e) => (e as { content: string }).content)
      .join('\n');
    expect(delivered).toContain('[Background subagent completed] BG write docs');
    expect(delivered).toContain('sub done');
  });
});
