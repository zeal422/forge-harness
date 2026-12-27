import { canonicalPathKey } from './workspace';

export interface WorkspaceTrustStore {
  isWorkspaceTrusted(workspace: string): boolean;
  setWorkspaceTrust(workspace: string, trusted: boolean): void;
}

/**
 * The single canonicalization point for workspace trust keys: every caller
 * (store facade, runner, trust API) resolves the folder through this key,
 * so symlinked aliases and trailing separators of one workspace share a
 * single trust row.
 */
export function workspaceTrustKey(workspace: string): string {
  return canonicalPathKey(workspace);
}

export function isWorkspaceTrusted(store: WorkspaceTrustStore, workspace: string): boolean {
  return store.isWorkspaceTrusted(workspace);
}

export function setWorkspaceTrust(
  store: WorkspaceTrustStore,
  workspace: string,
  trusted: boolean,
): void {
  store.setWorkspaceTrust(workspace, trusted);
}
