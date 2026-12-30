'use client';

import { useCallback, type Dispatch, type SetStateAction } from 'react';
import type { MobilePanel } from './mobile-drawers';

/**
 * Stable callbacks for the memoized shell regions (Sidebar, RightPanel,
 * AppFrame header). Inline lambdas in AppShell would defeat their memo
 * bailouts on every keystroke in the composer.
 */
export function useShellCallbacks({
  openSettings,
  setMobilePanel,
  setRightOpen,
}: {
  openSettings: (section: 'providers', trigger?: HTMLElement) => void;
  setMobilePanel: Dispatch<SetStateAction<MobilePanel>>;
  setRightOpen: Dispatch<SetStateAction<boolean>>;
}) {
  const onOpenSettings = useCallback(
    (trigger: HTMLElement) => openSettings('providers', trigger),
    [openSettings],
  );
  const closeMobilePanel = useCallback(() => setMobilePanel('none'), [setMobilePanel]);
  const onOpenSessions = useCallback(() => setMobilePanel('sessions'), [setMobilePanel]);
  const onOpenMobileRight = useCallback(() => setMobilePanel('right'), [setMobilePanel]);
  const onToggleRight = useCallback(() => setRightOpen((value) => !value), [setRightOpen]);
  return { onOpenSettings, closeMobilePanel, onOpenSessions, onOpenMobileRight, onToggleRight };
}
