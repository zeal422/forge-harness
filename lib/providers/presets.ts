import { AGGREGATOR_PRESETS } from './presets-aggregators';
import { FIRST_PARTY_PRESETS } from './presets-first-party';
import { LOCAL_PRESETS } from './presets-local';
import { REGIONAL_PRESETS } from './presets-regional';
import { SPECIALIST_PRESETS } from './presets-specialists';
import type { ProviderPreset } from './types';

/**
 * The provider catalog in resolution order. Pure data on purpose: adding a
 * provider is a new object in one of the group modules, and `registry.ts`
 * owns lookup plus env overrides. Order matters: configured-provider
 * resolution scans in preset order.
 */
export const PROVIDER_PRESETS: ProviderPreset[] = [
  ...FIRST_PARTY_PRESETS,
  ...REGIONAL_PRESETS,
  ...SPECIALIST_PRESETS,
  ...AGGREGATOR_PRESETS,
  ...LOCAL_PRESETS,
];
