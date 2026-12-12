'use client';

import { useEffect } from 'react';

export default function RouteError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // Keep the stack in the console for bug reports; the UI stays actionable.
    console.error(error);
  }, [error]);

  return (
    <div className="bg-canvas flex h-dvh flex-col items-center justify-center gap-4 px-6">
      <div className="border-danger/40 bg-danger/10 flex h-10 w-10 items-center justify-center rounded-lg font-mono text-lg font-bold text-[#ffb4b4]">
        !
      </div>
      <p className="text-fg text-sm font-medium">The harness hit an unexpected error</p>
      <p className="text-muted max-w-md text-center font-mono text-xs leading-relaxed">
        {error.message || 'No details were available.'}
      </p>
      <button
        type="button"
        onClick={reset}
        className="bg-lime rounded-md px-3 py-1.5 font-mono text-xs font-semibold text-[#0b0e05] transition-opacity hover:opacity-90"
      >
        Try again
      </button>
    </div>
  );
}
