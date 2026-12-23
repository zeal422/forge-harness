import { describe, expect, it } from 'vitest';
import {
  applyNoSessionDefaults,
  createNoSessionEdits,
  markNoSessionEdit,
} from '@/lib/client/no-session-composer';

function targets() {
  const calls = {
    provider: undefined as string | undefined,
    model: undefined as string | undefined,
    mode: undefined as string | undefined,
  };
  return {
    calls,
    targets: {
      setProviderId: (value: string) => {
        calls.provider = value;
      },
      setModel: (value: string) => {
        calls.model = value;
      },
      applyDefaultMode: (value: 'auto' | 'default' | 'plan') => {
        calls.mode = value;
      },
    },
  };
}

const defaults = {
  providerId: 'zai',
  model: 'glm-4-plus',
  permissionMode: 'plan' as const,
};

describe('no-session composer defaults', () => {
  it('applies saved defaults when nothing was explicitly edited', () => {
    const { calls, targets: t } = targets();
    applyNoSessionDefaults(createNoSessionEdits(), defaults, t, { activeSession: false });
    expect(calls).toEqual({ provider: 'zai', model: 'glm-4-plus', mode: 'plan' });
  });

  it('preserves an explicit provider and its model choice', () => {
    const edits = createNoSessionEdits();
    markNoSessionEdit(edits, 'provider');
    markNoSessionEdit(edits, 'model');
    const { calls, targets: t } = targets();
    applyNoSessionDefaults(edits, defaults, t, { activeSession: false });
    expect(calls).toEqual({ provider: undefined, model: undefined, mode: 'plan' });
  });

  it('preserves an explicit model choice and freezes its provider pair', () => {
    const edits = createNoSessionEdits();
    markNoSessionEdit(edits, 'model');
    const { calls, targets: t } = targets();
    applyNoSessionDefaults(
      edits,
      { providerId: 'anthropic', model: 'claude-sonnet-4-5', permissionMode: 'plan' },
      t,
      { activeSession: false },
    );
    expect(calls).toEqual({ provider: undefined, model: undefined, mode: 'plan' });
  });

  it('preserves an explicit provider choice and freezes its model pair', () => {
    const edits = createNoSessionEdits();
    markNoSessionEdit(edits, 'provider');
    const { calls, targets: t } = targets();
    applyNoSessionDefaults(
      edits,
      { providerId: 'zai', model: 'claude-sonnet-4-5', permissionMode: 'plan' },
      t,
      { activeSession: false },
    );
    expect(calls).toEqual({ provider: undefined, model: undefined, mode: 'plan' });
  });

  it('preserves an explicit mode choice', () => {
    const edits = createNoSessionEdits();
    markNoSessionEdit(edits, 'mode');
    const { calls, targets: t } = targets();
    applyNoSessionDefaults(edits, defaults, t, { activeSession: false });
    expect(calls).toEqual({ provider: 'zai', model: 'glm-4-plus', mode: undefined });
  });

  it('only updates the starting mode while a session is active', () => {
    const { calls, targets: t } = targets();
    applyNoSessionDefaults(createNoSessionEdits(), defaults, t, { activeSession: true });
    expect(calls).toEqual({ provider: undefined, model: undefined, mode: 'plan' });
  });

  it('skips mode updates when no permission mode default is present', () => {
    const { calls, targets: t } = targets();
    applyNoSessionDefaults(createNoSessionEdits(), { providerId: 'zai', model: 'glm-4-plus' }, t, {
      activeSession: false,
    });
    expect(calls).toEqual({ provider: 'zai', model: 'glm-4-plus', mode: undefined });
    const active = targets();
    applyNoSessionDefaults(
      createNoSessionEdits(),
      { providerId: 'zai', model: 'glm-4-plus' },
      active.targets,
      { activeSession: true },
    );
    expect(active.calls).toEqual({ provider: undefined, model: undefined, mode: undefined });
  });
});
