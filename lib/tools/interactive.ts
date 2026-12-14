import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isVercelDeployment } from '../deploy-target';
import type { TodoItem } from '../types';
import {
  ToolInputError,
  text,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from './types';

const todoSchema = z.object({
  todos: z.array(
    z.object({
      id: z.string().optional(),
      content: z.string().min(1),
      status: z.enum(['pending', 'in_progress', 'completed']),
      priority: z.enum(['high', 'medium', 'low']).optional(),
    }),
  ),
});

const askSchema = z.object({
  question: z.string().min(1),
  options: z.array(z.string().min(1)).max(6).optional(),
});

const subagentSchema = z.object({
  description: z.string().min(1),
  prompt: z.string().min(1),
  maxTurns: z.number().int().min(1).max(20).optional(),
  /** True runs the subagent detached; its result arrives as a later message. */
  background: z.boolean().optional(),
  /** Name of a custom agent defined in .forge/agents. */
  agent: z.string().trim().min(1).max(64).optional(),
});

export const todoTool: ToolDefinition = {
  name: 'todo_write',
  label: 'Update todos',
  description:
    'Create or replace the task checklist for this session. Use it before multi-step work and update statuses as you progress. Exactly one task should be in_progress at a time.',
  risk: 'interactive',
  parameters: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            content: { type: 'string' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
            priority: { type: 'string', enum: ['high', 'medium', 'low'] },
          },
          required: ['content', 'status'],
        },
      },
    },
    required: ['todos'],
  },
  async execute(args, ctx: ToolContext): Promise<ToolResult> {
    const parsed = todoSchema.safeParse(args);
    if (!parsed.success) {
      throw new ToolInputError(parsed.error.issues.map((issue) => issue.message).join('; '));
    }
    const todos: TodoItem[] = parsed.data.todos.map((todo) => ({
      id: todo.id || `todo-${randomUUID().slice(0, 8)}`,
      content: todo.content,
      status: todo.status,
      priority: todo.priority,
    }));
    ctx.setTodos(todos);
    const icon = (status: TodoItem['status']) =>
      status === 'completed' ? '[x]' : status === 'in_progress' ? '[>]' : '[ ]';
    const body = todos.map((todo) => `${icon(todo.status)} ${todo.content}`).join('\n');
    return text(`Todo list updated (${todos.length} items):\n${body}`, { todos });
  },
};

export const askUserTool: ToolDefinition = {
  name: 'ask_user',
  label: 'Ask user',
  description:
    'Ask the user a clarifying question when requirements are ambiguous. The run pauses until the user answers. Provide 2-4 options when a choice is needed.',
  risk: 'interactive',
  parameters: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'The question to ask the user.' },
      options: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional short answers the user can pick from.',
      },
    },
    required: ['question'],
  },
  async execute(args, ctx: ToolContext): Promise<ToolResult> {
    const parsed = askSchema.safeParse(args);
    if (!parsed.success) {
      throw new ToolInputError(parsed.error.issues.map((issue) => issue.message).join('; '));
    }
    // Pending questions live in one instance's registry; on Vercel the
    // answer POST may land on another instance and never resolve.
    if (isVercelDeployment()) {
      throw new ToolInputError(
        'ask_user is unavailable in Vercel mode, which is auto-only. Proceed with the best available interpretation.',
      );
    }
    ctx.emit({
      type: 'question',
      callId: ctx.callId,
      question: parsed.data.question,
      options: parsed.data.options,
    });
    const answer = await ctx.askUser(parsed.data.question, parsed.data.options);
    const trimmed = answer.trim();
    return text(
      trimmed ? `User answered: ${trimmed}` : 'The user dismissed the question without answering.',
      { question: parsed.data.question, options: parsed.data.options, answer },
    );
  },
};

export const subagentTool: ToolDefinition = {
  name: 'subagent',
  label: 'Run subagent',
  description:
    'Delegate a self-contained subtask to a fresh agent with its own context window. The subagent can read, search, edit and run commands, but cannot ask the user or spawn further agents. Use it for isolated research or implementation chunks and explain exactly what to return. When the system prompt lists custom agents, pass one in "agent" to reuse its instructions, tool restrictions and turn budget. Set background to true for long research tasks: the tool returns immediately and the result arrives as a message when the subagent finishes (max 3 concurrent).',
  risk: 'execute',
  parameters: {
    type: 'object',
    properties: {
      description: { type: 'string', description: 'Short description of the delegated task.' },
      prompt: {
        type: 'string',
        description: 'Complete, self-contained instructions for the subagent.',
      },
      agent: {
        type: 'string',
        description: 'Optional name of a custom agent from .forge/agents to delegate to.',
      },
      maxTurns: {
        type: 'number',
        description: 'Maximum agent turns for the subagent (default 8, max 20).',
      },
      background: {
        type: 'boolean',
        description:
          'Run detached: return immediately and deliver the result as a message later. Default false.',
      },
    },
    required: ['description', 'prompt'],
  },
  async execute(args, ctx: ToolContext): Promise<ToolResult> {
    const parsed = subagentSchema.safeParse(args);
    if (!parsed.success) {
      throw new ToolInputError(parsed.error.issues.map((issue) => issue.message).join('; '));
    }
    if (!ctx.runSubagent) {
      throw new ToolInputError('Subagents are not available in this context.');
    }
    if (parsed.data.agent) {
      const known = ctx.agents?.some(
        (agent) => agent.name.toLowerCase() === parsed.data.agent!.toLowerCase(),
      );
      if (!known) {
        const available = ctx.agents?.map((agent) => agent.name).join(', ') || 'none defined';
        throw new ToolInputError(
          `Unknown agent "${parsed.data.agent}". Custom agents available: ${available}.`,
        );
      }
    }
    ctx.emit({
      type: 'subagent_log',
      callId: ctx.callId,
      message: `Starting subagent: ${parsed.data.description}${
        parsed.data.agent ? ` (${parsed.data.agent})` : ''
      }${parsed.data.background ? ' (background)' : ''}`,
    });
    const result = await ctx.runSubagent({
      description: parsed.data.description,
      prompt: parsed.data.prompt,
      maxTurns: parsed.data.maxTurns,
      background: parsed.data.background,
      agent: parsed.data.agent,
    });
    if (
      parsed.data.background &&
      (result.startsWith('Subagent "') || result.startsWith('Background subagent limit'))
    ) {
      // The runner returned immediately (started or refused); nothing to summarize yet.
      return text(result, {
        description: parsed.data.description,
        background: true,
        started: result.startsWith('Subagent "'),
      });
    }
    ctx.emit({
      type: 'subagent_log',
      callId: ctx.callId,
      message: `Subagent finished: ${parsed.data.description}`,
    });
    return text(result.trim() || 'The subagent finished without returning a summary.', {
      description: parsed.data.description,
      result: result.slice(0, 20_000),
    });
  },
};
