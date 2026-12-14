'use client';

import { useEffect, useRef, useState } from 'react';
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
  ) => Promise<void>;
  onAnswer: (callId: string, answer: string) => Promise<void>;
  /** Present when the session supports rewind; null hides the menu. */
  onRewind?: ((messageId: string, mode: 'code' | 'conversation' | 'both') => void) | null;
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

  const toggleOpen = () => {
    if (!open) {
      const rect = rootRef.current?.getBoundingClientRect();
      if (rect) {
        setOpensDown(rect.top < 260);
        setAlignRight(rect.left + 216 > window.innerWidth);
      }
    }
    setOpen((value) => !value);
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
        type="button"
        disabled={busy}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={toggleOpen}
        title="Rewind to before this message"
        className="text-muted-2 hover:text-lime inline-flex h-6 items-center gap-1 rounded px-1 font-mono text-[9px] tracking-widest uppercase transition-colors disabled:opacity-40"
      >
        <History className="h-3 w-3" /> rewind
      </button>
      {open ? (
        <span
          role="menu"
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
                onRewind(messageId, mode);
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

export function MessageItem({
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
      <div className={synthetic ? 'flex justify-end' : 'group flex justify-end'}>
        <div
          className={`border-line-strong bg-surface-2 max-w-[86%] rounded-2xl rounded-br-md border px-4 py-3${
            synthetic ? 'border-dashed opacity-80' : ''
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
          {onRewind && !synthetic && !streaming ? (
            <div
              className={
                canRewind
                  ? 'mt-1.5 flex justify-end opacity-100 transition-opacity lg:opacity-0 lg:group-hover:opacity-100'
                  : 'mt-1.5 flex justify-end opacity-40'
              }
            >
              <RewindMenu messageId={message.id} busy={canRewind === false} onRewind={onRewind} />
            </div>
          ) : null}
        </div>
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
          key={call.id}
          call={call}
          approval={approvals[call.id]}
          question={questions[call.id]}
          subagentLogs={subagentLogs[call.id]}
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
}
