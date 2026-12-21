'use client';

import { useMemo } from 'react';
import type { SessionDetail } from '@/lib/types';
import type { AppConfig } from '@/lib/client/types';
import { estimateCharsToTokens } from '@/lib/utils';

/** Estimated context usage chip data for the composer. */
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
}) {
  return useMemo(() => {
    if (!session) return null;
    const activeProvider = config?.providers.find((item) => item.id === providerId);
    const models = activeProvider?.models ?? [{ id: model, label: model }];
    const contextChars =
      (session.systemPrompt?.length ?? 0) +
      session.messages.reduce(
        (sum, message) =>
          sum +
          message.content.length +
          message.toolCalls.reduce(
            (callSum, call) =>
              callSum +
              (call.result?.length ?? 0) +
              (typeof call.data === 'string' ? call.data.length : 0),
            0,
          ),
        0,
      );
    return {
      estimatedTokens: estimateCharsToTokens(contextChars),
      limitTokens:
        models.find((item) => item.id === model)?.contextWindow ??
        activeProvider?.models.find((item) => item.id === model)?.contextWindow ??
        null,
    };
  }, [config, model, providerId, session]);
}
