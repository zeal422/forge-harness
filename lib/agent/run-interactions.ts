import type { RunDeps } from './run-types';
import type { getRunRegistry } from './run-registry';

/**
 * Approval and question callbacks bound to one claimed run: both route
 * through the run registry under the run's session id, and questions
 * carry the server-minted interaction id plus a creation timestamp.
 */
export function createRunInteractionCallbacks(deps: {
  registry: ReturnType<typeof getRunRegistry>;
  sessionId: string;
  signal: AbortSignal;
}): Pick<RunDeps, 'requestApproval' | 'askUser'> {
  return {
    requestApproval: (request, approvalSignal) =>
      deps.registry.requestApproval(deps.sessionId, request, approvalSignal),
    askUser: (
      question,
      questionOptions,
      callId,
      optionIds,
      displayOptions,
      interactionId,
      toolCallInstanceId,
    ) =>
      deps.registry.requestQuestion(
        deps.sessionId,
        {
          callId,
          interactionId,
          toolCallInstanceId: toolCallInstanceId ?? callId,
          question,
          options: questionOptions,
          optionIds,
          createdAt: new Date().toISOString(),
        },
        deps.signal,
        displayOptions,
      ),
  };
}
