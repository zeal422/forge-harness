'use client';

import { memo, useEffect, useRef, useState } from 'react';
import { Archive, History } from 'lucide-react';
import type { ApprovalRequest, ChatMessage, QuestionRequest, TokenUsage } from '@/lib/types';
import { formatDuration, formatTokens, relativeTime } from '@/lib/utils';
import { useRelativeTick } from '@/lib/client/hooks';
import { Markdown } from './markdown';
import { ToolCard } from './tool-card';
import { Badge } from './ui';

export interface MessageProps {
  message: ChatMessage;
  streaming?: boolean;
  approvals: Record<string, ApprovalRequest>;
  questions: Record<string, QuestionRequest>;
  subagentLogs: Record<string, string[]>;
  onApprove: (
    callId: string,
    decision: 'allow' | 'deny',
    always?: boolean,
    comment?: string,
    interactionId?: string,
    toolCallInstanceId?: string,
  ) => Promise<void>;
  onAnswer: (
    callId: string,
    answer: string,
    optionId?: string,
    interactionId?: string,
    toolCallInstanceId?: string,
  ) => Promise<void>;
  /** Present when the session supports rewind; null hides the menu. */
  onRewind?:
    ((messageId: string, mode: 'code' | 'conversation' | 'both') => void | Promise<void>) | null;
  canRewind?: boolean;
}

function UsageMeta({ usage, durationMs }: { usage?: TokenUsage; durationMs?: number }) {
  if (!usage && durationMs === undefined) return null;
  return (
    <span className="text-muted-2 flex items-center gap-2 font-mono text-[10px]">
      {usage ? (
        <>
          <span>{formatTokens(usage.promptTokens)} in</span>
          <span className="text-line-strong">/</span>
          <span>{formatTokens(usage.completionTokens)} out</span>
        </>
      ) : null}
      {durationMs !== undefined ? <span>· {formatDuration(durationMs)}</span> : null}
    </span>
  );
}

function RewindMenu({
  messageId,
  busy,
  onRewind,
}: {
  messageId: string;
  busy: boolean;
  onRewind: NonNullable<MessageProps['onRewind']>;
}) {
  const [open, setOpen] = useState(false);
  const [opensDown, setOpensDown] = useState(false);
  const [alignRight, setAlignRight] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // Cleanup for the in-flight rewind focus listeners, so unmounting while a
  // request is pending cannot leak them for the life of the page.
  const rewindCleanupRef = useRef<(() => void) | null>(null);

  useEffect(
    () => () => {
      rewindCleanupRef.current?.();
      rewindCleanupRef.current = null;
    },
    [],
  );

  const openMenu = () => {
    const rect = rootRef.current?.getBoundingClientRect();
    if (rect) {
      setOpensDown(rect.top < 260);
      // Clamp against the chat column, not the window: with the right
      // panel open the column ends well before the viewport edge.
      let boundary = window.innerWidth;
      let ancestor = rootRef.current?.parentElement ?? null;
      while (ancestor) {
        const ancestorRect = ancestor.getBoundingClientRect();
        const overflowY = window.getComputedStyle(ancestor).overflowY;
        if (
          (overflowY === 'auto' || overflowY === 'scroll') &&
          ancestorRect.width < window.innerWidth
        ) {
          boundary = ancestorRect.right;
          break;
        }
        ancestor = ancestor.parentElement;
      }
      setAlignRight(rect.left + 216 > boundary);
    }
    setOpen(true);
  };

  const toggleOpen = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (open) {
      setOpen(false);
      return;
    }
    openMenu();
    // Keyboard activation (Enter/Space) clicks with detail 0; move focus
    // into the menu like ArrowDown does. Mouse clicks keep focus put.
    if (event.detail === 0) requestAnimationFrame(() => focusMenuItem(0));
  };

  const focusMenuItem = (index: number) => {
    const items = rootRef.current?.querySelectorAll<HTMLButtonElement>(
      '[role="menuitem"]:not([disabled])',
    );
    if (!items || items.length === 0) return;
    const target = items[(index + items.length) % items.length]!;
    target.focus();
  };

  const closeAndRefocus = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <span ref={rootRef} className="relative inline-flex">
      <button
        ref={triggerRef}
        type="button"
        disabled={busy}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={toggleOpen}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            if (!open) {
              openMenu();
              requestAnimationFrame(() => focusMenuItem(0));
            } else {
              focusMenuItem(0);
            }
          }
        }}
        title="Rewind options for this message (this message stays; Conversation only and Code + conversation drop later messages)"
        className="text-muted-2 hover:text-lime inline-flex h-7 items-center gap-1.5 rounded px-2 font-mono text-[10px] tracking-widest uppercase transition-colors disabled:opacity-40"
      >
        <History className="h-3 w-3" /> rewind
      </button>
      {open ? (
        <span
          role="menu"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              closeAndRefocus();
            } else if (event.key === 'Tab') {
              setOpen(false);
              triggerRef.current?.focus();
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const items = Array.from(
                rootRef.current?.querySelectorAll<HTMLButtonElement>(
                  '[role="menuitem"]:not([disabled])',
                ) ?? [],
              );
              const current = items.indexOf(document.activeElement as HTMLButtonElement);
              const delta = event.key === 'ArrowDown' ? 1 : -1;
              focusMenuItem(current < 0 ? (delta > 0 ? 0 : items.length - 1) : current + delta);
            }
          }}
          className={`border-line bg-surface absolute ${opensDown ? 'top-7' : 'bottom-7'} ${alignRight ? 'right-0' : 'left-0'} z-20 flex w-52 flex-col overflow-hidden rounded-lg border shadow-xl`}
        >
          {(
            [
              ['both', 'Code + conversation'],
              ['code', 'Workspace files only'],
              ['conversation', 'Conversation only'],
            ] as const
          ).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                setOpen(false);
                // Wait for the rewind to settle before refocusing: the
                // trigger may only unmount once the response lands, and
                // focusing it earlier would drop focus to body on unmount.
                // If the user moved focus meanwhile (composer, modal,
                // session switch), leave their focus alone. The callback
                // runs inside the promise chain so a synchronous throw
                // still reaches cleanup instead of stranding the
                // listeners, and a stalled request gives up listening
                // after a bounded wait.
                let userMoved = false;
                let settled = false;
                let cancelled = false;
                const timerRef: { current: ReturnType<typeof setTimeout> | undefined } = {
                  current: undefined,
                };
                const markMoved = () => {
                  userMoved = true;
                };
                const removeListeners = () => {
                  window.removeEventListener('pointerdown', markMoved, true);
                  window.removeEventListener('keydown', markMoved, true);
                  window.removeEventListener('focusin', markMoved, true);
                  if (timerRef.current) clearTimeout(timerRef.current);
                };
                const cancel = () => {
                  cancelled = true;
                  removeListeners();
                };
                rewindCleanupRef.current = cancel;
                window.addEventListener('pointerdown', markMoved, true);
                window.addEventListener('keydown', markMoved, true);
                // Any focus change counts as the user claiming focus, not
                // just pointer and keyboard activity.
                window.addEventListener('focusin', markMoved, true);
                timerRef.current = setTimeout(() => {
                  if (!settled) {
                    settled = true;
                    cancel();
                  }
                }, 30_000);
                void Promise.resolve()
                  .then(() => onRewind(messageId, mode))
                  .catch(() => undefined)
                  .finally(() => {
                    if (settled) return;
                    settled = true;
                    // Listeners stay armed until the frame decision runs:
                    // removing them here would miss activity in the gap
                    // and let this refocus steal it back.
                    requestAnimationFrame(() => {
                      removeListeners();
                      if (rewindCleanupRef.current === cancel) rewindCleanupRef.current = null;
                      if (cancelled || userMoved) return;
                      const trigger = triggerRef.current;
                      if (trigger && document.contains(trigger)) {
                        trigger.focus();
                      } else {
                        document.querySelector<HTMLElement>('[data-chat-scroll]')?.focus();
                      }
                    });
                  });
              }}
              className="text-muted hover:bg-surface-3 hover:text-fg px-3 py-2 text-left text-[11px] transition-colors disabled:opacity-40"
            >
              {label}
            </button>
          ))}
        </span>
      ) : null}
    </span>
  );
}

export const MessageItem = memo(function MessageItem({
  message,
  streaming,
  approvals,
  questions,
  subagentLogs,
  onApprove,
  onAnswer,
  onRewind,
  canRewind,
}: MessageProps) {
  // Relative timestamps refresh on a shared ticker instead of freezing.
  useRelativeTick();

  if (message.role === 'user') {
    const synthetic = message.content.startsWith('[Background subagent');
    // A persisted compaction renders as an expandable card instead of a
    // user bubble: the summary is machine-written context, and the raw
    // <context-summary> wrapper would just be noise in the transcript.
    if (message.content.startsWith('<context-summary>')) {
      const summary = message.content
        .replace(/^<context-summary>\n?/, '')
        .replace(/<\/context-summary>\s*$/, '')
        .trim();
      return (
        <details className="border-blue/30 bg-blue/[0.05] group rounded-lg border">
          <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2">
            <Archive className="text-blue h-3.5 w-3.5 shrink-0" />
            <span className="text-blue text-xs font-semibold">Compacted context</span>
            <span className="text-muted-2 font-mono text-[10px]">
              summary of earlier messages — click to view
            </span>
          </summary>
          <div className="border-line border-t px-3 py-2.5">
            <Markdown content={summary} />
          </div>
        </details>
      );
    }
    return (
      <div className={synthetic ? 'flex justify-end' : 'group flex flex-col items-end gap-1'}>
        <div
          data-testid="user-message-bubble"
          className={`bg-surface-2 max-w-[80%] rounded-2xl p-3 ${
            synthetic ? 'border-line-strong border border-dashed opacity-80' : ''
          }`}
        >
          {message.meta.images?.length ? (
            <div className="mb-2 flex flex-wrap justify-end gap-2">
              {message.meta.images.map((image, index) => (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  key={index}
                  src={`data:${image.mediaType};base64,${image.data}`}
                  alt="attached image"
                  className="border-line-strong max-h-48 max-w-full rounded-lg border object-contain"
                />
              ))}
            </div>
          ) : null}
          {message.content ? (
            <p className="text-[13.5px] leading-relaxed whitespace-pre-wrap text-[#e4ebf1]">
              {message.content}
            </p>
          ) : null}
        </div>
        {onRewind && !synthetic && !streaming ? (
          <div
            className={
              canRewind
                ? 'flex justify-end pe-0.5 opacity-100 transition-opacity lg:opacity-0 lg:group-focus-within:opacity-100 lg:group-hover:opacity-100'
                : 'flex justify-end pe-0.5 opacity-40'
            }
          >
            <RewindMenu messageId={message.id} busy={canRewind === false} onRewind={onRewind} />
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <span className="bg-lime flex h-4 w-4 items-center justify-center rounded-[3px] text-[9px] font-bold text-[#0b0e05]">
          F
        </span>
        <span className="font-mono text-[10px] font-semibold tracking-[0.18em] text-[#cfdae4] uppercase">
          Forge
        </span>
        <span className="text-muted-2 font-mono text-[10px]">
          {relativeTime(message.createdAt)}
        </span>
        {message.meta.model ? <Badge>{message.meta.model}</Badge> : null}
      </div>

      {message.content ? (
        <Markdown content={message.content} />
      ) : streaming ? (
        <p className="text-muted flex items-center gap-1 text-xs">
          <span className="run-dot bg-lime h-1.5 w-1.5 rounded-full" /> Working…
        </p>
      ) : null}
      {streaming && message.content ? (
        <span className="cursor-blink bg-lime/80 -mt-3 inline-block h-3.5 w-1.5 rounded-sm" />
      ) : null}

      {message.meta.error ? (
        <div className="border-danger/30 bg-danger/[0.06] text-danger rounded-lg border px-3 py-2 text-xs">
          {message.meta.error}
        </div>
      ) : null}

      {message.toolCalls.map((call) => (
        <ToolCard
          key={call.toolCallInstanceId ?? call.id}
          call={call}
          approval={approvals[call.toolCallInstanceId ?? call.id]}
          question={questions[call.toolCallInstanceId ?? call.id]}
          subagentLogs={subagentLogs[call.toolCallInstanceId ?? call.id]}
          onApprove={onApprove}
          onAnswer={onAnswer}
        />
      ))}

      {!streaming && (message.meta.usage || message.meta.durationMs !== undefined) ? (
        <div className="mt-0.5">
          <UsageMeta usage={message.meta.usage} durationMs={message.meta.durationMs} />
        </div>
      ) : null}
    </div>
  );
});
