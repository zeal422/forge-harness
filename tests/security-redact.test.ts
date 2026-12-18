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
      'keys/pgp.asc',
      'backup.gpg',
      'key',
      'private',
    ]) {
      expect(isCredentialPath(candidate), candidate).toBe(true);
    }
    for (const candidate of ['notes.txt', '.env.example', 'src/secretary-notes.md']) {
      expect(isCredentialPath(candidate), candidate).toBe(false);
    }
  });
  it('masks private-key blocks whole, including unterminated ones', () => {
    const body = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAA=';
    for (const header of [
      'OPENSSH PRIVATE KEY',
      'RSA PRIVATE KEY',
      'EC PRIVATE KEY',
      'ENCRYPTED PRIVATE KEY',
    ]) {
      const block = `-----BEGIN ${header}-----\n${body}\n-----END ${header}-----`;
      const masked = redactText(`before ${block} after`);
      expect(masked, header).not.toContain(body);
      expect(masked, header).not.toContain('BEGIN');
      expect(masked, header).toContain('[redacted]');
    }
    const pgp = `-----BEGIN PGP PRIVATE KEY BLOCK-----\n${body}\n-----END PGP PRIVATE KEY BLOCK-----`;
    expect(redactText(pgp)).not.toContain(body);
    const unterminated = `-----BEGIN RSA PRIVATE KEY-----\n${body}`;
    expect(redactText(unterminated)).not.toContain(body);
    expect(redactText(unterminated)).toContain('[redacted]');
    const ssh2 = `---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\n${body}\n---- END SSH2 ENCRYPTED PRIVATE KEY ----`;
    expect(redactText(ssh2)).not.toContain(body);
    const ssh2Unterminated = `---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\n${body}`;
    expect(redactText(ssh2Unterminated)).not.toContain(body);
    expect(redactText(ssh2Unterminated)).toContain('[redacted]');
    // Public keys are not secrets and pass through untouched.
    const pub = `-----BEGIN PUBLIC KEY-----\n${body}\n-----END PUBLIC KEY-----`;
    expect(redactText(pub)).toBe(pub);
  });

  it('does not end a PGP block at an END marker quoted in a Comment header', () => {
    const faked = [
      '-----BEGIN PGP PRIVATE KEY BLOCK-----',
      'Comment: -----END PGP PRIVATE KEY BLOCK-----',
      '',
      'pgpsecretbody123456',
      '-----END PGP PRIVATE KEY BLOCK-----',
      'after text',
    ].join('\n');
    const masked = redactText(faked);
    expect(masked).toBe('[redacted]\nafter text');
    expect(masked).not.toContain('pgpsecretbody123456');
    // A fake END with no real END after it masks to end of input.
    const noRealEnd = faked.replace('\n-----END PGP PRIVATE KEY BLOCK-----\nafter text', '');
    expect(redactText(noRealEnd)).toBe('[redacted]');
  });

  it('skips a malformed BEGIN header line without consuming a later block', () => {
    const malformedPublic =
      '-----BEGIN PUBLIC KEY\npublicbody\n-----BEGIN PRIVATE KEY-----\nprivsecretbody\n-----END PRIVATE KEY-----\nafter\n';
    const masked = redactText(malformedPublic);
    expect(masked).toContain('-----BEGIN PUBLIC KEY\npublicbody\n');
    expect(masked).not.toContain('privsecretbody');
    expect(masked).toContain('[redacted]');
    expect(masked).toContain('after');

    const pubBlock = '-----BEGIN PUBLIC KEY-----\npubbody\n-----END PUBLIC KEY-----';
    const malformedPrivate = `-----BEGIN PRIVATE KEY\nprivbody\n${pubBlock}\nafter\nmore text here\n`;
    expect(redactText(malformedPrivate)).toContain(pubBlock);
    expect(redactText(malformedPrivate)).toContain('more text here');
    // Headers at end of input with no trailing newline still parse.
    expect(redactText('-----BEGIN PUBLIC KEY-----')).toBe('-----BEGIN PUBLIC KEY-----');
    expect(redactText('x -----BEGIN PRIVATE KEY-----')).toBe('x [redacted]');
  });

  it('masks repeated unterminated BEGIN markers in linear time', () => {
    const repeated = '-----BEGIN RSA PRIVATE KEY-----\nshort\n'.repeat(4000);
    const startedAt = performance.now();
    const masked = redactText(repeated);
    expect(masked).toBe('[redacted]');
    expect(performance.now() - startedAt).toBeLessThan(2000);
  });

  it('masks credential-field array items and leaves credential-field scalars unchanged', () => {
    const safe = redactDeep({
      password: ['hunter2hunter2', 123456],
      token: true,
      secret: null,
    });
    expect(safe.password).toEqual(['[redacted]', '[redacted]']);
    expect(safe.token).toBe(true);
    expect(safe.secret).toBeNull();
  });

  it('masks an SSH2 private block after PEM public blocks and passes SSH2 public blocks through', () => {
    const pub =
      '-----BEGIN PUBLIC KEY-----\nMFwwDQYJKoZIhvcNAQEBBQADSwAwSAJB\n-----END PUBLIC KEY-----\n';
    const ssh2Pub =
      '---- BEGIN SSH2 PUBLIC KEY ----\nAAAAB3NzaC1yc2EAAAADAQABAAABAQ==\n---- END SSH2 PUBLIC KEY ----\n';
    const ssh2Priv =
      '---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\nssh2secretbody123\n---- END SSH2 ENCRYPTED PRIVATE KEY ----\n';
    expect(redactText(ssh2Pub.repeat(50))).toBe(ssh2Pub.repeat(50));
    const masked = redactText(pub.repeat(50) + ssh2Priv + ssh2Pub.repeat(5));
    expect(masked).not.toContain('ssh2secretbody123');
    expect(masked).toContain('[redacted]');
    expect(masked).toContain('BEGIN PUBLIC KEY');
    expect(masked).toContain('BEGIN SSH2 PUBLIC KEY');
  });

  it('scans repeated public-key blocks in linear time and still masks a later private block', () => {
    const pub =
      '-----BEGIN PUBLIC KEY-----\nMFwwDQYJKoZIhvcNAQEBBQADSwAwSAJB\n-----END PUBLIC KEY-----\n';
    const priv = '-----BEGIN PRIVATE KEY-----\nprivatesecretbody123\n-----END PRIVATE KEY-----\n';
    const input = pub.repeat(20000) + priv + pub.repeat(20);
    const startedAt = performance.now();
    const masked = redactText(input);
    expect(performance.now() - startedAt).toBeLessThan(2000);
    expect(masked).not.toContain('privatesecretbody123');
    expect(masked).toContain('[redacted]');
    expect(masked).toContain('BEGIN PUBLIC KEY');
    expect(masked.startsWith(pub.repeat(20))).toBe(true);
  });

  it('masks bare hex only inside credential-file reads', () => {
    const hex64 = '0123456789abcdef'.repeat(4);
    expect(redactText(hex64, { maskAllAssignments: true })).toBe('[redacted]');
    expect(redactText(`0x${hex64}`, { maskAllAssignments: true })).toBe('[redacted]');
    expect(redactText(`0X${hex64}`, { maskAllAssignments: true })).toBe('[redacted]');
    expect(redactText(`prefix${hex64}`, { maskAllAssignments: true })).not.toContain(hex64);
    expect(redactText(`key material: ${hex64}`, { maskAllAssignments: true })).not.toContain(hex64);
    // Ordinary output keeps commit-SHA-shaped hex readable.
    const sha = '0123456789abcdef0123456789abcdef01234567';
    expect(redactText(sha)).toBe(sha);
    expect(redactText(hex64)).toBe(hex64);
  });

  it('masks credential-named fields in structured data', () => {
    const safe = redactDeep({
      apiKey: 'customvalue123456',
      password: 'hunter2hunter2',
      access_token: 'tokencustom123456',
      nested: {
        secret: 'shhsecret123456',
        values: ['plainvalue123'],
        max_tokens: 4096,
        prompt_tokens: 128,
        access_token_expires_at: 1734023456,
      },
      password_pin: 1234,
      token_count: 42,
      command: 'deploy prod',
      token_type: 'Bearer',
      token_endpoint_auth_method: 'client_secret_basic',
    });
    expect(safe.apiKey).toBe('[redacted]');
    expect(safe.password).toBe('[redacted]');
    expect(safe.access_token).toBe('[redacted]');
    expect(safe.nested.secret).toBe('[redacted]');
    expect(safe.nested.max_tokens).toBe(4096);
    expect(safe.nested.prompt_tokens).toBe(128);
    expect(safe.nested.access_token_expires_at).toBe(1734023456);
    expect(safe.password_pin).toBe('[redacted]');
    expect(safe.token_count).toBe(42);
    expect(safe.token_type).toBe('Bearer');
    expect(safe.token_endpoint_auth_method).toBe('client_secret_basic');
    expect(safe.command).toBe('deploy prod');
    expect(JSON.stringify(safe)).not.toContain('customvalue123456');
  });

  it('masks numeric-only token credentials while preserving known counters', () => {
    const safe = redactDeep({
      access_token: '123456789012',
      refresh_token: '123456',
      id_token: '999888777',
      auth_token: '111222333',
      token: '424242',
      one_time_token: '654321',
      max_tokens: 4096,
      prompt_tokens: '12345678',
      access_token_expires_at: 1734023456,
      token_count: 42,
    });
    expect(safe.access_token).toBe('[redacted]');
    expect(safe.refresh_token).toBe('[redacted]');
    expect(safe.id_token).toBe('[redacted]');
    expect(safe.auth_token).toBe('[redacted]');
    expect(safe.token).toBe('[redacted]');
    expect(safe.one_time_token).toBe('[redacted]');
    expect(safe.max_tokens).toBe(4096);
    expect(safe.prompt_tokens).toBe('12345678');
    expect(safe.access_token_expires_at).toBe(1734023456);
    expect(safe.token_count).toBe(42);
    expect(redactText('access_token: 123456789012')).toBe('access_token: [redacted]');
    expect(redactDeep({ otp_count: '123456' }).otp_count).toBe('[redacted]');
    expect(redactDeep({ verification_code_count: '123456' }).verification_code_count).toBe(
      '123456',
    );
    expect(redactDeep({ refresh_token_expires: '1734023456' }).refresh_token_expires).toBe(
      '1734023456',
    );
    expect(redactDeep({ access_token_expires: '1734023456' }).access_token_expires).toBe(
      '1734023456',
    );
  });

  it('preserves camelCase and supported-list OIDC metadata', () => {
    const safe = redactDeep({
      tokenType: 'Bearer',
      tokenEndpointAuthMethod: 'client_secret_basic',
      token_endpoint_auth_methods_supported: ['client_secret_basic'],
      id_token_signing_alg_values_supported: ['RS256'],
      reasoning_tokens: 42,
      cached_tokens: '12345678',
    });
    expect(safe.tokenType).toBe('Bearer');
    expect(safe.tokenEndpointAuthMethod).toBe('client_secret_basic');
    expect(safe.token_endpoint_auth_methods_supported).toEqual(['client_secret_basic']);
    expect(safe.id_token_signing_alg_values_supported).toEqual(['RS256']);
    expect(safe.reasoning_tokens).toBe(42);
    expect(safe.cached_tokens).toBe('12345678');
    expect(redactText('authorization_endpoint: https://idp.example/authorize')).toBe(
      'authorization_endpoint: https://idp.example/authorize',
    );
    expect(redactText('token_type: client_secret_basic')).toBe('token_type: client_secret_basic');
  });

  it('preserves camelCase digit counters and masks credential fields with metadata fragments', () => {
    const safe = redactDeep({
      maxTokens: '4096',
      accessTokenExpiresAt: 1734023456,
      tokenCount: 42,
      promptTokens: '12345678',
    });
    expect(safe.maxTokens).toBe('4096');
    expect(safe.accessTokenExpiresAt).toBe(1734023456);
    expect(safe.tokenCount).toBe(42);
    expect(safe.promptTokens).toBe('12345678');
    expect(redactText('maxTokens: 12345678')).toBe('maxTokens: 12345678');
    expect(redactDeep({ maxTokens: '123456' }, { secrets: ['123456'] }).maxTokens).toBe(
      '[redacted]',
    );
    // Metadata fragments mid-name do not exempt credential fields.
    const frag = redactDeep({
      token_endpoint_client_secret: 'leakedsecretvalue1',
      token_type_secret: 'leakedsecretvalue2',
      token_endpoint: 'https://idp.example/token',
    });
    expect(frag.token_endpoint_client_secret).toBe('[redacted]');
    expect(frag.token_type_secret).toBe('[redacted]');
    expect(redactText('token_endpoint_client_secret: leakedsecretvalue1')).toBe(
      'token_endpoint_client_secret: [redacted]',
    );
    expect(frag.token_endpoint).toBe('https://idp.example/token');
  });

  it('preserves OIDC endpoint metadata fields', () => {
    const safe = redactDeep({
      authorization_endpoint: 'https://idp.example.com/oauth2/authorize',
      token_endpoint: 'https://idp.example.com/oauth2/token',
      authorization: 'Bearer abcdefghijklmnop',
      access_token: 'realtoken123456',
    });
    expect(safe.authorization_endpoint).toBe('https://idp.example.com/oauth2/authorize');
    expect(safe.token_endpoint).toBe('https://idp.example.com/oauth2/token');
    expect(safe.authorization).toBe('[redacted]');
    expect(safe.access_token).toBe('[redacted]');
  });

  it('carries credential status through nested containers and masks configured digit secrets', () => {
    const safe = redactDeep(
      {
        password: { value: 'customsecret123', hint: 'visible-field' },
        credentials: { note: 'customsecret123', token_count: 7 },
        max_tokens: '12345678',
      },
      { secrets: ['12345678'] },
    );
    expect(safe.password.value).toBe('[redacted]');
    expect(safe.password.hint).toBe('[redacted]');
    expect(safe.credentials.note).toBe('[redacted]');
    expect(safe.credentials.token_count).toBe(7);
    expect(safe.max_tokens).toBe('[redacted]');
    const unconfigured = redactDeep({ max_tokens: '12345678' });
    expect(unconfigured.max_tokens).toBe('12345678');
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

  it('redacts explicit reads of private-key files', async () => {
    const body = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ==';
    fs.writeFileSync(
      path.join(workspace, 'id_rsa'),
      `-----BEGIN OPENSSH PRIVATE KEY-----\n${body}\n-----END OPENSSH PRIVATE KEY-----\n`,
    );
    const llm = new ScriptedLLM([
      { calls: [call('c4', 'read_file', { path: 'id_rsa' })] },
      { text: 'done' },
    ]);
    await runAgentLoop(deps(llm));
    const stored = store
      .getSession(sessionId)!
      .messages.flatMap((message) => message.toolCalls)
      .find((entry) => entry.id === 'c4')!;
    expect(stored.result).not.toContain(body);
    expect(stored.result).not.toContain('OPENSSH PRIVATE KEY');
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
    // Non-string entries from malformed getters are skipped, not fatal.
    const junk = [null, undefined, 123456, { length: 9 }] as never[];
    expect(
      redactText('hello long-enough-secret end', { secrets: [...junk, 'long-enough-secret'] }),
    ).toBe('hello [redacted] end');
    expect(
      redactDeep({ token: '12345678', max_tokens: '87654321' }, { secrets: [...junk, '12345678'] }),
    ).toEqual({ token: '[redacted]', max_tokens: '87654321' });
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

  it('keeps env secrets when the store fails and skips only the failing credential', () => {
    const previous = process.env.FORGE_ACCESS_TOKEN;
    process.env.FORGE_ACCESS_TOKEN = 'permsecretvalue123';
    try {
      const listingFails = {
        listProviderCredentials: () => {
          throw new Error('db gone');
        },
        getProviderCredential: () => null,
      };
      expect(collectConfiguredSecrets(listingFails)).toContain('permsecretvalue123');

      const oneFails = {
        listProviderCredentials: () => [{ providerId: 'a' }, { providerId: 'b' }],
        getProviderCredential: (providerId: string) => {
          if (providerId === 'a') throw new Error('decrypt failed');
          return { apiKey: 'sk-b-secret-123456' };
        },
      };
      const secrets = collectConfiguredSecrets(oneFails);
      expect(secrets).toContain('permsecretvalue123');
      expect(secrets).toContain('sk-b-secret-123456');
    } finally {
      if (previous === undefined) delete process.env.FORGE_ACCESS_TOKEN;
      else process.env.FORGE_ACCESS_TOKEN = previous;
    }
  });
});
