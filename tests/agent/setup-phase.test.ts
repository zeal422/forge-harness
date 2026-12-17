import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runSetupPhase } from '@/lib/agent/setup-phase';
import type { AgentEvent } from '@/lib/agent/types';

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
