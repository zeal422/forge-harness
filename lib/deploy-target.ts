import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

/**
 * Deployment target detection shared by storage and runtime behavior.
 * Vercel sets `VERCEL=1` and `VERCEL_ENV` (`production`, `preview`, or
 * `development`) at runtime when system environment variables are enabled;
 * the development value covers `vercel dev`, which must keep local storage.
 */
export function isVercelDeployment(): boolean {
  return process.env.VERCEL === '1' && process.env.VERCEL_ENV !== 'development';
}

declare global {
  var __forgeBootId: string | undefined;
}

/**
 * Boot-instance identifier for cross-instance diagnosis. Cached on
 * `globalThis` so duplicated module evaluation across bundles within one
 * process cannot mint a second id; separate processes never share it.
 */
export function getBootId(): string {
  if (!globalThis.__forgeBootId) {
    globalThis.__forgeBootId = randomUUID();
  }
  return globalThis.__forgeBootId;
}

/** Platform request-body ceiling on Vercel; local caps stay as configured. */
export const VERCEL_BODY_LIMIT_BYTES = 4_000_000;

/** Effective body limit for a route: the local cap, clamped on Vercel. */
export function effectiveBodyLimit(localLimit: number): number {
  return isVercelDeployment() ? Math.min(localLimit, VERCEL_BODY_LIMIT_BYTES) : localLimit;
}

export function resolveDataDir(): string {
  return (
    process.env.HARNESS_DATA ??
    (isVercelDeployment()
      ? path.join(os.tmpdir(), 'forge-data')
      : path.join(/*turbopackIgnore: true*/ process.cwd(), 'data'))
  );
}
