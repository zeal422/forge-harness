import { apiError, json } from '@/lib/api';
import { isVercelDeployment } from '@/lib/deploy-target';
import { listProjectDirectories } from '@/lib/project-folders';
import { WorkspaceError } from '@/lib/workspace';
export const maxDuration = 300;

/**
 * Server-side directory browsing for the project folder picker. It returns
 * subdirectory names and paths only: no file contents, no file names, and
 * no symlink targets leave the server through this route.
 */
export async function GET(req: Request) {
  if (isVercelDeployment()) {
    return apiError(
      'Project folder browsing is unavailable on Vercel deployments. Scratch workspaces remain available.',
      403,
      undefined,
      'projects-unavailable',
    );
  }
  const requested = new URL(req.url).searchParams.get('path');
  try {
    return json(listProjectDirectories(requested));
  } catch (error) {
    if (error instanceof WorkspaceError) return apiError(error.message, 400, undefined, error.code);
    throw error;
  }
}
