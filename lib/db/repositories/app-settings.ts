import type { DatabaseSync } from 'node:sqlite';
import type { AppSettings } from '../../types';
import { mapAppSettings, now } from '../mappers';
import type { AppSettingsRow } from '../rows';

export type StoredAppSettings = AppSettings & { updatedAt: string };

export function getAppSettings(db: DatabaseSync): StoredAppSettings {
  const row = db.prepare('SELECT * FROM app_settings WHERE id = 1').get() as unknown as
    AppSettingsRow | undefined;
  return mapAppSettings(row);
}

export function updateAppSettings(
  db: DatabaseSync,
  patch: Partial<AppSettings>,
): StoredAppSettings {
  const current = getAppSettings(db);
  const next: AppSettings = {
    defaultProviderId:
      patch.defaultProviderId === undefined ? current.defaultProviderId : patch.defaultProviderId,
    defaultModel: patch.defaultModel === undefined ? current.defaultModel : patch.defaultModel,
    defaultPermissionMode:
      patch.defaultPermissionMode === undefined
        ? current.defaultPermissionMode
        : patch.defaultPermissionMode,
    lastProjectId: patch.lastProjectId === undefined ? current.lastProjectId : patch.lastProjectId,
  };
  db.prepare(
    `INSERT INTO app_settings (id, default_provider_id, default_model, default_permission_mode, last_project_id, updated_at)
     VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       default_provider_id = excluded.default_provider_id,
       default_model = excluded.default_model,
       default_permission_mode = excluded.default_permission_mode,
       last_project_id = excluded.last_project_id,
       updated_at = excluded.updated_at`,
  ).run(
    next.defaultProviderId,
    next.defaultModel,
    next.defaultPermissionMode,
    next.lastProjectId,
    now(),
  );
  return getAppSettings(db);
}
