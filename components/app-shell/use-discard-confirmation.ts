'use client';

import { useCallback, useRef } from 'react';

/**
 * One discard confirmation per distinct set of editor edits. Switching
 * asks twice in the worst case (click time and commit time, for edits made
 * while the target session was loading); confirming the same edits twice
 * would double-prompt, so acceptance is remembered by field snapshot.
 */
export function useDiscardConfirmation() {
  const dirtyRef = useRef(false);
  const keyRef = useRef('');
  const confirmedKeyRef = useRef<string | null>(null);

  const syncEditor = useCallback(
    (editor: {
      dirty: boolean;
      title: string;
      model: string;
      providerId: string;
      mode: string;
      systemPrompt: string;
    }) => {
      dirtyRef.current = editor.dirty;
      keyRef.current = [
        editor.title,
        editor.model,
        editor.providerId,
        editor.mode,
        editor.systemPrompt,
      ].join('\u0000');
    },
    [],
  );

  const confirmLeave = useCallback(() => {
    if (!dirtyRef.current) return true;
    if (confirmedKeyRef.current === keyRef.current) return true;
    if (!window.confirm('Discard unsaved run settings?')) return false;
    confirmedKeyRef.current = keyRef.current;
    return true;
  }, []);

  return { confirmLeave, syncEditor };
}
