import type { ProjectRecord, SessionSummary } from '../types';

function normalizePath(input: string): string {
  const unified = input.replace(/\\/g, '/');
  const absolute = unified.startsWith('/');
  const parts = unified.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') stack.pop();
      else if (!absolute) stack.push('..');
    } else {
      stack.push(part);
    }
  }
  const body = stack.join('/');
  if (absolute) return `/${body}`;
  return body || '.';
}

function isInsideOrEqual(root: string, candidate: string): boolean {
  const normalizedRoot = normalizePath(root);
  const normalizedCandidate = normalizePath(candidate);
  if (normalizedRoot === '/') return normalizedCandidate.startsWith('/');
  if (normalizedRoot === normalizedCandidate) return true;
  return normalizedCandidate.startsWith(`${normalizedRoot}/`);
}

function joinPath(root: string, segment: string): string {
  const base = normalizePath(root);
  return base === '/' ? `/${segment}` : `${base}/${segment}`;
}

/**
 * True when deleting this session must keep its folder on disk: project
 * sessions (attached or detached after unregistering) always keep their
 * folder, and a scratch session is kept when a registered project or another
 * session still references a folder equal to or nested inside its managed
 * directory. Mirrors the server delete guard so the confirmation wording
 * matches what the server will actually do.
 */
export function isSessionWorkspaceProtected(
  session: SessionSummary,
  sessions: readonly SessionSummary[],
  projects: readonly ProjectRecord[],
  workspaceRoot: string,
): boolean {
  if (session.workspaceKind === 'project' || session.projectId) return true;
  const managed = session.workspacePath ?? joinPath(workspaceRoot, session.id);
  if (projects.some((project) => isInsideOrEqual(managed, project.path))) return true;
  return sessions.some(
    (other) =>
      other.id !== session.id &&
      !!other.workspacePath &&
      isInsideOrEqual(managed, other.workspacePath),
  );
}

export function deleteSessionConfirmMessage(title: string, workspaceProtected: boolean): string {
  return workspaceProtected
    ? `Delete session "${title}"? Its folder and files stay on disk.`
    : `Delete session "${title}" and its workspace?`;
}
