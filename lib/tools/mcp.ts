/**
 * MCP stdio client: forge.json `mcpServers` can
 * register local MCP servers that expose extra tools. Forge speaks the stdio
 * transport, newline-delimited JSON-RPC 2.0, performing the initialize
 * handshake, listing tools and routing calls. Registered MCP tools enter the
 * run registry as normal ToolDefinitions with a conservative `write` risk,
 * and appear as regular tool_call/tool_result events in the SSE protocol.
 *
 * The command line comes from forge.json, which operators write themselves
 * (Codex has the same trust model for project config), but the child process
 * still runs with Forge's minimal environment, the workspace as its cwd, and
 * inherits the run's abort signal.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { McpServerConfig } from '../config';
import { errorMessage } from '../utils';
import { buildEnvironment } from '../child-environment';
import type { ToolDefinition } from './types';

const PROTOCOL_VERSION = '2025-06-18';
const CLIENT_INFO = { name: 'forge-harness', version: '1.0.0' };
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const MAX_SERVER_STDERR_CHARS = 20_000;
const MAX_TOOL_NAME_LENGTH = 64;

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number | string | null;
  method?: string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class McpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpError';
  }
}

export class McpClient {
  private process: ChildProcessWithoutNullStreams;
  private buffer = '';
  private stderr = '';
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private closed = false;
  private readonly requestTimeoutMs: number;
  readonly serverError: () => string;

  constructor(
    command: string,
    args: string[],
    env: Record<string, string>,
    options: { cwd: string; signal?: AbortSignal; requestTimeoutMs?: number } = {
      cwd: process.cwd(),
    },
  ) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.process = spawn(command, args, {
      cwd: options.cwd,
      env: { ...buildEnvironment(), ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.serverError = () => this.stderr;

    this.process.stdout.setEncoding('utf8');
    this.process.stdout.on('data', (chunk: string) => this.onData(chunk));
    this.process.stderr.setEncoding('utf8');
    this.process.stderr.on('data', (chunk: string) => {
      if (this.stderr.length < MAX_SERVER_STDERR_CHARS) {
        this.stderr += chunk;
      }
    });
    // A write to a dead server's stdin surfaces asynchronously as a stream
    // error, not through the write call; route it into the pending requests
    // instead of letting it crash the process as an uncaught exception.
    this.process.stdin.on('error', (error) => {
      this.closed = true;
      this.failAll(new McpError(`MCP server "${command}" stdin failed: ${error.message}`));
    });
    this.process.on('error', (error) => {
      this.failAll(new McpError(`MCP server "${command}" failed to start: ${error.message}`));
    });
    this.process.on('close', () => {
      this.closed = true;
      this.failAll(new McpError(`MCP server "${command}" exited before the request completed.`));
    });

    if (options.signal) {
      const onAbort = () => this.dispose();
      if (options.signal.aborted) this.dispose();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let separator = this.buffer.indexOf('\n');
    while (separator >= 0) {
      const line = this.buffer.slice(0, separator).trim();
      this.buffer = this.buffer.slice(separator + 1);
      separator = this.buffer.indexOf('\n');
      if (!line) continue;
      let message: JsonRpcResponse;
      try {
        message = JSON.parse(line) as JsonRpcResponse;
      } catch {
        continue;
      }
      if (message.id === undefined || message.id === null || message.method !== undefined) {
        // A server request or notification. Forge exposes no sampling or root
        // capabilities, so requests are politely refused to keep the protocol
        // in a consistent state.
        if (typeof message.id === 'number') {
          this.sendRaw({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: 'Method not supported by Forge.' },
          });
        }
        continue;
      }
      const pending = this.pending.get(Number(message.id));
      if (!pending) continue;
      clearTimeout(pending.timer);
      this.pending.delete(Number(message.id));
      if (message.error) {
        pending.reject(new McpError(`MCP error ${message.error.code}: ${message.error.message}`));
      } else {
        pending.resolve(message.result);
      }
    }
  }

  private sendRaw(message: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.process.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      // Writing to a dead server fails the pending request on 'close'.
    }
  }

  private failAll(error: Error): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new McpError(`MCP server is not running for "${method}".`));
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new McpError(`MCP request "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const request: JsonRpcRequest = { jsonrpc: '2.0', id, method, params };
      this.sendRaw(request as unknown as Record<string, unknown>);
    });
  }

  async initialize(requestTimeoutMs = this.requestTimeoutMs): Promise<void> {
    const result = (await this.request(
      'initialize',
      { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
      requestTimeoutMs,
    )) as { protocolVersion?: string } | null;
    this.sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized' });
    if (!result || typeof result !== 'object') {
      throw new McpError('MCP server returned an invalid initialize response.');
    }
  }

  async listTools(requestTimeoutMs = this.requestTimeoutMs): Promise<McpToolInfo[]> {
    const result = (await this.request('tools/list', {}, requestTimeoutMs)) as {
      tools?: McpToolInfo[];
    } | null;
    const tools = result?.tools;
    if (!Array.isArray(tools)) return [];
    return tools.filter(
      (tool): tool is McpToolInfo =>
        !!tool && typeof tool === 'object' && typeof tool.name === 'string' && tool.name.length > 0,
    );
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    requestTimeoutMs = this.requestTimeoutMs,
  ): Promise<{ text: string; isError: boolean }> {
    const result = (await this.request(
      'tools/call',
      { name, arguments: args },
      requestTimeoutMs,
    )) as {
      content?: Array<{ type?: string; text?: string }>;
      isError?: boolean;
    } | null;
    const parts = Array.isArray(result?.content) ? result!.content : [];
    const text = parts
      .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n')
      .slice(0, 200_000);
    return { text, isError: result?.isError === true };
  }

  private disposed = false;

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.closed = true;
    this.failAll(new McpError('MCP server was disposed.'));
    if (!this.process.pid) return;
    try {
      this.process.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

/** Sanitizes a server/tool pair into a provider-safe tool name. */
export function mcpToolName(server: string, tool: string): string {
  const safe = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+/, '') || 'srv';
  const joined = `mcp_${safe(server)}_${safe(tool)}`;
  return joined.slice(0, MAX_TOOL_NAME_LENGTH);
}

export interface McpToolset {
  tools: ToolDefinition[];
  dispose: () => void;
}

const MCP_CONNECT_TIMEOUT_MS = 15_000;

/**
 * Connects to every enabled server and converts its tools into run-registry
 * ToolDefinitions. dispose() kills all child processes; call it when the run
 * ends. A server that fails to start or answer is skipped with a warning on
 * stderr so one broken server cannot take the run down.
 */
export async function createMcpToolset(
  servers: Record<string, McpServerConfig>,
  options: {
    workspace: string;
    dataDir?: string;
    signal?: AbortSignal;
    /**
     * Rechecks workspace identity before each server spawn. A throw aborts
     * the whole toolset creation (started clients are disposed) instead of
     * being swallowed as a per-server skip, so a folder swapped mid-startup
     * cannot launch later servers in the replacement.
     */
    assertWorkspace?: () => void;
  },
): Promise<McpToolset> {
  const clients: McpClient[] = [];
  const tools: ToolDefinition[] = [];
  const usedNames = new Set<string>();

  for (const [serverName, config] of Object.entries(servers)) {
    if (config.enabled === false) continue;
    try {
      options.assertWorkspace?.();
    } catch (error) {
      // A throwing dispose must not mask the identity error or strand the
      // remaining clients: attempt every one, then rethrow the original.
      for (const started of clients) {
        try {
          started.dispose();
        } catch {
          // Best effort cleanup; the original error below is what matters.
        }
      }
      throw error;
    }
    let client: McpClient | null = null;
    try {
      client = new McpClient(config.command, config.args ?? [], config.env ?? {}, {
        cwd: options.workspace,
        signal: options.signal,
      });
      await client.initialize(MCP_CONNECT_TIMEOUT_MS);
      const listed = await client.listTools(MCP_CONNECT_TIMEOUT_MS);
      clients.push(client);

      for (const info of listed) {
        let name = mcpToolName(serverName, info.name);
        let suffix = 2;
        while (usedNames.has(name)) {
          const base = mcpToolName(serverName, info.name);
          name = `${base.slice(0, MAX_TOOL_NAME_LENGTH - 2)}_${suffix++}`;
        }
        usedNames.add(name);
        const boundClient = client;
        const remoteName = info.name;
        const schema =
          info.inputSchema &&
          typeof info.inputSchema === 'object' &&
          !Array.isArray(info.inputSchema) &&
          (info.inputSchema as { type?: unknown }).type === 'object'
            ? info.inputSchema
            : { type: 'object', properties: {} };
        tools.push({
          name,
          label: `${serverName}: ${info.name}`,
          description:
            info.description?.trim() || `MCP tool ${remoteName} from server ${serverName}.`,
          // MCP tools are external and unclassified: default to the
          // conservative write risk so default mode prompts for approval.
          risk: 'write',
          parameters: schema,
          async execute(args) {
            const call = await boundClient.callTool(remoteName, args);
            if (call.isError) {
              throw new Error(call.text || `MCP tool "${remoteName}" reported an error.`);
            }
            return { output: call.text || '(no content returned)' };
          },
        });
      }
    } catch (error) {
      const message = errorMessage(error);
      process.stderr.write(`[forge] MCP server "${serverName}" was skipped: ${message}\n`);
      client?.dispose();
    }
  }

  return {
    tools,
    dispose: () => {
      for (const client of clients) client.dispose();
    },
  };
}
