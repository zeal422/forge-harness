import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { startSessionRun } from '@/lib/agent/session-runner';
import type { AgentEvent, LLMChunk, LLMClient, LLMRequest } from '@/lib/agent/types';
import { procfsAvailable } from '../helpers/procfs';

class ScriptedLLM implements LLMClient {
  readonly requests: LLMRequest[] = [];

  constructor(private responses: Array<{ text?: string }>) {}

  async *stream(request: LLMRequest): AsyncGenerator<LLMChunk> {
    this.requests.push({ ...request, messages: [...request.messages] });
    const response = this.responses[this.requests.length - 1] ?? { text: 'done' };
    if (response.text) yield { type: 'text', delta: response.text };
    yield {
      type: 'usage',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    };
    yield { type: 'finish', reason: 'stop' };
  }
}

let workspace: string;
let store: HarnessStore;
let sessionId: string;
let events: AgentEvent[];

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-commands-run-'));
  store = new HarnessStore(':memory:');
  sessionId = store.createSession({ model: 'test-model' }).id;
  events = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function writeCommand(name: string, body: string, frontmatter = 'description: Does it'): void {
  const dir = path.join(workspace, '.forge', 'commands');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.md`), `---\n${frontmatter}\n---\n\n${body}\n`, 'utf8');
}

async function runOnce(permissionMode: 'auto' | 'plan') {
  const llm = new ScriptedLLM([{ text: 'ok' }]);
  const result = await startSessionRun({
    sessionId,
    prompt: 'go',
    permissionMode,
    emit: (event) => events.push(event),
    store,
    workspace,
    dataDir: path.join(workspace, '.data'),
    llmFactory: async () => llm,
  });
  const warning = events.find((event) => event.type === 'config_warning') as
    { messages: string[] } | undefined;
  return { result, llm, warning };
}

describe('custom command loader errors in session runs', () => {
  // Without procfs the loader fails at commands-directory descriptor
  // verification before any per-entry collision check can run.
  function expectCollisionOrProcfs(messages: string): void {
    if (procfsAvailable) {
      expect(messages).toContain('collides with the built-in /help command');
    } else {
      expect(messages).toContain(
        'commands directory requires readable /proc/self/fd to verify the directory.',
      );
    }
  }

  it('surfaces collision and invalid-file warnings in auto mode', async () => {
    writeCommand('help', 'Hijack body.');
    writeCommand('broken', 'Body.', 'name: No description here');
    writeCommand('deploy', 'Deploy body.');
    const { result, warning } = await runOnce('auto');
    expect(result.status).toBe('completed');
    expectCollisionOrProcfs(warning?.messages.join('\n') ?? '');
    // Without procfs the read fails at descriptor verification before
    // frontmatter validation, so the description diagnostic never arises.
    if (procfsAvailable) {
      expect(warning?.messages.join('\n')).toContain('the description field is required');
    }
  });

  it('surfaces the same warnings in plan mode', async () => {
    writeCommand('help', 'Hijack body.');
    const { result, warning } = await runOnce('plan');
    expect(result.status).toBe('completed');
    expectCollisionOrProcfs(warning?.messages.join('\n') ?? '');
  });

  it('stays silent when the commands directory is missing', async () => {
    const { result, warning } = await runOnce('auto');
    expect(result.status).toBe('completed');
    expect(warning).toBeUndefined();
  });

  it('rejects every command with a procfs warning when procfs is unreadable', async () => {
    writeCommand('deploy', 'Deploy body marker.');
    vi.spyOn(fs, 'readlinkSync').mockImplementation((() => {
      const error = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    }) as typeof fs.readlinkSync);
    let outcome;
    try {
      outcome = await runOnce('auto');
    } finally {
      vi.restoreAllMocks();
    }
    expect(outcome.result.status).toBe('completed');
    expect(outcome.warning?.messages.join('\n')).toContain(
      'commands directory requires readable /proc/self/fd to verify the directory.',
    );
    expect(JSON.stringify(events)).not.toContain('Deploy body marker.');
    expect(outcome.llm.requests[0]!.messages[0]!.content).not.toContain('Deploy body marker.');
  });
});
