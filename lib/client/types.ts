import type { AuthMethod } from '@/lib/providers/types';
import type { PermissionMode, TokenUsage } from '@/lib/types';

export interface ConfigProviderSummary {
  id: string;
  label: string;
  models: Array<{ id: string; label: string; contextWindow?: number }>;
  defaultModel: string;
  authMethods: AuthMethod[];
  requiresAuth: boolean;
  oauthAvailable: boolean;
  oauthNotes?: string;
}

export interface AppConfig {
  providers: ConfigProviderSummary[];
  defaultProvider: string;
  models: string[];
  defaultModel: string;
  permissionModes: PermissionMode[];
  workspaceRoot: string;
  llmConfigured: boolean;
  thinking: boolean;
  version: string;
  messageBodyLimitBytes?: number;
  importBodyLimitBytes?: number;
}

export interface RunState {
  status: 'idle' | 'running' | 'completed' | 'error' | 'aborted';
  turn: number;
  maxTurns: number;
  usage: TokenUsage;
  toolCalls: number;
  error?: string;
  compaction?: string;
  /** Whether an errored send had already persisted its user message. */
  errorPersisted?: boolean;
  /** Monotonic counter bumped on each failure so repeat failures are visible. */
  errorAttempt?: number;
  /**
   * Transcript index of the optimistic user message for the active send.
   * Polling judges persistence at this position, so steering messages
   * appended later cannot masquerade as the original prompt.
   */
  pendingUserIndex?: number | null;
}

export const IDLE_RUN: RunState = {
  status: 'idle',
  turn: 0,
  maxTurns: 0,
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  toolCalls: 0,
};
