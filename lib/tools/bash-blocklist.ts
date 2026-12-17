/**
 * Bash blocklist: commands that must never run, plus the subcommand splitter
 * and redirect detection shared with the read-only classifier.
 */

import { globMatchesCredential } from './bash-glob';
import { credentialSubjectsFor, type CredentialSubject } from './bash-subjects';
import { splitSubcommands } from './bash-words';

export { splitSubcommands } from './bash-words';

const BLOCKED_COMMANDS: Array<{ pattern: RegExp; reason: string }> = [
  {
    // Both boundary classes include the closers of `$(...)`, backticks and
    // `${...}` plus glob punctuation, so `echo $(cat .env)` (trailing),
    // `cat $(echo "").env` and `open('.env')` (leading), and `cat .env*`
    // or `cat *.env` (glob) cannot smuggle the filename past the pattern.
    pattern:
      /(^|[\s/"'=<>})`*?{,\[])(\.env(?:\.|[\s/"';|&><)`}*?~,$\]]|$)|\.secret(?:\.|[\s/"';|&><)`}*?~,$\]]|$)|\.envrc(?:\.|[\s/"';|&><)`}*?~,$\]]|$)|id_(?:rsa|dsa|ecdsa|ed25519)(?:[\s/"';|&><)`}*?~,$\]]|$)|[^\s"']*\.(?:pem|key)(?:[\s/"';|&><)`}*?~,$\]]|$)|credentials\.json)/i,
    reason: 'Reading or modifying harness credentials is not allowed.',
  },
  {
    pattern: /\brm\s+(-[a-z]*[rf][a-z]*\s+)+\/\s*($|;|&|\|)/i,
    reason: 'Recursive deletion of the filesystem root is blocked.',
  },
  {
    pattern: /:\(\)\s*\{\s*:\|:&\s*\};:/,
    reason: 'Fork bombs are blocked.',
  },
  {
    pattern: /\bmkfs(\.\w+)?\b/i,
    reason: 'Formatting filesystems is blocked.',
  },
  {
    pattern: /\bdd\b[^\n]*of=\/dev\/(sd|nvme|hd|disk)/i,
    reason: 'Writing to raw block devices is blocked.',
  },
  {
    pattern: /\b(shutdown|reboot|poweroff|halt)\b/i,
    reason: 'Power commands are blocked.',
  },
  {
    pattern: /\/proc\/(self|\d+)\/environ/i,
    reason: 'Reading process environments is not allowed.',
  },
];

const FORK_BOMB_PATTERN = /:\(\)\s*\{\s*:\|:&\s*;?\s*\}\s*;?\s*:/;

/**
 * Categorically destructive `rm` targets: the filesystem root, a root-level
 * glob, or the home directory. Checked token-by-token (not with a regex over
 * the raw string) so newlines, long flags and globs cannot smuggle past.
 */
const CATASTROPHIC_RM_TARGETS = new Set(['/', '/*', '//', '/.', '/*/', '~', '~/', '~/*']);

function tokenizeSubcommand(sub: string): string[] {
  return (
    sub
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      // bash strips quotes before flag parsing, so `'-rf'` is `-rf` as far as
      // the command is concerned; detection must see the same thing.
      .map((token) => token.replace(/^['"]|['"]$/g, ''))
      .filter(Boolean)
  );
}

export function hasFlag(tokens: string[], short: string, long: string): boolean {
  return tokens.some((token, index) => {
    if (token === `--${long}` || token.startsWith(`--${long}=`)) return true;
    if (token === `-${short}`) return true;
    // Combined short flags (`-ro`) or value attached to the flag (`-ofile`).
    if (token.startsWith('-') && !token.startsWith('--') && token.slice(1).includes(short)) {
      return true;
    }
    // `--flag value` with the value as the next token still counts via the
    // exact matches above; attached forms are covered here.
    return index > 0 && (tokens[index - 1] === `-${short}` || tokens[index - 1] === `--${long}`);
  });
}

/** True when the token list invokes `rm` recursively against a catastrophic target. */
function isCatastrophicRm(tokens: string[]): boolean {
  if (tokens.length === 0) return false;
  const base = (tokens[0] as string).split('/').pop()!;
  if (base !== 'rm') return false;
  const args = tokens.slice(1);
  const recursive = args.some(
    (token) =>
      token === '--recursive' ||
      (token.startsWith('-') && !token.startsWith('--') && /[rR]/.test(token.slice(1))),
  );
  if (!recursive) return false;
  const endOfFlags = args.indexOf('--');
  const operandTokens =
    endOfFlags >= 0 ? args.slice(endOfFlags + 1) : args.filter((token) => !token.startsWith('-'));
  return operandTokens.some((token) => CATASTROPHIC_RM_TARGETS.has(token));
}

/**
 * Whether the credential pattern matches a subject outside quoted glob
 * characters: a match whose overlapped quoted region contains a glob
 * character (`echo '*.env'`) is literal text, not a credential path,
 * while quoted literal names (`cat '.env'`) still match.
 */
function credentialPatternMatches(subject: CredentialSubject): boolean {
  const pattern = new RegExp(BLOCKED_COMMANDS[0]!.pattern.source, 'gi');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(subject.text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    const suppressed = subject.quoted.some(([qs, qe]) => {
      const overlapStart = Math.max(start, qs);
      const overlapEnd = Math.min(end, qe);
      return (
        overlapEnd > overlapStart && /[*?[{]/.test(subject.text.slice(overlapStart, overlapEnd))
      );
    });
    if (!suppressed) return true;
  }
  return false;
}

export function isBlockedCommand(command: string): string | null {
  // Newlines are command separators for bash but `$`-anchored regexes never
  // see them, so detection runs against a normalized single-line form.
  const normalized = command.replace(/\r\n?/g, '\n').replace(/\n/g, '; ');
  if (FORK_BOMB_PATTERN.test(normalized)) {
    return 'Fork bombs are blocked.';
  }
  // The credential pattern (first entry) runs against dequoted subjects
  // so quote-splitting and backslash escapes cannot hide the filename.
  // Subjects are split from the raw command before dequoting (inside
  // credentialSubjectsFor), so quoted separators stay inside their
  // arguments instead of becoming fake subcommands; backslash-newline
  // continuations still join words when each part is dequoted.
  const credentialSubjects = credentialSubjectsFor(command);
  for (const [index, blocked] of BLOCKED_COMMANDS.entries()) {
    if (index === 0) {
      if (
        credentialSubjects.some(
          (subject) => credentialPatternMatches(subject) || globMatchesCredential(subject.masked),
        )
      ) {
        return blocked.reason;
      }
      continue;
    }
    if (blocked.pattern.test(normalized)) return blocked.reason;
  }
  for (const part of splitSubcommands(normalized)) {
    if (isCatastrophicRm(tokenizeSubcommand(part))) {
      return 'Recursive deletion of the filesystem root or home directory is blocked.';
    }
  }
  return null;
}

/**
 * True when a subcommand does something beyond reading its arguments: an
 * unquoted output redirect, a process substitution, or a command
 * substitution (`$(...)` or backticks, which execute even inside double
 * quotes). Single-quoted text is fully literal.
 */
export function hasUnquotedRedirect(sub: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < sub.length; i += 1) {
    const char = sub[i]!;
    if (char === '\\' && quote !== "'") {
      i += 1;
      continue;
    }
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === "'") {
      quote = "'";
      continue;
    }
    if (char === '"') {
      quote = quote === '"' ? null : '"';
      continue;
    }
    if (quote === '"') {
      if (char === '`') return true;
      if (char === '$' && sub[i + 1] === '(') return true;
      continue;
    }
    if (char === '>') return true;
    if (char === '<' && sub[i + 1] === '(') return true;
    if (char === '`') return true;
    if (char === '$' && sub[i + 1] === '(') return true;
  }
  return false;
}
