import { afterEach, describe, expect, it, vi } from 'vitest';
import { HarnessStore } from '@/lib/db';
import {
  collectGuardedSecrets,
  createRunSecretGetter,
  maskUrlPasswordsDeep,
  redactStoredToolCall,
  redactToolArgs,
  resolveSecrets,
} from '@/lib/agent/run-secrets';
import { collectConfiguredSecrets } from '@/lib/security/redact';
import type { ToolCallRecord } from '@/lib/types';

const collectorControl = vi.hoisted(() => ({ throwNext: false }));

type Collector = (store?: {
  listProviderCredentials(): Array<{ providerId: string }>;
  getProviderCredential(providerId: string): unknown;
}) => string[];

vi.mock('@/lib/security/redact', async (importOriginal) => {
  const actual = (await importOriginal()) as unknown as {
    collectConfiguredSecrets: Collector;
  } & Record<string, unknown>;
  return {
    ...actual,
    collectConfiguredSecrets: (...args: Parameters<Collector>) => {
      if (collectorControl.throwNext) throw new Error('collector down');
      return actual.collectConfiguredSecrets(...args);
    },
  };
});

const HEX64 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

let savedToken: string | undefined;
let tokenSaved = false;

function setToken(value: string | undefined): void {
  if (!tokenSaved) {
    savedToken = process.env.FORGE_ACCESS_TOKEN;
    tokenSaved = true;
  }
  if (value === undefined) delete process.env.FORGE_ACCESS_TOKEN;
  else process.env.FORGE_ACCESS_TOKEN = value;
}

afterEach(() => {
  if (tokenSaved) {
    if (savedToken !== undefined) process.env.FORGE_ACCESS_TOKEN = savedToken;
    else delete process.env.FORGE_ACCESS_TOKEN;
  }
  savedToken = undefined;
  tokenSaved = false;
  collectorControl.throwNext = false;
  vi.restoreAllMocks();
});

function toolCall(overrides: Partial<ToolCallRecord>): ToolCallRecord {
  return {
    id: 'c1',
    toolCallInstanceId: 'c1',
    messageId: 'm1',
    tool: 'bash',
    args: {},
    status: 'success',
    result: null,
    data: null,
    durationMs: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('resolveSecrets', () => {
  it('passes array entries through, filtering non-strings and short values', () => {
    expect(
      resolveSecrets(['validsecret1', 42, null, 'short', 'anothersecret2', undefined]),
    ).toEqual(['validsecret1', 'anothersecret2']);
  });

  it('resolves getter form', () => {
    expect(resolveSecrets(() => ['gettersecret1', 'tiny'])).toEqual(['gettersecret1']);
  });

  it('falls back to the guarded collector for throwing, undefined, and malformed values', () => {
    const sentinel = 'fallbacksentinel99';
    setToken(sentinel);
    expect(resolveSecrets(undefined).some((value) => value === sentinel)).toBe(true);
    expect(
      resolveSecrets(() => {
        throw new Error('getter boom');
      }).some((value) => value === sentinel),
    ).toBe(true);
    expect(resolveSecrets('not-an-array').some((value) => value === sentinel)).toBe(true);
    expect(resolveSecrets(123).some((value) => value === sentinel)).toBe(true);
    expect(resolveSecrets({}).some((value) => value === sentinel)).toBe(true);
    expect(resolveSecrets(() => 'nope').some((value) => value === sentinel)).toBe(true);
    // The sentinel participates in text redaction through the fallback set.
    const fallback = resolveSecrets(() => {
      throw new Error('getter boom');
    });
    expect(fallback).toContain(sentinel);
  });
});

describe('createRunSecretGetter', () => {
  it('reuses the TTL cache, force-refreshes, and unions across rotation', () => {
    const store = new HarnessStore(':memory:');
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      setToken('firstrotatedsecret1');
      const getter = createRunSecretGetter(store);
      const first = getter();
      expect(first).toContain('firstrotatedsecret1');
      setToken('secondrotatedsecret2');
      // Within the TTL the cached set is reused.
      expect(getter()).toEqual(first);
      expect(getter()).not.toContain('secondrotatedsecret2');
      // Forced refresh picks up the new value and keeps the prior one.
      const forced = getter(true);
      expect(forced).toContain('firstrotatedsecret1');
      expect(forced).toContain('secondrotatedsecret2');
      // Rotating away and forcing again still retains both observed values.
      setToken(undefined);
      const afterRotation = getter(true);
      expect(afterRotation).toContain('firstrotatedsecret1');
      expect(afterRotation).toContain('secondrotatedsecret2');
      // Past the TTL a plain call refreshes too.
      now += 31_000;
      setToken('thirdrotatedsecret3');
      expect(getter()).toContain('thirdrotatedsecret3');
    } finally {
      store.close();
    }
  });

  it('never throws through a broken store and keeps env secrets', () => {
    const sentinel = 'getterbrokensentinel1';
    setToken(sentinel);
    const broken = {
      listProviderCredentials() {
        throw new Error('store unavailable');
      },
      getProviderCredential() {
        throw new Error('decrypt unavailable');
      },
    };
    const getter = createRunSecretGetter(broken as never);
    expect(() => getter(true)).not.toThrow();
    expect(getter(true)).toContain(sentinel);
  });

  it('retains prior values when collection itself throws', () => {
    const store = new HarnessStore(':memory:');
    try {
      setToken('priorguardsecret99');
      const getter = createRunSecretGetter(store);
      expect(getter()).toContain('priorguardsecret99');
      collectorControl.throwNext = true;
      expect(() => getter(true)).not.toThrow();
      expect(getter(true)).toContain('priorguardsecret99');
      collectorControl.throwNext = false;
      expect(getter(true)).toContain('priorguardsecret99');
    } finally {
      collectorControl.throwNext = false;
      store.close();
    }
  });
});

describe('collectGuardedSecrets', () => {
  it('collects env and observed values through a working store', () => {
    const sentinel = 'guardedworkingsecret1';
    setToken(sentinel);
    const store = new HarnessStore(':memory:');
    try {
      expect(collectGuardedSecrets(store)).toContain(sentinel);
      expect(collectGuardedSecrets()).toContain(sentinel);
    } finally {
      store.close();
    }
  });

  it('keeps env secrets when the store listing throws', () => {
    const sentinel = 'guardedthrowingsecret1';
    setToken(sentinel);
    const broken = {
      listProviderCredentials() {
        throw new Error('store unavailable');
      },
      getProviderCredential() {
        return null;
      },
    };
    expect(collectGuardedSecrets(broken as never)).toContain(sentinel);
    expect(collectConfiguredSecrets()).toContain(sentinel);
  });

  it('returns no secrets instead of throwing when collection itself throws', () => {
    const store = new HarnessStore(':memory:');
    try {
      collectorControl.throwNext = true;
      expect(() => collectGuardedSecrets(store)).not.toThrow();
      expect(collectGuardedSecrets(store)).toEqual([]);
    } finally {
      collectorControl.throwNext = false;
      store.close();
    }
  });
});

describe('redactToolArgs', () => {
  it('masks generic assignments for credential path args without touching other paths', () => {
    const content = `MY_SETTING=opaque-value-123\nENCRYPTION_KEY=${HEX64}`;
    const envArgs = redactToolArgs({ path: '.env', content }, []);
    expect(JSON.stringify(envArgs)).not.toContain('opaque-value-123');
    expect(JSON.stringify(envArgs)).not.toContain(HEX64);
    expect(JSON.stringify(envArgs)).toContain('[redacted]');

    const aliasArgs = redactToolArgs({ file_path: '.env', content }, []);
    expect(JSON.stringify(aliasArgs)).not.toContain('opaque-value-123');
    expect(JSON.stringify(aliasArgs)).not.toContain(HEX64);

    const plain = redactToolArgs({ path: 'notes.txt', content: 'MY_SETTING=opaque-value-123' }, []);
    expect(JSON.stringify(plain)).toContain('MY_SETTING=opaque-value-123');
  });

  it('masks configured secrets for ordinary paths', () => {
    const secret = 'argconfiguredsecret1';
    const redacted = redactToolArgs({ path: 'notes.txt', content: `token ${secret}` }, [secret]);
    expect(JSON.stringify(redacted)).not.toContain(secret);
  });
});

describe('redactStoredToolCall', () => {
  const secret = 'storedconfiguredsecret1';

  it('redacts args for every tool and non-exempt results', () => {
    const original = toolCall({
      tool: 'bash',
      args: { command: `echo ${secret}` },
      result: `ran ${secret}`,
      data: { stdout: secret, nested: { stdout: `deep ${secret}` }, list: [{ stdout: secret }] },
    });
    const redacted = redactStoredToolCall(original, [secret]);
    expect(JSON.stringify(redacted.args)).not.toContain(secret);
    expect(redacted.result).not.toContain(secret);
    expect(JSON.stringify(redacted.data)).not.toContain(secret);
    expect(JSON.stringify(redacted.data)).toContain('[redacted]');
    // Nested redaction happens on the copy only.
    expect(JSON.stringify(original.data)).toContain(secret);
    expect(redacted.data).not.toBe(original.data);
  });

  it('keeps the ordinary read_file exemption for result and data', () => {
    const redacted = redactStoredToolCall(
      toolCall({
        tool: 'read_file',
        args: { path: 'notes.txt', marker: secret },
        result: `content ${secret}`,
        data: { path: 'notes.txt', content: secret },
      }),
      [secret],
    );
    // Arguments always redact; exempt result/data stay raw.
    expect(JSON.stringify(redacted.args)).not.toContain(secret);
    expect(redacted.result).toContain(secret);
    expect(JSON.stringify(redacted.data)).toContain(secret);
  });

  it('preserves own __proto__ keys in exempt read_file data', () => {
    const data = JSON.parse(
      '{"__proto__":"https://user:secretpw@example.test/","path":"notes.txt"}',
    ) as Record<string, unknown>;
    const redacted = redactStoredToolCall(
      toolCall({ tool: 'read_file', args: { path: 'notes.txt' }, result: 'ok', data }),
      [],
    );
    expect(Object.hasOwn(redacted.data as Record<string, unknown>, '__proto__')).toBe(true);
    expect(JSON.stringify(redacted.data)).toContain(
      '"__proto__":"https://user:[redacted]@example.test/"',
    );
    expect(Object.getPrototypeOf(redacted.data)).toBe(Object.prototype);
  });

  it('masks credential read_file results and generic assignments', () => {
    const redacted = redactStoredToolCall(
      toolCall({
        tool: 'read_file',
        args: { path: '.env' },
        result: `cred ${secret} ENCRYPTION_KEY=${HEX64}`,
        data: { path: '.env', content: `MY_SETTING=opaque-value-123` },
      }),
      [secret],
    );
    expect(redacted.result).not.toContain(secret);
    expect(redacted.result).not.toContain(HEX64);
    expect(JSON.stringify(redacted.data)).not.toContain('opaque-value-123');
  });

  it('masks legacy write_file rows on credential paths exactly as write time', () => {
    const content = `ENCRYPTION_KEY=${HEX64}\nMY_SETTING=opaque-value-123`;
    const diff = `+ENCRYPTION_KEY=${HEX64}\n+MY_SETTING=opaque-value-123`;
    const redacted = redactStoredToolCall(
      toolCall({
        tool: 'write_file',
        args: { path: '.env', content },
        result: 'wrote .env',
        data: { path: '.env', diff },
      }),
      [],
    );
    expect(JSON.stringify(redacted.args)).not.toContain(HEX64);
    expect(JSON.stringify(redacted.args)).not.toContain('opaque-value-123');
    expect(JSON.stringify(redacted.data)).not.toContain(HEX64);
    expect(JSON.stringify(redacted.data)).not.toContain('opaque-value-123');
  });

  it('uses conservative OR derivation across conflicting path fields', () => {
    const conflicting = redactStoredToolCall(
      toolCall({
        tool: 'read_file',
        args: { path: '.env' },
        result: `content ${secret}`,
        data: { path: 'notes.txt', content: secret },
      }),
      [secret],
    );
    expect(conflicting.result).not.toContain(secret);
    expect(JSON.stringify(conflicting.data)).not.toContain(secret);

    const aliasOnly = redactStoredToolCall(
      toolCall({
        tool: 'read_file',
        args: { file_path: '.env' },
        result: `content ${secret}`,
        data: null,
      }),
      [secret],
    );
    expect(aliasOnly.result).not.toContain(secret);

    const dataAliasOnly = redactStoredToolCall(
      toolCall({
        tool: 'read_file',
        args: {},
        result: `content ${secret}\nGENERIC_SETTING=opaque-value-123`,
        data: { file_path: '.env', content: 'GENERIC_SETTING=opaque-value-123' },
      }),
      [secret],
    );
    expect(dataAliasOnly.result).not.toContain(secret);
    expect(dataAliasOnly.result).not.toContain('opaque-value-123');
    expect(JSON.stringify(dataAliasOnly.data)).not.toContain('opaque-value-123');

    const benign = redactStoredToolCall(
      toolCall({
        tool: 'read_file',
        args: { path: 'notes.txt' },
        result: `content ${secret}`,
        data: { path: 'notes.txt', content: secret },
      }),
      [secret],
    );
    expect(benign.result).toContain(secret);
  });

  it('returns the original call object when nothing redacts', () => {
    const clean = toolCall({
      tool: 'bash',
      args: { command: 'ls' },
      result: 'ok',
      data: { stdout: 'fine', list: [1, 2] },
    });
    expect(redactStoredToolCall(clean, [secret])).toBe(clean);
    const cleanRead = toolCall({
      tool: 'read_file',
      args: { path: 'notes.txt' },
      result: 'plain notes http://redis:6379',
      data: { path: 'notes.txt', content: 'plain' },
    });
    expect(redactStoredToolCall(cleanRead, [secret])).toBe(cleanRead);
  });

  it('passes null result and data through and never mutates the stored row', () => {
    const original = toolCall({
      tool: 'bash',
      args: { command: `echo ${secret}` },
      result: null,
      data: null,
    });
    const redacted = redactStoredToolCall(original, [secret]);
    expect(redacted.result).toBeNull();
    expect(redacted.data).toBeNull();
    expect(JSON.stringify(redacted.args)).not.toContain(secret);
    expect(JSON.stringify(original.args)).toContain(secret);
    expect(redacted).not.toBe(original);
  });
  it('masks only complete URL passwords on exempt read_file copies, never tails', () => {
    const original = toolCall({
      tool: 'read_file',
      args: { path: 'notes.txt' },
      result: `see https://user:password@host and https://user:1234 and http://redis:6379 sk-test ${secret}`,
      data: {
        path: 'notes.txt',
        content: 'file https://user:password@host note https://user:some-long-password',
      },
    });
    const redacted = redactStoredToolCall(original, [secret]);
    expect(redacted.result).toContain('https://user:[redacted]@host');
    expect(redacted.result).not.toContain('user:password@');
    // No tail rewriting on exempt content; configured-secret exemption stays.
    expect(redacted.result).toContain('https://user:1234');
    expect(redacted.result).toContain('http://redis:6379');
    expect(redacted.result).toContain('sk-test');
    expect(redacted.result).toContain(secret);
    expect(JSON.stringify(redacted.data)).toContain('https://user:[redacted]@host');
    expect(JSON.stringify(redacted.data)).toContain('https://user:some-long-password');
    // Stored input row untouched.
    expect(original.result).toContain('user:password@');
  });
});

describe('maskUrlPasswordsDeep', () => {
  it('masks URL passwords recursively and passes primitives through', () => {
    expect(maskUrlPasswordsDeep(42)).toBe(42);
    expect(maskUrlPasswordsDeep(null)).toBe(null);
    expect(maskUrlPasswordsDeep(['https://user:password@host', 7])).toEqual([
      'https://user:[redacted]@host',
      7,
    ]);
    expect(maskUrlPasswordsDeep({ nested: { url: 'https://a:b@c' } })).toEqual({
      nested: { url: 'https://a:[redacted]@c' },
    });
  });

  it('preserves own __proto__ keys from untrusted JSON', () => {
    const data = JSON.parse(
      '{"__proto__":"https://user:secretpw@example.test/","path":"notes.txt"}',
    ) as Record<string, unknown>;
    const masked = maskUrlPasswordsDeep(data) as Record<string, unknown>;
    expect(Object.hasOwn(masked, '__proto__')).toBe(true);
    expect(masked.__proto__).toBe('https://user:[redacted]@example.test/');
    expect(Object.getPrototypeOf(masked)).toBe(Object.prototype);
    expect(JSON.stringify(masked)).toContain('"__proto__":"https://user:[redacted]@example.test/"');
  });
});

describe('redactStoredToolCall with missing args', () => {
  it('treats absent args as an empty record', () => {
    const redacted = redactStoredToolCall(
      toolCall({ args: undefined as never, result: 'ran clean', data: null }),
      ['somesecretvalue1'],
    );
    expect(redacted.args).toEqual({});
    expect(redacted.result).toBe('ran clean');
  });
});
