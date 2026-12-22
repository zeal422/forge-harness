import type { PermissionMode } from '@/lib/types';

export const MODE_LABELS: Record<PermissionMode, string> = {
  auto: 'Auto',
  default: 'Default',
  plan: 'Plan',
};

export const MODE_TOOLTIPS: Record<PermissionMode, string> = {
  auto: 'Tools run without approval. Best for trusted, repetitive tasks.',
  default: 'Writes and shell commands need approval. Recommended for interactive work.',
  plan: 'Read-only research: no writes or commands. Skips setup commands, MCP startup, and hooks.',
};
