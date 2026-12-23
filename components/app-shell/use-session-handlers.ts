'use client';

import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { MobilePanel } from './mobile-drawers';
import type { ComposerImage } from '../composer-images';

/**
 * Sidebar session actions: drawer-aware select/delete wrappers and the
 * creation wrapper that adopts creation-window draft changes into the
 * created session. Split out of the shell so each file stays in budget.
 */
export function useSessionHandlers({
  selectSession,
  deleteSession,
  newSession,
  purgeScope,
  purgeRestoreRef,
  purgeDeferredVerdicts,
  adoptCreatedScope,
  draftKey,
  drafts,
  scopedImages,
  setDrafts,
  setMobilePanel,
  creatingSessionRef,
}: {
  selectSession: (id: string) => boolean;
  deleteSession: (id: string) => Promise<boolean>;
  newSession: (projectId?: string | null) => Promise<string | null>;
  purgeScope: (id: string) => void;
  purgeRestoreRef: MutableRefObject<((sessionId: string) => void) | null>;
  purgeDeferredVerdicts: (id: string) => void;
  adoptCreatedScope: (
    fromScope: string,
    toScope: string,
    textBefore: string,
    imagesBefore: ComposerImage[],
  ) => void;
  draftKey: string;
  drafts: Record<string, string>;
  scopedImages: ComposerImage[];
  setDrafts: (
    updater:
      Record<string, string> | ((previous: Record<string, string>) => Record<string, string>),
  ) => void;
  setMobilePanel: Dispatch<SetStateAction<MobilePanel>>;
  creatingSessionRef: MutableRefObject<boolean>;
}) {
  const handleSelectSession = useCallback(
    (id: string) => {
      if (selectSession(id)) setMobilePanel('none');
    },
    [selectSession, setMobilePanel],
  );

  const handleDeleteSession = useCallback(
    (id: string) => {
      void deleteSession(id).then((deleted) => {
        if (!deleted) return;
        purgeScope(id);
        purgeRestoreRef.current?.(id);
        purgeDeferredVerdicts(id);
        setDrafts((previous) => {
          if (!(id in previous)) return previous;
          const next = { ...previous };
          delete next[id];
          return next;
        });
      });
    },
    [deleteSession, purgeDeferredVerdicts, purgeRestoreRef, purgeScope, setDrafts],
  );

  const handleNewSession = useCallback(
    async (projectId?: string | null) => {
      if (creatingSessionRef.current) return;
      creatingSessionRef.current = true;
      // Snapshot entry references, not name+data keys: an identical file
      // added during the window is a new entry and must adopt even though
      // its key was already present, and a removed-then-reattached file is
      // likewise a new entry net of the old one's removal.
      const imagesBefore = [...scopedImages];
      try {
        const createdId = await newSession(projectId);
        if (createdId) {
          setMobilePanel('none');
          if (draftKey !== 'new')
            adoptCreatedScope(draftKey, createdId, drafts[draftKey] ?? '', imagesBefore);
        }
      } finally {
        creatingSessionRef.current = false;
      }
    },
    [
      adoptCreatedScope,
      creatingSessionRef,
      draftKey,
      drafts,
      newSession,
      scopedImages,
      setMobilePanel,
    ],
  );

  return { handleSelectSession, handleDeleteSession, handleNewSession };
}
