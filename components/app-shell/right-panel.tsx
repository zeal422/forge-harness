'use client';

import { memo, useState } from 'react';
import { Activity, FolderTree, ListChecks, X } from 'lucide-react';
import type { AppConfig } from '@/lib/client/types';
import type { ProjectRecord, SessionDetail, SessionSummary, TodoItem } from '@/lib/types';
import { cx } from '@/lib/utils';
import { isSessionWorkspaceProtected } from '@/lib/client/workspace-delete';
import { RunPanel } from '../run-panel';
import type { useRunPanelEditor } from '../run-panel-state';
import { TodoPanel } from '../todo-panel';
import { Button, EmptyState } from '../ui';
import { WorkspacePanel } from '../workspace-panel';

export const RIGHT_TABS = [
  { id: 'files', label: 'Files', icon: FolderTree },
  { id: 'todos', label: 'Todos', icon: ListChecks },
  { id: 'run', label: 'Run', icon: Activity },
] as const;

export type RightTab = (typeof RIGHT_TABS)[number]['id'];

export const RightPanel = memo(function RightPanel({
  rightTab,
  onTabChange,
  sessionId,
  session,
  config,
  editor,
  todos,
  workspaceVersion,
  visible,
  running,
  onRequestDelete,
  onCloseMobile,
  workspacePath,
  projectName,
  sessions,
  projects,
}: {
  rightTab: RightTab;
  onTabChange: (tab: RightTab) => void;
  sessionId: string | null;
  session: SessionDetail | null;
  config: AppConfig;
  editor: ReturnType<typeof useRunPanelEditor>;
  todos: TodoItem[];
  workspaceVersion: number;
  /** Whether this panel is actually on screen; hidden panels must not fetch. */
  visible: boolean;
  running: boolean;
  onRequestDelete: (session: SessionDetail, workspaceProtected: boolean) => void;
  onCloseMobile: () => void;
  workspacePath?: string;
  projectName?: string | null;
  sessions: SessionSummary[];
  projects: ProjectRecord[];
}) {
  // Lazy-mount the run panel on first open, then keep it mounted (hidden)
  // so its form does not render at all for users who never open the tab.
  const [runEverOpened, setRunEverOpened] = useState(rightTab === 'run');
  const [prevRightTab, setPrevRightTab] = useState(rightTab);
  if (rightTab !== prevRightTab) {
    setPrevRightTab(rightTab);
    if (rightTab === 'run') setRunEverOpened(true);
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-line flex h-10 shrink-0 items-center gap-1 border-b px-2">
        {RIGHT_TABS.map((tab) => {
          const Icon = tab.icon;
          return (
            <button
              key={tab.id}
              type="button"
              aria-pressed={rightTab === tab.id}
              onClick={() => onTabChange(tab.id)}
              className={cx(
                'flex h-7 items-center gap-1.5 rounded-md px-2.5 font-mono text-[10px] tracking-wide uppercase transition-colors',
                rightTab === tab.id
                  ? 'bg-surface-3 text-lime'
                  : 'text-muted-2 hover:bg-surface-2 hover:text-[#cfdae4]',
              )}
            >
              <Icon className="h-3 w-3" /> {tab.label}
            </button>
          );
        })}
        <Button
          size="icon"
          variant="ghost"
          className="ml-auto h-7 w-7 lg:hidden"
          onClick={onCloseMobile}
          aria-label="Close panel"
          title="Close panel"
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>
      <div className="min-h-0 flex-1">
        {rightTab === 'files' ? (
          <WorkspacePanel
            key={session?.id ?? 'none'}
            sessionId={session?.id ?? null}
            version={workspaceVersion}
            enabled={visible}
            displayPath={workspacePath}
            displayProjectName={projectName}
          />
        ) : rightTab === 'todos' ? (
          sessionId ? (
            <TodoPanel todos={todos} />
          ) : (
            <EmptyState
              icon={<ListChecks className="h-4 w-4" />}
              title="No session"
              description="Select a session to see its task list."
            />
          )
        ) : sessionId && session ? null : (
          <EmptyState
            icon={<Activity className="h-4 w-4" />}
            title="No session"
            description="Create a session to inspect run settings and stats."
          />
        )}
        {/* Kept mounted while other tabs are active so unsaved settings
            edits survive a tab switch instead of being silently discarded. */}
        {sessionId && session && runEverOpened ? (
          <div className={rightTab === 'run' ? 'flex h-full min-h-0 flex-col' : 'hidden'}>
            <RunPanel
              key={session.id}
              session={session}
              config={config}
              editor={editor}
              running={running}
              onRequestDelete={onRequestDelete}
              workspacePath={workspacePath}
              projectName={projectName}
              workspaceProtected={isSessionWorkspaceProtected(
                session,
                sessions,
                projects,
                config.workspaceRoot,
              )}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
});
