'use client';

import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { fitsImageBudget, IMAGE_BODY_OVERHEAD_RESERVE } from '@/lib/agent/images';
import { fileToImage, MAX_IMAGES, type ComposerImage } from './composer-images';

/**
 * Composer attachment state: the ref-synced list every mutation funnels
 * through, plus validated batch reads. Extracted from Composer so each
 * file stays within budget.
 */
export function useComposerImages({
  images,
  onImagesChange,
  sessionId,
  messageBodyLimitBytes,
  setImageError,
}: {
  images: ComposerImage[];
  onImagesChange: Dispatch<SetStateAction<ComposerImage[]>>;
  sessionId: string | null;
  messageBodyLimitBytes?: number;
  setImageError: Dispatch<SetStateAction<string | null>>;
}) {
  // Latest attachments, updated synchronously by every composer mutation
  // below so post-await budget math never reads a stale render snapshot.
  const imagesRef = useRef(images);
  // Scope the current attachments belong to; kept in step with the prop so
  // a read started under one session can tell the composer has moved on.
  const sessionIdRef = useRef(sessionId);
  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);
  useEffect(() => {
    imagesRef.current = images;
  }, [images]);

  // All image mutations funnel through the ref: the restore hook's
  // functional updates evaluate against it here, so a restore landing
  // while a read is pending cannot be overwritten by a stale direct
  // write (or overwrite one), since both paths update ref and state once.
  const setImagesCentral = useCallback<Dispatch<SetStateAction<ComposerImage[]>>>(
    (value) => {
      const next =
        typeof value === 'function'
          ? (value as (previousImages: ComposerImage[]) => ComposerImage[])(imagesRef.current)
          : value;
      imagesRef.current = next;
      onImagesChange(next);
    },
    [onImagesChange],
  );

  const addImages = async (files: Array<File | null>): Promise<void> => {
    const originSessionId = sessionId;
    const candidates = files.filter((file): file is File => !!file);
    if (candidates.length === 0) return;
    // Cap before reading: decoding files that would be discarded anyway
    // wastes memory on large drops or multi-selects.
    const slots = MAX_IMAGES - imagesRef.current.length;
    if (slots <= 0) {
      setImageError(`At most ${MAX_IMAGES} images per message.`);
      return;
    }
    if (candidates.length > slots) {
      setImageError(`Only ${slots} more image${slots === 1 ? '' : 's'} allowed per message.`);
    }
    // Validate in batches sized to the remaining slots, continuing past
    // invalid files until the slots fill, so an unsupported entry cannot
    // consume a slot a later valid file needed.
    const errors: string[] = [];
    const accepted: ComposerImage[] = [];
    let index = 0;
    while (index < candidates.length && accepted.length < slots) {
      const batch = candidates.slice(index, index + (slots - accepted.length));
      index += batch.length;
      const results = await Promise.all(batch.map(fileToImage));
      for (const result of results) {
        if (typeof result === 'string') errors.push(result);
        else if (accepted.length < slots) accepted.push(result);
      }
    }
    // The reads awaited: if the user switched sessions meanwhile, these
    // results belong to the old scope. Drop them instead of combining
    // them with the new session's attachments or writing to its scope.
    if (sessionIdRef.current !== originSessionId) return;
    if (errors.length > 0) {
      setImageError(errors[0] ?? null);
    } else if (candidates.length <= slots) {
      setImageError(null);
    }
    if (accepted.length === 0) return;
    // Merge inside the functional update against the latest list: a
    // restore may have landed on this scope while reads were pending.
    // The shell setter evaluates synchronously, so the omission outcome
    // captured here is exact before the next line runs.
    // The budget applies at every configured limit, including the local
    // default where the limit equals MAX_MESSAGE_BODY_BYTES exactly:
    // per-image caps alone allow totals over the body limit.
    const budgetApplies = messageBodyLimitBytes !== undefined;
    let outcomeError: string | null = null;
    let merged: ComposerImage[] = imagesRef.current;
    onImagesChange((previous) => {
      const room = Math.max(0, MAX_IMAGES - previous.length);
      const kept: ComposerImage[] = [];
      for (const image of accepted) {
        if (kept.length >= room) {
          outcomeError =
            room === 0
              ? `At most ${MAX_IMAGES} images per message.`
              : `Only ${room} more image${room === 1 ? '' : 's'} allowed per message.`;
          break;
        }
        if (
          budgetApplies &&
          !fitsImageBudget([...previous, ...kept, image], messageBodyLimitBytes)
        ) {
          const used = [...previous, ...kept].reduce((sum, item) => sum + item.data.length, 0);
          const remaining = Math.max(0, messageBodyLimitBytes - IMAGE_BODY_OVERHEAD_RESERVE - used);
          outcomeError = `This image would exceed the message size limit. About ${(remaining / 1_000_000).toFixed(1)} MB remains.`;
          break;
        }
        kept.push(image);
      }
      merged = [...previous, ...kept];
      return merged;
    });
    imagesRef.current = merged;
    if (outcomeError !== null) setImageError(outcomeError);
  };

  const removeImage = (index: number) => {
    onImagesChange((previous) => previous.filter((_, i) => i !== index));
    imagesRef.current = imagesRef.current.filter((_, i) => i !== index);
    setImageError(null);
  };

  const clearImages = useCallback(() => {
    imagesRef.current = [];
    onImagesChange([]);
  }, [onImagesChange]);

  return { addImages, removeImage, setImagesCentral, clearImages };
}
