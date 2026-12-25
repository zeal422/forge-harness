import type { SessionDetail } from '@/lib/types';

// Shared env save/restore state is module-scoped; Vitest isolates test
// files, so each spec file gets its own saved snapshot.
const KEYS = ['VERCEL', 'VERCEL_ENV'] as const;
let saved: Array<{ key: (typeof KEYS)[number]; value: string | undefined; present: boolean }> = [];

export function setEnv(
  overrides: Partial<Record<(typeof KEYS)[number], string | undefined>>,
): void {
  if (saved.length === 0) {
    saved = KEYS.map((key) => ({ key, value: process.env[key], present: key in process.env }));
  }
  for (const key of KEYS) {
    const next = overrides[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
}

export function restoreSessionResponseEnv(): void {
  for (const { key, value, present } of saved) {
    if (present) process.env[key] = value;
    else delete process.env[key];
  }
  saved = [];
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function baseDetail(overrides: Partial<SessionDetail> = {}): SessionDetail {
  return {
    id: 'detail-1',
    title: 'Title',
    status: 'idle',
    model: 'test-model',
    providerId: 'test-provider',
    permissionMode: 'auto',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 0,
    stats: {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      toolCalls: 0,
      turns: 0,
      durationMs: 0,
      costUsd: 0,
    },
    systemPrompt: null,
    todos: [],
    messages: [],
    ...overrides,
  } as SessionDetail;
}
