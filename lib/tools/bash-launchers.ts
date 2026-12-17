/**
 * Command-text launchers for detection: escape-decoding invocation
 * checks and wrapper inner extraction for env -S, trap, find
 * -exec, eval, and shell -c forms, built on the shared
 * command-position scanner. Split out of bash-subjects.ts for size.
 */

import { stripShellQuoting } from './bash-dequote';
import {
  DECODING_COMMAND_WORDS,
  SHELL_VALUE_FLAGS,
  SHELL_WORDS,
  commandWordOf,
  dequotedFragment,
  redirectionSkip,
} from './bash-scan';
import { scanCommandWords } from './bash-scanwords';
import { isSeparatorToken } from './bash-words';

/** Whether an `echo` at `index` has an `-e` flag before its first argument. */
function echoFlagAmong(tokens: string[], index: number): boolean {
  let j = index + 1;
  while (j < tokens.length) {
    const fragment = tokens[j]!;
    if (isSeparatorToken(fragment)) break;
    const skipped = redirectionSkip(tokens, j);
    if (skipped !== j) {
      j = skipped;
      continue;
    }
    const flagWord = commandWordOf(fragment);
    if (flagWord === '--' || flagWord === ';' || flagWord === '+') break;
    if (/^-[A-Za-z]+$/.test(flagWord)) {
      if (flagWord.includes('e')) return true;
      j += 1;
      continue;
    }
    break;
  }
  return false;
}

/** First non-flag argument after a `trap` at `index`, dequoted once. */
function firstTrapArgument(tokens: string[], index: number): string | null {
  let j = index + 1;
  while (j < tokens.length) {
    const fragment = tokens[j]!;
    if (isSeparatorToken(fragment)) return null;
    const skipped = redirectionSkip(tokens, j);
    if (skipped !== j) {
      j = skipped;
      continue;
    }
    if (commandWordOf(fragment).startsWith('-')) {
      j += 1;
      continue;
    }
    return stripShellQuoting(fragment);
  }
  return null;
}

/** Indices of command tokens after each `find -exec`/`-execdir` action. */
function findExecIndices(tokens: string[], index: number): number[] {
  const indices: number[] = [];
  let j = index + 1;
  while (j < tokens.length) {
    const fragment = tokens[j]!;
    if (isSeparatorToken(fragment)) break;
    const skipped = redirectionSkip(tokens, j);
    if (skipped !== j) {
      j = skipped;
      continue;
    }
    const word = commandWordOf(fragment);
    if (word === '-exec' || word === '-execdir') {
      let k = j + 1;
      while (k < tokens.length) {
        const afterRedir = redirectionSkip(tokens, k);
        if (afterRedir === k) break;
        k = afterRedir;
      }
      if (k < tokens.length) indices.push(k);
      j = execSegmentEnd(tokens, k);
      continue;
    }
    j += 1;
  }
  return indices;
}

/** Index just past a `find -exec` argv, at its `;`/`+` terminator or end. */
function execSegmentEnd(tokens: string[], execIndex: number): number {
  let j = execIndex;
  while (j < tokens.length) {
    const fragment = tokens[j]!;
    if (isSeparatorToken(fragment)) break;
    const word = dequotedFragment(fragment);
    if (word === ';' || word === '+') break;
    j += 1;
  }
  return j;
}

/** The command string carried by an `env -S` visit at `tokens[index]`. */
function envSplitStringValue(tokens: string[], index: number): string {
  const stripped = stripShellQuoting(tokens[index]!);
  if (stripped.startsWith('--')) {
    const eq = stripped.indexOf('=');
    const name = eq >= 0 ? stripped.slice(2, eq) : stripped.slice(2);
    if (eq >= 0 && name.length >= 1 && 'split-string'.startsWith(name)) {
      return stripped.slice(eq + 1);
    }
    return stripped;
  }
  const bundle = stripped.match(/^-[A-Za-z]*S/);
  if (bundle && stripped.length > bundle[0].length) return stripped.slice(bundle[0].length);
  return stripped;
}

/**
 * Whether a raw subcommand invokes an escape-decoding command in command
 * position, including inside substitutions, keywords, grouping, and
 * command strings launched by `env -S`, `trap`, and `find -exec`.
 * `echo` counts only with an `-e` flag; plain `echo` prints escapes
 * literally. Quoted argument text is one token, so a `printf` inside
 * quotes is never in command position.
 */
export function invokesDecodingCommand(partRaw: string): boolean {
  return scanCommandWords(partRaw, (word, tokens, index) => {
    if (word === 'echo') return echoFlagAmong(tokens, index);
    if (word === 'env -S') return invokesDecodingCommand(envSplitStringValue(tokens, index));
    if (word === 'trap') {
      const argument = firstTrapArgument(tokens, index);
      return argument !== null && invokesDecodingCommand(argument);
    }
    if (word === 'find') {
      for (const execIndex of findExecIndices(tokens, index)) {
        const segment = tokens.slice(execIndex, execSegmentEnd(tokens, execIndex)).join(' ');
        if (invokesDecodingCommand(segment)) return true;
      }
      return false;
    }
    return DECODING_COMMAND_WORDS.has(word);
  });
}

/**
 * The command string of a shell invocation at `shellIndex`, or null:
 * flags may be combined, take separate values, and be interleaved with
 * redirections, which the shell removes from argv before choosing the
 * `-c` operand.
 */
function shellCommandInner(tokens: string[], shellIndex: number): string | null {
  let j = shellIndex + 1;
  while (j < tokens.length) {
    const fragment = tokens[j]!;
    if (isSeparatorToken(fragment)) return null;
    const skipped = redirectionSkip(tokens, j);
    if (skipped !== j) {
      j = skipped;
      continue;
    }
    const flagWord = dequotedFragment(fragment);
    if (flagWord === '--') return null;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(flagWord) && !flagWord.startsWith('--')) {
      let k = j + 1;
      while (k < tokens.length) {
        const afterRedir = redirectionSkip(tokens, k);
        if (afterRedir === k) break;
        k = afterRedir;
      }
      const commandFragment = tokens[k];
      return commandFragment && !isSeparatorToken(commandFragment)
        ? stripShellQuoting(commandFragment)
        : null;
    }
    if (SHELL_VALUE_FLAGS.has(flagWord)) {
      let k = j + 1;
      while (k < tokens.length) {
        const afterRedir = redirectionSkip(tokens, k);
        if (afterRedir === k) break;
        k = afterRedir;
      }
      j = k + 1;
      continue;
    }
    if (flagWord.startsWith('-') || flagWord.startsWith('+')) {
      j += 1;
      continue;
    }
    return null;
  }
  return null;
}

/**
 * Inner command sources of shell wrappers (`bash -c …`, combined flags,
 * option values, redirections and prefixes around them), `eval`,
 * `env -S` strings, `trap` strings, and `find -exec` shell commands
 * found in command position in a raw subcommand. Each inner source is
 * dequoted exactly once here, mirroring the one word-parsing pass the
 * outer shell performed on that token.
 */
export function wrapperInners(partRaw: string): string[] {
  const inners: string[] = [];
  scanCommandWords(partRaw, (word, tokens, index) => {
    if (word === 'env -S') {
      const inner = envSplitStringValue(tokens, index);
      if (inner) inners.push(inner);
      return false;
    }
    if (word === 'eval') {
      const args: string[] = [];
      for (let j = index + 1; j < tokens.length; j += 1) {
        const fragment = tokens[j]!;
        if (isSeparatorToken(fragment)) break;
        args.push(stripShellQuoting(fragment));
      }
      const inner = args.join(' ').trim();
      if (inner) inners.push(inner);
      return false;
    }
    if (word === 'trap') {
      const argument = firstTrapArgument(tokens, index);
      if (argument !== null && !/^(SIG[A-Z]+|[A-Z]+|\d+)$/.test(argument.trim())) {
        inners.push(argument);
      }
      return false;
    }
    if (word === 'find') {
      for (const execIndex of findExecIndices(tokens, index)) {
        const segment = tokens.slice(execIndex, execSegmentEnd(tokens, execIndex)).join(' ');
        inners.push(...wrapperInners(segment));
      }
      return false;
    }
    if (!SHELL_WORDS.has(word)) return false;
    const inner = shellCommandInner(tokens, index);
    if (inner) inners.push(inner);
    return false;
  });
  return inners;
}
