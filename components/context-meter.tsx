'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  ContextUsage,
  ContextUsageShare,
  ContextUsageStatus,
} from '@/lib/client/context-usage';
import { formatTokens } from '@/lib/utils';
import { hasOpenAlertDialog } from '@/lib/client/modal-layer';

const STATUS_TEXT: Record<ContextUsageStatus, string> = {
  normal: 'text-lime',
  warn: 'text-warn',
  danger: 'text-danger',
};

const STATUS_BAR: Record<ContextUsageStatus, string> = {
  normal: 'bg-lime',
  warn: 'bg-warn',
  danger: 'bg-danger',
};

function UsageBar({ share, label }: { share: ContextUsageShare; label: string }) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={share.visualPercent}
      className="bg-surface-2 h-1.5 overflow-hidden rounded-full"
    >
      <div
        className={`${STATUS_BAR[share.status]} h-full rounded-full transition-[width]`}
        style={{ width: `${share.visualPercent}%` }}
      />
    </div>
  );
}

function remainingLine(remainingTokens: number, positiveTail: string, overTail: string): string {
  return remainingTokens >= 0
    ? `~${formatTokens(remainingTokens)} tokens ${positiveTail}`
    : `Over by ~${formatTokens(-remainingTokens)} tokens. ${overTail}`;
}

/**
 * Pixels to shift the panel left so it stays inside the viewport when
 * the trigger sits near the right edge (panel width matches the CSS
 * `min(320px, calc(100vw - 2rem))`).
 */
export function panelShiftFor(triggerLeft: number, viewportWidth: number): number {
  const panelWidth = Math.min(320, Math.max(0, viewportWidth - 32));
  return Math.max(0, triggerLeft + panelWidth - (viewportWidth - 16));
}

/**
 * Composer context pill and popover. The headline percent is against
 * Forge's history budget before auto-compaction, because that is the
 * limit users actually hit; the model window is secondary context.
 */
export function ContextMeter({ info }: { info: ContextUsage }) {
  const [open, setOpen] = useState(false);
  const [panelShift, setPanelShift] = useState(0);
  const [panelMaxHeight, setPanelMaxHeight] = useState<number | undefined>(undefined);
  const rootRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const headingId = useId();

  const close = useCallback(() => setOpen(false), []);

  // Keep the panel inside the viewport: shift left near the right edge
  // and cap height below the trigger at short viewport heights (the
  // static CSS cap alone can push the top past the viewport there);
  // recompute on resize while open.
  useEffect(() => {
    if (!open) return;
    const update = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      setPanelShift(rect ? panelShiftFor(rect.left, window.innerWidth) : 0);
      setPanelMaxHeight(rect ? Math.max(0, rect.top - 16) : undefined);
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      // A modal dialog above this popover (picker/settings/confirm)
      // owns Escape; leave the key for its handler instead of closing
      // the background popover and moving focus behind it.
      if (hasOpenAlertDialog()) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      // Focus inside another layer's menu owns Escape; let it close
      // that layer instead of closing this popover behind it.
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        !rootRef.current?.contains(active) &&
        active.closest('[role="menu"], [role="listbox"]')
      )
        return;
      // Capture phase plus immediate propagation stop: this popover is
      // the topmost layer for Escape, so same-target handlers registered
      // later (e.g. a picker opened by keyboard) never see the key.
      event.stopPropagation();
      event.stopImmediatePropagation();
      close();
      triggerRef.current?.focus();
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, close]);

  const { history, model } = info;
  const modelAria = model
    ? `Model window ${model.percent}% used, about ${formatTokens(info.limitTokens)} tokens.`
    : 'Model window unknown for this model.';
  // Visible text leads the accessible name (axe label-content-name-mismatch).
  const ariaLabel =
    `Context ${history.percent}% used · ~${formatTokens(info.estimatedTokens)}. ` +
    `${history.percent}% of the ~${formatTokens(info.historyBudgetTokens)} token ` +
    `history budget used, about ${formatTokens(info.estimatedTokens)} estimated tokens. ${modelAria} ` +
    'Activate for the breakdown.';

  return (
    <span ref={rootRef} className="relative inline-flex shrink-0">
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-controls={panelId}
        aria-haspopup="dialog"
        onClick={() => setOpen((value) => !value)}
        className="border-line-strong bg-surface text-fg hover:border-lime/50 focus-visible:ring-lime/50 inline-flex items-center gap-2 rounded-full border px-2.5 py-1 font-mono text-[11px] transition-colors focus-visible:ring-2 focus-visible:outline-none"
      >
        <svg
          viewBox="0 0 14 14"
          className="h-4 w-4 shrink-0 -rotate-90"
          aria-hidden="true"
          focusable="false"
        >
          <circle cx="7" cy="7" r="5" fill="none" strokeWidth="2" className="stroke-surface-3" />
          <circle
            cx="7"
            cy="7"
            r="5"
            fill="none"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={31.4}
            strokeDashoffset={31.4 * (1 - history.visualPercent / 100)}
            className={`stroke-current ${STATUS_TEXT[history.status]}`}
          />
        </svg>
        <span>
          Context {history.percent}% used · ~{formatTokens(info.estimatedTokens)}
        </span>
      </button>
      {open ? (
        <span
          id={panelId}
          role="dialog"
          aria-labelledby={headingId}
          style={{
            left: panelShift > 0 ? -panelShift : undefined,
            maxHeight: panelMaxHeight,
          }}
          className="border-line-strong bg-surface absolute bottom-full left-0 z-[60] mb-2 block max-h-[calc(100dvh-6rem)] w-[min(320px,calc(100vw-2rem))] overflow-y-auto rounded-xl border p-4 shadow-2xl shadow-black/60"
        >
          <span className="flex items-center justify-between gap-2">
            <span id={headingId} className="text-fg text-sm font-semibold">
              Context window
            </span>
            <button
              type="button"
              aria-label="Close context details"
              onClick={() => {
                close();
                triggerRef.current?.focus();
              }}
              className="text-muted-2 hover:text-fg focus-visible:ring-lime/50 grid h-6 w-6 shrink-0 place-items-center rounded text-sm leading-none focus-visible:ring-2 focus-visible:outline-none"
            >
              ×
            </button>
          </span>

          <span className="mt-4 block">
            <span className="text-muted-2 block text-[10px] tracking-widest uppercase">
              History before compaction
            </span>
            <span className="text-fg mt-1 block font-mono text-xs">
              ~{formatTokens(info.estimatedTokens)} / ~{formatTokens(info.historyBudgetTokens)}{' '}
              tokens · {history.percent}% used
            </span>
            <span className="mt-1.5 block">
              <UsageBar share={history} label="History budget used" />
            </span>
            <span className="text-muted-2 mt-1 block text-xs leading-relaxed">
              {remainingLine(
                history.remainingTokens,
                'left before auto-compaction.',
                'Forge will compact older history before the next run.',
              )}
            </span>
            <span className="text-muted-2 mt-1 block text-xs leading-relaxed">
              Forge auto-compacts when history reaches {info.historyBudgetChars.toLocaleString()}{' '}
              characters, well before most model windows fill.
            </span>
          </span>

          <span className="mt-4 block">
            <span className="text-muted-2 block text-[10px] tracking-widest uppercase">
              Model window
            </span>
            {model && info.limitTokens ? (
              <>
                <span className="text-fg mt-1 block font-mono text-xs">
                  ~{formatTokens(info.estimatedTokens)} / {formatTokens(info.limitTokens)} tokens ·{' '}
                  {model.percent}% used
                </span>
                <span className="mt-1.5 block">
                  <UsageBar share={model} label="Model window used" />
                </span>
                <span className="text-muted-2 mt-1 block text-xs leading-relaxed">
                  {remainingLine(
                    model.remainingTokens,
                    'remaining in the documented model window.',
                    'Past the documented model window; the provider may reject the request.',
                  )}
                </span>
              </>
            ) : (
              <span className="text-muted-2 mt-1 block text-xs leading-relaxed">
                This model has no documented context window, so only the history budget above
                applies.
              </span>
            )}
          </span>

          <span className="mt-4 block">
            <span className="text-muted-2 block text-[10px] tracking-widest uppercase">
              Estimated breakdown
            </span>
            {info.estimatedTokens === 0 ? (
              <span className="text-muted-2 mt-1 block text-xs leading-relaxed">
                No messages in this session yet.
              </span>
            ) : (
              info.categories.map((category) => (
                <span key={category.key} className="mt-1 flex items-baseline justify-between gap-3">
                  <span className="text-fg/80 text-xs">{category.label}</span>
                  <span className="text-fg font-mono text-xs">
                    ~{formatTokens(category.tokens)}
                  </span>
                </span>
              ))
            )}
          </span>

          <span className="text-muted-2 border-line mt-3 block border-t pt-2 text-xs leading-relaxed">
            Estimated at ~4 characters per token from the stored transcript. Excludes the assembled
            system prompt and per-run prompt context, images, and server-side replay state
            (reasoning and signed thinking blocks), so actual usage can be higher and
            auto-compaction can trigger sooner. Providers count tokens differently. Run /compact to
            summarize older history now.
          </span>
        </span>
      ) : null}
    </span>
  );
}
