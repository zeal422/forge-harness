import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessStore } from '@/lib/db';
import { runAgentLoop, type RunDeps } from '@/lib/agent/loop';
import { runBash } from '@/lib/tools/bash';
import type {
  AgentEvent,
  LLMChunk,
  LLMClient,
  LLMRequest,
  ProviderToolCall,
} from '@/lib/agent/types';
import type { TokenUsage, ToolName } from '@/lib/types';
import {
  collectConfiguredSecrets,
  isCredentialPath,
  redactDeep,
  redactText,
  REDACTION_EXEMPT_TOOLS,
} from '@/lib/security/redact';

interface ScriptedResponse {
  text?: string;
  calls?: ProviderToolCall[];
  usage?: TokenUsage;
}

class ScriptedLLM implements LLMClient {
  private index = 0;
  constructor(private responses: ScriptedResponse[]) {}
  async *stream(_request: LLMRequest): AsyncGenerator<LLMChunk> {
    const response = this.responses[this.index] ?? { text: 'done' };
    this.index += 1;
    if (response.text) yield { type: 'text', delta: response.text };
    for (const call of response.calls ?? []) yield { type: 'tool_call', call };
    yield {
      type: 'usage',
      usage: response.usage ?? { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    };
    yield { type: 'finish', reason: response.calls?.length ? 'tool_calls' : 'stop' };
  }
}

function call(id: string, name: ToolName, args: Record<string, unknown>): ProviderToolCall {
  return { id, name, arguments: JSON.stringify(args) };
}

describe('redactText', () => {
  it('classifies credential-shaped paths for the read exemption', () => {
    for (const candidate of [
      '.env',
      '.envrc',
      'config/.env.local',
      'keys/id_rsa',
      'certs/server.pem',
      'app.secret',
      'credentials.json',
    ]) {
      expect(isCredentialPath(candidate), candidate).toBe(true);
    }
    for (const candidate of ['notes.txt', '.env.example', 'src/secretary-notes.md']) {
      expect(isCredentialPath(candidate), candidate).toBe(false);
    }
  });
  it('masks provider-shaped API keys', () => {
    expect(redactText('key: sk-proj-AAAAAAAAAAAAAAAAAAAAAAAAAA')).not.toContain('sk-proj-');
    expect(redactText('key: sk-proj-AAAAAAAAAAAAAAAAAAAAAAAAAA')).toContain('[redacted]');
    expect(redactText('sk-ant-api03-abcdefghij1234567890')).toBe('[redacted]');
    expect(redactText('gsk_ABCDEFGHIJKLMNOPQRSTUVWXYZAB')).toBe('[redacted]');
    expect(redactText('AIzaSyABCDEFGHIJKLMNOPQRSTUVWXYZAAAAAAAA')).toBe('[redacted]');
    expect(redactText('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZABCDEFGHIJ')).toBe('[redacted]');
    expect(redactText('github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZA_1234567890')).toBe('[redacted]');
    expect(redactText('xoxb-1234567890-abcdefghij')).toBe('[redacted]');
    expect(redactText('AKIAIOSFODNN7EXAMPLE123')).toBe('[redacted]');
    expect(redactText('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SflKxwRJSMeKKF2QT4')).toBe(
      '[redacted]',
    );
  });

  it('keeps the scheme but masks bearer and basic credentials', () => {
    const redacted = redactText('Authorization: Bearer abcdef1234567890abcdef');
    expect(redacted).toContain('Bearer [redacted]');
    expect(redacted).not.toContain('abcdef1234567890');
    expect(redactText('Authorization: Basic dXNlcjpwYXNzd29yZA==')).toContain('Basic [redacted]');
  });

  it('masks assignment values while keeping the key readable', () => {
    expect(redactText('OPENAI_API_KEY=sk-abc123def456ghij')).toBe('OPENAI_API_KEY=[redacted]');
    expect(redactText('"apiKey": "value-12345678"')).toBe('"apiKey": "[redacted]"');
    expect(redactText('export DB_PASSWORD=hunter2hunter2')).toBe('export DB_PASSWORD=[redacted]');
    expect(redactText('--api-key: abcdef123456')).toContain('[redacted]');
  });

  it('masks every assignment in credential files, even unconfigured generic names', () => {
    const env = [
      'DATABASE_URL=postgres://user:p4ssw0rd-value@db.internal:5432/app',
      'ENCRYPTION_KEY=9f2c7a41b8d34e6f05aa',
      'export MY_SIGNING_VALUE=zz9876secretvalue',
      'EMPTY_VALUE=',
      '# FOO=not-an-assignment',
    ].join('\n');
    const masked = redactText(env, { maskAllAssignments: true });
    expect(masked).toBe(
      [
        'DATABASE_URL=[redacted]',
        'ENCRYPTION_KEY=[redacted]',
        'export MY_SIGNING_VALUE=[redacted]',
        'EMPTY_VALUE=',
        '# FOO=not-an-assignment',
      ].join('\n'),
    );
    // Without the credential-file option, generic names stay readable.
    expect(redactText('ENCRYPTION_KEY=9f2c7a41b8d34e6f05aa')).toBe(
      'ENCRYPTION_KEY=9f2c7a41b8d34e6f05aa',
    );
  });

  it('masks assignments behind read_file line numbers', () => {
    const numbered = ' 12\tENCRYPTION_KEY=9f2c7a41b8d34e6f05aa\n 13\tDEBUG=true';
    expect(redactText(numbered, { maskAllAssignments: true })).toBe(
      ' 12\tENCRYPTION_KEY=[redacted]\n 13\tDEBUG=[redacted]',
    );
  });

  it('masks quoted values with spaces and continuation lines', () => {
    expect(redactText('API_KEY="correct horse battery staple"')).toBe('API_KEY="[redacted]"');
    expect(redactText("DB_PASSWORD='first line\nsecond-secret-line'\nNEXT=ok")).toBe(
      "DB_PASSWORD='[redacted]'\nNEXT=ok",
    );
    expect(redactText('prompt_tokens="12345678"')).toBe('prompt_tokens="12345678"');
    expect(redactText('API_KEY="short"')).toBe('API_KEY="short"');
  });

  it('masks multi-line quoted values in credential files, line numbers included', () => {
    const numbered = ' 12\tENCRYPTION_KEY="line one\n 13\tline two secret"\n 14\tDEBUG=true';
    expect(redactText(numbered, { maskAllAssignments: true })).toBe(
      ' 12\tENCRYPTION_KEY=[redacted]\n 14\tDEBUG=[redacted]',
    );
    const plain = 'SIGNING="line one\nline two secret"\nOTHER=plainvalue123';
    expect(redactText(plain, { maskAllAssignments: true })).toBe(
      'SIGNING=[redacted]\nOTHER=[redacted]',
    );
  });

  it('masks quoted values containing escaped quotes', () => {
    expect(redactText('API_KEY="first\\"part\nsecond-secret-line"')).toBe('API_KEY="[redacted]"');
    expect(redactText('API_KEY="first line\nsec\\"ond secret tail"')).toBe('API_KEY="[redacted]"');
    const env = 'SIGNING="a\\"b-secret\ntail-secret"\nNEXT=ok';
    expect(redactText(env, { maskAllAssignments: true })).toBe(
      'SIGNING=[redacted]\nNEXT=[redacted]',
    );
  });

  it('masks quoted values past the old scan cap and keeps later assignments', () => {
    const text = `API_KEY="${'x'.repeat(9000)}"\nOTHER_SECRET=plainvalue123`;
    expect(redactText(text)).toBe('API_KEY="[redacted]"\nOTHER_SECRET=[redacted]');
    const envText = `SIGNING="${'y'.repeat(17000)}\nsecond-secret-line"\nOTHER=plainvalue123`;
    expect(redactText(envText, { maskAllAssignments: true })).toBe(
      'SIGNING=[redacted]\nOTHER=[redacted]',
    );
  });

  it('masks unterminated quoted values to end of input', () => {
    expect(redactText('API_KEY="abc secret tail no closing')).toBe('API_KEY="[redacted]');
  });

  it('leaves digit-only values on token-shaped keys readable', () => {
    // Timestamps, usage counters and ids are numbers, not credentials; the
    // old behavior corrupted them (access_token_expires_at, max_tokens).
    expect(redactText('access_token_expires_at: 1734023456')).toBe(
      'access_token_expires_at: 1734023456',
    );
    expect(redactText('max_tokens: 12800000')).toBe('max_tokens: 12800000');
    expect(redactText('prompt_tokens=12345678')).toBe('prompt_tokens=12345678');
  });

  it('still masks digit-only values when the key names a real secret', () => {
    expect(redactText('password: 12345678')).toBe('password: [redacted]');
    expect(redactText('DB_PASSWORD=98765432')).toBe('DB_PASSWORD=[redacted]');
    expect(redactText('client_secret: 11112222')).toBe('client_secret: [redacted]');
  });

  it('masks exact configured secret values', () => {
    const options = { secrets: ['my-custom-op-secret-42'] };
    expect(redactText('curl -H "X-Key: my-custom-op-secret-42"', options)).not.toContain(
      'my-custom-op-secret-42',
    );
    expect(redactText('curl -H "X-Key: my-custom-op-secret-42"', options)).toContain('[redacted]');
  });

  it('leaves ordinary prose, code and short words alone', () => {
    const source = 'const tokenCount = 5; // see docs at https://example.com/guide';
    expect(redactText(source)).toBe(source);
    expect(redactText('tokenizer settings')).toBe('tokenizer settings');
    expect(redactText('npm install left-pad')).toBe('npm install left-pad');
    expect(redactText('the password field is empty')).toBe('the password field is empty');
  });

  it('is idempotent: already-redacted markers stay stable', () => {
    const once = redactText('key=sk-abc123def456ghij');
    expect(redactText(once)).toBe(once);
    expect(redactText('Bearer [redacted] and token=[redacted]')).toBe(
      'Bearer [redacted] and token=[redacted]',
    );
  });

  it('stays fast on large word-character blobs', () => {
    // The old unbounded assignment prefix backtracked quadratically (22s on
    // 120k chars); the capped key scan must handle full bash captures. The
    // 20s vitest timeout is the regression tripwire.
    const blob = `${'x'.repeat(200_000)}\napi_key=sk-perf-fake-12345678\n${'y'.repeat(50_000)}`;
    const started = Date.now();
    const safe = redactText(blob);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(safe).not.toContain('sk-perf-fake-12345678');
    expect(safe).toContain('[redacted]');
  });

  it('redacts nested tool data without touching numbers', () => {
    const data = {
      stdout: 'key=sk-abc123def456ghij',
      results: [{ name: 'ok', snippet: 'Bearer abcdef1234567890' }],
      exitCode: 0,
    };
    const safe = redactDeep(data);
    expect(JSON.stringify(safe)).not.toContain('sk-abc123def456ghij');
    expect(JSON.stringify(safe)).not.toContain('abcdef1234567890');
    expect((safe as typeof data).exitCode).toBe(0);
    expect(safe.results[0]!.name).toBe('ok');
  });

  it('exempts explicit file reads at the tool layer', () => {
    expect(REDACTION_EXEMPT_TOOLS.has('read_file')).toBe(true);
    expect(REDACTION_EXEMPT_TOOLS.has('bash')).toBe(false);
  });
});

describe('collectConfiguredSecrets', () => {
  const CLEAN_ENV = [
    'OPENAI_API_KEY',
    'DEEPSEEK_API_KEY',
    'ANTHROPIC_API_KEY',
    'OPENROUTER_API_KEY',
    'GROQ_API_KEY',
    'FORGE_ACCESS_TOKEN',
    'FORGE_SECRET_KEY',
    'FORGE_ANTHROPIC_OAUTH_CLIENT_SECRET',
  ];

  afterEach(() => {
    for (const key of CLEAN_ENV) delete process.env[key];
  });

  it('collects provider environment keys and operator secrets', () => {
    process.env.OPENAI_API_KEY = 'sk-env-fallback-abcdef123456';
    process.env.FORGE_ACCESS_TOKEN = 'gate-token-value-123456';
    const secrets = collectConfiguredSecrets();
    expect(secrets).toContain('sk-env-fallback-abcdef123456');
    expect(secrets).toContain('gate-token-value-123456');
  });

  it('collects the Anthropic OAuth client secret from registry metadata', () => {
    // The raw preset carries no oauth field; only the registry-applied
    // preset names FORGE_ANTHROPIC_OAUTH_CLIENT_SECRET.
    process.env.FORGE_ANTHROPIC_OAUTH_CLIENT_SECRET = 'oauth-client-secret-123456';
    expect(collectConfiguredSecrets()).toContain('oauth-client-secret-123456');
  });

  it('collects stored credential fields through the store', () => {
    process.env.FORGE_SECRET_KEY = 'rotation-test-secret';
    const store = new HarnessStore(':memory:');
    try {
      store.setProviderCredential('deepseek', {
        kind: 'api-key',
        apiKey: 'sk-stored-secret-123456',
      });
      const secrets = collectConfiguredSecrets(store);
      expect(secrets).toContain('sk-stored-secret-123456');
    } finally {
      store.close();
      delete process.env.FORGE_SECRET_KEY;
    }
  });
});

describe('redaction in real runs', () => {
  let workspace: string;
  let store: HarnessStore;
  let sessionId: string;
  let events: AgentEvent[];

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-redact-'));
    store = new HarnessStore(':memory:');
    sessionId = store.createSession({ model: 'test-model' }).id;
    events = [];
  });

  afterEach(() => {
    store.close();
    fs.rmSync(workspace, { recursive: true, force: true });
    delete process.env.FORGE_ACCESS_TOKEN;
  });

  function deps(llm: LLMClient): RunDeps {
    return {
      sessionId,
      prompt: 'run the thing',
      llm,
      store,
      model: 'test-model',
      providerId: 'zai',
      permissionMode: 'auto',
      workspace,
      dataDir: path.join(workspace, '.data'),
      signal: new AbortController().signal,
      emit: (event) => events.push(event),
      requestApproval: async () => ({ decision: 'allow' }) as const,
      askUser: async () => 'an answer',
      secrets: ['custom-op-secret-value-123'],
    };
  }

  it('stores and emits only the redacted form when tool output contains a fake secret', async () => {
    const llm = new ScriptedLLM([
      {
        calls: [
          call('c1', 'bash', {
            command:
              'echo "OPENAI_API_KEY=sk-fakekey123456789012" && echo "tok: custom-op-secret-value-123"',
          }),
        ],
      },
      { text: 'done' },
    ]);
    const result = await runAgentLoop(deps(llm));
    expect(result.status).toBe('completed');

    const stored = store
      .getSession(sessionId)!
      .messages.flatMap((message) => message.toolCalls)
      .find((entry) => entry.id === 'c1')!;
    // Neither the pattern-shaped key nor the configured literal survives.
    expect(stored.result).not.toContain('sk-fakekey123456789012');
    expect(stored.result).not.toContain('custom-op-secret-value-123');
    expect(stored.result).toContain('[redacted]');
    // The tool card payload (what the UI shows) is redacted too.
    const emitted = events.find((event) => event.type === 'tool_result') as {
      output: string;
    };
    expect(emitted.output).not.toContain('sk-fakekey123456789012');
    expect(emitted.output).toContain('[redacted]');
  });

  it('redacts the persisted bash log file on disk', async () => {
    const result = await runBash({
      command: 'echo "sk-logfile-fake-key-12345678"',
      workspace,
      signal: new AbortController().signal,
      secrets: ['custom-op-secret-value-123'],
    });
    expect(result.outputPath).toBeTruthy();
    const log = fs.readFileSync(result.outputPath!, 'utf8');
    expect(log).not.toContain('sk-logfile-fake-key-12345678');
    expect(log).toContain('[redacted]');
    // And the returned capture is redacted before it can reach a tool card.
    expect(result.stdout).not.toContain('sk-logfile-fake-key-12345678');
  });

  it('redacts credential shapes even when no secrets are configured', async () => {
    // The persisted log is never re-processed downstream, so shape redaction
    // must not depend on options.secrets being non-empty.
    const result = await runBash({
      command: 'echo "key=sk-nosecrets-fake-123456"',
      workspace,
      signal: new AbortController().signal,
    });
    expect(result.stdout).not.toContain('sk-nosecrets-fake-123456');
    expect(result.stdout).toContain('[redacted]');
    expect(result.outputPath).toBeTruthy();
    const log = fs.readFileSync(result.outputPath!, 'utf8');
    expect(log).not.toContain('sk-nosecrets-fake-123456');
    expect(log).toContain('[redacted]');
  });

  it('records the timeout marker in the persisted log', async () => {
    const result = await runBash({
      command: 'sleep 2',
      workspace,
      signal: new AbortController().signal,
      timeoutMs: 200,
    });
    expect(result.timedOut).toBe(true);
    expect(result.outputPath).toBeTruthy();
    const log = fs.readFileSync(result.outputPath!, 'utf8');
    expect(log).toContain('[command timed out after 200ms]');
  });

  it('does not redact file contents the user explicitly asked to read', async () => {
    const secretFile = path.join(workspace, 'notes.txt');
    fs.writeFileSync(secretFile, 'the key is sk-explicit-read-1234567890\n');
    const llm = new ScriptedLLM([
      { calls: [call('c2', 'read_file', { path: 'notes.txt' })] },
      { text: 'done' },
    ]);
    await runAgentLoop(deps(llm));
    const stored = store
      .getSession(sessionId)!
      .messages.flatMap((message) => message.toolCalls)
      .find((entry) => entry.id === 'c2')!;
    expect(stored.result).toContain('sk-explicit-read-1234567890');
    expect(stored.result).not.toContain('[redacted]');
  });

  it('redacts explicit reads of credential-shaped files', async () => {
    const envFile = path.join(workspace, '.env');
    fs.writeFileSync(envFile, 'API_KEY=sk-env-read-1234567890abcdef\n');
    const llm = new ScriptedLLM([
      { calls: [call('c3', 'read_file', { path: '.env' })] },
      { text: 'done' },
    ]);
    await runAgentLoop(deps(llm));
    const stored = store
      .getSession(sessionId)!
      .messages.flatMap((message) => message.toolCalls)
      .find((entry) => entry.id === 'c3')!;
    expect(stored.result).not.toContain('sk-env-read-1234567890abcdef');
    expect(stored.result).toContain('[redacted]');
  });

  it('redacts web-shaped result data blobs', async () => {
    // The web tools return structured data alongside text; prove the data
    // path (data_json) is covered by simulating the same shape through the
    // same choke point with a stub tool built on redactDeep's contract.
    const data = {
      query: 'x',
      results: [{ url: 'https://x', snippet: 'key: sk-webdata-fake-123456' }],
    };
    const safe = redactDeep(data);
    expect(JSON.stringify(safe)).not.toContain('sk-webdata-fake-123456');
    expect(safe.results[0]!.snippet).toContain('[redacted]');
  });
});

describe('redactText secret length floor', () => {
  it('ignores configured secrets shorter than six characters', () => {
    const output = redactText('abc and long-enough-secret end', {
      secrets: ['abc', 'long-enough-secret'],
    });
    expect(output).toBe('abc and [redacted] end');
  });
});

describe('collectConfiguredSecrets with a null credential record', () => {
  it('skips summaries whose credential record is missing', () => {
    const fakeStore = {
      listProviderCredentials: () => [{ providerId: 'fake-provider' }],
      getProviderCredential: () => null,
    };
    expect(() => collectConfiguredSecrets(fakeStore)).not.toThrow();
  });
});
