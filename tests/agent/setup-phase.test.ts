import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runSetupPhase } from '@/lib/agent/setup-phase';
import type { AgentEvent } from '@/lib/agent/types';

describe('runSetupPhase secret freshness', () => {
  it('masks a secret added while a setup command runs', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-setup-'));
    const secret = 'CUSTOMSETUPSECRET123';
    let current: string[] = [];
    const events: AgentEvent[] = [];
    try {
      const timer = setTimeout(() => {
        current = [secret];
      }, 100);
      await runSetupPhase(
        [`sleep 0.3; printf ${secret}`],
        workspace,
        workspace,
        new AbortController().signal,
        (event) => events.push(event),
        () => current,
      );
      clearTimeout(timer);
      const messages = events.flatMap((event) =>
        event.type === 'subagent_log' ? [event.message] : [],
      );
      // The summary emitted after the command masks the late secret; the
      // pre-run echo was emitted before the secret existed.
      expect(messages.at(-1)).not.toContain(secret);
      expect(messages.at(-1)).toContain('[redacted]');
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe('runSetupPhase workspace assertion', () => {
  it('rejects before the second command when the assert throws', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-setup-assert-'));
    let calls = 0;
    try {
      await expect(
        runSetupPhase(
          ['printf one > one.txt', 'printf two > two.txt'],
          workspace,
          workspace,
          new AbortController().signal,
          () => undefined,
          [],
          () => {
            calls += 1;
            // Call 1 is the phase check; runBash rechecks twice more (after
            // validation and before spawn), so call 4 is command two's check.
            if (calls === 4) throw new Error('Workspace path changed during the run');
          },
        ),
      ).rejects.toThrow('Workspace path changed');
      expect(calls).toBe(4);
      expect(fs.existsSync(path.join(workspace, 'one.txt'))).toBe(true);
      expect(fs.existsSync(path.join(workspace, 'two.txt'))).toBe(false);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('rejects fatally when the guard throws inside runBash before spawn', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-setup-fatal-'));
    const events: AgentEvent[] = [];
    let calls = 0;
    try {
      await expect(
        runSetupPhase(
          ['printf ran > ran.txt'],
          workspace,
          workspace,
          new AbortController().signal,
          (event) => events.push(event),
          [],
          () => {
            calls += 1;
            // Call 1 (phase) passes; runBash's own checks throw from here on.
            if (calls >= 2) throw new Error('Workspace path changed during the run');
          },
        ),
      ).rejects.toThrow('Workspace path changed');
      expect(fs.existsSync(path.join(workspace, 'ran.txt'))).toBe(false);
      const messages = events.flatMap((event) =>
        event.type === 'subagent_log' ? [event.message] : [],
      );
      expect(messages.some((message) => message.includes('the run continues'))).toBe(false);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('still reports and continues after an ordinary command failure', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-setup-continue-'));
    const events: AgentEvent[] = [];
    try {
      await runSetupPhase(
        ['rm -rf /', 'printf two > two.txt'],
        workspace,
        workspace,
        new AbortController().signal,
        (event) => events.push(event),
        [],
      );
      const messages = events.flatMap((event) =>
        event.type === 'subagent_log' ? [event.message] : [],
      );
      expect(messages.some((message) => message.includes('the run continues'))).toBe(true);
      expect(fs.existsSync(path.join(workspace, 'two.txt'))).toBe(true);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe('runSetupPhase throwing getter', () => {
  it('masks later setup output with the retained union when the getter throws', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-setup-throw-'));
    const secret = 'setupunionsecret999';
    const events: AgentEvent[] = [];
    let resolutions = 0;
    try {
      await runSetupPhase(
        [`printf ${secret}`],
        workspace,
        workspace,
        new AbortController().signal,
        (event) => events.push(event),
        () => {
          resolutions += 1;
          if (resolutions === 1) return [secret];
          throw new Error('getter down');
        },
      );
      const messages = events.flatMap((event) =>
        event.type === 'subagent_log' ? [event.message] : [],
      );
      expect(messages.length).toBeGreaterThan(0);
      for (const message of messages) expect(message).not.toContain(secret);
      expect(messages.at(-1)).toContain('[redacted]');
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe('runSetupPhase abort handling', () => {
  it('runs nothing when the signal is already aborted', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-setup-'));
    const events: AgentEvent[] = [];
    try {
      const controller = new AbortController();
      controller.abort();
      await runSetupPhase(
        ['printf ran > ran.txt'],
        workspace,
        workspace,
        controller.signal,
        (event) => events.push(event),
        [],
      );
      expect(events).toEqual([]);
      expect(fs.existsSync(path.join(workspace, 'ran.txt'))).toBe(false);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe('runSetupPhase secret resolution guards', () => {
  it('tolerates a throwing secrets getter', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-setup-'));
    const events: AgentEvent[] = [];
    try {
      await runSetupPhase(
        ['printf hello > hello.txt'],
        workspace,
        workspace,
        new AbortController().signal,
        (event) => events.push(event),
        () => {
          throw new Error('getter boom');
        },
      );
      const messages = events.flatMap((event) =>
        event.type === 'subagent_log' ? [event.message] : [],
      );
      expect(messages.join('\n')).toContain('hello');
      expect(fs.existsSync(path.join(workspace, 'hello.txt'))).toBe(true);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('accepts a plain array and filters non-string entries', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-setup-'));
    const events: AgentEvent[] = [];
    try {
      await runSetupPhase(
        ['printf plain-array-secret-value > secret.txt'],
        workspace,
        workspace,
        new AbortController().signal,
        (event) => events.push(event),
        ['plain-array-secret-value', 42 as never],
      );
      const messages = events.flatMap((event) =>
        event.type === 'subagent_log' ? [event.message] : [],
      );
      expect(messages.at(-1)).not.toContain('plain-array-secret-value');
      expect(messages.at(-1)).toContain('[redacted]');
      expect(fs.existsSync(path.join(workspace, 'secret.txt'))).toBe(true);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('ignores a non-array secrets value', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-setup-'));
    const events: AgentEvent[] = [];
    try {
      await runSetupPhase(
        ['printf hello > ran.txt'],
        workspace,
        workspace,
        new AbortController().signal,
        (event) => events.push(event),
        { not: 'an array' } as never,
      );
      expect(events.length).toBeGreaterThan(0);
      // The command must actually run, not just emit a diagnostic.
      expect(fs.readFileSync(path.join(workspace, 'ran.txt'), 'utf8')).toBe('hello');
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
