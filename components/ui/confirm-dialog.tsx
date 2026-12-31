'use client';

import { useEffect, useId, useRef, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Trash2 } from 'lucide-react';
import { registerAlertDialog } from '@/lib/client/modal-layer';
import { Button } from '../ui';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  /** Substring of description rendered in the danger color (first occurrence). */
  emphasis?: string;
  confirmLabel: string;
  cancelLabel?: string;
  destructive?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Themed modal confirmation. Portaled to the body (z-[80]) so it stacks
 * above Settings, the project picker, and select menus without clipping
 * by any ancestor overflow. While open it owns Escape and Tab through a
 * capture-phase window listener (later handlers never see the keys) and
 * registers with the modal layer so parent overlays defer theirs.
 * Initial focus lands on Cancel; on close, focus returns to whatever
 * held it when the dialog opened.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  emphasis,
  confirmLabel,
  cancelLabel = 'Cancel',
  destructive = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  // False during SSR/hydration, true once client-rendered (portal-safe).
  const mounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const onCancelRef = useRef(onCancel);
  const onConfirmRef = useRef(onConfirm);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descriptionId = useId();

  // Callback refs keep the open/focus effect from re-running (and
  // resetting focus) when a parent passes inline handlers.
  useEffect(() => {
    onCancelRef.current = onCancel;
  }, [onCancel]);
  useEffect(() => {
    onConfirmRef.current = onConfirm;
  }, [onConfirm]);

  const portalReady = mounted && open;

  useEffect(() => {
    if (!portalReady) return;
    previouslyFocusedRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelRef.current?.focus();
    const unregister = registerAlertDialog();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onCancelRef.current();
        return;
      }
      if (event.key !== 'Tab' || !panelRef.current) return;
      const focusables = panelRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      if (!panelRef.current.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      unregister();
      const previouslyFocused = previouslyFocusedRef.current;
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, [portalReady]);

  if (!portalReady) return null;

  const handleConfirm = () => {
    onConfirmRef.current();
  };

  const emphasisIndex = emphasis ? description.indexOf(emphasis) : -1;

  return createPortal(
    <div className="fixed inset-0 z-[80] flex items-center justify-center p-4">
      <div
        aria-hidden="true"
        className="absolute inset-0 bg-black/70"
        onPointerDown={(event) => {
          if (event.target !== event.currentTarget) return;
          // Keep the pointer's default focus shift from overriding the
          // close-time focus restore to the originating control.
          event.preventDefault();
          onCancelRef.current();
        }}
      />
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className="border-line-strong bg-surface relative max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-y-auto rounded-2xl border p-5 shadow-2xl shadow-black/60"
      >
        <h2 id={titleId} className="text-fg text-base font-semibold">
          {title}
        </h2>
        <p id={descriptionId} className="text-muted mt-2 text-sm leading-relaxed">
          {emphasisIndex >= 0 ? (
            <>
              {description.slice(0, emphasisIndex)}
              <span className="text-danger">{emphasis}</span>
              {description.slice(emphasisIndex + emphasis!.length)}
            </>
          ) : (
            description
          )}
        </p>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button ref={cancelRef} variant="outline" onClick={() => onCancelRef.current()}>
            {cancelLabel}
          </Button>
          {destructive ? (
            <Button variant="danger" onClick={handleConfirm}>
              <Trash2 className="h-4 w-4" /> {confirmLabel}
            </Button>
          ) : (
            <Button variant="primary" onClick={handleConfirm}>
              {confirmLabel}
            </Button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
