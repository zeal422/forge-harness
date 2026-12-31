'use client';

import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { MobilePanel } from './mobile-drawers';
import type { ComposerImage } from '../composer-images';
import type { SessionSummary } from '@/lib/types';
import { sessionDeleteCopy } from '@/lib/client/workspace-delete';
import { ConfirmDialog } from '../ui/confirm-dialog';

/**
 * Sidebar session actions: drawer-aware select/delete wrappers and the
 * creation wrapper that adopts creation-window draft changes into the
 * created session. Split out of the shell so each file stays in budget.
 */
export function useSessionHandlers({
  selectSession,
  deleteFlow,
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
  deleteFlow: {
    deleteSession: (id: string) => Promise<boolean>;
    replaceAfterRemoval: (removedIds: ReadonlySet<string>) => Promise<void>;
  };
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
  const { deleteSession, replaceAfterRemoval } = deleteFlow;
  const handleSelectSession = useCallback(
    (id: string) => {
      if (selectSession(id)) setMobilePanel('none');
    },
    [selectSession, setMobilePanel],
  );

  const purgeDeletedSessionState = useCallback(
    (id: string) => {
      purgeScope(id);
      purgeRestoreRef.current?.(id);
      purgeDeferredVerdicts(id);
      setDrafts((previous) => {
        if (!(id in previous)) return previous;
        const next = { ...previous };
        delete next[id];
        return next;
      });
    },
    [purgeDeferredVerdicts, purgeRestoreRef, purgeScope, setDrafts],
  );

  const deleteInFlightRef = useRef(false);

  // Post-purge continuation shared with project purge: purge every
  // removed session's local state, then run the replacement branch.
  // Callers tombstone the ids before invoking this.
  const handleSessionsRemoved = useCallback(
    async (removedIds: Iterable<string>) => {
      const removed = new Set(removedIds);
      for (const id of removed) purgeDeletedSessionState(id);
      await replaceAfterRemoval(removed);
    },
    [purgeDeletedSessionState, replaceAfterRemoval],
  );

  const [pendingDelete, setPendingDelete] = useState<{
    session: SessionSummary;
    workspaceProtected: boolean;
  } | null>(null);

  const requestDeleteSession = useCallback(
    (session: SessionSummary, workspaceProtected: boolean) => {
      if (deleteInFlightRef.current) return;
      setPendingDelete({ session, workspaceProtected });
    },
    [],
  );

  const confirmPendingDelete = useCallback(() => {
    const pending = pendingDelete;
    setPendingDelete(null);
    if (!pending || deleteInFlightRef.current) return;
    deleteInFlightRef.current = true;
    void deleteSession(pending.session.id)
      .then((deleted) => {
        if (deleted) purgeDeletedSessionState(pending.session.id);
      })
      .finally(() => {
        deleteInFlightRef.current = false;
      });
  }, [deleteSession, pendingDelete, purgeDeletedSessionState]);

  const cancelPendingDelete = useCallback(() => setPendingDelete(null), []);

  const deleteCopy = pendingDelete
    ? sessionDeleteCopy(pendingDelete.session.title, pendingDelete.workspaceProtected)
    : null;
  const sessionDeleteDialog = (
    <ConfirmDialog
      open={pendingDelete !== null}
      title={deleteCopy?.title ?? ''}
      description={deleteCopy?.description ?? ''}
      emphasis="cannot be undone"
      confirmLabel="Delete session"
      destructive
      onConfirm={confirmPendingDelete}
      onCancel={cancelPendingDelete}
    />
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

  return {
    handleSelectSession,
    handleNewSession,
    deleteUi: { requestDeleteSession, handleSessionsRemoved, sessionDeleteDialog },
  };
}
