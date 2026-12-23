import path from 'node:path';
import type { HarnessStore } from '../db';
import type { PermissionMode, ToolName, ToolRisk } from '../types';
import { hasTool } from '../tools/registry';
import {
  loadForgeConfig,
  parsePermissionRule,
  ruleMatchesBashCommand,
  ruleMatchesCall,
} from '../config';
import { splitSubcommands } from '../tools/bash';

export type PermissionDecision = 'allow' | 'deny' | 'ask';

export interface PermissionEvaluation {
  decision: PermissionDecision;
  reason: string;
}

/**
 * A normalized permission rule. `specifier === null` covers every use of the
 * tool; otherwise it is a glob over the tool's call specifier (command line,
 * workspace path, URL, ...).
 */
export interface PermissionRule {
  tool: ToolName;
  specifier: string | null;
  effect: 'allow' | 'deny';
  /** Display form used in decision reasons. */
  raw: string;
}

const RISK_LABELS: Record<ToolRisk, string> = {
  read: 'reads files',
  write: 'writes to the workspace',
  execute: 'runs shell commands',
  network: 'accesses the network',
  interactive: 'interacts with the user',
};

const DOMAIN_PREFIX = 'domain:';

function stripHostPort(host: string): string {
  return host.replace(/:\d+$/, '');
}

/** Normalizes a tool path argument to a workspace-relative posix path. */
function normalizeWorkspacePath(workspace: string, input: string): string {
  const resolved = path.resolve(path.resolve(workspace), input);
  const relative = path.relative(path.resolve(workspace), resolved);
  if (relative === '') return '.';
  return relative.split(path.sep).join('/');
}

/** Extracts the string a rule's specifier is matched against, per tool. */
export function specifierForTool(
  tool: ToolName,
  args: Record<string, unknown>,
  workspace: string,
): string | null {
  switch (tool) {
    case 'bash': {
      const command = String(args.command ?? args.cmd ?? '').trim();
      return command || null;
    }
    case 'read_file':
    case 'write_file':
    case 'edit_file':
    case 'list_dir': {
      const input = String(args.path ?? '').trim();
      if (!input) return null;
      return normalizeWorkspacePath(workspace, input);
    }
    case 'glob':
    case 'grep': {
      const pattern = String(args.pattern ?? '').trim();
      return pattern || null;
    }
    case 'fetch_url': {
      const url = String(args.url ?? '').trim();
      return url || null;
    }
    default:
      return null;
  }
}

function fetchHost(url: string): string | null {
  try {
    return stripHostPort(new URL(url).host);
  } catch {
    return null;
  }
}

function ruleApplies(rule: PermissionRule, tool: ToolName, specifier: string | null): boolean {
  if (rule.tool !== tool) return false;
  if (rule.specifier === null) return true;
  if (!specifier) return false;

  if (tool === 'fetch_url' && rule.specifier.startsWith(DOMAIN_PREFIX)) {
    const host = rule.specifier.slice(DOMAIN_PREFIX.length);
    const actual = fetchHost(specifier);
    return !!actual && (actual === host || actual.endsWith(`.${host}`));
  }
  if (tool === 'bash') {
    return ruleMatchesBashCommand(
      { tool, specifier: rule.specifier, raw: rule.raw },
      specifier,
      rule.effect,
    );
  }
  return ruleMatchesCall({ tool, specifier: rule.specifier, raw: rule.raw }, tool, specifier);
}

/** Builds a normalized rule from a forge.json rule string. */
export function ruleFromConfig(
  raw: string,
  effect: 'allow' | 'deny',
  extraTools?: ReadonlySet<string>,
): PermissionRule | null {
  const parsed = parsePermissionRule(raw, extraTools);
  if (!parsed) return null;
  return { tool: parsed.tool, specifier: parsed.specifier, effect, raw: parsed.raw };
}

/** Builds a normalized rule from a stored permission_rules row. */
export function ruleFromRecord(
  tool: string,
  pattern: string,
  effect: 'allow' | 'deny',
  extraTools?: ReadonlySet<string>,
): PermissionRule | null {
  const parsed = parsePermissionRule(pattern === '' ? tool : `${tool}(${pattern})`, extraTools);
  if (!parsed) return null;
  return { tool: parsed.tool, specifier: parsed.specifier, effect, raw: parsed.raw };
}

/**
 * Rejects unknown tools and unparseable patterns up front; anything that
 * fails parsePermissionRule would otherwise be stored and then silently
 * ignored by collectPermissionRules. `extraTools` carries the run's dynamic
 * MCP tool names.
 */
export function validateRuleInput(
  tool: string,
  pattern: string,
  extraTools?: ReadonlySet<string>,
): { ok: true } | { ok: false; error: string } {
  if (!hasTool(tool, extraTools)) {
    return { ok: false, error: `Unknown tool "${tool}".` };
  }
  const parsed = ruleFromRecord(tool, pattern, 'allow', extraTools);
  if (!parsed) {
    return {
      ok: false,
      error: `Invalid rule pattern "${pattern}". Use a tool name or tool(glob).`,
    };
  }
  return { ok: true };
}

/**
 * Collects the rules that apply to a run: forge.json rules for the workspace
 * plus the persisted rules from the database (project rules and this
 * session's own rules). `dynamicToolNames` carries the run's MCP tool names
 * so rules referencing them validate without global registry state. Invalid
 * entries are skipped; config errors are reported by loadForgeConfig.
 */
export function collectPermissionRules(
  workspace: string,
  store: HarnessStore,
  sessionId: string,
  dynamicToolNames: readonly string[] = [],
): PermissionRule[] {
  const extraTools = new Set(dynamicToolNames);
  const loaded = loadForgeConfig(workspace, extraTools);
  const rules: PermissionRule[] = [];
  for (const raw of loaded.config.permissions.allow) {
    const rule = ruleFromConfig(raw, 'allow', extraTools);
    if (rule) rules.push(rule);
  }
  for (const raw of loaded.config.permissions.deny) {
    const rule = ruleFromConfig(raw, 'deny', extraTools);
    if (rule) rules.push(rule);
  }
  for (const record of store.listPermissionRules(sessionId)) {
    const rule = ruleFromRecord(record.tool, record.pattern, record.effect, extraTools);
    if (rule) rules.push(rule);
  }
  return rules;
}

/**
 * True for tools whose "always allow" proposal must carry a workspace or
 * host specifier. When proposal fails for one of these (for example a path
 * outside the active run workspace), the run must not fall back to granting
 * the bare tool.
 */
export function toolRequiresScopedRule(tool: ToolName): boolean {
  return tool === 'bash' || tool === 'write_file' || tool === 'edit_file' || tool === 'fetch_url';
}

/**
 * Proposes the rule an "always allow" click should remember: the command
 * prefix for bash, the parent directory for file writes, the host for
 * fetch_url, and the bare tool for everything else. The bash specifier ends
 * with a bare `*` so the match is a whole-word prefix: `git push*` matches
 * `git push` and `git push origin main` but not `git pushup`.
 */
export function proposeRule(
  tool: ToolName,
  args: Record<string, unknown>,
  workspace: string,
): PermissionRule | null {
  switch (tool) {
    case 'bash': {
      const command = String(args.command ?? args.cmd ?? '').trim();
      if (!command) return null;
      const first = splitFirstSubcommand(command);
      const prefix = first.split(/\s+/).slice(0, 3).join(' ');
      if (!prefix) return null;
      return { tool, specifier: `${prefix}*`, effect: 'allow', raw: `bash(${prefix}*)` };
    }
    case 'write_file':
    case 'edit_file': {
      const input = String(args.path ?? '').trim();
      if (!input) return null;
      const relative = normalizeWorkspacePath(workspace, input);
      if (relative === '.' || relative.startsWith('..')) return null;
      const dir = path.posix.dirname(relative);
      const specifier = dir === '.' ? '*' : `${dir}/**`;
      return { tool, specifier, effect: 'allow', raw: `${tool}(${specifier})` };
    }
    case 'fetch_url': {
      const host = fetchHost(String(args.url ?? '').trim());
      if (!host) return null;
      return {
        tool,
        specifier: `domain:${host}`,
        effect: 'allow',
        raw: `fetch_url(domain:${host})`,
      };
    }
    default:
      return { tool, specifier: null, effect: 'allow', raw: tool };
  }
}

function splitFirstSubcommand(command: string): string {
  const parts = splitSubcommands(command)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts[0]! : '';
}

export function evaluatePermission(input: {
  tool: ToolName;
  risk: ToolRisk;
  mode: PermissionMode;
  allowedTools?: ReadonlySet<string>;
  specifier?: string | null;
  rules?: ReadonlyArray<PermissionRule>;
}): PermissionEvaluation {
  const { tool, risk, mode, allowedTools, specifier = null, rules } = input;

  const denyRule = (rules ?? []).find(
    (rule) => rule.effect === 'deny' && ruleApplies(rule, tool, specifier),
  );
  if (denyRule) {
    return { decision: 'deny', reason: `Blocked by permission rule "${denyRule.raw}".` };
  }

  if (risk === 'interactive') {
    return { decision: 'allow', reason: 'Interactive tools run without approval.' };
  }
  if (risk === 'read') {
    return { decision: 'allow', reason: 'Read-only tools run without approval.' };
  }
  if (risk === 'network') {
    return { decision: 'allow', reason: 'Network reads run without approval.' };
  }
  if (mode === 'plan') {
    return {
      decision: 'deny',
      reason: `Plan mode is read-only; ${tool} ${RISK_LABELS[risk]}.`,
    };
  }

  const allowRule = (rules ?? []).find(
    (rule) => rule.effect === 'allow' && ruleApplies(rule, tool, specifier),
  );
  if (allowRule) {
    return { decision: 'allow', reason: `Allowed by permission rule "${allowRule.raw}".` };
  }
  if (allowedTools?.has(tool)) {
    return { decision: 'allow', reason: `${tool} was allowed for this run.` };
  }
  if (mode === 'auto') {
    return { decision: 'allow', reason: 'Auto mode allows every tool.' };
  }
  return {
    decision: 'ask',
    reason: `${tool} ${RISK_LABELS[risk]} and needs approval in default mode.`,
  };
}
