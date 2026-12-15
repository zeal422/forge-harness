import { formatTokens } from '@/lib/utils';

export function ContextMeter({
  info,
}: {
  info: { estimatedTokens: number; limitTokens: number | null };
}) {
  const percent = info.limitTokens
    ? Math.min(999, Math.round((info.estimatedTokens / info.limitTokens) * 100))
    : null;
  return (
    <span
      className="text-muted-2 font-mono text-[9.5px]"
      title="Estimated size of the context the next run would send, from the stored transcript plus the system prompt. The limit comes from the model's documented window."
    >
      ctx ~{formatTokens(info.estimatedTokens)}
      {info.limitTokens ? (
        <>
          {' '}
          · {formatTokens(info.limitTokens)} limit · {percent}%
        </>
      ) : (
        ' · limit unknown'
      )}
    </span>
  );
}
