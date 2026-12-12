import { cx } from '@/lib/utils';

const MAX_DIFF_LINES = 500;

export function DiffView({ diff, className }: { diff: string; className?: string }) {
  const allLines = diff.split('\n');
  const truncated = allLines.length > MAX_DIFF_LINES;
  const lines = truncated ? allLines.slice(0, MAX_DIFF_LINES) : allLines;
  return (
    <div
      className={cx(
        'border-line overflow-x-auto rounded-lg border bg-[#0a0e13] py-2 font-mono text-[11px] leading-[1.55]',
        className,
      )}
    >
      {lines.map((line, index) => {
        if (line.startsWith('---') || line.startsWith('+++')) {
          return (
            <span key={index} className="diff-line text-muted-2">
              {line}
            </span>
          );
        }
        const tone = line.startsWith('@@')
          ? 'diff-hunk'
          : line.startsWith('+')
            ? 'diff-add'
            : line.startsWith('-')
              ? 'diff-del'
              : 'text-[#aeb9c4]';
        return (
          <span key={index} className={cx('diff-line', tone)}>
            {line || ' '}
          </span>
        );
      })}
      {truncated ? (
        <span className="text-warn block px-3 py-1.5 font-mono text-[10px]">
          Diff truncated at {MAX_DIFF_LINES} lines. {allLines.length - MAX_DIFF_LINES} more lines
          not shown. not shown.
        </span>
      ) : null}
    </div>
  );
}
