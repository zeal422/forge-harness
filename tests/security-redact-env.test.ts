import { describe, expect, it } from 'vitest';
import { redactText } from '@/lib/security/redact';

describe('credential assignment masking prefixes', () => {
  it('masks single and double diff-marker assignments and keeps diff headers readable', () => {
    const text = [
      '+FOO=secretvalue',
      '-FOO=secretvalue',
      '- KEY=secretvalue',
      '++BAR=secretvalue',
      '--BAR=secretvalue',
      '12 +export FOO=secretvalue',
      '--- a/.env',
      '+++ b/.env',
    ].join('\n');
    expect(redactText(text, { maskAllAssignments: true })).toBe(
      [
        '+FOO=[redacted]',
        '-FOO=[redacted]',
        '- KEY=[redacted]',
        '++BAR=[redacted]',
        '--BAR=[redacted]',
        '12 +export FOO=[redacted]',
        '--- a/.env',
        '+++ b/.env',
      ].join('\n'),
    );
  });

  it('masks commented assignments in credential files and keeps prose readable', () => {
    const masked = redactText(
      [
        '# FOO=secretvalue',
        '#ENCRYPTION_KEY=oldval12345',
        '## FOO=secretvalue',
        '12 # FOO=secretvalue',
        '+# FOO=secretvalue',
        '# export FOO=secretvalue',
        '# +FOO=secretvalue',
        '# SET FOO=bar in staging',
        '#EMPTY=',
        '### FOO=secretvalue',
      ].join('\n'),
      { maskAllAssignments: true },
    );
    expect(masked).toBe(
      [
        '# FOO=[redacted]',
        '#ENCRYPTION_KEY=[redacted]',
        '## FOO=[redacted]',
        '12 # FOO=[redacted]',
        '+# FOO=[redacted]',
        '# export FOO=[redacted]',
        '# +FOO=[redacted]',
        '# SET FOO=bar in staging',
        '#EMPTY=',
        '### FOO=[redacted]',
      ].join('\n'),
    );
  });

  it('keeps digit-leading keys masked through the key branch', () => {
    expect(redactText('12=secretvalue', { maskAllAssignments: true })).toBe('12=[redacted]');
    expect(redactText('12FOO=secretvalue', { maskAllAssignments: true })).toBe('12FOO=[redacted]');
    expect(redactText('123export=secretvalue', { maskAllAssignments: true })).toBe(
      '123export=[redacted]',
    );
    expect(redactText('12export FOO=secretvalue', { maskAllAssignments: true })).toBe(
      '12export FOO=[redacted]',
    );
    expect(redactText('12: FOO=secretvalue', { maskAllAssignments: true })).toBe(
      '12: FOO=[redacted]',
    );
    expect(redactText('12:30 FOO=secretvalue', { maskAllAssignments: true })).toBe(
      '12:30 FOO=secretvalue',
    );
  });

  it('stays linear on long whitespace runs with and without a line-number prefix', () => {
    // Timing setup: adjacent space quantifiers across optional prefix parts
    // backtracked quadratically, so 40k spaces took seconds before the fix.
    for (const [input, expected] of [
      [`x\n${' '.repeat(40_000)}!`, null],
      [`x\n12${' '.repeat(40_000)}!`, null],
      [`x\n 12 ${' '.repeat(40_000)}!`, null],
      [`x\n#${' '.repeat(40_000)}!`, null],
      [`x\n${'#'.repeat(40_000)}!`, null],
      [`x\n12 # ${' '.repeat(40_000)}!`, null],
      [`x\n# +${' '.repeat(40_000)}!`, null],
      // Long digit runs mask through the bare-hex branch, not the prefix.
      [`x\n${'1'.repeat(40_000)}!`, 'x\n[redacted]!'],
      [`x\n${'1'.repeat(40_000)}KEY !`, 'x\n[redacted]KEY !'],
      [`x\n${'x'.repeat(400_000)}!`, null],
    ] as const) {
      const started = performance.now();
      expect(redactText(input, { maskAllAssignments: true })).toBe(expected ?? input);
      expect(performance.now() - started).toBeLessThan(100);
    }
  });
});
