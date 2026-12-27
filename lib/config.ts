import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { hasTool } from './tools/registry';
import { splitSubcommands } from './tools/bash';
import type { ToolName } from './types';

/**
 * Project configuration (forge.json at the workspace root).
 *
 * The schema stays strict: unknown keys are rejected so typos surface as
 * config errors instead of silently doing nothing.
 */
export const FORGE_CONFIG_FILENAME = 'forge.json';

const ruleList = z.array(z.string().min(1).max(300)).max(100);

/** Hook URLs must be http(s); anything else would be SSRF bait. */
const hookUrlList = z
  .array(
    z
      .string()
      .trim()
      .url()
      .max(2000)
      .refine((url) => /^https?:\/\//i.test(url), 'Hook URLs must be http or https'),
  )
  .max(10);

const mcpServerSchema = z.strictObject({
  command: z.string().min(1).max(2000),
  args: z.array(z.string().max(2000)).max(64).optional().default([]),
  env: z.record(z.string().min(1).max(200), z.string().max(4000)).optional().default({}),
  enabled: z.boolean().optional().default(true),
});

export const forgeConfigSchema = z.strictObject({
  permissions: z
    .strictObject({
      allow: ruleList.optional().default([]),
      ask: ruleList.optional().default([]),
      deny: ruleList.optional().default([]),
    })
    .optional()
    .default({ allow: [], ask: [], deny: [] }),
  /** Cheaper model used for compaction summaries and other internal calls. */
  smallModel: z.string().trim().min(1).max(200).optional(),
  /** HTTP hooks fired around tool calls and runs. */
  hooks: z
    .strictObject({
      preToolUse: hookUrlList.optional().default([]),
      postToolUse: hookUrlList.optional().default([]),
      runEnd: hookUrlList.optional().default([]),
    })
    .optional()
    .default({ preToolUse: [], postToolUse: [], runEnd: [] }),
  /** MCP servers exposing extra tools over stdio. */
  mcpServers: z.record(z.string().min(1).max(64), mcpServerSchema).optional().default({}),
  /** Opt-in OS-level sandboxing for bash (namespace isolation via bubblewrap). */
  sandbox: z
    .strictObject({
      mode: z.enum(['off', 'namespace']).optional().default('off'),
      /** Namespace mode keeps the network off unless this is set. */
      network: z.boolean().optional().default(false),
      /** Commands run unsandboxed before the agent loop (dependency installs). */
      setup: z.array(z.string().min(1).max(2000)).max(20).optional().default([]),
    })
    .optional()
    .default({ mode: 'off', network: false, setup: [] }),
});

export type ForgeConfig = z.infer<typeof forgeConfigSchema>;
export type McpServerConfig = z.infer<typeof mcpServerSchema>;
export type HookConfig = ForgeConfig['hooks'];
export type SandboxConfig = ForgeConfig['sandbox'];

export interface LoadedForgeConfig {
  config: ForgeConfig;
  /** Human-readable problems found while loading; the run continues with defaults. */
  errors: string[];
  /**
   * Absolute path of the loaded file, or of the attempted file when a read
   * error other than a missing file kept the run on defaults. Null only when
   * no forge.json exists.
   */
  file: string | null;
}

function emptyConfig(): ForgeConfig {
  return {
    permissions: { allow: [], ask: [], deny: [] },
    hooks: { preToolUse: [], postToolUse: [], runEnd: [] },
    mcpServers: {},
    sandbox: { mode: 'off', network: false, setup: [] },
  };
}

const MAX_CONFIG_BYTES = 256 * 1024;

export function loadForgeConfig(
  workspace: string,
  extraTools?: ReadonlySet<string>,
): LoadedForgeConfig {
  const file = path.join(workspace, FORGE_CONFIG_FILENAME);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    // A missing forge.json is the normal no-config case. Any other read
    // error (permissions, a directory in its place) must surface through
    // the warning path instead of silently disabling project settings.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { config: emptyConfig(), errors: [], file: null };
    }
    return {
      config: emptyConfig(),
      errors: [`forge.json could not be read: ${(error as Error).message}`],
      file,
    };
  }

  if (Buffer.byteLength(raw, 'utf8') > MAX_CONFIG_BYTES) {
    return {
      config: emptyConfig(),
      errors: ['forge.json is too large; permission rules were ignored.'],
      file,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      config: emptyConfig(),
      errors: [`forge.json is not valid JSON: ${(error as Error).message}`],
      file,
    };
  }

  const result = forgeConfigSchema.safeParse(parsed);
  if (!result.success) {
    return {
      config: emptyConfig(),
      errors: result.error.issues.map(
        (issue) => `forge.json ${issue.path.join('.') || '(root)'}: ${issue.message}`,
      ),
      file,
    };
  }

  const errors: string[] = [];
  for (const raw of [
    ...result.data.permissions.allow,
    ...result.data.permissions.ask,
    ...result.data.permissions.deny,
  ]) {
    if (!parsePermissionRule(raw, extraTools)) {
      errors.push(`forge.json: unrecognised permission rule "${raw}".`);
    }
  }
  return { config: result.data, errors, file };
}

/**
 * Parses a rule string of the form `tool` or `tool(specifier)`. The specifier
 * spans from the first `(` to the final `)`, so bash command prefixes that
 * contain parentheses (command substitutions like `$((6*7))`) are legal.
 * `extraTools` carries the run's dynamic MCP tool names so rules can reference
 * them without consulting global registry state.
 * Returns null for unknown tools or malformed syntax so bad rules fail loud
 * in config errors instead of matching nothing quietly.
 */
export interface PermissionRulePattern {
  tool: ToolName;
  /** null means the rule applies to every use of the tool. */
  specifier: string | null;
  raw: string;
}

export function parsePermissionRule(
  raw: string,
  extraTools?: ReadonlySet<string>,
): PermissionRulePattern | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 300) return null;

  const open = trimmed.indexOf('(');
  if (open === -1) {
    if (!hasTool(trimmed, extraTools)) return null;
    return { tool: trimmed as ToolName, specifier: null, raw: trimmed };
  }

  if (!trimmed.endsWith(')')) return null;
  const toolPart = trimmed.slice(0, open).trim();
  const specifier = trimmed.slice(open + 1, -1).trim();
  if (!toolPart || !specifier) return null;
  if (!hasTool(toolPart, extraTools)) return null;
  return { tool: toolPart as ToolName, specifier, raw: trimmed };
}

/**
 * Converts a glob into a RegExp. `*` stays inside one path segment, `**`
 * crosses separators, `?` matches one non-separator character and everything
 * else is matched literally.
 */
const GLOB_REGEXP_CACHE_LIMIT = 512;
// Generated regexes carry no global or sticky flag, so a cached instance is
// stateless across tests. The cache is cleared wholesale at the limit
// instead of growing with attacker-controlled pattern diversity.
const globRegExpCache = new Map<string, RegExp>();

export function globToRegExp(glob: string): RegExp {
  const cached = globRegExpCache.get(glob);
  if (cached) return cached;
  let source = '';
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i]!;
    if (char === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          source += '(?:.*/)?';
          i += 2;
        } else {
          source += '.*';
          i += 1;
        }
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  const compiled = new RegExp(`^${source}$`);
  if (globRegExpCache.size >= GLOB_REGEXP_CACHE_LIMIT) globRegExpCache.clear();
  globRegExpCache.set(glob, compiled);
  return compiled;
}

/** True when a parsed rule covers the tool call described by `specifier`. */
export function ruleMatchesCall(
  rule: PermissionRulePattern,
  tool: ToolName,
  specifier: string | null,
): boolean {
  if (rule.tool !== tool) return false;
  if (rule.specifier === null) return true;
  if (!specifier) return false;
  return globToRegExp(rule.specifier).test(specifier);
}

/**
 * A trailing bare `*` (from proposeRule's command prefixes) matches on whole
 * word boundaries: `git push*` covers `git push` and `git push origin main`
 * but not `git pushup`. Specifiers that keep glob syntax elsewhere, including
 * ` *` (the "any arguments" form), fall back to full glob semantics.
 * Returns null when the whole-word rule does not apply.
 */
function trailingStarPrefixMatches(specifier: string, candidate: string): boolean | null {
  if (!specifier.endsWith('*')) return null;
  const body = specifier.slice(0, -1);
  if (body.includes('*') || body.includes('?') || body.endsWith(' ')) return null;
  return candidate === body || candidate.startsWith(`${body} `);
}

/**
 * Matches a bash rule against a compound command. Deny and ask rules hit
 * when any subcommand matches; allow rules only when every subcommand
 * matches, so a remembered `git status` cannot smuggle
 * `git status && rm -rf /`.
 */
export function ruleMatchesBashCommand(
  rule: PermissionRulePattern,
  command: string,
  effect: 'allow' | 'ask' | 'deny',
): boolean {
  if (rule.specifier === null) return true;
  const regex = globToRegExp(rule.specifier);
  const matches = (part: string): boolean => {
    // A trailing bare `*` replaces the glob match (which would otherwise be
    // the too-loose `prefix[^/]*`) with whole-word prefix semantics.
    const prefixMatch = trailingStarPrefixMatches(rule.specifier!, part);
    return prefixMatch === null ? regex.test(part) : prefixMatch;
  };
  const parts = splitSubcommands(command)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return matches(command.trim());
  return effect === 'allow' ? parts.every(matches) : parts.some(matches);
}
