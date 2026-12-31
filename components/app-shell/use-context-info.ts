'use client';

import { useMemo } from 'react';
import type { SessionDetail } from '@/lib/types';
import type { AppConfig } from '@/lib/client/types';
import { computeContextUsage, type ContextUsage } from '@/lib/client/context-usage';

/** Estimated context usage for the composer, or null without a session. */
export function useContextInfo({
  session,
  model,
  providerId,
  config,
}: {
  session: SessionDetail | null;
  model: string;
  providerId: string;
  config: AppConfig | null;
}): ContextUsage | null {
  return useMemo(() => {
    if (!session) return null;
    const activeProvider = config?.providers.find((item) => item.id === providerId);
    const limitTokens =
      activeProvider?.models.find((item) => item.id === model)?.contextWindow ?? null;
    return computeContextUsage(session.messages, limitTokens);
  }, [config, model, providerId, session]);
}
