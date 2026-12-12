import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { PermissionMode, TodoItem } from '../types';

interface SystemPromptInput {
  workspace: string;
  mode: PermissionMode;
  todos: TodoItem[];
  model: string;
  toolIndex: string;
  git?: GitInfo;
  instructions?: ProjectInstructions | null;
  /** Custom agents from .forge/agents, listed so the model can delegate. */
  agents?: Array<{ name: string; description: string }>;
  /** Extra instructions for a custom subagent run. */
  agentInstructions?: string;
}

export interface GitInfo {
  branch: string | null;
  status: string[];
  recentCommits: string[];
  isRepo: boolean;
}

export function collectGitInfo(workspace: string): GitInfo {
  const run = (args: string[]) =>
    spawnSync('git', args, {
      cwd: workspace,
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });

  const branchResult = run(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branchResult.status !== 0) {
    return { branch: null, status: [], recentCommits: [], isRepo: false };
  }
  const statusResult = run(['status', '--short']);
  const logResult = run(['log', '--oneline', '-5']);
  return {
    branch: branchResult.stdout.trim(),
    status: statusResult.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 40),
    recentCommits: logResult.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 5),
    isRepo: true,
  };
}

function renderTodos(todos: TodoItem[]): string {
  if (todos.length === 0) return '(no todos yet)';
  return todos
    .map((todo) => {
      const icon =
        todo.status === 'completed' ? '[x]' : todo.status === 'in_progress' ? '[>]' : '[ ]';
      return `${icon} ${todo.content}`;
    })
    .join('\n');
}

/** Instruction files checked in order at the workspace root. */
export const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'] as const;

export const MAX_INSTRUCTION_BYTES = 8 * 1024;

export interface ProjectInstructions {
  file: (typeof INSTRUCTION_FILES)[number];
  content: string;
  truncated: boolean;
}

/**
 * Reads the workspace's instruction file (AGENTS.md, CLAUDE.md or GEMINI.md,
 * first match wins; empty files are skipped) capped at 8KB.
 */
export function collectProjectInstructions(workspace: string): ProjectInstructions | null {
  for (const name of INSTRUCTION_FILES) {
    const full = path.join(/*turbopackIgnore: true*/ workspace, name);
    let raw: string;
    try {
      const stat = fs.statSync(/*turbopackIgnore: true*/ full);
      if (!stat.isFile()) continue;
      raw = fs.readFileSync(/*turbopackIgnore: true*/ full, 'utf8');
    } catch {
      continue;
    }

    const buffer = Buffer.from(raw, 'utf8');
    if (buffer.byteLength > MAX_INSTRUCTION_BYTES) {
      const cut = buffer
        .subarray(0, MAX_INSTRUCTION_BYTES)
        .toString('utf8')
        .replace(/\uFFFD+$/, '')
        .trim();
      if (cut) return { file: name, content: cut, truncated: true };
      continue;
    }
    const content = raw.trim();
    if (content) return { file: name, content, truncated: false };
  }
  return null;
}

export function buildSystemPrompt(input: SystemPromptInput): string {
  const git = input.git ?? collectGitInfo(input.workspace);
  const date = new Date().toISOString().slice(0, 10);
  const modeDescription =
    input.mode === 'auto'
      ? 'Auto mode: tools run without approval. Still be careful and explain risky actions.'
      : input.mode === 'plan'
        ? 'Plan mode: read-only. You may inspect files, search and research, but you cannot write files or run commands. Produce a concrete plan.'
        : 'Default mode: file writes, edits and shell commands require user approval before they run.';

  const gitBlock = git.isRepo
    ? `Repository: ${git.branch ?? 'detached HEAD'}
$ git status --short
${git.status.length > 0 ? git.status.join('\n') : '(clean)'}
Recent commits:
${git.recentCommits.length > 0 ? git.recentCommits.join('\n') : '(none)'}`.trim()
    : 'Repository: not a git repository';

  const instructionsBlock = input.instructions
    ? `# Project instructions
Loaded from ${input.instructions.file}${input.instructions.truncated ? ' (truncated to 8KB)' : ''}. This repository describes itself below; where it conflicts with the generic advice above, the repository guidance wins.

${input.instructions.content}`
    : '';

  const agentsBlock =
    input.agents && input.agents.length > 0
      ? `# Custom agents
Specialized subagents defined by this project (.forge/agents). Pass the agent's name in the subagent tool's "agent" field to delegate with its instructions, tool restrictions and turn budget.
${input.agents.map((agent) => `- ${agent.name}: ${agent.description}`).join('\n')}`
      : '';

  const agentInstructionsBlock = input.agentInstructions
    ? `# Agent instructions
You are running as a specialized subagent. These instructions come from your definition file and take precedence over the generic advice above.

${input.agentInstructions}`
    : '';

  return `You are Forge, an autonomous coding agent operating inside a sandboxed workspace. You solve real engineering tasks end to end: inspect the code, plan, implement, run tools and tests, and verify your work before reporting back.

# Environment
- Workspace: ${input.workspace}
- Date: ${date}
- Model: ${input.model}
- Permission mode: ${modeDescription}
- ${gitBlock}

# Available tools
${input.toolIndex}

# How to work
1. Understand before changing. Read the relevant files, search the codebase with grep/glob, and inspect package scripts and tests. Never invent file contents or APIs.
2. Plan multi-step work. Call todo_write before non-trivial tasks (3+ steps), keep exactly one task in_progress, and mark tasks completed as you finish them.
3. Make focused changes. Use read_file before edit_file; use edit_file with enough context to be unique; use write_file only for new files or full rewrites. Preserve existing formatting and style.
4. Verify your work. Run the project's tests, typecheck and linter with bash when available. If a test fails, fix the root cause rather than weakening the test. Report actual command results, never claim success you did not observe.
5. Use subagent for isolated, well-specified subtasks that would otherwise flood the main context (for example "research how X is configured and return a summary"). Do not delegate the whole task.${
    input.agents && input.agents.length > 0
      ? ' When a task matches a custom agent below, delegate to it by name instead of writing the full prompt yourself.'
      : ''
  }
6. Ask the user with ask_user only when a decision materially changes the result and cannot be inferred from the code. Otherwise choose the sensible default and state the assumption.
7. Use web_search and fetch_url for current documentation, library APIs and unfamiliar error messages. Prefer official sources.
8. Stay inside the workspace. Never read or print credentials, environment secrets or harness configuration. Do not rewrite git history, force-push, or run destructive commands.

# Current todo list
${renderTodos(input.todos)}
${instructionsBlock ? `\n${instructionsBlock}\n` : ''}${agentsBlock ? `\n${agentsBlock}\n` : ''}${
    agentInstructionsBlock ? `\n${agentInstructionsBlock}\n` : ''
  }
# Response style
Think and act in the tool loop; keep user-facing text concise. Before finishing, summarize what changed, which commands you ran and their results, and any remaining risks or follow-ups. Use Markdown only for the final user-facing summary, not inside tool arguments.`;
}

export const SUMMARIZER_PROMPT = `Summarize the following coding-session history for an AI agent that will continue the work. Preserve:
- the user's goals and constraints
- files that were created or modified and why
- commands that were run and their important results
- errors encountered and how they were resolved
- decisions still pending
Be concrete and compact (under 1200 words). Output only the summary.`;
