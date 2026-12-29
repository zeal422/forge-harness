import { describe, expect, it } from 'vitest';
import { scanCommandWords } from '@/lib/tools/bash-scanwords';
import { extractEmbeddedCommands } from '@/lib/tools/bash-extract';
import { stripShellQuoting } from '@/lib/tools/bash-dequote';
import { wrapperInners } from '@/lib/tools/bash-launchers';
import { splitShellWords } from '@/lib/tools/bash-words';
import { classifyBashCommand } from '@/lib/tools/bash-read-only';

function scannedWords(command: string): string[][] {
  const out: string[][] = [];
  scanCommandWords(command, (word, tokens) => {
    out.push([word, ...tokens]);
    return true;
  });
  return out;
}

describe('word scanner escapes and case patterns', () => {
  it('keeps an escaped quote inside an ANSI-C string within one word', () => {
    expect(scannedWords("echo $'a\\'b' c")).toEqual([['echo', 'echo', "$'a\\'b'", 'c']]);
  });

  it('keeps an escaped double quote inside a double-quoted string within one word', () => {
    expect(scannedWords('echo "a\\"b" c')).toEqual([['echo', 'echo', '"a\\"b"', 'c']]);
  });

  it('splits an extglob group at the paren boundary for scanning purposes', () => {
    expect(scannedWords('echo +(a|b) c')).toEqual([['echo', 'echo', '+(a', '|', 'b)', 'c']]);
  });

  it('treats a bare case pattern close as the whole pattern token', () => {
    const tokens = scannedWords('case $x in (a) echo hi;; esac')[0]!.slice(1);
    expect(tokens).toContain('(a)');
    expect(tokens).toContain('echo');
  });

  it('keeps a remainder glued to a case pattern close as one token', () => {
    const tokens = scannedWords('case $x in (a)echo hi;; esac')[0]!.slice(1);
    expect(tokens).toContain('(a)echo');
  });

  it('classifies timeout with a bare -- separator by the command after the duration', () => {
    expect(classifyBashCommand('timeout -- 5 ls')).toBe('read');
  });
});

describe('embedded command extraction boundaries', () => {
  it('copies a coproc body brace inside a substitution verbatim', () => {
    expect(
      extractEmbeddedCommands('$(coproc MY { rm -rf x; })', undefined, stripShellQuoting),
    ).toBe(' coproc MY { rm -rf x; } ');
    expect(extractEmbeddedCommands('$(coproc { rm -rf x; })', undefined, stripShellQuoting)).toBe(
      ' coproc { rm -rf x; } ',
    );
  });

  it('copies a function body brace inside a substitution verbatim', () => {
    expect(
      extractEmbeddedCommands('$(function foo { rm -rf x; })', undefined, stripShellQuoting),
    ).toBe(' function foo { rm -rf x; } ');
  });

  it('extracts a negated command inside a substitution', () => {
    expect(extractEmbeddedCommands('$(! rm -rf x)', undefined, stripShellQuoting)).toBe(
      ' ! rm -rf x ',
    );
  });

  it('extracts dollar-paren and backtick bodies without a quoted-span sink', () => {
    expect(extractEmbeddedCommands('$(rm -rf x)', undefined, stripShellQuoting)).toBe(' rm -rf x ');
    expect(extractEmbeddedCommands('`rm -rf x`', undefined, stripShellQuoting)).toBe(' rm -rf x ');
  });
});

describe('dequoting nested expansions', () => {
  it('retains a backslash before an ordinary char inside backticks', () => {
    expect(stripShellQuoting('`a\\nb`')).toBe('`a\\nb`');
  });

  it('drops brace expansions nested inside a command substitution', () => {
    expect(stripShellQuoting('echo $(cat ${f})')).toBe('echo $(cat )');
    expect(stripShellQuoting('echo $(${x})')).toBe('echo $()');
  });
});

describe('wrapper inner scanning', () => {
  it('returns no inners for a plain command and an empty eval', () => {
    expect(wrapperInners('ls -la')).toEqual([]);
    expect(wrapperInners('eval ""')).toEqual([]);
  });

  it('unwraps an eval string', () => {
    expect(wrapperInners('eval "rm -rf x"')).toEqual(['rm -rf x']);
  });

  it('scans past find -exec segments terminated by ; or +', () => {
    expect(wrapperInners('find . -exec rm {} ;')).toEqual([]);
    expect(wrapperInners('find . -exec rm {} +')).toEqual([]);
  });
});

describe('shell word splitting contexts', () => {
  it('keeps a double quote inside single quotes literal', () => {
    expect(splitShellWords("echo 'a\\\"b' c")).toEqual(['echo', "'a\\\"b'", 'c']);
  });

  it('tracks esac inside a command substitution without swallowing the closer', () => {
    expect(splitShellWords('echo $(case $x in a) ;; esac)')).toContain('esac)');
    expect(splitShellWords('case $x in a) ;; esac')).toEqual([
      'case',
      '$x',
      'in',
      'a)',
      ';;',
      'esac',
    ]);
  });
});

describe('git flag consumption and brace escapes', () => {
  it('classifies git -c and git -C forms as read-only', () => {
    expect(classifyBashCommand('git -c user.name=x status')).toBe('read');
    expect(classifyBashCommand('git -C /tmp status')).toBe('read');
  });

  it('classifies ls with escaped-comma brace groups as read-only', () => {
    expect(classifyBashCommand('ls {a\\,b,c}.txt')).toBe('read');
    expect(classifyBashCommand('ls {a,b}.txt')).toBe('read');
  });

  it('returns no inner for a bare env -S with nothing after it', () => {
    expect(wrapperInners('env -S')).toEqual([]);
  });
});
