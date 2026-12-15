'use client';

import { useCallback, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import type { ComposerImage } from '../composer';

/**
 * Composer attachments scoped per session, like text drafts: switching
 * sessions shows that session's attachments, never another session's.
 */
export function useScopedImages(scope: string) {
  const [byScope, setByScope] = useState<Record<string, ComposerImage[]>>({});
  const images = useMemo(() => byScope[scope] ?? [], [byScope, scope]);
  const setImages = useCallback<Dispatch<SetStateAction<ComposerImage[]>>>(
    (value) => {
      setByScope((previous) => ({
        ...previous,
        [scope]:
          typeof value === 'function'
            ? (value as (previousImages: ComposerImage[]) => ComposerImage[])(previous[scope] ?? [])
            : value,
      }));
    },
    [scope],
  );
  return { images, setImages };
}
