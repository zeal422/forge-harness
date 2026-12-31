'use client';

import { memo, useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowDown, ArrowUpRight, FolderGit2, LoaderCircle } from 'lucide-react';
import type { ApprovalRequest, ChatMessage, QuestionRequest } from '@/lib/types';
import type { RunState } from '@/lib/client/types';
import { cx } from '@/lib/utils';
import { MessageItem } from './message';
import { ApprovalInline } from './tool-card';
import { Badge } from './ui';

const SUGGESTIONS = [
  'Scaffold a TypeScript CLI with unit tests',
  'Audit this workspace for bugs and fix them',
  'Add an API endpoint with validation and tests',
  'Explain the architecture of this repository',
];

export interface ChatViewProps {
  hasSession: boolean;
  messages: ChatMessage[];
  streamingId: string | null;
  run: RunState;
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
  onSuggestion: (text: string) => void;
  /** Rewind handler; null when unavailable (no session / running). */
  onRewind?:
    ((messageId: string, mode: 'code' | 'conversation' | 'both') => void | Promise<void>) | null;
  canRewind?: boolean;
  /** Folder the next message works in; shown on the empty state. */
  workspacePath?: string;
}

export const ChatView = memo(function ChatView({
  hasSession,
  messages,
  streamingId,
  run,
  approvals,
  questions,
  subagentLogs,
  onApprove,
  onAnswer,
  onSuggestion,
  onRewind,
  canRewind,
  workspacePath,
}: ChatViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element || !atBottom) return;
    element.scrollTop = element.scrollHeight;
  }, [messages, streamingId, atBottom]);

  const orphanApprovals = Object.values(approvals).filter(
    (approval) =>
      !messages.some((message) =>
        message.toolCalls.some((call) => call.toolCallInstanceId === approval.toolCallInstanceId),
      ),
  );

  const onScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    setAtBottom(element.scrollHeight - element.scrollTop - element.clientHeight < 120);
  };

  const scrollToBottom = () => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    setAtBottom(true);
  };

  if (!hasSession || messages.length === 0) {
    return (
      <div
        data-chat-scroll=""
        tabIndex={-1}
        className="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6"
      >
        <div className="grid-bg pointer-events-none absolute inset-0" />
        <div className="relative z-10 w-full max-w-2xl text-center">
          <p className="text-lime font-mono text-[11px] tracking-[0.35em] uppercase">
            local coding harness
          </p>
          <h1 className="text-fg mt-3 font-mono text-5xl font-semibold tracking-[0.12em] sm:text-6xl">
            FORGE
          </h1>
          <p className="text-muted mx-auto mt-4 max-w-md text-sm leading-relaxed">
            An LLM harness with real tools: it reads your workspace, writes code, runs commands and
            tests, and shows every action for approval.
          </p>
          {workspacePath ? (
            <p
              className="border-line bg-surface/70 text-muted mt-5 inline-flex max-w-full items-center gap-1.5 rounded-lg border px-2.5 py-1.5 font-mono text-[10px]"
              title={workspacePath}
            >
              <FolderGit2 className="text-lime h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 truncate">{workspacePath}</span>
            </p>
          ) : null}
          <div className="mt-6 flex flex-wrap justify-center gap-1.5">
            <Badge variant="accent">13 tools</Badge>
            <Badge variant="neutral">streaming runs</Badge>
            <Badge variant="neutral">sandboxed bash</Badge>
            <Badge variant="neutral">sqlite history</Badge>
          </div>
          {run.error ? (
            <div
              role="alert"
              className="border-danger/30 bg-danger/[0.06] mx-auto mt-6 flex max-w-md items-start gap-2 rounded-lg border px-3 py-2 text-left"
            >
              <AlertTriangle className="text-danger mt-0.5 h-3.5 w-3.5 shrink-0" />
              <p className="text-danger text-xs leading-relaxed">{run.error}</p>
            </div>
          ) : null}
          <div className="mt-10 grid gap-2 text-left sm:grid-cols-2">
            {SUGGESTIONS.map((suggestion) => (
              <button
                key={suggestion}
                type="button"
                onClick={() => onSuggestion(suggestion)}
                className="group border-line bg-surface/70 hover:border-lime/30 hover:bg-surface-3 hover:text-fg flex items-center gap-2 rounded-lg border px-3 py-2.5 text-xs text-[#c2ced9] transition-colors"
              >
                <ArrowUpRight className="text-muted-2 group-hover:text-lime h-3.5 w-3.5 shrink-0 transition-colors" />
                <span>{suggestion}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onScroll={onScroll}
        data-chat-scroll=""
        tabIndex={-1}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <div className="w-full space-y-7 px-3 py-6">
          {orphanApprovals.map((approval) => (
            <div
              key={approval.toolCallInstanceId}
              className="border-warn/30 bg-surface rounded-lg border"
            >
              <ApprovalInline
                approval={approval}
                onDecide={(decision, always, comment) =>
                  onApprove(
                    approval.callId,
                    decision,
                    always,
                    comment,
                    approval.interactionId,
                    approval.toolCallInstanceId,
                  )
                }
              />
            </div>
          ))}

          {run.compaction ? (
            <div className="border-warn/25 bg-warn/[0.05] rounded-lg border px-3 py-2">
              <p className="text-warn font-mono text-[10px] tracking-widest uppercase">
                Context compacted
              </p>
              <p className="text-muted mt-1 line-clamp-3 text-[11px] leading-relaxed">
                {run.compaction}
              </p>
            </div>
          ) : null}

          {run.error ? (
            <div
              role="alert"
              className="border-danger/30 bg-danger/[0.06] flex items-start gap-2 rounded-lg border px-3 py-2"
            >
              <AlertTriangle className="text-danger mt-0.5 h-3.5 w-3.5 shrink-0" />
              <p className="text-danger text-xs leading-relaxed">{run.error}</p>
            </div>
          ) : null}

          {run.status === 'running' ? (
            <div className="border-line bg-surface/90 sticky top-2 z-10 flex items-center gap-2 rounded-full border px-3 py-1.5 backdrop-blur">
              <LoaderCircle className="text-blue h-3 w-3 animate-spin" />
              <span className="font-mono text-[10px] text-[#c2ced9]">
                Running · turn {run.turn}
                {run.maxTurns ? `/${run.maxTurns}` : ''}
                {run.toolCalls ? ` · ${run.toolCalls} tools` : ''}
              </span>
              {run.usage.totalTokens ? (
                <span className="text-muted-2 font-mono text-[10px]">
                  · {run.usage.totalTokens.toLocaleString()} tok
                </span>
              ) : null}
            </div>
          ) : null}

          {messages.map((message) => (
            <MessageItem
              key={message.id}
              message={message}
              streaming={message.id === streamingId}
              approvals={approvals}
              questions={questions}
              subagentLogs={subagentLogs}
              onApprove={onApprove}
              onAnswer={onAnswer}
              onRewind={onRewind}
              canRewind={canRewind}
            />
          ))}
          <div className="h-4" />
        </div>
      </div>

      {!atBottom ? (
        <button
          type="button"
          onClick={scrollToBottom}
          className={cx(
            'border-line-strong bg-surface-2 text-muted hover:text-fg absolute bottom-4 left-1/2 z-20 flex h-8 w-8 -translate-x-1/2 items-center justify-center rounded-full border shadow-lg transition-colors',
          )}
          aria-label="Scroll to latest"
          title="Scroll to latest"
        >
          <ArrowDown className="h-4 w-4" />
        </button>
      ) : null}
    </div>
  );
});
