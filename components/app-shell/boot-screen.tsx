'use client';

import type { AppConfig } from '@/lib/client/types';
import { Button, Spinner } from '../ui';

export function SessionLoadAlert({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="border-danger/30 bg-danger/[0.06] mx-4 mt-3 flex items-center gap-3 rounded-lg border px-3 py-2"
    >
      <p className="text-danger flex-1 text-xs">Failed to load this session: {message}</p>
      <Button size="sm" variant="outline" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

export function BootScreen({
  loading,
  config,
  bootError,
  onRetry,
}: {
  loading: boolean;
  config: AppConfig | null;
  bootError: string | null;
  onRetry: () => void;
}) {
  if (loading || (!config && !bootError)) {
    return (
      <div className="bg-canvas flex h-dvh flex-col items-center justify-center gap-4">
        <div className="bg-lime flex h-10 w-10 items-center justify-center rounded-lg font-mono text-lg font-bold text-[#0b0e05]">
          F
        </div>
        <p className="text-muted font-mono text-xs tracking-[0.3em] uppercase">Starting Forge</p>
        <Spinner className="text-lime h-4 w-4" />
      </div>
    );
  }

  return (
    <div className="bg-canvas flex h-dvh flex-col items-center justify-center gap-4 px-6">
      <div className="border-danger/40 bg-danger/10 flex h-10 w-10 items-center justify-center rounded-lg font-mono text-lg font-bold text-[#ffb4b4]">
        !
      </div>
      <p className="text-fg text-sm font-medium">Forge could not start</p>
      <p className="text-muted max-w-md text-center text-xs leading-relaxed">{bootError}</p>
      <Button variant="primary" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}
