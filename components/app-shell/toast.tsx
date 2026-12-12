'use client';

export function Toast({ message }: { message: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="border-line-strong bg-surface-3 fixed bottom-16 left-1/2 z-[60] max-w-md -translate-x-1/2 rounded-lg border px-3.5 py-2 text-xs whitespace-pre-line text-[#dbe4ec] shadow-xl"
    >
      {message}
    </div>
  );
}
