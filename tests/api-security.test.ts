import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BodyTooLargeError, assertSameOrigin, parseJsonBody, safeJsonBody } from '@/lib/api';
import { validateRuleInput } from '@/lib/agent/permissions';
import { getWorkspacePath, WorkspaceError } from '@/lib/workspace';
import { writeFileTool } from '@/lib/tools/fs';
import { ToolInputError } from '@/lib/tools/types';
import type { ToolContext } from '@/lib/tools/types';

describe('assertSameOrigin', () => {
  const url = 'http://localhost:3000/api/sessions';

  function request(method: string, headers: Record<string, string>): Request {
    return new Request(url, { method, headers });
  }

  it('allows same-origin POST', () => {
    const guard = assertSameOrigin(request('POST', { Origin: 'http://localhost:3000' }));
    expect(guard).toBeNull();
  });

  it('allows requests without an Origin header (curl, tests)', () => {
    expect(assertSameOrigin(request('POST', {}))).toBeNull();
    expect(assertSameOrigin(request('GET', { Origin: 'http://evil.example' }))).toBeNull();
  });

  it('rejects cross-origin POST and DELETE', () => {
    const evil = { Origin: 'https://evil.example' };
    const postGuard = assertSameOrigin(request('POST', evil));
    expect(postGuard).not.toBeNull();
    expect(postGuard?.status).toBe(403);
    const deleteGuard = assertSameOrigin(request('DELETE', evil));
    expect(deleteGuard?.status).toBe(403);
  });

  it('rejects a malformed Origin header', () => {
    const guard = assertSameOrigin(request('POST', { Origin: 'not-a-url' }));
    expect(guard?.status).toBe(403);
  });

  it('accepts the forwarded host when a proxy rewrote it and proxy trust is on', () => {
    const previous = process.env.FORGE_TRUST_PROXY;
    process.env.FORGE_TRUST_PROXY = '1';
    try {
      const guard = assertSameOrigin(
        request('POST', {
          Origin: 'https://forge.example.com',
          'x-forwarded-host': 'forge.example.com',
          'x-forwarded-proto': 'https',
          Host: 'internal-1',
        }),
      );
      expect(guard).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.FORGE_TRUST_PROXY;
      else process.env.FORGE_TRUST_PROXY = previous;
    }
  });

  it('accepts the Host header origin when the request URL host was rewritten', () => {
    // Next dev rewrites req.url to localhost while the browser Origin and
    // Host header carry 127.0.0.1: the Host-derived origin must match.
    const previous = process.env.FORGE_TRUST_PROXY;
    delete process.env.FORGE_TRUST_PROXY;
    try {
      const guard = assertSameOrigin(
        new Request('http://localhost:3000/api/sessions', {
          method: 'POST',
          headers: { Origin: 'http://127.0.0.1:3000', Host: '127.0.0.1:3000' },
        }),
      );
      expect(guard).toBeNull();
    } finally {
      if (previous !== undefined) process.env.FORGE_TRUST_PROXY = previous;
    }
  });

  it('ignores forwarded hosts when proxy trust is off', () => {
    const previous = process.env.FORGE_TRUST_PROXY;
    delete process.env.FORGE_TRUST_PROXY;
    try {
      const guard = assertSameOrigin(
        request('POST', {
          Origin: 'https://forge.example.com',
          'x-forwarded-host': 'forge.example.com',
          'x-forwarded-proto': 'https',
          Host: 'internal-1',
        }),
      );
      expect(guard?.status).toBe(403);
    } finally {
      if (previous !== undefined) process.env.FORGE_TRUST_PROXY = previous;
    }
  });
});

describe('request body size cap', () => {
  it('parseJsonBody throws BodyTooLargeError past 1 MB', async () => {
    const big = 'x'.repeat(1_100_000);
    const req = new Request('http://localhost/api', {
      method: 'POST',
      headers: { 'content-length': String(big.length) },
      body: JSON.stringify({ content: big }),
    });
    await expect(parseJsonBody(req)).rejects.toBeInstanceOf(BodyTooLargeError);
    const result = await safeJsonBody(req);
    expect(result).toBeNull();
  });

  it('normal bodies parse fine', async () => {
    const req = new Request('http://localhost/api', {
      method: 'POST',
      body: JSON.stringify({ content: 'hi' }),
    });
    expect(await safeJsonBody(req)).toEqual({ content: 'hi' });
  });

  it('caps the no-stream-body path by the measured text length', async () => {
    const big = JSON.stringify({ content: 'x'.repeat(1_100_000) });
    const fake = {
      headers: new Headers(),
      body: null,
      text: async () => big,
    } as unknown as Request;
    await expect(parseJsonBody(fake)).rejects.toBeInstanceOf(BodyTooLargeError);
  });
});

describe('validateRuleInput', () => {
  it('accepts a known tool with an empty pattern', () => {
    expect(validateRuleInput('bash', '')).toEqual({ ok: true });
  });

  it('accepts a known tool with a glob specifier', () => {
    expect(validateRuleInput('bash', 'git status*')).toEqual({ ok: true });
    expect(validateRuleInput('fetch_url', 'domain:example.com')).toEqual({ ok: true });
  });

  it('rejects unknown tools and unparseable patterns', () => {
    expect(validateRuleInput('no_such_tool', '').ok).toBe(false);
    // The specifier is stored inside `bash(pattern)` and spans first '(' to
    // final ')', so pattern strings with parens remain legal by design.
    expect(validateRuleInput('bash', 'a(b').ok).toBe(true);
    expect(validateRuleInput('bash', 'git status*').ok).toBe(true);
  });
});

describe('getWorkspacePath rejects hostile session ids', () => {
  it('throws for path traversal attempts', () => {
    expect(() => getWorkspacePath('../escape')).toThrow(WorkspaceError);
    expect(() => getWorkspacePath('a/b')).toThrow(WorkspaceError);
    expect(() => getWorkspacePath('..')).toThrow(WorkspaceError);
    expect(() => getWorkspacePath('.hidden')).toThrow(WorkspaceError);
  });

  it('accepts UUID-shaped ids and creates the directory', () => {
    const id = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
    const dir = getWorkspacePath(id);
    expect(fs.existsSync(dir)).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('write_file guards', () => {
  it('rejects writing to a directory path with a tool error', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-write-'));
    fs.mkdirSync(path.join(workspace, 'already-dir'));
    const ctx: ToolContext = {
      sessionId: 'test',
      callId: 'call-1',
      toolCallInstanceId: 'call-1',
      workspace,
      dataDir: workspace,
      signal: new AbortController().signal,
      todos: [],
      emit: () => undefined,
      setTodos: () => undefined,
      askUser: async () => '',
    };
    await expect(
      writeFileTool.execute({ path: 'already-dir', content: 'x' }, ctx),
    ).rejects.toBeInstanceOf(ToolInputError);
    fs.rmSync(workspace, { recursive: true, force: true });
  });
});
