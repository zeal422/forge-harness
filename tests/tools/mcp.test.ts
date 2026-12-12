import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMcpToolset, McpClient, McpError, mcpToolName } from '@/lib/tools/mcp';

const SERVER_SCRIPT = fileURLToPath(new URL('../helpers/mcp-fake-server.mjs', import.meta.url));

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-mcp-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('McpClient', () => {
  it('initializes, lists tools and calls them over stdio', async () => {
    const client = new McpClient(
      process.execPath,
      [SERVER_SCRIPT],
      {},
      {
        cwd: workspace,
        requestTimeoutMs: 10_000,
      },
    );
    try {
      await client.initialize();
      const tools = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        'arrayly',
        'boom',
        'echo',
        'echo',
        'empty',
        'no schema',
        'reject',
        'stringly',
        'undescribed',
      ]);

      const call = await client.callTool('echo', { text: 'hello world' });
      expect(call.isError).toBe(false);
      expect(call.text).toBe('echo: hello world');
    } finally {
      client.dispose();
    }
  });

  it('surfaces MCP isError results to the tool executor', async () => {
    const client = new McpClient(
      process.execPath,
      [SERVER_SCRIPT],
      {},
      {
        cwd: workspace,
        requestTimeoutMs: 10_000,
      },
    );
    try {
      await client.initialize();
      const call = await client.callTool('boom', {});
      expect(call.isError).toBe(true);
      expect(call.text).toBe('it broke');
    } finally {
      client.dispose();
    }
  });

  it('rejects requests after the server dies', async () => {
    const client = new McpClient(
      process.execPath,
      ['-e', 'process.exit(0)'],
      {},
      {
        cwd: workspace,
        requestTimeoutMs: 5_000,
      },
    );
    await expect(client.initialize()).rejects.toBeInstanceOf(McpError);
    client.dispose();
  });

  it('rejects requests after dispose', async () => {
    const client = new McpClient(
      process.execPath,
      [SERVER_SCRIPT],
      {},
      {
        cwd: workspace,
        requestTimeoutMs: 10_000,
      },
    );
    client.dispose();
    await expect(client.listTools()).rejects.toThrow(/not running/);
  });

  it('handles custom env vars for the server process', async () => {
    // The fake server ignores env, but the spawn must not fail with it set.
    const client = new McpClient(
      process.execPath,
      [SERVER_SCRIPT],
      { MY_FLAG: '1' },
      {
        cwd: workspace,
        requestTimeoutMs: 10_000,
      },
    );
    try {
      await expect(client.initialize()).resolves.toBeUndefined();
    } finally {
      client.dispose();
    }
  });
});

describe('mcpToolName', () => {
  it('sanitizes server and tool names into provider-safe identifiers', () => {
    expect(mcpToolName('files', 'read_text')).toBe('mcp_files_read_text');
    expect(mcpToolName('my server', 'do.thing!')).toBe('mcp_my_server_do_thing_');
    expect(mcpToolName('', '')).toBe('mcp_srv_srv');
  });

  it('caps the name length at 64 characters', () => {
    const long = mcpToolName('s'.repeat(40), 't'.repeat(40));
    expect(long.length).toBeLessThanOrEqual(64);
    expect(long.startsWith('mcp_')).toBe(true);
  });
});

describe('createMcpToolset', () => {
  it('exposes server tools as conservative-risk tool definitions', async () => {
    const toolset = await createMcpToolset(
      {
        demo: { command: process.execPath, args: [SERVER_SCRIPT], env: {}, enabled: true },
      },
      { workspace },
    );
    try {
      expect(toolset.tools.map((tool) => tool.name)).toEqual([
        'mcp_demo_echo',
        'mcp_demo_boom',
        'mcp_demo_no_schema',
        'mcp_demo_echo_2',
        'mcp_demo_reject',
        'mcp_demo_stringly',
        'mcp_demo_arrayly',
        'mcp_demo_undescribed',
        'mcp_demo_empty',
      ]);
      const echo = toolset.tools.find((tool) => tool.name === 'mcp_demo_echo')!;
      expect(echo.risk).toBe('write');
      expect(echo.label).toBe('demo: echo');
      expect(echo.description).toContain('Echoes the given text');
      expect(echo.parameters).toMatchObject({ type: 'object' });

      const result = await echo.execute({ text: 'through the registry' }, {} as never);
      expect(result.output).toBe('echo: through the registry');

      // isError results reject so the loop records an errored tool call.
      const boom = toolset.tools.find((tool) => tool.name === 'mcp_demo_boom')!;
      await expect(boom.execute({}, {} as never)).rejects.toThrow('it broke');
    } finally {
      toolset.dispose();
    }
  });

  it('skips disabled and broken servers without taking the run down', async () => {
    const toolset = await createMcpToolset(
      {
        off: { command: 'whatever', args: [], env: {}, enabled: false },
        broken: { command: 'definitely-not-a-real-binary-xyz', args: [], env: {}, enabled: true },
      },
      { workspace },
    );
    expect(toolset.tools).toEqual([]);
    toolset.dispose();
  });

  it('defaults malformed input schemas to an empty object schema', async () => {
    const toolset = await createMcpToolset(
      { demo: { command: process.execPath, args: [SERVER_SCRIPT], env: {}, enabled: true } },
      { workspace },
    );
    try {
      const weird = toolset.tools.find((tool) => tool.name === 'mcp_demo_no_schema')!;
      expect(weird.parameters).toEqual({ type: 'object', properties: {} });
    } finally {
      toolset.dispose();
    }
  });
});

describe('protocol edge cases', () => {
  it('refuses server->client requests without breaking the session', async () => {
    const client = new McpClient(
      process.execPath,
      [SERVER_SCRIPT],
      {},
      {
        cwd: workspace,
        requestTimeoutMs: 10_000,
      },
    );
    try {
      // The fake server sends a sampling request right after initialize.
      await client.initialize();
      const tools = await client.listTools();
      expect(tools.length).toBeGreaterThan(3);
    } finally {
      client.dispose();
    }
  });

  it('suffixes duplicate tool names from the same server', async () => {
    const toolset = await createMcpToolset(
      { demo: { command: process.execPath, args: [SERVER_SCRIPT], env: {}, enabled: true } },
      { workspace },
    );
    try {
      const names = toolset.tools.map((tool) => tool.name);
      expect(names.filter((name) => name === 'mcp_demo_echo')).toHaveLength(1);
      expect(names).toContain('mcp_demo_echo_2');
    } finally {
      toolset.dispose();
    }
  });

  it('rejects pending requests when disposed mid-flight', async () => {
    const client = new McpClient(
      process.execPath,
      [SERVER_SCRIPT],
      {},
      {
        cwd: workspace,
        requestTimeoutMs: 10_000,
      },
    );
    const pending = client.listTools();
    client.dispose();
    await expect(pending).rejects.toThrow(/disposed|exited|not running/);
  });

  it('dispose is idempotent', () => {
    const client = new McpClient(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 60000)'],
      {},
      {
        cwd: workspace,
        requestTimeoutMs: 5_000,
      },
    );
    client.dispose();
    expect(() => client.dispose()).not.toThrow();
  });

  it('disposes the server when the run signal aborts', async () => {
    const controller = new AbortController();
    const client = new McpClient(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 60000)'],
      {},
      { cwd: workspace, signal: controller.signal },
    );
    controller.abort();
    await expect(client.listTools()).rejects.toThrow(/not running|disposed/);
  });

  it('disposes immediately when constructed with an already-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    const client = new McpClient(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 60000)'],
      {},
      { cwd: workspace, signal: controller.signal },
    );
    await expect(client.listTools()).rejects.toThrow(/not running|disposed/);
  });
});

describe('schema and error normalization', () => {
  it('rejects tool calls that answer with JSON-RPC errors', async () => {
    const client = new McpClient(
      process.execPath,
      [SERVER_SCRIPT],
      {},
      {
        cwd: workspace,
        requestTimeoutMs: 10_000,
      },
    );
    try {
      await client.initialize();
      await expect(client.callTool('reject', {})).rejects.toThrow('MCP error -32000: nope');
    } finally {
      client.dispose();
    }
  });

  it('falls back to an empty object schema for non-object input schemas', async () => {
    const toolset = await createMcpToolset(
      { demo: { command: process.execPath, args: [SERVER_SCRIPT], env: {}, enabled: true } },
      { workspace },
    );
    try {
      const stringly = toolset.tools.find((tool) => tool.name === 'mcp_demo_stringly')!;
      const arrayly = toolset.tools.find((tool) => tool.name === 'mcp_demo_arrayly')!;
      expect(stringly.parameters).toEqual({ type: 'object', properties: {} });
      expect(arrayly.parameters).toEqual({ type: 'object', properties: {} });
    } finally {
      toolset.dispose();
    }
  });

  it('fills defaults for configs without args or env', async () => {
    const toolset = await createMcpToolset(
      // Raw (unparsed) config: no args/env keys at all.
      { demo: { command: process.execPath, args: [SERVER_SCRIPT] } as never },
      { workspace },
    );
    try {
      expect(toolset.tools.length).toBeGreaterThan(0);
    } finally {
      toolset.dispose();
    }
  });
});

describe('response normalization edges', () => {
  it('ignores notifications, foreign ids and drops degenerate tool entries', async () => {
    const client = new McpClient(
      process.execPath,
      [SERVER_SCRIPT],
      {},
      {
        cwd: workspace,
        requestTimeoutMs: 10_000,
      },
    );
    try {
      await client.initialize();
      const tools = await client.listTools();
      const names = tools.map((tool) => tool.name);
      expect(names).not.toContain(42);
      expect(names).toContain('undescribed');
      expect(names).toContain('empty');
    } finally {
      client.dispose();
    }
  });

  it('falls back to a default description and empty output handling', async () => {
    const toolset = await createMcpToolset(
      { demo: { command: process.execPath, args: [SERVER_SCRIPT], env: {}, enabled: true } },
      { workspace },
    );
    try {
      const undescribed = toolset.tools.find((tool) => tool.name === 'mcp_demo_undescribed')!;
      expect(undescribed.description).toContain('MCP tool undescribed');

      const empty = toolset.tools.find((tool) => tool.name === 'mcp_demo_empty')!;
      const result = await empty.execute({}, {} as never);
      expect(result.output).toBe('(no content returned)');
    } finally {
      toolset.dispose();
    }
  });
});

describe('diagnostics, timeouts and protocol validation', () => {
  it('captures stderr output from the server', async () => {
    const client = new McpClient(
      process.execPath,
      [SERVER_SCRIPT],
      {},
      {
        cwd: workspace,
        requestTimeoutMs: 10_000,
      },
    );
    try {
      await client.initialize();
      // Give the stderr event loop a tick to deliver the startup line.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(client.serverError()).toContain('fake-mcp: initialized');
    } finally {
      client.dispose();
    }
  });

  it('times out a request to a silent server', async () => {
    const client = new McpClient(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 60000)'],
      {},
      {
        cwd: workspace,
        requestTimeoutMs: 10_000,
      },
    );
    try {
      await expect(client.initialize(150)).rejects.toThrow(/timed out after 150ms/);
    } finally {
      client.dispose();
    }
  });

  it('rejects an invalid initialize response', async () => {
    const badScript = fileURLToPath(new URL('../helpers/mcp-bad-server.mjs', import.meta.url));
    const client = new McpClient(
      process.execPath,
      [badScript],
      {},
      {
        cwd: workspace,
        requestTimeoutMs: 10_000,
      },
    );
    try {
      await expect(client.initialize()).rejects.toThrow('invalid initialize response');
    } finally {
      client.dispose();
    }
  });
});

describe('tools/list shape tolerance', () => {
  it('returns an empty list when the server sends a non-array tools field', async () => {
    const serverSrc = `
      const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'odd', version: '1' } } });
          } else if (msg.method === 'tools/list') {
            send({ jsonrpc: '2.0', id: msg.id, result: { tools: { not: 'an array' } } });
          }
        }
      });
      setTimeout(() => process.exit(0), 8000);
    `;
    const client = new McpClient(process.execPath, ['-e', serverSrc], {}, { cwd: workspace });
    try {
      await client.initialize();
      expect(await client.listTools()).toEqual([]);
    } finally {
      client.dispose();
    }
  });
});
