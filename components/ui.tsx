import type { ButtonHTMLAttributes, ReactNode, RefAttributes } from 'react';
import { LoaderCircle } from 'lucide-react';
import { cx } from '@/lib/utils';

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'outline';
type ButtonSize = 'sm' | 'md' | 'lg' | 'icon';

const variantClasses: Record<ButtonVariant, string> = {
  primary:
    'bg-lime text-[#0b0e05] font-semibold hover:bg-lime-dim active:bg-lime disabled:bg-[#3a4520] disabled:text-[#7f8b66]',
  secondary:
    'bg-surface-3 text-fg border border-line-strong hover:bg-[#202a35] disabled:opacity-50',
  ghost: 'text-muted hover:bg-surface-3 hover:text-fg disabled:opacity-50',
  danger: 'bg-danger/10 text-danger border border-danger/30 hover:bg-danger/20 disabled:opacity-50',
  outline:
    'border border-line-strong text-fg hover:border-lime/50 hover:text-lime disabled:opacity-50',
};

const sizeClasses: Record<ButtonSize, string> = {
  sm: 'h-8 px-3 text-xs gap-2 rounded-md',
  md: 'h-9 px-3.5 text-sm gap-2 rounded-lg',
  lg: 'h-11 px-5 text-sm gap-2 rounded-xl',
  icon: 'h-8 w-8 justify-center rounded-lg',
};

export interface ButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement>, RefAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  className,
  children,
  disabled,
  type = 'button',
  ref,
  ...props
}: ButtonProps) {
  return (
    <button
      ref={ref}
      type={type}
      className={cx(
        'focus-visible:ring-lime/60 inline-flex items-center justify-center whitespace-nowrap transition-colors select-none focus-visible:ring-2 focus-visible:outline-none disabled:cursor-not-allowed',
        variantClasses[variant],
        sizeClasses[size],
        className,
      )}
      disabled={disabled || loading}
      {...props}
    >
      {loading ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : null}
      {children}
    </button>
  );
}

type BadgeVariant = 'neutral' | 'success' | 'warn' | 'danger' | 'accent' | 'info';

const badgeClasses: Record<BadgeVariant, string> = {
  neutral: 'bg-surface-3 text-muted border-line-strong',
  success: 'bg-mint/10 text-mint border-mint/25',
  warn: 'bg-warn/10 text-warn border-warn/25',
  danger: 'bg-danger/10 text-danger border-danger/25',
  accent: 'bg-lime/10 text-lime border-lime/25',
  info: 'bg-blue/10 text-blue border-blue/25',
};

export function Badge({
  variant = 'neutral',
  className,
  children,
}: {
  variant?: BadgeVariant;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={cx(
        'inline-flex items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-[10px] leading-none tracking-wide uppercase',
        badgeClasses[variant],
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <LoaderCircle className={cx('h-3.5 w-3.5 animate-spin', className)} />;
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="border-line-strong bg-surface-2 text-muted rounded border px-2 py-0.5 font-mono text-[10px]">
      {children}
    </kbd>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center">
      <div className="border-line bg-surface-2 text-muted flex h-10 w-10 items-center justify-center rounded-xl border">
        {icon}
      </div>
      <div>
        <p className="text-fg text-sm font-medium">{title}</p>
        <p className="text-muted mt-1 max-w-xs text-xs leading-relaxed">{description}</p>
      </div>
      {action}
    </div>
  );
}
