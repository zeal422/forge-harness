import type {
  ApprovalRequest,
  QuestionRequest,
  RunStats,
  SessionDetail,
  SessionSummary,
} from './types';
import { isVercelDeployment } from './deploy-target';
import { redactContextSummaryContent, redactStoredToolCall } from './agent/run-secrets';
import { redactIncompleteCredentialTail, redactText } from './security/redact';

/**
 * Closed-budget session serialization for Vercel mode. The platform caps
 * non-streamed responses at 4.5 MB, so session-bearing responses serialize
 * through here under the predicate: measure first and return untouched when
 * it fits; otherwise omit images, keep the newest 500 messages and 200
 * todos, then apply the fixed drop order until the output is at or under
 * the budget for every input shape. With the predicate false every function
 * returns its input unchanged.
 */
export const SESSION_RESPONSE_BUDGET_BYTES = 4_000_000;

const GENERIC_STRING_CAP = 4_000;
const MAX_TODOS = 200;
const MAX_MESSAGES = 500;
const MAX_PENDING = 20;
const MAX_TOOL_CALLS_PER_MESSAGE = 50;
const TRUNCATED_MARKER = '...[truncated]...';

const encoder = new TextEncoder();

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

function serializedByteLength(value: unknown): number {
  return byteLength(JSON.stringify(value));
}

function sliceString(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  let out = value.slice(0, maxChars);
  // Never end on a lone high surrogate: it would encode as replacement noise.
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}

function middleTruncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const room = Math.max(0, maxChars - TRUNCATED_MARKER.length);
  const head = Math.ceil(room / 2);
  const tail = room - head;
  let headPart = value.slice(0, head);
  const headLast = headPart.charCodeAt(headPart.length - 1);
  if (headLast >= 0xd800 && headLast <= 0xdbff) headPart = headPart.slice(0, -1);
  let tailPart = value.slice(-tail);
  const tailFirst = tailPart.charCodeAt(0);
  if (tailFirst >= 0xdc00 && tailFirst <= 0xdfff) tailPart = tailPart.slice(1);
  return headPart + TRUNCATED_MARKER + tailPart;
}

/** Caps every string inside a JSON-shaped value, in place, at `cap` chars. */
function capStringsDeep(value: unknown, cap: number): void {
  // Callers pass objects and recursion pre-checks strings in place, so a
  // top-level string never reaches here; it would fall through as a no-op.
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      if (typeof item === 'string') value[i] = sliceString(item, cap);
      else capStringsDeep(item, cap);
    }
    return;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      const item = record[key];
      if (typeof item === 'string') record[key] = sliceString(item, cap);
      else capStringsDeep(item, cap);
    }
  }
}

function middleTruncateDeep(value: unknown, cap: number): void {
  if (typeof value === 'string') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      if (typeof item === 'string') value[i] = middleTruncate(item, cap);
      else middleTruncateDeep(item, cap);
    }
    return;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      const item = record[key];
      if (typeof item === 'string') record[key] = middleTruncate(item, cap);
      else middleTruncateDeep(item, cap);
    }
  }
}

const KNOWN_META_KEYS = ['usage', 'durationMs', 'error', 'model', 'images'] as const;

/**
 * Keeps only known stats fields. Stray keys ride the stats JSON spread in
 * the row mapper and would otherwise survive even the terminal shell,
 * breaking its bounded-by-construction argument.
 */
function projectStats(stats: RunStats): RunStats {
  return {
    promptTokens: stats.promptTokens,
    completionTokens: stats.completionTokens,
    totalTokens: stats.totalTokens,
    toolCalls: stats.toolCalls,
    turns: stats.turns,
    durationMs: stats.durationMs,
    costUsd: stats.costUsd,
    ...(stats.providerId !== undefined ? { providerId: stats.providerId } : {}),
    ...(stats.model !== undefined ? { model: stats.model } : {}),
  };
}

function enforceSchemaMaxima(detail: SessionDetail): void {
  detail.title = sliceString(detail.title, 200);
  detail.model = sliceString(detail.model, 120);
  detail.providerId = sliceString(detail.providerId, 60);
  if (detail.projectId) detail.projectId = sliceString(detail.projectId, 128);
  if (detail.workspacePath) detail.workspacePath = sliceString(detail.workspacePath, 4096);
  if (detail.systemPrompt !== null) {
    detail.systemPrompt = sliceString(detail.systemPrompt, 20_000);
  }
  detail.stats = projectStats(detail.stats);
  if (detail.stats.model !== undefined) detail.stats.model = sliceString(detail.stats.model, 120);
  if (detail.stats.providerId !== undefined) {
    detail.stats.providerId = sliceString(detail.stats.providerId, 60);
  }
  for (const message of detail.messages) {
    const meta: Record<string, unknown> = {};
    for (const key of KNOWN_META_KEYS) {
      if (key in message.meta) meta[key] = (message.meta as Record<string, unknown>)[key];
    }
    message.meta = meta as SessionDetail['messages'][number]['meta'];
  }
}

export interface PendingInteractions {
  approvals: ApprovalRequest[];
  questions: QuestionRequest[];
}

/**
 * Byte overhead of a route wrapper around the session payload (for example
 * `{ ok: true, session: ... }` on import), measured with an empty session
 * placeholder so the total response respects the same closed budget.
 */
export function sessionWrapperOverheadBytes(
  wrapperWithEmptySession: Record<string, unknown>,
): number {
  return byteLength(JSON.stringify(wrapperWithEmptySession)) - 2;
}

/**
 * Redacts stored title, system prompt, todos, every message body,
 * `meta.error` strings, and tool calls on targeted shallow copies.
 * Assistant and `<context-summary>` bodies additionally get the opt-in
 * incomplete-tail guard; ordinary user/system bodies only standard
 * redaction. Stored rows are never mutated by read copies, and the
 * ordinary `read_file` exemption stays inside `redactStoredToolCall`.
 * Provider replay state in `meta.reasoningContent`, `meta.thinkingBlocks`,
 * and `meta.responsesOutput` is stripped outright: it exists only for
 * server-side protocol replay, never for clients.
 * Unchanged messages keep their object identity.
 */
export function redactedSessionCopy(
  detail: SessionDetail,
  secrets: ReadonlyArray<string>,
): SessionDetail {
  return {
    ...detail,
    title: redactText(detail.title, { secrets }),
    systemPrompt:
      detail.systemPrompt === null ? null : redactText(detail.systemPrompt, { secrets }),
    todos: detail.todos.map((todo) => {
      const content = redactText(todo.content, { secrets });
      return content === todo.content ? todo : { ...todo, content };
    }),
    messages: detail.messages.map((message) => {
      const content = message.content.startsWith('<context-summary>')
        ? redactContextSummaryContent(message.content, secrets)
        : message.role === 'assistant'
          ? redactIncompleteCredentialTail(redactText(message.content, { secrets }), secrets)
          : redactText(message.content, { secrets });
      const redactedError =
        message.meta.error === undefined ? undefined : redactText(message.meta.error, { secrets });
      let meta =
        redactedError !== undefined && redactedError !== message.meta.error
          ? { ...message.meta, error: redactedError }
          : message.meta;
      if (
        meta.reasoningContent !== undefined ||
        meta.thinkingBlocks !== undefined ||
        meta.responsesOutput !== undefined
      ) {
        meta = { ...meta };
        delete meta.reasoningContent;
        delete meta.thinkingBlocks;
        delete meta.responsesOutput;
      }
      const toolCalls = message.toolCalls.map((call) => redactStoredToolCall(call, secrets));
      return content === message.content &&
        meta === message.meta &&
        toolCalls.every((call, index) => call === message.toolCalls[index])
        ? message
        : { ...message, content, meta, toolCalls };
    }),
  };
}

/**
 * Fits one session response (the `{ session, pending }` GET shape; pass no
 * pending for PATCH, rewind, and import shapes) into the response budget.
 * `wrapperOverheadBytes` accounts for route fields serialized around the
 * session so the whole response body respects the budget, not just it.
 */
export function fitSessionResponse(
  detail: SessionDetail,
  pending?: PendingInteractions,
  wrapperOverheadBytes = 0,
  secrets?: ReadonlyArray<string>,
): { session: SessionDetail; pending?: PendingInteractions } {
  // With secrets supplied (including an empty array) the session is
  // redacted on copies in both deployment modes; without them the
  // previous return-the-input and working-clone behavior is unchanged.
  const source = secrets === undefined ? detail : redactedSessionCopy(detail, secrets);
  if (!isVercelDeployment()) {
    return pending === undefined ? { session: source } : { session: source, pending };
  }

  const fitted = structuredClone(source);
  const fittedPending: PendingInteractions | undefined = pending
    ? structuredClone(pending)
    : undefined;

  const measure = (): number =>
    byteLength(
      JSON.stringify(
        fittedPending ? { session: fitted, pending: fittedPending } : { session: fitted },
      ),
    ) + wrapperOverheadBytes;

  enforceSchemaMaxima(fitted);
  if (measure() <= SESSION_RESPONSE_BUDGET_BYTES) {
    return fittedPending ? { session: fitted, pending: fittedPending } : { session: fitted };
  }

  // 1. Omit images entirely; the client renders nothing for absent images.
  // This precedes the count caps so one oversized image alone never costs
  // whole messages.
  for (const message of fitted.messages) {
    delete message.meta.images;
  }
  if (measure() <= SESSION_RESPONSE_BUDGET_BYTES) {
    return fittedPending ? { session: fitted, pending: fittedPending } : { session: fitted };
  }

  // Still over budget: apply the count caps before any per-message loop so
  // loop cost stays bounded, then re-measure before dropping finer detail.
  if (fitted.messages.length > MAX_MESSAGES) {
    fitted.messages = fitted.messages.slice(-MAX_MESSAGES);
  }
  if (fitted.todos.length > MAX_TODOS) {
    fitted.todos = fitted.todos.slice(-MAX_TODOS);
  }
  if (measure() <= SESSION_RESPONSE_BUDGET_BYTES) {
    return fittedPending ? { session: fitted, pending: fittedPending } : { session: fitted };
  }

  // 2. Truncate oldest tool payloads first (args, data, result). The
  // per-message tool-call count cap is also a drop-order step, applied only
  // while still over budget, never as unconditional schema enforcement.
  // Byte deltas per message keep this linear: re-stringifying the whole
  // payload after each message is quadratic in the message count.
  let total = measure();
  for (const message of fitted.messages) {
    const beforeBytes = serializedByteLength(message);
    if (message.toolCalls.length > MAX_TOOL_CALLS_PER_MESSAGE) {
      message.toolCalls = message.toolCalls.slice(-MAX_TOOL_CALLS_PER_MESSAGE);
    }
    for (const call of message.toolCalls) {
      middleTruncateDeep(call.args, GENERIC_STRING_CAP);
      if (typeof call.data === 'string') {
        call.data = middleTruncate(call.data, GENERIC_STRING_CAP);
      } else {
        middleTruncateDeep(call.data, GENERIC_STRING_CAP);
      }
      if (typeof call.result === 'string') {
        call.result = middleTruncate(call.result, GENERIC_STRING_CAP);
      }
    }
    total -= beforeBytes - serializedByteLength(message);
    if (total <= SESSION_RESPONSE_BUDGET_BYTES) {
      return fittedPending ? { session: fitted, pending: fittedPending } : { session: fitted };
    }
  }

  // 3. Cap pending counts and truncate pending strings.
  if (fittedPending) {
    fittedPending.approvals = fittedPending.approvals.slice(-MAX_PENDING);
    fittedPending.questions = fittedPending.questions.slice(-MAX_PENDING);
    for (const approval of fittedPending.approvals) {
      middleTruncateDeep(approval.args, GENERIC_STRING_CAP);
      approval.reason = sliceString(approval.reason, GENERIC_STRING_CAP);
    }
    for (const question of fittedPending.questions) {
      question.question = sliceString(question.question, GENERIC_STRING_CAP);
      if (question.options) {
        question.options = question.options.map((option) =>
          sliceString(option, GENERIC_STRING_CAP),
        );
      }
    }
    if (measure() <= SESSION_RESPONSE_BUDGET_BYTES) {
      return { session: fitted, pending: fittedPending };
    }
  }

  // 4. Generic string caps, oldest first.
  total = measure();
  for (const message of fitted.messages) {
    const beforeBytes = serializedByteLength(message);
    message.content = middleTruncate(message.content, GENERIC_STRING_CAP);
    capStringsDeep(message.meta, GENERIC_STRING_CAP);
    total -= beforeBytes - serializedByteLength(message);
    if (total <= SESSION_RESPONSE_BUDGET_BYTES) {
      return fittedPending ? { session: fitted, pending: fittedPending } : { session: fitted };
    }
  }
  for (const todo of fitted.todos) {
    todo.content = sliceString(todo.content, GENERIC_STRING_CAP);
  }
  if (fittedPending) {
    capStringsDeep(fittedPending, GENERIC_STRING_CAP);
  }
  if (measure() <= SESSION_RESPONSE_BUDGET_BYTES) {
    return fittedPending ? { session: fitted, pending: fittedPending } : { session: fitted };
  }

  // 5. Drop oldest messages until it fits or one remains. Each removal
  // shrinks the serialized array by the entry bytes plus its comma.
  total = measure();
  while (fitted.messages.length > 1 && total > SESSION_RESPONSE_BUDGET_BYTES) {
    total -= serializedByteLength(fitted.messages.shift()!) + 1;
  }
  if (total <= SESSION_RESPONSE_BUDGET_BYTES) {
    return fittedPending ? { session: fitted, pending: fittedPending } : { session: fitted };
  }

  // 6. Drop oldest todos until it fits or one remains, then truncate
  // systemPrompt. `total` is still exact: only tracked removals happened
  // since the step-5 measure.
  while (fitted.todos.length > 1 && total > SESSION_RESPONSE_BUDGET_BYTES) {
    total -= serializedByteLength(fitted.todos.shift()!) + 1;
  }
  if (fitted.systemPrompt !== null) {
    fitted.systemPrompt = sliceString(fitted.systemPrompt, GENERIC_STRING_CAP);
  }
  if (measure() <= SESSION_RESPONSE_BUDGET_BYTES) {
    return fittedPending ? { session: fitted, pending: fittedPending } : { session: fitted };
  }

  // 7. Hard-truncate the newest message until it fits.
  const newest = fitted.messages[fitted.messages.length - 1];
  if (newest) {
    let cap = GENERIC_STRING_CAP;
    while (measure() > SESSION_RESPONSE_BUDGET_BYTES && cap >= 64) {
      newest.content = middleTruncate(newest.content, cap);
      for (const call of newest.toolCalls) {
        middleTruncateDeep(call.args, cap);
        middleTruncateDeep(call.data, cap);
        if (typeof call.result === 'string') call.result = middleTruncate(call.result, cap);
      }
      cap = Math.floor(cap / 2);
    }
  }
  if (measure() <= SESSION_RESPONSE_BUDGET_BYTES) {
    return fittedPending ? { session: fitted, pending: fittedPending } : { session: fitted };
  }

  // 8. Terminal shell: every field present, arrays empty. Every preserved
  // string was already schema-capped above and the arrays are now empty, so
  // this shape is bounded by construction and always fits.
  fitted.messages = [];
  fitted.todos = [];
  fitted.systemPrompt =
    fitted.systemPrompt === null ? null : sliceString(fitted.systemPrompt, GENERIC_STRING_CAP);
  if (fittedPending) {
    fittedPending.approvals = [];
    fittedPending.questions = [];
  }
  return fittedPending ? { session: fitted, pending: fittedPending } : { session: fitted };
}

/** Fits a session-list response into the same budget, dropping oldest last. */
export function fitSessionList(
  summaries: SessionSummary[],
  secrets?: ReadonlyArray<string>,
): SessionSummary[] {
  // With secrets supplied (including an empty array) titles redact on
  // copies in both deployment modes; without them the previous
  // return-the-input and working-clone behavior is unchanged.
  const source =
    secrets === undefined
      ? summaries
      : summaries.map((summary) => {
          const title = redactText(summary.title, { secrets });
          return title === summary.title ? summary : { ...summary, title };
        });
  if (!isVercelDeployment()) return source;
  const fitted = structuredClone(source);
  for (const summary of fitted) {
    summary.title = sliceString(summary.title, 200);
    summary.model = sliceString(summary.model, 120);
    summary.providerId = sliceString(summary.providerId, 60);
    if (summary.projectId) summary.projectId = sliceString(summary.projectId, 128);
    if (summary.workspacePath) summary.workspacePath = sliceString(summary.workspacePath, 4096);
    summary.stats = projectStats(summary.stats);
    if (summary.stats.model !== undefined)
      summary.stats.model = sliceString(summary.stats.model, 120);
    if (summary.stats.providerId !== undefined) {
      summary.stats.providerId = sliceString(summary.stats.providerId, 60);
    }
  }
  // Subtractive accounting: re-measuring the whole list per pop is quadratic.
  let total = byteLength(JSON.stringify({ sessions: fitted }));
  while (fitted.length > 1 && total > SESSION_RESPONSE_BUDGET_BYTES) {
    const removed = fitted.pop()!;
    total -= byteLength(JSON.stringify(removed)) + 1;
  }
  return fitted;
}
