import { describe, expect, it } from 'vitest';
import {
  maskUrlPasswords,
  redactDeep,
  redactText,
  setOwnEntry,
} from '@/lib/security/redact-shapes';
import { maskUrlPasswordsDeep, redactStoredToolCall } from '@/lib/agent/run-secrets';
import * as serverRedact from '@/lib/security/redact';
import { redactIncompleteCredentialTail } from '@/lib/security/redact-incomplete-tail';
import { createToolCallSecretState } from '@/lib/agent/tool-execution-secrets';
import { createStreamIntakeState, sanitizeAgentEvent } from '@/lib/client/run-event-redaction';
import type { ToolCallRecord } from '@/lib/types';

// Deterministic corpus: mulberry32 PRNG with a fixed seed keeps the
// property cases reproducible and the suite fast (bounded iterations).
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = mulberry32(0x5eed1e55);
const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;

const KEYS = [
  'path',
  'note',
  'url',
  'email',
  'password',
  'api_key',
  'token',
  '__proto__',
  'constructor',
  'toString',
] as const;

function secretToken(): string {
  return `cfgsecret${Math.floor(rand() * 1e6)}x7f9dq2`;
}

function passwordToken(): string {
  return `pw${Math.floor(rand() * 1e5)}secretzz`;
}

function safeMarker(): string {
  return `SAFE${Math.floor(rand() * 1e6)}MARKER`;
}

function valueFragment(secret: string, password: string, marker: string): string {
  return pick([
    `plain ${marker} text`,
    `leaks ${secret} here`,
    `https://alice:${password}@host.invalid/path`,
    `mail user${Math.floor(rand() * 100)}@example.test`,
    `password=${password}`,
    `see https://u:${password}@h.test and ${marker}`,
    `${marker} and ${secret}`,
    `http://localhost:3000/${marker}`,
  ]);
}

/** Builds a JSON-shaped graph through JSON.parse so `__proto__` is an own key. */
function randomGraph(depth: number, secret: string, password: string): unknown {
  if (depth <= 0 || rand() < 0.35) {
    return pick([valueFragment(secret, password, safeMarker()), 42, true, null, 'x']);
  }
  if (rand() < 0.3) {
    const len = Math.floor(rand() * 3);
    return Array.from({ length: len }, () => randomGraph(depth - 1, secret, password));
  }
  const entries: Array<[string, unknown]> = [];
  const used = new Set<string>();
  const count = 1 + Math.floor(rand() * 4);
  for (let i = 0; i < count; i += 1) {
    const key = pick(KEYS);
    if (used.has(key)) continue;
    used.add(key);
    entries.push([key, randomGraph(depth - 1, secret, password)]);
  }
  return JSON.parse(JSON.stringify(Object.fromEntries(entries))) as unknown;
}

/**
 * Same own keys, same array lengths, Object.prototype everywhere on the
 * output. Objects built by the *input* via JSON.parse also carry
 * Object.prototype, so any other prototype means a copy helper mutated it.
 */
function assertGraphShape(input: unknown, output: unknown, path = '$'): void {
  if (Array.isArray(input)) {
    expect(Array.isArray(output), path).toBe(true);
    expect((output as unknown[]).length, path).toBe(input.length);
    input.forEach((item, i) => assertGraphShape(item, (output as unknown[])[i], `${path}[${i}]`));
    return;
  }
  if (input !== null && typeof input === 'object') {
    expect(output !== null && typeof output === 'object' && !Array.isArray(output), path).toBe(
      true,
    );
    const outRecord = output as Record<string, unknown>;
    expect(Object.getPrototypeOf(output), path).toBe(Object.prototype);
    expect(Object.keys(outRecord).sort(), path).toEqual(Object.keys(input).sort());
    for (const key of Object.keys(input)) {
      assertGraphShape((input as Record<string, unknown>)[key], outRecord[key], `${path}.${key}`);
    }
    return;
  }
  expect(['string', 'number', 'boolean', 'object']).toContain(typeof output);
}

describe('structured redaction graph invariants', () => {
  it('redactDeep and server maskUrlPasswordsDeep preserve shape and never mutate input', () => {
    for (let i = 0; i < 40; i += 1) {
      const secret = secretToken();
      const password = passwordToken();
      const generated = randomGraph(3, secret, password);
      const input = (
        generated !== null && typeof generated === 'object' && !Array.isArray(generated)
          ? generated
          : { value: generated }
      ) as Record<string, unknown>;
      // Every iteration explicitly carries prototype-named own keys at
      // depth, so shape checks never depend on random key selection.
      setOwnEntry(
        input,
        'injected',
        JSON.parse('{"__proto__":{"polluted":"no"},"constructor":"c","toString":"t"}') as Record<
          string,
          unknown
        >,
      );
      const snapshot = JSON.stringify(input);

      const deep = redactDeep(input, { secrets: [secret] });
      expect(JSON.stringify(input)).toBe(snapshot);
      assertGraphShape(input, deep);
      expect(() => JSON.stringify(deep)).not.toThrow();
      expect(JSON.stringify(deep)).not.toContain(secret);

      const masked = maskUrlPasswordsDeep(input) as Record<string, unknown>;
      expect(JSON.stringify(input)).toBe(snapshot);
      assertGraphShape(input, masked);
      // Narrow surface: only URL userinfo passwords mask; the same token
      // as a bare assignment value legitimately stays (documented).
      expect(JSON.stringify(masked)).not.toContain(`:${password}@`);
    }
  });

  it('client maskUrlPasswordsDeepClient preserves shape through sanitizeAgentEvent', () => {
    for (let i = 0; i < 12; i += 1) {
      const password = passwordToken();
      const data = randomGraph(2, secretToken(), password) as Record<string, unknown>;
      const event = sanitizeAgentEvent(
        {
          type: 'tool_result',
          callId: 'c1',
          toolCallInstanceId: 'inst-1',
          tool: 'read_file',
          status: 'success',
          output: 'ok',
          data: { path: 'notes.txt', nested: data },
          durationMs: 1,
        },
        createStreamIntakeState(),
      );
      expect(event.type).toBe('tool_result');
      if (event.type === 'tool_result') {
        const outData = (event.data as Record<string, unknown>).nested;
        assertGraphShape(data, outData, '$.nested');
        // Exempt read surface: URL userinfo passwords mask, bare
        // assignment passwords stay readable (documented narrow mask).
        expect(JSON.stringify(outData)).not.toContain(`:${password}@`);
      }
    }
  });

  it('masks a leading-@ password inside single-quoted tool_result content', () => {
    const quoted = "'https://user:@pass@host.invalid/path'";
    const sanitized = sanitizeAgentEvent(
      {
        type: 'tool_result',
        callId: 'c1',
        toolCallInstanceId: 'inst-1',
        tool: 'read_file',
        status: 'success',
        output: `see ${quoted} and x@y`,
        data: { path: 'notes.txt', content: quoted },
        durationMs: 1,
      },
      createStreamIntakeState(),
    );
    expect(sanitized.type).toBe('tool_result');
    if (sanitized.type === 'tool_result') {
      expect(sanitized.output).toContain("'https://user:[redacted]@host.invalid/path'");
      expect(sanitized.output).not.toContain('@pass@');
      expect(JSON.stringify(sanitized.data)).toContain(
        "'https://user:[redacted]@host.invalid/path'",
      );
      expect(JSON.stringify(sanitized.data)).not.toContain('@pass@');
    }
  });

  it('refreshSafeArgs masks newly added secrets in place and preserves own keys', () => {
    for (let i = 0; i < 12; i += 1) {
      const first = secretToken();
      const second = secretToken();
      const password = passwordToken();
      const args = JSON.parse(
        `{"command":"echo hi","nested":{"__proto__":"https://u:${password}@h.test",` +
          `"constructor":"token=${first}","list":["${second}",{"via":"https://a:${password}@b.test","toString":"${second}"}]}}`,
      ) as Record<string, unknown>;
      let current = [first];
      const state = createToolCallSecretState(() => current, args);
      const held = state.safeArgs;
      // Before refresh the second secret is not known yet: it shows.
      expect(JSON.stringify(held)).toContain(second);
      current = [first, second];
      state.refreshSecrets();
      const refreshed = state.refreshSafeArgs();
      expect(refreshed).toBe(held);
      assertGraphShape(args, refreshed);
      const serialized = JSON.stringify(refreshed);
      expect(serialized).not.toContain(first);
      expect(serialized).not.toContain(second);
      expect(serialized).not.toContain(password);
      // Already-masked values stay stable across another refresh.
      state.refreshSafeArgs();
      expect(JSON.stringify(refreshed)).toBe(serialized);
    }
  });

  it('redactStoredToolCall preserves data shape for exempt and non-exempt rows', () => {
    for (let i = 0; i < 16; i += 1) {
      const secret = secretToken();
      const password = passwordToken();
      const data = randomGraph(2, secret, password) as Record<string, unknown>;
      const base: ToolCallRecord = {
        id: 'c1',
        toolCallInstanceId: 'c1',
        messageId: 'm1',
        tool: pick(['read_file', 'bash']),
        args: JSON.parse(`{"__proto__":"${secret}","path":"notes.txt"}`) as Record<string, unknown>,
        status: 'success',
        result: `out ${secret} https://u:${password}@h.test`,
        data,
        durationMs: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      const snapshot = JSON.stringify(data);
      const redacted = redactStoredToolCall(base, [secret]);
      expect(JSON.stringify(data)).toBe(snapshot);
      assertGraphShape(data, redacted.data);
      expect(JSON.stringify(redacted.args)).not.toContain(secret);
      expect(redacted.result).not.toContain(password);
      if (base.tool === 'bash') {
        expect(redacted.result).not.toContain(secret);
        expect(JSON.stringify(redacted.data)).not.toContain(secret);
      } else {
        // Documented exemption: plain configured secrets stay raw on
        // ordinary reads; URL passwords still mask.
        expect(redacted.result).toContain(secret);
      }
    }
  });
});

describe('JSON text redaction invariants', () => {
  it('keeps JSON valid, keys intact, and safe fields byte-for-byte', () => {
    for (let i = 0; i < 40; i += 1) {
      const secret = secretToken();
      const password = passwordToken();
      const marker = safeMarker();
      const doc = {
        url: `https://alice:${password}@host.invalid/path`,
        email: 'graf@example.test',
        note: marker,
        assignment: `token=${secret}`,
        count: 3,
      };
      const json = JSON.stringify(doc);
      const redactedText = redactText(json, { secrets: [secret] });
      const parsed = JSON.parse(redactedText) as Record<string, unknown>;
      expect(Object.keys(parsed).sort()).toEqual(Object.keys(doc).sort());
      expect(parsed.note).toBe(marker);
      expect(parsed.email).toBe('graf@example.test');
      expect(parsed.count).toBe(3);
      expect(parsed.url).toBe('https://alice:[redacted]@host.invalid/path');
      expect(String(parsed.assignment)).not.toContain(secret);
      expect(redactedText).not.toContain(secret);
      expect(redactedText).not.toContain(password);
    }
  });

  it('does not let a field value cross into the next field', () => {
    for (let i = 0; i < 20; i += 1) {
      const password = passwordToken();
      const marker = safeMarker();
      const json = JSON.stringify({
        a: `https://alice:${password}@host.invalid`,
        b: `${marker}@later.test`,
      });
      const parsed = JSON.parse(redactText(json)) as Record<string, unknown>;
      expect(parsed.a).toBe('https://alice:[redacted]@host.invalid');
      expect(parsed.b).toBe(`${marker}@later.test`);
    }
  });

  it('bounds apostrophe userinfo inside single-quoted adjacent fields', () => {
    for (let i = 0; i < 16; i += 1) {
      const password = passwordToken();
      const marker = safeMarker();
      // Word-internal apostrophes mask; the closing quote of the field
      // never joins the run into the next field.
      expect(redactText(`{'url':'https://o'brien:${password}@h.test','note':'${marker}@x'}`)).toBe(
        `{'url':'https://o'brien:[redacted]@h.test','note':'${marker}@x'}`,
      );
      expect(redactText(`{'url':'https://u:p','note':'${marker}@x'}`)).toBe(
        `{'url':'https://u:p','note':'${marker}@x'}`,
      );
      expect(redactText(`see https://user:pa'ss${i}@h.test/${marker}`)).toBe(
        `see https://user:[redacted]@h.test/${marker}`,
      );
      // Trailing and pre-punctuation apostrophes in userinfo positions.
      expect(redactText(`https://user:x${i}'@h.test/${marker}`)).toBe(
        `https://user:[redacted]@h.test/${marker}`,
      );
      expect(redactText(`https://o'brien${i}':x${i}pw@h.test/${marker}`)).toBe(
        `https://o'brien${i}':[redacted]@h.test/${marker}`,
      );
      expect(redactText(`https://user:pa'-ss${i}@h.test/${marker}`)).toBe(
        `https://user:[redacted]@h.test/${marker}`,
      );
      expect(redactText(`https://user:pa'_ss${i}@h.test/${marker}`)).toBe(
        `https://user:[redacted]@h.test/${marker}`,
      );
      // Closing-quote apostrophe after the host still stops the run.
      expect(redactText(`'https://u:p${i}@h.test'-x@y`)).toBe(`'https://u:[redacted]@h.test'-x@y`);
      // Unquoted `@` plus apostrophe stays greedy to the delimiter.
      expect(redactText(`https://alice:pa@ss'@h${i}.test/path`)).toBe(
        `https://alice:[redacted]@h${i}.test/path`,
      );
      // A closing quote before punctuation or an external `@` is never
      // consumed from single-quoted fields.
      expect(redactText(`'https://u:x${i}pw'@y`)).toBe(`'https://u:x${i}pw'@y`);
      expect(redactText(`'https://u:x${i}pw'-x@y`)).toBe(`'https://u:x${i}pw'-x@y`);
      expect(redactText(`{'url':'https://u:x${i}pw'@y,'note':'${marker}@z'}`)).toBe(
        `{'url':'https://u:x${i}pw'@y,'note':'${marker}@z'}`,
      );
      // Adjacent URLs: the embedded scheme stops the first span and
      // the second URL masks on its own, separator or not.
      for (const joiner of [',', ';', '']) {
        expect(
          redactText(`https://a${i}.test${joiner}https://b:p${i}ss${password}@host.invalid`),
        ).toBe(`https://a${i}.test${joiner}https://b:[redacted]@host.invalid`);
      }
      // Backticks use the unquoted apostrophe rule, unlike single quotes.
      expect(redactText("`https://user:pa'-ss" + i + '@h.test/path`')).toBe(
        '`https://user:[redacted]@h.test/path`',
      );
      expect(redactText("`https://user:pass'@" + i + 'h.test/path`')).toBe(
        '`https://user:[redacted]@' + i + 'h.test/path`',
      );
      // Leading-@ passwords mask through the last authority `@`.
      expect(redactText(`'https://user:@p${i}ss@h.test/${marker}'`)).toBe(
        `'https://user:[redacted]@h.test/${marker}'`,
      );
      expect(redactText(`https://user:@p${i}ss@h.test/${marker}`)).toBe(
        `https://user:[redacted]@h.test/${marker}`,
      );
      // Email-shaped usernames: the last `@` delimits the host.
      expect(redactText(`https://alice${i}@example.com:p${i}ss@db.internal/${marker}`)).toBe(
        `https://alice${i}@example.com:[redacted]@db.internal/${marker}`,
      );
      expect(maskUrlPasswords(`https://alice${i}@db.internal:443`)).toBe(
        `https://alice${i}@db.internal:443`,
      );
    }
  });

  it('preserves own __proto__ nested in JSON text next to an @ field', () => {
    for (let i = 0; i < 10; i += 1) {
      const password = passwordToken();
      const marker = safeMarker();
      const json =
        `{"__proto__":{"url":"https://alice:${password}@host.invalid","marker":"${marker}"}` +
        ',"email":"x@y.z"}';
      const parsed = JSON.parse(redactText(json)) as Record<string, unknown>;
      expect(Object.hasOwn(parsed, '__proto__')).toBe(true);
      expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
      const protoValue = parsed.__proto__ as Record<string, unknown>;
      expect(protoValue.url).toBe('https://alice:[redacted]@host.invalid');
      expect(protoValue.marker).toBe(marker);
      expect(parsed.email).toBe('x@y.z');
    }
  });
});

describe('assignment separator invariants', () => {
  it('masks values for =, :, and => with and without spacing', () => {
    for (const separator of ['=', ':', '=>']) {
      for (const spaced of [false, true]) {
        const join = spaced ? ` ${separator} ` : `${separator}`;
        for (const key of ['password', 'API_KEY', 'token']) {
          const value = 'abcdefgh12345';
          const text = `${key}${join}${value}`;
          const redacted = redactText(text);
          expect(redacted, text).toBe(`${key}${join}[redacted]`);
          expect(redactDeep({ output: text }), text).toEqual({
            output: `${key}${join}[redacted]`,
          });
        }
        // Strong-key short values mask under every separator too.
        expect(redactText(`password${join}abc`)).toBe(`password${join}[redacted]`);
      }
    }
  });
});

describe('surface masking matrix', () => {
  it('configured secrets mask only where the surface is documented to mask', () => {
    for (let i = 0; i < 20; i += 1) {
      const secret = secretToken();
      const password = passwordToken();
      const text = `s ${secret} https://u:${password}@h.test`;
      // Standard text surfaces mask both.
      expect(redactText(text, { secrets: [secret] })).not.toContain(secret);
      expect(redactText(text, { secrets: [secret] })).not.toContain(password);
      expect(redactDeep({ v: text }, { secrets: [secret] })).toEqual({
        v: expect.not.stringContaining(secret),
      });
      // Narrow URL helpers mask only the URL password (documented).
      expect(maskUrlPasswords(text)).toContain(secret);
      expect(maskUrlPasswords(text)).toContain('https://u:[redacted]@h.test');
      expect(redactIncompleteCredentialTail(text)).toContain(secret);
    }
  });

  it('is idempotent across entry points', () => {
    for (let i = 0; i < 30; i += 1) {
      const secret = secretToken();
      const password = passwordToken();
      const text = pick([
        `password=${password} and ${secret}`,
        `https://alice:${password}@host.invalid and Bearer ${password}xxxxxx`,
        `note ${safeMarker()} token=${secret}`,
        `Authorization: Bearer ${password}`,
      ]);
      const once = redactText(text, { secrets: [secret] });
      expect(redactText(once, { secrets: [secret] })).toBe(once);
      const deepOnce = redactDeep({ v: text }, { secrets: [secret] });
      expect(redactDeep(deepOnce, { secrets: [secret] })).toEqual(deepOnce);
      const tailOnce = redactIncompleteCredentialTail(text);
      expect(redactIncompleteCredentialTail(tailOnce)).toBe(tailOnce);
    }
  });
});

describe('URL boundary invariants', () => {
  it('masks complete userinfo and leaves clean URLs and ports intact', () => {
    for (let i = 0; i < 20; i += 1) {
      const password = passwordToken();
      const host = `h${Math.floor(rand() * 100)}.test`;
      expect(maskUrlPasswords(`https://alice:${password}@${host}/p`)).toBe(
        `https://alice:[redacted]@${host}/p`,
      );
      expect(maskUrlPasswords('http://redis:6379')).toBe('http://redis:6379');
      expect(maskUrlPasswords('https://user@example.com/')).toBe('https://user@example.com/');
      expect(maskUrlPasswords('https://example.com:8080?q=1#f')).toBe(
        'https://example.com:8080?q=1#f',
      );
    }
  });

  it('tail helper keeps documented readable authorities and masks the rest', () => {
    const punct = ['.', ',', ';', ':', '!', '?', ')', ']', '}', '>', '"', "'", '`'];
    for (const mark of punct) {
      expect(redactIncompleteCredentialTail(`visit http://localhost:3000${mark}`)).toBe(
        `visit http://localhost:3000${mark}`,
      );
      expect(redactIncompleteCredentialTail(`visit http://127.0.0.1:8080${mark}`)).toBe(
        `visit http://127.0.0.1:8080${mark}`,
      );
    }
    // Fail-closed controls: credential and ambiguous authorities.
    for (const masked of [
      'note https://u:pass',
      'note https://u:pass.',
      'note https://u:',
      'note https://user:1234',
      'note https://alice.example:1234',
      'https://example.com:8080',
      'see https://localhost:',
    ]) {
      expect(redactIncompleteCredentialTail(masked), masked).toContain('[redacted]');
      expect(redactIncompleteCredentialTail(masked), masked).not.toBe(masked);
    }
  });
});

describe('setOwnEntry own-key semantics', () => {
  it('creates enumerable data properties without touching the prototype', () => {
    for (const key of ['__proto__', 'constructor', 'toString', 'path']) {
      const target: Record<string, unknown> = {};
      setOwnEntry(target, key, 'v');
      expect(Object.hasOwn(target, key)).toBe(true);
      expect(Object.getOwnPropertyDescriptor(target, key)?.enumerable).toBe(true);
      expect(Object.getPrototypeOf(target)).toBe(Object.prototype);
      expect(JSON.stringify(target)).toContain(`"${key}":"v"`);
    }
    // The server aggregate must re-export this same helper for run-secrets.
    expect(serverRedact.setOwnEntry).toBe(setOwnEntry);
  });
});
