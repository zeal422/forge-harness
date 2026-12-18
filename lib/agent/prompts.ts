import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import type { PermissionMode, TodoItem } from '../types';
import { resolveInsideWorkspace } from '../workspace';
import { buildEnvironment } from '../child-environment';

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

export function collectGitInfo(
  workspace: string,
  sourceEnv: Record<string, string | undefined> = process.env,
): GitInfo {
  const run = (args: string[]) =>
    spawnSync('git', args, {
      cwd: workspace,
      encoding: 'utf8',
      timeout: 5000,
      // Minimal allowlist only: host GIT_DIR, GIT_WORK_TREE, and
      // XDG_CONFIG_HOME are not forwarded, so environment-specified
      // repositories are ignored. Normal parent-directory discovery from
      // the workspace still applies.
      env: { ...buildEnvironment(sourceEnv), GIT_TERMINAL_PROMPT: '0' },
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

// 16KB rather than 8KB: real instruction files commonly exceed 8KB, and a
// mid-file cut drops whole rule sections. This cap stays a guardrail against
// runaway files, not a sizing target for well-kept instructions.
export const MAX_INSTRUCTION_BYTES = 16 * 1024;

// Lessons load independently of the instruction file: the log is useful in
// workspaces that keep no AGENTS.md, and it grows by appends, so it carries
// its own cap instead of sharing the instruction budget.
export const LESSONS_FILE = 'LESSONS.md' as const;

export const MAX_LESSONS_BYTES = 8 * 1024;

export interface ProjectInstructions {
  // Null when a workspace keeps a lessons log but no instruction file.
  file: (typeof INSTRUCTION_FILES)[number] | null;
  content: string;
  truncated: boolean;
  lessons?: { content: string; truncated: boolean } | null;
}

/**
 * Reads one workspace root file capped at maxBytes with a byte-safe cut.
 * `keep: 'tail'` retains the newest content instead of the opening, for
 * append-only logs where the latest entries matter most. Returns null when
 * the file is missing, not a regular file, or empty after trimming
 * (including content that vanishes inside the cut).
 */
function readCappedTextFile(
  workspace: string,
  name: string,
  maxBytes: number,
  keep: 'head' | 'tail' = 'head',
): { content: string; truncated: boolean } | null {
  let raw: string;
  try {
    // Containment first: a symlinked instruction file must not smuggle
    // outside content into the prompt. Escapes read as missing files.
    const full = resolveInsideWorkspace(workspace, name);
    const stat = fs.statSync(/*turbopackIgnore: true*/ full);
    if (!stat.isFile()) return null;
    raw = fs.readFileSync(/*turbopackIgnore: true*/ full, 'utf8');
  } catch {
    return null;
  }

  const buffer = Buffer.from(raw, 'utf8');
  if (buffer.byteLength > maxBytes) {
    if (keep === 'tail') {
      // A cut landing mid line leaves a partial first line to drop through
      // the first line break. A cut landing exactly on a boundary (the byte
      // before it is a newline) starts at a complete line, which stays.
      const start = buffer.byteLength - maxBytes;
      let cut = buffer
        .subarray(start)
        .toString('utf8')
        .replace(/^\uFFFD+/, '');
      if (buffer[start - 1] !== 0x0a) {
        const firstBreak = cut.indexOf('\n');
        if (firstBreak >= 0) cut = cut.slice(firstBreak + 1);
      }
      cut = cut.trim();
      return cut ? { content: cut, truncated: true } : null;
    }
    const cut = buffer
      .subarray(0, maxBytes)
      .toString('utf8')
      .replace(/\uFFFD+$/, '')
      .trim();
    return cut ? { content: cut, truncated: true } : null;
  }
  const content = raw.trim();
  return content ? { content, truncated: false } : null;
}

/**
 * Reads the workspace's instruction file (AGENTS.md, CLAUDE.md or GEMINI.md,
 * first match wins; empty files are skipped) capped at 16KB, plus LESSONS.md
 * under its own 8KB cap keeping the newest entries. Returns null only when
 * neither file yields content.
 */
export function collectProjectInstructions(workspace: string): ProjectInstructions | null {
  let instructions: ProjectInstructions | null = null;
  for (const name of INSTRUCTION_FILES) {
    const read = readCappedTextFile(workspace, name, MAX_INSTRUCTION_BYTES);
    if (read) {
      instructions = { file: name, content: read.content, truncated: read.truncated };
      break;
    }
  }

  const lessons = readCappedTextFile(workspace, LESSONS_FILE, MAX_LESSONS_BYTES, 'tail');
  if (!instructions && !lessons) return null;
  return {
    file: instructions?.file ?? null,
    content: instructions?.content ?? '',
    truncated: instructions?.truncated ?? false,
    lessons,
  };
}

function renderProjectInstructions(instructions: ProjectInstructions): string {
  const lessons = instructions.lessons ?? null;
  if (!instructions.file && !lessons) return '';

  const parts = [
    '# Project instructions',
    instructions.file
      ? `Loaded from ${instructions.file}${instructions.truncated ? ` (truncated to ${MAX_INSTRUCTION_BYTES / 1024}KB)` : ''}. This repository describes itself below; where it conflicts with the generic advice above, the repository guidance wins.`
      : 'No instruction file was found in this workspace, but its lessons log was loaded below.',
  ];
  if (instructions.content) parts.push(instructions.content);
  if (lessons) {
    parts.push(
      `## Lessons learned (LESSONS.md${lessons.truncated ? `, truncated to ${MAX_LESSONS_BYTES / 1024}KB, newest entries kept` : ''})\nRecorded failure modes for this project, each with its symptom, cause, guard, and proof. Treat them as standing warnings: do not repeat a guarded mistake, and when a fix reveals a new recurring failure mode, append a matching entry to LESSONS.md.\n\n${lessons.content}`,
    );
  }
  return parts.join('\n\n');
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

  const instructionsBlock = input.instructions ? renderProjectInstructions(input.instructions) : '';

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
