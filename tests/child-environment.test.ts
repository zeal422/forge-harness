import { afterEach, describe, expect, it } from 'vitest';
import os from 'node:os';
import { buildEnvironment } from '@/lib/child-environment';

const ALLOWLIST = [
  'CI',
  'FORCE_COLOR',
  'HOME',
  'LANG',
  'LC_ALL',
  'PATH',
  'SHELL',
  'TERM',
  'TMPDIR',
  'USER',
];

describe('buildEnvironment', () => {
  const savedSecret = process.env.SECRET_TOKEN;

  afterEach(() => {
    if (savedSecret === undefined) delete process.env.SECRET_TOKEN;
    else process.env.SECRET_TOKEN = savedSecret;
  });

  it('keeps only allowlisted keys and preserves source-derived values', () => {
    const env = buildEnvironment({
      PATH: '/custom/bin',
      HOME: '/custom/home',
      TMPDIR: '/custom/tmp',
      CI: 'false',
      LANG: 'en_US.UTF-8',
      SECRET_TOKEN: 'source-secret-value',
      OTHER_HOST_SECRET: 'other-value',
    });
    expect(Object.keys(env).sort()).toEqual(ALLOWLIST);
    expect(env.PATH).toBe('/custom/bin');
    expect(env.HOME).toBe('/custom/home');
    expect(env.TMPDIR).toBe('/custom/tmp');
    expect(env.SECRET_TOKEN).toBeUndefined();
    expect(env.OTHER_HOST_SECRET).toBeUndefined();
    expect(env.NODE_ENV).toBeUndefined();
  });

  it('keeps fixed allowlisted values regardless of the source', () => {
    const env = buildEnvironment({
      PATH: '/custom/bin',
      HOME: '/custom/home',
      TMPDIR: '/custom/tmp',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      TERM: 'xterm-256color',
      CI: 'false',
      FORCE_COLOR: '3',
      SHELL: '/bin/zsh',
      USER: 'someone-else',
    });
    expect(env.LANG).toBe('C.UTF-8');
    expect(env.LC_ALL).toBe('C.UTF-8');
    expect(env.TERM).toBe('dumb');
    expect(env.CI).toBe('1');
    expect(env.FORCE_COLOR).toBe('0');
    expect(env.SHELL).toBe('/bin/bash');
    expect(env.USER).toBe('harness');
  });

  it('falls back when PATH, HOME, or TMPDIR is missing', () => {
    const env = buildEnvironment({});
    expect(env.PATH).toBe('/usr/local/bin:/usr/bin:/bin');
    expect(env.HOME).toBe(os.homedir());
    expect(env.TMPDIR).toBe('/tmp');
  });

  it('falls back when PATH, HOME, or TMPDIR is empty', () => {
    const env = buildEnvironment({ PATH: '', HOME: '', TMPDIR: '' });
    expect(env.PATH).toBe('/usr/local/bin:/usr/bin:/bin');
    expect(env.HOME).toBe(os.homedir());
    expect(env.TMPDIR).toBe('/tmp');
  });

  it('defaults to process.env without forwarding host secrets', () => {
    process.env.SECRET_TOKEN = 'host-secret-value';
    const env = buildEnvironment();
    expect(env.SECRET_TOKEN).toBeUndefined();
    expect(Object.keys(env).sort()).toEqual(ALLOWLIST);
  });
});
