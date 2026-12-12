'use client';

import { CheckCircle2, Circle, ListChecks } from 'lucide-react';
import type { TodoItem } from '@/lib/types';
import { cx } from '@/lib/utils';
import { Badge, EmptyState } from './ui';

export function TodoPanel({ todos }: { todos: TodoItem[] }) {
  if (todos.length === 0) {
    return (
      <EmptyState
        icon={<ListChecks className="h-4 w-4" />}
        title="No task list yet"
        description="The agent creates a checklist here before multi-step work."
      />
    );
  }

  const completed = todos.filter((todo) => todo.status === 'completed').length;

  return (
    <div className="flex h-full flex-col">
      <div className="border-line border-b px-3 py-2">
        <div className="flex items-center justify-between">
          <span className="text-muted-2 font-mono text-[9px] tracking-widest uppercase">
            task list
          </span>
          <span className="text-muted font-mono text-[10px]">
            {completed}/{todos.length}
          </span>
        </div>
        <div className="bg-surface-3 mt-1.5 h-1 overflow-hidden rounded-full">
          <div
            className="bg-lime h-full rounded-full transition-all"
            style={{ width: `${Math.round((completed / todos.length) * 100)}%` }}
          />
        </div>
      </div>
      <ul className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
        {todos.map((todo) => (
          <li
            key={todo.id}
            className={cx(
              'flex items-start gap-2 rounded-lg border px-2.5 py-2',
              todo.status === 'completed'
                ? 'bg-surface-2/60 border-transparent'
                : todo.status === 'in_progress'
                  ? 'border-lime/25 bg-lime/[0.06]'
                  : 'border-line bg-surface',
            )}
          >
            <span className="mt-0.5">
              {todo.status === 'completed' ? (
                <CheckCircle2 className="text-mint h-3.5 w-3.5" />
              ) : todo.status === 'in_progress' ? (
                <Circle className="fill-lime text-lime h-3.5 w-3.5" />
              ) : (
                <Circle className="text-muted-2 h-3.5 w-3.5" />
              )}
            </span>
            <p
              className={cx(
                'min-w-0 flex-1 text-[11.5px] leading-relaxed',
                todo.status === 'completed' ? 'text-muted-2 line-through' : 'text-[#cfdae4]',
              )}
            >
              {todo.content}
            </p>
            {todo.priority === 'high' ? <Badge variant="warn">high</Badge> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
