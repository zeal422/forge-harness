import type { ProviderModelSuggestion } from './types';

export const model = (
  id: string,
  label: string,
  contextWindow?: number,
): ProviderModelSuggestion => (contextWindow ? { id, label, contextWindow } : { id, label });

/**
 * Parses a comma-separated model list from the environment, falling back to a
 * single model id. Used by local-runtime presets so self-hosted servers can
 * expose the exact model ids they have loaded.
 */
export function envModelList(raw: string | undefined, fallback: string): ProviderModelSuggestion[] {
  const ids = (raw ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return (ids.length > 0 ? ids : [fallback]).map((id) => model(id, id));
}
