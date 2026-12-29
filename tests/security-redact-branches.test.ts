import { describe, expect, it } from 'vitest';
import { redactDeep, redactText } from '@/lib/security/redact-shapes';
import { maskUrlPasswords } from '@/lib/security/redact-url';
import { redactIncompleteCredentialTail } from '@/lib/security/redact-incomplete-tail';

const OPTS = { secrets: [] as string[] };

describe('shape redactor empty and metadata values', () => {
  it('leaves an empty credential assignment empty while masking its neighbour', () => {
    expect(redactText('password= token=secretvalue99', OPTS)).toBe('password= [redacted]');
  });

  it('leaves an empty env assignment untouched', () => {
    expect(redactText('export GITHUB_TOKEN= next', OPTS)).toBe('export GITHUB_TOKEN= next');
    expect(redactText('GITHUB_TOKEN=', OPTS)).toBe('GITHUB_TOKEN=');
  });

  it('passes digit values under token-at metadata names through', () => {
    expect(redactText('access_token_at=1734023456 end', OPTS)).toBe(
      'access_token_at=1734023456 end',
    );
    expect(redactText('my_token_at: 1734023456', OPTS)).toBe('my_token_at: 1734023456');
  });

  it('masks nested credentials inside a quoted metadata value, closed or unterminated', () => {
    expect(redactText('max_tokens="password=hunter2hunter2"', OPTS)).toBe(
      'max_tokens="[redacted]"',
    );
    expect(redactText('max_tokens="password=hunter2hunter2', OPTS)).toBe('max_tokens="[redacted]');
  });

  it('masks URL passwords nested in a metadata endpoint value', () => {
    expect(redactText('token_endpoint=https://alice:hunter2@example.com/cb', OPTS)).toBe(
      'token_endpoint=https://alice:[redacted]@example.com/cb',
    );
  });

  it('collapses assignments nested past the depth cap instead of leaking the innermost value', () => {
    let deep = '12345678';
    for (let i = 0; i < 10; i += 1) deep = `max_tokens=${deep}`;
    const output = redactText(deep, OPTS);
    expect(output).toBe('max_tokens=[redacted]');
    expect(output).not.toContain('12345678');
  });
});

describe('armor block end recognition', () => {
  it('accepts a PGP END line at the very end of input with no trailing newline', () => {
    const input =
      '-----BEGIN PGP PRIVATE KEY BLOCK-----\nrealbody\n-----END PGP PRIVATE KEY BLOCK-----';
    const output = redactText(input, OPTS);
    expect(output).not.toContain('realbody');
    expect(output).toContain('[redacted]');
  });

  it('accepts a PGP END line terminated by CR in CRLF text', () => {
    const input =
      '-----BEGIN PGP PRIVATE KEY BLOCK-----\r\nrealbody\r\n-----END PGP PRIVATE KEY BLOCK-----\r\n';
    const output = redactText(input, OPTS);
    expect(output).not.toContain('realbody');
    expect(output).toContain('[redacted]');
  });
});

describe('deep redaction of null-prototype records', () => {
  it('masks credential fields on a null-prototype object and keeps the rest', () => {
    const record: Record<string, unknown> = Object.create(null);
    record.password = 'hunter2hunter2';
    record.label = 'keepme';
    const output = redactDeep(record, OPTS) as Record<string, unknown>;
    expect(output.password).toBe('[redacted]');
    expect(output.label).toBe('keepme');
  });
});

describe('URL password masking edge authorities', () => {
  it('returns the URL unchanged for empty userinfo password', () => {
    const input = 'http://user:@example.com';
    expect(maskUrlPasswords(input)).toBe(input);
  });

  it('does not split at an embedded scheme whose candidate starts with a digit', () => {
    const input = 'see http://123http://user@example.com end';
    expect(maskUrlPasswords(input)).toBe(input);
  });

  it('still masks the inner URL when the embedded scheme candidate starts with a letter', () => {
    expect(maskUrlPasswords('see http://ahttp://user:passw0rd99@example.com end')).toBe(
      'see http://ahttp://user:[redacted]@example.com end',
    );
  });
});

describe('incomplete credential tail edge authorities', () => {
  it('leaves an already-redacted password marker at the tail alone', () => {
    expect(redactIncompleteCredentialTail('open https://user:[redacted]')).toBe(
      'open https://user:[redacted]',
    );
  });

  it('fails closed on a numeric-port authority whose host is not canonical IPv4', () => {
    expect(redactIncompleteCredentialTail('open https://9999.1.1.1:8080')).toBe('open [redacted]');
    expect(redactIncompleteCredentialTail('open https://abc.def.ghi.jkl:8080')).toBe(
      'open [redacted]',
    );
  });

  it('redacts from the earliest match when several secrets partly match the tail', () => {
    expect(
      redactIncompleteCredentialTail('prefix xxabcdefgh', ['abcdefgh-secret', 'xxabcdefgh-secret']),
    ).toBe('prefix [redacted]');
    expect(
      redactIncompleteCredentialTail('prefix xxabcdefgh', ['xxabcdefgh-secret', 'abcdefgh-secret']),
    ).toBe('prefix [redacted]');
  });
});
