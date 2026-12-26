/**
 * Path-scoped rules: `.forge/rules/<name>.md` files with YAML frontmatter
 * (`description` plus a `paths` glob list). Matching rules render in
 * filename order after nested instructions; on conflict a later matching
 * rule wins over an earlier one. Rule loading is descriptor-bound like
 * runtime skills and custom commands: symlinked `.forge`, `.forge/rules`,
 * or rule files are rejected instead of being followed, containment is
 * rechecked by realpath immediately before each read, and the opened
 * descriptor must link exactly to its expected canonical path through
 * readable /proc/self/fd before any byte is read, so a parent swapped
 * after listing or right before the open cannot load outside content.
 * Without readable procfs rule loading fails closed with a config
 * warning. Directory enumeration reads through the pinned directory
 * descriptor capped at the discovery budget plus one probe and closes
 * every handle always.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter } from './agents';
import { enumerateDirectoryBounded, readBoundedHeadFile } from './bounded-io';
import { SKILL_ID_PATTERN } from './skills';

export const RULES_DIRNAME = '.forge/rules';
export const MAX_RULES = 20;
export const MAX_RULE_BYTES = 8 * 1024;
export const MAX_RULE_BODIES_BYTES = 32 * 1024;
/**
 * Total rendered rule prompt budget in characters, counting each rule's
 * full rendered form (heading, description, path list, truncation note,
 * body) plus the two-character separator between rules. Body bytes alone
 * undercount prompt cost: max-metadata rules can render several times
 * their body size, so acceptance enforces this budget in addition.
 */
export const MAX_RULE_PROMPT_CHARS = 64 * 1024;
export const MAX_RULE_DISCOVERY_ENTRIES = 200;
/** Loader diagnostics kept per load; further problems collapse to one summary. */
export const MAX_RULE_DIAGNOSTICS = 20;
export const MAX_RULE_DESCRIPTION_CHARS = 500;
export const MAX_RULE_PATHS = 20;
export const MAX_RULE_PATH_CHARS = 200;
/** Rule names share the skill/command id convention: lowercase kebab-case. */
export const RULE_NAME_PATTERN = SKILL_ID_PATTERN;

export interface WorkspaceRule {
  name: string;
  description: string;
  /** Relative POSIX glob patterns the rule applies to. */
  paths: string[];
  body: string;
  truncated: boolean;
  /** Workspace-relative source path, for example `.forge/rules/typescript.md`. */
  file: string;
}

export interface LoadedRules {
  rules: WorkspaceRule[];
  /** Human-readable problems per file; loading continues with valid rules. */
  errors: string[];
}

const RULE_TRUNCATED_NOTE = '(truncated to the shared rule body budget)';

/** The exact per-rule prompt rendering shared by budgeting and prompts.ts. */
export function renderRulePrompt(
  rule: Pick<WorkspaceRule, 'file' | 'description' | 'paths' | 'body' | 'truncated'>,
): string {
  return `### ${rule.file}: ${rule.description}\nPaths: ${rule.paths.join(', ')}${rule.truncated ? `\n${RULE_TRUNCATED_NOTE}` : ''}\n\n${rule.body}`;
}

/**
 * Validates one relative POSIX glob pattern. Absolute paths, backslashes,
 * empty segments, and `.` or `..` segments are rejected so a pattern can
 * never name a location outside the workspace tree it is matched against.
 */
export function isValidRulePathPattern(pattern: string): boolean {
  if (!pattern || pattern !== pattern.trim()) return false;
  if (pattern.startsWith('/') || pattern.includes('\\')) return false;
  const segments = pattern.split('/');
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function normalizePathsField(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  const items = Array.isArray(value) ? value : [value];
  return items.map((item) => String(item).trim()).filter(Boolean);
}

/**
 * Loads every `.forge/rules/<name>.md` in filename order. A missing rules
 * directory is silent; an unreadable or symlinked one reports a diagnostic
 * instead of looking empty. The complete file including frontmatter is
 * capped at 8 KiB; accepted rule bodies share one 32 KiB budget and the
 * total rendered rule prompt one 64 KiB character budget, and the rule
 * crossing either budget is truncated to fit with later rules dropped.
 */
export function loadWorkspaceRules(workspace: string): LoadedRules {
  const errors: string[] = [];
  let diagnosticsTruncated = false;
  const pushError = (message: string): void => {
    if (errors.length < MAX_RULE_DIAGNOSTICS) {
      errors.push(message);
    } else if (!diagnosticsTruncated) {
      diagnosticsTruncated = true;
      errors.push(
        `More rule problems were omitted after reaching the ${MAX_RULE_DIAGNOSTICS} diagnostic cap.`,
      );
    }
  };

  for (const rel of ['.forge', RULES_DIRNAME]) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(path.join(workspace, rel));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { rules: [], errors: [] };
      }
      pushError(`${rel}: rules directory could not be read (${(error as Error).message}).`);
      return { rules: [], errors };
    }
    if (stat.isSymbolicLink()) {
      pushError(`${rel}: symlinked rules directory is rejected.`);
      return { rules: [], errors };
    }
    if (!stat.isDirectory()) {
      pushError(`${rel}: rules path is not a directory.`);
      return { rules: [], errors };
    }
  }

  // Anchor for containment: where the rules directory must resolve,
  // exactly, when it is not swapped for a symlink.
  let expectedRulesDir: string | null = null;
  try {
    expectedRulesDir = path.join(fs.realpathSync(path.resolve(workspace)), '.forge', 'rules');
  } catch {
    expectedRulesDir = null;
  }

  // Bounded enumeration through a validated directory handle: read at
  // most the budget plus one probe entry, close every handle, and never
  // surface entry names from a directory that fails validation.
  const enumeration = enumerateDirectoryBounded(
    path.join(workspace, RULES_DIRNAME),
    expectedRulesDir,
    MAX_RULE_DISCOVERY_ENTRIES,
  );
  if (enumeration.kind === 'outside') {
    pushError(`${RULES_DIRNAME}: rules directory resolves outside the workspace.`);
    return { rules: [], errors };
  }
  if (enumeration.kind === 'unverified') {
    pushError(
      `${RULES_DIRNAME}: rules directory requires readable /proc/self/fd to verify the directory.`,
    );
    return { rules: [], errors };
  }
  if (enumeration.kind === 'error') {
    pushError(`${RULES_DIRNAME}: rules directory could not be read (${enumeration.message}).`);
    return { rules: [], errors };
  }
  const entries = enumeration.entries;
  if (enumeration.truncated) {
    pushError(
      `${RULES_DIRNAME}: directory listing exceeded the ${MAX_RULE_DISCOVERY_ENTRIES} entry discovery budget; remaining entries were ignored.`,
    );
    entries.splice(MAX_RULE_DISCOVERY_ENTRIES);
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const rules: WorkspaceRule[] = [];
  let usedBodyBytes = 0;
  let usedPromptChars = 0;
  for (const entry of entries) {
    if (!entry.name.endsWith('.md')) continue;
    const relFile = `${RULES_DIRNAME}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      pushError(`${relFile}: symlinked rule file is rejected.`);
      continue;
    }
    if (!entry.isFile()) {
      pushError(`${relFile}: rule path is not a regular file.`);
      continue;
    }
    const name = entry.name.slice(0, -'.md'.length);
    if (!RULE_NAME_PATTERN.test(name)) {
      pushError(`${relFile}: invalid rule name "${name}"; must match ${RULE_NAME_PATTERN.source}.`);
      continue;
    }
    if (rules.length >= MAX_RULES) {
      pushError(`More than ${MAX_RULES} rules in ${RULES_DIRNAME}; ignoring the rest.`);
      break;
    }
    // Recheck containment immediately before reading: a `.forge/rules`
    // swapped for a symlink after listing resolves away from the expected
    // directory and is rejected instead of loading outside content.
    const rulesDirAbs = path.join(workspace, RULES_DIRNAME);
    const expectedPath =
      expectedRulesDir === null ? undefined : path.join(expectedRulesDir, entry.name);
    let contained = false;
    if (expectedRulesDir !== null && expectedPath !== undefined) {
      try {
        contained =
          fs.realpathSync(rulesDirAbs) === expectedRulesDir &&
          fs.realpathSync(path.join(rulesDirAbs, entry.name)) === expectedPath;
      } catch {
        contained = false;
      }
    }
    if (!contained) {
      pushError(`${relFile}: rule file resolves outside the workspace.`);
      continue;
    }
    const read = readBoundedHeadFile(path.join(rulesDirAbs, entry.name), MAX_RULE_BYTES, {
      expectedPath,
    });
    if (read.kind === 'outside') {
      pushError(`${relFile}: rule file resolves outside the workspace.`);
      continue;
    }
    if (read.kind === 'unverified') {
      pushError(`${relFile}: rule file requires readable /proc/self/fd to verify the opened file.`);
      continue;
    }
    if (read.kind === 'missing') {
      pushError(`${relFile}: could not be read.`);
      continue;
    }
    if (read.kind === 'not-regular') {
      pushError(`${relFile}: rule path is not a regular file.`);
      continue;
    }
    if (read.kind === 'error') {
      pushError(`${relFile}: could not be read safely (${read.message}).`);
      continue;
    }
    if (read.truncated) {
      pushError(`${relFile}: exceeds the ${MAX_RULE_BYTES} byte limit including frontmatter.`);
      continue;
    }
    const parsed = parseFrontmatter(read.text);
    if (!parsed) {
      pushError(
        `${relFile}: missing or malformed frontmatter (must start with --- and close with ---).`,
      );
      continue;
    }
    const description = String(parsed.fields.description ?? '').trim();
    if (!description) {
      pushError(`${relFile}: the description field is required.`);
      continue;
    }
    if (description.length > MAX_RULE_DESCRIPTION_CHARS) {
      pushError(`${relFile}: description exceeds ${MAX_RULE_DESCRIPTION_CHARS} characters.`);
      continue;
    }
    const paths = normalizePathsField(parsed.fields.paths);
    if (paths.length === 0) {
      pushError(`${relFile}: the paths field is required and needs at least one pattern.`);
      continue;
    }
    if (paths.length > MAX_RULE_PATHS) {
      pushError(
        `${relFile}: paths has ${paths.length} patterns; at most ${MAX_RULE_PATHS} are allowed.`,
      );
      continue;
    }
    const invalidPath = paths.find(
      (pattern) => pattern.length > MAX_RULE_PATH_CHARS || !isValidRulePathPattern(pattern),
    );
    if (invalidPath !== undefined) {
      pushError(`${relFile}: invalid path pattern "${invalidPath}".`);
      continue;
    }
    if (!parsed.body) {
      pushError(`${relFile}: the rule body is empty.`);
      continue;
    }

    const bodyBytes = Buffer.from(parsed.body, 'utf8');
    let body = parsed.body;
    let truncated = false;
    let stopAfter = false;
    if (usedBodyBytes + bodyBytes.length > MAX_RULE_BODIES_BYTES) {
      const remaining = MAX_RULE_BODIES_BYTES - usedBodyBytes;
      // A zero remaining budget cuts to an empty body, dropped below.
      const cut = bodyBytes
        .subarray(0, remaining)
        .toString('utf8')
        .replace(/\uFFFD+$/, '')
        .trim();
      if (!cut) {
        pushError(
          `${relFile}: rule bodies reached the ${MAX_RULE_BODIES_BYTES} byte total budget; this rule was dropped and later rules were ignored.`,
        );
        break;
      }
      body = cut;
      truncated = true;
      usedBodyBytes += remaining;
      pushError(
        `${relFile}: rule bodies reached the ${MAX_RULE_BODIES_BYTES} byte total budget; this rule was truncated and later rules were ignored.`,
      );
      stopAfter = true;
    } else {
      usedBodyBytes += bodyBytes.length;
    }

    // Rendered prompt budget: metadata renders too, so acceptance counts
    // the exact prompt form (plus rule separators), not just body bytes.
    const separatorChars = rules.length > 0 ? 2 : 0;
    const candidate = { name, description, paths, file: relFile };
    const renderedLength = (candidateBody: string, candidateTruncated: boolean): number =>
      renderRulePrompt({ ...candidate, body: candidateBody, truncated: candidateTruncated }).length;
    if (
      usedPromptChars + separatorChars + renderedLength(body, truncated) >
      MAX_RULE_PROMPT_CHARS
    ) {
      const overhead = renderedLength('', true);
      const allowance = MAX_RULE_PROMPT_CHARS - usedPromptChars - separatorChars - overhead;
      let fitted = allowance > 0 ? body.slice(0, allowance) : '';
      const lastCode = fitted.charCodeAt(fitted.length - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) fitted = fitted.slice(0, -1);
      if (!fitted.trim()) {
        pushError(
          `${relFile}: rule prompt reached the ${MAX_RULE_PROMPT_CHARS} char total budget; this rule was dropped and later rules were ignored.`,
        );
        break;
      }
      body = fitted;
      truncated = true;
      stopAfter = true;
      pushError(
        `${relFile}: rule prompt reached the ${MAX_RULE_PROMPT_CHARS} char total budget; this rule was truncated and later rules were ignored.`,
      );
    }
    usedPromptChars += separatorChars + renderedLength(body, truncated);
    rules.push({ ...candidate, body, truncated });
    if (stopAfter) break;
  }
  return { rules, errors };
}
