import { describe, expect, it } from 'vitest';
import { hasOpenAlertDialog, registerAlertDialog } from '@/lib/client/modal-layer';

describe('modal layer counter', () => {
  it('starts closed and tracks nested registrations', () => {
    expect(hasOpenAlertDialog()).toBe(false);
    const first = registerAlertDialog();
    expect(hasOpenAlertDialog()).toBe(true);
    const second = registerAlertDialog();
    first();
    // One dialog is still open.
    expect(hasOpenAlertDialog()).toBe(true);
    second();
    expect(hasOpenAlertDialog()).toBe(false);
  });

  it('unregister is idempotent and never goes negative', () => {
    const unregister = registerAlertDialog();
    unregister();
    unregister();
    expect(hasOpenAlertDialog()).toBe(false);
    const again = registerAlertDialog();
    expect(hasOpenAlertDialog()).toBe(true);
    again();
    expect(hasOpenAlertDialog()).toBe(false);
  });
});
