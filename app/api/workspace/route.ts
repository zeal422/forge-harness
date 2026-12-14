import { apiError, json } from '@/lib/api';
import { getStore } from '@/lib/db';
import { collectProjectInstructions } from '@/lib/agent/prompts';
import { buildWorkspaceTree, getWorkspacePath } from '@/lib/workspace';
export const maxDuration = 300;

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const sessionId = searchParams.get('sessionId');
  if (!sessionId) return apiError('sessionId is required.', 400);
  const session = getStore().getSession(sessionId);
  if (!session) return apiError('Session not found.', 404);
  const workspace = getWorkspacePath(sessionId);
  const tree = buildWorkspaceTree(workspace, { maxDepth: 5, maxEntries: 800 });
  return json({
    tree,
    workspace,
    instructionsFile: collectProjectInstructions(workspace)?.file ?? null,
  });
}
