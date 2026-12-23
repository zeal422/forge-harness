import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { ChatMessage, PermissionMode, SessionDetail, SessionSummary } from '@/lib/types';
import type { RunUiState } from '@/lib/client/run-events';
import type { StreamIntakeState } from '@/lib/client/run-event-redaction';
import type { PriorLocalPrompt } from '@/lib/client/prompt-persistence';

export interface RunStreamDeps {
  sessionId: string | null;
  running: boolean;
  runGenerationRef: MutableRefObject<number>;
  messageCount: number;
  creatingRef: MutableRefObject<boolean>;
  model: string;
  providerId: string;
  mode: PermissionMode;
  settleMode: (sessionId: string) => Promise<PermissionMode>;
  recordRunStart: (sessionId: string, effectiveMode: PermissionMode) => number;
  revertRunStart: (sessionId: string, overlayVersion: number) => void;
  seedFromSession: (
    created: { id: string; permissionMode: PermissionMode; updatedAt: string },
    options: { activate: boolean },
  ) => PermissionMode;
  reconcileServerSession: (
    sessionId: string,
    serverSession: SessionDetail,
    capturedVersion: number,
  ) => { session: SessionDetail; applied: boolean; presentedMode: PermissionMode };
  reconcileServerSessions: (
    serverSessions: SessionSummary[],
    capturedVersions: ReadonlyMap<string, number>,
    options?: {
      currentSessions?: SessionSummary[];
      activeSessionId?: string | null;
      currentDetail?: SessionDetail | null;
      initialIds?: ReadonlySet<string>;
    },
  ) => SessionSummary[];
  getModeVersion: (sessionId: string) => number;
  snapshotModeVersions: () => Map<string, number>;
  snapshotSessionIds: () => Set<string>;
  setSessionId: (id: string | null) => void;
  setSession: Dispatch<SetStateAction<SessionDetail | null>>;
  setSessions: Dispatch<SetStateAction<SessionSummary[]>>;
  setUi: Dispatch<SetStateAction<RunUiState>>;
  activeSessionRef: MutableRefObject<string | null>;
  runStreamController: MutableRefObject<AbortController | null>;
  streamIntake: StreamIntakeState;
  clearStreamIntake: () => void;
  pendingRevisionRef: MutableRefObject<number>;
  showToast: (message: string) => void;
  onSteerFailed: (sessionId: string, content: string) => void;
  /** Verdict for a send; true when a pending restore record consumed it. */
  onForeignVerdict?: (
    sessionId: string | null,
    persisted: boolean,
    submissionId?: string,
  ) => boolean;
  startRunPolling: (id: string) => void;
  clearRunPolling: () => void;
  watchDeferredVerdict: (
    id: string,
    submissionId: string,
    content: string,
    imageData: string[],
    settle: (persisted: boolean) => void,
    evidence?: {
      baseCount: number;
      priorOccurrences?: number;
      anchorId?: string | null;
      priorEvidenceIds?: string[];
      priorServerOccurrences?: number;
      priorLocalPrompts?: PriorLocalPrompt[];
    },
    options?: { dormant?: boolean; streamGeneration?: number },
  ) => void;
  activateDeferredVerdicts: (id: string, streamGeneration?: number) => void;
  deliverDetailToWatches: (
    id: string,
    detail: SessionDetail,
    generations?: ReadonlySet<number>,
  ) => void;
  messagesRef: MutableRefObject<ChatMessage[]>;
  deletedIdsRef?: MutableRefObject<Set<string>>;
  /** Selected project for a first-message lazy create, or null for scratch. */
  getLazyCreateProjectId?: () => string | null;
}
