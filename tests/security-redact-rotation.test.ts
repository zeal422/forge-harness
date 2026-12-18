import { afterEach, describe, expect, it } from 'vitest';
import { collectConfiguredSecrets, redactDeep, redactText } from '@/lib/security/redact';

afterEach(() => {
  delete process.env.FORGE_ACCESS_TOKEN;
});

describe('collectConfiguredSecrets retention across rotation', () => {
  it('still masks a credential rotated out of configuration', () => {
    process.env.FORGE_ACCESS_TOKEN = 'rotatedawayvalue123';
    expect(collectConfiguredSecrets()).toContain('rotatedawayvalue123');
    delete process.env.FORGE_ACCESS_TOKEN;
    expect(collectConfiguredSecrets()).toContain('rotatedawayvalue123');
    expect(
      redactText('deploy rotatedawayvalue123 now', { secrets: collectConfiguredSecrets() }),
    ).not.toContain('rotatedawayvalue123');
  });
});

describe('SSH2 and metadata assignment values', () => {
  it('does not end an SSH2 block at an END marker quoted in a Comment header', () => {
    const faked = [
      '---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----',
      'Comment: ---- END SSH2 ENCRYPTED PRIVATE KEY ----',
      '',
      'ssh2secretbody123',
      '---- END SSH2 ENCRYPTED PRIVATE KEY ----',
      'after',
    ].join('\n');
    expect(redactText(faked)).toBe('[redacted]\nafter');
    const noClosingFake =
      '-----BEGIN PGP PRIVATE KEY BLOCK-----\nComment: -----END PGP PRIVATE KEY BLOCK-----\nbodysecret';
    expect(redactText(noClosingFake)).toBe('[redacted]');
  });

  it('masks credentials nested in metadata values and preserves clean endpoints', () => {
    expect(
      redactText('token_endpoint: "https://idp.example/token?api_key=customsecretvalue99"'),
    ).toBe('token_endpoint: "https://idp.example/token?api_key=[redacted]"');
    expect(redactText('token_type: "access_token=customsecretvalue99"')).toBe(
      'token_type: "access_token=[redacted]"',
    );
    expect(
      redactText('authorization_endpoint: https://user:hunter2pass@idp.example/authorize'),
    ).toBe('authorization_endpoint: https://user:[redacted]@idp.example/authorize');
    expect(redactText('token_endpoint: https://idp.example.com/oauth2/token')).toBe(
      'token_endpoint: https://idp.example.com/oauth2/token',
    );
    expect(redactText('endpoint_url: https://idp.example:8443/@user')).toBe(
      'endpoint_url: https://idp.example:8443/@user',
    );
    // Empty-username userinfo still masks; ?/# end the authority segment,
    // so credential-free ports and queries stay unchanged.
    expect(redactText('token_endpoint: https://:hunter2pass@idp.example/token')).toBe(
      'token_endpoint: https://:[redacted]@idp.example/token',
    );
    expect(redactText('token_endpoint: https://idp.example:8443?x=a:b@c')).toBe(
      'token_endpoint: https://idp.example:8443?x=a:b@c',
    );
    expect(redactText('token_endpoint: https://idp.example/token#frag:a@b')).toBe(
      'token_endpoint: https://idp.example/token#frag:a@b',
    );
    expect(redactDeep({ token_endpoint: 'https://:hunter2pass@idp.example/token' })).toEqual({
      token_endpoint: 'https://:[redacted]@idp.example/token',
    });
  });

  it('masks short bare passwords in malformed JSON but preserves generic short values', () => {
    expect(redactText('{broken password: abc123}')).toBe('{broken password: [redacted]');
    expect(redactText('{"password":abc123}')).toBe('{"password":[redacted]');
    expect(redactText('token: abc123')).toBe('token: abc123');
    expect(redactText('const token = 5')).toBe('const token = 5');
    expect(redactText('token_count: 42')).toBe('token_count: 42');
  });

  it('masks URL passwords in structured metadata strings and preserves clean URLs', () => {
    const safe = redactDeep({
      token_endpoint: 'https://user:hunter2pass@idp.example/token',
      homepage: 'https://idp.example/token',
      nested: { token_url: 'https://user:hunter2pass@idp.example/x' },
      token_endpoint_client_secret: 'leakedsecretvalue1',
    });
    expect(safe.token_endpoint).toBe('https://user:[redacted]@idp.example/token');
    expect(safe.homepage).toBe('https://idp.example/token');
    expect(safe.nested.token_url).toBe('https://user:[redacted]@idp.example/x');
    expect(safe.token_endpoint_client_secret).toBe('[redacted]');
    expect(redactDeep({ '!!!': 'plainvalue123' })).toEqual({ '!!!': 'plainvalue123' });
    expect(redactDeep({ password: { '!!!': '123456' } }).password['!!!']).toBe('[redacted]');
  });

  it('resumes at a following BEGIN marker when a header has no closing dashes on its line', () => {
    const oneLine =
      '-----BEGIN PUBLIC KEY -----BEGIN PRIVATE KEY----- privsecretbody -----END PRIVATE KEY----- after';
    expect(redactText(oneLine)).toBe('-----BEGIN PUBLIC KEY [redacted] after');
    const pub = '-----BEGIN PUBLIC KEY-----\nMFww\n-----END PUBLIC KEY-----\n';
    expect(redactText(pub)).toBe(pub);
    expect(redactText('-----BEGIN PUBLIC KEY')).toBe('-----BEGIN PUBLIC KEY');
  });

  it('scans one-line repeated public blocks in linear time', () => {
    const segment =
      '-----BEGIN PUBLIC KEY----- MFwwDQYJKoZIhvcNAQEBBQADSwAwSAJB -----END PUBLIC KEY----- ';
    const input = segment.repeat(20000);
    const startedAt = performance.now();
    expect(redactText(input)).toBe(input);
    expect(performance.now() - startedAt).toBeLessThan(2000);
  });
});
