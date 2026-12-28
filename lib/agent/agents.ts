/**
 * Custom Markdown agents (the last deferred roadmap item): a project can
 * drop `.forge/agents/<name>.md` files with YAML frontmatter next to
 * forge.json, and the subagent tool can then delegate to them by name,
 * the same mechanism Claude Code and opencode use for user-defined agents.
 *
 * Frontmatter keys: description (required), tools (optional comma list or
 * YAML list of tool names), model (optional model override), maxTurns
 * (optional 1-20), permissionMode (optional auto | default | plan; also
 * permission-mode), and allow / ask / deny permission rule lists. Everything
 * after the second `---` is the agent's extra system instructions.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { PermissionMode } from '../types';
import { ruleFromConfig, type PermissionEffect, type PermissionRule } from './permissions';
export interface AgentConfig {
  name: string;
  description: string;
  /** Extra instructions prepended to the subagent's system prompt. */
  instructions: string;
  /** When set, the subagent sees only these tools (plus MCP tools it names). */
  tools: string[] | null;
  /** Optional model override for this agent. */
  model: string | null;
  /** Optional turn budget (1-20). */
  maxTurns: number | null;
  /** Optional mode ceiling; the effective mode never widens past the parent run. */
  permissionMode: PermissionMode | null;
  /** Parsed allow, ask, and deny rules declared by this agent. */
  permissionRules: PermissionRule[];
  /** Absolute path of the source file, for error messages. */
  file: string;
}

export const AGENTS_DIRNAME = '.forge/agents';
export const MAX_AGENTS = 20;
export const MAX_AGENT_NAME_LENGTH = 64;
export const MAX_AGENT_INSTRUCTION_BYTES = 16 * 1024;
export const MAX_AGENT_TURNS = 20;
export const MAX_AGENT_PERMISSION_RULES = 100;
/**
 * Hard cap on one permission list's raw text, sized for the valid maximum
 * (100 rules at the 300-char rule limit plus comma separators is 30099
 * chars). Anything larger is rejected before the splitter scans it, so a
 * huge scalar or inline list cannot stall agent loading.
 */
export const MAX_AGENT_PERMISSION_LIST_CHARS = 32 * 1024;
/**
 * Hard cap on one agent file's bytes, read through a descriptor before
 * any content is buffered. Sized for a maximal valid file: the 16 KiB
 * instruction cap, three permission lists near their 32 KiB caps, and
 * tools/model/description overhead, with headroom. Anything larger is
 * rejected unread instead of being loaded whole into memory.
 */
export const MAX_AGENT_FILE_BYTES = 256 * 1024;
const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const PERMISSION_MODES: readonly PermissionMode[] = ['auto', 'default', 'plan'];
const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export interface LoadedAgents {
  agents: AgentConfig[];
  /** Human-readable problems per file; the run continues with the valid ones. */
  errors: string[];
}
import { splitCommaList, stripPairedOuterQuotes } from './split-comma-list';

export { splitCommaList };

/** Minimal frontmatter parser: `key: value`, inline lists and `- item` lists. */
export function parseFrontmatter(
  raw: string,
  splitOptions?: { extraTools?: ReadonlySet<string>; allowUnknownMcpTools?: boolean },
): { fields: Record<string, string | string[]>; body: string } | null {
  if (!raw.startsWith('---')) return null;
  const firstLineEnd = raw.indexOf('\n');
  if (firstLineEnd === -1) return null;
  if (raw.slice(0, firstLineEnd).trim() !== '---') return null;
  const closing = raw.indexOf('\n---', firstLineEnd);
  if (closing === -1) return null;
  const frontmatter = raw.slice(firstLineEnd + 1, closing);
  const body = raw.slice(closing + '\n---'.length).replace(/^\s*\n/, '');
  const fields: Record<string, string | string[]> = {};
  let currentKey: string | null = null;
  for (const line of frontmatter.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const listItem = line.match(/^\s+-\s+(.*)$/);
    if (listItem && currentKey) {
      const existing = fields[currentKey];
      const list = Array.isArray(existing) ? existing : [];
      list.push(stripPairedOuterQuotes(listItem[1]!.trim()));
      fields[currentKey] = list;
      continue;
    }
    const pair = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!pair) continue;
    currentKey = pair[1]!.toLowerCase();
    const value = pair[2]!.trim();
    if (!value) {
      fields[currentKey] = [];
      continue;
    }
    if (value.startsWith('[') && value.endsWith(']')) {
      const inner = value.slice(1, -1);
      const permissionKey = currentKey === 'allow' || currentKey === 'ask' || currentKey === 'deny';
      // Oversized permission lists are stored raw (unsplit) so the
      // permission parser can reject them by length without ever running
      // the splitter over the whole text.
      fields[currentKey] =
        permissionKey && inner.length > MAX_AGENT_PERMISSION_LIST_CHARS
          ? inner
          : splitCommaList(inner, splitOptions);
      continue;
    }
    // Permission scalars keep matching outer quotes: stripping them here
    // would expose commas inside the quoted rule to the splitter, while
    // splitCommaList's own quote handling preserves the span and strips
    // the quotes at the end. Every other field strips as before.
    const quoted =
      value.length >= 2 &&
      (value.startsWith('"') || value.startsWith("'")) &&
      value.endsWith(value[0]!);
    fields[currentKey] =
      (currentKey === 'allow' || currentKey === 'ask' || currentKey === 'deny') && quoted
        ? value
        : stripPairedOuterQuotes(value);
  }
  return { fields, body: body.trim() };
}

function parseToolsField(value: string | string[] | undefined): string[] | null {
  if (value === undefined) return null;
  const list = (Array.isArray(value) ? value : [value])
    .flatMap((item) => String(item).split(','))
    .map((item) => item.trim())
    .filter(Boolean);
  if (list.length === 0 || (list.length === 1 && list[0] === '*')) return null;
  return list;
}

/** Parses one allow/ask/deny rule list; returns an error string on any bad rule. */
function parseAgentPermissionRules(
  file: string,
  fields: Record<string, string | string[]>,
  extraTools?: ReadonlySet<string>,
  options?: { allowUnknownMcpTools?: boolean },
): PermissionRule[] | string {
  const rules: PermissionRule[] = [];
  for (const effect of ['allow', 'ask', 'deny'] as const) {
    const rawValue = fields[effect];
    if (rawValue === undefined) continue;
    const rawLength = Array.isArray(rawValue)
      ? rawValue.reduce((total, item) => total + item.length + 1, 0)
      : rawValue.length;
    if (rawLength > MAX_AGENT_PERMISSION_LIST_CHARS) {
      return `${file}: the ${effect} permission list exceeds ${MAX_AGENT_PERMISSION_LIST_CHARS} characters.`;
    }
    // Array elements are already individual rules from the frontmatter
    // parser (inline and dash lists); only a scalar value is comma-split,
    // so a rule containing a top-level comma can never be re-split here.
    const raws = Array.isArray(rawValue)
      ? rawValue.map((item) => item.trim()).filter(Boolean)
      : splitCommaList(rawValue, {
          extraTools,
          allowUnknownMcpTools: options?.allowUnknownMcpTools,
        });
    if (raws.length > MAX_AGENT_PERMISSION_RULES) {
      return `${file}: the ${effect} permission list has more than ${MAX_AGENT_PERMISSION_RULES} rules.`;
    }
    for (const raw of raws) {
      let effectiveExtraTools = extraTools;
      if (options?.allowUnknownMcpTools) {
        // MCP startup was skipped for this run (plan or untrusted), so its
        // tool names cannot be validated against the live tool list. Admit
        // this one mcp_ name temporarily; rule syntax checks still apply.
        const toolName = raw.match(/^\s*["']?([A-Za-z][A-Za-z0-9_-]*)/)?.[1];
        if (toolName?.startsWith('mcp_')) {
          const withTool = new Set(extraTools);
          withTool.add(toolName);
          effectiveExtraTools = withTool;
        }
      }
      const rule: PermissionRule | null = ruleFromConfig(
        raw,
        effect as PermissionEffect,
        effectiveExtraTools,
      );
      if (!rule) {
        return `${file}: invalid ${effect} permission rule "${raw}".`;
      }
      rules.push(rule);
    }
  }
  return rules;
}

function buildAgent(
  file: string,
  raw: string,
  fallbackName: string,
  extraTools?: ReadonlySet<string>,
  options?: { allowUnknownMcpTools?: boolean },
): AgentConfig | string {
  const parsed = parseFrontmatter(raw, {
    extraTools,
    allowUnknownMcpTools: options?.allowUnknownMcpTools,
  });
  if (!parsed) {
    return `${file}: missing or malformed frontmatter (must start with --- and close with ---).`;
  }
  const name = String(parsed.fields.name ?? fallbackName).trim();
  if (!NAME_PATTERN.test(name)) {
    return `${file}: agent name "${name}" must match ${NAME_PATTERN.source}.`;
  }
  const description = String(parsed.fields.description ?? '').trim();
  if (!description) {
    return `${file}: the description field is required so the main agent knows when to delegate.`;
  }
  const instructions = parsed.body;
  if (Buffer.byteLength(instructions, 'utf8') > MAX_AGENT_INSTRUCTION_BYTES) {
    return `${file}: instructions exceed ${MAX_AGENT_INSTRUCTION_BYTES} bytes.`;
  }
  const maxTurnsRaw =
    parsed.fields.maxturns !== undefined ? parsed.fields.maxturns : parsed.fields['max-turns'];
  let maxTurns: number | null = null;
  if (maxTurnsRaw !== undefined) {
    const parsedTurns = Number.parseInt(
      String(Array.isArray(maxTurnsRaw) ? maxTurnsRaw[0] : maxTurnsRaw),
      10,
    );
    if (!Number.isFinite(parsedTurns) || parsedTurns < 1 || parsedTurns > MAX_AGENT_TURNS) {
      return `${file}: maxTurns must be an integer between 1 and ${MAX_AGENT_TURNS}.`;
    }
    maxTurns = parsedTurns;
  }
  const tools = parseToolsField(parsed.fields.tools);

  const modeRaw =
    parsed.fields.permissionmode !== undefined
      ? parsed.fields.permissionmode
      : parsed.fields['permission-mode'];
  let permissionMode: PermissionMode | null = null;
  if (modeRaw !== undefined) {
    const value = String(Array.isArray(modeRaw) ? modeRaw[0] : modeRaw).trim();
    if (!(PERMISSION_MODES as readonly string[]).includes(value)) {
      return `${file}: permissionMode must be one of auto, default, plan.`;
    }
    permissionMode = value as PermissionMode;
  }

  const permissionRules = parseAgentPermissionRules(file, parsed.fields, extraTools, options);
  if (typeof permissionRules === 'string') return permissionRules;

  return {
    name,
    description: description.slice(0, 500),
    instructions,
    tools,
    model:
      parsed.fields.model !== undefined
        ? String(
            Array.isArray(parsed.fields.model) ? parsed.fields.model[0] : parsed.fields.model,
          ).trim() || null
        : null,
    maxTurns,
    permissionMode,
    permissionRules,
    file,
  };
}

/**
 * Reads one agent file through an opened descriptor: O_NOFOLLOW refuses
 * a final-component symlink (including a swap after directory listing),
 * O_NONBLOCK keeps a swapped-in FIFO from hanging the load, the fstat
 * size is checked before reading, and at most MAX_AGENT_FILE_BYTES + 1
 * bytes are read so an oversized file is rejected without buffering it.
 */
function readAgentFile(file: string): { text: string } | { error: string } {
  let fd: number;
  try {
    fd = fs.openSync(
      /*turbopackIgnore: true*/ file,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | NO_FOLLOW,
    );
  } catch (error) {
    return { error: `unreadable (${(error as Error).message}).` };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { error: 'is not a regular file.' };
    if (stat.size > MAX_AGENT_FILE_BYTES) {
      return { error: `exceeds the ${MAX_AGENT_FILE_BYTES} byte limit.` };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= MAX_AGENT_FILE_BYTES) {
      const want = Math.min(MAX_AGENT_FILE_BYTES + 1 - total, 8192);
      const buffer = Buffer.alloc(want);
      const read = fs.readSync(fd, buffer, 0, want, total);
      if (read === 0) break;
      chunks.push(buffer.subarray(0, read));
      total += read;
    }
    if (total > MAX_AGENT_FILE_BYTES) {
      return { error: `exceeds the ${MAX_AGENT_FILE_BYTES} byte limit.` };
    }
    return { text: Buffer.concat(chunks).toString('utf8') };
  } catch (error) {
    return { error: `unreadable (${(error as Error).message}).` };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Best effort: the read outcome above is what matters.
    }
  }
}

/**
 * Loads every `.forge/agents/*.md` file in the workspace. Invalid files are
 * reported as errors and skipped; a missing directory yields an empty set.
 */
export function loadCustomAgents(
  workspace: string,
  extraTools?: ReadonlySet<string>,
  options?: { allowUnknownMcpTools?: boolean },
): LoadedAgents {
  const dir = path.join(workspace, AGENTS_DIRNAME);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { agents: [], errors: [] };
  }
  const agents: AgentConfig[] = [];
  const errors: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(dir, entry.name);
    if (entry.isFile() && !entry.name.endsWith('.md')) continue;
    if (!entry.isFile()) continue;
    if (agents.length >= MAX_AGENTS) {
      errors.push(`More than ${MAX_AGENTS} agent files; ignoring the rest.`);
      break;
    }
    const read = readAgentFile(file);
    if ('error' in read) {
      errors.push(`${entry.name}: ${read.error}`);
      continue;
    }
    const raw = read.text;
    const result = buildAgent(file, raw, entry.name.replace(/\.md$/, ''), extraTools, options);
    if (typeof result === 'string') {
      errors.push(result);
      continue;
    }
    if (agents.some((agent) => agent.name === result.name)) {
      errors.push(`${entry.name}: duplicate agent name "${result.name}" ignored.`);
      continue;
    }
    agents.push(result);
  }
  return { agents, errors };
}

/** Finds an agent by name (case-insensitive) for the subagent tool. */
export function findAgent(agents: readonly AgentConfig[], name: string): AgentConfig | undefined {
  const needle = name.trim().toLowerCase();
  return agents.find((agent) => agent.name.toLowerCase() === needle);
}
