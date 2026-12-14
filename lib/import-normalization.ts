import type { PermissionMode } from './types';

/**
 * Deployment-specific normalization for imported session metadata. Hosted
 * imports are capped to the hosted schema maxima and forced to `auto`;
 * local imports keep values unchanged. Pure field selection: request
 * parsing, validation, and persistence stay in the import route.
 */
export function normalizeImportedSessionFields(
  sessionPart: Record<string, unknown>,
  hosted: boolean,
): {
  model?: string;
  providerId?: string;
  permissionMode?: PermissionMode;
  systemPrompt: string | null;
} {
  const model =
    typeof sessionPart.model === 'string' && sessionPart.model.trim()
      ? sessionPart.model
      : undefined;
  const providerId =
    typeof sessionPart.providerId === 'string' && sessionPart.providerId.trim()
      ? sessionPart.providerId
      : undefined;
  return {
    model: hosted ? model?.slice(0, 120) : model,
    providerId: hosted ? providerId?.slice(0, 60) : providerId,
    permissionMode: hosted
      ? 'auto'
      : typeof sessionPart.permissionMode === 'string' &&
          ['default', 'plan', 'auto'].includes(sessionPart.permissionMode)
        ? (sessionPart.permissionMode as PermissionMode)
        : undefined,
    systemPrompt:
      typeof sessionPart.systemPrompt === 'string'
        ? hosted
          ? sessionPart.systemPrompt.slice(0, 20_000)
          : sessionPart.systemPrompt
        : null,
  };
}
