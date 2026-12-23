'use client';

import { useEffect } from 'react';

/** Cmd/Ctrl+K creates a new session unless typing or Settings is open. */
export function useNewSessionShortcut({
  handleNewSession,
  showProviders,
}: {
  handleNewSession: () => void;
  showProviders: boolean;
}) {
  // showProviders now means any blocking overlay (Settings window or the
  // project picker) is open; the name stays short for the shell call site.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        const target = event.target as HTMLElement | null;
        const typing =
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target?.isContentEditable;
        if (typing || showProviders) return;
        event.preventDefault();
        void handleNewSession();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleNewSession, showProviders]);
}
