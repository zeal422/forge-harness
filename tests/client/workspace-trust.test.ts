import { describe, expect, it, vi } from 'vitest';
import {
  getWorkspaceTrust,
  latestWorkspaceTrustChange,
  postWorkspaceTrust,
  publishWorkspaceTrustChange,
  subscribeWorkspaceTrustChanges,
  withWorkspaceTrustMutationLock,
  workspaceTrustSyncEpoch,
  type WorkspaceTrustFetcher,
} from '@/lib/client/workspace-trust';

describe('postWorkspaceTrust', () => {
  it('posts the session-scoped decision with the displayed workspace', async () => {
    const mock = vi.fn(async () => ({ trusted: false }));
    const fetcher = mock as unknown as WorkspaceTrustFetcher;
    await expect(postWorkspaceTrust('session-1', false, '/ws/a', fetcher)).resolves.toBe(false);
    expect(mock).toHaveBeenCalledWith('/api/workspace/trust', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'session-1', trusted: false, workspace: '/ws/a' }),
    });
  });

  it('propagates failures so the toggle can revalidate', async () => {
    const mock = vi.fn(async () => {
      throw new Error('Request failed with status 500');
    });
    const fetcher = mock as unknown as WorkspaceTrustFetcher;
    await expect(postWorkspaceTrust('session-1', true, '/ws/a', fetcher)).rejects.toThrow(
      'status 500',
    );
  });
});

describe('getWorkspaceTrust', () => {
  it('reads the authoritative trust and current workspace for the session', async () => {
    const mock = vi.fn(async () => ({ trusted: false, workspace: '/ws/current' }));
    const fetcher = mock as unknown as WorkspaceTrustFetcher;
    await expect(getWorkspaceTrust('session-1', fetcher)).resolves.toEqual({
      trusted: false,
      workspace: '/ws/current',
    });
    expect(mock).toHaveBeenCalledWith('/api/workspace/trust?sessionId=session-1');
  });
});

describe('workspace trust sync', () => {
  it('records the latest change per workspace with a monotonic epoch', () => {
    const workspace = '/ws/sync-latest';
    expect(latestWorkspaceTrustChange(workspace)).toBeNull();
    const epochBefore = workspaceTrustSyncEpoch();
    const first = publishWorkspaceTrustChange('session-1', workspace, false);
    expect(first.epoch).toBe(epochBefore + 1);
    expect(latestWorkspaceTrustChange(workspace)).toEqual({
      sessionId: 'session-1',
      workspace,
      trusted: false,
      epoch: first.epoch,
    });
    const second = publishWorkspaceTrustChange('session-2', workspace, true);
    expect(second.epoch).toBe(first.epoch + 1);
    expect(latestWorkspaceTrustChange(workspace)!.trusted).toBe(true);
    expect(workspaceTrustSyncEpoch()).toBe(second.epoch);
  });

  it('notifies subscribers until unsubscribed', () => {
    const workspace = '/ws/sync-subscribe';
    const seen: Array<boolean | null> = [];
    const unsubscribe = subscribeWorkspaceTrustChanges((change) => {
      if (change.workspace === workspace) seen.push(change.trusted);
    });
    publishWorkspaceTrustChange('session-1', workspace, false);
    publishWorkspaceTrustChange('session-1', '/ws/sync-other', true);
    unsubscribe();
    publishWorkspaceTrustChange('session-1', workspace, true);
    expect(seen).toEqual([false]);
  });

  it('keeps publishing to later listeners after one throws', () => {
    const workspace = '/ws/sync-throw';
    const seen: Array<boolean | null> = [];
    const unsubscribeBad = subscribeWorkspaceTrustChanges(() => {
      throw new Error('broken listener');
    });
    const unsubscribeGood = subscribeWorkspaceTrustChanges((change) => {
      if (change.workspace === workspace) seen.push(change.trusted);
    });
    publishWorkspaceTrustChange('session-1', workspace, false);
    unsubscribeBad();
    unsubscribeGood();
    expect(seen).toEqual([false]);
    expect(latestWorkspaceTrustChange(workspace)!.trusted).toBe(false);
  });

  it('records and broadcasts a null unknown outcome with a newer epoch', () => {
    const workspace = '/ws/sync-unknown';
    const seen: Array<boolean | null> = [];
    const unsubscribe = subscribeWorkspaceTrustChanges((change) => {
      if (change.workspace === workspace) seen.push(change.trusted);
    });
    const confirmed = publishWorkspaceTrustChange('session-1', workspace, true);
    const unknown = publishWorkspaceTrustChange('session-2', workspace, null);
    unsubscribe();
    expect(unknown.trusted).toBeNull();
    expect(unknown.epoch).toBe(confirmed.epoch + 1);
    expect(latestWorkspaceTrustChange(workspace)?.trusted).toBeNull();
    expect(seen).toEqual([true, null]);
  });

  describe('withWorkspaceTrustMutationLock', () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    it('serializes same-workspace tasks in call order regardless of duration', async () => {
      const order: string[] = [];
      const slow = deferred<string>();
      const first = withWorkspaceTrustMutationLock('/ws/lock-a', async () => {
        order.push('first:start');
        const value = await slow.promise;
        order.push('first:end');
        return value;
      });
      const second = withWorkspaceTrustMutationLock('/ws/lock-a', async () => {
        order.push('second:start');
        return 'fast';
      });
      await flush();
      expect(order).toEqual(['first:start']);
      slow.resolve('slow');
      await expect(first).resolves.toBe('slow');
      await expect(second).resolves.toBe('fast');
      expect(order).toEqual(['first:start', 'first:end', 'second:start']);
    });

    it('lets different workspaces overlap', async () => {
      const order: string[] = [];
      const gate = deferred<void>();
      const a = withWorkspaceTrustMutationLock('/ws/lock-b1', async () => {
        order.push('a:start');
        await gate.promise;
        order.push('a:end');
      });
      const b = withWorkspaceTrustMutationLock('/ws/lock-b2', async () => {
        order.push('b:start');
        order.push('b:end');
      });
      await flush();
      expect(order).toContain('b:end');
      gate.resolve(undefined);
      await Promise.all([a, b]);
      expect(order).toEqual(['a:start', 'b:start', 'b:end', 'a:end']);
    });

    it('releases the lock after a failed task', async () => {
      const failing = withWorkspaceTrustMutationLock('/ws/lock-c', async () => {
        throw new Error('boom');
      });
      await expect(failing).rejects.toThrow('boom');
      const next = withWorkspaceTrustMutationLock('/ws/lock-c', async () => 'recovered');
      await expect(next).resolves.toBe('recovered');
    });

    it('publishes concurrent same-workspace mutations in lock order, latest wins', async () => {
      const workspace = '/ws/lock-d';
      const gate = deferred<void>();
      const first = withWorkspaceTrustMutationLock(workspace, async () => {
        await gate.promise;
        publishWorkspaceTrustChange('session-1', workspace, false);
      });
      const second = withWorkspaceTrustMutationLock(workspace, async () => {
        publishWorkspaceTrustChange('session-2', workspace, true);
      });
      await flush();
      gate.resolve(undefined);
      await Promise.all([first, second]);
      expect(latestWorkspaceTrustChange(workspace)!.trusted).toBe(true);
      expect(latestWorkspaceTrustChange(workspace)!.sessionId).toBe('session-2');
    });

    async function flush(): Promise<void> {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
});
