import type { ToolContext } from '@/lib/tools/types';
import type { AgentEvent } from '@/lib/agent/types';
import type { TodoItem } from '@/lib/types';

export interface AskCall {
  question: string;
  options?: string[];
  optionIds?: string[];
  displayOptions?: string[];
  interactionId?: string;
  toolCallInstanceId?: string;
}

export function makeToolContext(options: {
  workspace: string;
  signal?: AbortSignal;
  askAnswer?: string;
  todos?: TodoItem[];
  secrets?: ToolContext['secrets'];
  runSubagent?: ToolContext['runSubagent'];
}): { ctx: ToolContext; events: AgentEvent[]; todos: TodoItem[]; askCalls: AskCall[] } {
  const events: AgentEvent[] = [];
  const askCalls: AskCall[] = [];
  const todos = options.todos ?? [];
  const ctx: ToolContext = {
    sessionId: 'test-session',
    callId: 'call-1',
    toolCallInstanceId: 'call-1',
    workspace: options.workspace,
    dataDir: options.workspace,
    signal: options.signal ?? new AbortController().signal,
    todos,
    secrets: options.secrets,
    emit: (event) => events.push(event),
    setTodos: (next) => {
      todos.splice(0, todos.length, ...next);
      events.push({ type: 'todo_update', todos: next });
    },
    askUser: async (
      question,
      opts,
      optionIds,
      displayOptions,
      interactionId,
      toolCallInstanceId,
    ) => {
      askCalls.push({
        question,
        options: opts,
        optionIds,
        displayOptions,
        interactionId,
        toolCallInstanceId,
      });
      return options.askAnswer ?? '';
    },
    runSubagent: options.runSubagent,
  };
  return { ctx, events, todos, askCalls };
}
