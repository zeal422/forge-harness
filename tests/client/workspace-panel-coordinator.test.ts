import { describe, expect, it } from 'vitest';
import {
  beginPanelRead,
  beginPanelTrustMutation,
  canApplyPanelTrust,
  createPanelCoordinator,
  isLatestPanelRead,
  pendingPanelTrustWorkspace,
  settlePanelTrustMutation,
} from '@/lib/client/workspace-panel-coordinator';

describe('workspace panel coordinator', () => {
  it('lets the latest read apply its trust', () => {
    const state = createPanelCoordinator();
    const token = beginPanelRead(state, 'session-a');
    expect(isLatestPanelRead(state, token)).toBe(true);
    expect(canApplyPanelTrust(state, token)).toBe(true);
  });

  it('supersedes earlier reads when a newer read begins', () => {
    const state = createPanelCoordinator();
    const first = beginPanelRead(state, 'session-a');
    const second = beginPanelRead(state, 'session-a');
    expect(isLatestPanelRead(state, first)).toBe(false);
    expect(canApplyPanelTrust(state, first)).toBe(false);
    expect(isLatestPanelRead(state, second)).toBe(true);
    expect(canApplyPanelTrust(state, second)).toBe(true);
  });

  it('blocks trust from a read started before a trust mutation', () => {
    const state = createPanelCoordinator();
    const token = beginPanelRead(state, 'session-a');
    beginPanelTrustMutation(state, 'session-a');
    // Still the latest read for tree purposes, but its trust is stale.
    expect(isLatestPanelRead(state, token)).toBe(true);
    expect(canApplyPanelTrust(state, token)).toBe(false);
  });

  it('ignores reads started while a mutation is pending, even after it settles', () => {
    const state = createPanelCoordinator();
    const mutationId = beginPanelTrustMutation(state, 'session-a');
    const duringPending = beginPanelRead(state, 'session-a');
    expect(canApplyPanelTrust(state, duringPending)).toBe(false);
    expect(settlePanelTrustMutation(state, 'session-a', mutationId)).toBe(true);
    // The settled POST value must survive this read landing afterwards.
    expect(isLatestPanelRead(state, duringPending)).toBe(true);
    expect(canApplyPanelTrust(state, duringPending)).toBe(false);
    // A fresh read after the mutation applies trust normally again.
    const after = beginPanelRead(state, 'session-a');
    expect(canApplyPanelTrust(state, after)).toBe(true);
  });

  it('preserves the successful POST over a stale read that lands after settling', () => {
    const state = createPanelCoordinator();
    const stale = beginPanelRead(state, 'session-a');
    const mutationId = beginPanelTrustMutation(state, 'session-a');
    expect(settlePanelTrustMutation(state, 'session-a', mutationId)).toBe(true);
    expect(canApplyPanelTrust(state, stale)).toBe(false);
    expect(settlePanelTrustMutation(state, 'session-a', mutationId)).toBe(false);
  });

  it('rejects settling a mutation that is not the pending one', () => {
    const state = createPanelCoordinator();
    const mutationId = beginPanelTrustMutation(state, 'session-a');
    expect(settlePanelTrustMutation(state, 'session-a', mutationId + 1)).toBe(false);
    expect(settlePanelTrustMutation(state, 'session-b', mutationId)).toBe(false);
    expect(settlePanelTrustMutation(state, 'session-a', mutationId)).toBe(true);
  });

  it('switching sessions invalidates reads and pending mutations from the old session', () => {
    const state = createPanelCoordinator();
    const oldRead = beginPanelRead(state, 'session-a');
    const oldMutation = beginPanelTrustMutation(state, 'session-a');
    const newRead = beginPanelRead(state, 'session-b');
    expect(isLatestPanelRead(state, oldRead)).toBe(false);
    expect(canApplyPanelTrust(state, oldRead)).toBe(false);
    expect(settlePanelTrustMutation(state, 'session-a', oldMutation)).toBe(false);
    expect(isLatestPanelRead(state, newRead)).toBe(true);
    expect(canApplyPanelTrust(state, newRead)).toBe(true);
  });

  it('keeps read ids monotonic across an A-B-A session round trip', () => {
    const state = createPanelCoordinator();
    const firstA = beginPanelRead(state, 'session-a');
    beginPanelRead(state, 'session-b');
    const secondA = beginPanelRead(state, 'session-a');
    expect(secondA.readId).toBeGreaterThan(firstA.readId);
    expect(isLatestPanelRead(state, firstA)).toBe(false);
    expect(canApplyPanelTrust(state, firstA)).toBe(false);
    expect(isLatestPanelRead(state, secondA)).toBe(true);
    expect(canApplyPanelTrust(state, secondA)).toBe(true);
  });

  it('records the pending mutation workspace and clears it on settle', () => {
    const state = createPanelCoordinator();
    expect(pendingPanelTrustWorkspace(state)).toBeNull();
    const mutationId = beginPanelTrustMutation(state, 'session-a', '/ws/a');
    expect(pendingPanelTrustWorkspace(state)).toBe('/ws/a');
    expect(settlePanelTrustMutation(state, 'session-a', mutationId)).toBe(true);
    expect(pendingPanelTrustWorkspace(state)).toBeNull();
    // A failed settle attempt leaves the recorded workspace untouched.
    const second = beginPanelTrustMutation(state, 'session-a', '/ws/b');
    expect(settlePanelTrustMutation(state, 'session-a', second + 1)).toBe(false);
    expect(pendingPanelTrustWorkspace(state)).toBe('/ws/b');
    // Session reset clears it with the pending mutation.
    beginPanelRead(state, 'session-b');
    expect(pendingPanelTrustWorkspace(state)).toBeNull();
  });

  it('a mutation begun for a new session invalidates its earlier reads', () => {
    const state = createPanelCoordinator();
    beginPanelRead(state, 'session-a');
    const token = beginPanelRead(state, 'session-b');
    beginPanelTrustMutation(state, 'session-b');
    expect(canApplyPanelTrust(state, token)).toBe(false);
  });
});
