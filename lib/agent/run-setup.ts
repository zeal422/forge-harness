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
    // A tool filter that hides the skill tool must also hide the listing,
    // or the prompt would send the model to call a tool it cannot use.
    skills:
      !deps.toolFilter || deps.toolFilter.has('skill')
        ? deps.skills?.map((skill) => ({
            id: skill.id,
            name: skill.name,
            description: skill.description,
          }))
        : undefined,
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

// Observed secrets per deps object: turn-boundary calls for one run share
// the union, so a later throwing lookup still masks with retained values.
const observedByDeps = new WeakMap<RunDeps, Set<string>>();

/** Queued steering messages + finished background subagents, persisted and announced. */
export async function collectTurnInputs(deps: RunDeps, persist: boolean): Promise<AgentMessage[]> {
  const injected: AgentMessage[] = [];
  const finished: FinishedSubagent[] = deps.backgroundSubagents
    ? await deps.backgroundSubagents.drainFinished()
    : [];
  // Forced refresh at this delivery boundary, guarded like the loop and
  // tool execution: a throwing getter degrades to shape redaction only,
  // never drops the injected results. Resolved only when there is a
  // finished result to redact, so empty turn boundaries keep the cache.
  let observed = observedByDeps.get(deps);
  if (!observed) {
    observed = new Set<string>();
    observedByDeps.set(deps, observed);
  }
  if (finished.length > 0) {
    try {
      const raw = typeof deps.secrets === 'function' ? deps.secrets(true) : deps.secrets;
      if (Array.isArray(raw)) {
        for (const value of raw) {
          if (typeof value === 'string') observed.add(value);
        }
      }
    } catch {
      // Fall through: the accumulated union below is the retained set.
    }
  }
  const secrets = [...observed];
  for (const task of finished) {
    const body = task.ok
      ? `[Background subagent completed] ${task.description}\n\n${truncate(task.result, 20_000)}`
      : `[Background subagent failed] ${task.description}\n\n${truncate(task.result, 4_000)}`;
    // Background results are tool-shaped output: same redaction contract
    // as the late-result path in the session runner, whichever turn
    // boundary (or completion drain) delivers them.
    injected.push({ role: 'user', content: redactText(body, { secrets }) });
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
