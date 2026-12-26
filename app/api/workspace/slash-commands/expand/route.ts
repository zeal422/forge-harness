import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import {
  COMMANDS_DIRNAME,
  COMMAND_NAME_PATTERN,
  findWorkspaceCommand,
  loadWorkspaceCommands,
} from '@/lib/agent/custom-commands';
import { expandSlashTemplate } from '@/lib/client/slash';
import { getStore } from '@/lib/db';
import { resolveWorkspaceForSession } from '@/lib/session-workspace';

export const maxDuration = 300;

/** Same content limit as the messages route: an expansion past it could
 * never be sent, so it is refused before the string is built. */
const MAX_EXPANDED_CHARS = 100_000;

const expandSchema = z.object({
  sessionId: z.string().trim().min(1),
  name: z.string(),
  args: z.string().default(''),
});

/**
 * POST: re-loads the session workspace's custom commands and expands one
 * template with the raw argument string. Re-loading at invoke time means
 * a file edited, invalidated, or deleted since the palette loaded fails
 * cleanly here instead of running stale content.
 */
export async function POST(req: Request) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const body = await safeJsonBody(req);
  if (body === null) return apiError('Request body is too large.', 413);
  const parsed = validate(expandSchema, body);
  if (!parsed.success) return apiError(parsed.error);
  const { sessionId, args } = parsed.data;
  const name = parsed.data.name.trim();
  if (!COMMAND_NAME_PATTERN.test(name)) {
    return apiError(`Unknown custom command /${name || '(missing)'}.`, 404);
  }
  const session = getStore().getSession(sessionId);
  if (!session) return apiError('Session not found.', 404);
  let workspace: string;
  try {
    workspace = resolveWorkspaceForSession(getStore(), session);
  } catch (error) {
    return apiError(error instanceof Error ? error.message : 'Workspace unavailable.', 400);
  }
  const { commands, errors } = loadWorkspaceCommands(workspace);
  const command = findWorkspaceCommand(commands, name);
  if (!command) {
    // Exact file prefix only: a loose substring match could surface an
    // unrelated discovery error that merely mentions the name.
    const problem = errors.find((error) => error.startsWith(`${COMMANDS_DIRNAME}/${name}.md:`));
    return apiError(
      problem ?? `Unknown custom command /${name}. It may have been removed or become invalid.`,
      404,
    );
  }
  // Compute the would-be length before expanding: a template can repeat
  // $ARGUMENTS thousands of times, so a small request must not allocate a
  // multi-megabyte prompt the messages route would reject anyway.
  const placeholders = command.template.split('$ARGUMENTS').length - 1;
  const expandedLength =
    placeholders > 0
      ? command.template.length + placeholders * (args.length - '$ARGUMENTS'.length)
      : command.template.length + (args ? args.length + 2 : 0);
  if (expandedLength > MAX_EXPANDED_CHARS) {
    return apiError(`Expanded prompt exceeds the ${MAX_EXPANDED_CHARS} character limit.`, 413);
  }
  return json({ prompt: expandSlashTemplate(command.template, args) });
}
