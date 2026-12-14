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
import { getStore } from '@/lib/db';
import { normalizeImportedSessionFields } from '@/lib/import-normalization';
import type { MessageMeta, TodoItem, ToolName, ToolStatus } from '@/lib/types';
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
];
const TOOL_STATUSES: readonly string[] = [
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
  const { model, providerId, permissionMode, systemPrompt } = normalizeImportedSessionFields(
    sessionPart,
    isVercelDeployment(),
  );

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
    const meta = isRecord(raw.meta) ? (raw.meta as MessageMeta) : {};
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
      if (typeof call.status !== 'string' || !TOOL_STATUSES.includes(call.status)) {
        return apiError(`Unknown tool status "${String(call.status)}" in payload.`);
      }
      toolCalls.push({
        tool: call.tool as ToolName,
        args: isRecord(call.args) ? call.args : {},
        status: call.status as ToolStatus,
        result: typeof call.result === 'string' ? call.result : null,
        data: call.data ?? null,
        durationMs: typeof call.durationMs === 'number' ? call.durationMs : null,
      });
    }
    drafts.push({ role: raw.role, content, meta, toolCalls });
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
      ).session,
    },
    { status: 201 },
  );
}
