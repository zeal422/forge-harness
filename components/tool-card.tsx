'use client';

import { memo, useState } from 'react';
import {
  Ban,
  Bot,
  CheckCircle2,
  ChevronDown,
  Clock,
  FilePen,
  FilePlus2,
  FileSearch,
  FolderTree,
  Globe,
  ListChecks,
  MessageCircleQuestion,
  Search,
  ShieldAlert,
  Sparkles,
  Terminal,
  XCircle,
} from 'lucide-react';
import type {
  ApprovalRequest,
  QuestionRequest,
  ToolCallRecord,
  ToolName,
  ToolStatus,
} from '@/lib/types';
import { summarizeToolArgs } from '@/lib/tools/summarize';
import { cx, formatDuration, truncate } from '@/lib/utils';
import { Button, Spinner } from './ui';
import { DiffView } from './diff-view';

const TOOL_ICONS: Record<ToolName, typeof Terminal> = {
  bash: Terminal,
  read_file: FileSearch,
  write_file: FilePlus2,
  edit_file: FilePen,
  list_dir: FolderTree,
  glob: Search,
  grep: Search,
  web_search: Globe,
  fetch_url: Globe,
  todo_write: ListChecks,
  ask_user: MessageCircleQuestion,
  subagent: Bot,
  skill: Sparkles,
};

const TOOL_LABELS: Record<ToolName, string> = {
  bash: 'Shell',
  read_file: 'Read file',
  write_file: 'Write file',
  edit_file: 'Edit file',
  list_dir: 'List directory',
  glob: 'Glob',
  grep: 'Grep',
  web_search: 'Web search',
  fetch_url: 'Fetch URL',
  todo_write: 'Todos',
  ask_user: 'Ask user',
  subagent: 'Subagent',
  skill: 'Skill',
};

const STATUS_META: Record<ToolStatus, { label: string; tone: string }> = {
  running: { label: 'Running', tone: 'text-blue' },
  awaiting_approval: { label: 'Approval needed', tone: 'text-warn' },
  waiting: { label: 'Waiting for answer', tone: 'text-warn' },
  success: { label: 'Done', tone: 'text-mint' },
  error: { label: 'Error', tone: 'text-danger' },
  denied: { label: 'Denied', tone: 'text-danger' },
  interrupted: { label: 'Interrupted', tone: 'text-muted' },
};

function StatusIcon({ status }: { status: ToolStatus }) {
  if (status === 'running') return <Spinner className="text-blue h-3.5 w-3.5" />;
  if (status === 'awaiting_approval') return <ShieldAlert className="text-warn h-3.5 w-3.5" />;
  if (status === 'waiting') return <MessageCircleQuestion className="text-warn h-3.5 w-3.5" />;
  if (status === 'success') return <CheckCircle2 className="text-mint h-3.5 w-3.5" />;
  if (status === 'denied') return <Ban className="text-danger h-3.5 w-3.5" />;
  if (status === 'error') return <XCircle className="text-danger h-3.5 w-3.5" />;
  return <Clock className="text-muted h-3.5 w-3.5" />;
}

export function ApprovalInline({
  approval,
  onDecide,
}: {
  approval: ApprovalRequest;
  onDecide: (decision: 'allow' | 'deny', always?: boolean, comment?: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [comment, setComment] = useState('');
  const decide = async (decision: 'allow' | 'deny', always = false) => {
    setBusy(true);
    try {
      await onDecide(decision, always, comment.trim() || undefined);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="border-warn/30 bg-warn/[0.06] mx-3 mb-3 rounded-lg border p-3">
      <div className="flex items-start gap-2">
        <ShieldAlert className="text-warn mt-0.5 h-4 w-4 shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="text-warn text-xs font-semibold">Approval required</p>
          <p className="text-muted mt-1 text-[11px] leading-relaxed">{approval.reason}</p>
          <pre className="mt-2 max-h-28 overflow-auto rounded bg-[#0a0e13] p-2 font-mono text-[10px] text-[#c8d3de]">
            {JSON.stringify(approval.args, null, 2)}
          </pre>
          <input
            value={comment}
            onChange={(event) => setComment(event.target.value)}
            placeholder="Optional note for the agent (sent with the decision)"
            maxLength={2000}
            disabled={busy}
            className="border-line-strong text-fg placeholder:text-muted-2 focus:border-warn/60 mt-2.5 h-8 w-full rounded-md border bg-[#0a0e13] px-2.5 text-xs focus:outline-none"
          />
          <div className="mt-2.5 flex flex-wrap gap-2">
            <Button size="sm" variant="primary" loading={busy} onClick={() => decide('allow')}>
              Allow once
            </Button>
            <Button
              size="sm"
              variant="outline"
              loading={busy}
              onClick={() => decide('allow', true)}
            >
              Always allow and remember
            </Button>
            <Button size="sm" variant="danger" loading={busy} onClick={() => decide('deny')}>
              Deny
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function QuestionInline({
  question,
  onAnswer,
}: {
  question: QuestionRequest;
  onAnswer: (answer: string, optionId?: string) => void;
}) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (answer: string, optionId?: string) => {
    if (!answer.trim()) return;
    setBusy(true);
    try {
      await onAnswer(answer.trim(), optionId);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="border-blue/30 bg-blue/[0.06] mx-3 mb-3 rounded-lg border p-3">
      <div className="flex items-start gap-2">
        <MessageCircleQuestion className="text-blue mt-0.5 h-4 w-4 shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="text-blue text-xs font-semibold">Question for you</p>
          <p className="text-fg mt-1 text-xs leading-relaxed">{question.question}</p>
          {question.options?.length ? (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {question.options.map((option, index) => (
                <button
                  key={question.optionIds?.[index] ?? option}
                  type="button"
                  disabled={busy}
                  onClick={() => submit(option, question.optionIds?.[index])}
                  className="border-line-strong bg-surface-3 hover:border-blue/50 hover:text-blue rounded-md border px-2 py-1 text-[11px] text-[#d5dee6] transition-colors disabled:opacity-50"
                >
                  {option}
                </button>
              ))}
            </div>
          ) : null}
          <form
            className="mt-2 flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void submit(value);
            }}
          >
            <input
              value={value}
              onChange={(event) => setValue(event.target.value)}
              placeholder="Type an answer…"
              disabled={busy}
              className="border-line-strong text-fg placeholder:text-muted-2 focus:border-blue/60 h-8 min-w-0 flex-1 rounded-md border bg-[#0a0e13] px-2.5 text-xs focus:outline-none"
            />
            <Button
              size="sm"
              variant="primary"
              type="submit"
              loading={busy}
              disabled={!value.trim()}
            >
              Answer
            </Button>
          </form>
        </div>
      </div>
    </div>
  );
}

export interface ToolCardProps {
  call: ToolCallRecord;
  approval?: ApprovalRequest;
  question?: QuestionRequest;
  subagentLogs?: string[];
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
}

export const ToolCard = memo(function ToolCard({
  call,
  approval,
  question,
  subagentLogs,
  onApprove,
  onAnswer,
}: ToolCardProps) {
  const [expanded, setExpanded] = useState(false);
  const Icon = TOOL_ICONS[call.tool] ?? Terminal;
  const meta = STATUS_META[call.status];
  const summary = summarizeToolArgs(call.tool, call.args);
  const data = (call.data ?? {}) as Record<string, unknown>;
  const diff = typeof data.diff === 'string' ? data.diff : null;
  const resultText = call.result ?? '';
  const showApproval = call.status === 'awaiting_approval' && approval;
  const showQuestion = call.status === 'waiting' && question;
  // A persisted call can sit in awaiting_approval without a live request
  // object (the run is still active but this client never saw the event);
  // show an honest state instead of nothing.
  const orphanWait =
    (call.status === 'awaiting_approval' && !approval) || (call.status === 'waiting' && !question);

  return (
    <div
      className={cx(
        'bg-surface overflow-hidden rounded-lg border transition-colors',
        showApproval
          ? 'border-warn/40'
          : showQuestion
            ? 'border-blue/40'
            : 'border-line hover:border-line-strong',
      )}
    >
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left"
      >
        <Icon className="text-muted h-3.5 w-3.5 shrink-0" />
        <span className="shrink-0 font-mono text-[11px] font-medium text-[#cfdae4]">
          {TOOL_LABELS[call.tool] ?? call.tool}
        </span>
        <span className="text-muted-2 min-w-0 flex-1 truncate font-mono text-[11px]">
          {summary || '-'}
        </span>
        <span className={cx('flex shrink-0 items-center gap-1 font-mono text-[10px]', meta.tone)}>
          <StatusIcon status={call.status} />
          {meta.label}
        </span>
        {call.durationMs !== null ? (
          <span className="text-muted-2 shrink-0 font-mono text-[10px]">
            {formatDuration(call.durationMs)}
          </span>
        ) : null}
        <ChevronDown
          className={cx(
            'text-muted-2 h-3.5 w-3.5 shrink-0 transition-transform',
            expanded && 'rotate-180',
          )}
        />
      </button>

      {orphanWait ? (
        <div className="border-warn/20 bg-warn/[0.04] mx-3 mb-3 rounded-lg border px-3 py-2">
          <p className="text-warn text-[11px]">
            {call.status === 'awaiting_approval'
              ? 'Waiting for a decision on this tool call. Reopen the session (or reload the page) to load the approval card.'
              : 'Waiting for an answer to this question. Reopen the session to load the answer form.'}
          </p>
        </div>
      ) : null}

      {showApproval && approval ? (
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
      ) : null}
      {showQuestion && question ? (
        <QuestionInline
          question={question}
          onAnswer={(answer, optionId) =>
            onAnswer(
              question.callId,
              answer,
              optionId,
              question.interactionId,
              question.toolCallInstanceId,
            )
          }
        />
      ) : null}

      {expanded ? (
        <div className="border-line border-t px-3 py-3">
          <div className="grid gap-3">
            <div>
              <p className="text-muted-2 mb-1.5 font-mono text-[10px] tracking-widest uppercase">
                Arguments
              </p>
              <pre className="max-h-40 overflow-auto rounded bg-[#0a0e13] p-2 font-mono text-[10px] leading-relaxed text-[#c8d3de]">
                {JSON.stringify(call.args, null, 2)}
              </pre>
            </div>
            {diff ? (
              <div>
                <p className="text-muted-2 mb-1.5 font-mono text-[10px] tracking-widest uppercase">
                  Changes
                </p>
                <DiffView diff={diff} />
              </div>
            ) : null}
            {subagentLogs?.length ? (
              <div>
                <p className="text-muted-2 mb-1.5 font-mono text-[10px] tracking-widest uppercase">
                  Subagent activity
                </p>
                <div className="space-y-1">
                  {subagentLogs.map((log, index) => (
                    <p key={index} className="text-muted font-mono text-[10px]">
                      {log}
                    </p>
                  ))}
                </div>
              </div>
            ) : null}
            {resultText ? (
              <div>
                <p className="text-muted-2 mb-1.5 font-mono text-[10px] tracking-widest uppercase">
                  Result
                </p>
                <pre
                  className={cx(
                    'max-h-72 overflow-auto rounded bg-[#0a0e13] p-2 font-mono text-[10px] leading-relaxed',
                    call.status === 'error' ? 'text-[#ffc2c2]' : 'text-[#b9c6d2]',
                  )}
                >
                  {truncate(resultText, 30_000)}
                </pre>
              </div>
            ) : null}
            {call.tool === 'todo_write' && Array.isArray(data.todos) ? (
              <div className="space-y-1">
                {(data.todos as Array<{ content: string; status: string }>).map((todo, index) => (
                  <p key={index} className="text-muted font-mono text-[10px]">
                    {todo.status === 'completed'
                      ? '[x]'
                      : todo.status === 'in_progress'
                        ? '[>]'
                        : '[ ]'}{' '}
                    {todo.content}
                  </p>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
});
