import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import type { PermissionMode, TodoItem } from '../types';
import { resolveInsideWorkspace } from '../workspace';
import { buildEnvironment } from '../child-environment';
import {
  INSTRUCTION_FILES,
  MAX_GLOBAL_INSTRUCTION_BYTES,
  loadGlobalInstructions,
  loadNestedInstructions,
  type GlobalInstructionSource,
  type LoadedGlobalInstructions,
  type LoadedNestedInstructions,
} from './instructions';
import { loadWorkspaceRules, renderRulePrompt, type WorkspaceRule } from './rules';

export { INSTRUCTION_FILES };
export type { GlobalInstructionSource, LoadedGlobalInstructions, LoadedNestedInstructions };
export type { WorkspaceRule };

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
  /** Workspace skills from .forge/skills, listed by id so the model can load one. */
  skills?: Array<{ id: string; name: string; description: string }>;
  /** Extra instructions for a custom subagent run. */
  agentInstructions?: string;
}

export interface GitInfo {
  branch: string | null;
  // Null means the underlying git command failed and the value is
  // unavailable, which is distinct from an empty (clean / none) result.
  status: string[] | null;
  recentCommits: string[] | null;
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
  // A failed status or log command is unavailable data, not empty data:
  // conflating the two would render a false "(clean)" or "(none)".
  // A detached checkout makes rev-parse print the literal HEAD, which is
  // not a branch name, so it maps to null and renders as detached HEAD.
  const rawBranch = branchResult.stdout.trim();
  return {
    branch: rawBranch === 'HEAD' ? null : rawBranch,
    status:
      statusResult.status === 0
        ? statusResult.stdout
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
            .slice(0, 40)
        : null,
    recentCommits:
      logResult.status === 0
        ? logResult.stdout
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
            .slice(0, 5)
        : null,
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
  /** User-level global instructions, when a non-empty file was found. */
  global?: LoadedGlobalInstructions | null;
  /** Scoped subdirectory instructions, shallowest first. */
  nested?: LoadedNestedInstructions[];
  /** Path-scoped rules from .forge/rules, in filename order. */
  rules?: WorkspaceRule[];
  /** Loader diagnostics merged for the run's config warnings. */
  errors?: string[];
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
  let fd: number;
  try {
    // Containment first: a symlinked instruction file must not smuggle
    // outside content into the prompt. Escapes read as missing files.
    const full = resolveInsideWorkspace(workspace, name);
    // O_NONBLOCK keeps a FIFO instruction file from blocking the open
    // forever when nobody writes to it; the fstat check below still
    // rejects anything that is not a regular file.
    fd = fs.openSync(
      /*turbopackIgnore: true*/ full,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
    );
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    // Every read request stays within the cap: a huge workspace file is
    // never loaded whole just to be cut down afterwards.
    const readRange = (start: number, length: number): Buffer => {
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const read = fs.readSync(fd, buffer, offset, length - offset, start + offset);
        if (read === 0) break;
        offset += read;
      }
      return buffer.subarray(0, offset);
    };

    let truncated = stat.size > maxBytes;
    let buffer: Buffer;
    if (!truncated) {
      buffer = readRange(0, maxBytes);
      // A file that grew past the cap after fstatSync must take the
      // truncation path instead of returning a partial read as whole.
      if (buffer.length === maxBytes && readRange(maxBytes, 1).length === 1) {
        truncated = true;
      }
    } else if (keep === 'head') {
      buffer = readRange(0, maxBytes);
      // A short read means the file shrank under the cap after the size
      // check, so the bytes just read are the whole current file. A full
      // buffer still needs the one-byte probe: an exact-cap file dropped
      // nothing, a still-oversized file has more past the cap.
      if (buffer.length < maxBytes) truncated = false;
      else if (readRange(maxBytes, 1).length === 0) truncated = false;
    } else {
      buffer = Buffer.alloc(0);
    }

    if (truncated) {
      if (keep === 'tail') {
        // Refresh the size so appends since the first check are included
        // in the selected tail. A shrink between this check and the reads
        // shows up as a short positional read; retry from a fresh size a
        // bounded number of times instead of returning nothing.
        for (let attempt = 0; attempt < 3; attempt++) {
          const refreshedSize = fs.fstatSync(fd).size;
          if (refreshedSize <= maxBytes) {
            // The file shrank back under the cap: its current contents are
            // whole again, so this is not a truncation. A full buffer
            // means it regrew past the cap before the read, so probe one
            // byte past the cap and retry from a fresh size instead of
            // silently dropping the rest.
            const whole = readRange(0, maxBytes);
            if (whole.length === maxBytes && readRange(maxBytes, 1).length === 1) {
              continue;
            }
            const content = whole.toString('utf8').trim();
            return content ? { content, truncated: false } : null;
          }
          const start = refreshedSize - maxBytes;
          // A cut landing mid line leaves a partial first line to drop through
          // the first line break. A cut landing exactly on a boundary (the byte
          // before it is a newline) starts at a complete line, which stays.
          const preceding = readRange(start - 1, 1);
          const tailBuffer = readRange(start, maxBytes);
          if (preceding.length !== 1 || tailBuffer.length !== maxBytes) {
            continue;
          }
          let cut = tailBuffer.toString('utf8').replace(/^\uFFFD+/, '');
          if (preceding[0] !== 0x0a) {
            const firstBreak = cut.indexOf('\n');
            if (firstBreak >= 0) cut = cut.slice(firstBreak + 1);
          }
          cut = cut.trim();
          return cut ? { content: cut, truncated: true } : null;
        }
        return null;
      }
      const cut = buffer
        .toString('utf8')
        .replace(/\uFFFD+$/, '')
        .trim();
      return cut ? { content: cut, truncated: true } : null;
    }
    const content = buffer.toString('utf8').trim();
    return content ? { content, truncated: false } : null;
  } catch {
    return null;
  } finally {
    // A close failure must not mask the value the read already produced.
    try {
      fs.closeSync(fd);
    } catch {
      // The descriptor is released by the kernel on process exit at worst.
    }
  }
}

/**
 * Reads the workspace's instruction file (AGENTS.md, CLAUDE.md or GEMINI.md,
 * first match wins; empty files are skipped) capped at 16KB, plus LESSONS.md
 * under its own 8KB cap keeping the newest entries, the user-level global
 * file, nested subdirectory instructions, and path-scoped rules. Returns
 * null only when none of them yield content. Loader diagnostics ride along
 * on `errors` so the session runner can merge them into config warnings.
 */
export function collectProjectInstructions(
  workspace: string,
  source?: GlobalInstructionSource,
): ProjectInstructions | null {
  let instructions: ProjectInstructions | null = null;
  for (const name of INSTRUCTION_FILES) {
    const read = readCappedTextFile(workspace, name, MAX_INSTRUCTION_BYTES);
    if (read) {
      instructions = { file: name, content: read.content, truncated: read.truncated };
      break;
    }
  }

  const lessons = readCappedTextFile(workspace, LESSONS_FILE, MAX_LESSONS_BYTES, 'tail');
  const { global, errors: globalErrors } = loadGlobalInstructions(source);
  const { nested, errors: nestedErrors } = loadNestedInstructions(workspace);
  const { rules, errors: ruleErrors } = loadWorkspaceRules(workspace);
  const errors = [...globalErrors, ...nestedErrors, ...ruleErrors];
  // Errors-only snapshots still return so the runner can surface them as
  // config warnings; rendering ignores an otherwise empty snapshot.
  const empty = !instructions && !lessons && !global && nested.length === 0 && rules.length === 0;
  if (empty && errors.length === 0) return null;
  return {
    file: instructions?.file ?? null,
    content: instructions?.content ?? '',
    truncated: instructions?.truncated ?? false,
    lessons,
    global,
    nested,
    rules,
    errors,
  };
}

function renderProjectInstructions(instructions: ProjectInstructions): string {
  const lessons = instructions.lessons ?? null;
  const global = instructions.global ?? null;
  const nested = instructions.nested ?? [];
  const rules = instructions.rules ?? [];
  const hasExtensions = Boolean(global) || nested.length > 0 || rules.length > 0;
  if (!instructions.file && !lessons && !hasExtensions) return '';

  const parts = ['# Project instructions'];
  if (hasExtensions)
    parts.push(
      'Instruction precedence, lowest to highest: global user instructions are defaults, then root project instructions, then nested directory instructions (deeper, more specific directories override shallower ones), then matching path-scoped rules. Path-scoped rules apply only to matching paths and are listed in filename order; later matching rules override earlier matching rules on conflict.',
    );
  if (global)
    parts.push(
      `## Global instructions (from ${global.path}${global.truncated ? `, truncated to ${MAX_GLOBAL_INSTRUCTION_BYTES / 1024}KB` : ''})\n\n${global.content}`,
    );
  if (instructions.file) {
    parts.push(
      `## Root instructions (${instructions.file})\nLoaded from ${instructions.file}${instructions.truncated ? ` (truncated to ${MAX_INSTRUCTION_BYTES / 1024}KB)` : ''}. This repository describes itself below; where it conflicts with the generic advice above, the repository guidance wins.`,
    );
  } else if (hasExtensions)
    parts.push(
      'No root instruction file was found in this workspace, but global, nested, or path-scoped instructions were loaded below and still apply.',
    );
  else
    parts.push(
      'No instruction file was found in this workspace, but its lessons log was loaded below.',
    );
  if (instructions.content) parts.push(instructions.content);
  for (const entry of nested) {
    parts.push(
      `## Nested instructions for ${entry.directory}/ (${entry.file}${entry.truncated ? ', truncated to fit the nested instruction budget' : ''})\nApplies to files under ${entry.directory}/ in this workspace. On conflict, deeper nested instructions override shallower ones.\n\n${entry.content}`,
    );
  }
  if (rules.length > 0) {
    const rendered = rules.map((rule) => renderRulePrompt(rule)).join('\n\n');
    parts.push(
      `## Path-scoped rules\nThese rules apply only to matching paths, in filename order; later matching rules override earlier matching rules on conflict.\n\n${rendered}`,
    );
  }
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
${git.status === null ? '(unavailable)' : git.status.length > 0 ? git.status.join('\n') : '(clean)'}
Recent commits:
${git.recentCommits === null ? '(unavailable)' : git.recentCommits.length > 0 ? git.recentCommits.join('\n') : '(none)'}`.trim()
    : 'Repository: not a git repository';

  const instructionsBlock = input.instructions ? renderProjectInstructions(input.instructions) : '';

  const agentsBlock =
    input.agents && input.agents.length > 0
      ? `# Custom agents
Specialized subagents defined by this project (.forge/agents). Pass the agent's name in the subagent tool's "agent" field to delegate with its instructions, tool restrictions and turn budget.
${input.agents.map((agent) => `- ${agent.name}: ${agent.description}`).join('\n')}`
      : '';

  // Progressive disclosure: only id, label, and description reach the
  // prompt. The skill body and supporting file contents load later
  // through the skill tool when a task actually matches.
  const skillsBlock =
    input.skills && input.skills.length > 0
      ? `# Skills
Workspace skills defined by this project (.forge/skills). When a task matches a skill below, call the skill tool with its id to load the full instructions before working.
${input.skills.map((skill) => `- ${skill.id}${skill.name !== skill.id ? ` (${skill.name})` : ''}: ${skill.description}`).join('\n')}`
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
${instructionsBlock ? `\n${instructionsBlock}\n` : ''}${agentsBlock ? `\n${agentsBlock}\n` : ''}${skillsBlock ? `\n${skillsBlock}\n` : ''}${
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
