'use client';

import { useEffect } from 'react';

/** Cmd/Ctrl+K creates a new session unless typing or the providers modal is open. */
export function useNewSessionShortcut({
  handleNewSession,
  showProviders,
}: {
  handleNewSession: () => void;
  showProviders: boolean;
}) {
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
