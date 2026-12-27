import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDir } from '../deploy-target';
import { assertSupportedRuntime } from '../runtime-support';
import { SCHEMA_VERSION, migrate } from './schema';

export { resolveDataDir };
import {
  claimSessionRun,
  cleanupStale,
  createSession,
  deleteSession,
  getScratchWorkspaceIdentity,
  getSession,
  listSessions,
  markSessionErrorIfUnchanged,
  mergeStats,
  recordScratchWorkspaceIdentity,
  releaseSessionRun,
  transitionScratchWorkspaceIdentity,
  setTodos,
  updateSession,
} from './repositories/sessions';
import {
  captureScratchWorkspaceIdentity,
  type ScratchWorkspaceIdentity,
} from '../session-workspace';
import { appendMessage, updateMessage } from './repositories/messages';
import { addToolCall, getToolCall, updateToolCall } from './repositories/tool-calls';
import { addSnapshot, listSnapshots, listSnapshotsAfter } from './repositories/snapshots';
import { truncateMessagesFrom } from './repositories/rewind';
import {
  clearPendingOAuthFlows,
  deletePendingOAuthFlow,
  getPendingOAuthFlow,
  prunePendingOAuthFlows,
  setPendingOAuthFlow,
} from './repositories/oauth-flows';
import { PENDING_OAUTH_TTL_MS, type PendingOAuthFlowRecord } from './repositories/oauth-flows';
import { compactSession } from './repositories/compaction';
import {
  addPermissionRule,
  deletePermissionRule,
  listPermissionRules,
} from './repositories/permissions';
import {
  deleteWorkspaceTrust,
  getWorkspaceTrust,
  setWorkspaceTrust,
} from './repositories/workspace-trust';
import { workspaceTrustKey } from '../workspace-trust';
import {
  deleteProviderCredential,
  getProviderCredential,
  listProviderCredentials,
  setProviderCredential,
} from './repositories/credentials';
import {
  createProject,
  deleteProject,
  getProject,
  getProjectByPath,
  listProjects,
  updateProject,
} from './repositories/projects';
import {
  getAppSettings,
  updateAppSettings,
  type StoredAppSettings,
} from './repositories/app-settings';
import { countStrandedV2Credentials, rotateCredentialPayloads } from '../providers/rotation';
import type { CredentialRotationResult } from '../providers/rotation';
import type {
  AddPermissionRuleInput,
  AddSnapshotInput,
  AddToolCallInput,
  CreateProjectInput,
  CreateSessionInput,
  PermissionRuleRecord,
  ProviderCredentialSummary,
  SnapshotRecord,
  UpdateProjectInput,
  UpdateSessionInput,
  UpdateToolCallInput,
} from './types';
import type {
  AppSettings,
  ChatMessage,
  MessageMeta,
  ProjectRecord,
  RunStats,
  SessionDetail,
  SessionSummary,
  TodoItem,
  ToolCallRecord,
} from '../types';

export type { StoredAppSettings };
import type { ProviderCredential } from '../providers/types';

/** How often a long-lived process sweeps expired PKCE flows out of the table. */
const OAUTH_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Copies the database aside before a migration changes it. Runs only when an
 * existing database still carries an older schema version, so it is a
 * one-time safety net per upgrade rather than a copy on every boot.
 */
function backupBeforeMigration(db: DatabaseSync, dbPath: string): void {
  if (dbPath === ':memory:') return;
  const versionRow = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (Number(versionRow.user_version) >= SCHEMA_VERSION) return;
  const tables = db
    .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'")
    .get() as { n: number };
  if (Number(tables.n) === 0) return; // fresh file: nothing to preserve
  // Fold the WAL into the main file first so the copy is complete. A busy
  // checkpoint means another connection still holds the WAL open; copying
  // the main file alone would miss those frames, so refuse the migration
  // instead of backing up an incomplete database.
  const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as {
    busy?: number;
  };
  if (Number(checkpoint.busy ?? 0) === 1) {
    throw new Error(
      'Could not checkpoint the database WAL before the pre-migration backup; close other connections and restart.',
    );
  }
  const backupDir = path.join(path.dirname(dbPath), 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(backupDir, `harness-${stamp}.db`);
  fs.copyFileSync(dbPath, target);
  console.warn(
    `[forge] backed up the database to ${target} before applying schema v${SCHEMA_VERSION}`,
  );
}

/**
 * Thin facade over the domain repositories. Every method is a one-line
 * delegation so the SQL lives with the table it owns and the public API stays
 * stable for callers and tests.
 */
export class HarnessStore {
  private db: DatabaseSync;
  private sweeper: ReturnType<typeof setInterval> | null = null;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    // Fail fast before pragmas/migration on runtimes whose SQLite cannot
    // report transaction state; ownership checks would silently degrade.
    try {
      assertSupportedRuntime(process.version, this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
    // The busy timeout has to be in place before the WAL pragma: converting
    // the journal mode takes an exclusive lock, and without a timeout a
    // concurrent cold open of the same file fails immediately with
    // "database is locked" instead of waiting for the other process.
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    backupBeforeMigration(this.db, dbPath);
    migrate(this.db);
    // Expired PKCE flows are pruned on boot and on every start/exchange; this
    // periodic sweep also bounds their at-rest time inside a long-lived
    // process instead of waiting for the next flow or restart.
    this.sweeper = setInterval(() => {
      try {
        prunePendingOAuthFlows(this.db, PENDING_OAUTH_TTL_MS);
      } catch {
        // The database can already be closed during shutdown; nothing to do.
      }
    }, OAUTH_SWEEP_INTERVAL_MS);
    // Never keep the process alive just for the sweep.
    this.sweeper.unref?.();
  }
  createSession(input: CreateSessionInput = {}): SessionDetail {
    const session = createSession(this.db, input);
    // Bind scratch deletion to this folder's identity at creation, before
    // any later workspaces-root retarget can redirect the managed path.
    // A scratch session whose identity cannot be established is not
    // created: a later resolution must never adopt a replacement folder.
    if (session.workspaceKind === 'scratch' && !this.recordScratchWorkspaceIdentity(session.id)) {
      deleteSession(this.db, session.id);
      throw new Error(
        `Scratch workspace identity could not be established for new session ${session.id}.`,
      );
    }
    return session;
  }
  getScratchWorkspaceIdentity(sessionId: string) {
    return getScratchWorkspaceIdentity(this.db, sessionId);
  }
  recordScratchWorkspaceIdentity(sessionId: string, identity?: ScratchWorkspaceIdentity) {
    const existing = getScratchWorkspaceIdentity(this.db, sessionId);
    if (existing) return existing;
    const captured = identity ?? captureScratchWorkspaceIdentity(sessionId);
    if (captured) recordScratchWorkspaceIdentity(this.db, sessionId, captured);
    // Report only what is actually stored: a lost write race returns the
    // winning record, never the unpersisted candidate.
    return getScratchWorkspaceIdentity(this.db, sessionId);
  }
  transitionScratchWorkspaceIdentity(
    sessionId: string,
    expected: ScratchWorkspaceIdentity,
    next: ScratchWorkspaceIdentity,
  ): boolean {
    return transitionScratchWorkspaceIdentity(this.db, sessionId, expected, next);
  }
  listSessions(limit = 200): SessionSummary[] {
    return listSessions(this.db, limit);
  }
  getSession(id: string): SessionDetail | null {
    return getSession(this.db, id);
  }
  updateSession(id: string, input: UpdateSessionInput): SessionDetail | null {
    return updateSession(this.db, id, input);
  }
  claimSessionRun(id: string, input: UpdateSessionInput, owner: string): boolean {
    return claimSessionRun(this.db, id, input, owner);
  }
  releaseSessionRun(id: string, owner: string, status: 'idle' | 'error'): boolean {
    return releaseSessionRun(this.db, id, owner, status);
  }
  markSessionErrorIfUnchanged(id: string, observedUpdatedAt: string): boolean {
    return markSessionErrorIfUnchanged(this.db, id, observedUpdatedAt);
  }
  deleteSession(id: string): boolean {
    return deleteSession(this.db, id);
  }
  appendMessage(
    sessionId: string,
    role: ChatMessage['role'],
    content = '',
    meta: MessageMeta = {},
  ): ChatMessage {
    return appendMessage(this.db, sessionId, role, content, meta);
  }
  updateMessage(id: string, patch: { content?: string; meta?: MessageMeta }): ChatMessage | null {
    return updateMessage(this.db, id, patch);
  }
  addToolCall(input: AddToolCallInput): ToolCallRecord {
    return addToolCall(this.db, input);
  }
  updateToolCall(id: string, patch: UpdateToolCallInput): ToolCallRecord | null {
    return updateToolCall(this.db, id, patch);
  }
  getToolCall(id: string): ToolCallRecord | null {
    return getToolCall(this.db, id);
  }
  setTodos(sessionId: string, todos: TodoItem[]): void {
    setTodos(this.db, sessionId, todos);
  }
  addSnapshot(input: AddSnapshotInput): SnapshotRecord {
    return addSnapshot(this.db, input);
  }
  listSnapshots(sessionId: string): SnapshotRecord[] {
    return listSnapshots(this.db, sessionId);
  }
  listSnapshotsAfter(sessionId: string, messageId: string): SnapshotRecord[] {
    return listSnapshotsAfter(this.db, sessionId, messageId);
  }
  truncateMessagesFrom(
    sessionId: string,
    messageId: string,
  ): { messages: number; toolCalls: number; snapshots: number } {
    return truncateMessagesFrom(this.db, sessionId, messageId);
  }
  compactSession(
    sessionId: string,
    options: { keep: number; summary: string; cutIndex?: number; expectedTailId?: string | null },
  ): {
    compacted: boolean;
    droppedMessages: number;
    droppedToolCalls: number;
    droppedSnapshots: number;
    stale?: boolean;
  } {
    return compactSession(this.db, sessionId, options);
  }
  mergeStats(sessionId: string, stats: Partial<RunStats>): void {
    mergeStats(this.db, sessionId, stats);
  }
  cleanupStale(): void {
    cleanupStale(this.db);
    prunePendingOAuthFlows(this.db, PENDING_OAUTH_TTL_MS);
  }
  close(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    // Idempotent: resetStoreForTests closes the singleton it drops, and a
    // caller holding its own reference may close the same store again.
    if (this.db.isOpen) this.db.close();
  }

  /** Whether the OAuth flow sweeper timer is armed; part of the health probe. */
  get sweeperRunning(): boolean {
    return this.sweeper !== null;
  }

  /** Schema version applied to the open database (PRAGMA user_version). */
  schemaApplied(): number {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
    return Number(row.user_version);
  }
  setProviderCredential(providerId: string, credential: ProviderCredential): void {
    setProviderCredential(this.db, providerId, credential);
  }
  getProviderCredential(providerId: string): ProviderCredential | null {
    return getProviderCredential(this.db, providerId);
  }
  deleteProviderCredential(providerId: string): boolean {
    return deleteProviderCredential(this.db, providerId);
  }
  addPermissionRule(input: AddPermissionRuleInput): PermissionRuleRecord {
    return addPermissionRule(this.db, input);
  }
  listPermissionRules(
    sessionId?: string | null,
    workspacePath?: string | null,
  ): PermissionRuleRecord[] {
    return listPermissionRules(this.db, sessionId, workspacePath);
  }
  isWorkspaceTrusted(workspace: string): boolean {
    return getWorkspaceTrust(this.db, workspaceTrustKey(workspace));
  }
  setWorkspaceTrust(workspace: string, trusted: boolean): void {
    setWorkspaceTrust(this.db, workspaceTrustKey(workspace), trusted);
  }

  // Exact-key variants for already-validated canonical keys: no second
  // resolution, or a swap between validation and write retargets the row.
  isWorkspaceTrustedKey(workspaceKey: string): boolean {
    return getWorkspaceTrust(this.db, workspaceKey);
  }
  setWorkspaceTrustKey(workspaceKey: string, trusted: boolean): void {
    setWorkspaceTrust(this.db, workspaceKey, trusted);
  }
  deleteWorkspaceTrust(workspace: string): void {
    deleteWorkspaceTrust(this.db, workspaceTrustKey(workspace));
  }
  deleteWorkspaceTrustKey(workspaceKey: string): void {
    deleteWorkspaceTrust(this.db, workspaceKey);
  }
  deletePermissionRule(id: string): boolean {
    return deletePermissionRule(this.db, id);
  }
  listProviderCredentials(): ProviderCredentialSummary[] {
    return listProviderCredentials(this.db);
  }

  /** Re-seals v2 credential rows from one operator secret to another. */
  rotateCredentialSecrets(fromSecret: string, toSecret: string): CredentialRotationResult {
    return rotateCredentialPayloads(this.db, fromSecret, toSecret);
  }

  /** v2 rows that cannot be decrypted because FORGE_SECRET_KEY is unset. */
  countStrandedV2Credentials(): number {
    return countStrandedV2Credentials(this.db);
  }
  setPendingOAuthFlow(flow: PendingOAuthFlowRecord): void {
    setPendingOAuthFlow(this.db, flow);
  }
  getPendingOAuthFlow(state: string): PendingOAuthFlowRecord | null {
    return getPendingOAuthFlow(this.db, state);
  }
  deletePendingOAuthFlow(state: string): boolean {
    return deletePendingOAuthFlow(this.db, state);
  }
  prunePendingOAuthFlows(olderThanMs: number): number {
    return prunePendingOAuthFlows(this.db, olderThanMs);
  }
  clearPendingOAuthFlows(): void {
    clearPendingOAuthFlows(this.db);
  }
  createProject(input: CreateProjectInput): ProjectRecord {
    return createProject(this.db, input);
  }
  getProject(id: string): ProjectRecord | null {
    return getProject(this.db, id);
  }
  getProjectByPath(path: string): ProjectRecord | null {
    return getProjectByPath(this.db, path);
  }
  listProjects(options: { includeArchived?: boolean } = {}): ProjectRecord[] {
    return listProjects(this.db, options);
  }
  updateProject(id: string, input: UpdateProjectInput): ProjectRecord | null {
    return updateProject(this.db, id, input);
  }

  /** Unregisters project metadata only; sessions keep their folder snapshot. */
  deleteProject(id: string): boolean {
    return deleteProject(this.db, id);
  }
  getAppSettings(): StoredAppSettings {
    return getAppSettings(this.db);
  }
  updateAppSettings(patch: Partial<AppSettings>): StoredAppSettings {
    return updateAppSettings(this.db, patch);
  }
}

declare global {
  var __harnessStore: HarnessStore | undefined;
}

export function resolveDbPath(): string {
  return process.env.HARNESS_DB ?? path.join(resolveDataDir(), 'harness.db');
}

let store: HarnessStore | undefined;

export function getStore(): HarnessStore {
  if (!store) {
    const globalStore = globalThis.__harnessStore;
    if (globalStore) {
      store = globalStore;
    } else {
      store = new HarnessStore(resolveDbPath());
      store.cleanupStale();
      globalThis.__harnessStore = store;
    }
  }
  return store;
}

export function resetStoreForTests(): void {
  // Close the previous instance instead of abandoning it: an unclosed store
  // keeps its database handle and OAuth sweeper alive until the process ends,
  // and under parallel test workers those leaked open handles contend with
  // the next store's cold open (WAL pragma) for the same file.
  const previous = globalThis.__harnessStore ?? store;
  store = undefined;
  globalThis.__harnessStore = undefined;
  try {
    previous?.close();
  } catch {
    // Already closed; there is nothing left to release.
  }
}
