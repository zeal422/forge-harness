import { z } from 'zod';
import { apiError, assertSameOrigin, json, safeJsonBody, validate } from '@/lib/api';
import { getStore } from '@/lib/db';
import { resolveEffectiveDefaults } from '@/lib/app-settings';
import { listConfiguredProviderIds } from '@/lib/providers/credentials';
import { getProviderPreset } from '@/lib/providers/registry';
import { isVercelDeployment } from '@/lib/deploy-target';
import type { AppSettings } from '@/lib/types';
export const maxDuration = 300;

const patchSchema = z.strictObject({
  defaultProviderId: z.string().trim().min(1).max(60).nullable().optional(),
  defaultModel: z.string().trim().min(1).max(200).nullable().optional(),
  defaultPermissionMode: z.enum(['auto', 'default', 'plan']).nullable().optional(),
  lastProjectId: z.string().trim().min(1).max(128).nullable().optional(),
});

function settingsResponse(): Response {
  const store = getStore();
  const settings = store.getAppSettings();
  const effective = resolveEffectiveDefaults(settings, process.env.FORGE_DEFAULT_PROVIDER, {
    hosted: isVercelDeployment(),
    configuredProviderIds: listConfiguredProviderIds(store),
  });
  return json({
    settings: {
      defaultProviderId: effective.providerId,
      defaultModel: effective.model,
      defaultPermissionMode: effective.permissionMode,
      lastProjectId: settings.lastProjectId,
    },
  });
}

export async function GET() {
  return settingsResponse();
}

export async function PATCH(req: Request) {
  const guard = assertSameOrigin(req);
  if (guard) return guard;
  const body = await safeJsonBody(req);
  if (body === null) return apiError('Request body exceeds the 1 MB limit.', 413);
  const parsed = validate(patchSchema, body);
  if (!parsed.success) return apiError(parsed.error);
  const patch = parsed.data;
  const store = getStore();
  const current = store.getAppSettings();

  // Merge first, then validate the pair that would be stored: a model is
  // only meaningful against the preset it will resolve under. Mode-only
  // and lastProjectId-only updates skip pair validation so obsolete stored
  // defaults cannot block unrelated changes.
  const nextProviderId: string | null =
    patch.defaultProviderId === undefined ? current.defaultProviderId : patch.defaultProviderId;
  let nextModel: string | null =
    patch.defaultModel === undefined ? current.defaultModel : patch.defaultModel;
  if (
    patch.defaultProviderId !== undefined &&
    patch.defaultProviderId !== current.defaultProviderId &&
    patch.defaultModel === undefined
  ) {
    // Switching providers (including clearing to the env fallback) without
    // naming a model clears the stored model so the new preset default
    // applies instead of a stale cross-provider id.
    nextModel = null;
  }
  const providerOrModelSupplied =
    patch.defaultProviderId !== undefined || patch.defaultModel !== undefined;
  if (providerOrModelSupplied) {
    const providerChanged = nextProviderId !== current.defaultProviderId;
    const modelSupplied = patch.defaultModel !== undefined;
    // Validate against the provider the proposed settings resolve to: an
    // omitted provider resolves through the same effective fallback as GET
    // (an obsolete stored provider must not skip the env or catalog
    // fallback), and a cleared provider falls back to the env provider.
    const configuredProviderIds = listConfiguredProviderIds(store);
    const proposedProviderId =
      patch.defaultProviderId === undefined
        ? resolveEffectiveDefaults(current, process.env.FORGE_DEFAULT_PROVIDER, {
            configuredProviderIds,
          }).providerId
        : (nextProviderId ??
          resolveEffectiveDefaults(
            { ...current, defaultProviderId: null, defaultModel: null },
            process.env.FORGE_DEFAULT_PROVIDER,
            { configuredProviderIds },
          ).providerId);
    const pairPreset = getProviderPreset(proposedProviderId);
    if (patch.defaultProviderId !== undefined && nextProviderId !== null && !pairPreset) {
      return apiError('Unknown defaultProviderId.', 400);
    }
    // A no-op repeat of the current provider with no model supplied leaves
    // an unchanged obsolete stored model alone instead of failing; supplied
    // or changed values still validate.
    if (
      (modelSupplied || providerChanged) &&
      nextModel !== null &&
      !pairPreset?.models.some((model) => model.id === nextModel)
    ) {
      return apiError('defaultModel is not a model of the default provider.', 400);
    }
  }
  if (patch.lastProjectId != null && !store.getProject(patch.lastProjectId)) {
    return apiError('Unknown lastProjectId.', 400);
  }

  const update: Partial<AppSettings> = {};
  if (providerOrModelSupplied) {
    update.defaultProviderId = nextProviderId;
    update.defaultModel = nextModel;
  }
  if (patch.defaultPermissionMode !== undefined) {
    // Vercel mode is auto-only, same coercion as session creation.
    update.defaultPermissionMode =
      patch.defaultPermissionMode !== null && isVercelDeployment()
        ? 'auto'
        : patch.defaultPermissionMode;
  }
  if (patch.lastProjectId !== undefined) update.lastProjectId = patch.lastProjectId;
  if (Object.keys(update).length === 0) {
    return apiError('No settings changes supplied.', 400);
  }
  store.updateAppSettings(update);
  return settingsResponse();
}
