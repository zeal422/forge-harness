import type { ToolName, ToolStatus } from '../types';
import type { AgentMessage } from './types';
import type { RunDeps } from './run-types';
import { safeEmit } from './history';
import { redactToolArgs } from './run-secrets';
import { redactText } from '../security/redact';

/**
 * Shared early-exit result path: persist, emit `tool_result` with the
 * durable instance id, and return the model-facing history entry. The
 * executing tool's own completion path stays in tool-execution because it
 * interleaves hooks and the question_answered terminal event.
 *
 * Every rejection surface passes through here, so output, arguments, and
 * the provider-supplied tool name are redacted with the refreshed secret
 * collection before persistence, emission, or history. Callers may
 * pre-redact; re-redaction is idempotent. The refresh callback unions
 * retained observed secrets and never throws (see run-secrets), and a
 * throwing callback degrades to shape-only redaction, not raw output.
 * The masked name is also written back to the row tool column, covering
 * secrets learned while waiting after the row was inserted.
 */
export function rejectToolCall(
  deps: RunDeps,
  persist: boolean,
  persistId: string,
  callId: string,
  toolCallInstanceId: string,
  toolName: ToolName,
  status: Extract<ToolStatus, 'error' | 'denied'>,
  output: string,
  refreshSecrets?: () => ReadonlyArray<string>,
  args?: Record<string, unknown>,
): AgentMessage {
  let secrets: ReadonlyArray<string> = [];
  try {
    secrets = refreshSecrets?.() ?? [];
  } catch {
    secrets = [];
  }
  const safeToolName = redactText(toolName, { secrets }) as ToolName;
  const safeOutput = redactText(output, { secrets });
  const safeArgs = args === undefined ? undefined : redactToolArgs(args, secrets);
  if (persist) {
    deps.store!.updateToolCall(persistId, {
      status,
      tool: safeToolName,
      ...(safeArgs !== undefined ? { args: safeArgs } : {}),
      result: safeOutput,
      durationMs: 0,
    });
  }
  safeEmit(deps.emit, {
    type: 'tool_result',
    callId,
    toolCallInstanceId,
    tool: safeToolName,
    status,
    output: safeOutput,
    durationMs: 0,
  });
  return { role: 'tool', toolCallId: callId, name: safeToolName, content: safeOutput };
}
