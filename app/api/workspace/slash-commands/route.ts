import { apiError, json } from '@/lib/api';
import { loadWorkspaceCommands } from '@/lib/agent/custom-commands';
import { getStore } from '@/lib/db';
import { resolveWorkspaceForSession } from '@/lib/session-workspace';

export const maxDuration = 300;

/** Palette metadata only: templates stay server-side and are fetched
 * through the expand route at invoke time. */
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const sessionId = searchParams.get('sessionId');
  if (!sessionId) return apiError('sessionId is required.', 400);
  const session = getStore().getSession(sessionId);
  if (!session) return apiError('Session not found.', 404);
  let workspace: string;
  try {
    workspace = resolveWorkspaceForSession(getStore(), session);
  } catch (error) {
    return apiError(error instanceof Error ? error.message : 'Workspace unavailable.', 400);
  }
  const { commands } = loadWorkspaceCommands(workspace);
  return json({
    commands: commands.map((command) => ({
      name: command.name,
      description: command.description,
      argumentHint: command.argumentHint,
      takesArguments: command.takesArguments,
    })),
  });
}
