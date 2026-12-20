import type { JobStatus } from '../types';

export function formatDuration(totalSeconds: number | null | undefined): string {
  if (totalSeconds === null || totalSeconds === undefined || !Number.isFinite(totalSeconds)) {
    return '00:00';
  }
  const sec = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || !Number.isFinite(bytes)) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(2)} MB`;
  if (bytes < 1024 ** 4) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  return `${(bytes / 1024 ** 4).toFixed(2)} TB`;
}

export function formatNumber(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '0';
  return new Intl.NumberFormat('pt-BR').format(n);
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function getJobStatusLabel(
  status: JobStatus,
  meta?: { providerId?: string; originalProviderId?: string }
): string {
  const switched =
    meta?.originalProviderId &&
    meta?.providerId &&
    meta.originalProviderId !== meta.providerId;

  switch (status) {
    case 'queued':
      return 'RETOMANDO · Na fila';
    case 'processing':
      return switched
        ? 'MOTOR ALTERNATIVO · Gerando segmentos'
        : 'GERANDO · Convertendo segmentos';
    case 'assembling':
      return 'MONTANDO MP3 ÚNICO';
    case 'completed':
      return 'CONCLUÍDO · MP3 único verificado';
    case 'paused_quota':
      return 'COTA ESGOTADA · Aguardando renovação';
    case 'paused_rate_limit':
      return 'LIMITE TEMPORÁRIO (HTTP 429)';
    case 'paused_ffmpeg':
      return 'AGUARDANDO FFMPEG · Checkpoint preservado';
    case 'paused_error':
      return 'PAUSADO · Falha recuperável';
    case 'paused_user':
      return 'PAUSADO PELO USUÁRIO';
    case 'cancelled':
      return 'CANCELADO · Segmentos preservados';
    case 'failed':
      return 'FALHA';
  }
}
