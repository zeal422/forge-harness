import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('@/lib/agent/session-runner', () => ({
  isSessionRunning: vi.fn(),
  isWorkspaceRunning: vi.fn(() => false),
}));

import { POST as rewindSession } from '@/app/api/sessions/[id]/rewind/route';
import { getStore, resetStoreForTests } from '@/lib/db';
import { getWorkspacePath } from '@/lib/workspace';
import { isSessionRunning } from '@/lib/agent/session-runner';

const isRunningMock = vi.mocked(isSessionRunning);

let workspacesRoot: string;
let previousWorkspaces: string | undefined;

beforeEach(() => {
  resetStoreForTests();
  isRunningMock.mockReset();
  workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-rewind-mixed-'));
  previousWorkspaces = process.env.HARNESS_WORKSPACES;
  process.env.HARNESS_WORKSPACES = workspacesRoot;
});

afterEach(() => {
  resetStoreForTests();
  if (previousWorkspaces === undefined) delete process.env.HARNESS_WORKSPACES;
  else process.env.HARNESS_WORKSPACES = previousWorkspaces;
  fs.rmSync(workspacesRoot, { recursive: true, force: true });
});

describe('rewind both-mode mixed state', () => {
  it('restores files then refuses the conversation cut with the accurate 409 message', async () => {
    const store = getStore();
    const session = store.createSession();
    const anchor = store.appendMessage(session.id, 'user', 'before');
    const later = store.appendMessage(session.id, 'assistant', 'after');
    store.addSnapshot({
      sessionId: session.id,
      messageId: later.id,
      files: [{ path: 'a.txt', existed: true, content: 'captured a' }],
    });
    const workspace = getWorkspacePath(session.id);
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'changed a');

    // First guard passes; a run starts during the (synchronous) restore
    // window before the conversation cut, so only the cut is refused.
    isRunningMock.mockReturnValueOnce(false).mockReturnValueOnce(true);

    const res = await rewindSession(
      new Request(`http://localhost/api/sessions/${session.id}/rewind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageId: anchor.id, mode: 'both' }),
      }),
      { params: Promise.resolve({ id: session.id }) },
    );

    expect(res.status).toBe(409);
    expect(await res.text()).toContain(
      'files may already have been restored, but the conversation was not changed',
    );
    // Files were restored before the refusal; the transcript was not cut.
    expect(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8')).toBe('captured a');
    expect(
      getStore()
        .getSession(session.id)!
        .messages.map((m) => m.id),
    ).toEqual([anchor.id, later.id]);
  });
});
