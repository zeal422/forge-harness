import type { ToolName } from '../types';

/**
 * Builds the one-line summary shown on tool cards. Client-safe: this module
 * must not import server-only code (fs, child_process, the tool registry).
 */
export function summarizeToolArgs(tool: ToolName, args: Record<string, unknown>): string {
  switch (tool) {
    case 'bash':
      return String(args.command ?? '').slice(0, 160);
    case 'read_file':
    case 'write_file':
    case 'edit_file':
      return String(args.path ?? '');
    case 'glob':
      return String(args.pattern ?? '');
    case 'grep':
      return String(args.pattern ?? '');
    case 'web_search':
      return String(args.query ?? '');
    case 'fetch_url':
      return String(args.url ?? '');
    case 'subagent':
      return String(args.description ?? '');
    case 'skill':
      return String(args.name ?? '');
    case 'ask_user':
      return String(args.question ?? '').slice(0, 160);
    case 'todo_write': {
      const todos = Array.isArray(args.todos) ? args.todos : [];
      return `${todos.length} task${todos.length === 1 ? '' : 's'}`;
    }
    default:
      return '';
  }
}
