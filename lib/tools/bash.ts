import { z } from 'zod';
import { truncate } from '../utils';
import {
  ToolInputError,
  text,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from './types';
import { classifyBashCommand } from './bash-classify';
import { DEFAULT_TIMEOUT_MS, runBash, summarize } from './bash-run';

export {
  classifyBashCommand,
  isBlockedCommand,
  isReadOnlySubcommand,
  splitSubcommands,
  stripWrappers,
  type BashRiskClass,
} from './bash-classify';
export { buildEnvironment, runBash, type BashRunResult } from './bash-run';

const bashSchema = z.object({
  command: z.string().min(1, 'command is required'),
  timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
  cwd: z.string().optional(),
});

export const bashTool: ToolDefinition = {
  name: 'bash',
  label: 'Shell',
  description:
    'Execute a shell command in the session workspace. Use it to install dependencies, run tests, builds, linters and git operations. Commands run with bash -c. Read-only commands (ls, cat, grep, git status and similar) run without approval; writes and builds require approval in default mode. Long output is truncated but the full log path is returned.',
  risk: 'execute',
  evaluateRisk: (args) => {
    const command = String(args.command ?? args.cmd ?? '');
    return command.trim() && classifyBashCommand(command) === 'read' ? 'read' : 'execute';
  },
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The bash command to execute.' },
      timeoutMs: {
        type: 'number',
        description: `Timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}, max 600000).`,
      },
      cwd: {
        type: 'string',
        description:
          'Working directory relative to the workspace root. Defaults to the workspace root.',
      },
    },
    required: ['command'],
  },
  async execute(args, ctx: ToolContext): Promise<ToolResult> {
    const normalized: Record<string, unknown> = { ...args };
    if (normalized.command === undefined && typeof normalized.cmd === 'string') {
      normalized.command = normalized.cmd;
    }
    const parsed = bashSchema.safeParse(normalized);
    if (!parsed.success) {
      throw new ToolInputError(parsed.error.issues.map((issue) => issue.message).join('; '));
    }
    const result = await runBash({
      command: parsed.data.command,
      workspace: ctx.workspace,
      cwd: parsed.data.cwd,
      timeoutMs: parsed.data.timeoutMs,
      signal: ctx.signal,
      dataDir: ctx.dataDir,
      sandbox: ctx.sandbox,
      assertWorkspace: ctx.assertWorkspace,
      secrets: ctx.secrets,
    });
    const uiData = {
      ...result,
      stdout: truncate(result.stdout, 60_000),
      stderr: truncate(result.stderr, 60_000),
    };
    return text(summarize(result), uiData);
  },
};
