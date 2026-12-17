/**
 * The command-position walk: paren balancing, case-state tracking, and
 * the scanner that reports command words in position to callers.
 * Split out of bash-scan.ts so each module stays within its budget.
 */

import {
  COMMAND_PREFIX_WORDS,
  DECODING_COMMAND_WORDS,
  SHELL_KEYWORDS,
  SHELL_WORDS,
  VALUE_TAKING_FLAGS,
  commandWordOf,
  dequotedFragment,
  expandFragments,
  isGluedRedirectionWord,
  isRedirectionOperatorWord,
} from './bash-scan';
import { isSeparatorToken, splitShellWords } from './bash-words';

/** Quote-aware paren balance of a fragment: `(` is +1, `)` is -1, outside quotes. */
function parenScan(fragment: string): number {
  let net = 0;
  let mode: string | null = null;
  for (let i = 0; i < fragment.length; i += 1) {
    const char = fragment[i]!;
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
    if (mode === '`') {
      if (char === '\\') i += 1;
      else if (char === '`') {
        mode = null;
        net -= 1;
      } else if (char === '(') net += 1;
      else if (char === ')') net -= 1;
      continue;
    }
    if (char === '\\') {
      i += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      mode = char === "'" && fragment[i - 1] === '$' ? "$'" : char;
      continue;
    }
    if (char === '`') {
      mode = '`';
      net += 1;
      continue;
    }
    if (char === '(') net += 1;
    else if (char === ')') net -= 1;
  }
  return net;
}

/**
 * Finds a case pattern close in a fragment: an unquoted `)` that drops
 * the pattern depth below its start, or balances an optional leading
 * `(` (`(x)`). Returns its index, or -1, plus the depth after the token.
 */
function patternCloseIndex(
  fragment: string,
  startDepth: number,
  sawOpen: boolean,
): { closeIndex: number; endDepth: number; sawOpen: boolean } {
  let depth = startDepth;
  let open = sawOpen;
  let extglobDepth = 0;
  let mode: string | null = null;
  for (let i = 0; i < fragment.length; i += 1) {
    const char = fragment[i]!;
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
    if (char === '\\') {
      i += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      mode = char === "'" && fragment[i - 1] === '$' ? "$'" : char;
      continue;
    }
    if (char === '(') {
      // An extglob group's paren (`@(x)`) is pattern text, not the
      // optional leading case paren: track it separately so its close
      // is never mistaken for the case delimiter.
      const prevChar = i > 0 ? fragment[i - 1]! : '';
      if (
        extglobDepth > 0 ||
        prevChar === '@' ||
        prevChar === '*' ||
        prevChar === '+' ||
        prevChar === '?' ||
        prevChar === '!'
      ) {
        extglobDepth += 1;
      } else {
        depth += 1;
        open = true;
      }
    } else if (char === ')') {
      if (extglobDepth > 0) {
        extglobDepth -= 1;
      } else {
        depth -= 1;
        if (depth < startDepth || (open && depth === startDepth)) {
          return { closeIndex: i, endDepth: depth, sawOpen: open };
        }
      }
    }
  }
  return { closeIndex: -1, endDepth: depth, sawOpen: open };
}

const COMMAND_START_WORDS = new Set([
  ...COMMAND_PREFIX_WORDS,
  ...SHELL_WORDS,
  ...DECODING_COMMAND_WORDS,
  'echo',
  '{',
  '(',
]);

function isCommandStartWord(word: string): boolean {
  return COMMAND_START_WORDS.has(word) || SHELL_KEYWORDS.has(word);
}

/**
 * Whether a flag token takes a separate value for the active prefix,
 * allowing unambiguous GNU long-option abbreviations (`--out` for
 * stdbuf's `--output`, `--sig` for timeout's `--signal`).
 */
function isValueTakingFlag(activePrefix: string | null, dequoted: string): boolean {
  const flagSet = VALUE_TAKING_FLAGS[activePrefix ?? ''];
  if (!flagSet) return false;
  if (flagSet.has(dequoted)) return true;
  if (!dequoted.startsWith('--')) return false;
  // An attached `=value` is consumed with the flag token itself.
  if (dequoted.includes('=')) return false;
  const name = dequoted.slice(2);
  if (!name) return false;
  let matches = 0;
  for (const flag of flagSet) {
    if (flag.startsWith('--') && flag.slice(2).startsWith(name)) matches += 1;
  }
  return matches === 1;
}

/**
 * How an `env` flag token carries its split string: attached to the
 * flag (`-S…`, `--split-string=…`, unambiguous abbreviations) or in the
 * next token. A value-taking short flag earlier in a bundle (`-uS`)
 * wins, so no split string is recognized there.
 */
function envSplitStringKind(
  dequoted: string,
  flagSet: ReadonlySet<string>,
): 'attached' | 'pending' | 'none' {
  if (dequoted.startsWith('--')) {
    const eq = dequoted.indexOf('=');
    const name = eq >= 0 ? dequoted.slice(2, eq) : dequoted.slice(2);
    if (name.length >= 1 && 'split-string'.startsWith(name)) {
      return eq >= 0 ? 'attached' : 'pending';
    }
    return 'none';
  }
  if (!/^-[A-Za-z]/.test(dequoted)) return 'none';
  for (let ci = 1; ci < dequoted.length; ci += 1) {
    const flagChar = dequoted[ci]!;
    if (flagChar === 'S') return ci < dequoted.length - 1 ? 'attached' : 'pending';
    if (flagSet.has(`-${flagChar}`)) return 'none';
  }
  return 'none';
}

function nextIsCommandStart(tokens: string[], index: number): boolean {
  const next = tokens[index + 1];
  if (!next || isSeparatorToken(next)) return false;
  if (next.startsWith('(')) return true;
  return isCommandStartWord(commandWordOf(next));
}

/**
 * Walks shell words in command position, calling `visit` for each
 * command word (and for `eval` and `env -S` values, which launch
 * command strings). Separators, substitution openers (whose outer
 * command position is restored at the matching close), shell keywords,
 * case constructs, function definitions, assignments (including
 * append form), transparent prefixes with their flag values, bare
 * values such as a `timeout` duration, and redirections with their
 * targets are skipped without consuming command position.
 * Returns true as soon as a visit returns true.
 */
export function scanCommandWords(
  partRaw: string,
  visit: (word: string, tokens: string[], index: number) => boolean,
): boolean {
  const tokens = expandFragments(splitShellWords(partRaw));
  let expectCommand = true;
  let pendingFlagValue = false;
  let pendingBareValue = false;
  let activePrefix: string | null = null;
  let redirTarget = false;
  let pendingFunctionName = false;
  let pendingCoprocName = false;
  let pendingSplitString = false;
  let subDepth = 0;
  const expectStack: boolean[] = [];
  const caseStack: Array<'subject' | 'pattern' | 'body'> = [];
  let patternDepth = 0;
  let patternSawOpen = false;
  const applyParenNet = (net: number) => {
    subDepth += net;
    while (expectStack.length > 0 && expectStack.length > subDepth) {
      expectCommand = expectStack.pop()!;
    }
    if (subDepth < 0) subDepth = 0;
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const rawToken = tokens[index]!;
    if (isSeparatorToken(rawToken)) {
      const caseTop = caseStack[caseStack.length - 1];
      if (caseTop === 'pattern') continue;
      if (caseTop === 'body' && (rawToken === ';;' || rawToken === ';;&' || rawToken === ';&')) {
        // `;;`/`;;&` end a clause and `;&` falls through into the next
        // clause, whose pattern must be consumed before its body.
        // Lone `;` (including newline tokens) separates body commands.
        caseStack[caseStack.length - 1] = 'pattern';
        patternDepth = 0;
        patternSawOpen = false;
      }
      expectCommand = true;
      pendingFlagValue = false;
      pendingBareValue = false;
      activePrefix = null;
      redirTarget = false;
      pendingFunctionName = false;
      pendingCoprocName = false;
      pendingSplitString = false;
      continue;
    }
    const net = parenScan(rawToken);
    let patternConsumed = false;
    let found = false;
    let token = rawToken;
    let openedCount = 0;
    while (token.startsWith('$(') || token.startsWith('<(') || token.startsWith('`')) {
      token = token.slice(token.startsWith('`') ? 1 : 2);
      openedCount += 1;
    }
    if (openedCount > 0) {
      for (let o = 0; o < openedCount; o += 1) expectStack.push(expectCommand);
      expectCommand = true;
      pendingFlagValue = false;
      pendingBareValue = false;
      activePrefix = null;
      redirTarget = false;
      pendingFunctionName = false;
      pendingCoprocName = false;
      pendingSplitString = false;
    }
    if (token) {
      const dequoted = dequotedFragment(rawToken);
      const word = commandWordOf(rawToken);
      if (!word) {
        if (openedCount === 0 && caseStack[caseStack.length - 1] === 'pattern') {
          const close = patternCloseIndex(rawToken, patternDepth, patternSawOpen);
          patternDepth = close.endDepth;
          patternSawOpen = close.sawOpen;
          patternConsumed = true;
          if (close.closeIndex >= 0) {
            caseStack[caseStack.length - 1] = 'body';
            expectCommand = true;
            patternDepth = 0;
            patternSawOpen = false;
            const remainder = rawToken.slice(close.closeIndex + 1);
            if (remainder) tokens.splice(index + 1, 0, remainder);
          }
        } else if (!expectCommand && subDepth === 0 && /^[()]+$/.test(rawToken.trim())) {
          expectCommand = true;
        }
      } else {
        const hadTrailingParen = rawToken.endsWith(')');
        let handled = false;
        if (isRedirectionOperatorWord(dequoted)) {
          redirTarget = true;
          handled = true;
        } else if (isGluedRedirectionWord(dequoted)) {
          handled = true;
        } else if (redirTarget) {
          redirTarget = false;
          handled = true;
        }
        if (!handled && openedCount === 0 && caseStack.length > 0) {
          const caseTop = caseStack[caseStack.length - 1]!;
          if (caseTop === 'subject') {
            if (word === 'in') caseStack[caseStack.length - 1] = 'pattern';
            handled = true;
          } else if (caseTop === 'pattern') {
            patternConsumed = true;
            handled = true;
            const close = patternCloseIndex(rawToken, patternDepth, patternSawOpen);
            patternDepth = close.endDepth;
            patternSawOpen = close.sawOpen;
            if (close.closeIndex < 0 && word === 'esac' && expectCommand) {
              caseStack.pop();
              expectCommand = false;
            } else if (close.closeIndex >= 0) {
              caseStack[caseStack.length - 1] = 'body';
              expectCommand = true;
              patternDepth = 0;
              patternSawOpen = false;
              // A command glued after the pattern close (`x)printf`)
              // is body text: requeue the remainder as its own token.
              const remainder = rawToken.slice(close.closeIndex + 1);
              if (remainder) tokens.splice(index + 1, 0, remainder);
            }
          } else if (word === 'esac' && expectCommand) {
            caseStack.pop();
            expectCommand = false;
            handled = true;
          } else if (word === 'case' && expectCommand) {
            caseStack.push('subject');
            expectCommand = true;
            handled = true;
          }
        }
        if (!handled) {
          let skipChain = false;
          if (expectCommand && pendingCoprocName) {
            pendingCoprocName = false;
            // A coproc name is present only when the next token cannot
            // start a command and the one after it can (`coproc MY {…}`).
            if (!isCommandStartWord(word) && nextIsCommandStart(tokens, index)) {
              skipChain = true;
            }
          }
          if (!expectCommand) {
            if (hadTrailingParen && subDepth === 0) expectCommand = true;
          } else if (skipChain) {
            // Coproc name consumed: stays in command position.
          } else if (pendingFlagValue) {
            pendingFlagValue = false;
            if (pendingSplitString) {
              pendingSplitString = false;
              if (visit('env -S', tokens, index)) found = true;
            }
          } else if (pendingFunctionName) {
            pendingFunctionName = false;
          } else if (/^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(dequoted)) {
            // Assignment prefix: stays in command position.
          } else if (word === 'case') {
            caseStack.push('subject');
          } else if (word === 'function') {
            pendingFunctionName = true;
          } else if (SHELL_KEYWORDS.has(word)) {
            // Keyword: stays in command position.
          } else if (COMMAND_PREFIX_WORDS.has(word) || word === 'eval') {
            activePrefix = word;
            pendingBareValue = word === 'timeout';
            pendingCoprocName = word === 'coproc';
            if (word === 'eval') found = visit(word, tokens, index);
          } else if (dequoted.startsWith('-')) {
            const splitKind =
              activePrefix === 'env'
                ? envSplitStringKind(dequoted, VALUE_TAKING_FLAGS.env!)
                : 'none';
            if (splitKind === 'attached') {
              if (visit('env -S', tokens, index)) found = true;
              pendingFlagValue = false;
              pendingSplitString = false;
            } else if (splitKind === 'pending') {
              pendingFlagValue = true;
              pendingSplitString = true;
            } else if (/^-[A-Za-z]+$/.test(dequoted) && !dequoted.startsWith('--')) {
              // Bundled short flags: a value-taking letter consumes the
              // next token only when it ends the bundle; an attached
              // remainder is already the value.
              const flagSet = VALUE_TAKING_FLAGS[activePrefix ?? ''];
              let pending = false;
              for (let ci = 1; ci < dequoted.length; ci += 1) {
                if (flagSet?.has(`-${dequoted[ci]}`)) {
                  pending = ci === dequoted.length - 1;
                  break;
                }
              }
              pendingFlagValue = pending;
              pendingSplitString = false;
            } else {
              pendingFlagValue = isValueTakingFlag(activePrefix, dequoted);
              pendingSplitString = false;
            }
          } else if (pendingBareValue) {
            pendingBareValue = false;
          } else if (/^[^\s(){}]+?\(\)\{?$/.test(dequoted.trim())) {
            // Function definition name: the body follows in command position.
          } else {
            found = visit(word, tokens, index);
            expectCommand = hadTrailingParen && subDepth === 0;
          }
        }
      }
    }
    if (!patternConsumed) applyParenNet(net);
    if (found) return true;
  }
  return false;
}
