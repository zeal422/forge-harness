import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import { getStore } from '@/lib/db';
import { isVercelDeployment } from '@/lib/deploy-target';
import { canonicalizeProjectFolder, defaultProjectName } from '@/lib/project-folders';
import { WorkspaceError } from '@/lib/workspace';
export const maxDuration = 300;

const createSchema = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
  path: z.string().min(1).max(4096),
});

const VERCEL_PROJECTS_MESSAGE =
  'Project folders are unavailable on Vercel deployments. Scratch workspaces remain available.';

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const includeArchived =
    searchParams.get('archived') === '1' || searchParams.get('archived') === 'true';
  return json({ projects: getStore().listProjects({ includeArchived }) });
}

export async function POST(req: Request) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  if (isVercelDeployment())
    return apiError(VERCEL_PROJECTS_MESSAGE, 403, undefined, 'projects-unavailable');
  const body = await safeJsonBody(req);
  if (body === null) return apiError('Request body exceeds the 1 MB limit.', 413);
  const parsed = validate(createSchema, body);
  if (!parsed.success) return apiError(parsed.error);
  let canonical: string;
  try {
    canonical = canonicalizeProjectFolder(parsed.data.path);
  } catch (error) {
    if (error instanceof WorkspaceError) return apiError(error.message, 400, undefined, error.code);
    throw error;
  }
  const store = getStore();
  const existing = store.getProjectByPath(canonical);
  if (existing) return json({ project: existing, existing: true });
  try {
    const project = store.createProject({
      name: parsed.data.name ?? defaultProjectName(canonical),
      path: canonical,
    });
    return json({ project }, { status: 201 });
  } catch {
    // A concurrent create won the unique path; report that row instead of failing.
    const raced = store.getProjectByPath(canonical);
    if (raced) return json({ project: raced, existing: true });
    throw new Error('Failed to create the project.');
  }
}
