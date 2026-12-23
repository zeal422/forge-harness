'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ArrowUp, Folder, FolderOpen } from 'lucide-react';
import { apiFetch } from '@/lib/client/api';
import { Button } from '../ui';

interface FolderListing {
  path: string;
  parent: string | null;
  entries: Array<{ name: string; path: string }>;
}

/**
 * Server-side folder picker backed by /api/projects/browse. Typing a path
 * and pressing Go (or Enter) navigates; choosing a folder reports its
 * canonical server path to the caller. Browsers cannot expose real folder
 * paths, so every path here comes from the server listing or its validation.
 */
export function FolderBrowser({
  initialPath,
  onSelect,
  selectLabel = 'Use this folder',
}: {
  initialPath?: string;
  onSelect: (path: string) => void;
  selectLabel?: string;
}) {
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [pathDraft, setPathDraft] = useState(initialPath ?? '');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const loadSequence = useRef(0);
  const editedRef = useRef(false);
  const draftRevision = useRef(0);
  const inputId = useId();

  // The initial load must never overwrite a path the user already typed:
  // explicit navigation (Go, parent, entry clicks) always syncs the draft
  // to the canonical result, the mount load only syncs an untouched draft.
  // A user edit made while a navigation is in flight advances the revision,
  // so the late response cannot overwrite the newer draft.
  const load = useCallback(async (target?: string, fromUser = false) => {
    const mySequence = ++loadSequence.current;
    const revisionAtStart = draftRevision.current;
    setLoading(true);
    try {
      const query = target ? `?path=${encodeURIComponent(target)}` : '';
      const result = await apiFetch<FolderListing>(`/api/projects/browse${query}`);
      if (loadSequence.current !== mySequence) return;
      setListing(result);
      if ((fromUser || !editedRef.current) && draftRevision.current === revisionAtStart) {
        setPathDraft(result.path);
      }
      setError(null);
    } catch (caught) {
      if (loadSequence.current !== mySequence) return;
      // A failed navigation must not leave the previous folder selectable.
      setListing(null);
      setError(caught instanceof Error ? caught.message : 'Failed to browse folders.');
    } finally {
      if (loadSequence.current === mySequence) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void (async () => {
      await load(initialPath);
    })();
  }, [initialPath, load]);

  return (
    <div className="border-line bg-surface-2 rounded-xl border p-3">
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void load(pathDraft, true);
        }}
      >
        <label className="sr-only" htmlFor={inputId}>
          Folder path
        </label>
        <input
          id={inputId}
          value={pathDraft}
          onChange={(event) => {
            editedRef.current = true;
            draftRevision.current += 1;
            setPathDraft(event.target.value);
          }}
          placeholder="/home/you/projects/my-app"
          className="border-line-strong text-fg focus:border-lime/50 h-8 min-w-0 flex-1 rounded-md border bg-[#0a0e13] px-2.5 font-mono text-[11px] focus:outline-none"
        />
        <Button size="sm" type="submit" loading={loading}>
          Go
        </Button>
      </form>
      {error ? (
        <p role="alert" className="text-danger mt-2 text-[11px]">
          {error}
        </p>
      ) : null}
      <div className="mt-2 min-h-0">
        <p className="text-muted-2 truncate font-mono text-[10px]" title={listing?.path}>
          {listing ? listing.path : error ? 'No folder loaded' : 'Loading folders…'}
        </p>
        <ul className="mt-1 max-h-44 space-y-0.5 overflow-y-auto">
          {listing?.parent ? (
            <li>
              <button
                type="button"
                onClick={() => void load(listing.parent!, true)}
                className="text-muted hover:bg-surface-3 hover:text-fg flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left font-mono text-[11px]"
              >
                <ArrowUp className="h-3 w-3 shrink-0" /> ..
              </button>
            </li>
          ) : null}
          {listing?.entries.map((entry) => (
            <li key={entry.path}>
              <button
                type="button"
                onClick={() => void load(entry.path, true)}
                className="text-muted hover:bg-surface-3 hover:text-fg flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left font-mono text-[11px]"
              >
                <Folder className="text-muted-2 h-3 w-3 shrink-0" />
                <span className="truncate">{entry.name}</span>
              </button>
            </li>
          ))}
        </ul>
        {listing?.entries.length === 0 ? (
          <p className="text-muted-2 px-2 py-1 text-[11px]">No subfolders here.</p>
        ) : null}
      </div>
      <div className="mt-3 flex items-center justify-between gap-2">
        <span className="text-muted-2 flex items-center gap-1.5 font-mono text-[9px] tracking-widest uppercase">
          <FolderOpen className="h-3 w-3" /> server folders
        </span>
        <Button
          size="sm"
          variant="primary"
          disabled={!listing || loading}
          onClick={() => {
            if (listing) onSelect(listing.path);
          }}
        >
          {selectLabel}
        </Button>
      </div>
    </div>
  );
}
