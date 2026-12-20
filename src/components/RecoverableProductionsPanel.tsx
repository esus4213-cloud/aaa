import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FolderOpen,
  FolderSearch,
  HardDrive,
  Loader2,
  Play,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { safeApiFetch } from '../lib/apiHelper';
import {
  loadCheckpointsFromIndexedDb,
  syncCheckpointsToIndexedDb,
} from '../lib/checkpointIndexedDb';
import { formatDateTime, formatNumber, getJobStatusLabel } from '../lib/format';
import type {
  JobRecord,
  RecoverableProductionSummary,
  StoragePersistenceInfo,
} from '../types';
import { UI_BTN_PRIMARY, UI_BTN_SECONDARY, UI_CARD } from './ui';

interface RecoverableProductionsPanelProps {
  jobs: JobRecord[];
  onResumeJob: (jobId: string) => Promise<void>;
  onInspectJob: (jobId: string) => void;
  onRefreshJobs?: () => Promise<void>;
  onOpenRecovery?: () => void;
}

interface RecoveryApiResponse {
  productions: RecoverableProductionSummary[];
  persistence: StoragePersistenceInfo;
  serverTime: string;
}

interface VerifyApiResponse {
  ok: boolean;
  report: {
    verifiedCount: number;
    reQueuedCount: number;
    missingCount: number;
    corruptCount: number;
    firstPendingSegmentIndex: number | null;
    recoveredFromBackup: boolean;
    checkpointSource: 'primary' | 'backup' | 'db_only';
  };
}

export function RecoverableProductionsPanel({
  jobs,
  onResumeJob,
  onInspectJob,
  onRefreshJobs,
  onOpenRecovery,
}: RecoverableProductionsPanelProps) {
  const [productions, setProductions] = useState<RecoverableProductionSummary[]>([]);
  const [persistence, setPersistence] = useState<StoragePersistenceInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [usingLocalMirror, setUsingLocalMirror] = useState(false);
  const [indexedDbSynced, setIndexedDbSynced] = useState(false);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [resumingId, setResumingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    jobId: string;
    tone: 'ok' | 'warn' | 'err';
    text: string;
  } | null>(null);

  const loadRecoverable = useCallback(async () => {
    setLoading(true);
    try {
      const res = await safeApiFetch<RecoveryApiResponse>('/api/recovery/productions');
      if (res.ok && res.data) {
        const list = res.data.productions || [];
        setProductions(list);
        setPersistence(res.data.persistence || null);
        setUsingLocalMirror(false);
        const mirrored = await syncCheckpointsToIndexedDb(
          list.map((item) => ({
            jobId: item.jobId,
            bookId: item.bookId,
            title: item.title,
            author: item.author,
            language: item.language,
            status: item.status,
            providerId: item.providerId,
            voiceId: item.voiceId,
            voiceName: item.voiceName,
            totalSegments: item.totalSegments,
            completedSegments: item.completedSegments,
            pendingSegments: item.pendingSegments,
            failedSegments: item.failedSegments,
            lastSavedAt: item.lastSavedAt,
            lastSavedSegmentIndex: item.lastSavedSegmentIndex,
            lastCheckpointChapter: item.lastCheckpointChapter,
            nextPendingSegmentIndex: item.nextPendingSegmentIndex,
            checkpointSource: item.checkpointSource,
            checkpointBackupAvailable: item.checkpointBackupAvailable,
            integrityState: item.integrityState,
            storageLocation: item.storageLocation,
          }))
        );
        setIndexedDbSynced(mirrored);
        return;
      }

      // Fallback to complementary browser IndexedDB mirror when server is unreachable/restarting
      const localList = await loadCheckpointsFromIndexedDb();
      if (localList.length > 0) {
        setUsingLocalMirror(true);
        setProductions(
          localList.map((item) => ({
            jobId: item.jobId,
            bookId: item.bookId,
            title: item.title,
            author: item.author,
            language: item.language,
            status: item.status as JobRecord['status'],
            providerId: item.providerId,
            voiceId: item.voiceId,
            voiceName: item.voiceName,
            totalSegments: item.totalSegments,
            completedSegments: item.completedSegments,
            pendingSegments: item.pendingSegments,
            failedSegments: item.failedSegments,
            lastSavedAt: item.lastSavedAt,
            lastSavedSegmentIndex: item.lastSavedSegmentIndex,
            lastCheckpointChapter: item.lastCheckpointChapter,
            nextPendingSegmentIndex: item.nextPendingSegmentIndex,
            checkpointSource: item.checkpointSource,
            checkpointBackupAvailable: item.checkpointBackupAvailable,
            integrityState: item.integrityState,
            lockActive: false,
            lockOwner: null,
            lockExpiresAt: null,
            isAbandoned: true,
            canResume: true,
            hasFinalAudio: false,
            errorCode: 'SERVER_UNREACHABLE',
            errorMessage: 'Exibindo cópia complementar do IndexedDB enquanto reconecta ao servidor.',
            storageLocation: item.storageLocation,
          }))
        );
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRecoverable();
  }, [loadRecoverable, jobs.length]);

  // Auto-refresh immediately after tab suspension/resume or network reconnection
  useEffect(() => {
    const onVisibleOrOnline = () => {
      if (document.visibilityState === 'visible') {
        void loadRecoverable();
        if (onRefreshJobs) void onRefreshJobs();
      }
    };
    document.addEventListener('visibilitychange', onVisibleOrOnline);
    window.addEventListener('online', onVisibleOrOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisibleOrOnline);
      window.removeEventListener('online', onVisibleOrOnline);
    };
  }, [loadRecoverable, onRefreshJobs]);

  const handleVerify = async (jobId: string) => {
    setVerifyingId(jobId);
    setFeedback(null);
    try {
      const res = await safeApiFetch<VerifyApiResponse>(
        `/api/jobs/${jobId}/checkpoint/verify`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fullAudioDecodeAll: false }),
        }
      );
      if (!res.ok || !res.data) {
        setFeedback({
          jobId,
          tone: 'err',
          text: res.errorText || 'Não foi possível verificar a integridade agora.',
        });
        return;
      }
      const rep = res.data.report;
      setFeedback({
        jobId,
        tone: rep.reQueuedCount > 0 ? 'warn' : 'ok',
        text: `${formatNumber(rep.verifiedCount)} fragmento(s) íntegro(s) confirmado(s)${
          rep.reQueuedCount > 0
            ? ` · ${formatNumber(rep.reQueuedCount)} pendente(s)/corrompido(s) marcado(s) para refazer`
            : ''
        }${rep.recoveredFromBackup ? ' · Checkpoint restaurado da cópia de segurança' : ''}.`,
      });
      await loadRecoverable();
      if (onRefreshJobs) await onRefreshJobs();
    } finally {
      setVerifyingId(null);
    }
  };

  const handleResume = async (jobId: string, isFfmpegPaused?: boolean) => {
    setResumingId(jobId);
    setFeedback(null);
    try {
      if (isFfmpegPaused) {
        const recRes = await safeApiFetch<{
          recovered?: boolean;
          resumedJobIds?: string[];
          snapshot?: { lastError?: string | null };
        }>('/api/system/ffmpeg/recover', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ autoResume: true }),
        });
        if (!recRes.ok || !recRes.data?.recovered) {
          setFeedback({
            jobId,
            tone: 'warn',
            text:
              recRes.data?.snapshot?.lastError ||
              recRes.errorText ||
              'FFmpeg ainda indisponível. Todos os fragmentos WAV permanecem intactos; configure o executável na aba Manutenção.',
          });
          return;
        }
        if (!(recRes.data.resumedJobIds || []).includes(jobId)) {
          await onResumeJob(jobId);
        }
      } else {
        await onResumeJob(jobId);
      }
      await loadRecoverable();
    } finally {
      setResumingId(null);
    }
  };

  return (
    <section
      aria-labelledby="recoverable-productions-heading"
      className={`${UI_CARD} p-5 space-y-4`}
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="space-y-1">
          <h2
            id="recoverable-productions-heading"
            className="text-base sm:text-lg font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2"
          >
            <ShieldCheck className="w-5 h-5 text-teal-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
            <span>Produções salvas e recuperáveis</span>
          </h2>
          <p className="text-xs text-slate-600 dark:text-slate-400">
            Cada fragmento concluído é salvo em disco, validado com checksum SHA-256 e registrado em checkpoint atômico com cópia de segurança{indexedDbSynced ? ' e espelho no IndexedDB do navegador.' : '.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {onOpenRecovery && (
            <button
              type="button"
              onClick={onOpenRecovery}
              className={`${UI_BTN_PRIMARY} shrink-0`}
            >
              <FolderSearch className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Recuperar de pasta</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadRecoverable()}
            disabled={loading}
            className={`${UI_BTN_SECONDARY} shrink-0`}
          >
            {loading ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>Atualizar lista</span>
          </button>
        </div>
      </div>

      {usingLocalMirror && (
        <div
          role="alert"
          className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/35 border border-amber-200 dark:border-amber-900/50 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>
            Servidor temporariamente indisponível. Exibindo o último checkpoint salvo no IndexedDB deste navegador — assim que a conexão voltar, você poderá continuar sem perder os fragmentos confirmados.
          </span>
        </div>
      )}

      {persistence?.warning && !usingLocalMirror && (
        <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-900/50 border border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-300 flex items-start gap-2">
          <HardDrive className="w-4 h-4 shrink-0 mt-0.5 text-slate-500" aria-hidden="true" />
          <span>{persistence.warning}</span>
        </div>
      )}

      {productions.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-200 dark:border-slate-800 p-4 text-xs text-slate-500 dark:text-slate-400">
          Nenhuma produção interrompida ou pendente no momento. Quando um audiolivro estiver em andamento, pausado ou interrompido, ele aparecerá aqui com todos os fragmentos já confirmados prontos para retomada.
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
          {productions.map((item) => {
            const pct =
              item.totalSegments > 0
                ? Math.round((item.completedSegments / item.totalSegments) * 100)
                : 0;
            const lastPointLabel =
              item.lastSavedSegmentIndex !== null
                ? `Fragmento ${item.lastSavedSegmentIndex + 1}${
                    item.lastCheckpointChapter ? ` · ${item.lastCheckpointChapter}` : ''
                  }`
                : item.lastCheckpointChapter || 'Aguardando 1º fragmento';
            const isFfmpegPaused = item.status === 'paused_ffmpeg';
            const statusText = isFfmpegPaused
              ? 'Aguardando FFmpeg (WAVs salvos)'
              : item.isAbandoned
                ? 'Interrompida (recuperável)'
                : item.status === 'paused_quota'
                  ? 'Aguardando cota / HTTP 429'
                  : getJobStatusLabel(item.status);
            const itemFeedback = feedback?.jobId === item.jobId ? feedback : null;

            return (
              <article
                key={item.jobId}
                className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#12161f] p-4 space-y-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {item.title}
                    </h3>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                      {item.author || 'Autor não informado'} · Voz {item.voiceName}
                    </p>
                  </div>
                  <span
                    className={`text-[11px] font-medium px-2 py-0.5 rounded-md shrink-0 ${
                      isFfmpegPaused || item.isAbandoned || item.integrityState === 'degraded'
                        ? 'bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-200'
                        : item.lockActive
                          ? 'bg-teal-100 text-teal-900 dark:bg-teal-950/60 dark:text-teal-200'
                          : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200'
                    }`}
                  >
                    {statusText}
                  </span>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-300">
                    <span>
                      {formatNumber(item.completedSegments)} concluído(s) ·{' '}
                      {formatNumber(item.pendingSegments)} pendente(s)
                    </span>
                    <span>{pct}%</span>
                  </div>
                  <div className="h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                    <div
                      className="h-full bg-teal-600 dark:bg-amber-400 transition-all"
                      style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                    />
                  </div>
                </div>

                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-slate-600 dark:text-slate-400">
                  <div>
                    <dt className="inline font-medium text-slate-500 dark:text-slate-400">
                      Último salvamento:{' '}
                    </dt>
                    <dd className="inline font-mono tabular-nums text-slate-800 dark:text-slate-200">
                      {item.lastSavedAt ? formatDateTime(item.lastSavedAt) : '—'}
                    </dd>
                  </div>
                  <div className="truncate">
                    <dt className="inline font-medium text-slate-500 dark:text-slate-400">
                      Último ponto:{' '}
                    </dt>
                    <dd className="inline text-slate-800 dark:text-slate-200">{lastPointLabel}</dd>
                  </div>
                  <div>
                    <dt className="inline font-medium text-slate-500 dark:text-slate-400">
                      Origem:{' '}
                    </dt>
                    <dd className="inline text-slate-800 dark:text-slate-200">
                      {item.storageLocation === 'external' ? 'Armazenamento externo' : 'Disco do servidor'}
                      {item.checkpointSource === 'backup' ? ' (backup restaurado)' : ''}
                    </dd>
                  </div>
                  {item.failedSegments > 0 && (
                    <div className="text-amber-700 dark:text-amber-300 font-medium">
                      {formatNumber(item.failedSegments)} fragmento(s) aguardando nova tentativa
                    </div>
                  )}
                </dl>

                {itemFeedback && (
                  <p
                    className={`text-[11px] rounded-md px-2.5 py-1.5 flex items-start gap-1.5 ${
                      itemFeedback.tone === 'ok'
                        ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200'
                        : itemFeedback.tone === 'warn'
                          ? 'bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200'
                          : 'bg-red-50 text-red-800 dark:bg-red-950/40 dark:text-red-200'
                    }`}
                  >
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                    <span>{itemFeedback.text}</span>
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    disabled={usingLocalMirror || item.lockActive || resumingId === item.jobId}
                    onClick={() => void handleResume(item.jobId, isFfmpegPaused)}
                    className={`${UI_BTN_PRIMARY} text-xs px-3 py-1.5 min-h-[36px]`}
                  >
                    {resumingId === item.jobId ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    ) : isFfmpegPaused ? (
                      <FolderSearch className="w-3.5 h-3.5" aria-hidden="true" />
                    ) : (
                      <Play className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    <span>
                      {item.lockActive
                        ? 'Em execução ativa'
                        : isFfmpegPaused
                          ? 'Detectar FFmpeg e retomar'
                          : 'Continuar'}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => onInspectJob(item.jobId)}
                    className={`${UI_BTN_SECONDARY} text-xs px-3 py-1.5 min-h-[36px]`}
                  >
                    <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Abrir produção salva</span>
                  </button>

                  <button
                    type="button"
                    disabled={usingLocalMirror || verifyingId === item.jobId}
                    onClick={() => void handleVerify(item.jobId)}
                    className={`${UI_BTN_SECONDARY} text-xs px-3 py-1.5 min-h-[36px]`}
                  >
                    {verifyingId === item.jobId ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    <span>Verificar</span>
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
