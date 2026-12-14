'use client';

import { useEffect, type ReactNode } from 'react';

export type MobilePanel = 'none' | 'sessions' | 'right';

export function MobileDrawers({
  mobilePanel,
  onClose,
  sidebar,
  rightPanel,
}: {
  mobilePanel: MobilePanel;
  onClose: () => void;
  sidebar: ReactNode;
  rightPanel: ReactNode;
}) {
  useEffect(() => {
    if (mobilePanel === 'none') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobilePanel, onClose]);

  return (
    <>
      {mobilePanel === 'sessions' ? (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <button
            type="button"
            aria-label="Close sessions"
            className="absolute inset-0 bg-black/60"
            onClick={onClose}
          />
          <div className="border-line bg-surface relative h-full w-[280px] max-w-[85%] border-r shadow-2xl">
            {sidebar}
          </div>
        </div>
      ) : null}
      {mobilePanel === 'right' ? (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <button
            type="button"
            aria-label="Close panel"
            className="absolute inset-0 bg-black/60"
            onClick={onClose}
          />
          <div className="border-line bg-surface relative ml-auto h-full w-[90%] max-w-[400px] border-l shadow-2xl">
            {rightPanel}
          </div>
        </div>
      ) : null}
    </>
  );
}
