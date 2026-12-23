import type { PermissionMode } from '../types';

export type NoSessionField = 'provider' | 'model' | 'mode';

export interface NoSessionEdits {
  provider: boolean;
  model: boolean;
  mode: boolean;
}

export interface NoSessionDefaults {
  providerId: string;
  model: string;
  permissionMode?: PermissionMode;
}

export interface NoSessionDefaultTargets {
  setProviderId: (value: string) => void;
  setModel: (value: string) => void;
  applyDefaultMode: (mode: PermissionMode) => void;
}

export function createNoSessionEdits(): NoSessionEdits {
  return { provider: false, model: false, mode: false };
}

export function markNoSessionEdit(edits: NoSessionEdits, field: NoSessionField): void {
  edits[field] = true;
}

/**
 * Applies saved Settings defaults to the no-session composer only for fields
 * the user has not explicitly edited. Provider and model move as one
 * compatible pair: editing either field freezes both so a refresh cannot
 * combine an edited field with the other provider's model. With an active
 * session the visible composer belongs to that session; only the no-session
 * starting mode is updated.
 */
export function applyNoSessionDefaults(
  edits: NoSessionEdits,
  defaults: NoSessionDefaults,
  targets: NoSessionDefaultTargets,
  options: { activeSession: boolean },
): void {
  if (options.activeSession) {
    if (defaults.permissionMode) targets.applyDefaultMode(defaults.permissionMode);
    return;
  }
  if (!edits.provider && !edits.model) {
    targets.setProviderId(defaults.providerId);
    targets.setModel(defaults.model);
  }
  if (!edits.mode && defaults.permissionMode) targets.applyDefaultMode(defaults.permissionMode);
}
