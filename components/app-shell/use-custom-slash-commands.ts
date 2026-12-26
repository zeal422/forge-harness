'use client';

import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/client/api';
import {
  toCustomSlashCommands,
  type CustomSlashCommandInfo,
  type SlashCommand,
} from '@/lib/client/slash';

/**
 * Custom slash commands for the active session's workspace. Refetched on
 * session switch and whenever the workspace tree version bumps (a run or
 * compaction may have edited `.forge/commands`); a switch or unmount
 * cancels the in-flight load so one workspace's commands never leak into
 * another session's palette. Results are keyed by the session they were
 * loaded for, so a stale entry never renders under a new session.
 */
export function useCustomSlashCommands(
  sessionId: string | null,
  workspaceVersion: number,
): SlashCommand[] {
  const [loaded, setLoaded] = useState<{
    sessionId: string | null;
    commands: SlashCommand[];
  }>({ sessionId: null, commands: [] });

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    apiFetch<{ commands: CustomSlashCommandInfo[] }>(
      `/api/workspace/slash-commands?sessionId=${encodeURIComponent(sessionId)}`,
    )
      .then((result) => {
        if (!cancelled) {
          setLoaded({ sessionId, commands: toCustomSlashCommands(result.commands) });
        }
      })
      .catch(() => {
        if (!cancelled) setLoaded({ sessionId, commands: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, workspaceVersion]);

  return loaded.sessionId === sessionId ? loaded.commands : [];
}
