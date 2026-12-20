import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { validateSegmentAudioFile } from '../audio/audioValidator.ts';
import {
  assembleContinuousMp3,
  AssemblyValidationError,
  verifyDownloadReadyMp3,
  verifyFinalMp3,
} from '../audio/mp3Assembler.ts';
import {
  buildSegmentCacheKey,
  lookupSegmentCacheFile,
  materializeCachedSegmentToPath,
  storeSegmentCacheEntry,
} from '../audio/segmentCache.ts';
import {
  getEffectiveAdaptiveWorkerCount,
  recordPipelineStageTiming,
} from '../performance/ultraPerformanceEngine.ts';
import { synthesizeWithPiperToFile } from '../tts/engines/piperEngine.ts';
import {
  assembleStreamingWavFile,
  inspectWavFileHeaderStreaming,
  type StreamingWavAssemblyResult,
} from '../audio/wavStreamEngine.ts';
import { invalidatePlaybackIndex } from '../audio/playbackIndex.ts';
import { clearPlaybackCacheForJob } from '../audio/playbackCache.ts';
import {
  getDirectorySizeBytes,
  getHardwareRuntimeProfile,
} from '../capacity/hardwareProfile.ts';
import {
  commitContiguousSegmentsBatch,
  finalizeProgressiveOutputToMp3,
  getProgressiveCheckpointSummary,
  loadProgressiveManifest,
} from '../audio/progressiveExporter.ts';
import {
  checkDiskSpaceForBatch,
  DiskSpaceLowError,
  getEffectiveJobOutputDir,
  getJobTempDiskUsageBytes,
  getStorageSettings,
  getStorageStatusReport,
} from '../storage/storageManager.ts';
import {
  computeDefaultStageStates,
  computeFileSha256,
  saveProductionCheckpoint,
  verifyJobRecoveryIntegrity,
} from '../storage/checkpointManager.ts';
import {
  getFfmpegDiagnostics,
  isFfmpegEnoentError,
} from '../media/ffmpegResolver.ts';
import { getJobDir, getVideoCoversDir, getVideosRootDir, store, writeFileAtomic } from '../db.ts';
import {
  generateDefaultBookCoverPng,
  getVideoCapabilities,
  resolveVideoDimensions,
} from '../video/ffmpegEngine.ts';
import { videoRunner } from '../video/videoRunner.ts';
import {
  evaluateNaturalnessReport,
  synthesizeDirectedSegment,
} from '../direction/directionExecutor.ts';
import { getEngineDirectionCapabilities } from '../direction/emotionLibrary.ts';
import {
  analyzeBookNarrativeDirection,
  computeSettingsHash,
  recalculatePlanProsody,
} from '../direction/literaryAnalyzer.ts';
import {
  analyzeBookForSoundtrack,
  planAdaptiveSoundtrackCues,
} from '../soundtrack/analyzer.ts';
import {
  DRUIDIC_CATEGORY_ID,
  DRUIDIC_REFERENCE_URL,
  DRUIDIC_TRACK_ID,
  getCustomTrackImportStatus,
  getSoundtrackTrack,
} from '../soundtrack/library.ts';
import { mixAudiobookWithSoundtrack } from '../soundtrack/mixer.ts';
import { recordEngineSegmentMetric } from '../diagnostics/performanceMonitor.ts';
import { classifyTtsError, TtsPipelineError } from '../tts/errorClassifier.ts';
import {
  clearProviderExhausted,
  defaultProviderRegistry,
  doesProviderSupportLanguage,
  findCompatibleAuthorizedFreeFallbacks,
  findDifferentVoiceFallbackCandidate,
  findZeroSegmentAutoFallback,
  getExhaustedProviderIdsSnapshot,
  getRecommendedPacingMs,
  listProviders,
  markProviderExhausted,
  type TtsProviderAdapter,
} from '../tts/providers.ts';
import type {
  BookRecord,
  JobRecord,
  JobTelemetrySnapshot,
  PendingFallbackCandidate,
  ProviderManagerConfig,
  QuotaLimitScope,
  SegmentRecord,
  SoundtrackJobConfig,
  SoundtrackMixReport,
  TtsProviderInfo,
  VideoCoverRecord,
  VideoJobRecord,
} from '../types.ts';

const MAX_TRANSIENT_ATTEMPTS_PER_SEGMENT = 4;
const MAX_RATE_LIMIT_TRANSIENT_ATTEMPTS = 3;

// Progressive intervals for checking RPM/transient quota renewal without hammering providers:
// 1m -> 2m -> 5m -> 10m -> 15m -> 30m (max cap)
export const DEFAULT_QUOTA_CHECK_SCHEDULE_MS = [
  60_000,
  120_000,
  300_000,
  600_000,
  900_000,
  1_800_000,
];

// Polite intervals for daily (RPD) or project-level limits: 15m -> 30m -> 60m
export const DAILY_QUOTA_CHECK_SCHEDULE_MS = [
  900_000,
  1_800_000,
  3_600_000,
];

function linkOrCopyFile(srcPath: string, dstPath: string): 'same' | 'linked' | 'copied' {
  const absSrc = path.resolve(srcPath);
  const absDst = path.resolve(dstPath);
  if (absSrc === absDst) return 'same';
  try {
    if (fs.existsSync(absDst)) {
      const s1 = fs.statSync(absSrc);
      const s2 = fs.statSync(absDst);
      if (s1.ino === s2.ino && s1.dev === s2.dev) return 'same';
      fs.unlinkSync(absDst);
    }
  } catch {
    // ignore stat error and proceed to link/copy
  }
  fs.mkdirSync(path.dirname(absDst), { recursive: true });
  try {
    fs.linkSync(absSrc, absDst);
    return 'linked';
  } catch {
    fs.copyFileSync(absSrc, absDst);
    return 'copied';
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class JobRunner {
  readonly events = new EventEmitter();
  private providerRegistry: Record<string, TtsProviderAdapter>;
  private getProvidersMetadata: () => Promise<TtsProviderInfo[]>;
  private getAuthorizedFallbackIds: () => string[];
  private getProviderManagerConfig: () => ProviderManagerConfig;
  private quotaCheckScheduleMs: number[];
  private hasCustomQuotaSchedule: boolean;
  private syncGlobalCooldown: boolean;
  private activeJobIds = new Set<string>();
  private probingJobIds = new Set<string>();
  private abortControllers = new Map<string, AbortController>();
  private probeAbortControllers = new Map<string, AbortController>();
  private quotaTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private providerExhaustedUntil = new Map<string, number>();
  private queue: string[] = [];
  private isDraining = false;
  private pacingMsOverride?: number;
  private soundtrackMixer: typeof mixAudiobookWithSoundtrack = mixAudiobookWithSoundtrack;
  private jobPronHashCache = new Map<string, string>();
  private jobMetrics = new Map<
    string,
    {
      startedAtMs: number;
      segmentsProcessed: number;
      audioSecProduced: number;
      cacheHits: number;
      cacheMisses: number;
      lastContext?: { chapterTitle: string | null; tailText: string; rmsLevel: number | null };
    }
  >();

  constructor(options?: {
    providerRegistry?: Record<string, TtsProviderAdapter>;
    getProvidersMetadata?: () => Promise<TtsProviderInfo[]>;
    getAuthorizedFallbackIds?: () => string[];
    getProviderManagerConfig?: () => ProviderManagerConfig;
    quotaCheckScheduleMs?: number[];
    syncGlobalCooldown?: boolean;
    pacingMs?: number;
  }) {
    this.providerRegistry = options?.providerRegistry ?? defaultProviderRegistry;
    this.getProvidersMetadata = options?.getProvidersMetadata ?? listProviders;
    this.getAuthorizedFallbackIds =
      options?.getAuthorizedFallbackIds ?? (() => store.listAuthorizedFallbackProviders());
    this.getProviderManagerConfig =
      options?.getProviderManagerConfig ?? (() => store.getProviderManagerConfig());
    this.hasCustomQuotaSchedule = Boolean(
      options?.quotaCheckScheduleMs && options.quotaCheckScheduleMs.length > 0
    );
    this.quotaCheckScheduleMs =
      this.hasCustomQuotaSchedule
        ? options!.quotaCheckScheduleMs!
        : DEFAULT_QUOTA_CHECK_SCHEDULE_MS;
    this.syncGlobalCooldown = options?.syncGlobalCooldown ?? false;
    this.pacingMsOverride = options?.pacingMs;
    this.events.setMaxListeners(100);
  }

  setSoundtrackMixerForTest(fn?: typeof mixAudiobookWithSoundtrack): void {
    this.soundtrackMixer = fn ?? mixAudiobookWithSoundtrack;
  }

  getQueueSnapshot(): {
    activeJobIds: string[];
    queuedJobIds: string[];
    waitingQuotaCount: number;
  } {
    return {
      activeJobIds: Array.from(this.activeJobIds),
      queuedJobIds: [...this.queue],
      waitingQuotaCount: this.quotaTimers.size,
    };
  }

  private emitUpdate(jobId: string, type = 'job_updated'): void {
    const job = store.getJob(jobId);
    if (!job) return;
    const recentEvents = store.listJobEvents(jobId, 25);
    this.events.emit(`job:${jobId}`, { type, job, events: recentEvents });
    this.events.emit('global', { type, jobId, job });
  }

  private logEvent(
    jobId: string,
    level: 'info' | 'warn' | 'error' | 'success',
    eventType: string,
    message: string
  ): void {
    const job = store.getJob(jobId);
    if (!job) return;
    store.addJobEvent(jobId, level, eventType, message);
    this.emitUpdate(jobId, 'job_event');
  }

  private setProviderExhaustedCooldown(
    providerId: string,
    delayMs: number,
    reason?: string | null,
    scope?: QuotaLimitScope | null
  ): void {
    this.providerExhaustedUntil.set(providerId, Date.now() + delayMs);
    if (this.syncGlobalCooldown) {
      markProviderExhausted(providerId, delayMs, reason, scope);
    }
  }

  private clearProviderExhaustedCooldown(providerId: string): void {
    this.providerExhaustedUntil.delete(providerId);
    if (this.syncGlobalCooldown) {
      clearProviderExhausted(providerId);
    }
  }

  private clearQuotaTimer(jobId: string): void {
    const existing = this.quotaTimers.get(jobId);
    if (existing) {
      clearTimeout(existing);
      this.quotaTimers.delete(jobId);
    }
  }

  stopAllQuotaTimers(): void {
    for (const timer of this.quotaTimers.values()) {
      clearTimeout(timer);
    }
    this.quotaTimers.clear();
  }

  private getExhaustedProviderIds(): Set<string> {
    const now = Date.now();
    const out = new Set<string>();
    for (const [id, until] of this.providerExhaustedUntil.entries()) {
      if (until > now) {
        out.add(id);
      } else {
        this.providerExhaustedUntil.delete(id);
      }
    }
    if (this.syncGlobalCooldown) {
      for (const id of getExhaustedProviderIdsSnapshot()) {
        out.add(id);
      }
    }
    return out;
  }

  private getNextQuotaDelayMs(attemptIndex: number, limitScope?: QuotaLimitScope | null): number {
    const schedule =
      !this.hasCustomQuotaSchedule && (limitScope === 'day' || limitScope === 'project')
        ? DAILY_QUOTA_CHECK_SCHEDULE_MS
        : this.quotaCheckScheduleMs;
    const idx = Math.min(Math.max(0, attemptIndex), schedule.length - 1);
    return schedule[idx];
  }

  private scheduleQuotaCheck(jobId: string, delayMs: number): void {
    this.clearQuotaTimer(jobId);
    const timer = setTimeout(() => {
      this.quotaTimers.delete(jobId);
      void this.runQuotaProbe(jobId);
    }, delayMs);
    this.quotaTimers.set(jobId, timer);
  }

  enqueue(jobId: string): void {
    this.clearQuotaTimer(jobId);
    if (!this.queue.includes(jobId) && !this.activeJobIds.has(jobId)) {
      this.queue.push(jobId);
    }
    void this.drainQueue();
  }

  stopJobForDeletion(jobId: string): void {
    this.clearQuotaTimer(jobId);
    this.queue = this.queue.filter((id) => id !== jobId);
    const controller = this.abortControllers.get(jobId);
    if (controller) {
      controller.abort();
      this.abortControllers.delete(jobId);
    }
    const probeController = this.probeAbortControllers.get(jobId);
    if (probeController) {
      probeController.abort();
      this.probeAbortControllers.delete(jobId);
    }
  }

  pauseJob(jobId: string): JobRecord | null {
    const job = store.getJob(jobId);
    if (!job) return null;

    this.clearQuotaTimer(jobId);
    this.queue = this.queue.filter((id) => id !== jobId);
    const controller = this.abortControllers.get(jobId);
    if (controller) {
      controller.abort();
      this.abortControllers.delete(jobId);
    }
    const probeController = this.probeAbortControllers.get(jobId);
    if (probeController) {
      probeController.abort();
      this.probeAbortControllers.delete(jobId);
    }

    if (job.status !== 'completed' && job.status !== 'cancelled') {
      store.updateJobStatus(jobId, {
        status: 'paused_user',
        errorCode: null,
        errorMessage: 'Produção pausada pelo usuário. Segmentos concluídos foram preservados.',
        nextQuotaCheckAt: null,
      });
      this.logEvent(
        jobId,
        'info',
        'JOB_PAUSED',
        'Produção pausada pelo usuário com checkpoint preservado.'
      );
      try {
        saveProductionCheckpoint(jobId);
      } catch {
        // non-blocking
      }
    }
    return store.getJob(jobId);
  }

  cancelJob(jobId: string): JobRecord | null {
    const job = store.getJob(jobId);
    if (!job) return null;

    this.clearQuotaTimer(jobId);
    this.queue = this.queue.filter((id) => id !== jobId);
    const controller = this.abortControllers.get(jobId);
    if (controller) {
      controller.abort();
      this.abortControllers.delete(jobId);
    }
    const probeController = this.probeAbortControllers.get(jobId);
    if (probeController) {
      probeController.abort();
      this.probeAbortControllers.delete(jobId);
    }

    if (job.status !== 'completed') {
      store.resetStuckSegments(jobId);
      store.updateJobStatus(jobId, {
        status: 'cancelled',
        errorCode: null,
        errorMessage:
          'Produção cancelada com segurança. Segmentos já concluídos permaneceram salvos e podem ser retomados.',
        nextQuotaCheckAt: null,
      });
      this.logEvent(
        jobId,
        'warn',
        'JOB_CANCELLED',
        `Produção cancelada pelo usuário. ${job.completedSegments}/${job.totalSegments} segmento(s) validados permanecem preservados em disco.`
      );
      try {
        saveProductionCheckpoint(jobId);
      } catch {
        // non-blocking
      }
    }
    this.emitUpdate(jobId);
    return store.getJob(jobId);
  }

  getJobTelemetry(jobId: string): JobTelemetrySnapshot | null {
    const job = store.getJob(jobId);
    if (!job) return null;
    const stats = store.getJobTelemetryStats(jobId);
    const jobDir = getJobDir(jobId);
    const hw = getHardwareRuntimeProfile(jobDir);
    const metrics = this.jobMetrics.get(jobId);

    const totalSegments = Math.max(job.totalSegments, stats.totalSegments);
    const completedSegments = stats.completedSegments;
    const pendingSegments = Math.max(0, totalSegments - completedSegments - stats.failedSegments);
    const progressPercent =
      totalSegments > 0
        ? Math.min(100, Number(((completedSegments / totalSegments) * 100).toFixed(2)))
        : 0;

    const producedDurationSec =
      job.finalDurationSec && job.finalVerified
        ? job.finalDurationSec
        : stats.producedDurationSec;

    const speed = Math.max(0.65, Math.min(1.6, job.narrationSpeed ?? 1.0));
    const estWordsTotal = Math.max(stats.totalWords, job.bookWordCount ?? 0);
    const estTotalFromWords = Math.max(1, Math.round(estWordsTotal / ((145 / 60) * speed)));
    const estimatedTotalDurationSec =
      job.finalDurationSec && job.finalVerified
        ? job.finalDurationSec
        : completedSegments > 0 && stats.producedDurationSec > 0
          ? Math.max(
              stats.producedDurationSec,
              (stats.producedDurationSec / completedSegments) * totalSegments
            )
          : estTotalFromWords;

    const remainingDurationSec = Math.max(0, estimatedTotalDurationSec - producedDurationSec);

    const elapsedMin =
      metrics && Date.now() - metrics.startedAtMs > 1000
        ? (Date.now() - metrics.startedAtMs) / 60_000
        : 0;
    const avgSegmentsPerMin =
      elapsedMin > 0 && metrics && metrics.segmentsProcessed > 0
        ? Number((metrics.segmentsProcessed / elapsedMin).toFixed(2))
        : 0;
    const realtimeFactor =
      elapsedMin > 0 && metrics && metrics.audioSecProduced > 0
        ? Number((metrics.audioSecProduced / (elapsedMin * 60)).toFixed(2))
        : 0;
    const etaSeconds =
      job.status === 'completed'
        ? 0
        : avgSegmentsPerMin > 0 && pendingSegments > 0
          ? Math.round((pendingSegments / avgSegmentsPerMin) * 60)
          : null;

    const wavPath = path.join(jobDir, 'audiobook.wav');
    let wavExportAvailable = false;
    let wavExportFormat: 'riff' | 'rf64' | null = null;
    let wavExportSizeBytes: number | null = null;
    if (fs.existsSync(wavPath)) {
      const h = inspectWavFileHeaderStreaming(wavPath);
      if (h.validHeader && !h.truncated) {
        wavExportAvailable = true;
        wavExportFormat = h.isRf64 ? 'rf64' : 'riff';
        wavExportSizeBytes = Number(
          h.actualFileBytes > BigInt(Number.MAX_SAFE_INTEGER)
            ? BigInt(Number.MAX_SAFE_INTEGER)
            : h.actualFileBytes
        );
      }
    }

    const phaseLabel =
      job.status === 'queued'
        ? 'Na fila'
        : job.status === 'processing'
          ? `Sintetizando (${completedSegments}/${totalSegments})`
          : job.status === 'assembling'
            ? 'Montando arquivo final'
            : job.status === 'completed'
              ? 'Concluído e verificado'
              : job.status === 'paused_ffmpeg'
                ? 'Aguardando FFmpeg (WAVs salvos)'
                : job.status === 'paused_quota'
                  ? 'Aguardando cota'
                  : job.status === 'paused_rate_limit'
                    ? 'Limite temporário'
                    : job.status === 'paused_user'
                      ? 'Pausado pelo usuário'
                      : job.status === 'cancelled'
                        ? 'Cancelado (segmentos preservados)'
                        : job.status === 'paused_error'
                          ? 'Pausado por falha recuperável'
                          : 'Falhou';

    const checkpoint = getProgressiveCheckpointSummary(jobId);
    const storageStatus = getStorageStatusReport({ skipProbe: true });
    const tempDiskBytes = getJobTempDiskUsageBytes(jobId);
    const effectiveOutputDir = getEffectiveJobOutputDir(jobId).dir;
    const outputDirSize =
      path.resolve(effectiveOutputDir) !== path.resolve(jobDir)
        ? getDirectorySizeBytes(effectiveOutputDir, 5_000)
        : 0;
    const bitrateBps = job.soundtrackConfig?.enabled ? 160_000 : 128_000;
    const estimatedFinalBytes =
      job.finalSizeBytes && job.finalVerified
        ? job.finalSizeBytes
        : Math.round((estimatedTotalDurationSec * bitrateBps) / 8) + 256_000;
    const canCleanupTemp =
      Boolean(job.finalVerified || checkpoint.active) && tempDiskBytes > 64 * 1024;

    return {
      jobId,
      status: job.status,
      phaseLabel,
      progressPercent,
      totalSegments,
      completedSegments,
      pendingSegments,
      failedSegments: stats.failedSegments,
      producedDurationSec,
      estimatedTotalDurationSec,
      remainingDurationSec,
      avgSegmentsPerMin,
      realtimeFactor,
      etaSeconds,
      cacheHits: metrics?.cacheHits ?? 0,
      cacheMisses: metrics?.cacheMisses ?? 0,
      jobDiskBytes: getDirectorySizeBytes(jobDir, 10_000) + outputDirSize,
      tempDiskBytes,
      estimatedFinalBytes,
      freeDiskBytes: storageStatus.activeFreeBytes || hw.freeDiskBytes,
      totalDiskBytes: storageStatus.activeTotalBytes || hw.totalDiskBytes,
      processRssBytes: hw.processRssBytes,
      processHeapUsedBytes: hw.processHeapUsedBytes,
      freeRamBytes: hw.freeRamBytes,
      totalRamBytes: hw.totalRamBytes,
      memoryPressure: hw.memoryPressure,
      hardwareMode: hw.mode,
      maxConcurrentJobs: hw.maxConcurrentJobs,
      mp3BatchSize: hw.mp3BatchSize,
      wavExportAvailable,
      wavExportFormat,
      wavExportSizeBytes,
      checkpoint,
      storageStrategy: storageStatus.strategy,
      canCleanupTemp,
      updatedAt: new Date().toISOString(),
    };
  }

  async exportJobWav(
    jobId: string,
    options?: { forceRf64?: boolean; interSegmentSilenceMs?: number; forceRebuild?: boolean }
  ): Promise<StreamingWavAssemblyResult> {
    const job = store.getJob(jobId);
    if (!job) {
      throw new Error('Trabalho não encontrado.');
    }
    const refs = store
      .listSegmentAudioRefs(jobId)
      .filter((r) => r.status === 'completed' && r.verified && r.audioPath && fs.existsSync(r.audioPath));
    if (refs.length === 0) {
      throw new Error('Nenhum segmento de áudio validado disponível para exportação WAV.');
    }

    const jobDir = getJobDir(jobId);
    const wavPath = path.join(jobDir, 'audiobook.wav');
    const manifestPath = path.join(jobDir, 'audiobook.wav.manifest.json');
    if (!options?.forceRebuild && !options?.forceRf64 && fs.existsSync(wavPath) && fs.existsSync(manifestPath)) {
      const h = inspectWavFileHeaderStreaming(wavPath);
      if (h.validHeader && !h.truncated) {
        try {
          const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { segmentCount?: number };
          if (m.segmentCount === refs.length) {
            return {
              wavPath,
              manifestPath,
              format: h.isRf64 ? 'rf64' : 'riff',
              sampleRate: h.sampleRate,
              channels: h.channels,
              bitsPerSample: h.bitsPerSample,
              dataBytes: h.actualDataBytes,
              fileSizeBytes: h.actualFileBytes,
              durationSec: h.durationSec,
              segmentCount: refs.length,
              verified: true,
            };
          }
        } catch {
          // Rebuild cleanly
        }
      }
    }

    this.logEvent(
      jobId,
      'info',
      'WAV_EXPORT_STARTED',
      `Iniciando montagem progressiva WAV/RF64 de ${refs.length} segmento(s) em streaming...`
    );

    const res = await assembleStreamingWavFile({
      jobDir,
      segments: refs,
      forceRf64: options?.forceRf64,
      interSegmentSilenceMs: options?.interSegmentSilenceMs ?? 0,
    });

    this.logEvent(
      jobId,
      'success',
      'WAV_EXPORT_COMPLETED',
      `Exportação ${res.format.toUpperCase()} concluída (${res.durationSec.toFixed(1)}s, ${(Number(res.fileSizeBytes) / (1024 * 1024)).toFixed(2)} MB, ${res.segmentCount} seg.).`
    );
    return res;
  }

  async resumeJob(jobId: string): Promise<JobRecord | null> {
    const job = store.getJob(jobId);
    if (!job) return null;
    if (job.status === 'completed' && job.finalVerified) return job;

    // Duplicate-execution protection: avoid spawning a second worker while a live lease is active
    const lockExpiresMs = job.lockExpiresAt ? new Date(job.lockExpiresAt).getTime() : 0;
    const isForeignActiveLease =
      Boolean(job.lockOwner && lockExpiresMs > Date.now()) && this.activeJobIds.has(jobId);
    if (isForeignActiveLease) {
      return job;
    }

    this.clearQuotaTimer(jobId);
    this.clearProviderExhaustedCooldown(job.providerId);
    this.clearProviderExhaustedCooldown(job.originalProviderId);

    store.resetStuckSegments(jobId);
    const resetFailed = store.resetFailedSegmentsToPending(jobId);

    // Full checkpoint + checksum + audio header integrity verification before resuming
    const recovery = await verifyJobRecoveryIntegrity(jobId);
    const invalidated = recovery.reQueuedCount;

    const refreshedAfterIntegrity = store.getJob(jobId) ?? job;
    const allSegmentsAlreadyReady =
      recovery.firstPendingSegmentIndex === null &&
      refreshedAfterIntegrity.totalSegments > 0 &&
      refreshedAfterIntegrity.completedSegments >= refreshedAfterIntegrity.totalSegments;

    store.updateJobStatus(jobId, {
      status: 'queued',
      errorCode: null,
      errorMessage: null,
      quotaPausedSince: null,
      nextQuotaCheckAt: null,
      quotaWaitAttempts: 0,
      stageStates: computeDefaultStageStates(refreshedAfterIntegrity, {
        import: 'done',
        textPreparation: 'done',
        narration: allSegmentsAlreadyReady ? 'done' : 'pending',
        wavRecording: allSegmentsAlreadyReady ? 'done' : 'pending',
        conversion: 'pending',
        assembly: 'pending',
      }),
    });

    try {
      saveProductionCheckpoint(jobId, {
        currentSegmentIndex: recovery.firstPendingSegmentIndex,
      });
    } catch {
      // non-blocking
    }

    const backupNote = recovery.recoveredFromBackup
      ? ' Checkpoint restaurado automaticamente da cópia de segurança anterior.'
      : '';
    this.logEvent(
      jobId,
      'info',
      'JOB_RESUMED',
      allSegmentsAlreadyReady
        ? `Todos os ${recovery.verifiedCount} fragmentos WAV já estão validados — retomando diretamente a conversão/montagem final sem repetir narração.${backupNote}`
        : `Retomando produção a partir do último checkpoint (fragmento ${
            (recovery.firstPendingSegmentIndex ?? 0) + 1
          }).${backupNote}${
            resetFailed > 0 ? ` ${resetFailed} segmento(s) com falha anterior re-enfileirado(s).` : ''
          }${invalidated > 0 ? ` ${invalidated} segmento(s) corrompido(s)/ausente(s) re-enfileirado(s).` : ''}`
    );

    this.enqueue(jobId);
    return store.getJob(jobId);
  }

  async resumePausedFfmpegJobs(): Promise<string[]> {
    const diag = await getFfmpegDiagnostics(false);
    if (!diag.found) return [];
    const paused = store.listJobs().filter((j) => j.status === 'paused_ffmpeg');
    const resumed: string[] = [];
    for (const j of paused) {
      await this.resumeJob(j.id);
      resumed.push(j.id);
    }
    return resumed;
  }

  async authorizeFallback(
    jobId: string,
    params: {
      providerId: string;
      voiceId?: string;
      mode?: 'continue_pending' | 'restart_single_voice';
    }
  ): Promise<JobRecord> {
    const job = store.getJob(jobId);
    if (!job) {
      throw new TtsPipelineError({
        category: 'AUTH_OR_CONFIG',
        message: 'Trabalho não encontrado.',
        retryable: false,
      });
    }

    const providers = await this.getProvidersMetadata();
    const target = providers.find((p) => p.id === params.providerId);
    if (!target || !target.configured) {
      throw new TtsPipelineError({
        category: 'AUTH_OR_CONFIG',
        message: `Motor alternativo não configurado ou indisponível: ${params.providerId}`,
        retryable: false,
      });
    }

    const bookLanguage = job.bookLanguage || 'pt-BR';
    if (!doesProviderSupportLanguage(target, bookLanguage)) {
      throw new TtsPipelineError({
        category: 'AUTH_OR_CONFIG',
        message: `O motor ${target.name} não possui suporte configurado para o idioma ${bookLanguage}.`,
        retryable: false,
      });
    }

    const chosenVoice =
      (params.voiceId && target.voices.find((v) => v.id === params.voiceId)) ||
      target.voices.find(
        (v) =>
          v.installed !== false &&
          v.language &&
          v.language.toLowerCase().includes(bookLanguage.toLowerCase().split('-')[0])
      ) ||
      target.voices.find((v) => v.installed !== false) ||
      target.voices[0];

    if (!chosenVoice) {
      throw new TtsPipelineError({
        category: 'AUTH_OR_CONFIG',
        message: `Nenhuma voz disponível no motor ${target.name}.`,
        retryable: false,
      });
    }

    const adapter = this.providerRegistry[target.id];
    if (!adapter) {
      throw new TtsPipelineError({
        category: 'AUTH_OR_CONFIG',
        message: `Adaptador não registrado para ${target.id}.`,
        retryable: false,
      });
    }

    if (adapter.checkCapability) {
      const cap = await adapter.checkCapability({
        language: bookLanguage,
        voiceId: chosenVoice.id,
      });
      if (!cap.ok) {
        throw new TtsPipelineError({
          category: 'AUTH_OR_CONFIG',
          message: `Capacidade real indisponível em ${target.name}: ${cap.reason}`,
          retryable: false,
        });
      }
    }

    this.clearQuotaTimer(jobId);
    this.clearProviderExhaustedCooldown(target.id);

    const mode = params.mode === 'restart_single_voice' ? 'restart_single_voice' : 'continue_pending';
    if (mode === 'restart_single_voice') {
      store.resetAllSegmentsForNewVoice(jobId);
      invalidatePlaybackIndex(jobId);
      clearPlaybackCacheForJob(jobId);
    } else {
      store.resetStuckSegments(jobId);
      store.resetFailedSegmentsToPending(jobId);
    }

    store.updateJobStatus(jobId, {
      providerId: target.id,
      voiceId: chosenVoice.id,
      voiceName: chosenVoice.name,
      pendingFallback: null,
      status: 'queued',
      errorCode: null,
      errorMessage: null,
      quotaPausedSince: null,
      lastQuotaCheckAt: null,
      nextQuotaCheckAt: null,
      quotaWaitAttempts: 0,
    });

    this.logEvent(
      jobId,
      'success',
      'VOICE_CHANGE_AUTHORIZED',
      mode === 'restart_single_voice'
        ? `Usuário autorizou reinício em voz única no motor ${target.name} (voz ${chosenVoice.name}).`
        : `Usuário autorizou alteração para ${target.name} (voz ${chosenVoice.name}), preservando ${job.completedSegments} segmento(s) concluído(s) e retomando apenas os pendentes.`
    );

    this.enqueue(jobId);
    return store.getJob(jobId)!;
  }

  async reassembleOnly(jobId: string): Promise<JobRecord | null> {
    const job = store.getJob(jobId);
    if (!job) return null;
    this.logEvent(
      jobId,
      'info',
      'REASSEMBLY_REQUESTED',
      'Tentando nova montagem do arquivo MP3 único sem re-sintetizar segmentos já validados.'
    );
    await this.runAssemblyStage(jobId);
    return store.getJob(jobId);
  }

  /**
   * Regenerates ONLY a single segment bypassing the segment cache, without
   * re-synthesizing or modifying any other segment of the audiobook.
   * Removes assembly_checkpoint.json so a subsequent reassemble rebuilds the MP3 cleanly.
   */
  async regenerateSingleSegment(
    jobId: string,
    segmentIndex: number
  ): Promise<{ segment: SegmentRecord; job: JobRecord; durationSec: number }> {
    const job = store.getJob(jobId);
    if (!job) {
      throw new Error('Trabalho não encontrado.');
    }
    if (this.activeJobIds.has(jobId)) {
      throw new Error('Aguarde a pausa ou conclusão da geração ativa antes de regenerar um segmento individual.');
    }
    const target = store.listSegments(jobId).find((s) => s.segmentIndex === segmentIndex);
    if (!target) {
      throw new Error(`Segmento #${segmentIndex + 1} não encontrado neste trabalho.`);
    }

    const provider = this.providerRegistry[job.providerId];
    if (!provider) {
      throw new Error(`Provedor TTS "${job.providerId}" indisponível para regeneração.`);
    }

    const jobDir = getJobDir(jobId);
    const segmentsDir = path.join(jobDir, 'segments');
    fs.mkdirSync(segmentsDir, { recursive: true });

    // Remove previous audio file for ONLY this segment
    if (target.audioPath && fs.existsSync(target.audioPath)) {
      try {
        fs.unlinkSync(target.audioPath);
      } catch {
        // ignore
      }
    }

    // Invalidate assembly checkpoint & playback index so reassemble rebuilds final MP3 cleanly
    invalidatePlaybackIndex(jobId);
    clearPlaybackCacheForJob(jobId);
    const checkpointPath = path.join(jobDir, 'assembly_checkpoint.json');
    if (fs.existsSync(checkpointPath)) {
      try {
        fs.unlinkSync(checkpointPath);
      } catch {
        // ignore
      }
    }

    const nextAttempts = (target.attempts || 0) + 1;
    store.updateSegment(target.id, {
      status: 'processing',
      verified: false,
      lastError: null,
      lastErrorCode: null,
      attempts: nextAttempts,
    });

    const res = await this.trySaveValidatedSegment(
      job,
      target,
      provider,
      job.providerId,
      segmentsDir,
      nextAttempts,
      undefined,
      true
    );

    if (!res.ok) {
      store.updateSegment(target.id, {
        status: 'failed',
        lastError: res.error.message,
        lastErrorCode: res.error.category,
      });
      store.refreshJobCounts(jobId);
      throw new Error(`Falha ao regenerar segmento #${segmentIndex + 1}: ${res.error.message}`);
    }

    store.refreshJobCounts(jobId);
    this.logEvent(
      jobId,
      'info',
      'SEGMENT_REGENERATED',
      `Segmento #${segmentIndex + 1} regenerado individualmente com sucesso (${res.durationSec.toFixed(2)}s, cache ignorado).`
    );

    const updatedSegment = store.listSegments(jobId).find((s) => s.segmentIndex === segmentIndex)!;
    const updatedJob = store.getJob(jobId)!;
    return { segment: updatedSegment, job: updatedJob, durationSec: res.durationSec };
  }

  private async evaluateDifferentVoiceCandidate(
    job: JobRecord,
    exhaustedSet: Set<string>
  ): Promise<PendingFallbackCandidate | null> {
    const providers = await this.getProvidersMetadata();
    return findDifferentVoiceFallbackCandidate({
      currentProviderId: job.providerId,
      currentVoiceId: job.voiceId,
      currentVoiceName: job.voiceName,
      language: job.bookLanguage || 'pt-BR',
      completedSegments: job.completedSegments,
      providers,
      exhaustedProviderIds: exhaustedSet,
      providerRegistry: this.providerRegistry,
    });
  }

  async recoverInterruptedJobs(): Promise<void> {
    const allJobs = store.listJobs();
    const nowMs = Date.now();
    for (const job of allJobs) {
      try {
        const lockExpiresMs = job.lockExpiresAt ? new Date(job.lockExpiresAt).getTime() : 0;
        const hasExpiredAbandonedLock = Boolean(job.lockOwner && lockExpiresMs <= nowMs);

        if (
          job.status === 'processing' ||
          job.status === 'assembling' ||
          job.status === 'queued' ||
          (hasExpiredAbandonedLock && job.status !== 'completed' && job.status !== 'cancelled')
        ) {
          store.resetStuckSegments(job.id);
          // Clear expired stale lease so recovery can reclaim cleanly without duplicating work
          if (job.lockOwner && lockExpiresMs <= nowMs) {
            store.releaseJobLease(job.id, job.lockOwner);
          }
          const report = await verifyJobRecoveryIntegrity(job.id);
          this.logEvent(
            job.id,
            'warn',
            'SERVER_RECOVERY',
            `Servidor reiniciado durante a produção. ${report.verifiedCount} fragmento(s) íntegro(s) preservado(s)${
              report.reQueuedCount > 0 ? `, ${report.reQueuedCount} pendente(s)/corrompido(s) re-enfileirado(s)` : ''
            }.${
              report.recoveredFromBackup ? ' Checkpoint restaurado da cópia de segurança.' : ''
            } Retomando do fragmento ${(report.firstPendingSegmentIndex ?? 0) + 1}.`
          );
          await this.resumeJob(job.id);
        } else if (job.status === 'paused_ffmpeg') {
          const ffDiag = await getFfmpegDiagnostics(false);
          if (ffDiag.found) {
            this.logEvent(
              job.id,
              'success',
              'FFMPEG_RECOVERED_ON_STARTUP',
              `FFmpeg localizado na inicialização (${ffDiag.executablePath}). Retomando conversão final com os fragmentos WAV preservados.`
            );
            await this.resumeJob(job.id);
          } else {
            this.logEvent(
              job.id,
              'warn',
              'FFMPEG_STILL_MISSING',
              'Produção aguardando FFmpeg para conversão final. Todos os fragmentos WAV e o checkpoint permanecem preservados.'
            );
          }
        } else if (job.status === 'paused_quota') {
          if (!job.pendingFallback) {
            const candidate = await this.evaluateDifferentVoiceCandidate(
              job,
              this.getExhaustedProviderIds()
            );
            if (candidate) {
              store.updateJobStatus(job.id, { pendingFallback: candidate });
            }
          }
          const nextMs = job.nextQuotaCheckAt
            ? Math.max(1000, new Date(job.nextQuotaCheckAt).getTime() - Date.now())
            : this.getNextQuotaDelayMs(job.quotaWaitAttempts);
          this.logEvent(
            job.id,
            'info',
            'QUOTA_WAIT_RECOVERED',
            `Servidor reiniciado enquanto o trabalho aguardava renovação de cota. Próxima verificação automática agendada.`
          );
          this.scheduleQuotaCheck(job.id, nextMs);
        }
      } catch (err) {
        console.error('[VozDeEpona][JobRunner] Recover interrupted job failed:', {
          jobId: job.id,
          error: (err as Error)?.message,
        });
      }
    }
  }

  private async drainQueue(): Promise<void> {
    if (this.isDraining) return;
    this.isDraining = true;
    try {
      while (this.queue.length > 0) {
        const hw = getHardwareRuntimeProfile();
        const maxSlots = Math.max(1, hw.maxConcurrentJobs);
        if (this.activeJobIds.size >= maxSlots) {
          await sleep(150);
          continue;
        }
        const jobId = this.queue.shift()!;
        const task = this.processJob(jobId).catch((err) => {
          console.error('[VozDeEpona][JobRunner] Unhandled job error:', {
            jobId,
            error: (err as Error)?.message,
          });
          if (store.getJob(jobId)) {
            store.updateJobStatus(jobId, {
              status: 'paused_error',
              errorCode: 'INTERNAL_WORKER_ERROR',
              errorMessage: `Erro interno ao processar segmento: ${(err as Error)?.message || 'erro desconhecido'}.`,
            });
          }
        });
        if (maxSlots <= 1) {
          await task;
        } else {
          // Small yield so activeJobIds updates before evaluating next slot
          await sleep(25);
        }
      }
    } finally {
      this.isDraining = false;
    }
  }

  async processJob(jobId: string): Promise<void> {
    const initialJob = store.getJob(jobId);
    if (!initialJob) return;
    if (
      initialJob.status === 'paused_user' ||
      initialJob.status === 'paused_quota' ||
      initialJob.status === 'cancelled' ||
      initialJob.status === 'completed'
    ) {
      return;
    }

    const leaseOwnerId = `worker_${process.pid}_${crypto.randomUUID().slice(0, 8)}`;
    const LEASE_TTL_MS = 45_000;
    if (!store.acquireJobLease(jobId, leaseOwnerId, LEASE_TTL_MS)) {
      this.logEvent(
        jobId,
        'info',
        'DUPLICATE_RUN_BLOCKED',
        'Execução duplicada evitada: outro processo ativo já detém o bloqueio desta produção.'
      );
      return;
    }

    const heartbeatTimer = setInterval(() => {
      try {
        store.renewJobLease(jobId, leaseOwnerId, LEASE_TTL_MS);
      } catch {
        // ignore transient DB busy during heartbeat
      }
    }, 10_000);
    if (typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref();
    }

    const controller = new AbortController();
    this.activeJobIds.add(jobId);
    this.abortControllers.set(jobId, controller);

    try {
      if (!this.providerRegistry[initialJob.providerId]) {
        store.updateJobStatus(jobId, {
          status: 'paused_error',
          errorCode: 'AUTH_OR_CONFIG',
          errorMessage: `Provedor de voz desconhecido: ${initialJob.providerId}`,
        });
        this.logEvent(
          jobId,
          'error',
          'PROVIDER_MISSING',
          `Provedor desconhecido: ${initialJob.providerId}`
        );
        return;
      }

      const alreadyAllDone =
        initialJob.totalSegments > 0 && initialJob.completedSegments >= initialJob.totalSegments;
      store.updateJobStatus(jobId, {
        status: 'processing',
        errorCode: null,
        errorMessage: null,
        pendingFallback: null,
        quotaPausedSince: null,
        nextQuotaCheckAt: null,
        quotaWaitAttempts: 0,
        stageStates: computeDefaultStageStates(initialJob, {
          import: 'done',
          textPreparation: 'done',
          narration: alreadyAllDone ? 'done' : 'in_progress',
          wavRecording: alreadyAllDone ? 'done' : 'in_progress',
        }),
      });
      this.logEvent(
        jobId,
        'info',
        'JOB_STARTED',
        alreadyAllDone
          ? `Fragmentos WAV já concluídos (${initialJob.completedSegments}/${initialJob.totalSegments}); avançando para montagem final.`
          : `Iniciando síntese via ${initialJob.providerId} (${initialJob.completedSegments}/${initialJob.totalSegments} segmentos já validados).`
      );

      const jobDir = getJobDir(jobId);
      const segmentsDir = path.join(jobDir, 'segments');
      let cachedProviders: TtsProviderInfo[] | null = null;
      let cachedHwLoop = getHardwareRuntimeProfile(jobDir);
      let cachedStorageCfg = getStorageSettings();
      let cachedStorageExternalReady = getStorageStatusReport({ skipProbe: true }).externalReady;
      let loopIterCount = 0;
      let segmentsSinceLastCommit = 0;
      if (!this.jobMetrics.has(jobId)) {
        this.jobMetrics.set(jobId, {
          startedAtMs: Date.now(),
          segmentsProcessed: 0,
          audioSecProduced: 0,
          cacheHits: 0,
          cacheMisses: 0,
        });
      }

      const inFlightSegmentIds = new Set<string>();
      const checkDiskIfDue = (currentJob: JobRecord, refSegIndex: number): boolean => {
        if (loopIterCount === 0 || loopIterCount % 8 === 0) {
          cachedHwLoop = getHardwareRuntimeProfile(jobDir);
          const spaceCheck = checkDiskSpaceForBatch(jobDir, 8 * 1024 * 1024);
          if (!spaceCheck.ok) {
            store.updateJobStatus(jobId, {
              status: 'paused_error',
              errorCode: 'DISK_SPACE_LOW',
              errorMessage:
                spaceCheck.message ||
                'Espaço em disco insuficiente. Progresso preservado no último checkpoint.',
            });
            try {
              saveProductionCheckpoint(jobId, { currentSegmentIndex: refSegIndex });
            } catch {
              // non-blocking
            }
            this.logEvent(
              jobId,
              'error',
              'DISK_SPACE_LOW',
              spaceCheck.message || 'Espaço em disco insuficiente para próximo segmento.'
            );
            return false;
          }
        }
        loopIterCount++;
        void currentJob;
        return true;
      };

      const maybeProgressiveCommit = async (currentJob: JobRecord): Promise<boolean> => {
        segmentsSinceLastCommit++;
        const hwLoop = cachedHwLoop;
        const useProgressiveCommit =
          currentJob.totalSegments > hwLoop.mp3BatchSize * 2 ||
          (cachedStorageExternalReady && currentJob.totalSegments >= hwLoop.mp3BatchSize);
        if (!useProgressiveCommit || segmentsSinceLastCommit < hwLoop.mp3BatchSize) {
          return true;
        }
        segmentsSinceLastCommit = 0;
        cachedStorageCfg = getStorageSettings();
        cachedStorageExternalReady = getStorageStatusReport({ skipProbe: true }).externalReady;
        try {
          const commitResult = await commitContiguousSegmentsBatch({
            jobId,
            batchSize: hwLoop.mp3BatchSize,
            pruneCommittedWavs: cachedStorageCfg.autoPruneCommittedSegments,
          });
          if (commitResult.batchesCommittedNow > 0) {
            const freedMb = (commitResult.freedWavBytes / 1024 ** 2).toFixed(1);
            this.logEvent(
              jobId,
              'info',
              'PROGRESSIVE_BATCH_COMMITTED',
              `Lote progressivo gravado (${commitResult.manifest?.committedSegments ?? 0}/${currentJob.totalSegments} seg. no manifesto${commitResult.prunedFilesCount > 0 ? `, ${commitResult.prunedFilesCount} WAV(s) liberados / ${freedMb} MB` : ''}).`
            );
            this.emitUpdate(jobId);
          }
        } catch (commitErr) {
          if (commitErr instanceof DiskSpaceLowError) {
            store.updateJobStatus(jobId, {
              status: 'paused_error',
              errorCode: 'DISK_SPACE_LOW',
              errorMessage: commitErr.message,
            });
            try {
              saveProductionCheckpoint(jobId);
            } catch {
              // non-blocking
            }
            this.logEvent(jobId, 'error', 'DISK_SPACE_LOW', commitErr.message);
            return false;
          }
          if (isFfmpegEnoentError(commitErr)) {
            this.logEvent(
              jobId,
              'warn',
              'PROGRESSIVE_BATCH_DEFERRED_FFMPEG',
              'FFmpeg indisponível durante o lote progressivo; mantendo gravação de fragmentos WAV intacta para conversão posterior.'
            );
          } else {
            this.logEvent(
              jobId,
              'warn',
              'PROGRESSIVE_BATCH_DEFERRED',
              `Lote progressivo adiado (${(commitErr as Error).message}); segmentos permanecem salvos para montagem posterior.`
            );
          }
        }
        return true;
      };

      let fatalStop = false;
      let commitInFlight = false;
      const runSingleWorkerLoop = async (): Promise<void> => {
        while (!controller.signal.aborted && !fatalStop) {
          const currentJob = store.getJob(jobId);
          if (!currentJob || currentJob.status === 'paused_user' || currentJob.status === 'cancelled') {
            fatalStop = true;
            return;
          }

          const provider = this.providerRegistry[currentJob.providerId];
          if (!provider) {
            fatalStop = true;
            return;
          }

          // Atomically claim the next pending segment not already being processed by another worker
          const nextSeg = store.getNextPendingSegmentExcluding(jobId, inFlightSegmentIds);
          if (!nextSeg) return;
          inFlightSegmentIds.add(nextSeg.id);

          try {
            // Guard: if a valid audio file already exists on disk for this segment, verify & skip!
            if (nextSeg.audioPath && fs.existsSync(nextSeg.audioPath)) {
              const check = await validateSegmentAudioFile(nextSeg.audioPath, nextSeg.wordCount);
              if (check.valid) {
                store.updateSegment(nextSeg.id, {
                  status: 'completed',
                  verified: true,
                  durationSec: check.durationSec,
                  sizeBytes: check.sizeBytes,
                  rmsLevel: check.rmsLevel,
                  lastError: null,
                  lastErrorCode: null,
                });
                store.refreshJobCounts(jobId);
                this.emitUpdate(jobId);
                continue;
              }
            }

            if (!checkDiskIfDue(currentJob, nextSeg.segmentIndex)) {
              fatalStop = true;
              return;
            }

            const success = await this.processSingleSegment(
              currentJob,
              nextSeg,
              provider,
              segmentsDir,
              controller.signal
            );

            if (!success) {
              fatalStop = true;
              return;
            }

            if (!commitInFlight) {
              commitInFlight = true;
              try {
                const commitOk = await maybeProgressiveCommit(currentJob);
                if (!commitOk) {
                  fatalStop = true;
                  return;
                }
              } finally {
                commitInFlight = false;
              }
            } else {
              segmentsSinceLastCommit++;
            }

            // Only pace if there are remaining pending segments
            if (!store.getNextPendingSegmentExcluding(jobId, inFlightSegmentIds)) return;

            let effectivePacingMs = this.pacingMsOverride;
            if (effectivePacingMs === undefined) {
              const updatedJob = store.getJob(jobId) ?? currentJob;
              if (!cachedProviders) {
                cachedProviders = await this.getProvidersMetadata();
              }
              const meta = cachedProviders.find((p) => p.id === updatedJob.providerId);
              effectivePacingMs =
                meta?.recommendedPacingMs ??
                getRecommendedPacingMs(meta?.engineType ?? 'gemini_cloud');
            }

            const isLocalOffline = (store.getJob(jobId) ?? currentJob).providerId === 'piper-local-tts';
            const baseDelayMs = isLocalOffline
              ? Math.max(0, effectivePacingMs)
              : effectivePacingMs > 0
                ? effectivePacingMs
                : 15;
            const loopDelayMs = Math.max(baseDelayMs, cachedHwLoop.backpressureDelayMs);

            if (loopDelayMs > 0) {
              try {
                await sleep(loopDelayMs, controller.signal);
              } catch {
                return;
              }
            }
          } finally {
            inFlightSegmentIds.delete(nextSeg.id);
          }
        }
      };

      const isLocalPiper = initialJob.providerId === 'piper-local-tts';
      const workerCount = isLocalPiper ? getEffectiveAdaptiveWorkerCount(true) : 1;
      if (workerCount > 1) {
        this.logEvent(
          jobId,
          'info',
          'PARALLEL_WORKERS_ACTIVE',
          `Modo Ultra Performance: ${workerCount} trabalhadores Piper persistentes ativos em paralelo (sem duplicação de segmentos).`
        );
        await Promise.all(Array.from({ length: workerCount }, () => runSingleWorkerLoop()));
      } else {
        await runSingleWorkerLoop();
      }

      if (fatalStop || controller.signal.aborted) return;

      if (controller.signal.aborted) return;

      const allSegments = store.listSegments(jobId);
      const incomplete = allSegments.filter((s) => s.status !== 'completed' || !s.verified);
      if (incomplete.length > 0) {
        store.updateJobStatus(jobId, {
          status: 'paused_error',
          errorCode: 'INCOMPLETE_SEGMENTS',
          errorMessage: `${incomplete.length} segmento(s) ainda incompleto(s). Retome para concluir antes de montar o MP3.`,
        });
        this.logEvent(
          jobId,
          'warn',
          'INCOMPLETE_SEGMENTS',
          `Montagem bloqueada: ${incomplete.length} segmento(s) não validado(s).`
        );
        return;
      }

      await this.runAssemblyStage(jobId);
    } finally {
      clearInterval(heartbeatTimer);
      try {
        store.releaseJobLease(jobId, leaseOwnerId);
      } catch {
        // ignore
      }
      this.activeJobIds.delete(jobId);
      this.abortControllers.delete(jobId);
      this.jobPronHashCache.delete(jobId);
    }
  }

  private async trySaveValidatedSegment(
    job: JobRecord,
    segment: SegmentRecord,
    provider: TtsProviderAdapter,
    providerIdToUse: string,
    segmentsDir: string,
    totalAttempts: number,
    signal?: AbortSignal,
    bypassCache = false
  ): Promise<{ ok: true; durationSec: number } | { ok: false; error: TtsPipelineError }> {
    try {
      const directionConfig = job.directionConfig;
      const useDirection = Boolean(
        directionConfig &&
          directionConfig.actingMode !== 'off' &&
          directionConfig.userMode !== 'simples'
      );

      let result: { audioBuffer: Buffer; extension: 'wav' | 'mp3'; sampleRate: number } | null =
        null;
      let directionLogNote: string | null = null;
      let resolvedProviders: TtsProviderInfo[] | null = null;
      let cacheHit = false;

      // Rolling lightweight context from previous segment (zero full-book RAM loading)
      const prevCtx = store.getPreviousSegmentContext(job.id, segment.segmentIndex);
      const metricsEntry = this.jobMetrics.get(job.id);
      if (metricsEntry && prevCtx) {
        metricsEntry.lastContext = {
          chapterTitle: prevCtx.chapterTitle,
          tailText: prevCtx.tailText,
          rmsLevel: prevCtx.rmsLevel,
        };
      }

      // Cache deterministic pronunciation hash per job run (avoids querying SQLite on every segment)
      let pronHash = this.jobPronHashCache.get(job.id);
      if (pronHash === undefined) {
        const pronunciationsForCache = store.listBookPronunciations(job.bookId);
        pronHash =
          pronunciationsForCache.length > 0
            ? crypto
                .createHash('sha256')
                .update(
                  pronunciationsForCache
                    .map((p) => `${p.term}=${p.phoneticHint}:${p.caseSensitive ? 1 : 0}`)
                    .join('|')
                )
                .digest('hex')
                .slice(0, 16)
            : '';
        this.jobPronHashCache.set(job.id, pronHash);
      }
      const dirHash =
        useDirection && directionConfig ? computeSettingsHash(directionConfig) : '';
      const segSynthStartMs = Date.now();
      const cacheKey = buildSegmentCacheKey({
        providerId: providerIdToUse,
        voiceId: job.voiceId,
        narrationSpeed: job.narrationSpeed ?? 1.0,
        language: job.bookLanguage || 'pt-BR',
        narrationStyle: job.narrationStyle,
        textHash: segment.textHash,
        directionSettingsHash: dirHash,
        pronunciationHash: pronHash,
        masteringPreset: job.masteringPreset ?? 'standard',
      });

      let materializedExt: 'wav' | 'mp3' = 'wav';
      let materializedSampleRate = 22050;
      let alreadyWrittenToSegPath = false;
      let expectedBufferBytes: number | null = null;

      const cachedFileHit =
        !bypassCache && providerIdToUse === 'piper-local-tts'
          ? await lookupSegmentCacheFile(cacheKey, segment.wordCount)
          : null;

      if (cachedFileHit) {
        materializedExt = cachedFileHit.extension;
        materializedSampleRate = cachedFileHit.sampleRate;
        const targetSegPath = path.join(
          segmentsDir,
          `seg_${String(segment.segmentIndex).padStart(5, '0')}.${cachedFileHit.extension}`
        );
        const linkT0 = performance.now();
        materializeCachedSegmentToPath(cachedFileHit.filePath, targetSegPath);
        recordPipelineStageTiming('fragment_write', performance.now() - linkT0);
        alreadyWrittenToSegPath = true;
        cacheHit = true;
        directionLogNote = 'cache inteligente (zero-copy) reutilizado';
        if (metricsEntry) metricsEntry.cacheHits++;

        if (useDirection && directionConfig && !store.getBookDirectionPlan(job.bookId)) {
          const book = store.getBook(job.bookId);
          if (book && fs.existsSync(book.fullTextPath)) {
            resolvedProviders = await this.getProvidersMetadata();
            const providerInfo = resolvedProviders.find((p) => p.id === providerIdToUse);
            const fullText = fs.readFileSync(book.fullTextPath, 'utf8');
            const plan = await analyzeBookNarrativeDirection({
              book,
              fullText,
              settings: directionConfig,
              availableVoiceIds: providerInfo?.voices.map((v) => v.id) ?? [job.voiceId],
              defaultVoiceId: job.voiceId,
            });
            store.saveBookDirectionPlan(plan);
          }
        }
      } else {
        if (metricsEntry) metricsEntry.cacheMisses++;
      }

      if (!cacheHit && useDirection && directionConfig) {
        resolvedProviders = await this.getProvidersMetadata();
        const providerInfo = resolvedProviders.find((p) => p.id === providerIdToUse);
        const book = store.getBook(job.bookId);

        if (providerInfo && book) {
          let plan = store.getBookDirectionPlan(job.bookId);
          if ((!plan || plan.textHash !== book.textHash) && fs.existsSync(book.fullTextPath)) {
            const fullText = fs.readFileSync(book.fullTextPath, 'utf8');
            plan = await analyzeBookNarrativeDirection({
              book,
              fullText,
              settings: directionConfig,
              availableVoiceIds: providerInfo.voices.map((v) => v.id),
              defaultVoiceId: job.voiceId,
            });
            store.saveBookDirectionPlan(plan);
          } else if (plan && plan.settingsHash !== computeSettingsHash(directionConfig)) {
            plan = recalculatePlanProsody(plan, directionConfig);
            store.saveBookDirectionPlan(plan);
          }

          const pronunciations = store.listBookPronunciations(job.bookId);
          const jobCharacters = store.listJobCharacters(job.id);
          const directed = await synthesizeDirectedSegment({
            segment,
            provider,
            providerInfo,
            defaultVoiceId: job.voiceId,
            baseNarrationStyle: job.narrationStyle,
            narrationSpeed: job.narrationSpeed ?? 1.0,
            language: job.bookLanguage || 'pt-BR',
            directionSettings: directionConfig,
            plan,
            pronunciations,
            jobCharacters,
            masteringPreset: job.masteringPreset ?? null,
            signal,
          });

          result = {
            audioBuffer: directed.audioBuffer,
            extension: directed.extension,
            sampleRate: directed.sampleRate,
          };
          materializedExt = directed.extension;
          materializedSampleRate = directed.sampleRate;
          expectedBufferBytes = directed.audioBuffer.length;
          directionLogNote = directed.appliedSummary;
          if (directed.updatedMemory) {
            store.updateBookDirectionMemory(job.bookId, directed.updatedMemory);
          }
        } else if (providerIdToUse === 'piper-local-tts') {
          const directSegPath = path.join(
            segmentsDir,
            `seg_${String(segment.segmentIndex).padStart(5, '0')}.wav`
          );
          const directRes = await synthesizeWithPiperToFile(
            {
              providerId: providerIdToUse,
              voiceId: job.voiceId,
              narrationStyle: job.narrationStyle,
              text: segment.textContent,
              segmentIndex: segment.segmentIndex,
              chapterTitle: segment.chapterTitle,
              language: job.bookLanguage || 'pt-BR',
            },
            directSegPath,
            signal
          );
          materializedExt = 'wav';
          materializedSampleRate = directRes.sampleRate;
          alreadyWrittenToSegPath = true;
          if (directRes.reusedModel) {
            directionLogNote = `worker persistente (${directRes.workerId})`;
          }
        } else {
          result = await provider.synthesize(
            {
              providerId: providerIdToUse,
              voiceId: job.voiceId,
              narrationStyle: job.narrationStyle,
              text: segment.textContent,
              segmentIndex: segment.segmentIndex,
              chapterTitle: segment.chapterTitle,
              language: job.bookLanguage || 'pt-BR',
            },
            signal
          );
          materializedExt = result.extension;
          materializedSampleRate = result.sampleRate;
          expectedBufferBytes = result.audioBuffer.length;
        }
      } else if (!alreadyWrittenToSegPath && !result) {
        if (providerIdToUse === 'piper-local-tts') {
          const directSegPath = path.join(
            segmentsDir,
            `seg_${String(segment.segmentIndex).padStart(5, '0')}.wav`
          );
          const directRes = await synthesizeWithPiperToFile(
            {
              providerId: providerIdToUse,
              voiceId: job.voiceId,
              narrationStyle: job.narrationStyle,
              text: segment.textContent,
              segmentIndex: segment.segmentIndex,
              chapterTitle: segment.chapterTitle,
              language: job.bookLanguage || 'pt-BR',
            },
            directSegPath,
            signal
          );
          materializedExt = 'wav';
          materializedSampleRate = directRes.sampleRate;
          alreadyWrittenToSegPath = true;
          if (directRes.reusedModel) {
            directionLogNote = `worker persistente (${directRes.workerId})`;
          }
        } else {
          result = await provider.synthesize(
            {
              providerId: providerIdToUse,
              voiceId: job.voiceId,
              narrationStyle: job.narrationStyle,
              text: segment.textContent,
              segmentIndex: segment.segmentIndex,
              chapterTitle: segment.chapterTitle,
              language: job.bookLanguage || 'pt-BR',
            },
            signal
          );
          materializedExt = result.extension;
          materializedSampleRate = result.sampleRate;
          expectedBufferBytes = result.audioBuffer.length;
        }
      }

      if (!alreadyWrittenToSegPath && !result) {
        return {
          ok: false,
          error: new TtsPipelineError({
            category: 'PROVIDER_ERROR',
            message: `Nenhum áudio produzido para o segmento ${segment.segmentIndex + 1}.`,
            retryable: true,
          }),
        };
      }

      const segFileName = `seg_${String(segment.segmentIndex).padStart(5, '0')}.${materializedExt}`;
      const segFilePath = path.join(segmentsDir, segFileName);

      // Save (when buffered) + read-back verification + audio validation + SHA-256 checksum with automatic retries
      const MAX_SAVE_ATTEMPTS = 2;
      let validation: Awaited<ReturnType<typeof validateSegmentAudioFile>> | null = null;
      let audioSha256: string | null = null;
      let lastSaveError: unknown = null;
      const writeValT0 = performance.now();

      for (let saveAttempt = 1; saveAttempt <= MAX_SAVE_ATTEMPTS; saveAttempt++) {
        try {
          if (!alreadyWrittenToSegPath && result) {
            writeFileAtomic(segFilePath, result.audioBuffer);
          }
          if (!fs.existsSync(segFilePath)) {
            throw new Error('Arquivo do fragmento não confirmado após gravação atômica.');
          }
          const stat = fs.statSync(segFilePath);
          if (
            stat.size <= 44 ||
            (expectedBufferBytes !== null && stat.size !== expectedBufferBytes)
          ) {
            throw new Error(
              `Tamanho gravado inconsistente (${stat.size} B${expectedBufferBytes !== null ? ` vs esperado ${expectedBufferBytes} B` : ''}).`
            );
          }
          const check = await validateSegmentAudioFile(segFilePath, segment.wordCount);
          if (!check.valid) {
            validation = check;
            break;
          }
          audioSha256 = computeFileSha256(segFilePath);
          validation = check;
          lastSaveError = null;
          break;
        } catch (ioErr) {
          lastSaveError = ioErr;
          if (saveAttempt < MAX_SAVE_ATTEMPTS) {
            await sleep(150);
          }
        }
      }
      recordPipelineStageTiming('fragment_write', performance.now() - writeValT0);

      if (lastSaveError || !validation || !audioSha256) {
        if (lastSaveError) {
          store.updateSegment(segment.id, {
            status: 'pending',
            verified: false,
            integrityState: 'save_failed',
            lastError: `Falha ao confirmar salvamento do fragmento: ${(lastSaveError as Error).message}`,
            lastErrorCode: 'SAVE_FAILED',
          });
          return { ok: false, error: classifyTtsError(lastSaveError) };
        }
        try {
          if (fs.existsSync(segFilePath)) fs.unlinkSync(segFilePath);
        } catch {
          // ignore
        }
        store.updateSegment(segment.id, {
          status: 'pending',
          verified: false,
          integrityState: 'corrupt',
          lastError:
            validation?.reasonMessage ||
            `Áudio do segmento ${segment.segmentIndex + 1} falhou na validação de integridade.`,
          lastErrorCode: 'AUDIO_TRUNCATED',
        });
        return {
          ok: false,
          error: new TtsPipelineError({
            category: 'AUDIO_TRUNCATED',
            message:
              validation?.reasonMessage ||
              `Áudio do segmento ${segment.segmentIndex + 1} falhou na validação de integridade.`,
            retryable: true,
          }),
        };
      }

      // Atomic DB commit: NEVER mark fragment completed until file + validation + checksum succeed
      const savedAtIso = new Date().toISOString();
      store.saveSegmentConfirmed(job.id, segment.id, segment.segmentIndex, {
        attempts: totalAttempts,
        audioPath: segFilePath,
        durationSec: validation.durationSec,
        sizeBytes: validation.sizeBytes,
        rmsLevel: validation.rmsLevel,
        audioSha256,
        savedAt: savedAtIso,
      });

      // Immediately update atomic production checkpoint (rotates previous valid copy to .bak.json)
      try {
        saveProductionCheckpoint(job.id, {
          currentSegmentIndex: segment.segmentIndex + 1 < job.totalSegments ? segment.segmentIndex + 1 : segment.segmentIndex,
        });
      } catch {
        // DB commit already succeeded; checkpoint mirror retry happens on next fragment/state transition
      }

      // Update rolling throughput metrics & persist real engine RTF telemetry
      const segSynthElapsedMs = Date.now() - segSynthStartMs;
      if (metricsEntry) {
        metricsEntry.segmentsProcessed++;
        metricsEntry.audioSecProduced += validation.durationSec;
      }
      recordEngineSegmentMetric({
        providerId: providerIdToUse,
        audioSec: validation.durationSec,
        synthMs: segSynthElapsedMs,
        cacheHit,
      });
      if (!cacheHit && providerIdToUse === 'piper-local-tts') {
        storeSegmentCacheEntry({
          cacheKey,
          providerId: providerIdToUse,
          voiceId: job.voiceId,
          extension: materializedExt,
          sourceFilePath: segFilePath,
          sizeBytes: validation.sizeBytes,
          durationSec: validation.durationSec,
          rmsLevel: validation.rmsLevel,
          sampleRate: materializedSampleRate,
        });
      }

      const refreshedCounts = store.getJob(job.id);
      const completedCount = refreshedCounts?.completedSegments ?? segment.segmentIndex + 1;
      const shouldUpdateNaturalness =
        useDirection &&
        (job.totalSegments <= 20 ||
          completedCount % 15 === 0 ||
          completedCount >= job.totalSegments);

      if (shouldUpdateNaturalness) {
        try {
          const allSegs = store.listSegments(job.id);
          const plan = store.getBookDirectionPlan(job.bookId);
          const pronunciations = store.listBookPronunciations(job.bookId);
          const providersList = resolvedProviders ?? (await this.getProvidersMetadata());
          const pInfo = providersList.find((p) => p.id === providerIdToUse);
          const caps = getEngineDirectionCapabilities({
            providerId: providerIdToUse,
            providerName: pInfo?.name,
            engineType: pInfo?.engineType ?? 'piper_local',
            voiceId: job.voiceId,
          });
          const report = evaluateNaturalnessReport({
            plan,
            segments: allSegs,
            pronunciations,
            capabilities: caps,
          });
          store.saveJobNaturalnessReport(job.id, report);
        } catch {
          // Naturalness telemetry update never blocks audio completion
        }
      }

      this.logEvent(
        job.id,
        'success',
        'SEGMENT_COMPLETED',
        directionLogNote
          ? `Segmento ${segment.segmentIndex + 1}/${job.totalSegments} validado (${validation.durationSec.toFixed(1)}s) via ${providerIdToUse} · ${directionLogNote}.`
          : `Segmento ${segment.segmentIndex + 1}/${job.totalSegments} validado (${validation.durationSec.toFixed(1)}s) via ${providerIdToUse}.`
      );
      return { ok: true, durationSec: validation.durationSec };
    } catch (rawErr) {
      return { ok: false, error: classifyTtsError(rawErr) };
    }
  }

  private async handleQuotaExhausted(
    job: JobRecord,
    segment: SegmentRecord,
    exhaustedError: TtsPipelineError,
    segmentsDir: string,
    signal: AbortSignal
  ): Promise<boolean> {
    const initialDelayMs = exhaustedError.retryAfterMs
      ? Math.max(5_000, Math.min(3_600_000, exhaustedError.retryAfterMs))
      : this.getNextQuotaDelayMs(0, exhaustedError.limitScope);
    this.setProviderExhaustedCooldown(
      job.providerId,
      initialDelayMs,
      exhaustedError.message,
      exhaustedError.limitScope ?? 'unknown'
    );

    store.updateSegment(segment.id, {
      status: 'pending',
      lastError: exhaustedError.message,
      lastErrorCode: 'QUOTA_EXHAUSTED',
      verified: false,
    });
    store.refreshJobCounts(job.id);
    const refreshedJob = store.getJob(job.id) ?? job;

    this.logEvent(
      job.id,
      'warn',
      'QUOTA_EXHAUSTED',
      `Cota esgotada no provedor ${job.providerId}. Todos os ${refreshedJob.completedSegments} segmento(s) concluídos permanecem salvos.`
    );

    const providers = await this.getProvidersMetadata();
    const bookLanguage = refreshedJob.bookLanguage || 'pt-BR';

    // 1. Check same-voice, language-compatible, authorized FREE fallbacks (preserves voice continuity)
    if (refreshedJob.allowFreeFallback) {
      const authorizedIds = this.getAuthorizedFallbackIds();
      const sameVoiceCandidates = findCompatibleAuthorizedFreeFallbacks({
        currentProviderId: refreshedJob.providerId,
        originalProviderId: refreshedJob.originalProviderId,
        voiceId: refreshedJob.voiceId,
        language: bookLanguage,
        providers,
        authorizedProviderIds: authorizedIds,
        exhaustedProviderIds: this.getExhaustedProviderIds(),
      });

      for (const candidate of sameVoiceCandidates) {
        if (signal.aborted) return false;
        const adapter = this.providerRegistry[candidate.id];
        if (!adapter) continue;

        if (adapter.checkCapability) {
          const cap = await adapter.checkCapability({
            language: bookLanguage,
            voiceId: refreshedJob.voiceId,
          });
          if (!cap.ok) {
            this.logEvent(
              job.id,
              'warn',
              'FALLBACK_CAPABILITY_FAILED',
              `Alternativa ${candidate.name} ignorada: ${cap.reason}`
            );
            continue;
          }
        }

        this.logEvent(
          job.id,
          'info',
          'FALLBACK_CHECK',
          `Testando provedor gratuito autorizado com a mesma voz (${refreshedJob.voiceName}): ${candidate.name}.`
        );

        const attemptRes = await this.trySaveValidatedSegment(
          refreshedJob,
          segment,
          adapter,
          candidate.id,
          segmentsDir,
          segment.attempts + 1,
          signal
        );

        if (attemptRes.ok) {
          store.updateJobStatus(job.id, {
            providerId: candidate.id,
            pendingFallback: null,
            status: 'processing',
            errorCode: null,
            errorMessage: null,
            quotaPausedSince: null,
            nextQuotaCheckAt: null,
            quotaWaitAttempts: 0,
          });
          this.logEvent(
            job.id,
            'success',
            'PROVIDER_FALLBACK_SWITCH',
            `Alternado automaticamente para provedor gratuito autorizado (${candidate.name}), mantendo a mesma voz ${refreshedJob.voiceName} e preservando os ${refreshedJob.completedSegments} segmentos anteriores.`
          );
          return true;
        }

        if (attemptRes.error.category === 'QUOTA_EXHAUSTED') {
          this.setProviderExhaustedCooldown(
            candidate.id,
            initialDelayMs,
            attemptRes.error.message,
            attemptRes.error.limitScope ?? 'unknown'
          );
        }
      }
    }

    // 2. When ZERO segments have been generated yet, switching to a ready free/local alternative
    // keeps the entire audiobook 100% single-voiced and prevents stalling at 0/N segments.
    const managerCfg = this.getProviderManagerConfig();
    if (
      refreshedJob.completedSegments === 0 &&
      refreshedJob.allowFreeFallback &&
      managerCfg.allowVoiceChangeWhenEmpty
    ) {
      const zeroSegCandidate = await findZeroSegmentAutoFallback({
        currentProviderId: refreshedJob.providerId,
        language: bookLanguage,
        providers,
        exhaustedProviderIds: this.getExhaustedProviderIds(),
        preferredAlternativeId: managerCfg.alternativeProviderId,
        providerRegistry: this.providerRegistry,
      });

      if (zeroSegCandidate && !signal.aborted) {
        const adapter = this.providerRegistry[zeroSegCandidate.provider.id];
        if (adapter) {
          const adaptedJob: JobRecord = {
            ...refreshedJob,
            providerId: zeroSegCandidate.provider.id,
            voiceId: zeroSegCandidate.voice.id,
            voiceName: zeroSegCandidate.voice.name,
          };

          const attemptRes = await this.trySaveValidatedSegment(
            adaptedJob,
            segment,
            adapter,
            zeroSegCandidate.provider.id,
            segmentsDir,
            segment.attempts + 1,
            signal
          );

          if (attemptRes.ok) {
            store.updateJobStatus(job.id, {
              providerId: zeroSegCandidate.provider.id,
              voiceId: zeroSegCandidate.voice.id,
              voiceName: zeroSegCandidate.voice.name,
              pendingFallback: null,
              status: 'processing',
              errorCode: null,
              errorMessage: null,
              quotaPausedSince: null,
              nextQuotaCheckAt: null,
              quotaWaitAttempts: 0,
            });
            this.logEvent(
              job.id,
              'warn',
              'VOICE_CHANGED_ZERO_SEGMENTS',
              `Cota esgotada em ${refreshedJob.providerId} com 0/${refreshedJob.totalSegments} segmentos gerados. Alternado automaticamente para ${zeroSegCandidate.provider.name} (voz ${zeroSegCandidate.voice.name}, em vez de ${refreshedJob.voiceName}) mantendo voz única em todo o audiolivro.`
            );
            return true;
          }

          if (attemptRes.error.category === 'QUOTA_EXHAUSTED') {
            this.setProviderExhaustedCooldown(
              zeroSegCandidate.provider.id,
              initialDelayMs,
              attemptRes.error.message,
              attemptRes.error.limitScope ?? 'unknown'
            );
          }
        }
      }
    }

    // 3. Check free/quota-independent alternatives when completedSegments > 0 (NEVER silently mix voices mid-book!)
    const pendingCandidate = await findDifferentVoiceFallbackCandidate({
      currentProviderId: refreshedJob.providerId,
      currentVoiceId: refreshedJob.voiceId,
      currentVoiceName: refreshedJob.voiceName,
      language: bookLanguage,
      completedSegments: refreshedJob.completedSegments,
      providers,
      exhaustedProviderIds: this.getExhaustedProviderIds(),
      providerRegistry: this.providerRegistry,
    });

    const nowIso = new Date().toISOString();
    const nextCheckAt = new Date(Date.now() + initialDelayMs).toISOString();

    const honestMessage = pendingCandidate
      ? `Cota esgotada em ${refreshedJob.providerId}. O motor alternativo ${pendingCandidate.providerName} está pronto e livre de cotas para ${bookLanguage}, porém utiliza a voz "${pendingCandidate.voiceName}" (diferente de "${refreshedJob.voiceName}"). Autorize explicitamente a troca de voz para continuar ou aguarde a renovação automática da cota.`
      : `Cota esgotada no provedor ${refreshedJob.providerId} e nenhum motor alternativo gratuito compatível com ${bookLanguage} está disponível no momento. Progresso preservado (${refreshedJob.completedSegments}/${refreshedJob.totalSegments} segmentos). Verificação automática agendada em ${Math.max(1, Math.round(initialDelayMs / 1000))}s.`;

    store.updateJobStatus(job.id, {
      status: 'paused_quota',
      pendingFallback: pendingCandidate,
      errorCode: 'QUOTA_EXHAUSTED',
      errorMessage: honestMessage,
      retryCount: refreshedJob.retryCount + 1,
      quotaPausedSince: refreshedJob.quotaPausedSince ?? nowIso,
      nextQuotaCheckAt: nextCheckAt,
      quotaWaitAttempts: 0,
    });

    this.logEvent(
      job.id,
      'warn',
      pendingCandidate ? 'VOICE_CHANGE_AUTHORIZATION_NEEDED' : 'WAITING_QUOTA_RENEWAL',
      pendingCandidate
        ? `Alternativa disponível (${pendingCandidate.providerName} · voz ${pendingCandidate.voiceName}), aguardando autorização explícita do usuário para preservar continuidade vocal.`
        : `Todos os provedores compatíveis estão indisponíveis no momento. Tarefa pausada aguardando renovação de cota (próxima verificação em ${Math.max(1, Math.round(initialDelayMs / 1000))}s).`
    );

    this.scheduleQuotaCheck(job.id, initialDelayMs);
    try {
      saveProductionCheckpoint(job.id, { currentSegmentIndex: segment.segmentIndex });
    } catch {
      // non-blocking
    }
    return false;
  }

  async runQuotaProbe(jobId: string): Promise<void> {
    if (this.probingJobIds.has(jobId)) return;
    this.probingJobIds.add(jobId);
    const probeController = new AbortController();
    this.probeAbortControllers.set(jobId, probeController);

    try {
      const job = store.getJob(jobId);
      if (!job || job.status !== 'paused_quota') return;
      if (this.activeJobIds.has(jobId)) return;

      const nextSeg = store.getNextPendingSegment(jobId);
      if (!nextSeg) {
        await this.runAssemblyStage(jobId);
        return;
      }

      const attemptNum = job.quotaWaitAttempts + 1;
      const nowIso = new Date().toISOString();
      const bookLanguage = job.bookLanguage || 'pt-BR';

      this.logEvent(
        jobId,
        'info',
        'QUOTA_PROBE_STARTED',
        `Verificação automática #${attemptNum} de disponibilidade de cota iniciada...`
      );

      const jobDir = getJobDir(jobId);
      const segmentsDir = path.join(jobDir, 'segments');

      // Only auto-resume with SAME voice (originalProviderId or same-voice authorized free fallbacks).
      // Different-voice engines stay in pendingFallback awaiting explicit user authorization!
      const candidateIds: string[] = [job.originalProviderId];
      if (job.providerId !== job.originalProviderId) {
        candidateIds.push(job.providerId);
      }

      if (job.allowFreeFallback) {
        const providers = await this.getProvidersMetadata();
        if (probeController.signal.aborted || !store.getJob(jobId)) return;
        const authorizedIds = this.getAuthorizedFallbackIds();
        const extra = findCompatibleAuthorizedFreeFallbacks({
          currentProviderId: job.providerId,
          originalProviderId: job.originalProviderId,
          voiceId: job.voiceId,
          language: bookLanguage,
          providers,
          authorizedProviderIds: authorizedIds,
          exhaustedProviderIds: new Set<string>(),
        });
        for (const p of extra) {
          if (!candidateIds.includes(p.id)) candidateIds.push(p.id);
        }
      }

      for (const pid of candidateIds) {
        if (probeController.signal.aborted || !store.getJob(jobId)) return;
        const adapter = this.providerRegistry[pid];
        if (!adapter) continue;

        const probeRes = await this.trySaveValidatedSegment(
          job,
          nextSeg,
          adapter,
          pid,
          segmentsDir,
          nextSeg.attempts + 1,
          probeController.signal
        );

        if (probeController.signal.aborted || !store.getJob(jobId)) return;

        if (probeRes.ok) {
          this.clearProviderExhaustedCooldown(pid);
          store.updateJobStatus(jobId, {
            providerId: pid,
            pendingFallback: null,
            status: 'queued',
            errorCode: null,
            errorMessage: null,
            quotaPausedSince: null,
            lastQuotaCheckAt: nowIso,
            nextQuotaCheckAt: null,
            quotaWaitAttempts: 0,
          });
          this.logEvent(
            jobId,
            'success',
            'QUOTA_RECOVERED_AUTO_RESUME',
            `Provedor ${pid} voltou a disponibilizar recursos na verificação #${attemptNum}. Retomando produção automaticamente sem repetir segmentos anteriores.`
          );
          this.enqueue(jobId);
          return;
        }

        if (
          probeRes.error.category !== 'QUOTA_EXHAUSTED' &&
          probeRes.error.category !== 'RATE_LIMIT_429'
        ) {
          store.updateSegment(nextSeg.id, {
            status: 'pending',
            lastError: probeRes.error.message,
            lastErrorCode: probeRes.error.category,
            verified: false,
          });
        }
      }

      if (probeController.signal.aborted || !store.getJob(jobId)) return;

      // Refresh different-voice candidate in case user installed/configured Piper while waiting
      const pendingCandidate = await this.evaluateDifferentVoiceCandidate(
        job,
        new Set<string>(candidateIds)
      );

      if (probeController.signal.aborted || !store.getJob(jobId)) return;

      const scopeGuess: QuotaLimitScope =
        job.errorMessage?.toLowerCase().includes('diário') ||
        job.errorMessage?.toLowerCase().includes('rpd')
          ? 'day'
          : 'unknown';
      const nextDelayMs = this.getNextQuotaDelayMs(attemptNum, scopeGuess);
      const nextCheckAt = new Date(Date.now() + nextDelayMs).toISOString();

      store.updateSegment(nextSeg.id, {
        status: 'pending',
        lastError: 'Cota ainda indisponível na verificação automática.',
        lastErrorCode: 'QUOTA_EXHAUSTED',
        verified: false,
      });

      store.updateJobStatus(jobId, {
        status: 'paused_quota',
        pendingFallback: pendingCandidate,
        errorCode: 'QUOTA_EXHAUSTED',
        errorMessage: pendingCandidate
          ? `Cota ainda esgotada em ${job.providerId} (verificação #${attemptNum}). O motor ${pendingCandidate.providerName} está disponível com a voz "${pendingCandidate.voiceName}" aguardando sua autorização explícita, ou aguarde nova checagem em ${Math.max(1, Math.round(nextDelayMs / 1000))}s.`
          : `Aguardando renovação de cota (verificação #${attemptNum} ainda sem disponibilidade). ${job.completedSegments}/${job.totalSegments} segmentos preservados. Próxima verificação automática em ${Math.max(1, Math.round(nextDelayMs / 1000))}s.`,
        lastQuotaCheckAt: nowIso,
        nextQuotaCheckAt: nextCheckAt,
        quotaWaitAttempts: attemptNum,
      });

      this.logEvent(
        jobId,
        'warn',
        'QUOTA_STILL_EXHAUSTED',
        `Cota ainda esgotada na verificação #${attemptNum}. Próxima verificação automática agendada em ${Math.max(1, Math.round(nextDelayMs / 1000))}s.`
      );

      this.scheduleQuotaCheck(jobId, nextDelayMs);
    } catch (err) {
      console.error('[VozDeEpona][JobRunner] Quota probe error:', {
        jobId,
        error: (err as Error)?.message,
      });
    } finally {
      this.probingJobIds.delete(jobId);
      if (this.probeAbortControllers.get(jobId) === probeController) {
        this.probeAbortControllers.delete(jobId);
      }
    }
  }

  private async processSingleSegment(
    job: JobRecord,
    segment: SegmentRecord,
    provider: TtsProviderAdapter,
    segmentsDir: string,
    signal: AbortSignal
  ): Promise<boolean> {
    let attempt = 0;

    while (attempt < MAX_TRANSIENT_ATTEMPTS_PER_SEGMENT) {
      if (signal.aborted) return false;
      attempt++;
      const totalAttempts = segment.attempts + attempt;

      store.updateSegment(segment.id, {
        status: 'processing',
        attempts: totalAttempts,
      });
      this.emitUpdate(job.id);

      const res = await this.trySaveValidatedSegment(
        job,
        segment,
        provider,
        job.providerId,
        segmentsDir,
        totalAttempts,
        signal
      );

      if (res.ok) {
        return true;
      }

      if (signal.aborted || !store.getJob(job.id)) {
        store.updateSegment(segment.id, { status: 'pending' });
        return false;
      }

      const classified = res.error;
      store.updateSegment(segment.id, {
        status: 'failed',
        attempts: totalAttempts,
        lastError: classified.message,
        lastErrorCode: classified.category,
        verified: false,
      });

      if (classified.category === 'QUOTA_EXHAUSTED') {
        return await this.handleQuotaExhausted(job, segment, classified, segmentsDir, signal);
      }

      if (
        classified.category === 'AUTH_OR_CONFIG' ||
        classified.category === 'STORAGE_ERROR' ||
        !classified.retryable
      ) {
        store.updateJobStatus(job.id, {
          status: 'paused_error',
          errorCode: classified.category,
          errorMessage: classified.message,
          retryCount: job.retryCount + 1,
        });
        this.logEvent(job.id, 'error', classified.category, classified.message);
        return false;
      }

      if (classified.category === 'RATE_LIMIT_429') {
        if (attempt >= MAX_RATE_LIMIT_TRANSIENT_ATTEMPTS) {
          return await this.handleQuotaExhausted(
            job,
            segment,
            new TtsPipelineError({
              category: 'QUOTA_EXHAUSTED',
              httpStatus: 429,
              limitScope: 'minute',
              message: `Limite HTTP 429 persistente após ${attempt} tentativa(s): ${classified.message}`,
              retryable: false,
            }),
            segmentsDir,
            signal
          );
        }
        const computedDelay =
          classified.retryAfterMs ?? Math.max(6_000, 3_500 * attempt + Math.floor(Math.random() * 800));
        recordEngineSegmentMetric({
          providerId: job.providerId,
          audioSec: 0,
          synthMs: 0,
          cacheHit: false,
          retries: 1,
          rateLimit429: 1,
          rateLimitWaitMs: computedDelay,
          failed: false,
        });

        this.logEvent(
          job.id,
          'warn',
          classified.category,
          `Segmento ${segment.segmentIndex + 1} atingiu HTTP 429 (${classified.message}). Respeitando pausa de ${(computedDelay / 1000).toFixed(1)}s antes de tentar novamente (${attempt}/${MAX_RATE_LIMIT_TRANSIENT_ATTEMPTS}).`
        );
        try {
          await sleep(computedDelay, signal);
        } catch {
          store.updateSegment(segment.id, { status: 'pending' });
          return false;
        }
        continue;
      }

      if (attempt < MAX_TRANSIENT_ATTEMPTS_PER_SEGMENT) {
        const baseBackoff = 600;
        const computedDelay =
          classified.retryAfterMs ??
          Math.min(
            20_000,
            baseBackoff * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 250)
          );

        this.logEvent(
          job.id,
          'warn',
          classified.category,
          `Segmento ${segment.segmentIndex + 1} falhou (${classified.category}): ${classified.message}. Nova tentativa (${attempt}/${MAX_TRANSIENT_ATTEMPTS_PER_SEGMENT}) em ${(computedDelay / 1000).toFixed(1)}s.`
        );

        try {
          await sleep(computedDelay, signal);
        } catch {
          store.updateSegment(segment.id, { status: 'pending' });
          return false;
        }
        continue;
      }

      store.updateJobStatus(job.id, {
        status: 'paused_error',
        errorCode: classified.category,
        errorMessage: `Segmento ${segment.segmentIndex + 1} falhou após ${MAX_TRANSIENT_ATTEMPTS_PER_SEGMENT} tentativas (${classified.category}): ${classified.message}. Progresso anterior preservado.`,
        retryCount: job.retryCount + 1,
      });
      this.logEvent(
        job.id,
        'error',
        'SEGMENT_RETRIES_EXHAUSTED',
        `Limite de tentativas atingido no segmento ${segment.segmentIndex + 1} (${classified.category}). Trabalho pausado preservando os segmentos concluídos.`
      );
      return false;
    }

    return false;
  }

  private async runAssemblyStage(jobId: string): Promise<void> {
    const job = store.getJob(jobId);
    if (!job) return;
    const book = store.getBook(job.bookId);
    if (!book) return;

    store.updateJobStatus(jobId, {
      status: 'assembling',
      errorCode: null,
      errorMessage: null,
      stageStates: computeDefaultStageStates(job, {
        import: 'done',
        textPreparation: 'done',
        narration: 'done',
        wavRecording: 'done',
        conversion: 'in_progress',
        assembly: 'in_progress',
      }),
    });
    this.logEvent(
      jobId,
      'info',
      'ASSEMBLY_STARTED',
      `Unindo ${job.totalSegments} segmentos validados em um único arquivo MP3 contínuo...`
    );

    try {
      const segments = store.listSegments(jobId);

      // Gate 1 & 2: All required segments must exist, be completed, and be individually validated
      if (job.totalSegments <= 0 || segments.length !== job.totalSegments) {
        throw new Error(
          `Contagem de segmentos inconsistente (${segments.length}/${job.totalSegments}).`
        );
      }

      const effectiveOut = getEffectiveJobOutputDir(jobId);
      const jobDir = effectiveOut.dir;
      const voiceOnlyPath = path.join(jobDir, 'audiobook_voice.mp3');
      const finalOutputPath = path.join(jobDir, 'audiobook.mp3');
      const assemblyCheckpointPath = path.join(jobDir, 'assembly_checkpoint.json');
      const segmentsManifestHash = crypto
        .createHash('sha256')
        .update(
          segments
            .map((s) => `${s.id}:${s.textHash}:${s.sizeBytes ?? 0}:${s.durationSec ?? 0}`)
            .join('|')
        )
        .digest('hex');

      const existingManifest = loadProgressiveManifest(jobId);
      const hasProgressiveOutput = Boolean(
        existingManifest && fs.existsSync(existingManifest.outputPath)
      );

      let hasIntactVoiceCheckpoint = false;
      if (fs.existsSync(assemblyCheckpointPath) && fs.existsSync(voiceOnlyPath)) {
        try {
          const cp = JSON.parse(fs.readFileSync(assemblyCheckpointPath, 'utf8')) as {
            segmentsManifestHash?: string;
            totalSegments?: number;
          };
          if (
            cp.segmentsManifestHash === segmentsManifestHash &&
            cp.totalSegments === segments.length &&
            verifyDownloadReadyMp3(voiceOnlyPath).ok
          ) {
            hasIntactVoiceCheckpoint = true;
          }
        } catch {
          hasIntactVoiceCheckpoint = false;
        }
      }

      const committedThrough =
        existingManifest &&
        (hasProgressiveOutput ||
          (hasIntactVoiceCheckpoint && existingManifest.prunedSegmentFiles > 0))
          ? existingManifest.committedThroughIndex
          : -1;
      const unverifiedOrIncomplete = segments.filter((s) => {
        if (s.status !== 'completed' || !s.verified) return true;
        if (s.segmentIndex <= committedThrough) return false; // durably committed in progressive_output.mp3 or finalized audiobook_voice.mp3
        return !s.audioPath || !fs.existsSync(s.audioPath);
      });
      if (unverifiedOrIncomplete.length > 0) {
        throw new AssemblyValidationError(
          `${unverifiedOrIncomplete.length} segmento(s) ainda não concluído(s) ou não validado(s).`,
          unverifiedOrIncomplete.map((s) => s.id)
        );
      }

      // Final naturalness snapshot right before assembly when direction is active
      if (job.directionConfig && job.directionConfig.actingMode !== 'off' && job.directionConfig.userMode !== 'simples') {
        try {
          const plan = store.getBookDirectionPlan(job.bookId);
          const pronunciations = store.listBookPronunciations(job.bookId);
          const providersList = await this.getProvidersMetadata();
          const pInfo = providersList.find((p) => p.id === job.providerId);
          const caps = getEngineDirectionCapabilities({
            providerId: job.providerId,
            providerName: pInfo?.name,
            engineType: pInfo?.engineType ?? 'piper_local',
            voiceId: job.voiceId,
          });
          const report = evaluateNaturalnessReport({
            plan,
            segments,
            pronunciations,
            capabilities: caps,
          });
          store.saveJobNaturalnessReport(job.id, report);
        } catch {
          // ignore telemetry error
        }
      }

      // Gate 3, 4, 5 & 6: Assemble continuous MP3 (reusing verified progressive manifest or assembly checkpoint!)
      let assembly: {
        mp3Path: string;
        durationSec: number;
        sizeBytes: number;
        bitrate: number;
        sampleRate: number;
        verified: boolean;
      } | null = null;

      if (hasIntactVoiceCheckpoint) {
        try {
          const voiceVerified = await verifyFinalMp3(voiceOnlyPath);
          linkOrCopyFile(voiceOnlyPath, finalOutputPath);
          assembly = {
            mp3Path: finalOutputPath,
            durationSec: voiceVerified.durationSec,
            sizeBytes: voiceVerified.sizeBytes,
            bitrate: voiceVerified.bitrate,
            sampleRate: voiceVerified.sampleRate,
            verified: true,
          };
          this.logEvent(
            jobId,
            'info',
            'ASSEMBLY_CHECKPOINT_REUSED',
            'Checkpoint de voz montada (audiobook_voice.mp3) íntegro localizado — re-concatenação ignorada.'
          );
        } catch {
          assembly = null;
        }
      }

      // If a progressive manifest exists, flush any trailing contiguous segments and promote zero-reencode
      if (!assembly && existingManifest && fs.existsSync(existingManifest.outputPath)) {
        const hwFinal = getHardwareRuntimeProfile(jobDir);
        const storageCfg = getStorageSettings();
        await commitContiguousSegmentsBatch({
          jobId,
          batchSize: hwFinal.mp3BatchSize,
          flushAll: true,
          pruneCommittedWavs: storageCfg.autoPruneCommittedSegments,
        });
        const updatedManifest = loadProgressiveManifest(jobId);
        if (updatedManifest && updatedManifest.committedSegments === segments.length) {
          assembly = await finalizeProgressiveOutputToMp3({
            jobId,
            title: book.title,
            author: book.author,
          });
          this.logEvent(
            jobId,
            'info',
            'PROGRESSIVE_FINALIZED',
            `Audiolivro finalizado diretamente a partir do manifesto progressivo (${updatedManifest.batches.length} lotes, sem re-codificação).`
          );
        }
      }

      if (!assembly) {
        assembly = await assembleContinuousMp3({
          jobDir,
          segments,
          title: book.title,
          author: book.author,
        });
      }

      // Gate 7: Verify download delivery readability & valid MP3 frames at final path
      if (
        !assembly.verified ||
        !assembly.mp3Path ||
        !fs.existsSync(assembly.mp3Path) ||
        !Number.isFinite(assembly.durationSec) ||
        assembly.durationSec < 0.2 ||
        assembly.sizeBytes < 512
      ) {
        throw new Error(
          'Validação final de integridade, duração ou tamanho do arquivo MP3 não foi aprovada.'
        );
      }

      const playbackReadyT0 = performance.now();
      const downloadReady = verifyDownloadReadyMp3(assembly.mp3Path);
      if (!downloadReady.ok) {
        throw new Error(`Validação de entrega para download falhou: ${downloadReady.reason}`);
      }
      recordPipelineStageTiming('playback_ready', performance.now() - playbackReadyT0);

      // Save durable voice-only checkpoint via hardlink (0 extra disk bytes on same volume!)
      if (!fs.existsSync(voiceOnlyPath) || path.resolve(assembly.mp3Path) !== path.resolve(voiceOnlyPath)) {
        linkOrCopyFile(assembly.mp3Path, voiceOnlyPath);
      }
      writeFileAtomic(
        assemblyCheckpointPath,
        JSON.stringify(
          {
            segmentsManifestHash,
            totalSegments: segments.length,
            durationSec: assembly.durationSec,
            sizeBytes: assembly.sizeBytes,
            bitrate: assembly.bitrate,
            sampleRate: assembly.sampleRate,
            updatedAt: new Date().toISOString(),
          },
          null,
          2
        )
      );

      let finalDurationSec = assembly.durationSec;
      let finalSizeBytes = assembly.sizeBytes;
      let finalBitrate = assembly.bitrate;
      let finalSampleRate = assembly.sampleRate;
      let soundtrackReport: SoundtrackMixReport | null = null;

      const stConfig = job.soundtrackConfig;
      const shouldApplySoundtrack = Boolean(
        stConfig && stConfig.enabled && stConfig.mode !== 'sem_musica'
      );

      if (shouldApplySoundtrack && stConfig) {
        this.logEvent(
          jobId,
          'info',
          'SOUNDTRACK_MIX_STARTED',
          `Aplicando Epona Soundtrack Engine (${stConfig.mode}, ducking ${(stConfig.duckingIntensity * 100).toFixed(0)}%) preservando áudio base de voz...`
        );

        const mixOutcome = await this.applySoundtrackPostProcessing({
          job,
          book,
          segments,
          voiceOnlyPath,
          finalMp3Path: assembly.mp3Path,
          baseMetrics: {
            durationSec: assembly.durationSec,
            sizeBytes: assembly.sizeBytes,
            bitrate: assembly.bitrate,
            sampleRate: assembly.sampleRate,
          },
          config: stConfig,
        });

        soundtrackReport = mixOutcome.report;
        finalDurationSec = mixOutcome.metrics.durationSec;
        finalSizeBytes = mixOutcome.metrics.sizeBytes;
        finalBitrate = mixOutcome.metrics.bitrate;
        finalSampleRate = mixOutcome.metrics.sampleRate;

        if (mixOutcome.report.status === 'applied') {
          this.logEvent(
            jobId,
            'success',
            'SOUNDTRACK_MIX_COMPLETED',
            `Trilha sonora mixada com sucesso (${mixOutcome.report.cues.length} faixa/arco(s), contraste voz/música ${mixOutcome.report.telemetry?.speechToMusicContrastDb.toFixed(1) ?? '12.0'} dB).`
          );
        } else {
          this.logEvent(
            jobId,
            'warn',
            'SOUNDTRACK_MIX_FAILED_VOICE_PRESERVED',
            `Remix/mixagem da trilha falhou (${mixOutcome.report.errorMessage || 'erro técnico'}). A narração falada foi preservada integralmente em audiobook.mp3.`
          );
        }
      } else if (stConfig) {
        soundtrackReport = {
          status: 'skipped_no_music',
          appliedAt: new Date().toISOString(),
          mode: 'sem_musica',
          continuityMode: stConfig.continuityMode,
          primaryTrackId: null,
          primaryTrackTitle: null,
          categoryId: null,
          voiceOnlyPath,
          finalOutputPath: assembly.mp3Path,
          totalDurationSec: assembly.durationSec,
          cues: [],
          analysis: null,
          telemetry: null,
          warningMessage: null,
          errorMessage: null,
        };
      }

      const shouldAutoVideo = job.productionMode === 'audiobook_and_video';
      const finalJobSnapshot = store.getJob(jobId) ?? job;
      const completedStages = computeDefaultStageStates(finalJobSnapshot, {
        import: 'done',
        textPreparation: 'done',
        narration: 'done',
        wavRecording: 'done',
        conversion: 'done',
        assembly: 'done',
        soundtrack:
          !stConfig || !stConfig.enabled || stConfig.mode === 'sem_musica'
            ? 'skipped'
            : soundtrackReport?.status === 'applied'
              ? 'done'
              : 'failed',
        video: shouldAutoVideo ? 'in_progress' : 'skipped',
        finalization: 'done',
        download: shouldAutoVideo ? 'in_progress' : 'done',
      });

      store.updateJobStatus(jobId, {
        status: shouldAutoVideo ? 'assembling' : 'completed',
        pendingFallback: null,
        errorCode: null,
        errorMessage: null,
        quotaPausedSince: null,
        nextQuotaCheckAt: null,
        quotaWaitAttempts: 0,
        finalMp3Path: assembly.mp3Path,
        finalDurationSec,
        finalSizeBytes,
        finalBitrate,
        finalSampleRate,
        finalVerified: true,
        soundtrackReport,
        stageStates: completedStages,
        completedAt: shouldAutoVideo ? null : new Date().toISOString(),
      });
      invalidatePlaybackIndex(jobId);
      clearPlaybackCacheForJob(jobId);

      // Integrated Audiobook + Video flow: automatically create & enqueue MP4 job without touching voice
      if (shouldAutoVideo) {
        const readyForVideoJob = store.getJob(jobId);
        let autoVideoStarted = false;
        if (readyForVideoJob) {
          try {
            await this.createAndEnqueueLinkedVideo(readyForVideoJob, book);
            autoVideoStarted = true;
          } catch (videoErr) {
            this.logEvent(
              jobId,
              'warn',
              'LINKED_VIDEO_AUTO_FAILED',
              `Audiolivro concluído com sucesso, mas não foi possível iniciar o vídeo automaticamente: ${(videoErr as Error).message}`
            );
          }
        }
        store.updateJobStatus(jobId, {
          status: 'completed',
          stageStates: {
            ...completedStages,
            video: autoVideoStarted ? 'in_progress' : 'failed',
            download: 'done',
          },
          completedAt: new Date().toISOString(),
        });
      }

      this.logEvent(
        jobId,
        'success',
        'ASSEMBLY_COMPLETED',
        `Audiolivro MP3 único concluído e aprovado nas verificações finais (${segments.length}/${job.totalSegments} segmentos, ${Math.round(finalDurationSec)}s, ${(finalSizeBytes / 1024).toFixed(1)} KB, pronto para reprodução e download).`
      );
      try {
        saveProductionCheckpoint(jobId);
      } catch {
        // non-blocking
      }
      this.emitUpdate(jobId);
    } catch (err) {
      if (!store.getJob(jobId) || !store.getBook(job.bookId)) {
        return;
      }

      if (isFfmpegEnoentError(err)) {
        // Clean only incomplete .tmp MP3 files — NEVER delete WAV segments or checkpoints!
        const effectiveDir = getEffectiveJobOutputDir(jobId).dir;
        for (const dirCandidate of new Set([getJobDir(jobId), effectiveDir])) {
          try {
            if (fs.existsSync(dirCandidate)) {
              for (const entry of fs.readdirSync(dirCandidate)) {
                if (entry.includes('.tmp') && entry.endsWith('.mp3')) {
                  try {
                    fs.unlinkSync(path.join(dirCandidate, entry));
                  } catch {
                    // ignore
                  }
                }
              }
            }
          } catch {
            // ignore dir cleanup failure
          }
        }

        const currentJobState = store.getJob(jobId) ?? job;
        const pauseMsg =
          'Produção interrompida na conversão/montagem (FFmpeg não localizado: spawn ffmpeg ENOENT). Todos os fragmentos WAV e o checkpoint foram preservados — configure ou recupere o FFmpeg para retomar sem refazer a narração.';
        store.updateJobStatus(jobId, {
          status: 'paused_ffmpeg',
          finalVerified: false,
          errorCode: 'FFMPEG_ENOENT',
          errorMessage: pauseMsg,
          stageStates: computeDefaultStageStates(currentJobState, {
            import: 'done',
            textPreparation: 'done',
            narration: 'done',
            wavRecording: 'done',
            conversion: 'waiting_ffmpeg',
            assembly: 'waiting_ffmpeg',
            finalization: 'pending',
            download: 'pending',
          }),
        });
        try {
          saveProductionCheckpoint(jobId);
        } catch {
          // non-blocking
        }
        this.logEvent(jobId, 'warn', 'FFMPEG_ENOENT_PAUSED', pauseMsg);
        this.emitUpdate(jobId);
        return;
      }

      if (err instanceof DiskSpaceLowError) {
        store.updateJobStatus(jobId, {
          status: 'paused_error',
          finalVerified: false,
          errorCode: 'DISK_SPACE_LOW',
          errorMessage: `${err.message} Todos os segmentos WAV e o checkpoint foram preservados.`,
        });
        try {
          saveProductionCheckpoint(jobId);
        } catch {
          // non-blocking
        }
        this.logEvent(jobId, 'error', 'DISK_SPACE_LOW', err.message);
        return;
      }

      if (err instanceof AssemblyValidationError && err.corruptSegmentIds.length > 0) {
        for (const segId of err.corruptSegmentIds) {
          store.updateSegment(segId, {
            status: 'pending',
            verified: false,
            lastError: 'Segmento ausente ou corrompido detectado antes da montagem.',
            lastErrorCode: 'AUDIO_TRUNCATED',
          });
        }
        store.updateJobStatus(jobId, {
          status: 'paused_error',
          finalVerified: false,
          errorCode: 'INCOMPLETE_SEGMENTS',
          errorMessage: `${err.corruptSegmentIds.length} segmento(s) precisam ser reprocessados antes da montagem. Os demais segmentos permanecem salvos.`,
        });
        try {
          saveProductionCheckpoint(jobId);
        } catch {
          // non-blocking
        }
        this.logEvent(jobId, 'error', 'ASSEMBLY_BLOCKED', err.message);
        return;
      }

      const msg = (err as Error).message || 'Erro desconhecido durante a montagem do MP3 final.';
      store.updateJobStatus(jobId, {
        status: 'paused_error',
        finalVerified: false,
        errorCode: 'ASSEMBLY_FAILED',
        errorMessage: `Falha na validação/montagem do arquivo final: ${msg}. Todos os segmentos continuam salvos — tente montar novamente sem reprocessar o livro.`,
      });
      try {
        saveProductionCheckpoint(jobId);
      } catch {
        // non-blocking
      }
      this.logEvent(jobId, 'error', 'ASSEMBLY_FAILED', msg);
    }
  }

  private async applySoundtrackPostProcessing(params: {
    job: JobRecord;
    book: BookRecord;
    segments: SegmentRecord[];
    voiceOnlyPath: string;
    finalMp3Path: string;
    baseMetrics: {
      durationSec: number;
      sizeBytes: number;
      bitrate: number;
      sampleRate: number;
    };
    config: SoundtrackJobConfig;
  }): Promise<{
    report: SoundtrackMixReport;
    metrics: {
      durationSec: number;
      sizeBytes: number;
      bitrate: number;
      sampleRate: number;
    };
  }> {
    const { job, book, segments, voiceOnlyPath, finalMp3Path, baseMetrics, config } =
      params;

    try {
      const fullText = fs.existsSync(book.fullTextPath)
        ? fs.readFileSync(book.fullTextPath, 'utf8')
        : segments.map((s) => s.textContent).join('\n\n');
      const directionPlan = store.getBookDirectionPlan(book.id);

      const analysis = analyzeBookForSoundtrack({
        book,
        fullText,
        directionPlan,
        preferredStyleId:
          job.directionConfig?.narrationStyleId ?? (job.narrationStyle as never),
        preferredCategoryId: config.categoryId ?? null,
        preferredGenreLabel: config.genre ?? config.subgenre ?? null,
      });

      const { cues } = planAdaptiveSoundtrackCues({
        book,
        fullText,
        segments,
        config,
        totalDurationSec: baseMetrics.durationSec,
        analysis,
      });

      const report = await this.soundtrackMixer({
        voiceMp3Path: voiceOnlyPath,
        outputMp3Path: finalMp3Path,
        title: book.title,
        author: book.author,
        cues,
        config,
        analysis,
      });

      const verifiedStats = await verifyFinalMp3(finalMp3Path);
      const dlCheck = verifyDownloadReadyMp3(finalMp3Path);
      if (!dlCheck.ok) {
        throw new Error(dlCheck.reason);
      }

      return {
        report,
        metrics: {
          durationSec: verifiedStats.durationSec,
          sizeBytes: verifiedStats.sizeBytes,
          bitrate: verifiedStats.bitrate,
          sampleRate: verifiedStats.sampleRate,
        },
      };
    } catch (err) {
      const errorMsg = (err as Error).message || 'Falha na mixagem da trilha sonora.';
      // Restore spoken-only MP3 to finalMp3Path cleanly so audiobook remains 100% playable & downloadable
      if (fs.existsSync(voiceOnlyPath)) {
        linkOrCopyFile(voiceOnlyPath, finalMp3Path);
      }
      const restoredStats = await verifyFinalMp3(finalMp3Path).catch(() => baseMetrics);
      return {
        report: {
          status: 'failed_preserved_voice',
          appliedAt: new Date().toISOString(),
          mode: config.mode,
          continuityMode: config.continuityMode,
          primaryTrackId: config.selectedTrackId,
          primaryTrackTitle: null,
          categoryId: config.categoryId,
          voiceOnlyPath,
          finalOutputPath: finalMp3Path,
          totalDurationSec: restoredStats.durationSec,
          cues: [],
          analysis: null,
          telemetry: null,
          warningMessage:
            'A narração falada foi preservada intacta sem música. Você pode tentar remixar a trilha sem regerar a voz.',
          errorMessage: errorMsg,
        },
        metrics: restoredStats,
      };
    }
  }

  async remixSoundtrack(
    jobId: string,
    overrideConfig?: Partial<SoundtrackJobConfig>
  ): Promise<JobRecord> {
    const job = store.getJob(jobId);
    if (!job) {
      throw new Error('Trabalho não encontrado.');
    }
    if (job.status !== 'completed' || !job.finalMp3Path || !fs.existsSync(job.finalMp3Path)) {
      throw new Error('O audiolivro precisa estar concluído com MP3 válido antes de remixar a trilha.');
    }

    const book = store.getBook(job.bookId);
    if (!book) {
      throw new Error('Livro associado não encontrado.');
    }

    const jobDir = getJobDir(jobId);
    const voiceOnlyPath = path.join(jobDir, 'audiobook_voice.mp3');
    const finalMp3Path = job.finalMp3Path;

    if (!fs.existsSync(voiceOnlyPath)) {
      if (job.soundtrackReport?.status === 'applied') {
        throw new Error(
          'Arquivo de voz puro (audiobook_voice.mp3) não encontrado para este audiolivro antigo.'
        );
      }
      linkOrCopyFile(finalMp3Path, voiceOnlyPath);
    }

    const baseStudio = store.getSoundtrackStudioConfig();
    const currentConfig: SoundtrackJobConfig = job.soundtrackConfig ?? {
      enabled: baseStudio.enabled,
      mode: baseStudio.mode,
      intensityPreset: baseStudio.intensityPreset,
      categoryId: baseStudio.categoryId,
      selectedTrackId: baseStudio.selectedTrackId,
      continuityMode: baseStudio.continuityMode,
      transitionStyle: baseStudio.transitionStyle,
      transitionSec: baseStudio.transitionSec,
      voiceVolumeDb: baseStudio.voiceVolumeDb,
      musicVolumeDb: baseStudio.musicVolumeDb,
      duckingIntensity: baseStudio.duckingIntensity,
      vocalPresenceCarve: baseStudio.vocalPresenceCarve,
      introFadeSec: baseStudio.introFadeSec,
      outroFadeSec: baseStudio.outroFadeSec,
      minCueSpanSec: baseStudio.minCueSpanSec,
    };

    const nextConfig: SoundtrackJobConfig = {
      ...currentConfig,
      ...(overrideConfig ?? {}),
    };

    const voiceStats = await verifyFinalMp3(voiceOnlyPath);

    if (!nextConfig.enabled || nextConfig.mode === 'sem_musica') {
      linkOrCopyFile(voiceOnlyPath, finalMp3Path);
      const verified = await verifyFinalMp3(finalMp3Path);
      const report: SoundtrackMixReport = {
        status: 'skipped_no_music',
        appliedAt: new Date().toISOString(),
        mode: 'sem_musica',
        continuityMode: nextConfig.continuityMode,
        primaryTrackId: null,
        primaryTrackTitle: null,
        categoryId: null,
        voiceOnlyPath,
        finalOutputPath: finalMp3Path,
        totalDurationSec: verified.durationSec,
        cues: [],
        analysis: null,
        telemetry: null,
        warningMessage: null,
        errorMessage: null,
      };

      store.updateJobStatus(jobId, {
        finalDurationSec: verified.durationSec,
        finalSizeBytes: verified.sizeBytes,
        finalBitrate: verified.bitrate,
        finalSampleRate: verified.sampleRate,
        soundtrackConfig: nextConfig,
        soundtrackReport: report,
      });
      this.logEvent(
        jobId,
        'info',
        'SOUNDTRACK_REMOVED',
        'Trilha sonora removida; áudio falado original restaurado sem regerar voz.'
      );
      this.emitUpdate(jobId);
      return store.getJob(jobId)!;
    }

    if (nextConfig.enabled) {
      const targetSpec = getSoundtrackTrack(nextConfig.selectedTrackId);
      const needsDruidicImport =
        nextConfig.categoryId === DRUIDIC_CATEGORY_ID ||
        nextConfig.selectedTrackId === DRUIDIC_TRACK_ID ||
        Boolean(targetSpec.requiresUserImport);
      if (needsDruidicImport && !getCustomTrackImportStatus(targetSpec.id).imported) {
        throw new Error(
          `TRACK_REQUIRES_USER_IMPORT: A categoria Música Druídica usa como referência ${DRUIDIC_REFERENCE_URL}, mas exige que você importe um arquivo de áudio local autorizado antes de aplicar a trilha.`
        );
      }
    }

    const segments = store.listSegments(jobId);
    const outcome = await this.applySoundtrackPostProcessing({
      job,
      book,
      segments,
      voiceOnlyPath,
      finalMp3Path,
      baseMetrics: {
        durationSec: voiceStats.durationSec,
        sizeBytes: voiceStats.sizeBytes,
        bitrate: voiceStats.bitrate,
        sampleRate: voiceStats.sampleRate,
      },
      config: nextConfig,
    });

    store.updateJobStatus(jobId, {
      finalDurationSec: outcome.metrics.durationSec,
      finalSizeBytes: outcome.metrics.sizeBytes,
      finalBitrate: outcome.metrics.bitrate,
      finalSampleRate: outcome.metrics.sampleRate,
      soundtrackConfig: nextConfig,
      soundtrackReport: outcome.report,
    });
    invalidatePlaybackIndex(jobId);
    clearPlaybackCacheForJob(jobId);

    if (outcome.report.status === 'applied') {
      this.logEvent(
        jobId,
        'success',
        'SOUNDTRACK_REMIX_COMPLETED',
        `Trilha remixada sem regerar voz (${outcome.report.primaryTrackTitle || nextConfig.selectedTrackId}, ${outcome.report.cues.length} arco(s)).`
      );
    } else {
      this.logEvent(
        jobId,
        'warn',
        'SOUNDTRACK_REMIX_FAILED_VOICE_PRESERVED',
        `Remix falhou (${outcome.report.errorMessage}); narração pura preservada.`
      );
    }
    this.emitUpdate(jobId);
    return store.getJob(jobId)!;
  }

  private async createAndEnqueueLinkedVideo(
    job: JobRecord,
    book: BookRecord
  ): Promise<VideoJobRecord | null> {
    if (!job.finalMp3Path || !job.finalVerified) return null;
    if (job.linkedVideoJobId) {
      const existing = store.getVideoJob(job.linkedVideoJobId);
      if (existing && existing.status !== 'failed' && existing.status !== 'cancelled') {
        return existing;
      }
    }

    const capabilities = await getVideoCapabilities(getVideosRootDir());
    if (!capabilities.ready) {
      throw new Error(capabilities.statusMessage || 'Motor de vídeo FFmpeg indisponível.');
    }

    const vcfg = job.videoConfig;
    const aspectRatio = vcfg?.aspectRatio ?? '16:9';
    const resolution = vcfg?.resolution ?? '720p';
    const framingMode = vcfg?.framingMode ?? 'fit';
    const visualStyle = vcfg?.visualStyle ?? 'cover_info_card';
    const subtitlesEnabled = Boolean(vcfg?.subtitlesEnabled);
    const genre =
      vcfg?.genre ||
      job.soundtrackConfig?.genre ||
      job.soundtrackConfig?.categoryId ||
      job.directionConfig?.narrationStyleId ||
      null;

    let cover: VideoCoverRecord | null = null;
    if (vcfg?.coverId && vcfg.coverId !== 'auto') {
      const existingCover = store.getVideoCover(vcfg.coverId);
      if (existingCover && fs.existsSync(existingCover.filePath)) {
        cover = existingCover;
      }
    }
    if (!cover) {
      cover = await generateDefaultBookCoverPng({
        coversDir: getVideoCoversDir(),
        title: book.title,
        author: book.author,
        genre,
        visualStyle,
        capabilities,
      });
      store.insertVideoCover(cover);
    }

    const { width, height } = resolveVideoDimensions(aspectRatio, resolution);
    const seriesList = book.seriesId ? store.listSeries() : [];
    const seriesName = book.seriesId
      ? seriesList.find((s) => s.id === book.seriesId)?.name || ''
      : '';
    const sourceDurationSec = job.finalDurationSec ?? 1;
    const now = new Date().toISOString();
    const videoId = `vid_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;

    const record: VideoJobRecord = {
      id: videoId,
      jobId: job.id,
      bookId: job.bookId,
      title: book.title.slice(0, 160),
      author: (book.author || '').slice(0, 120),
      narrator: (job.voiceName || '').slice(0, 100),
      collectionName: (vcfg?.collectionName || seriesName || '').slice(0, 100),
      sourceMp3Path: job.finalMp3Path,
      sourceDurationSec,
      coverId: cover.id,
      coverPath: cover.filePath,
      aspectRatio,
      resolution,
      width,
      height,
      framingMode,
      visualStyle,
      subtitlesEnabled,
      subtitlePath: null,
      genre,
      chunksCompleted: 0,
      chunksTotal: sourceDurationSec > 300 ? Math.max(1, Math.ceil(sourceDurationSec / 300)) : 1,
      overlayOptions: vcfg?.overlayOptions ?? {
        showTitle: true,
        showAuthor: true,
        showNarrator: true,
        showCollection: Boolean(vcfg?.collectionName || seriesName),
        showBrandMark: true,
      },
      status: 'queued',
      progressPercent: 0,
      encodedTimeSec: 0,
      errorCode: null,
      errorMessage: null,
      outputMp4Path: null,
      outputSizeBytes: null,
      outputDurationSec: null,
      outputVerified: false,
      videoCodec: null,
      audioCodec: null,
      pixelFormat: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };

    store.insertVideoJob(record);
    store.updateJobStatus(job.id, { linkedVideoJobId: record.id });
    this.logEvent(
      job.id,
      'info',
      'LINKED_VIDEO_QUEUED',
      `Renderização automática de vídeo MP4 iniciada (${resolution} ${aspectRatio}, estilo ${visualStyle}${subtitlesEnabled ? ', legendas sincronizadas' : ''}).`
    );
    videoRunner.enqueue(record.id);
    return record;
  }
}

export const jobRunner = new JobRunner({ syncGlobalCooldown: true });
