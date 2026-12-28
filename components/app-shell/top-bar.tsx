'use client';

import { FolderGit2, PanelLeft, PanelRight } from 'lucide-react';
import { Badge, Button } from '../ui';

export function TopBar({
  title,
  subtitle,
  running,
  llmConfigured,
  rightOpen,
  onOpenSessions,
  onOpenMobileRight,
  onToggleRight,
}: {
  title: string;
  subtitle: string;
  running: boolean;
  llmConfigured: boolean;
  rightOpen: boolean;
  onOpenSessions: () => void;
  onOpenMobileRight: () => void;
  onToggleRight: () => void;
}) {
  return (
    <header className="border-line bg-surface/80 flex h-12 shrink-0 items-center gap-2 border-b px-3 backdrop-blur">
      <Button
        size="icon"
        variant="ghost"
        className="lg:hidden"
        onClick={onOpenSessions}
        aria-label="Sessions"
        title="Sessions"
      >
        <PanelLeft className="h-4 w-4" />
      </Button>
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium text-[#e4ebf1]">{title}</p>
        <p className="text-muted-2 flex items-center gap-1 font-mono text-[9px]" title={subtitle}>
          <FolderGit2 className="h-3 w-3 shrink-0" />
          <span className="min-w-0 truncate">{subtitle}</span>
        </p>
      </div>
      {running ? <Badge variant="info">running</Badge> : null}
      {!llmConfigured ? <Badge variant="danger">no model credentials</Badge> : null}
      <Button
        size="icon"
        variant="ghost"
        className="lg:hidden"
        onClick={onOpenMobileRight}
        aria-label="Workspace and run details"
        title="Workspace and run details"
      >
        <PanelRight className="h-4 w-4" />
      </Button>
      <Button
        size="icon"
        variant="ghost"
        className="hidden lg:inline-flex"
        onClick={onToggleRight}
        aria-label={rightOpen ? 'Hide side panel' : 'Show side panel'}
        title={rightOpen ? 'Hide side panel' : 'Show side panel'}
      >
        <PanelRight className="h-4 w-4" />
      </Button>
    </header>
  );
}
