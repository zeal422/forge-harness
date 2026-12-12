import type { ToolContext } from '@/lib/tools/types';
import type { AgentEvent } from '@/lib/agent/types';
import type { TodoItem } from '@/lib/types';

export function makeToolContext(options: {
  workspace: string;
  signal?: AbortSignal;
  askAnswer?: string;
  todos?: TodoItem[];
  runSubagent?: ToolContext['runSubagent'];
}): { ctx: ToolContext; events: AgentEvent[]; todos: TodoItem[] } {
  const events: AgentEvent[] = [];
  const todos = options.todos ?? [];
  const ctx: ToolContext = {
    sessionId: 'test-session',
    callId: 'call-1',
    workspace: options.workspace,
    dataDir: options.workspace,
    signal: options.signal ?? new AbortController().signal,
    todos,
    emit: (event) => events.push(event),
    setTodos: (next) => {
      todos.splice(0, todos.length, ...next);
      events.push({ type: 'todo_update', todos: next });
    },
    askUser: async () => options.askAnswer ?? '',
    runSubagent: options.runSubagent,
  };
  return { ctx, events, todos };
}
