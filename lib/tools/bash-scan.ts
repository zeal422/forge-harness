/**
 * Command-position scanning for detection: walks shell words with
 * substitution depth, case constructs, prefixes, redirections, and
 * grouping, reporting each command word in position. Split out of
 * bash-subjects.ts so each module stays within its size budget.
 */

import { stripShellQuoting } from './bash-dequote';

export const DECODING_COMMAND_WORDS = new Set([
  'printf',
  'python',
  'python3',
  'node',
  'perl',
  'ruby',
]);
export const COMMAND_PREFIX_WORDS = new Set([
  'sudo',
  'env',
  'command',
  'time',
  'nice',
  'timeout',
  'exec',
  'nohup',
  'builtin',
  'setsid',
  'stdbuf',
  'ionice',
  'xargs',
  'coproc',
]);
export const SHELL_WORDS = new Set(['bash', 'sh', 'dash', 'zsh', 'ksh']);
export const SHELL_KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'do',
  'done',
  'while',
  'until',
  'for',
  'esac',
  '{',
  '}',
  '!',
  'function',
  'select',
]);

// Flags that consume the following token as their value, by the prefix
// command they follow. Context matters: `time -p` takes no value while
// `sudo -p` prompts for a value, so the table is keyed by prefix.
export const VALUE_TAKING_FLAGS: Record<string, ReadonlySet<string>> = {
  sudo: new Set([
    '-u',
    '-g',
    '-h',
    '-p',
    '-t',
    '-C',
    '-D',
    '-R',
    '-T',
    '--user',
    '--group',
    '--host',
    '--prompt',
    '--type',
    '--close-from',
    '--chdir',
    '--chroot',
    '--command-timeout',
    '--role',
    '--login-class',
    '--other-user',
  ]),
  env: new Set(['-u', '-C', '-S', '--unset', '--chdir', '--split-string']),
  timeout: new Set(['-k', '-s', '--kill-after', '--signal']),
  nice: new Set(['-n', '--adjustment']),
  time: new Set(['-o', '-f', '--output', '--format']),
  exec: new Set(['-a']),
  ionice: new Set(['-c', '-n', '-p', '-u', '--class', '--classdata', '--pid', '--uid']),
  stdbuf: new Set(['-i', '-o', '-e', '--input', '--output', '--error']),
  xargs: new Set([
    '-I',
    '-i',
    '-n',
    '-P',
    '-s',
    '-E',
    '-d',
    '-a',
    '-L',
    '--replace',
    '--max-args',
    '--max-procs',
    '--max-chars',
    '--eof',
    '--delimiter',
    '--arg-file',
    '--max-lines',
    '--process-slot-var',
  ]),
};

// Shell options that consume the following token as their value when
// they appear between the shell name and `-c`.
export const SHELL_VALUE_FLAGS = new Set(['-o', '-O', '+o', '+O', '--rcfile', '--init-file']);

const REDIRECTION_OPERATOR = /^(\d+)?(>>|>|<<|<<<|<>|<|>&|<&|&>>|&>)$/;
const GLUED_REDIRECTION = /^\d*(>>|>|<<|<<<|<>|<|>&|<&|&>>|&>)(.+)$/;

/** A fragment dequoted with its substitution openers stripped (no basename). */
export function dequotedFragment(fragment: string): string {
  let token = fragment;
  while (token.startsWith('$(') || token.startsWith('<(') || token.startsWith('`')) {
    token = token.slice(token.startsWith('`') ? 1 : 2);
  }
  return stripShellQuoting(token);
}

/** The command word a fragment contributes: openers stripped, dequoted, basename. */
export function commandWordOf(fragment: string): string {
  const dequoted = dequotedFragment(fragment);
  const parts = dequoted.replace(/^\(+/, '').split('/');
  return parts[parts.length - 1]!.replace(/[);`]+$/, '');
}

export function isRedirectionOperatorWord(word: string): boolean {
  return REDIRECTION_OPERATOR.test(word);
}

export function isGluedRedirectionWord(word: string): boolean {
  return GLUED_REDIRECTION.test(word) && !REDIRECTION_OPERATOR.test(word);
}

/** Index after a redirection at `index` (operator plus target, or glued), or index itself. */
export function redirectionSkip(tokens: string[], index: number): number {
  const word = dequotedFragment(tokens[index]!);
  if (isRedirectionOperatorWord(word)) return index + 2;
  if (isGluedRedirectionWord(word)) return index + 1;
  return index;
}

/**
 * Splits tokens at substitution openers (`$(`, `<(`, backtick) that do
 * not start the token, so `v=$(printf …)`, `""$(printf …)`, and
 * `$X$(printf …)` expose the substitution as its own fragment. Openers
 * inside single or ANSI-C quotes are literal and do not split.
 */
export function expandFragments(tokens: string[]): string[] {
  const out: string[] = [];
  for (const token of tokens) {
    let start = 0;
    let mode: string | null = null;
    for (let i = 0; i < token.length; i += 1) {
      const char = token[i]!;
      if (mode === "'") {
        if (char === "'") mode = null;
        continue;
      }
      if (mode === "$'") {
        if (char === '\\') i += 1;
        else if (char === "'") mode = null;
        continue;
      }
      if (mode === '"') {
        if (char === '\\') i += 1;
        else if (char === '"') mode = null;
        continue;
      }
      if (mode === '`' && char === '`') {
        mode = null;
        continue;
      }
      if (mode === null && char === '\\') {
        i += 1;
        continue;
      }
      if (mode === null && (char === "'" || char === '"')) {
        mode = char === "'" && token[i - 1] === '$' ? "$'" : char;
        continue;
      }
      if (char === '`' && mode === null) {
        if (i > start) {
          out.push(token.slice(start, i));
          start = i;
        }
        mode = '`';
        continue;
      }
      const opener =
        (char === '$' && token[i + 1] === '(') || (char === '<' && token[i + 1] === '(');
      if (opener && i > start) {
        out.push(token.slice(start, i));
        start = i;
      }
    }
    out.push(token.slice(start));
  }
  return out;
}
