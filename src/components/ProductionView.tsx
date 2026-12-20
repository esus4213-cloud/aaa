import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Award,
  Check,
  CheckCircle2,
  Clock,
  Download,
  Film,
  FolderOpen,
  FolderSearch,
  Headphones,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Square,
  Wrench,
} from 'lucide-react';
import type { JobDownloadState } from '../lib/download';
import { isRateLimitCoolingDown, safeApiFetch } from '../lib/apiHelper';
import { withDeviceQueryParam } from '../lib/deviceIdentity';
import {
  syncJobSegmentsToDevice,
  type SyncProgressUpdate,
} from '../lib/deviceStorageEngine';
import {
  isFileSystemAccessSupported,
  streamUrlToLocalFolder,
} from '../lib/localStorageFolder';
import {
  formatBytes,
  formatDateTime,
  formatDuration,
  formatNumber,
  getJobStatusLabel,
} from '../lib/format';
import {
  PageHeader,
  PanelSkeleton,
  UI_BTN_PRIMARY,
  UI_BTN_SECONDARY,
  UI_CARD,
  UI_INPUT,
  UI_WELL,
} from './ui';
import type {
  FfmpegDiagnosticSnapshot,
  JobEventRecord,
  JobRecord,
  JobTelemetrySnapshot,
  SegmentSummary,
  StageStepState,
  VideoJobRecord,
} from '../types';

interface ProductionViewProps {
  jobs: JobRecord[];
  selectedJobId: string | null;
  downloadState: JobDownloadState;
  onSelectJob: (jobId: string | null) => void;
  onRefreshJobs: () => Promise<void>;
  onPlayJob: (job: JobRecord) => void;
  onOpenCompletion: (job: JobRecord) => void;
  onJobCompleted?: (job: JobRecord) => void;
  onGoToImport: () => void;
}

export function ProductionView({
  jobs,
  selectedJobId,
  downloadState,
  onSelectJob,
  onRefreshJobs,
  onPlayJob,
  onOpenCompletion,
  onJobCompleted,
  onGoToImport,
}: ProductionViewProps) {
  const activeJobId =
    selectedJobId && jobs.some((j) => j.id === selectedJobId)
      ? selectedJobId
      : jobs[0]?.id || null;
  const activeSseRef = useRef<EventSource | null>(null);
  const missingJobIdRef = useRef<string | null>(null);
  const [jobDetail, setJobDetail] = useState<JobRecord | null>(null);
  const [linkedVideoJob, setLinkedVideoJob] = useState<VideoJobRecord | null>(null);
  const [segments, setSegments] = useState<SegmentSummary[]>([]);
  const [segmentsTotal, setSegmentsTotal] = useState(0);
  const [segmentOffset, setSegmentOffset] = useState(0);
  const SEGMENT_PAGE_SIZE = 200;
  const [events, setEvents] = useState<JobEventRecord[]>([]);
  const [telemetry, setTelemetry] = useState<JobTelemetrySnapshot | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [wavBusy, setWavBusy] = useState(false);
  const [wavStatusMessage, setWavStatusMessage] = useState<string | null>(null);
  const [cleaningTemp, setCleaningTemp] = useState(false);
  const [cleanupMessage, setCleanupMessage] = useState<string | null>(null);
  const [winSaveBusy, setWinSaveBusy] = useState(false);
  const [winSavePct, setWinSavePct] = useState<number | null>(null);
  const [winSaveMessage, setWinSaveMessage] = useState<string | null>(null);
  const [deviceSyncBusy, setDeviceSyncBusy] = useState(false);
  const [deviceSyncProgress, setDeviceSyncProgress] = useState<SyncProgressUpdate | null>(null);
  const [deviceSyncMessage, setDeviceSyncMessage] = useState<string | null>(null);
  const [auditBusy, setAuditBusy] = useState(false);
  const [regenBusyIdx, setRegenBusyIdx] = useState<number | null>(null);
  const [auditMessage, setAuditMessage] = useState<string | null>(null);
  const [auditReport, setAuditReport] = useState<{
    overallScore: number;
    status: 'ok' | 'warning' | 'issues_found';
    auditedSegments: number;
    totalSegments: number;
    medianRmsDb: number | null;
    referenceSampleRate: number | null;
    flaggedSegmentIndices: number[];
    issues: Array<{
      segmentIndex: number;
      segmentId: string;
      severity: 'warning' | 'error';
      code: string;
      message: string;
      measuredValue?: string;
    }>;
    recommendations: string[];
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [recoveringFfmpeg, setRecoveringFfmpeg] = useState(false);
  const [ffmpegActionMsg, setFfmpegActionMsg] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const prevStatusRef = useRef<{ jobId: string; status: string } | null>(null);
  const detailInFlightRef = useRef(false);
  const lastDetailFetchAtRef = useRef(0);
  const lastJobsRefreshAtRef = useRef(0);
  const sseConnectedRef = useRef(false);
  const onRefreshJobsRef = useRef(onRefreshJobs);
  const onJobCompletedRef = useRef(onJobCompleted);
  onRefreshJobsRef.current = onRefreshJobs;
  onJobCompletedRef.current = onJobCompleted;
  const segmentOffsetRef = useRef(segmentOffset);
  segmentOffsetRef.current = segmentOffset;

  const activeJob = jobDetail ?? jobs.find((j) => j.id === activeJobId) ?? jobs[0] ?? null;
  const activeWaitingQuota = activeJob?.status === 'paused_quota';
  const activeNextQuotaCheckAt = activeJob?.nextQuotaCheckAt ?? null;
  const activeJobRef = useRef<JobRecord | null>(activeJob);
  activeJobRef.current = activeJob;

  useEffect(() => {
    if (!activeWaitingQuota || !activeNextQuotaCheckAt) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activeWaitingQuota, activeNextQuotaCheckAt]);

  const loadJobDetail = async (id: string, offsetOverride?: number) => {
    if (detailInFlightRef.current || missingJobIdRef.current === id) return;
    detailInFlightRef.current = true;
    lastDetailFetchAtRef.current = Date.now();
    const effectiveOffset = offsetOverride ?? segmentOffsetRef.current;
    try {
      const res = await safeApiFetch<{
        job?: JobRecord;
        segments?: SegmentSummary[];
        segmentsTotal?: number;
        events?: JobEventRecord[];
        linkedVideoJob?: VideoJobRecord | null;
      }>(`/api/jobs/${id}?segmentOffset=${effectiveOffset}&segmentLimit=${SEGMENT_PAGE_SIZE}`);
      if (!res.ok || !res.data) {
        if (res.status === 404) {
          missingJobIdRef.current = id;
          activeSseRef.current?.close();
          activeSseRef.current = null;
          sseConnectedRef.current = false;
          setJobDetail(null);
          setTelemetry(null);
          setSegments([]);
          setSegmentsTotal(0);
          setEvents([]);
          setLinkedVideoJob(null);
          onSelectJob(null);
          void onRefreshJobsRef.current();
        }
        return;
      }
      missingJobIdRef.current = null;
      if (res.data.job) {
        const nextJob = res.data.job;
        const prev = prevStatusRef.current;
        if (
          prev &&
          prev.jobId === nextJob.id &&
          prev.status !== 'completed' &&
          nextJob.status === 'completed' &&
          nextJob.finalVerified
        ) {
          onJobCompletedRef.current?.(nextJob);
        }
        prevStatusRef.current = { jobId: nextJob.id, status: nextJob.status };
        setJobDetail(nextJob);
      }
      setSegments(res.data.segments || []);
      setSegmentsTotal(res.data.segmentsTotal ?? res.data.segments?.length ?? 0);
      setEvents(res.data.events || []);
      setLinkedVideoJob(res.data.linkedVideoJob ?? null);
      const telRes = await safeApiFetch<{ telemetry?: JobTelemetrySnapshot }>(
        `/api/jobs/${id}/telemetry`
      );
      if (telRes.ok && telRes.data?.telemetry) {
        setTelemetry(telRes.data.telemetry);
      } else if (telRes.status === 404) {
        setTelemetry(null);
      }
    } finally {
      detailInFlightRef.current = false;
    }
  };

  useEffect(() => {
    setSegmentOffset(0);
    setLinkedVideoJob(null);
    setConfirmCancel(false);
    setWavStatusMessage(null);
    setCleanupMessage(null);
    setDeviceSyncMessage(null);
    setDeviceSyncProgress(null);
    if (!activeJobId) {
      setJobDetail(null);
      setTelemetry(null);
      setSegments([]);
      setSegmentsTotal(0);
      setEvents([]);
      return;
    }

    prevStatusRef.current = null;
    sseConnectedRef.current = false;
    missingJobIdRef.current = null;
    setLoading(true);
    loadJobDetail(activeJobId, 0).finally(() => setLoading(false));

    let pendingDetailTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleDetailRefresh = (immediate = false) => {
      if (isRateLimitCoolingDown()) return;
      const elapsed = Date.now() - lastDetailFetchAtRef.current;
      const minIntervalMs = sseConnectedRef.current ? 20_000 : 6_000;
      if (immediate || elapsed >= minIntervalMs) {
        if (pendingDetailTimer) {
          clearTimeout(pendingDetailTimer);
          pendingDetailTimer = null;
        }
        void loadJobDetail(activeJobId);
      } else if (!pendingDetailTimer) {
        pendingDetailTimer = setTimeout(() => {
          pendingDetailTimer = null;
          if (!isRateLimitCoolingDown()) {
            void loadJobDetail(activeJobId);
          }
        }, minIntervalMs - elapsed);
      }
    };

    const scheduleJobsRefresh = (statusChanged: boolean) => {
      if (isRateLimitCoolingDown()) return;
      const elapsed = Date.now() - lastJobsRefreshAtRef.current;
      const minIntervalMs = sseConnectedRef.current ? 30_000 : 12_000;
      if (statusChanged || elapsed >= minIntervalMs) {
        lastJobsRefreshAtRef.current = Date.now();
        void onRefreshJobsRef.current();
      }
    };

    const sse = new EventSource(withDeviceQueryParam(`/api/jobs/${activeJobId}/events`));
    activeSseRef.current = sse;
    sse.onopen = () => {
      sseConnectedRef.current = true;
    };
    sse.onerror = () => {
      sseConnectedRef.current = false;
    };
    sse.onmessage = (ev) => {
      try {
        const payload = JSON.parse(ev.data) as {
          type?: string;
          job?: JobRecord;
          events?: JobEventRecord[];
        };
        let statusChanged = false;
        if (payload.job) {
          const nextJob = payload.job;
          const prev = prevStatusRef.current;
          statusChanged = Boolean(prev && prev.jobId === nextJob.id && prev.status !== nextJob.status);
          if (
            prev &&
            prev.jobId === nextJob.id &&
            prev.status !== 'completed' &&
            nextJob.status === 'completed' &&
            nextJob.finalVerified
          ) {
            onJobCompletedRef.current?.(nextJob);
          }
          prevStatusRef.current = { jobId: nextJob.id, status: nextJob.status };
          setJobDetail(nextJob);
        }
        if (payload.events) {
          setEvents(payload.events);
        }

        // SSE já envia job e eventos; só recarregamos segmentos detalhados com throttling ou mudança de estado
        if (payload.type !== 'snapshot') {
          const isImportantTransition =
            statusChanged ||
            payload.type === 'job_completed' ||
            payload.type === 'job_paused' ||
            payload.type === 'job_error' ||
            payload.type === 'job_reassembled';
          scheduleDetailRefresh(isImportantTransition);
          scheduleJobsRefresh(statusChanged);
        }
      } catch {
        // ignore parse noise
      }
    };

    const fallbackPoll = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (sseConnectedRef.current) return;
      if (isRateLimitCoolingDown()) return;
      const cur = activeJobRef.current;
      if (cur && ((cur.status === 'completed' && cur.finalVerified) || cur.status === 'paused_user')) {
        return;
      }
      void loadJobDetail(activeJobId);
    }, 15_000);

    return () => {
      sseConnectedRef.current = false;
      sse.close();
      if (activeSseRef.current === sse) activeSseRef.current = null;
      if (pendingDetailTimer) clearTimeout(pendingDetailTimer);
      clearInterval(fallbackPoll);
    };
  }, [activeJobId]);

  const handleAction = async (endpoint: 'pause' | 'resume' | 'reassemble' | 'cancel') => {
    if (!activeJobId) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await safeApiFetch(`/api/jobs/${activeJobId}/${endpoint}`, { method: 'POST' });
      if (!res.ok) throw new Error(res.errorText || 'Erro ao executar ação.');
      setConfirmCancel(false);
      await loadJobDetail(activeJobId);
      await onRefreshJobs();
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setActionBusy(false);
    }
  };

  const handleRecoverFfmpegAndResume = async () => {
    if (!activeJobId) return;
    setRecoveringFfmpeg(true);
    setActionError(null);
    setFfmpegActionMsg(null);
    try {
      const res = await safeApiFetch<{
        recovered?: boolean;
        snapshot?: FfmpegDiagnosticSnapshot;
        resumedJobIds?: string[];
      }>('/api/system/ffmpeg/recover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoResume: true }),
      });
      if (!res.ok || !res.data?.snapshot) {
        throw new Error(res.errorText || 'Falha ao verificar/recuperar executável FFmpeg.');
      }
      const snap = res.data.snapshot;
      if (!snap.found) {
        throw new Error(
          snap.lastError ||
            snap.installGuidance[0] ||
            'FFmpeg ainda não localizado. Configure o caminho na aba Manutenção.'
        );
      }
      if (!(res.data.resumedJobIds || []).includes(activeJobId)) {
        await safeApiFetch(`/api/jobs/${activeJobId}/resume`, { method: 'POST' });
      }
      setFfmpegActionMsg(
        `FFmpeg localizado (${snap.version || snap.executablePath}). Conversão retomada a partir dos WAVs já gravados.`
      );
      await loadJobDetail(activeJobId);
      await onRefreshJobs();
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setRecoveringFfmpeg(false);
    }
  };

  const handleExportWav = async () => {
    if (!activeJobId) return;
    setWavBusy(true);
    setActionError(null);
    setWavStatusMessage(null);
    try {
      const res = await safeApiFetch<{
        ok?: boolean;
        format?: 'riff' | 'rf64';
        fileSizeBytes?: number;
        durationSec?: number;
        segmentCount?: number;
        error?: string;
      }>(`/api/jobs/${activeJobId}/export/wav`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (!res.ok || !res.data?.ok) {
        throw new Error(res.data?.error || res.errorText || 'Falha ao exportar WAV.');
      }
      setWavStatusMessage(
        `WAV (${(res.data.format || 'riff').toUpperCase()}) pronto: ${formatBytes(res.data.fileSizeBytes)} · ${formatDuration(res.data.durationSec)}`
      );
      await loadJobDetail(activeJobId);
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setWavBusy(false);
    }
  };

  const handleQualityAudit = async () => {
    if (!activeJobId) return;
    setAuditBusy(true);
    setActionError(null);
    setAuditMessage(null);
    try {
      const res = await safeApiFetch<{
        ok?: boolean;
        report?: NonNullable<typeof auditReport>;
        error?: string;
      }>(`/api/direction/jobs/${activeJobId}/quality-audit`);
      if (!res.ok || !res.data?.report) {
        throw new Error(res.data?.error || res.errorText || 'Falha ao auditar qualidade dos segmentos.');
      }
      setAuditReport(res.data.report);
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setAuditBusy(false);
    }
  };

  const handleRegenerateSegment = async (segmentIndex: number) => {
    if (!activeJobId) return;
    setRegenBusyIdx(segmentIndex);
    setActionError(null);
    setAuditMessage(null);
    try {
      const res = await safeApiFetch<{
        ok?: boolean;
        durationSec?: number;
        error?: string;
      }>(`/api/direction/jobs/${activeJobId}/segments/${segmentIndex}/regenerate`, {
        method: 'POST',
      });
      if (!res.ok || !res.data?.ok) {
        throw new Error(res.data?.error || res.errorText || 'Falha ao regenerar segmento.');
      }
      setAuditMessage(
        `Segmento #${segmentIndex + 1} regenerado (${(res.data.durationSec ?? 0).toFixed(2)}s). Se o MP3 final já existia, clique em "Remontar MP3" ou "Tentar montagem novamente" para atualizar o arquivo completo.`
      );
      await loadJobDetail(activeJobId);
      await handleQualityAudit();
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setRegenBusyIdx(null);
    }
  };

  const handleAuthorizeFallback = async (mode: 'continue_pending' | 'restart_single_voice') => {
    if (!activeJobId || !activeJob?.pendingFallback) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await safeApiFetch(`/api/jobs/${activeJobId}/authorize-fallback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: activeJob.pendingFallback.providerId,
          voiceId: activeJob.pendingFallback.voiceId,
          mode,
        }),
      });
      if (!res.ok) throw new Error(res.errorText || 'Falha ao autorizar alternativa de voz.');
      await loadJobDetail(activeJobId);
      await onRefreshJobs();
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setActionBusy(false);
    }
  };

  if (jobs.length === 0) {
    return (
      <div className={`${UI_CARD} p-10 text-center space-y-4`}>
        <h1 className="font-editorial text-2xl font-semibold text-slate-900 dark:text-slate-50">
          Nenhuma produção iniciada ainda
        </h1>
        <p className="text-sm text-slate-600 dark:text-slate-400 max-w-md mx-auto leading-relaxed">
          Importe um livro em PDF, EPUB, DOCX ou texto para acompanhar aqui a segmentação interna,
          os checkpoints de voz e a montagem do MP3 único.
        </p>
        <button
          type="button"
          onClick={onGoToImport}
          className={UI_BTN_PRIMARY}
        >
          Importar primeiro livro
        </button>
      </div>
    );
  }

  const job = jobDetail ?? jobs.find((j) => j.id === activeJobId) ?? jobs[0];
  const pct =
    job.totalSegments > 0
      ? Math.round((job.completedSegments / job.totalSegments) * 100)
      : 0;

  const isRunning =
    job.status === 'processing' || job.status === 'assembling' || job.status === 'queued';
  const isWaitingQuota = job.status === 'paused_quota';
  const isPausedFfmpeg = job.status === 'paused_ffmpeg';
  const isCancelled = job.status === 'cancelled';
  const isPaused =
    isWaitingQuota ||
    isPausedFfmpeg ||
    job.status === 'paused_rate_limit' ||
    job.status === 'paused_error' ||
    job.status === 'paused_user' ||
    isCancelled;

  const secondsUntilNextCheck =
    isWaitingQuota && job.nextQuotaCheckAt
      ? Math.max(0, Math.ceil((new Date(job.nextQuotaCheckAt).getTime() - nowMs) / 1000))
      : null;

  const accumulatedSec = segments.reduce(
    (sum, s) => sum + (s.verified && s.durationSec ? s.durationSec : 0),
    0
  );

  const isDownloading = downloadState.downloadingJobId === job.id;
  const dlError =
    downloadState.error?.jobId === job.id ? downloadState.error : null;

  type PipelineStepState = 'done' | 'active' | 'paused' | 'failed' | 'skipped' | 'pending';
  interface PipelineStep {
    num: number;
    label: string;
    detail: string;
    state: PipelineStepState;
  }

  const hasDirection = Boolean(
    job.directionConfig &&
      job.directionConfig.actingMode !== 'off' &&
      job.directionConfig.userMode !== 'simples'
  );
  const hasSoundtrack = Boolean(
    job.soundtrackConfig?.enabled && job.soundtrackConfig?.mode !== 'sem_musica'
  );
  const hasVideo = Boolean(job.productionMode === 'audiobook_and_video' || linkedVideoJob);
  const allSegmentsSynthesized = job.totalSegments > 0 && job.completedSegments >= job.totalSegments;
  const isAssemblyFailed = job.errorCode === 'ASSEMBLY_FAILED' || job.status === 'failed';
  const audioCompleted = job.status === 'completed' && job.finalVerified;
  const stageStates = job.stageStates ?? null;

  const mapStageState = (
    raw: StageStepState | undefined,
    fallback: PipelineStepState
  ): PipelineStepState => {
    if (!raw) return fallback;
    if (raw === 'in_progress') return 'active';
    if (raw === 'waiting_ffmpeg') return 'paused';
    return raw;
  };

  const STAGE_LABEL_PT: Record<StageStepState, string> = {
    pending: 'Pendente',
    in_progress: 'Em andamento',
    done: 'Concluída',
    paused: 'Pausada',
    waiting_ffmpeg: 'Aguardando FFmpeg',
    skipped: 'Não aplicável',
    failed: 'Falhou',
  };

  const pipelineSteps: PipelineStep[] = [
    {
      num: 1,
      label: 'Preparação do livro',
      detail: job.bookTitle || 'Texto validado',
      state: mapStageState(stageStates?.import, 'done'),
    },
    {
      num: 2,
      label: 'Análise do conteúdo',
      detail: job.totalSegments > 0 ? `${formatNumber(job.totalSegments)} seg.` : 'Calculando',
      state: mapStageState(stageStates?.textPreparation, job.totalSegments > 0 ? 'done' : 'active'),
    },
    {
      num: 3,
      label: 'Direção narrativa',
      detail: hasDirection ? job.directionConfig?.actingMode || 'Ativa' : 'Modo simples',
      state: !hasDirection
        ? 'skipped'
        : job.completedSegments > 0 || audioCompleted
          ? 'done'
          : isRunning
            ? 'active'
            : 'pending',
    },
    {
      num: 4,
      label: 'Dublagem / WAV',
      detail:
        stageStates?.wavRecording === 'done'
          ? `${job.completedSegments} WAV(s) salvos`
          : hasDirection && job.directionConfig?.fidelity?.consistentCharacters
            ? 'Elenco + WAV'
            : 'Voz + WAV',
      state: mapStageState(
        stageStates?.wavRecording,
        allSegmentsSynthesized || audioCompleted
          ? 'done'
          : isRunning
            ? 'active'
            : 'pending'
      ),
    },
    {
      num: 5,
      label: 'Geração de voz',
      detail: `${job.completedSegments}/${job.totalSegments}`,
      state: mapStageState(
        stageStates?.narration,
        allSegmentsSynthesized || audioCompleted
          ? 'done'
          : job.status === 'failed'
            ? 'failed'
            : isPaused
              ? 'paused'
              : isRunning
                ? 'active'
                : 'pending'
      ),
    },
    {
      num: 6,
      label: 'Integração musical',
      detail: hasSoundtrack ? 'Trilha ativa' : 'Sem música',
      state: mapStageState(
        stageStates?.soundtrack,
        !hasSoundtrack
          ? 'skipped'
          : audioCompleted || job.soundtrackReport
            ? 'done'
            : job.status === 'assembling'
              ? 'active'
              : 'pending'
      ),
    },
    {
      num: 7,
      label: 'Conversão FFmpeg',
      detail:
        stageStates?.conversion === 'waiting_ffmpeg'
          ? 'Aguardando FFmpeg'
          : hasSoundtrack
            ? 'Voz + música'
            : 'Lotes MP3',
      state: mapStageState(
        stageStates?.conversion,
        audioCompleted
          ? 'done'
          : isPausedFfmpeg
            ? 'paused'
            : isAssemblyFailed
              ? 'failed'
              : job.status === 'assembling'
                ? 'active'
                : 'pending'
      ),
    },
    {
      num: 8,
      label: 'Montagem / Masterização',
      detail:
        stageStates?.assembly === 'waiting_ffmpeg'
          ? 'Checkpoint preservado'
          : audioCompleted
            ? 'MP3 verificado'
            : job.masteringPreset || 'Padrão',
      state: mapStageState(
        stageStates?.assembly,
        audioCompleted
          ? 'done'
          : isPausedFfmpeg
            ? 'paused'
            : isAssemblyFailed
              ? 'failed'
              : job.status === 'assembling'
                ? 'active'
                : 'pending'
      ),
    },
    {
      num: 9,
      label: 'Renderização de vídeo',
      detail: !hasVideo
        ? 'Não solicitado'
        : linkedVideoJob
          ? linkedVideoJob.status === 'completed'
            ? 'MP4 pronto'
            : linkedVideoJob.status === 'failed'
              ? 'Falhou'
              : `${Math.round(linkedVideoJob.progressPercent)}%`
          : 'Na fila pós-MP3',
      state: mapStageState(
        stageStates?.video,
        !hasVideo
          ? 'skipped'
          : linkedVideoJob?.status === 'completed'
            ? 'done'
            : linkedVideoJob?.status === 'failed'
              ? 'failed'
              : linkedVideoJob && (linkedVideoJob.status === 'rendering' || linkedVideoJob.status === 'verifying' || linkedVideoJob.status === 'queued')
                ? 'active'
                : 'pending'
      ),
    },
    {
      num: 10,
      label: 'Finalização',
      detail:
        audioCompleted && (!hasVideo || linkedVideoJob?.status === 'completed')
          ? 'Pronto'
          : audioCompleted && hasVideo
            ? 'Aguard. vídeo'
            : isPausedFfmpeg
              ? 'Aguard. FFmpeg'
              : 'Em espera',
      state: mapStageState(
        stageStates?.finalization,
        audioCompleted && (!hasVideo || linkedVideoJob?.status === 'completed')
          ? 'done'
          : audioCompleted && hasVideo
            ? 'active'
            : 'pending'
      ),
    },
  ];

  return (
    <div className="space-y-6 sm:space-y-8">
      <PageHeader
        eyebrow="Motor em Segundo Plano"
        title="Fila de Produção e Recuperação"
        description="Processamento persistente no servidor com verificação por segmento, retomada automática e montagem contínua."
        actions={
          <div className="w-full sm:w-80">
            <label
              htmlFor="select-job"
              className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1"
            >
              Trabalho selecionado
            </label>
            <select
              id="select-job"
              value={job.id}
              onChange={(e) => onSelectJob(e.target.value)}
              className={UI_INPUT}
            >
              {jobs.map((j) => (
                <option key={j.id} value={j.id}>
                  {j.bookTitle || 'Livro'} —{' '}
                  {getJobStatusLabel(j.status, {
                    providerId: j.providerId,
                    originalProviderId: j.originalProviderId,
                  })}{' '}
                  ({j.completedSegments}/{j.totalSegments})
                </option>
              ))}
            </select>
          </div>
        }
      />

      {loading && !jobDetail && <PanelSkeleton rows={3} />}

      {/* Main Status Card */}
      <section className={`${UI_CARD} p-5 sm:p-6 space-y-6`}>
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs font-semibold">
              {job.status === 'completed' && job.finalVerified ? (
                <span className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
                  {getJobStatusLabel(job.status, {
                    providerId: job.providerId,
                    originalProviderId: job.originalProviderId,
                  })}
                </span>
              ) : isRunning ? (
                <span className="inline-flex items-center gap-1.5 text-teal-700 dark:text-amber-300">
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  {getJobStatusLabel(job.status, {
                    providerId: job.providerId,
                    originalProviderId: job.originalProviderId,
                  })}
                </span>
              ) : isWaitingQuota ? (
                <span className="inline-flex items-center gap-1.5 text-amber-800 dark:text-amber-300">
                  <Clock className="w-4 h-4" aria-hidden="true" />
                  {getJobStatusLabel(job.status, {
                    providerId: job.providerId,
                    originalProviderId: job.originalProviderId,
                  })}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-amber-700 dark:text-amber-400">
                  <AlertTriangle className="w-4 h-4" aria-hidden="true" />
                  {getJobStatusLabel(job.status, {
                    providerId: job.providerId,
                    originalProviderId: job.originalProviderId,
                  })}
                </span>
              )}
            </div>
            <h2 className="font-editorial text-2xl font-semibold text-slate-900 dark:text-slate-50">
              {job.bookTitle}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {job.bookAuthor} · Voz: {job.voiceName} · Motor: {job.providerId}
              {job.originalProviderId && job.originalProviderId !== job.providerId
                ? ` (alternado de ${job.originalProviderId})`
                : ''}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 shrink-0">
            {isRunning && (
              <>
                <button
                  type="button"
                  onClick={() => handleAction('pause')}
                  disabled={actionBusy}
                  className={UI_BTN_SECONDARY}
                >
                  <Pause className="w-4 h-4" aria-hidden="true" />
                  <span>Pausar</span>
                </button>
                {!confirmCancel ? (
                  <button
                    type="button"
                    onClick={() => setConfirmCancel(true)}
                    disabled={actionBusy}
                    className={UI_BTN_SECONDARY}
                  >
                    <Square className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Cancelar</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => handleAction('cancel')}
                    disabled={actionBusy}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-red-700 hover:bg-red-800 rounded-lg transition-colors min-h-[38px]"
                  >
                    <Square className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Confirmar cancelamento</span>
                  </button>
                )}
              </>
            )}

            {isWaitingQuota && (
              <>
                <button
                  type="button"
                  onClick={() => handleAction('resume')}
                  disabled={actionBusy}
                  className={UI_BTN_PRIMARY}
                >
                  <RefreshCw className="w-4 h-4" aria-hidden="true" />
                  <span>Verificar disponibilidade agora</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleAction('pause')}
                  disabled={actionBusy}
                  className={UI_BTN_SECONDARY}
                >
                  <Pause className="w-4 h-4" aria-hidden="true" />
                  <span>Interromper espera automática</span>
                </button>
              </>
            )}

            {isPaused && !isWaitingQuota && (
              <>
                {isPausedFfmpeg && (
                  <button
                    type="button"
                    onClick={() => void handleRecoverFfmpegAndResume()}
                    disabled={recoveringFfmpeg || actionBusy}
                    data-testid="production-recover-ffmpeg-button"
                    className={UI_BTN_PRIMARY}
                  >
                    {recoveringFfmpeg ? (
                      <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <FolderSearch className="w-4 h-4" aria-hidden="true" />
                    )}
                    <span>
                      {recoveringFfmpeg
                        ? 'Detectando FFmpeg...'
                        : 'Detectar FFmpeg e retomar conversão'}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => handleAction('resume')}
                  disabled={actionBusy || recoveringFfmpeg}
                  className={isPausedFfmpeg ? UI_BTN_SECONDARY : UI_BTN_PRIMARY}
                >
                  <Play className="w-4 h-4" aria-hidden="true" />
                  <span>Retomar do último segmento</span>
                </button>
                {!isCancelled && (
                  !confirmCancel ? (
                    <button
                      type="button"
                      onClick={() => setConfirmCancel(true)}
                      disabled={actionBusy || recoveringFfmpeg}
                      className={UI_BTN_SECONDARY}
                    >
                      <Square className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Cancelar</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => handleAction('cancel')}
                      disabled={actionBusy || recoveringFfmpeg}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-red-700 hover:bg-red-800 rounded-lg transition-colors min-h-[38px]"
                    >
                      <Square className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Confirmar cancelamento</span>
                    </button>
                  )
                )}
                {(job.errorCode === 'ASSEMBLY_FAILED' ||
                  job.completedSegments === job.totalSegments) &&
                  !isPausedFfmpeg && (
                  <button
                    type="button"
                    onClick={() => handleAction('reassemble')}
                    disabled={actionBusy}
                    className={UI_BTN_SECONDARY}
                  >
                    <Wrench className="w-4 h-4" aria-hidden="true" />
                    <span>Tentar montagem novamente</span>
                  </button>
                )}
              </>
            )}

            {job.status === 'completed' && job.finalVerified && (
              <>
                <button
                  type="button"
                  onClick={() => onPlayJob(job)}
                  className={UI_BTN_PRIMARY}
                >
                  <Headphones className="w-4 h-4" aria-hidden="true" />
                  <span>Ouvir audiolivro</span>
                </button>
                <button
                  type="button"
                  disabled={isDownloading}
                  onClick={() => downloadState.startDownload(job.id, job.bookTitle)}
                  className={UI_BTN_SECONDARY}
                >
                  {isDownloading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                      <span>
                        Baixando{' '}
                        {downloadState.progress?.percent != null
                          ? `${downloadState.progress.percent}%`
                          : '...'}
                      </span>
                    </>
                  ) : (
                    <>
                      <Download className="w-4 h-4" aria-hidden="true" />
                      <span>Baixar MP3 único</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={handleExportWav}
                  disabled={wavBusy}
                  className={UI_BTN_SECONDARY}
                >
                  {wavBusy ? (
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Download className="w-4 h-4" aria-hidden="true" />
                  )}
                  <span>{wavBusy ? 'Gerando WAV...' : 'Exportar WAV (RF64)'}</span>
                </button>
                {isFileSystemAccessSupported() && (
                  <button
                    type="button"
                    disabled={winSaveBusy}
                    onClick={async () => {
                      setWinSaveBusy(true);
                      setWinSavePct(0);
                      setWinSaveMessage(null);
                      try {
                        const safeTitle = (job.bookTitle || job.id).replace(/[^a-zA-Z0-9À-ÿ _-]/g, '').trim() || job.id;
                        const saved = await streamUrlToLocalFolder({
                          url: `/api/jobs/${job.id}/download`,
                          filename: `${safeTitle}.mp3`,
                          allowOverwrite: false,
                          manifestData: {
                            jobId: job.id,
                            bookTitle: job.bookTitle,
                            totalSegments: job.totalSegments,
                            completedSegments: job.completedSegments,
                            durationSec: job.finalDurationSec ?? null,
                          },
                          onProgress: (p) => setWinSavePct(p.percent),
                        });
                        setWinSaveMessage(
                          `Gravado direto na pasta "${saved.folderName}": ${saved.filename} (${formatBytes(saved.writtenBytes)})${saved.manifestWritten ? ' + checkpoint JSON.' : '.'}`
                        );
                      } catch (err) {
                        if ((err as { name?: string })?.name !== 'AbortError') {
                          setWinSaveMessage(
                            err instanceof Error ? err.message : 'Não foi possível gravar na pasta local.'
                          );
                        }
                      } finally {
                        setWinSaveBusy(false);
                        setWinSavePct(null);
                      }
                    }}
                    className={UI_BTN_SECONDARY}
                  >
                    {winSaveBusy ? (
                      <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <FolderOpen className="w-4 h-4" aria-hidden="true" />
                    )}
                    <span>
                      {winSaveBusy
                        ? `Salvando ${winSavePct != null ? `${winSavePct}%` : '...'}`
                        : 'Salvar na pasta Windows'}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleQualityAudit}
                  disabled={auditBusy}
                  className={UI_BTN_SECONDARY}
                >
                  {auditBusy ? (
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
                  )}
                  <span>{auditBusy ? 'Auditando...' : 'Auditoria de qualidade'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onOpenCompletion(job)}
                  className={UI_BTN_SECONDARY}
                >
                  <Award className="w-4 h-4" aria-hidden="true" />
                  <span>Tela de finalização</span>
                </button>
              </>
            )}

            {!(job.status === 'completed' && job.finalVerified) && job.completedSegments > 0 && (
              <button
                type="button"
                onClick={() => onPlayJob(job)}
                className={UI_BTN_SECONDARY}
              >
                <Headphones className="w-4 h-4" aria-hidden="true" />
                <span>Ouvir trechos prontos</span>
              </button>
            )}
            {job.completedSegments > 0 && (
              <button
                type="button"
                disabled={deviceSyncBusy}
                onClick={async () => {
                  setDeviceSyncBusy(true);
                  setDeviceSyncProgress(null);
                  setDeviceSyncMessage(null);
                  try {
                    const rec = await syncJobSegmentsToDevice({
                      jobId: job.id,
                      offloadAndFreeServer: true,
                      onProgress: (p) => setDeviceSyncProgress(p),
                    });
                    setDeviceSyncMessage(
                      `Sincronizado neste dispositivo (${rec.backend}): ${rec.savedSegmentsCount}/${rec.totalSegments} fragmentos (${formatBytes(rec.totalBytes)}).${rec.folderName ? ` Pasta: "${rec.folderName}".` : ''}`
                    );
                    await onRefreshJobs();
                  } catch (err) {
                    if ((err as { name?: string })?.name !== 'AbortError') {
                      setDeviceSyncMessage(
                        err instanceof Error
                          ? err.message
                          : 'Não foi possível salvar os fragmentos neste dispositivo.'
                      );
                    }
                  } finally {
                    setDeviceSyncBusy(false);
                  }
                }}
                data-testid="production-device-sync-button"
                className={UI_BTN_SECONDARY}
              >
                {deviceSyncBusy ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Download className="w-4 h-4" aria-hidden="true" />
                )}
                <span>
                  {deviceSyncBusy
                    ? deviceSyncProgress
                      ? `Salvando no dispositivo (${deviceSyncProgress.syncedOnDevice}/${deviceSyncProgress.totalCompletedOnServer})...`
                      : 'Sincronizando no dispositivo...'
                    : 'Salvar trechos neste dispositivo'}
                </span>
              </button>
            )}
          </div>
        </div>

        {(winSaveMessage || deviceSyncMessage) && (
          <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800 text-xs text-slate-700 dark:text-slate-200 space-y-1">
            {winSaveMessage && <p>{winSaveMessage}</p>}
            {deviceSyncMessage && <p>{deviceSyncMessage}</p>}
          </div>
        )}

        {/* Download failure message with one-click retry */}
        {dlError && (
          <div
            role="alert"
            className="p-4 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-xs text-red-900 dark:text-red-200 flex flex-wrap items-center justify-between gap-3"
          >
            <span>{dlError.message}</span>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => downloadState.startDownload(job.id, job.bookTitle)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 font-semibold bg-red-700 text-white rounded-lg hover:bg-red-800"
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Tentar download novamente</span>
              </button>
              {dlError.canReassemble && (
                <button
                  type="button"
                  onClick={() => handleAction('reassemble')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 font-medium bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                >
                  <Wrench className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Remontar MP3</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Real Progress Bar */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400">
            <span>
              Total: {job.totalSegments} · Concluídos: {job.completedSegments} · Pendentes:{' '}
              {Math.max(0, job.totalSegments - job.completedSegments)}
            </span>
            <span>Progresso: {pct}%</span>
          </div>
          <div className="h-2.5 w-full bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden border border-slate-200 dark:border-slate-700">
            <div
              className={`h-full transition-all duration-300 ${
                job.status === 'completed'
                  ? 'bg-emerald-600 dark:bg-emerald-500'
                  : isPaused
                    ? 'bg-amber-500'
                    : 'bg-teal-700 dark:bg-amber-400'
              }`}
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>

        {ffmpegActionMsg && (
          <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/60 text-xs text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{ffmpegActionMsg}</span>
          </div>
        )}

        {/* Explicit Error / Quota / FFmpeg Notice */}
        {(job.errorMessage || actionError || isWaitingQuota || isPausedFfmpeg) && (
          <div
            role="alert"
            data-testid={isPausedFfmpeg ? 'paused-ffmpeg-alert' : undefined}
            className="p-4 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-700/50 text-sm text-amber-900 dark:text-amber-100 space-y-2"
          >
            <div className="flex items-start gap-2.5">
              {isWaitingQuota ? (
                <Clock className="w-5 h-5 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
              ) : (
                <AlertTriangle className="w-5 h-5 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
              )}
              <div className="space-y-1.5 flex-1">
                <p className="font-semibold">
                  {isPausedFfmpeg
                    ? 'Produção interrompida com checkpoint preservado — FFmpeg indisponível (spawn ffmpeg ENOENT)'
                    : isWaitingQuota
                      ? 'Pausado: aguardando renovação de cota — retomada automática ativa'
                      : job.errorCode === 'RATE_LIMIT_429'
                        ? 'Limite temporário de requisições (HTTP 429)'
                        : 'Produção interrompida com checkpoint preservado'}
                </p>
                <p className="text-xs leading-relaxed text-amber-800 dark:text-amber-200/90">
                  {actionError || job.errorMessage}
                </p>
                {isPausedFfmpeg && (
                  <div className="text-xs text-amber-900 dark:text-amber-200 space-y-2 pt-1">
                    <p className="font-mono tabular-nums">
                      Segmentos WAV preservados integralmente: {job.completedSegments}/{job.totalSegments} · Nenhum trecho de narração precisará ser refeito.
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleRecoverFfmpegAndResume()}
                        disabled={recoveringFfmpeg || actionBusy}
                        className={UI_BTN_PRIMARY}
                      >
                        {recoveringFfmpeg ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <FolderSearch className="w-3.5 h-3.5" aria-hidden="true" />
                        )}
                        <span>Detectar FFmpeg e retomar conversão (sem refazer voz)</span>
                      </button>
                      <span className="text-[11px] text-amber-800 dark:text-amber-300">
                        Se precisar apontar um caminho manual, abra a aba Manutenção → Diagnóstico do FFmpeg.
                      </span>
                    </div>
                  </div>
                )}
                {isWaitingQuota && (
                  <div className="text-xs text-amber-900 dark:text-amber-200 space-y-2.5 pt-1">
                    <p className="font-mono tabular-nums">
                      Segmentos preservados: {job.completedSegments}/{job.totalSegments} ·
                      Verificações automáticas: {job.quotaWaitAttempts}
                      {secondsUntilNextCheck !== null
                        ? ` · Próxima verificação em ${formatDuration(secondsUntilNextCheck)}`
                        : ''}
                    </p>
                    <p className="text-amber-800 dark:text-amber-200/80">
                      Este audiolivro não está sendo processado enquanto a cota permanecer esgotada
                      e não houve migração automática para serviços pagos nem troca silenciosa de voz.
                    </p>

                    {job.pendingFallback && (
                      <div className="p-3.5 rounded-lg bg-white dark:bg-[#171d29] border border-amber-300 dark:border-amber-500/40 space-y-2.5 text-slate-800 dark:text-slate-100">
                        <div className="space-y-1">
                          <p className="font-semibold text-slate-900 dark:text-amber-200">
                            Alternativa gratuita disponível com voz diferente (requer autorização):
                          </p>
                          <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
                            {job.pendingFallback.reason}{' '}
                            {job.pendingFallback.quotaIndependent &&
                              'Este mecanismo funciona sem depender de cotas do Gemini.'}
                          </p>
                          <p className="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                            Motor: {job.pendingFallback.providerName} · Nova voz:{' '}
                            {job.pendingFallback.voiceName} · Idioma: {job.pendingFallback.language}
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2.5">
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => handleAuthorizeFallback('continue_pending')}
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400 disabled:bg-slate-300 rounded-lg transition-colors min-h-[38px]"
                          >
                            <Play className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>
                              {job.completedSegments > 0
                                ? `Autorizar troca de voz e continuar (${job.totalSegments - job.completedSegments} pendentes)`
                                : 'Autorizar esta voz e iniciar conversão agora'}
                            </span>
                          </button>

                          {job.completedSegments > 0 && (
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() => handleAuthorizeFallback('restart_single_voice')}
                              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg transition-colors min-h-[38px]"
                            >
                              <span>Reiniciar tudo na nova voz (manter voz única)</span>
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Metrics Grid */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 pt-2 border-t border-slate-100 dark:border-slate-800">
          <div>
            <p className="text-xs text-slate-500 dark:text-slate-400">Duração validada</p>
            <p className="text-base font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
              {formatDuration(job.finalDurationSec ?? accumulatedSec)}
            </p>
          </div>
          <div>
            <p className="text-xs text-slate-500 dark:text-slate-400">Tamanho do MP3 único</p>
            <p className="text-base font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
              {job.finalSizeBytes ? formatBytes(job.finalSizeBytes) : 'Aguardando montagem'}
            </p>
          </div>
          <div>
            <p className="text-xs text-slate-500 dark:text-slate-400">Qualidade final</p>
            <p className="text-base font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
              {job.finalVerified
                ? `${Math.round((job.finalBitrate || 128000) / 1000)} kbps · ${Math.round((job.finalSampleRate || 24000) / 1000)} kHz`
                : 'WAV (interno)'}
            </p>
          </div>
          <div>
            <p className="text-xs text-slate-500 dark:text-slate-400">Tentativas recuperadas</p>
            <p className="text-base font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
              {formatNumber(job.retryCount)}
            </p>
          </div>
        </div>

        {/* Telemetria em Tempo Real e Recursos (arquitetura até 10.000h) */}
        {(telemetry || wavStatusMessage) && (
          <div className={`${UI_WELL} p-4 space-y-3 text-xs`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-slate-800 dark:text-slate-100">
                Telemetria e Recursos
              </span>
              {telemetry && (
                <span className="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                  Perfil: {telemetry.hardwareMode.replace('_', ' ')} · Lote MP3:{' '}
                  {telemetry.mp3BatchSize} seg. · Pressão RAM:{' '}
                  {telemetry.memoryPressure === 'normal'
                    ? 'normal'
                    : telemetry.memoryPressure === 'elevated'
                      ? 'elevada'
                      : 'crítica'}
                </span>
              )}
            </div>

            {telemetry && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 font-mono tabular-nums">
                <div>
                  <p className="font-sans text-[11px] text-slate-500 dark:text-slate-400">
                    Produzido / Restante
                  </p>
                  <p className="text-slate-900 dark:text-slate-100 font-semibold">
                    {formatDuration(telemetry.producedDurationSec)} /{' '}
                    {formatDuration(telemetry.remainingDurationSec)}
                  </p>
                </div>
                <div>
                  <p className="font-sans text-[11px] text-slate-500 dark:text-slate-400">
                    Velocidade média · ETA
                  </p>
                  <p className="text-slate-900 dark:text-slate-100 font-semibold">
                    {telemetry.avgSegmentsPerMin.toFixed(1)} seg/m ·{' '}
                    {telemetry.etaSeconds !== null ? formatDuration(telemetry.etaSeconds) : '—'}
                  </p>
                </div>
                <div>
                  <p className="font-sans text-[11px] text-slate-500 dark:text-slate-400">
                    Memória (RSS / livre)
                  </p>
                  <p className="text-slate-900 dark:text-slate-100 font-semibold">
                    {formatBytes(telemetry.processRssBytes)} / {formatBytes(telemetry.freeRamBytes)}
                  </p>
                </div>
                <div>
                  <p className="font-sans text-[11px] text-slate-500 dark:text-slate-400">
                    Disco (job / livre) · Cache
                  </p>
                  <p className="text-slate-900 dark:text-slate-100 font-semibold">
                    {formatBytes(telemetry.jobDiskBytes)} / {formatBytes(telemetry.freeDiskBytes)} ·{' '}
                    {telemetry.cacheHits} hit(s)
                  </p>
                </div>
              </div>
            )}

            {telemetry && telemetry.checkpoint?.active && (
              <div className="pt-2 border-t border-slate-200/70 dark:border-slate-700/60 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300">
                  Checkpoint progressivo ({telemetry.checkpoint.storageMode === 'external' ? 'externo' : 'local'}):{' '}
                  {telemetry.checkpoint.committedSegments}/{telemetry.totalSegments} seg. ·{' '}
                  {telemetry.checkpoint.batchesCommitted} lote(s) ·{' '}
                  {formatBytes(telemetry.checkpoint.committedBytes)}
                  {telemetry.checkpoint.prunedSegmentFiles > 0
                    ? ` · ${telemetry.checkpoint.prunedSegmentFiles} WAV(s) liberados`
                    : ''}
                </span>
                {telemetry.checkpoint.integrityHash && (
                  <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                    hash: {telemetry.checkpoint.integrityHash.slice(0, 12)}
                  </span>
                )}
              </div>
            )}

            {telemetry && (telemetry.canCleanupTemp || cleanupMessage) && (
              <div className="pt-2 border-t border-slate-200/70 dark:border-slate-700/60 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <span className="text-slate-600 dark:text-slate-300 font-mono tabular-nums">
                  {cleanupMessage ||
                    `Temporários: ${formatBytes(telemetry.tempDiskBytes ?? 0)} · Final est.: ${formatBytes(telemetry.estimatedFinalBytes ?? 0)}`}
                </span>
                {telemetry.canCleanupTemp && (
                  <button
                    type="button"
                    disabled={cleaningTemp}
                    onClick={async () => {
                      setCleaningTemp(true);
                      setCleanupMessage(null);
                      try {
                        const res = await safeApiFetch<{
                          ok?: boolean;
                          freedBytes?: number;
                          removedFiles?: number;
                          keptReason?: string | null;
                          telemetry?: JobTelemetrySnapshot;
                        }>(`/api/jobs/${job.id}/storage/cleanup`, {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ pruneSegments: false }),
                        });
                        if (res.ok && res.data) {
                          if (res.data.telemetry) setTelemetry(res.data.telemetry);
                          setCleanupMessage(
                            res.data.removedFiles && res.data.removedFiles > 0
                              ? `Temporários limpos: ${res.data.removedFiles} arquivo(s) (${formatBytes(res.data.freedBytes ?? 0)} liberados).`
                              : 'Nenhum arquivo temporário pendente para limpeza.'
                          );
                        }
                      } finally {
                        setCleaningTemp(false);
                      }
                    }}
                    className="font-semibold text-teal-700 dark:text-amber-300 hover:underline disabled:opacity-50"
                  >
                    {cleaningTemp ? 'Limpando...' : 'Liberar temporários'}
                  </button>
                )}
              </div>
            )}

            {(wavStatusMessage || telemetry?.wavExportAvailable) && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200/70 dark:border-slate-700/60">
                <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                  {wavStatusMessage ||
                    `Exportação WAV (${(telemetry?.wavExportFormat || 'riff').toUpperCase()}) pronta · ${formatBytes(telemetry?.wavExportSizeBytes)}`}
                </span>
                <div className="flex flex-wrap items-center gap-3">
                  <a
                    href={withDeviceQueryParam(`/api/jobs/${job.id}/export/wav`)}
                    className="font-semibold text-teal-700 dark:text-amber-300 hover:underline"
                  >
                    Baixar WAV
                  </a>
                  <a
                    href={withDeviceQueryParam(`/api/jobs/${job.id}/export/wav-manifest`)}
                    className="font-medium text-slate-600 dark:text-slate-300 hover:underline"
                  >
                    Manifesto JSON
                  </a>
                </div>
              </div>
            )}
          </div>
        )}

        {(auditReport || auditMessage) && (
          <div className={`${UI_WELL} p-4 space-y-3 text-xs`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-slate-800 dark:text-slate-100">
                  Auditoria Automática de Qualidade
                </span>
                {auditReport && (
                  <span
                    className={`font-mono tabular-nums px-2 py-0.5 rounded font-semibold ${
                      auditReport.status === 'ok'
                        ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                        : auditReport.status === 'warning'
                          ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                          : 'bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300'
                    }`}
                  >
                    Nota {auditReport.overallScore}/100
                  </span>
                )}
              </div>
              {auditReport && (
                <div className="flex items-center gap-3">
                  <span className="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                    {auditReport.auditedSegments}/{auditReport.totalSegments} seg. · RMS mediano:{' '}
                    {auditReport.medianRmsDb !== null ? `${auditReport.medianRmsDb} dB` : '—'} ·{' '}
                    {auditReport.referenceSampleRate ? `${auditReport.referenceSampleRate} Hz` : '—'}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleAction('reassemble')}
                    disabled={actionBusy}
                    className="font-medium text-teal-700 dark:text-amber-300 hover:underline"
                  >
                    Remontar MP3
                  </button>
                </div>
              )}
            </div>

            {auditMessage && (
              <p className="text-emerald-700 dark:text-emerald-400 font-medium">{auditMessage}</p>
            )}

            {auditReport && auditReport.issues.length === 0 && (
              <p className="text-emerald-700 dark:text-emerald-400">
                Nenhum defeito acústico ou de integridade encontrado nos segmentos auditados.
              </p>
            )}

            {auditReport && auditReport.issues.length > 0 && (
              <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                {auditReport.issues.slice(0, 30).map((issue, i) => (
                  <div
                    key={`${issue.segmentId}_${issue.code}_${i}`}
                    className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg bg-white/80 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-700"
                  >
                    <div className="space-y-0.5 min-w-0">
                      <p className="font-medium text-slate-800 dark:text-slate-100">
                        Segmento #{issue.segmentIndex + 1} · {issue.code}
                        {issue.measuredValue ? ` (${issue.measuredValue})` : ''}
                      </p>
                      <p className="text-[11px] text-slate-600 dark:text-slate-400">
                        {issue.message}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleRegenerateSegment(issue.segmentIndex)}
                      disabled={regenBusyIdx !== null || actionBusy}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-semibold bg-teal-700 text-white hover:bg-teal-800 disabled:opacity-50 rounded-md shrink-0"
                    >
                      {regenBusyIdx === issue.segmentIndex ? (
                        <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                      ) : (
                        <RefreshCw className="w-3 h-3" aria-hidden="true" />
                      )}
                      <span>
                        {regenBusyIdx === issue.segmentIndex ? 'Regenerando...' : 'Regenerar'}
                      </span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {/* Pipeline Real em 10 Etapas */}
        <div className="space-y-2.5 pt-2 border-t border-slate-100 dark:border-slate-800">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-800 dark:text-slate-200">
              Pipeline real de produção (10 etapas)
            </span>
            <span className="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
              {pipelineSteps.filter((s) => s.state === 'done').length} concluídas
            </span>
          </div>
          <ol className="grid grid-cols-2 sm:grid-cols-5 gap-2" data-testid="production-pipeline-stepper">
            {pipelineSteps.map((step) => {
              const boxClass =
                step.state === 'done'
                  ? 'border-emerald-200 dark:border-emerald-800/50 bg-emerald-50/70 dark:bg-emerald-950/25 text-emerald-900 dark:text-emerald-200'
                  : step.state === 'active'
                    ? 'border-teal-600/60 dark:border-amber-400/60 bg-teal-50/70 dark:bg-amber-500/10 text-teal-900 dark:text-amber-100'
                    : step.state === 'paused'
                      ? 'border-amber-300 dark:border-amber-700/60 bg-amber-50/70 dark:bg-amber-950/25 text-amber-900 dark:text-amber-200'
                      : step.state === 'failed'
                        ? 'border-red-300 dark:border-red-800/60 bg-red-50/70 dark:bg-red-950/25 text-red-900 dark:text-red-200'
                        : step.state === 'skipped'
                          ? 'border-slate-200/70 dark:border-slate-800/60 bg-slate-50/40 dark:bg-[#0e1219]/40 text-slate-400 dark:text-slate-500'
                          : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0e1219] text-slate-600 dark:text-slate-400';

              const badgeClass =
                step.state === 'done'
                  ? 'bg-emerald-600 text-white'
                  : step.state === 'active'
                    ? 'bg-teal-700 text-white dark:bg-amber-400 dark:text-slate-950'
                    : step.state === 'paused'
                      ? 'bg-amber-500 text-white dark:text-slate-950'
                      : step.state === 'failed'
                        ? 'bg-red-600 text-white'
                        : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400';

              return (
                <li key={step.num} className={`rounded-lg border p-2.5 space-y-1 ${boxClass}`}>
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className={`w-4 h-4 rounded-full text-[10px] font-mono tabular-nums font-bold inline-flex items-center justify-center shrink-0 ${badgeClass}`}
                    >
                      {step.state === 'done' ? (
                        <Check className="w-2.5 h-2.5" aria-hidden="true" />
                      ) : step.state === 'active' ? (
                        <Loader2 className="w-2.5 h-2.5 animate-spin" aria-hidden="true" />
                      ) : (
                        step.num
                      )}
                    </span>
                    <span className="text-[11px] font-semibold truncate">{step.label}</span>
                  </div>
                  <p className="text-[10px] font-mono tabular-nums opacity-80 truncate">
                    {step.detail}
                  </p>
                </li>
              );
            })}
          </ol>

          {stageStates && (
            <div
              data-testid="independent-stage-states"
              className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 pt-1 font-mono text-[11px]"
            >
              {(
                [
                  ['Narração', stageStates.narration],
                  ['Gravação WAV', stageStates.wavRecording],
                  ['Conversão', stageStates.conversion],
                  ['Montagem', stageStates.assembly],
                  ['Trilha sonora', stageStates.soundtrack],
                  ['Vídeo MP4', stageStates.video],
                ] as Array<[string, StageStepState]>
              ).map(([title, st]) => (
                <div
                  key={title}
                  className="px-2.5 py-1.5 rounded bg-slate-50 dark:bg-[#0e1219] border border-slate-200/80 dark:border-slate-800 flex items-center justify-between gap-1.5"
                >
                  <span className="font-sans text-slate-500 truncate">{title}</span>
                  <span
                    className={`font-semibold truncate ${
                      st === 'done'
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : st === 'waiting_ffmpeg' || st === 'paused'
                          ? 'text-amber-700 dark:text-amber-300'
                          : st === 'failed'
                            ? 'text-red-700 dark:text-red-400'
                            : st === 'in_progress'
                              ? 'text-teal-700 dark:text-amber-300'
                              : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {STAGE_LABEL_PT[st]}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Linked MP4 Video Progress Banner */}
        {(job.productionMode === 'audiobook_and_video' || linkedVideoJob) && (
          <div className={`${UI_WELL} p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs`}>
            <div className="inline-flex items-center gap-2 text-slate-800 dark:text-slate-200">
              <Film className="w-4 h-4 text-teal-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
              <div>
                <p className="font-semibold">
                  Vídeo MP4 integrado ({job.videoConfig?.resolution || linkedVideoJob?.resolution || '720p'} ·{' '}
                  {job.videoConfig?.aspectRatio || linkedVideoJob?.aspectRatio || '16:9'})
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {linkedVideoJob
                    ? linkedVideoJob.status === 'completed'
                      ? 'Vídeo MP4 concluído e verificado! Disponível na aba Vídeos MP4.'
                      : linkedVideoJob.status === 'failed'
                        ? `Falha no vídeo: ${linkedVideoJob.errorMessage || 'verifique o Estúdio de Vídeos.'}`
                        : `Renderizando vídeo: ${Math.round(linkedVideoJob.progressPercent)}%${linkedVideoJob.chunksTotal > 1 ? ` (Bloco ${linkedVideoJob.chunksCompleted}/${linkedVideoJob.chunksTotal})` : ''}`
                    : 'Será iniciado automaticamente assim que o MP3 final for concluído e verificado.'}
                </p>
              </div>
            </div>
            {linkedVideoJob && (
              <span className="font-mono tabular-nums font-semibold text-teal-700 dark:text-amber-300">
                {Math.round(linkedVideoJob.progressPercent)}%
              </span>
            )}
          </div>
        )}
      </section>

      {/* Segments & Events Split */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className={`lg:col-span-7 ${UI_CARD} overflow-hidden`}>
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Segmentos internos ({formatNumber(segmentsTotal || segments.length)})
              {segmentsTotal > SEGMENT_PAGE_SIZE && (
                <span className="ml-2 text-xs font-normal font-mono text-slate-500">
                  · {segmentOffset + 1}–{Math.min(segmentsTotal, segmentOffset + segments.length)}
                </span>
              )}
            </h3>
            <div className="flex items-center gap-2">
              {segmentsTotal > SEGMENT_PAGE_SIZE && (
                <div className="inline-flex items-center gap-1 text-xs">
                  <button
                    type="button"
                    disabled={segmentOffset <= 0 || loading}
                    onClick={() => {
                      const next = Math.max(0, segmentOffset - SEGMENT_PAGE_SIZE);
                      setSegmentOffset(next);
                      void loadJobDetail(job.id, next);
                    }}
                    className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 disabled:opacity-40"
                  >
                    Anterior
                  </button>
                  <button
                    type="button"
                    disabled={segmentOffset + SEGMENT_PAGE_SIZE >= segmentsTotal || loading}
                    onClick={() => {
                      const next = segmentOffset + SEGMENT_PAGE_SIZE;
                      setSegmentOffset(next);
                      void loadJobDetail(job.id, next);
                    }}
                    className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 disabled:opacity-40"
                  >
                    Próxima
                  </button>
                </div>
              )}
              <button
                type="button"
                onClick={() => loadJobDetail(job.id)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
                Atualizar
              </button>
            </div>
          </div>

          <div className="max-h-[420px] overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
            {segments.map((seg) => (
              <div key={seg.id} className="px-5 py-3 flex items-start justify-between gap-4 text-xs">
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2 text-slate-900 dark:text-slate-100 font-medium">
                    <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      #{String(seg.segmentIndex + 1).padStart(3, '0')}
                    </span>
                    <span className="truncate">
                      {seg.chapterTitle || 'Trecho contínuo do livro'}
                    </span>
                  </div>
                  <p className="text-slate-500 dark:text-slate-400 truncate">{seg.textPreview}</p>
                  {seg.lastError && (
                    <p className="text-red-700 dark:text-red-400 font-medium">
                      {seg.lastErrorCode}: {seg.lastError}
                    </p>
                  )}
                </div>

                <div className="text-right shrink-0 space-y-1 font-mono tabular-nums">
                  <div
                    className={`font-semibold ${
                      seg.status === 'completed' && seg.verified
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : seg.status === 'processing'
                          ? 'text-teal-700 dark:text-amber-300'
                          : seg.status === 'failed'
                            ? 'text-red-700 dark:text-red-400'
                            : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {seg.status === 'completed' && seg.verified
                      ? 'Validado'
                      : seg.status === 'processing'
                        ? 'Sintetizando'
                        : seg.status === 'failed'
                          ? 'Falhou'
                          : 'Pendente'}
                  </div>
                  <div className="text-slate-500 dark:text-slate-400">
                    {seg.durationSec ? `${seg.durationSec.toFixed(1)}s` : `${seg.wordCount} pal.`}
                    {seg.attempts > 1 ? ` · ${seg.attempts}x` : ''}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className={`lg:col-span-5 ${UI_CARD} overflow-hidden`}>
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Histórico de eventos reais
            </h3>
          </div>
          <div className="max-h-[420px] overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
            {events.length === 0 ? (
              <p className="p-5 text-xs text-slate-500 dark:text-slate-400">
                Nenhum evento registrado ainda.
              </p>
            ) : (
              events.map((ev) => (
                <div key={ev.id} className="px-5 py-3 space-y-1 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`font-semibold ${
                        ev.level === 'error'
                          ? 'text-red-700 dark:text-red-400'
                          : ev.level === 'warn'
                            ? 'text-amber-700 dark:text-amber-300'
                            : ev.level === 'success'
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-slate-700 dark:text-slate-200'
                      }`}
                    >
                      {ev.eventType}
                    </span>
                    <span className="font-mono tabular-nums text-slate-400 dark:text-slate-500">
                      {formatDateTime(ev.createdAt)}
                    </span>
                  </div>
                  <p className="text-slate-600 dark:text-slate-300 leading-relaxed">{ev.message}</p>
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
