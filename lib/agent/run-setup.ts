import type { TodoItem } from '../types';
import { buildSystemPrompt, type GitInfo, type ProjectInstructions } from './prompts';
import type { AgentMessage } from './types';
import type { FinishedSubagent } from './background';
import { truncate } from '../utils';
import { safeEmit } from './history';
import { redactText } from '../security/redact';
import type { RunDeps } from './run-types';

export interface PromptContext {
  deps: RunDeps;
  toolIndex: string;
  git: GitInfo;
  instructions: ProjectInstructions | null;
  todos: TodoItem[];
}

export function buildPromptMessage(ctx: PromptContext): AgentMessage {
  const { deps } = ctx;
  return {
    role: 'user',
    content: deps.prompt,
    ...(deps.promptImages && deps.promptImages.length > 0 ? { images: deps.promptImages } : {}),
  };
}

export function systemContent(ctx: PromptContext): string {
  const { deps } = ctx;
  return buildSystemPrompt({
    workspace: deps.workspace,
    mode: deps.permissionMode,
    todos: ctx.todos,
    model: deps.model,
    toolIndex: ctx.toolIndex,
    git: ctx.git,
    instructions: ctx.instructions,
    agents: deps.agents?.map((agent) => ({ name: agent.name, description: agent.description })),
    agentInstructions: deps.agentInstructions,
  });
}

/**
 * Keeps index 0 as the system slot. It replaces an existing system message or
 * inserts one, so history rebuilt from the store (which starts with the user
 * message) is safe.
 */
export function refreshSystemSlot(history: AgentMessage[], ctx: PromptContext): void {
  const content = systemContent(ctx);
  if (history[0]?.role === 'system') {
    history[0] = { role: 'system', content };
  } else {
    history.unshift({ role: 'system', content });
  }
}

/** Queued steering messages + finished background subagents, persisted and announced. */
export async function collectTurnInputs(deps: RunDeps, persist: boolean): Promise<AgentMessage[]> {
  const injected: AgentMessage[] = [];
  const finished: FinishedSubagent[] = deps.backgroundSubagents
    ? await deps.backgroundSubagents.drainFinished()
    : [];
  const secrets = typeof deps.secrets === 'function' ? deps.secrets() : deps.secrets;
  for (const task of finished) {
    const body = task.ok
      ? `[Background subagent completed] ${task.description}\n\n${truncate(task.result, 20_000)}`
      : `[Background subagent failed] ${task.description}\n\n${truncate(task.result, 4_000)}`;
    // Background results are tool-shaped output: same redaction contract
    // as the late-result path in the session runner, whichever turn
    // boundary (or completion drain) delivers them.
    injected.push({ role: 'user', content: redactText(body, { secrets: secrets ?? [] }) });
  }
  for (const content of deps.drainQueuedMessages?.() ?? []) {
    injected.push({ role: 'user', content });
  }
  if (injected.length > 0 && persist && deps.store) {
    for (const message of injected) {
      const row = deps.store.appendMessage(deps.sessionId, 'user', message.content);
      safeEmit(deps.emit, {
        type: 'user_message',
        messageId: row.id,
        content: message.content,
        synthetic: message.content.startsWith('[Background subagent'),
      });
    }
  } else if (injected.length > 0) {
    for (const message of injected) {
      safeEmit(deps.emit, {
        type: 'user_message',
        messageId: null,
        content: message.content,
        synthetic: message.content.startsWith('[Background subagent'),
      });
    }
  }
  return injected;
}
