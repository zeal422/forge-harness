import { hasFlag, hasUnquotedRedirect, splitSubcommands } from './bash-blocklist';

const READ_ONLY_COMMANDS = new Set([
  'ls',
  'pwd',
  'cat',
  'head',
  'tail',
  'grep',
  'rg',
  'find',
  'stat',
  'file',
  'du',
  'df',
  'wc',
  'which',
  'echo',
  'printf',
  'diff',
  'sort',
  'uniq',
  'cut',
  'jq',
  'tree',
  'basename',
  'dirname',
  'readlink',
  'realpath',
  'md5sum',
  'sha1sum',
  'sha256sum',
  'date',
  'id',
  'whoami',
  'hostname',
  'uname',
  'lsblk',
]);

/** Commands that are read-only when every argument is a version flag. */
const VERSION_ONLY_COMMANDS = new Set([
  'node',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'bun',
  'bunx',
  'deno',
  'python',
  'python3',
  'pip',
  'pip3',
  'go',
  'cargo',
  'rustc',
  'tsc',
  'java',
  'gcc',
  'make',
  'git',
  'docker',
  'bash',
  'zsh',
  'forge',
]);

const VERSION_FLAGS = /^(--version|-v|-V)$/;

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
  'describe',
  'ls-files',
  'blame',
  'shortlog',
  'reflog',
  'cat-file',
  'name-rev',
  'grep',
  'branch',
  'remote',
]);

const GIT_BRANCH_MUTATING = /^(-[dDmM]|--delete|--move|--edit-description|--set-upstream|-u)/;
const GIT_REMOTE_MUTATING = new Set([
  'add',
  'remove',
  'rename',
  'prune',
  'set-head',
  'set-url',
  'set-branches',
  'update',
]);

const FIND_MUTATING = /^(-delete|-exec|-execdir|-ok|-okdir|-fprint)/;

/** True when a single (already split) subcommand cannot mutate the workspace. */
export function isReadOnlySubcommand(sub: string): boolean {
  const tokens = sub.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const base = tokens[0]!.split('/').pop()!;

  if (VERSION_ONLY_COMMANDS.has(base)) {
    if (tokens.length > 1 && tokens.slice(1).every((token) => VERSION_FLAGS.test(token))) {
      return true;
    }
  }
  if (base === 'git') {
    // Skip global git flags before the subcommand (`git -C path status`).
    let rest = tokens.slice(1);
    while (rest.length > 0 && rest[0]!.startsWith('-')) {
      const flag = rest[0]!;
      // `-C repo` and `-c key=value` consume a separate argument.
      if ((flag === '-C' || flag === '-c') && rest.length >= 2) rest = rest.slice(2);
      else rest = rest.slice(1);
    }
    const sub = rest[0] ?? '';
    if (!GIT_READ_ONLY_SUBCOMMANDS.has(sub)) return false;
    const args = rest.slice(1);
    // Read-only git commands still have escapes: `diff --output=<file>`
    // writes anywhere, `--no-index` diffs arbitrary paths, `--ext-diff`
    // runs repo-configured executables, `grep -O` opens a pager.
    if (
      args.some(
        (token) =>
          token.startsWith('--output') ||
          token === '--no-index' ||
          token === '--ext-diff' ||
          token === '-O' ||
          token === '--open-files-in-pager',
      )
    ) {
      return false;
    }
    if (sub === 'branch') {
      // `git branch <name>` creates a branch; only flag-only invocations are reads.
      if (args.some((token) => !token.startsWith('-'))) return false;
      return !args.some((token) => GIT_BRANCH_MUTATING.test(token));
    }
    if (sub === 'reflog') {
      const op = args[0] ?? '';
      if (op === 'expire' || op === 'delete' || op === 'drop') return false;
      return true;
    }
    if (sub === 'remote') return !args.some((token) => GIT_REMOTE_MUTATING.has(token));
    return true;
  }
  if (!READ_ONLY_COMMANDS.has(base)) return false;
  if (base === 'find') return !tokens.some((token) => FIND_MUTATING.test(token));
  // Commands with write-capable flags that must not pass as reads.
  if (base === 'sort' || base === 'tree') {
    return !hasFlag(tokens, 'o', 'output') && !hasFlag(tokens, 'o', 'outputfile');
  }
  if (base === 'date') {
    return !tokens.some((token) => token === '-s' || token.startsWith('--set'));
  }
  if (base === 'hostname') {
    const args = tokens.slice(1);
    if (args.some((t) => t === '-F' || t === '--file' || t.startsWith('--file=') || t === '-b')) {
      return false;
    }
    return !args.some((token) => !token.startsWith('-'));
  }
  return true;
}

/** Strips execution wrappers and environment assignments from a subcommand. */
export function stripWrappers(sub: string): string {
  let tokens = sub.trim().split(/\s+/).filter(Boolean);
  for (let guard = 0; guard < 8; guard += 1) {
    if (tokens.length === 0) return '';
    const head = tokens[0]!;
    if (head === 'env') {
      tokens = tokens.slice(1);
      while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]!)) {
        tokens = tokens.slice(1);
      }
      continue;
    }
    if (head === 'nohup' || head === 'command' || head === 'exec' || head === 'stdbuf') {
      tokens = tokens.slice(1);
      continue;
    }
    if (head === 'nice') {
      tokens = tokens.slice(1);
      if (tokens[0] === '-n' && tokens.length >= 2) tokens = tokens.slice(2);
      else if (tokens[0]?.startsWith('-n')) tokens = tokens.slice(1);
      continue;
    }
    if (head === 'timeout') {
      tokens = tokens.slice(1);
      while (tokens.length > 0 && tokens[0]!.startsWith('-')) tokens = tokens.slice(1);
      // `timeout [-k N] DURATION cmd` can carry up to two durations.
      for (let durations = 0; durations < 2 && tokens.length > 0; durations += 1) {
        if (!/^\d+(\.\d+)?[smhd]?$/i.test(tokens[0]!)) break;
        tokens = tokens.slice(1);
      }
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head) && tokens.length > 1) {
      tokens = tokens.slice(1);
      continue;
    }
    break;
  }
  return tokens.join(' ');
}

export type BashRiskClass = 'read' | 'execute';

/**
 * Classifies a whole command line: `read` only when every subcommand is
 * read-only after wrapper stripping and none redirects output. Anything
 * ambiguous is `execute`, so the worst case is one approval prompt.
 */
export function classifyBashCommand(command: string): BashRiskClass {
  const parts = splitSubcommands(command)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return 'execute';
  for (const part of parts) {
    if (hasUnquotedRedirect(part)) return 'execute';
    if (!isReadOnlySubcommand(stripWrappers(part))) return 'execute';
  }
  return 'read';
}
