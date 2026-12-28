import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import { getStore } from '@/lib/db';
import { getProviderPreset } from '@/lib/providers/registry';
import { listConfiguredProviderIds } from '@/lib/providers/credentials';
import { isVercelDeployment } from '@/lib/deploy-target';
import { resolveSessionCreateDefaults } from '@/lib/app-settings';
import { assertProjectFolder, WorkspaceError } from '@/lib/workspace';
import { fitSessionList, fitSessionResponse } from '@/lib/session-response';
import { collectGuardedSecrets } from '@/lib/agent/run-secrets';
export const maxDuration = 300;

const createSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  model: z.string().min(1).max(120).optional(),
  providerId: z.string().min(1).max(60).optional(),
  permissionMode: z.enum(['auto', 'default', 'plan']).optional(),
  projectId: z.string().trim().min(1).max(128).nullable().optional(),
  systemPrompt: z.string().max(20_000).nullable().optional(),
});

export async function GET() {
  const sessions = getStore().listSessions();
  return json({ sessions: fitSessionList(sessions, collectGuardedSecrets()) });
}

export async function POST(req: Request) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const body = await safeJsonBody(req);
  if (body === null) return apiError('Request body exceeds the 1 MB limit.', 413);
  const parsed = validate(createSchema, body);
  if (!parsed.success) return apiError(parsed.error);
  if (parsed.data.providerId && !getProviderPreset(parsed.data.providerId)) {
    return apiError('Unknown providerId.', 400);
  }
  const store = getStore();
  let projectPath: string | null = null;
  let projectId: string | null = null;
  if (parsed.data.projectId) {
    const project = store.getProject(parsed.data.projectId);
    if (!project) return apiError('Unknown projectId.', 400);
    if (project.archived) {
      return apiError(
        'That project is archived. Unarchive it before starting a session there.',
        400,
      );
    }
    try {
      projectPath = assertProjectFolder(project.path);
    } catch (error) {
      if (error instanceof WorkspaceError)
        return apiError(error.message, 409, undefined, error.code);
      throw error;
    }
    projectId = project.id;
  }
  // Omitted provider/model/mode fall back to the stored Settings defaults
  // (then env provider, then first configured, then catalog); Vercel mode
  // coerces the mode to auto.
  const defaults = resolveSessionCreateDefaults(
    store.getAppSettings(),
    parsed.data,
    process.env.FORGE_DEFAULT_PROVIDER,
    isVercelDeployment(),
    listConfiguredProviderIds(store),
  );
  const session = store.createSession({
    ...parsed.data,
    providerId: defaults.providerId,
    model: defaults.model,
    permissionMode: defaults.permissionMode,
    projectId,
    workspacePath: projectPath,
  });
  return json(fitSessionResponse(session, undefined, 0, collectGuardedSecrets()), { status: 201 });
}
