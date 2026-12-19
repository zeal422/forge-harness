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
