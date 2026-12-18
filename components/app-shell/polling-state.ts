import type { SessionDetail } from '@/lib/types';
import type { RunUiState } from '@/lib/client/run-events';
import { promptImageData, promptPersistedInSettled } from '@/lib/client/prompt-persistence';

/**
 * One UI-poll detail applied to run state. Running snapshots only sync
 * todos (rejoining a deferred error UI when the server run is alive);
 * terminal snapshots settle a live or deferred run by anchor-aware
 * prompt evidence. Aborted and definitively rejected verdicts are
 * preserved while their transcript converges to the terminal snapshot.
 */
export function applyPollingDetail(previous: RunUiState, detail: SessionDetail): RunUiState {
  if (detail.status === 'running') {
    // A deferred send flipped to error by its stream catch rejoins the
    // live run instead of freezing as failed. Definitive rejections
    // carry awaitingVerdict false, so they never rejoin from here.
    if (previous.run.status === 'error' && previous.run.awaitingVerdict) {
      return {
        ...previous,
        todos: detail.todos,
        run: { ...previous.run, status: 'running', error: undefined },
      };
    }
    return { ...previous, todos: detail.todos };
  }
  if (previous.run.status === 'aborted' || previous.run.errorDefinitive) {
    // Stop settled the run state (or a fresh send was definitively
    // rejected while an older run unwound), then polling restarted to
    // observe the outcome. Apply the fetched transcript without
    // touching that verdict, or the partial messages freeze on screen.
    return {
      ...previous,
      messages: detail.messages,
      todos: detail.todos,
      streamingId: null,
      approvals: {},
      questions: {},
      workspaceVersion: previous.workspaceVersion + 1,
    };
  }
  // Only a live run or an explicitly deferred verdict settles here. A
  // lingering pending index after a terminal state must not let a stray
  // poll overwrite that verdict.
  const wasActive = previous.run.status === 'running' || previous.run.awaitingVerdict === true;
  if (!wasActive) {
    return { ...previous, todos: detail.todos };
  }
  // One anchor-aware judgement for both terminal branches: the new copy
  // is located relative to its send-time anchor or identical-prompt
  // count, never by whole-transcript presence (an older "continue" is
  // not this send).
  const pendingIndex = previous.run.pendingUserIndex;
  const prompt = pendingIndex != null ? previous.messages[pendingIndex] : undefined;
  const promptMessage =
    prompt?.role === 'user' ? prompt : previous.messages.filter((m) => m.role === 'user').at(-1);
  const reflected = promptMessage
    ? promptPersistedInSettled({
        settledMessages: detail.messages,
        content: promptMessage.content,
        imageData: promptImageData(promptMessage),
        baseCount: pendingIndex ?? 0,
        priorOccurrences: previous.run.pendingPriorOccurrences,
        anchorId: previous.run.pendingAnchorId,
      })
    : false;
  if (detail.status === 'error' || !reflected) {
    return {
      ...previous,
      messages: detail.messages,
      todos: detail.todos,
      streamingId: null,
      approvals: {},
      questions: {},
      run: {
        ...previous.run,
        status: 'error',
        // Preserve a fatal error the stream already delivered; the generic
        // text is only for settles that never presented a reason.
        error: previous.run.error ?? 'The run ended with an error.',
        errorPersisted: reflected,
        errorAttempt: (previous.run.errorAttempt ?? 0) + 1,
        pendingUserIndex: null,
        awaitingVerdict: false,
      },
      workspaceVersion: previous.workspaceVersion + 1,
    };
  }
  return {
    ...previous,
    messages: detail.messages,
    todos: detail.todos,
    streamingId: null,
    approvals: {},
    questions: {},
    run: {
      ...previous.run,
      status: 'completed',
      error: undefined,
      pendingUserIndex: null,
      awaitingVerdict: false,
    },
    workspaceVersion: previous.workspaceVersion + 1,
  };
}
