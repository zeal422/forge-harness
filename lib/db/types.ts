import type { PermissionMode, SessionStatus, ToolName, ToolStatus } from '../types';

export interface SnapshotFileRecord {
  path: string;
  existed: boolean;
  content: string | null;
}

export interface SnapshotRecord {
  id: string;
  sessionId: string;
  messageId: string;
  files: SnapshotFileRecord[];
  /** Workspace the snapshot was captured in; null for legacy scratch rows. */
  workspacePath: string | null;
  createdAt: string;
}

export interface AddSnapshotInput {
  sessionId: string;
  messageId: string;
  files: SnapshotFileRecord[];
  /** Workspace the files were captured in; rewind refuses cross-workspace restores. */
  workspacePath?: string | null;
}

export interface CreateSessionInput {
  title?: string;
  model?: string;
  providerId?: string;
  permissionMode?: PermissionMode;
  systemPrompt?: string | null;
  projectId?: string | null;
  workspacePath?: string | null;
}

export interface CreateProjectInput {
  name: string;
  path: string;
}

export interface UpdateProjectInput {
  name?: string;
  path?: string;
  pinned?: boolean;
  archived?: boolean;
}

export interface UpdateSessionInput {
  title?: string;
  model?: string;
  providerId?: string;
  permissionMode?: PermissionMode;
  systemPrompt?: string | null;
  status?: SessionStatus;
}

export interface AddToolCallInput {
  sessionId: string;
  messageId: string | null;
  id?: string;
  tool: ToolName;
  args?: Record<string, unknown>;
  status?: ToolStatus;
}

export interface UpdateToolCallInput {
  tool?: ToolName;
  status?: ToolStatus;
  args?: Record<string, unknown>;
  result?: string | null;
  data?: unknown | null;
  durationMs?: number | null;
  messageId?: string | null;
}

export interface AddPermissionRuleInput {
  tool: string;
  /** Specifier glob; empty string means the rule covers the whole tool. */
  pattern: string;
  effect: 'allow' | 'ask' | 'deny';
  scope?: 'global' | 'workspace' | 'session';
  /** Owning session for session-scoped rules; null for the other scopes. */
  sessionId?: string | null;
  /** Canonical workspace path for workspace-scoped rules; null otherwise. */
  workspacePath?: string | null;
}

export interface PermissionRuleRecord {
  id: string;
  tool: string;
  pattern: string;
  effect: 'allow' | 'ask' | 'deny';
  scope: 'global' | 'workspace' | 'session';
  sessionId: string | null;
  workspacePath: string | null;
  createdAt: string;
}

export interface ProviderCredentialSummary {
  providerId: string;
  kind: string;
  updatedAt: string;
}
