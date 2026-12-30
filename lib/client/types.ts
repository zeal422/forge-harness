import type { AuthMethod } from '@/lib/providers/types';
import type { PermissionMode, TokenUsage } from '@/lib/types';
import type { PriorLocalPrompt } from './prompt-persistence';

export interface ConfigProviderSummary {
  id: string;
  label: string;
  models: Array<{ id: string; label: string; contextWindow?: number }>;
  defaultModel: string;
  authMethods: AuthMethod[];
  requiresAuth: boolean;
  configured: boolean;
  oauthAvailable: boolean;
  oauthNotes?: string;
}

export interface EffectiveAppSettings {
  defaultProviderId: string;
  defaultModel: string;
  defaultPermissionMode: PermissionMode;
  lastProjectId: string | null;
}

export interface AppConfig {
  providers: ConfigProviderSummary[];
  defaultProvider: string;
  models: string[];
  defaultModel: string;
  defaultPermissionMode?: PermissionMode;
  deployTarget?: 'local' | 'vercel';
  projectsEnabled?: boolean;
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
  /**
   * The server definitively refused this send (non-2xx before any
   * stream): resync and polling must preserve the rejection instead
   * of rejoining a still-running snapshot or settling it completed.
   */
  errorDefinitive?: boolean;
  /** Monotonic counter bumped on each failure so repeat failures are visible. */
  errorAttempt?: number;
  /**
   * Transcript index of the optimistic user message for the active send.
   * Polling judges persistence at this position, so steering messages
   * appended later cannot masquerade as the original prompt.
   */
  pendingUserIndex?: number | null;
  /**
   * Submission that owns this run state. Terminal transitions preserve it,
   * so a run-status verdict settles that record instead of guessing the
   * newest queued one after a by-id callback already removed its own.
   */
  submissionId?: string | null;
  /** A finalizer deferred this send's verdict to polling; clears on settle. */
  awaitingVerdict?: boolean;
  /**
   * Server id of the message preceding this send's optimistic copy, and
   * how many identical prompts preceded it. Together they let deferred
   * judgement find this submission's own copy after index shifts without
   * mistaking an older identical prompt for it.
   */
  pendingAnchorId?: string | null;
  pendingPriorOccurrences?: number;
  /**
   * Server-backed user row ids present at send time, and how many of
   * them matched the prompt then. Occurrence-growth proof ignores
   * these rows: a later redacted read copy can make an older row match
   * only after the fact.
   */
  pendingPriorEvidenceIds?: string[];
  pendingPriorServerOccurrences?: number;
  /** Still-local prior prompts at send time; their settled rows stay reserved. */
  pendingPriorLocalPrompts?: PriorLocalPrompt[];
}

export const IDLE_RUN: RunState = {
  status: 'idle',
  turn: 0,
  maxTurns: 0,
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  toolCalls: 0,
};
