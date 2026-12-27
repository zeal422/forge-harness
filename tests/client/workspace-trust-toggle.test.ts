import { beforeEach, describe, expect, it, vi } from 'vitest';

// The node test environment has no DOM renderer, so the component runs
// against a minimal fake React with slot-based hook storage, mirroring
// tests/client/use-workspace-panel.test.ts. The workspace-trust client is
// mocked so lock/POST calls are countable without network.
const fake = vi.hoisted(() => ({
  states: [] as unknown[],
  setters: [] as Array<(value: unknown) => void>,
  refs: [] as Array<{ current: unknown }>,
  cursor: 0,
  lockCalls: 0,
  postCalls: 0,
  getCalls: 0,
  postThrows: false,
  getThrows: false,
  order: [] as string[],
  published: [] as Array<{ sessionId: string; workspace: string; trusted: boolean | null }>,
}));

vi.mock('react', () => ({
  useState: (init: unknown) => {
    const slot = fake.cursor++;
    if (!(slot in fake.states)) {
      fake.states[slot] = typeof init === 'function' ? (init as () => unknown)() : init;
      fake.setters[slot] = (value: unknown) => {
        fake.states[slot] =
          typeof value === 'function'
            ? (value as (previous: unknown) => unknown)(fake.states[slot])
            : value;
      };
    }
    return [fake.states[slot], fake.setters[slot]];
  },
  useRef: (init: unknown) => {
    const slot = fake.cursor++;
    if (!(slot in fake.refs)) fake.refs[slot] = { current: init };
    return fake.refs[slot];
  },
  useEffect: () => {
    fake.cursor++;
  },
}));

vi.mock('@/lib/client/workspace-trust', () => ({
  getWorkspaceTrust: async () => {
    fake.getCalls += 1;
    if (fake.getThrows) throw new Error('get failed');
    return { workspace: '/ws/a', trusted: true };
  },
  postWorkspaceTrust: async () => {
    fake.postCalls += 1;
    if (fake.postThrows) throw new Error('post failed');
    return false;
  },
  publishWorkspaceTrustChange: (sessionId: string, workspace: string, trusted: boolean | null) => {
    fake.order.push('publish');
    fake.published.push({ sessionId, workspace, trusted });
  },
  withWorkspaceTrustMutationLock: async (_workspace: string, run: () => Promise<void>) => {
    fake.lockCalls += 1;
    await run();
  },
}));

import { WorkspaceTrustToggle } from '@/components/workspace-trust-toggle';

interface ToggleProps {
  onClick: () => void;
  disabled: boolean;
}

function renderToggle(props: {
  trusted: boolean | null;
  workspace: string | null;
  onTrustStart: (sessionId: string, workspace: string | null, optimisticTrusted: boolean) => number;
  onTrustSettled: (sessionId: string, mutationId: number, trusted: boolean | null) => void;
}): ToggleProps {
  fake.cursor = 0;
  const element = WorkspaceTrustToggle({
    sessionId: 'session-1',
    trusted: props.trusted,
    workspace: props.workspace,
    onTrustStart: props.onTrustStart,
    onTrustSettled: props.onTrustSettled,
  }) as unknown as { props: ToggleProps };
  return element.props;
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  fake.states = [];
  fake.setters = [];
  fake.refs = [];
  fake.cursor = 0;
  fake.lockCalls = 0;
  fake.postCalls = 0;
  fake.getCalls = 0;
  fake.postThrows = false;
  fake.getThrows = false;
  fake.order = [];
  fake.published = [];
});

describe('WorkspaceTrustToggle stale start guard', () => {
  it('does nothing when onTrustStart returns 0 for a stale session', async () => {
    const settled: Array<{ sessionId: string; mutationId: number; trusted: boolean | null }> = [];
    const props = renderToggle({
      trusted: true,
      workspace: '/ws/a',
      onTrustStart: () => 0,
      onTrustSettled: (sessionId, mutationId, trusted) => {
        settled.push({ sessionId, mutationId, trusted });
      },
    });
    expect(props.disabled).toBe(false);
    props.onClick();
    await flush();

    // No lock, POST, recovery read, or settle for the stale session.
    expect(fake.lockCalls).toBe(0);
    expect(fake.postCalls).toBe(0);
    expect(fake.getCalls).toBe(0);
    expect(settled).toEqual([]);
    // No pending state sticks: the toggle is enabled again on re-render.
    expect(
      renderToggle({
        trusted: true,
        workspace: '/ws/a',
        onTrustStart: () => 0,
        onTrustSettled: () => undefined,
      }).disabled,
    ).toBe(false);
  });

  it('posts and settles normally when the start is accepted', async () => {
    const settled: Array<{ sessionId: string; mutationId: number; trusted: boolean | null }> = [];
    const props = renderToggle({
      trusted: true,
      workspace: '/ws/a',
      onTrustStart: () => 7,
      onTrustSettled: (sessionId, mutationId, trusted) => {
        settled.push({ sessionId, mutationId, trusted });
      },
    });
    props.onClick();
    await flush();

    expect(fake.lockCalls).toBe(1);
    expect(fake.postCalls).toBe(1);
    expect(fake.published).toEqual([
      { sessionId: 'session-1', workspace: '/ws/a', trusted: false },
    ]);
    expect(settled).toEqual([{ sessionId: 'session-1', mutationId: 7, trusted: false }]);
  });

  it('publishes unknown before settling when POST and recovery both fail', async () => {
    fake.postThrows = true;
    fake.getThrows = true;
    const settled: Array<{ sessionId: string; mutationId: number; trusted: boolean | null }> = [];
    const props = renderToggle({
      trusted: true,
      workspace: '/ws/a',
      onTrustStart: () => 7,
      onTrustSettled: (sessionId, mutationId, trusted) => {
        fake.order.push('settle');
        settled.push({ sessionId, mutationId, trusted });
      },
    });
    props.onClick();
    await flush();

    expect(fake.postCalls).toBe(1);
    expect(fake.getCalls).toBe(1);
    expect(fake.published).toEqual([{ sessionId: 'session-1', workspace: '/ws/a', trusted: null }]);
    expect(fake.order).toEqual(['publish', 'settle']);
    expect(settled).toEqual([{ sessionId: 'session-1', mutationId: 7, trusted: null }]);
  });
});
