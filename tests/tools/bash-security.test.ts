import { describe, expect, it } from 'vitest';
import { classifyBashCommand, isBlockedCommand, isReadOnlySubcommand } from '@/lib/tools/bash';
import { hasUnquotedRedirect } from '@/lib/tools/bash-blocklist';

describe('bash blocklist hardening', () => {
  it.each([
    'rm -rf /',
    'rm -rf /\nls', // newline is a separator for bash, not for a $-anchored regex
    'rm --recursive --force /', // long flags
    'rm -rf /*', // root glob
    'rm -fr ~',
    'rm -r //',
    'cd / && rm -rf /',
    'ls; rm -rf / ; echo done',
    "rm '-rf' /", // not a realistic bypass, but the target is still caught
  ])('blocks catastrophic rm: %s', (command) => {
    expect(isBlockedCommand(command)).toMatch(/blocked/i);
  });

  it.each([
    'rm -rf node_modules',
    'rm -rf build',
    'rm file.txt',
    'rm -f a.txt b.txt',
    'rm -r subdir',
  ])('still allows scoped rm: %s', (command) => {
    expect(isBlockedCommand(command)).toBeNull();
  });

  it.each([
    ':(){ :|:& };:',
    ':(){ :|:&\n};:', // fork bomb split across lines
    'echo x\n:(){ :|:& };:',
  ])('blocks fork bombs: %s', (command) => {
    expect(isBlockedCommand(command)).toMatch(/blocked/i);
  });

  it('keeps the credential and device guards', () => {
    expect(isBlockedCommand('cat ~/.env')).toBeTruthy();
    expect(isBlockedCommand('cat data/.secret')).toBeTruthy();
    expect(isBlockedCommand('cat data/.secret.backup')).toBeTruthy();
    expect(isBlockedCommand('rm "data/.secret"')).toBeTruthy();
    expect(isBlockedCommand("rm -rf 'data/.secret'")).toBeTruthy();
    // An attached output redirect is still a word boundary after the file.
    expect(isBlockedCommand('cat data/.secret>/dev/stdout')).toBeTruthy();
    expect(isBlockedCommand('cat .env>/dev/stdout')).toBeTruthy();
    expect(isBlockedCommand('cat certs/server.pem>/dev/stdout')).toBeTruthy();
    // An attached input redirect is a boundary before the file too.
    expect(isBlockedCommand('cat<.secret')).toBeTruthy();
    expect(isBlockedCommand('cat<.env')).toBeTruthy();
    expect(isBlockedCommand('echo x>.secret')).toBeTruthy();
    expect(isBlockedCommand('dd if=/dev/zero of=/dev/sda')).toBeTruthy();
    expect(isBlockedCommand('shutdown now')).toBeTruthy();
    expect(isBlockedCommand('mkfs.ext4 /dev/sdb')).toBeTruthy();
    expect(isBlockedCommand('cat /proc/self/environ')).toBeTruthy();
  });

  it('treats command substitution inside double quotes as executable', () => {
    expect(hasUnquotedRedirect('echo "x`whoami`y"')).toBe(true);
    expect(hasUnquotedRedirect('echo "x$(whoami)y"')).toBe(true);
    expect(hasUnquotedRedirect("echo 'x`y'")).toBe(false);
    expect(classifyBashCommand('echo "x`whoami`y"')).toBe('execute');
  });

  it('blocks catastrophic rm behind an explicit end-of-flags marker', () => {
    expect(isBlockedCommand('rm -r -- /')).toMatch(/blocked/i);
    expect(isBlockedCommand('rm -r -- ~')).toMatch(/blocked/i);
    expect(isBlockedCommand('rm -r -- ./build')).toBeNull();
  });
});

describe('read-only classification hardening', () => {
  it.each([
    'sort -o evil.txt input.txt',
    'sort --output=evil.txt input.txt',
    'sort -ro evil.txt input.txt',
    'tree -o evil.txt',
    'date -s "2020-01-01"',
    'date --set="2020-01-01"',
    'hostname pwned',
    'hostname -F /etc/hostname',
    'git reflog expire --expire=now --all',
    'git reflog delete HEAD@{0}',
    'git branch new-branch',
    'git branch -D main',
    'git diff --output=/tmp/pwn.txt',
    'git diff --no-index /etc/passwd /etc/hosts',
    'git diff --ext-diff',
    'git grep -O pattern',
    'find . -delete',
    'find . -name "*.log" -exec rm {} \\;',
  ])('classifies mutating commands as execute: %s', (command) => {
    expect(classifyBashCommand(command)).toBe('execute');
  });

  it.each([
    'sort input.txt',
    'sort -r input.txt',
    'tree',
    'date -Iseconds',
    'date -d "yesterday"',
    'hostname',
    'hostname -f',
    'git reflog',
    'git branch',
    'git branch -a',
    'git status',
    'git -C . status',
    'git -c core.abbrev=40 log --oneline -5',
    'git diff',
    'git diff --stat HEAD~1',
    'git remote -v',
    'git remote show origin',
    'ls -la && cat README.md && grep -r todo src',
    'echo hello; pwd | wc -l',
    'timeout 5s tail -n 20 log.txt',
  ])('keeps genuinely read-only commands read: %s', (command) => {
    expect(classifyBashCommand(command)).toBe('read');
  });

  it('exposes isReadOnlySubcommand consistent with classification', () => {
    expect(isReadOnlySubcommand('git status')).toBe(true);
    expect(isReadOnlySubcommand('git reflog expire --all')).toBe(false);
    expect(isReadOnlySubcommand('sort -o out.txt in.txt')).toBe(false);
  });
});
