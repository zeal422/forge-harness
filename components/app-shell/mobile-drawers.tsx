'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';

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
  const drawerRef = useRef<HTMLDivElement>(null);
  // Held in a ref so AppShell rerenders (streaming, polling, toasts) do not
  // churn this effect and steal focus back to the first drawer button.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // Crossing to desktop hides both drawers (lg:hidden) while the aside
  // takes over; reset the panel state so the right panel is not stranded
  // in a hidden drawer after a resize.
  const lgUp = useLgUp();
  useEffect(() => {
    if (lgUp && mobilePanel !== 'none') onCloseRef.current();
  }, [lgUp, mobilePanel]);

  useEffect(() => {
    if (mobilePanel === 'none') return;
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const drawer = drawerRef.current;
    (drawer?.querySelector<HTMLElement>('button:not([disabled])') ?? drawer)?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // An open listbox inside the drawer owns the first Escape: its own
        // handler closes it, and the next Escape reaches this branch.
        if (drawer?.querySelector('[role="listbox"]')) return;
        onCloseRef.current();
        return;
      }
      if (event.key === 'Tab' && drawer) {
        const focusables = Array.from(
          drawer.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((element) => element.getClientRects().length > 0);
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (
          event.shiftKey &&
          (document.activeElement === first || document.activeElement === drawer)
        ) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      previouslyFocused?.focus();
    };
  }, [mobilePanel]);

  return (
    <>
      {mobilePanel === 'sessions' ? (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div aria-hidden="true" className="absolute inset-0 bg-black/60" onClick={onClose} />
          <div
            ref={drawerRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label="Sessions"
            className="border-line bg-surface relative h-full w-[280px] max-w-[85%] border-r shadow-2xl outline-none"
          >
            <button
              type="button"
              aria-label="Close drawer"
              onClick={onClose}
              className="text-muted-2 hover:bg-surface-3 hover:text-fg bg-surface absolute top-2 right-2 z-10 rounded p-1.5 shadow"
            >
              <X className="h-4 w-4" />
            </button>
            {sidebar}
          </div>
        </div>
      ) : null}
      {mobilePanel === 'right' ? (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div aria-hidden="true" className="absolute inset-0 bg-black/60" onClick={onClose} />
          <div
            ref={drawerRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label="Session details"
            className="border-line bg-surface relative ml-auto h-full w-[90%] max-w-[400px] border-l shadow-2xl outline-none"
          >
            {rightPanel}
          </div>
        </div>
      ) : null}
    </>
  );
}

/**
 * Tracks the lg breakpoint the CSS uses for the desktop side panels, so
 * fetch gating follows the same visibility rules as the layout classes.
 */
export function useLgUp(): boolean {
  const [lgUp, setLgUp] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches,
  );
  useEffect(() => {
    const query = window.matchMedia('(min-width: 1024px)');
    const sync = () => setLgUp(query.matches);
    sync();
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);
  return lgUp;
}
