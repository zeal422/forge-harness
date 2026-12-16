'use client';

import { useCallback, useRef } from 'react';

/**
 * One discard confirmation per distinct set of editor edits in one
 * session. Switching can ask twice in the worst case (click time and
 * commit time, for edits made while the target session was loading);
 * confirming the same edits twice would double-prompt, so acceptance is
 * remembered by session-plus-fields snapshot until the owning flow
 * resets it: on commit, on load failure, or when the editor moves to a
 * different session or becomes clean.
 */
export function useDiscardConfirmation() {
  const dirtyRef = useRef(false);
  const keyRef = useRef('');
  const confirmedKeyRef = useRef<string | null>(null);
  const lastSessionIdRef = useRef<string | null>(null);

  const syncEditor = useCallback(
    (
      editor: {
        dirty: boolean;
        title: string;
        model: string;
        providerId: string;
        mode: string;
        systemPrompt: string;
      },
      sessionId: string | null,
    ) => {
      if (lastSessionIdRef.current !== sessionId) {
        lastSessionIdRef.current = sessionId;
        confirmedKeyRef.current = null;
      }
      dirtyRef.current = editor.dirty;
      if (!editor.dirty) confirmedKeyRef.current = null;
      keyRef.current = [
        sessionId ?? '',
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

  const resetConfirmation = useCallback(() => {
    confirmedKeyRef.current = null;
  }, []);

  return { confirmLeave, syncEditor, resetConfirmation };
}
