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
  createdAt: string;
}

export interface AddSnapshotInput {
  sessionId: string;
  messageId: string;
  files: SnapshotFileRecord[];
}

export interface CreateSessionInput {
  title?: string;
  model?: string;
  providerId?: string;
  permissionMode?: PermissionMode;
  systemPrompt?: string | null;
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
  effect: 'allow' | 'deny';
  scope?: 'session' | 'project';
  sessionId?: string | null;
}

export interface PermissionRuleRecord {
  id: string;
  tool: string;
  pattern: string;
  effect: 'allow' | 'deny';
  scope: 'session' | 'project';
  sessionId: string | null;
  createdAt: string;
}

export interface ProviderCredentialSummary {
  providerId: string;
  kind: string;
  updatedAt: string;
}
