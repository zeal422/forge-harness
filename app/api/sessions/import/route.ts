import {
  apiError,
  assertSameOrigin,
  BodyTooLargeError,
  json,
  parseJsonBody,
  safeJsonBody,
} from '@/lib/api';
import { effectiveBodyLimit, isVercelDeployment } from '@/lib/deploy-target';
import { fitSessionResponse, sessionWrapperOverheadBytes } from '@/lib/session-response';
import { collectGuardedSecrets } from '@/lib/agent/run-secrets';
import { getStore } from '@/lib/db';
import { normalizeImportedSessionFields } from '@/lib/import-normalization';
import { getProviderPreset } from '@/lib/providers/registry';
import { fitsImageBudget, MAX_MESSAGE_BODY_BYTES, sanitizeImages } from '@/lib/agent/images';
import type { MessageMeta, TokenUsage, TodoItem, ToolName, ToolStatus } from '@/lib/types';
export const maxDuration = 300;

/**
 * Restores a session from the JSON form of /api/sessions/:id/export?format=json.
 * The payload is treated as untrusted input: every field is validated before
 * a row is written, and identifiers are regenerated so an import can never
 * collide with rows from the database it came from.
 */

const TOOL_NAMES: readonly string[] = [
  'bash',
  'read_file',
  'write_file',
  'edit_file',
  'list_dir',
  'glob',
  'grep',
  'web_search',
  'fetch_url',
  'todo_write',
  'ask_user',
  'subagent',
  'skill',
];
const STATUSES: readonly string[] = [
  'running',
  'awaiting_approval',
  'waiting',
  'success',
  'error',
  'denied',
  'interrupted',
];
const MAX_MESSAGES = 10_000;
const MAX_TOOL_CALLS_PER_MESSAGE = 200;
// Per-field storage caps matched to the live system maxima (user prompts
// cap at 100k, bash capture at 200k), applied on every deployment so a
// repeated import cannot store unbounded field lengths. Assistant text
// has no live cap (a long model reply can exceed the user cap), so its
// import ceiling is higher; tool args ceiling sits at the hosted body
// limit, above the live edit_file maxima (old+new strings at 1M each).
const MAX_IMPORTED_CONTENT_CHARS = 100_000;
const MAX_IMPORTED_ASSISTANT_CONTENT_CHARS = 1_000_000;
const MAX_IMPORTED_RESULT_CHARS = 200_000;
const MAX_IMPORTED_DATA_CHARS = 200_000;
const MAX_IMPORTED_ARGS_CHARS = 4_000_000;
const MAX_IMPORTED_META_ERROR_CHARS = 200_000;
const MAX_IMPORTED_TODO_CHARS = 4_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function POST(req: Request) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;

  const localLimit = 32 * 1024 * 1024;
  let body: Record<string, unknown>;
  if (isVercelDeployment()) {
    const limit = effectiveBodyLimit(localLimit);
    try {
      body = await parseJsonBody(req, { maxBytes: limit });
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        return apiError(`Request body exceeds the ${Math.round(limit / 1_000_000)} MB limit.`, 413);
      }
      throw error;
    }
  } else {
    const parsed = await safeJsonBody(req, { maxBytes: localLimit });
    if (parsed === null) return apiError('Invalid request body.', 400);
    body = parsed;
  }
  if (body.format !== 'forge-session' || body.version !== 1) {
    return apiError('Unsupported session payload; expected format "forge-session" version 1.');
  }
  const sessionPart = body.session;
  const messages = body.messages;
  if (!isRecord(sessionPart) || !Array.isArray(messages)) {
    return apiError('Payload must contain a session object and a messages array.');
  }
  if (messages.length > MAX_MESSAGES) {
    return apiError(`Refusing to import more than ${MAX_MESSAGES} messages.`);
  }

  const title =
    typeof sessionPart.title === 'string' && sessionPart.title.trim()
      ? sessionPart.title.slice(0, 200)
      : 'Imported session';
  const {
    model,
    providerId: importedProviderId,
    permissionMode,
    systemPrompt,
  } = normalizeImportedSessionFields(sessionPart, isVercelDeployment());
  // An unknown provider falls back to the create-session default instead
  // of persisting a session that can never resolve an adapter to send.
  const providerId =
    importedProviderId && getProviderPreset(importedProviderId) ? importedProviderId : undefined;

  // Validate the whole transcript before writing anything, so a malformed
  // payload never leaves a half-imported session behind.
  type DraftCall = {
    tool: ToolName;
    args: Record<string, unknown>;
    status: ToolStatus;
    result: string | null;
    data: unknown;
    durationMs: number | null;
  };
  type DraftMessage = {
    role: 'user' | 'assistant' | 'system';
    content: string;
    meta: MessageMeta;
    toolCalls: DraftCall[];
  };
  const drafts: DraftMessage[] = [];
  for (const raw of messages) {
    if (!isRecord(raw)) return apiError('Every message must be an object.');
    if (raw.role !== 'user' && raw.role !== 'assistant' && raw.role !== 'system') {
      return apiError('Message role must be user, assistant or system.');
    }
    const content = typeof raw.content === 'string' ? raw.content : '';
    const contentCap =
      raw.role === 'assistant' ? MAX_IMPORTED_ASSISTANT_CONTENT_CHARS : MAX_IMPORTED_CONTENT_CHARS;
    if (content.length > contentCap) {
      return apiError(`Message content exceeds the ${contentCap} character import limit.`, 413);
    }
    // Meta is rebuilt field by field (never cast verbatim): unknown keys
    // are dropped, usage keeps only finite counters, and images go
    // through the same sanitizer as live sends (count, type, and
    // per-image byte caps) instead of arriving as an unbounded blob.
    const meta: MessageMeta = {};
    if (isRecord(raw.meta)) {
      if (isRecord(raw.meta.usage)) {
        const usage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
        for (const field of ['promptTokens', 'completionTokens', 'totalTokens'] as const) {
          const value = raw.meta.usage[field];
          if (typeof value === 'number' && Number.isFinite(value)) usage[field] = value;
        }
        meta.usage = usage;
      }
      if (typeof raw.meta.durationMs === 'number' && Number.isFinite(raw.meta.durationMs)) {
        meta.durationMs = raw.meta.durationMs;
      }
      if (typeof raw.meta.error === 'string') {
        if (raw.meta.error.length > MAX_IMPORTED_META_ERROR_CHARS) {
          return apiError(
            `Message error exceeds the ${MAX_IMPORTED_META_ERROR_CHARS} character import limit.`,
            413,
          );
        }
        meta.error = raw.meta.error;
      }
      if (typeof raw.meta.model === 'string') meta.model = raw.meta.model.slice(0, 200);
      if (raw.meta.images !== undefined) {
        const sanitized = sanitizeImages(raw.meta.images);
        if ('error' in sanitized) return apiError(sanitized.error, 400);
        // Per-image caps alone allow totals the live send route rejects
        // at its body limit; imports enforce the same cumulative budget.
        if (!fitsImageBudget(sanitized.images, effectiveBodyLimit(MAX_MESSAGE_BODY_BYTES))) {
          return apiError('Message images exceed the message size limit.', 413);
        }
        if (sanitized.images.length > 0) meta.images = sanitized.images;
      }
    }
    const rawCalls = Array.isArray(raw.toolCalls) ? raw.toolCalls : [];
    if (rawCalls.length > MAX_TOOL_CALLS_PER_MESSAGE) {
      return apiError(`A message may import at most ${MAX_TOOL_CALLS_PER_MESSAGE} tool calls.`);
    }
    const toolCalls: DraftCall[] = [];
    for (const call of rawCalls) {
      if (!isRecord(call)) return apiError('Every tool call must be an object.');
      if (typeof call.tool !== 'string' || !TOOL_NAMES.includes(call.tool)) {
        return apiError(`Unknown tool "${String(call.tool)}" in payload.`);
      }
      if (typeof call.status !== 'string' || !STATUSES.includes(call.status)) {
        return apiError(`Unknown tool status "${String(call.status)}" in payload.`);
      }
      const result = typeof call.result === 'string' ? call.result : null;
      if (result !== null && result.length > MAX_IMPORTED_RESULT_CHARS) {
        return apiError(
          `Tool result exceeds the ${MAX_IMPORTED_RESULT_CHARS} character import limit.`,
          413,
        );
      }
      const data = call.data ?? null;
      if (data !== null && JSON.stringify(data).length > MAX_IMPORTED_DATA_CHARS) {
        return apiError(
          `Tool data exceeds the ${MAX_IMPORTED_DATA_CHARS} character import limit.`,
          413,
        );
      }
      const args = isRecord(call.args) ? call.args : {};
      if (JSON.stringify(args).length > MAX_IMPORTED_ARGS_CHARS) {
        return apiError(
          `Tool args exceeds the ${MAX_IMPORTED_ARGS_CHARS} character import limit.`,
          413,
        );
      }
      toolCalls.push({
        tool: call.tool as ToolName,
        args,
        // No live run exists after import, so in-flight statuses normalize to interrupted.
        status: (STATUSES.indexOf(call.status) < 3 ? 'interrupted' : call.status) as ToolStatus,
        result,
        data,
        durationMs: typeof call.durationMs === 'number' ? call.durationMs : null,
      });
    }
    drafts.push({ role: raw.role, content, meta, toolCalls });
  }
  if (Array.isArray(sessionPart.todos)) {
    for (const todo of sessionPart.todos) {
      if (
        isRecord(todo) &&
        typeof todo.content === 'string' &&
        todo.content.length > MAX_IMPORTED_TODO_CHARS
      ) {
        return apiError(
          `Todo content exceeds the ${MAX_IMPORTED_TODO_CHARS} character import limit.`,
          413,
        );
      }
    }
  }

  const todos: TodoItem[] = Array.isArray(sessionPart.todos)
    ? sessionPart.todos
        .filter(isRecord)
        .filter((todo) => typeof todo.content === 'string')
        .map((todo) => ({
          id: typeof todo.id === 'string' ? todo.id : crypto.randomUUID(),
          content: String(todo.content),
          status:
            todo.status === 'completed' || todo.status === 'in_progress'
              ? todo.status
              : ('pending' as const),
        }))
    : [];

  const store = getStore();
  const session = store.createSession({
    title,
    model,
    providerId,
    permissionMode,
    systemPrompt,
  });
  for (const draft of drafts) {
    const message = store.appendMessage(session.id, draft.role, draft.content, draft.meta);
    for (const call of draft.toolCalls) {
      const record = store.addToolCall({
        sessionId: session.id,
        messageId: message.id,
        tool: call.tool,
        args: call.args,
        status: call.status,
      });
      store.updateToolCall(record.id, {
        status: call.status,
        result: call.result,
        data: call.data,
        durationMs: call.durationMs,
      });
    }
  }
  if (todos.length > 0) store.setTodos(session.id, todos);

  return json(
    {
      ok: true,
      session: fitSessionResponse(
        store.getSession(session.id)!,
        undefined,
        sessionWrapperOverheadBytes({ ok: true, session: {} }),
        collectGuardedSecrets(store),
      ).session,
    },
    { status: 201 },
  );
}
