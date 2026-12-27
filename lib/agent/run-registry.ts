import type { ApprovalRequest, QuestionRequest } from '../types';
import { toolRequiresScopedRule, type PermissionRule } from './permissions';
import { redactDeep, redactText } from '../security/redact';
import { workspacesOverlap } from '../workspace';
import type { WorkspaceIdentity } from '../workspace-identity';

/** The outcome of an approval prompt: the decision plus an optional comment. */
export interface ApprovalResponse {
  decision: 'allow' | 'deny';
  /** Free-text note the user attached to the decision (max 2000 chars). */
  comment?: string;
}

interface PendingApproval extends ApprovalRequest {
  sessionId: string;
  resolve: (response: ApprovalResponse) => void;
}

interface PendingQuestion extends QuestionRequest {
  sessionId: string;
  resolve: (answer: string) => void;
  /** Labels exactly as emitted, kept server-side for old-tab recovery. */
  displayOptions?: string[];
  /** Labels issued by later listings, retained for the same recovery. */
  issuedLabels?: string[];
}

export type AnswerQuestionResult = 'resolved' | 'not-found' | 'answer-too-long';

export interface ActiveRun {
  sessionId: string;
  runId: string;
  /** Resolved workspace this run writes to; lets rewind exclude sibling sessions. */
  workspace?: string;
  /** Folder identity captured at run start; approval persistence re-verifies against it. */
  workspaceIdentity?: WorkspaceIdentity;
  controller: AbortController;
  startedAt: number;
  status: 'running' | 'completed' | 'error' | 'aborted';
  approvals: Map<string, PendingApproval>;
  questions: Map<string, PendingQuestion>;
  allowedTools: Set<string>;
  /** Scoped rules remembered by "always allow" during this run. */
  scopedRules: PermissionRule[];
  /** Messages submitted while a run was active; flushed between turns. */
  queuedMessages: string[];
}

const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;
const QUESTION_TIMEOUT_MS = 15 * 60 * 1000;

export class RunRegistry {
  private runs = new Map<string, ActiveRun>();
  private approvalTimeoutMs: number;
  private questionTimeoutMs: number;

  constructor(options: { approvalTimeoutMs?: number; questionTimeoutMs?: number } = {}) {
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS;
    this.questionTimeoutMs = options.questionTimeoutMs ?? QUESTION_TIMEOUT_MS;
  }

  start(
    sessionId: string,
    runId: string,
    workspace?: string,
    workspaceIdentity?: WorkspaceIdentity,
  ): ActiveRun {
    const existing = this.runs.get(sessionId);
    if (existing && existing.status === 'running') {
      throw new Error('A run is already active for this session.');
    }
    const run: ActiveRun = {
      sessionId,
      runId,
      workspace,
      workspaceIdentity,
      controller: new AbortController(),
      startedAt: Date.now(),
      status: 'running',
      approvals: new Map(),
      questions: new Map(),
      allowedTools: new Set(),
      scopedRules: [],
      queuedMessages: [],
    };
    this.runs.set(sessionId, run);
    return run;
  }

  get(sessionId: string): ActiveRun | undefined {
    return this.runs.get(sessionId);
  }

  isRunning(sessionId: string): boolean {
    const run = this.runs.get(sessionId);
    return !!run && run.status === 'running';
  }

  /**
   * True when a run of any other session is writing to the same folder.
   * Paths compare through their canonical keys, so spelling differences
   * (symlinked ancestors, trailing separators) cannot hide a shared
   * project folder. Runs started without a workspace never match.
   */
  isWorkspaceInUse(workspace: string, excludeSessionId?: string): boolean {
    for (const run of this.runs.values()) {
      if (run.status !== 'running' || run.sessionId === excludeSessionId) continue;
      if (run.workspace && workspacesOverlap(run.workspace, workspace)) return true;
    }
    return false;
  }

  /**
   * Queues a user message for delivery between turns of the active run.
   * Returns false when no run is active for the session.
   */
  queueUserMessage(sessionId: string, content: string): boolean {
    const run = this.runs.get(sessionId);
    // An aborted run still unwinding is not a delivery target: its loop
    // will not take another turn, so queued text would strand or persist
    // as an orphan. The caller gets a refusal and can retry as a fresh run.
    if (!run || run.status !== 'running' || run.controller.signal.aborted) return false;
    run.queuedMessages.push(content);
    return true;
  }

  /** Removes and returns the messages queued since the last turn boundary. */
  drainQueuedMessages(sessionId: string): string[] {
    const run = this.runs.get(sessionId);
    if (!run) return [];
    const drained = run.queuedMessages;
    run.queuedMessages = [];
    return drained;
  }

  abort(sessionId: string, runId?: string): boolean {
    const run = this.runs.get(sessionId);
    if (!run || run.status !== 'running' || run.controller.signal.aborted) return false;
    if (runId !== undefined && run.runId !== runId) return false;
    run.controller.abort();
    return true;
  }

  /**
   * Ends the run and returns steering queued after the loop's last drain,
   * captured atomically with the entry removal so a concurrent queue can
   * never slip between the check and the delete. Callers persist these
   * so accepted steering text never vanishes with the entry.
   */
  finish(sessionId: string, status: 'completed' | 'error' | 'aborted'): string[] {
    const run = this.runs.get(sessionId);
    if (!run) return [];
    run.status = status;
    for (const approval of run.approvals.values()) {
      approval.resolve({ decision: 'deny' });
    }
    for (const question of run.questions.values()) {
      question.resolve('');
    }
    run.approvals.clear();
    run.questions.clear();
    const leftover = run.queuedMessages;
    run.queuedMessages = [];
    // Drop the entry: finished runs are never restarted and keeping them
    // would grow the registry (and the scan surface) without bound.
    this.runs.delete(sessionId);
    return leftover;
  }

  requestApproval(
    sessionId: string,
    request: ApprovalRequest,
    signal: AbortSignal,
  ): Promise<ApprovalResponse> {
    const run = this.runs.get(sessionId);
    if (!run || run.status !== 'running') return Promise.resolve({ decision: 'deny' });
    if (signal.aborted) return Promise.resolve({ decision: 'deny' });

    return new Promise<ApprovalResponse>((resolve) => {
      const timerRef: { current?: NodeJS.Timeout } = {};
      const key = request.interactionId;
      const finish = (response: ApprovalResponse) => {
        clearTimeout(timerRef.current);
        signal.removeEventListener('abort', onAbort);
        // Exact-object cleanup: a reused callId's newer entry must survive.
        if (run.approvals.get(key) === pending) run.approvals.delete(key);
        resolve(response);
      };
      const onAbort = () => finish({ decision: 'deny' });
      const pending: PendingApproval = {
        ...request,
        sessionId,
        resolve: finish,
      };
      run.approvals.set(request.interactionId, pending);
      signal.addEventListener('abort', onAbort, { once: true });
      timerRef.current = setTimeout(() => finish({ decision: 'deny' }), this.approvalTimeoutMs);
    });
  }

  resolveApproval(
    sessionId: string,
    callId: string,
    interactionId: string,
    decision: 'allow' | 'deny',
    always = false,
    comment?: string,
    proposedRule?: PermissionRule | null,
  ): boolean {
    const run = this.runs.get(sessionId);
    if (!run) return false;
    const pending = run.approvals.get(interactionId);
    if (!pending || pending.callId !== callId || pending.interactionId !== interactionId) {
      return false;
    }
    if (always && decision === 'allow') {
      // Remember the scoped rule (command prefix / directory / domain)
      // for the rest of the run, not the bare tool: an "always allow"
      // on `bash(git status*)` must never also cover `curl evil.sh`. When
      // a scoped tool's proposal failed (workspace mismatch, unparseable
      // target), grant nothing rather than widening to the bare tool.
      if (proposedRule) run.scopedRules.push(proposedRule);
      else if (!toolRequiresScopedRule(pending.tool)) run.allowedTools.add(pending.tool);
    }
    pending.resolve({ decision, ...(comment ? { comment } : {}) });
    return true;
  }

  /** Rules remembered by "always allow" decisions during this run. */
  getScopedRules(sessionId: string): ReadonlyArray<PermissionRule> {
    return this.runs.get(sessionId)?.scopedRules ?? [];
  }

  /** Looks up a still-pending approval without resolving it. */
  getPendingApproval(
    sessionId: string,
    callId: string,
    interactionId: string,
  ): (ApprovalRequest & { sessionId: string }) | null {
    const pending = this.runs.get(sessionId)?.approvals.get(interactionId);
    if (!pending || pending.callId !== callId || pending.interactionId !== interactionId) {
      return null;
    }
    return {
      callId: pending.callId,
      interactionId: pending.interactionId,
      toolCallInstanceId: pending.toolCallInstanceId,
      tool: pending.tool,
      args: pending.args,
      reason: pending.reason,
      createdAt: pending.createdAt,
      // Server-only: the approvals route proposes rules from these.
      ruleArgs: pending.ruleArgs,
      sessionId: pending.sessionId,
    };
  }

  requestQuestion(
    sessionId: string,
    request: QuestionRequest,
    signal: AbortSignal,
    displayOptions?: string[],
  ): Promise<string> {
    const run = this.runs.get(sessionId);
    if (!run || run.status !== 'running') return Promise.resolve('');
    if (signal.aborted) return Promise.resolve('');

    return new Promise<string>((resolve) => {
      const timerRef: { current?: NodeJS.Timeout } = {};
      const key = request.interactionId;
      const finish = (answer: string) => {
        clearTimeout(timerRef.current);
        signal.removeEventListener('abort', onAbort);
        if (run.questions.get(key) === pending) run.questions.delete(key);
        resolve(answer);
      };
      const onAbort = () => finish('');
      const pending: PendingQuestion = {
        ...request,
        sessionId,
        resolve: finish,
        ...(displayOptions ? { displayOptions } : {}),
      };
      run.questions.set(request.interactionId, pending);
      signal.addEventListener('abort', onAbort, { once: true });
      timerRef.current = setTimeout(() => finish(''), this.questionTimeoutMs);
    });
  }

  answerQuestion(
    sessionId: string,
    callId: string,
    interactionId: string,
    answer: string,
    optionId?: unknown,
    secrets?: ReadonlyArray<string>,
  ): AnswerQuestionResult {
    // Scoped to one session's run and the exact interaction: a reused
    // callId in another run/session can never receive this answer.
    const pending = this.runs.get(sessionId)?.questions.get(interactionId);
    if (!pending || pending.callId !== callId || pending.interactionId !== interactionId) {
      return 'not-found';
    }
    // A matching stable ID resolves the exact raw option regardless of
    // label length; malformed IDs simply fail this step and fall through
    // to the literal paths, never mapping a label to a raw option.
    if (typeof optionId === 'string' && pending.optionIds) {
      const index = pending.optionIds.indexOf(optionId);
      const rawOption = index >= 0 ? pending.options?.[index] : undefined;
      if (rawOption !== undefined) {
        pending.resolve(rawOption);
        return 'resolved';
      }
    }
    if (answer.length <= 8_000) {
      pending.resolve(answer);
      return 'resolved';
    }
    // Old-tab recovery: an expanded display label over the literal limit
    // resolves as the literal submitted text (never mapped to raw), from
    // either the captured emission labels or current-secrets labels.
    const trimmed = answer.trim();
    const currentLabels = (pending.options ?? []).map((option) =>
      redactText(option, { secrets: secrets ?? [] }),
    );
    const labels = [
      ...(pending.displayOptions ?? []),
      ...currentLabels,
      ...(pending.issuedLabels ?? []),
    ];
    if (labels.some((label) => label.trim() === trimmed)) {
      pending.resolve(answer);
      return 'resolved';
    }
    return 'answer-too-long';
  }

  /**
   * Lists pending interactions with response-time redaction. Listing also
   * retains each question's currently-redacted labels server-side so a
   * client that received a label can still answer after a later rotation;
   * treat listing as issuance, not a pure read. Retained labels dedupe and
   * are discarded with the pending question.
   */
  listPending(
    sessionId: string,
    secrets: ReadonlyArray<string> = [],
  ): { approvals: ApprovalRequest[]; questions: QuestionRequest[] } {
    const run = this.runs.get(sessionId);
    return {
      // Response-time redaction with the caller's current secret set: a
      // credential added while the approval sits pending must not ride
      // out in the rehydrated list. Pending state itself is untouched.
      approvals: run
        ? [...run.approvals.values()].map(
            ({ resolve: _resolve, ruleArgs: _ruleArgs, ...rest }) => ({
              ...rest,
              args: redactDeep(rest.args, { secrets }),
              reason: redactText(rest.reason, { secrets }),
            }),
          )
        : [],
      questions: run
        ? [...run.questions.values()].map((pendingQuestion) => {
            const {
              resolve: _resolve,
              displayOptions: _displayOptions,
              issuedLabels: _issuedLabels,
              ...rest
            } = pendingQuestion;
            const options = rest.options?.map((option) => redactText(option, { secrets }));
            // Retain issued labels server-side: a later secret change can
            // make this exact label match neither the captured emission
            // labels nor current-secrets labels at answer time.
            if (options) {
              pendingQuestion.issuedLabels ??= [];
              for (const label of options) {
                if (!pendingQuestion.issuedLabels.includes(label)) {
                  pendingQuestion.issuedLabels.push(label);
                }
              }
            }
            return {
              ...rest,
              question: redactText(rest.question, { secrets }),
              options,
            };
          })
        : [],
    };
  }
}

declare global {
  var __harnessRunRegistry: RunRegistry | undefined;
}

export function getRunRegistry(): RunRegistry {
  if (!globalThis.__harnessRunRegistry) {
    globalThis.__harnessRunRegistry = new RunRegistry();
  }
  return globalThis.__harnessRunRegistry;
}
