import { apiError, json } from '@/lib/api';
import { getStore } from '@/lib/db';
import { collectProjectInstructions } from '@/lib/agent/prompts';
import { buildWorkspaceTree } from '@/lib/workspace';
import { resolveWorkspaceForSession } from '@/lib/session-workspace';
export const maxDuration = 300;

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
  const tree = buildWorkspaceTree(workspace, { maxDepth: 5, maxEntries: 800 });
  const collected = collectProjectInstructions(workspace);
  return json({
    tree,
    workspace,
    trusted: getStore().isWorkspaceTrusted(workspace),
    instructionsFile: collected?.file ?? null,
    instructions: {
      global: collected?.global?.path ?? null,
      root: collected?.file ?? null,
      nested: (collected?.nested ?? []).map((entry) => `${entry.directory}/${entry.file}`),
      rules: (collected?.rules ?? []).map((rule) => rule.file),
    },
  });
}
