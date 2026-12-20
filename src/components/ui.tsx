import { useEffect, type ReactNode } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';

export const UI_CARD =
  'bg-white dark:bg-[#12161f] border border-slate-200 dark:border-slate-800/90 rounded-xl shadow-[0_1px_2px_rgba(15,23,42,0.03)] dark:shadow-none transition-colors';

export const UI_CARD_ACCENT =
  'bg-white dark:bg-[#12161f] border border-slate-200 dark:border-amber-500/25 rounded-xl shadow-[0_1px_3px_rgba(15,23,42,0.04)] dark:shadow-none transition-colors';

export const UI_WELL =
  'bg-slate-50/90 dark:bg-[#0e121a] border border-slate-200/90 dark:border-slate-800/90 rounded-lg';

export const UI_INPUT =
  'w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0e1219] px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-teal-700 dark:focus:border-amber-400 focus:outline-none min-h-[40px] transition-colors';

export const UI_INPUT_COMPACT =
  'w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0e1219] px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-teal-700 dark:focus:border-amber-400 focus:outline-none min-h-[38px] transition-colors';

export const UI_BTN_PRIMARY =
  'inline-flex items-center justify-center gap-2 px-4 py-2 text-xs sm:text-sm font-semibold text-white bg-teal-700 hover:bg-teal-800 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400 disabled:bg-slate-300 dark:disabled:bg-slate-800 dark:disabled:text-slate-500 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[40px]';

export const UI_BTN_SECONDARY =
  'inline-flex items-center justify-center gap-2 px-3.5 py-2 text-xs sm:text-sm font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#161b26] border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-[#1e2534] disabled:opacity-50 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[40px]';

export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: string;
  title: string;
  description: string;
  actions?: ReactNode;
}) {
  return (
    <header className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 border-b border-slate-200 dark:border-slate-800/90 pb-6">
      <div className="space-y-2 max-w-3xl">
        {eyebrow && (
          <p className="text-xs font-medium text-teal-800 dark:text-amber-400 tracking-wide">
            {eyebrow}
          </p>
        )}
        <h1 className="font-editorial text-2xl sm:text-3xl font-semibold text-slate-900 dark:text-slate-50 text-balance leading-tight">
          {title}
        </h1>
        <p className="text-sm sm:text-base text-slate-600 dark:text-slate-400 leading-relaxed">
          {description}
        </p>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2.5 shrink-0">{actions}</div>}
    </header>
  );
}

export function StatusBanner({
  variant,
  title,
  message,
  action,
  onDismiss,
}: {
  variant: 'success' | 'warning' | 'error' | 'info';
  title?: string;
  message: string;
  action?: ReactNode;
  onDismiss?: () => void;
}) {
  const styles = {
    success:
      'bg-emerald-50 dark:bg-emerald-950/35 border-emerald-200 dark:border-emerald-800/60 text-emerald-900 dark:text-emerald-200',
    warning:
      'bg-amber-50 dark:bg-amber-950/35 border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-200',
    error:
      'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-900/60 text-red-900 dark:text-red-200',
    info:
      'bg-slate-100 dark:bg-slate-800/70 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200',
  }[variant];

  const Icon =
    variant === 'success'
      ? CheckCircle2
      : variant === 'warning'
        ? AlertTriangle
        : variant === 'error'
          ? AlertCircle
          : Info;

  return (
    <div
      role={variant === 'error' || variant === 'warning' ? 'alert' : 'status'}
      className={`p-3.5 rounded-xl border text-xs flex items-start justify-between gap-3 ${styles}`}
    >
      <div className="flex items-start gap-2.5 min-w-0">
        <Icon className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
        <div className="space-y-1 min-w-0">
          {title && <p className="font-semibold text-xs sm:text-sm">{title}</p>}
          <p className="leading-relaxed">{message}</p>
        </div>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        {action}
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Fechar aviso"
            className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}

export function ConfirmModal({
  open,
  title,
  description,
  confirmLabel = 'Confirmar',
  cancelLabel = 'Cancelar',
  danger = true,
  busy = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onCancel();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, busy, onCancel]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-modal-title"
      className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div className="bg-white dark:bg-[#12161f] border border-slate-200 dark:border-slate-700 rounded-2xl max-w-md w-full p-6 space-y-5 shadow-xl">
        <div className="space-y-2">
          <h2
            id="confirm-modal-title"
            className="font-editorial text-xl font-semibold text-slate-900 dark:text-slate-50"
          >
            {title}
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">{description}</p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className={UI_BTN_SECONDARY}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void onConfirm()}
            className={
              danger
                ? 'inline-flex items-center justify-center gap-2 px-4 py-2 text-xs sm:text-sm font-semibold text-white bg-red-700 hover:bg-red-800 disabled:opacity-50 rounded-lg transition-colors min-h-[40px]'
                : UI_BTN_PRIMARY
            }
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export function PanelSkeleton({ lines, rows }: { lines?: number; rows?: number }) {
  const count = lines ?? rows ?? 3;
  return (
    <div className={`${UI_CARD} p-6 space-y-4`} aria-busy="true" aria-label="Carregando conteúdo">
      <div className="h-5 w-1/3 rounded epona-skeleton" />
      <div className="space-y-2.5">
        {Array.from({ length: count }).map((_, idx) => (
          <div
            key={idx}
            className={`h-3.5 rounded epona-skeleton ${idx === count - 1 ? 'w-2/3' : 'w-full'}`}
          />
        ))}
      </div>
    </div>
  );
}
