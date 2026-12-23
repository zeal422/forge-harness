'use client';

import type { ComponentProps, ReactNode } from 'react';
import { ChatView } from '../chat-view';
import { Composer } from '../composer';
import { SessionLoadAlert } from './boot-screen';
import { MobileDrawers, type MobilePanel } from './mobile-drawers';
import { Toast } from './toast';
import { TopBar } from './top-bar';

export interface AppFrameProps {
  sidebar: ReactNode;
  rightPanel: ReactNode;
  mobilePanel: MobilePanel;
  onCloseMobilePanel: () => void;
  toast: string | null;
  overlays: ReactNode;
  header: ComponentProps<typeof TopBar>;
  sessionLoadError: string | null;
  failedSessionId: string | null;
  sessionId: string | null;
  loadSession: (id: string) => Promise<void>;
  chat: ComponentProps<typeof ChatView>;
  composer: ComponentProps<typeof Composer>;
}

/**
 * Static layout frame for the shell. AppShell owns all state and handlers;
 * this component only composes the sidebar, drawers, main column, and side
 * panel so the shell file stays within its line budget.
 */
export function AppFrame({
  sidebar,
  rightPanel,
  mobilePanel,
  onCloseMobilePanel,
  toast,
  overlays,
  header,
  sessionLoadError,
  failedSessionId,
  sessionId,
  loadSession,
  chat,
  composer,
}: AppFrameProps) {
  return (
    <div className="bg-canvas flex h-dvh overflow-hidden">
      <div className="border-line hidden w-[264px] shrink-0 border-r lg:block">{sidebar}</div>
      <MobileDrawers
        mobilePanel={mobilePanel}
        onClose={onCloseMobilePanel}
        sidebar={sidebar}
        rightPanel={mobilePanel === 'right' ? rightPanel : null}
      />
      <main className="flex min-w-0 flex-1 flex-col">
        <h1 className="sr-only">Forge coding harness</h1>
        <TopBar {...header} />
        {sessionLoadError && !chat.hasSession ? (
          <SessionLoadAlert
            message={sessionLoadError}
            onRetry={() => {
              const retryId = failedSessionId ?? sessionId;
              if (retryId) void loadSession(retryId).catch(() => undefined);
            }}
          />
        ) : null}
        {sessionLoadError && !chat.hasSession ? (
          <div data-chat-scroll="" tabIndex={-1} className="min-h-0 flex-1" />
        ) : (
          <ChatView {...chat} />
        )}
        <Composer {...composer} />
      </main>
      <aside
        aria-label="Session details"
        className={`border-line bg-surface w-[356px] shrink-0 border-l ${
          header.rightOpen && mobilePanel !== 'right' ? 'hidden lg:block' : 'hidden'
        }`}
      >
        {mobilePanel === 'right' ? null : rightPanel}
      </aside>
      {toast ? <Toast message={toast} /> : null}
      {overlays}
    </div>
  );
}
