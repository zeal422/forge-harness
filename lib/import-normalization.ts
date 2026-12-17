import type { PermissionMode } from './types';

/**
 * Deployment-specific normalization for imported session metadata. Field
 * lengths are capped to the session schema maxima on every deployment
 * (the same bounds the create route enforces), and hosted imports are
 * additionally forced to `auto`. Pure field selection: request parsing,
 * validation, and persistence stay in the import route.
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
    model: model?.slice(0, 120),
    providerId: providerId?.slice(0, 60),
    permissionMode: hosted
      ? 'auto'
      : typeof sessionPart.permissionMode === 'string' &&
          ['default', 'plan', 'auto'].includes(sessionPart.permissionMode)
        ? (sessionPart.permissionMode as PermissionMode)
        : undefined,
    systemPrompt:
      typeof sessionPart.systemPrompt === 'string'
        ? sessionPart.systemPrompt.slice(0, 20_000)
        : null,
  };
}
