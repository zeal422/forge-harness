'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { ComposerImage } from '../composer';
import { fitsImageBudget, MAX_MESSAGE_BODY_BYTES } from '@/lib/agent/images';
import { MAX_IMAGES } from '../composer-images';

/**
 * Composer attachments scoped per session, like text drafts: switching
 * sessions shows that session's attachments, never another session's.
 * Also owns the cross-session restore path: a failed send's payload whose
 * verdict lands after a switch is written back into its own scope here.
 */
export function useScopedImages(
  scope: string,
  setDrafts: Dispatch<SetStateAction<Record<string, string>>>,
  messageBodyLimitBytes?: number,
  deletedIdsRef?: MutableRefObject<Set<string>>,
) {
  const [byScope, setByScope] = useState<Record<string, ComposerImage[]>>({});
  const images = useMemo(() => byScope[scope] ?? [], [byScope, scope]);
  // Ref mirror updated synchronously by every scoped write, so merges
  // compute against the latest attachments instead of a render snapshot
  // (and report omissions without side effects inside an updater).
  const byScopeRef = useRef(byScope);
  useEffect(() => {
    byScopeRef.current = byScope;
  }, [byScope]);
  const setImagesForScope = useCallback(
    (targetScope: string, value: SetStateAction<ComposerImage[]>) => {
      const previousImages = byScopeRef.current[targetScope] ?? [];
      const nextImages =
        typeof value === 'function'
          ? (value as (previousImages: ComposerImage[]) => ComposerImage[])(previousImages)
          : value;
      byScopeRef.current = { ...byScopeRef.current, [targetScope]: nextImages };
      setByScope((previous) => ({ ...previous, [targetScope]: nextImages }));
    },
    [],
  );
  const setImages = useCallback<Dispatch<SetStateAction<ComposerImage[]>>>(
    (value) => setImagesForScope(scope, value),
    [scope, setImagesForScope],
  );
  const [warningsByScope, setWarningsByScope] = useState<Record<string, string>>({});
  const clearScopeWarning = useCallback(() => {
    setWarningsByScope((previous) => {
      if (!previous[scope]) return previous;
      const next = { ...previous };
      delete next[scope];
      return next;
    });
  }, [scope]);
  const purgeScope = useCallback((targetId: string) => {
    const nextRef = { ...byScopeRef.current };
    delete nextRef[targetId];
    byScopeRef.current = nextRef;
    setByScope((previous) => {
      if (!(targetId in previous)) return previous;
      const next = { ...previous };
      delete next[targetId];
      return next;
    });
    setWarningsByScope((previous) => {
      if (!(targetId in previous)) return previous;
      const next = { ...previous };
      delete next[targetId];
      return next;
    });
  }, []);
  const restoreToSessionScope = useCallback(
    (targetId: string, content: string, restoredImages: ComposerImage[]) => {
      if (deletedIdsRef?.current.has(targetId)) return restoredImages.length;
      setDrafts((previous) => ({
        ...previous,
        // Image-only payloads carry no text: never leave blank lines or
        // erase a draft typed in that scope after the send.
        [targetId]: !content
          ? (previous[targetId] ?? '')
          : previous[targetId]
            ? `${previous[targetId]}\n\n${content}`
            : content,
      }));
      // Same cumulative budget as local attachment adds: count and bytes
      // both gate the merge, computed against the target scope snapshot.
      const current = byScopeRef.current[targetId] ?? [];
      const kept: ComposerImage[] = [];
      for (const image of restoredImages) {
        if (current.length + kept.length >= MAX_IMAGES) break;
        if (
          messageBodyLimitBytes !== undefined &&
          messageBodyLimitBytes < MAX_MESSAGE_BODY_BYTES &&
          !fitsImageBudget([...current, ...kept, image], messageBodyLimitBytes)
        ) {
          break;
        }
        kept.push(image);
      }
      if (kept.length > 0) setImagesForScope(targetId, [...current, ...kept]);
      const omitted = restoredImages.length - kept.length;
      if (omitted > 0) {
        setWarningsByScope((previous) => ({
          ...previous,
          [targetId]: 'Some restored images were dropped because the attachment limit was reached.',
        }));
      }
      return omitted;
    },
    [deletedIdsRef, messageBodyLimitBytes, setDrafts, setImagesForScope],
  );
  // Adoption merges obey the same count/byte budgets and dropped-image
  // warning as ordinary restores; overflow is reported, never silent.
  const mergeAdoptedImages = useCallback(
    (targetId: string, incoming: ComposerImage[]) => {
      const current = byScopeRef.current[targetId] ?? [];
      const kept: ComposerImage[] = [];
      for (const image of incoming) {
        if (current.length + kept.length >= MAX_IMAGES) break;
        if (
          messageBodyLimitBytes !== undefined &&
          messageBodyLimitBytes < MAX_MESSAGE_BODY_BYTES &&
          !fitsImageBudget([...current, ...kept, image], messageBodyLimitBytes)
        ) {
          break;
        }
        kept.push(image);
      }
      if (kept.length > 0) setImagesForScope(targetId, [...current, ...kept]);
      if (kept.length < incoming.length) {
        setWarningsByScope((previous) => ({
          ...previous,
          [targetId]: 'Some restored images were dropped because the attachment limit was reached.',
        }));
      }
    },
    [messageBodyLimitBytes, setImagesForScope],
  );
  const restoreVerdictRef = useRef<
    ((sessionId: string | null, persisted: boolean, submissionId?: string) => boolean) | null
  >(null);
  const purgeRestoreRef = useRef<((sessionId: string) => void) | null>(null);
  // Drafts and attachments typed before any session exists live under
  // the "new" scope; when creation commits, adopt that scope into the
  // created session instead of orphaning it under a key no session has.
  useEffect(() => {
    if (scope === 'new') return;
    const orphanedImages = byScopeRef.current['new'];
    if (orphanedImages && orphanedImages.length > 0) {
      mergeAdoptedImages(scope, orphanedImages);
      const next = { ...byScopeRef.current };
      delete next['new'];
      byScopeRef.current = next;
      setByScope(next);
    }
    setDrafts((previous) => {
      const orphaned = previous['new'];
      if (!orphaned) return previous;
      const next = { ...previous };
      delete next['new'];
      next[scope] = next[scope] ? `${next[scope]}\n\n${orphaned}` : orphaned;
      return next;
    });
  }, [mergeAdoptedImages, scope, setDrafts]);

  // Moves only what changed during a creation window (draft text past
  // the pre-click snapshot, images added after it) from the old scope
  // into the created session; the old scope keeps its prior contents.
  const adoptCreatedScope = useCallback(
    (fromScope: string, toScope: string, textBefore: string, imagesBefore: ComposerImage[]) => {
      setDrafts((previous) => {
        const current = previous[fromScope] ?? '';
        const delta = current.startsWith(textBefore)
          ? current.slice(textBefore.length).replace(/^\n\n/, '')
          : current;
        if (!delta) return previous;
        const next = { ...previous, [fromScope]: textBefore };
        next[toScope] = previous[toScope] ? `${previous[toScope]}\n\n${delta}` : delta;
        return next;
      });
      const currentImages = byScopeRef.current[fromScope] ?? [];
      // Instance identity, not name+data keys: scoped arrays preserve
      // entry references through adds and removals, so anything not in
      // the snapshot was attached (or restored) during the window, even
      // an identical copy of a file that was already there.
      const moved = currentImages.filter((image) => !imagesBefore.includes(image));
      if (moved.length === 0) return;
      const nextScope = {
        ...byScopeRef.current,
        [fromScope]: currentImages.filter((image) => imagesBefore.includes(image)),
      };
      byScopeRef.current = nextScope;
      setByScope(nextScope);
      mergeAdoptedImages(toScope, moved);
    },
    [mergeAdoptedImages, setDrafts],
  );

  return {
    adoptCreatedScope,
    images,
    setImages,
    setImagesForScope,
    purgeScope,
    restoreToSessionScope,
    restoreVerdictRef,
    purgeRestoreRef,
    scopeWarning: warningsByScope[scope] ?? null,
    clearScopeWarning,
  };
}
