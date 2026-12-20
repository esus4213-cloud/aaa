import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import {
  configureFfmpegPath,
  getFfmpegDiagnostics,
  recoverFfmpegExecutable,
  runFfmpeg,
} from '../media/ffmpegResolver.ts';
import { getRuntimeEnvironmentProfile } from '../runtime/environmentProfile.ts';
import { validateSegmentAudioFile } from '../audio/audioValidator.ts';
import {
  clearAllPlaybackCache,
  getCachedSegmentBuffer,
  getPlaybackCacheStats,
} from '../audio/playbackCache.ts';
import {
  findSegmentAtTime,
  getOrBuildPlaybackIndex,
} from '../audio/playbackIndex.ts';
import {
  clearSegmentCache,
  getSegmentCacheStats,
} from '../audio/segmentCache.ts';
import {
  inspectWavFileHeaderStreaming,
  pipeWavSubrangeToWritable,
  resolveWavSubrange,
} from '../audio/wavStreamEngine.ts';
import { getHardwareRuntimeProfile } from '../capacity/hardwareProfile.ts';
import {
  getSystemPerformanceSnapshot,
  recordPlaybackPerformanceSample,
} from '../diagnostics/performanceMonitor.ts';
import {
  cleanupVerifiedJobTempFiles,
  getStorageStatusReport,
  isPathWithinAllowedJobRoots,
  listAvailableStorageVolumes,
  migrateJobsToExternalStorage,
  probeStoragePath,
  saveStorageSettings,
} from '../storage/storageManager.ts';
import {
  computeFileSha256,
  getStoragePersistenceReport,
  listRecoverableProductions,
  loadValidProductionCheckpoint,
  verifyJobRecoveryIntegrity,
} from '../storage/checkpointManager.ts';
import { getProgressiveCheckpointSummary } from '../audio/progressiveExporter.ts';
import { getBookDir, getJobDir, store, writeFileAtomic } from '../db.ts';
import {
  computeTextHash,
  extractBookFromFile,
  extractBookFromPastedText,
} from '../extractors/bookExtractor.ts';
import { hasGeminiApiKey } from '../gemini/client.ts';
import { segmentBookText } from '../segmentation/textSegmenter.ts';
import { classifyTtsError } from '../tts/errorClassifier.ts';
import { getExternalTtsConfigured } from '../tts/engines/externalEngine.ts';
import {
  getPiperCapabilitiesAudit,
  getPiperWorkerPoolSnapshot,
  installPiperVoiceModel,
  isPiperReady,
  PIPER_VOICES,
  runRealPiperWorkerBenchmark,
} from '../tts/engines/piperEngine.ts';
import {
  buildAudiobookTargetEstimates,
  buildPipelineBottleneckReport,
  getEffectiveAdaptiveWorkerCount,
  getEffectiveFfmpegThreads,
  getLastBenchmarkReport,
  loadSpeedModeConfig,
  probeHardwareAcceleration,
  saveSpeedModeConfig,
  type SpeedMode,
} from '../performance/ultraPerformanceEngine.ts';
import { piperWorkerPool } from '../tts/engines/piperWorkerPool.ts';
import {
  resolvePiperStudioToDirectionSettings,
  synthesizePiperStudioPreview,
} from '../direction/directionExecutor.ts';
import {
  EMOTION_LIBRARY,
  NARRATION_STYLES,
  NARRATIVE_MOVEMENT_PHASES,
  NARRATOR_PROFILES,
} from '../direction/emotionLibrary.ts';
import { runPiperVoiceCalibration } from '../direction/piperCalibrator.ts';
import {
  clearProviderExhausted,
  defaultProviderRegistry,
  doesProviderSupportLanguage,
  ensurePiperProvisioned,
  getPiperDiagnostics,
  getProviderManagerState,
  getRecommendedSegmentationOptions,
  listProviders,
  pickCompatibleVoiceForLanguage,
  testPiperSynthesis,
  updateProviderManagerConfig,
} from '../tts/providers.ts';
import { verifyDownloadReadyMp3 } from '../audio/mp3Assembler.ts';
import {
  estimateProductionResources,
  getHostSystemResources,
  MAX_TARGET_AUDIOBOOK_HOURS,
} from '../capacity/resourceEstimator.ts';
import type {
  BookRecord,
  JobRecord,
  JobVideoConfig,
  LovecraftConfig,
  NarrativeDirectionSettings,
  PiperStudioConfig,
  SegmentRecord,
  SegmentStatus,
  SoundtrackJobConfig,
  VideoVisualStyle,
} from '../types.ts';
import {
  DRUIDIC_CATEGORY_ID,
  DRUIDIC_REFERENCE_URL,
  DRUIDIC_TRACK_ID,
  getCustomTrackImportStatus,
  getSoundtrackTrack,
} from '../soundtrack/library.ts';
import { jobRunner } from '../worker/jobRunner.ts';
import { createDirectionApiRouter } from './directionApi.ts';
import { createRecoveryApiRouter } from './recoveryApi.ts';
import { createSoundtrackApiRouter } from './soundtrackApi.ts';
import { createVideoApiRouter } from './videoApi.ts';
import { getMemoryTelemetrySnapshot } from '../memory/memoryMonitor.ts';

const PRESET_COVER_FILES: Record<string, string> = {
  teal: 'src/assets/images/cover_literary_teal_1796942225875.jpg',
  indigo: 'src/assets/images/cover_literary_indigo_1796942225893.jpg',
  slate: 'src/assets/images/cover_literary_slate_1796942225397.jpg',
  banner: 'src/assets/images/epona_studio_banner_1796942226501.jpg',
};

const COVER_THUMBS_DIR = path.resolve(process.cwd(), 'data', 'cover_thumbs');
const pendingThumbBuilds = new Map<string, Promise<string>>();

async function getOrCreateCoverThumbnail(key: string): Promise<{ filePath: string; mimeType: string } | null> {
  const relSource = PRESET_COVER_FILES[key];
  if (!relSource) return null;
  const sourcePath = path.resolve(process.cwd(), relSource);
  if (!fs.existsSync(sourcePath)) return null;

  fs.mkdirSync(COVER_THUMBS_DIR, { recursive: true });
  const targetWidth = key === 'banner' ? 960 : 420;
  const thumbPath = path.join(COVER_THUMBS_DIR, `preset_${key}_${targetWidth}.jpg`);
  if (fs.existsSync(thumbPath)) {
    return { filePath: thumbPath, mimeType: 'image/jpeg' };
  }

  let buildPromise = pendingThumbBuilds.get(key);
  if (!buildPromise) {
    buildPromise = (async () => {
      const tmpOut = `${thumbPath}.tmp-${process.pid}-${Date.now()}.jpg`;
      try {
        await runFfmpeg(
          [
            '-y',
            '-i',
            sourcePath,
            '-vf',
            `scale=${targetWidth}:-1`,
            '-q:v',
            '5',
            tmpOut,
          ],
          { timeout: 10_000 }
        );
        if (fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 512) {
          fs.renameSync(tmpOut, thumbPath);
          return thumbPath;
        }
      } catch {
        try {
          if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
        } catch {
          // ignore
        }
      }
      return sourcePath;
    })().finally(() => {
      pendingThumbBuilds.delete(key);
    });
    pendingThumbBuilds.set(key, buildPromise);
  }

  const resolvedPath = await buildPromise;
  return { filePath: resolvedPath, mimeType: 'image/jpeg' };
}

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void> | void
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

const MAX_BOOK_UPLOAD_BYTES = 60 * 1024 * 1024;
const CHUNK_BOOK_UPLOAD_BYTES = 4 * 1024 * 1024;
const MAX_BOOK_CHUNK_REQUEST_BYTES = 8 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_BOOK_UPLOAD_BYTES, // 60 MB max book upload
  },
});

const chunkUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_BOOK_CHUNK_REQUEST_BYTES, // 8 MB max per chunk (safely below Nginx/Cloud Run 32 MiB cap)
  },
});

const SUPPORTED_BOOK_EXTENSIONS = new Set([
  'pdf',
  'epub',
  'docx',
  'txt',
  'md',
  'markdown',
  'html',
  'htm',
]);

function getTmpUploadsRoot(): string {
  const root = path.resolve(process.cwd(), 'data', 'tmp_uploads');
  fs.mkdirSync(root, { recursive: true });
  return root;
}

function resolveChunkSessionDir(uploadId: string): string | null {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uploadId)) {
    return null;
  }
  const root = getTmpUploadsRoot();
  const dir = path.resolve(root, uploadId);
  if (!dir.startsWith(`${root}${path.sep}`)) return null;
  return dir;
}

function cleanupStaleChunkSessions(maxAgeMs = 60 * 60 * 1000): void {
  try {
    const root = getTmpUploadsRoot();
    const now = Date.now();
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dirPath = path.join(root, entry.name);
      try {
        const stat = fs.statSync(dirPath);
        if (now - stat.mtimeMs > maxAgeMs) {
          fs.rmSync(dirPath, { recursive: true, force: true });
        }
      } catch {
        // ignore individual cleanup errors
      }
    }
  } catch {
    // ignore
  }
}

function sanitizeFilename(name: string): string {
  return (
    name
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 80) || 'audiolivro'
  );
}

function decodeMulterFilename(rawName: string): string {
  if (!rawName) return 'livro';
  if (/[\u0080-\u00ff]/.test(rawName) && !/[^\u0000-\u00ff]/.test(rawName)) {
    try {
      const recovered = Buffer.from(rawName, 'latin1').toString('utf8');
      if (recovered && !recovered.includes('\uFFFD') && recovered !== rawName) {
        return recovered;
      }
    } catch {
      // Keep original name if decoding fails
    }
  }
  return rawName;
}

function stripUnsafeHeaderChars(input: string): string {
  // Remove lone UTF-16 surrogates, C0/C1 controls, DEL, and path separators
  let cleaned = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cleaned += input[i] + input[i + 1];
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      cleaned += ' ';
      continue;
    }
    cleaned += input[i];
  }
  return cleaned
    .replace(/[<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildMp3DownloadFilenames(rawTitle: string): {
  asciiFilename: string;
  utf8Filename: string;
  contentDisposition: string;
} {
  const safeInput = stripUnsafeHeaderChars(rawTitle || 'audiolivro');
  const asciiBase = sanitizeFilename(safeInput);
  const utf8Base = (safeInput || 'audiolivro').slice(0, 120) || 'audiolivro';

  const asciiFilename = `${asciiBase}.mp3`;
  const utf8Filename = `${utf8Base}.mp3`;

  let encodedUtf8 = asciiFilename;
  try {
    encodedUtf8 = encodeURIComponent(utf8Filename).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
    );
  } catch {
    encodedUtf8 = encodeURIComponent(asciiFilename);
  }

  return {
    asciiFilename,
    utf8Filename,
    contentDisposition: `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodedUtf8}`,
  };
}

function isPathWithinJobsRoot(candidatePath: string): boolean {
  return isPathWithinAllowedJobRoots(candidatePath);
}

function resolvePersistentMp3Candidate(job: JobRecord): {
  allowed: boolean;
  filePath: string | null;
} {
  const canonicalPath = path.resolve(process.cwd(), 'data', 'jobs', job.id, 'audiobook.mp3');

  if (job.finalMp3Path) {
    const resolvedDbPath = path.resolve(job.finalMp3Path);
    if (!isPathWithinJobsRoot(resolvedDbPath)) {
      return { allowed: false, filePath: null };
    }
    if (fs.existsSync(resolvedDbPath)) {
      return { allowed: true, filePath: resolvedDbPath };
    }
  }

  if (fs.existsSync(canonicalPath)) {
    return { allowed: true, filePath: canonicalPath };
  }

  return {
    allowed: true,
    filePath: job.finalMp3Path ? path.resolve(job.finalMp3Path) : canonicalPath,
  };
}

function parseByteRange(
  rangeHeader: string,
  sizeBytes: number
): { ok: true; start: number; end: number } | { ok: false } {
  const trimmed = rangeHeader.trim();
  const match = /^bytes=([^,]+)$/i.exec(trimmed);
  if (!match) return { ok: false };

  const spec = match[1].trim();
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) return { ok: false };

  const startRaw = spec.slice(0, dashIdx).trim();
  const endRaw = spec.slice(dashIdx + 1).trim();

  if (!startRaw && !endRaw) return { ok: false };

  // Suffix range: bytes=-N (last N bytes)
  if (!startRaw) {
    const suffixLen = Number(endRaw);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) return { ok: false };
    const start = Math.max(0, sizeBytes - suffixLen);
    return { ok: true, start, end: sizeBytes - 1 };
  }

  const start = Number(startRaw);
  if (!Number.isInteger(start) || start < 0 || start >= sizeBytes) {
    return { ok: false };
  }

  if (!endRaw) {
    return { ok: true, start, end: sizeBytes - 1 };
  }

  const parsedEnd = Number(endRaw);
  if (!Number.isInteger(parsedEnd) || parsedEnd < start) {
    return { ok: false };
  }

  return { ok: true, start, end: Math.min(parsedEnd, sizeBytes - 1) };
}

function validateJobMp3ForDelivery(jobId: string):
  | {
      ok: true;
      job: JobRecord;
      filePath: string;
      sizeBytes: number;
      asciiFilename: string;
      utf8Filename: string;
      contentDisposition: string;
    }
  | {
      ok: false;
      statusCode: number;
      code: string;
      error: string;
      canReassemble: boolean;
    } {
  try {
    if (!jobId || !/^[a-zA-Z0-9_-]+$/.test(jobId)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'INVALID_JOB_ID',
        error: 'Identificador de audiolivro inválido ou não autorizado.',
        canReassemble: false,
      };
    }

    const job = store.getJob(jobId);
    if (!job) {
      return {
        ok: false,
        statusCode: 404,
        code: 'JOB_NOT_FOUND',
        error: 'Audiolivro não encontrado.',
        canReassemble: false,
      };
    }

    const allSegmentsReady =
      job.totalSegments > 0 && job.completedSegments === job.totalSegments;

    if (job.status !== 'completed' || !job.finalVerified) {
      return {
        ok: false,
        statusCode: 409,
        code: 'NOT_COMPLETED',
        error: allSegmentsReady
          ? 'Todos os segmentos foram gerados, mas o arquivo MP3 único ainda não foi montado e validado.'
          : 'O audiolivro ainda não foi finalizado.',
        canReassemble: allSegmentsReady,
      };
    }

    if (!allSegmentsReady) {
      return {
        ok: false,
        statusCode: 409,
        code: 'INCOMPLETE_SEGMENTS',
        error: `O audiolivro ainda não foi finalizado (${job.completedSegments} de ${job.totalSegments} segmentos concluídos).`,
        canReassemble: false,
      };
    }

    const resolved = resolvePersistentMp3Candidate(job);
    if (!resolved.allowed) {
      console.error('[VozDeEpona][Download] Unauthorized MP3 path detected', { jobId });
      return {
        ok: false,
        statusCode: 403,
        code: 'UNAUTHORIZED_PATH',
        error: 'Acesso não autorizado ao caminho do arquivo solicitado.',
        canReassemble: false,
      };
    }

    const ready = resolved.filePath
      ? verifyDownloadReadyMp3(resolved.filePath)
      : ({
          ok: false,
          code: 'NOT_FOUND',
          reason: 'Caminho do arquivo MP3 não registrado.',
        } as const);

    if (!ready.ok || !resolved.filePath) {
      const statusCode = ready.ok ? 404 : ready.code === 'FORBIDDEN' ? 403 : 404;
      return {
        ok: false,
        statusCode,
        code: ready.ok ? 'MP3_MISSING' : ready.code === 'FORBIDDEN' ? 'PERMISSION_DENIED' : 'MP3_MISSING_OR_UNREADABLE',
        error:
          statusCode === 403
            ? 'Acesso negado ao ler o arquivo MP3 no servidor.'
            : `${ready.ok ? 'Arquivo indisponível.' : ready.reason} Você pode montar o MP3 novamente sem reconverter o livro.`,
        canReassemble: statusCode !== 403 && allSegmentsReady,
      };
    }

    if (!job.finalDurationSec || job.finalDurationSec < 0.2) {
      return {
        ok: false,
        statusCode: 409,
        code: 'MP3_INVALID_DURATION',
        error: 'A duração registrada do MP3 é inválida. Monte o arquivo novamente.',
        canReassemble: true,
      };
    }

    const names = buildMp3DownloadFilenames(job.bookTitle || 'audiolivro');
    return {
      ok: true,
      job,
      filePath: resolved.filePath,
      sizeBytes: ready.sizeBytes,
      ...names,
    };
  } catch (err) {
    console.error('[VozDeEpona][Download] Validation exception', {
      jobId,
      error: (err as Error)?.message,
    });
    return {
      ok: false,
      statusCode: 500,
      code: 'INTERNAL_VALIDATION_ERROR',
      error: 'Erro interno ao preparar a entrega do audiolivro.',
      canReassemble: false,
    };
  }
}

const DEVICE_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;

function extractRequestDeviceId(req: Request): string | null {
  const headerVal = req.header('x-epona-device-id');
  const raw =
    typeof headerVal === 'string' && headerVal.trim()
      ? headerVal.trim()
      : typeof req.query.deviceId === 'string'
        ? req.query.deviceId.trim()
        : '';
  return raw && DEVICE_ID_RE.test(raw) ? raw : null;
}

function isAllowedDeviceOwner(
  ownerDeviceId: string | null | undefined,
  reqDeviceId: string | null | undefined
): boolean {
  if (!ownerDeviceId) return true;
  if (!reqDeviceId) return false;
  return ownerDeviceId === reqDeviceId;
}

export function createApiRouter(): express.Router {
  const router = express.Router();

  router.get('/', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      service: 'Voz de Epona API',
      healthEndpoint: '/api/health',
      geminiConfigured: hasGeminiApiKey(),
      piperConfigured: isPiperReady(),
    });
  });

  router.get('/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      geminiConfigured: hasGeminiApiKey(),
      piperConfigured: isPiperReady(),
      externalTtsConfigured: getExternalTtsConfigured(),
    });
  });

  router.get('/providers', async (_req: Request, res: Response) => {
    try {
      const state = await getProviderManagerState();
      res.json({ providers: state.providers, manager: state.config });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get('/providers/manager', async (_req: Request, res: Response) => {
    try {
      const state = await getProviderManagerState();
      res.json({ providers: state.providers, manager: state.config });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.put('/providers/manager', async (req: Request, res: Response) => {
    try {
      const { primaryProviderId, alternativeProviderId, allowVoiceChangeWhenEmpty } =
        req.body as {
          primaryProviderId?: string;
          alternativeProviderId?: string | null;
          allowVoiceChangeWhenEmpty?: boolean;
        };

      if (!primaryProviderId) {
        res.status(400).json({ error: 'primaryProviderId é obrigatório.' });
        return;
      }

      const state = await updateProviderManagerConfig({
        primaryProviderId,
        alternativeProviderId: alternativeProviderId ?? null,
        allowVoiceChangeWhenEmpty,
      });
      res.json({ providers: state.providers, manager: state.config });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  router.post('/providers/:id/clear-cooldown', async (req: Request, res: Response) => {
    try {
      const providerId = String(req.params.id);
      clearProviderExhausted(providerId);
      const state = await getProviderManagerState();
      res.json({ providers: state.providers, manager: state.config });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post(
    '/providers/piper-local-tts/install-engine',
    asyncHandler(async (_req: Request, res: Response) => {
      const prov = await ensurePiperProvisioned(true);
      const [piper, state] = await Promise.all([
        getPiperDiagnostics(),
        getProviderManagerState(),
      ]);
      res.status(prov.ok ? 200 : 500).json({
        ok: prov.ok,
        message: prov.message,
        piper,
        providers: state.providers,
        manager: state.config,
      });
    })
  );

  router.post(
    '/providers/piper-local-tts/voices/:voiceId/install',
    asyncHandler(async (req: Request, res: Response) => {
      try {
        const voiceId = String(req.params.voiceId);
        await installPiperVoiceModel(voiceId);
        const [piper, state] = await Promise.all([
          getPiperDiagnostics(),
          getProviderManagerState(),
        ]);
        res.json({ installed: voiceId, piper, providers: state.providers, manager: state.config });
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
      }
    })
  );

  // Piper Local TTS 2.0 Control Studio & Auto-Calibration
  router.get(
    '/providers/piper-local-tts/studio',
    asyncHandler(async (_req: Request, res: Response) => {
      const [capabilities, piper] = await Promise.all([
        getPiperCapabilitiesAudit(),
        getPiperDiagnostics(),
      ]);
      res.json({
        config: store.getPiperStudioConfig(),
        capabilities,
        piper,
        calibrations: store.listPiperVoiceCalibrations(),
        styles: NARRATION_STYLES,
        narratorProfiles: NARRATOR_PROFILES,
        narrativePhases: NARRATIVE_MOVEMENT_PHASES,
        emotions: EMOTION_LIBRARY,
        presets: store.listDirectionPresets(),
      });
    })
  );

  router.put('/providers/piper-local-tts/studio', (req: Request, res: Response) => {
    const patch = (req.body ?? {}) as Partial<PiperStudioConfig>;
    const updated = store.savePiperStudioConfig(patch);
    res.json({ ok: true, config: updated });
  });

  router.post('/providers/piper-local-tts/studio/reset', (_req: Request, res: Response) => {
    const config = store.resetPiperStudioConfig();
    res.json({ ok: true, config });
  });

  router.post(
    '/providers/piper-local-tts/studio/test',
    asyncHandler(async (req: Request, res: Response) => {
      const { voiceId, sampleText, configOverride, compareStyles } = (req.body ?? {}) as {
        voiceId?: string;
        sampleText?: string;
        configOverride?: Partial<PiperStudioConfig>;
        compareStyles?: string[];
      };

      const state = await getProviderManagerState();
      const piperInfo = state.providers.find((p) => p.id === 'piper-local-tts');
      const adapter = defaultProviderRegistry['piper-local-tts'];
      if (!piperInfo || !adapter) {
        res.status(404).json({ ok: false, error: 'Provedor Piper local indisponível.' });
        return;
      }

      const saved = store.getPiperStudioConfig();
      const effectiveStudio: PiperStudioConfig = {
        ...saved,
        ...(configOverride ?? {}),
        advancedParams: {
          ...saved.advancedParams,
          ...(configOverride?.advancedParams ?? {}),
        },
      };

      const textToSpeak =
        sampleText?.trim() ||
        'A noite caiu sobre o cais em silêncio. Clara abriu o diário datado de 14/05/1928 — será que alguém ainda vigiava o corredor?';

      if (Array.isArray(compareStyles) && compareStyles.length > 0) {
        const samples = [];
        for (const st of compareStyles.slice(0, 8)) {
          const preview = await synthesizePiperStudioPreview({
            studio: effectiveStudio,
            provider: adapter,
            providerInfo: piperInfo,
            sampleText: textToSpeak,
            voiceId: voiceId || effectiveStudio.defaultVoiceId,
            styleOverride: st,
          });
          samples.push({ styleId: st, ...preview });
        }
        res.json({ ok: true, samples });
        return;
      }

      const preview = await synthesizePiperStudioPreview({
        studio: effectiveStudio,
        provider: adapter,
        providerInfo: piperInfo,
        sampleText: textToSpeak,
        voiceId: voiceId || effectiveStudio.defaultVoiceId,
      });

      res.json({
        ok: true,
        ...preview,
      });
    })
  );

  router.post(
    '/providers/piper-local-tts/calibrate',
    asyncHandler(async (req: Request, res: Response) => {
      const { voiceId, sampleText } = (req.body ?? {}) as {
        voiceId?: string;
        sampleText?: string;
      };
      const targetVoice = voiceId || store.getPiperStudioConfig().defaultVoiceId || 'pt_BR-edresson-low';
      const result = await runPiperVoiceCalibration({
        voiceId: targetVoice,
        sampleText,
      });
      store.savePiperVoiceCalibration(result);
      res.json({ ok: true, calibration: result });
    })
  );

  router.put('/providers/piper-local-tts/calibrations/:voiceId/select', (req: Request, res: Response) => {
    const voiceId = String(req.params.voiceId);
    const { candidateId } = (req.body ?? {}) as { candidateId?: string };
    if (!candidateId) {
      res.status(400).json({ error: 'candidateId é obrigatório.' });
      return;
    }
    const updated = store.selectPiperCalibrationCandidate(voiceId, candidateId);
    if (!updated) {
      res.status(404).json({ error: 'Calibração ou perfil candidato não encontrado.' });
      return;
    }
    res.json({
      ok: true,
      calibration: updated,
      studioConfig: store.getPiperStudioConfig(),
    });
  });

  router.post(
    '/providers/:id/test-synthesis',
    asyncHandler(async (req: Request, res: Response) => {
      const providerId = String(req.params.id);
      const { voiceId, narrationStyle, text, language } = (req.body ?? {}) as {
        voiceId?: string;
        narrationStyle?: string;
        text?: string;
        language?: string;
      };

      if (providerId === 'piper-local-tts') {
        const testRes = await testPiperSynthesis(voiceId || 'pt_BR-edresson-low', text);
        const piper = await getPiperDiagnostics();
        if (!testRes.ok) {
          res.status(422).json({
            ok: false,
            error: testRes.error || 'Falha no teste de síntese local do Piper.',
            piper,
            result: testRes,
          });
          return;
        }
        res.json({
          ok: true,
          providerId,
          voiceId: testRes.voiceId,
          durationSec: testRes.durationSec,
          sizeBytes: testRes.sizeBytes,
          sampleRate: testRes.sampleRate,
          audioBase64: testRes.audioBase64,
          mimeType: 'audio/wav',
          piper,
        });
        return;
      }

      const adapter = defaultProviderRegistry[providerId];
      if (!adapter) {
        res.status(404).json({ ok: false, error: `Provedor desconhecido: ${providerId}` });
        return;
      }

      if (adapter.checkCapability) {
        const cap = await adapter.checkCapability({ language: language || 'pt-BR', voiceId });
        if (!cap.ok) {
          res.status(400).json({ ok: false, error: cap.reason });
          return;
        }
      }

      const sampleText =
        text?.trim() ||
        'Voz de Epona. Teste real de voz para produção contínua de audiolivros.';

      try {
        const synth = await adapter.synthesize({
          providerId,
          voiceId: voiceId || 'Kore',
          narrationStyle: narrationStyle || 'Narração literária clara e natural.',
          text: sampleText,
          segmentIndex: 0,
          chapterTitle: 'Teste de Voz',
          language: language || 'pt-BR',
        });

        const tmpDir = path.resolve(process.cwd(), 'data', 'tmp_tests');
        fs.mkdirSync(tmpDir, { recursive: true });
        const tmpFile = path.join(tmpDir, `voice_test_${Date.now()}.${synth.extension}`);
        fs.writeFileSync(tmpFile, synth.audioBuffer);
        try {
          const check = await validateSegmentAudioFile(tmpFile, 6);
          if (!check.valid) {
            res.status(422).json({
              ok: false,
              error: check.reasonMessage || 'Áudio de teste reprovado na validação.',
            });
            return;
          }
          res.json({
            ok: true,
            providerId,
            voiceId: voiceId || 'Kore',
            durationSec: check.durationSec,
            sizeBytes: check.sizeBytes,
            sampleRate: check.sampleRate,
            audioBase64: synth.audioBuffer.toString('base64'),
            mimeType: synth.extension === 'mp3' ? 'audio/mpeg' : 'audio/wav',
          });
        } finally {
          try {
            if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
          } catch {
            // ignore
          }
        }
      } catch (err) {
        const classified = classifyTtsError(err);
        res.status(classified.httpStatus || 500).json({
          ok: false,
          code: classified.category,
          error: classified.message,
        });
      }
    })
  );

  router.put('/providers/:id/fallback-auth', async (req: Request, res: Response) => {
    try {
      const providerId = String(req.params.id);
      const { authorized } = req.body as { authorized?: boolean };
      const providers = await listProviders();
      const target = providers.find((p) => p.id === providerId);
      if (!target) {
        res.status(404).json({ error: 'Provedor não encontrado.' });
        return;
      }

      if (authorized && (!target.isFreeFallbackEligible || target.costTier !== 'free_or_low_cost')) {
        res.status(400).json({
          error:
            'Apenas provedores gratuitos/baixo custo configurados podem ser autorizados como alternativa automática. Provedores pagos nunca são migrados automaticamente.',
        });
        return;
      }

      store.setProviderFallbackAuthorization(providerId, Boolean(authorized));
      const state = await getProviderManagerState();
      res.json({ providers: state.providers, manager: state.config });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  async function processImportedBookBuffer(params: {
    buffer: Buffer;
    originalFilename: string;
    title?: string;
    author?: string;
    language?: string;
    deviceId?: string | null;
    res: Response;
  }): Promise<void> {
    const { buffer, originalFilename, title, author, language, deviceId, res } = params;
    try {
      if (!buffer || buffer.length === 0) {
        res.status(400).json({
          success: false,
          error: {
            code: 'EMPTY_FILE',
            message: 'O arquivo enviado está vazio (0 bytes).',
          },
        });
        return;
      }

      let extracted: Awaited<ReturnType<typeof extractBookFromFile>>;
      try {
        extracted = await extractBookFromFile(buffer, originalFilename, {
          title,
          author,
          language,
        });
      } catch (extractErr) {
        const message =
          extractErr instanceof Error ? extractErr.message : 'Falha ao extrair texto do arquivo.';
        const isUnsupported = message.toLowerCase().includes('formato não suportado');
        res.status(isUnsupported ? 415 : 422).json({
          success: false,
          error: {
            code: isUnsupported ? 'UNSUPPORTED_FORMAT' : 'IMPORT_EXTRACTION_FAILED',
            message,
          },
        });
        return;
      }

      if (!extracted.validation.valid) {
        res.status(422).json({
          success: false,
          error: {
            code: 'IMPORT_VALIDATION_FAILED',
            message:
              extracted.validation.errors[0] ||
              'Falha na validação do conteúdo extraído.',
          },
          validation: extracted.validation,
        });
        return;
      }

      const bookId = `book_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const bookDir = getBookDir(bookId);
      const safeOriginal = sanitizeFilename(originalFilename);
      const sourcePath = path.join(bookDir, `source_${safeOriginal}`);
      const fullTextPath = path.join(bookDir, 'book.txt');

      writeFileAtomic(sourcePath, buffer);
      writeFileAtomic(fullTextPath, extracted.fullText);

      const book: BookRecord = {
        id: bookId,
        title: extracted.title,
        author: extracted.author,
        language: extracted.language,
        sourceFormat: extracted.sourceFormat,
        originalFilename,
        fileSizeBytes: buffer.length,
        extractionMethod: extracted.extractionMethod,
        ocrUsed: extracted.ocrUsed,
        wordCount: extracted.validation.wordCount,
        charCount: extracted.validation.charCount,
        estimatedPages: extracted.validation.estimatedPages,
        validationStatus: extracted.validation.status,
        validationWarnings: extracted.warnings,
        textHash: computeTextHash(extracted.fullText),
        fullTextPath,
        chapters: extracted.chapters,
        previewStart: extracted.validation.previewStart,
        previewEnd: extracted.validation.previewEnd,
        status: 'imported',
        deviceId: deviceId ?? null,
        createdAt: new Date().toISOString(),
      };

      store.insertBook(book);
      res.status(201).json({
        success: true,
        message: 'Livro importado com sucesso.',
        book,
        validation: extracted.validation,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Erro interno ao importar livro.';
      res.status(500).json({
        success: false,
        error: {
          code: 'IMPORT_INTERNAL_ERROR',
          message,
        },
      });
    }
  }

  router.post(
    '/books/import',
    (req: Request, res: Response, next: NextFunction) => {
      upload.single('file')(req, res, (uploadErr: unknown) => {
        if (!uploadErr) {
          next();
          return;
        }
        const errObj = uploadErr as { name?: string; code?: string; message?: string };
        if (errObj?.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({
            success: false,
            error: {
              code: 'FILE_TOO_LARGE',
              message: 'O arquivo enviado excede o limite máximo permitido de 60 MB.',
            },
          });
          return;
        }
        if (errObj?.code === 'LIMIT_UNEXPECTED_FILE') {
          res.status(400).json({
            success: false,
            error: {
              code: 'INVALID_FILE_FIELD',
              message: 'Campo de arquivo inválido no formulário. Envie o livro no campo "file".',
            },
          });
          return;
        }
        res.status(400).json({
          success: false,
          error: {
            code: errObj?.code || 'UPLOAD_ERROR',
            message: `Falha ao processar o envio do arquivo: ${errObj?.message || 'formato multipart inválido.'}`,
          },
        });
      });
    },
    asyncHandler(async (req: Request, res: Response) => {
      if (!req.file) {
        res.status(400).json({
          success: false,
          error: {
            code: 'MISSING_FILE',
            message: 'Nenhum arquivo enviado.',
          },
        });
        return;
      }

      if (req.file.size === 0 || req.file.buffer.length === 0) {
        res.status(400).json({
          success: false,
          error: {
            code: 'EMPTY_FILE',
            message: 'O arquivo enviado está vazio (0 bytes).',
          },
        });
        return;
      }

      const originalFilename = decodeMulterFilename(req.file.originalname);
      const titleOverride =
        typeof req.body?.title === 'string' ? req.body.title : undefined;
      const authorOverride =
        typeof req.body?.author === 'string' ? req.body.author : undefined;
      const languageOverride =
        typeof req.body?.language === 'string' ? req.body.language : undefined;

      await processImportedBookBuffer({
        buffer: req.file.buffer,
        originalFilename,
        title: titleOverride,
        author: authorOverride,
        language: languageOverride,
        deviceId: extractRequestDeviceId(req),
        res,
      });
    })
  );

  router.all('/books/import', (req: Request, res: Response) => {
    res.setHeader('Allow', 'POST');
    res.status(405).json({
      success: false,
      error: {
        code: 'METHOD_NOT_ALLOWED',
        message: `Método ${req.method} não permitido em /api/books/import. Utilize POST com multipart/form-data.`,
      },
    });
  });

  router.post('/books/import/chunked/init', (req: Request, res: Response) => {
    cleanupStaleChunkSessions();
    const body = (req.body ?? {}) as {
      filename?: string;
      totalSize?: number;
      totalChunks?: number;
      title?: string;
      author?: string;
      language?: string;
    };

    const rawName = typeof body.filename === 'string' ? body.filename.trim() : '';
    const originalFilename = path.basename(rawName || '');
    const ext = path.extname(originalFilename).toLowerCase().replace('.', '');
    if (!originalFilename) {
      res.status(400).json({
        success: false,
        error: { code: 'MISSING_FILENAME', message: 'Nome do arquivo é obrigatório.' },
      });
      return;
    }
    if (!SUPPORTED_BOOK_EXTENSIONS.has(ext)) {
      res.status(415).json({
        success: false,
        error: {
          code: 'UNSUPPORTED_FORMAT',
          message: `Formato não suportado (.${ext || 'desconhecido'}). Formatos aceitos: PDF, EPUB, DOCX, TXT, MD e HTML.`,
        },
      });
      return;
    }

    const totalSize = Number(body.totalSize);
    const totalChunks = Number(body.totalChunks);
    if (!Number.isInteger(totalSize) || totalSize <= 0) {
      res.status(400).json({
        success: false,
        error: { code: 'EMPTY_FILE', message: 'O arquivo selecionado está vazio (0 bytes).' },
      });
      return;
    }
    if (totalSize > MAX_BOOK_UPLOAD_BYTES) {
      res.status(413).json({
        success: false,
        error: {
          code: 'FILE_TOO_LARGE',
          message: 'O arquivo enviado excede o limite máximo permitido de 60 MB.',
        },
      });
      return;
    }
    if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > 64) {
      res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_CHUNK_COUNT',
          message: 'Quantidade de partes inválida para envio segmentado.',
        },
      });
      return;
    }

    const uploadId = crypto.randomUUID();
    const sessionDir = resolveChunkSessionDir(uploadId);
    if (!sessionDir) {
      res.status(500).json({
        success: false,
        error: { code: 'UPLOAD_INIT_FAILED', message: 'Falha ao iniciar sessão de envio.' },
      });
      return;
    }

    fs.mkdirSync(sessionDir, { recursive: true });
    writeFileAtomic(
      path.join(sessionDir, 'meta.json'),
      JSON.stringify({
        uploadId,
        originalFilename,
        totalSize,
        totalChunks,
        title: typeof body.title === 'string' ? body.title : undefined,
        author: typeof body.author === 'string' ? body.author : undefined,
        language: typeof body.language === 'string' ? body.language : undefined,
        deviceId: extractRequestDeviceId(req),
        createdAt: Date.now(),
      })
    );

    res.status(201).json({
      success: true,
      uploadId,
      chunkSizeBytes: CHUNK_BOOK_UPLOAD_BYTES,
    });
  });

  router.post(
    '/books/import/chunked/:uploadId/chunk/:index',
    (req: Request, res: Response, next: NextFunction) => {
      chunkUpload.single('chunk')(req, res, (uploadErr: unknown) => {
        if (!uploadErr) {
          next();
          return;
        }
        const errObj = uploadErr as { code?: string; message?: string };
        if (errObj?.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({
            success: false,
            error: { code: 'CHUNK_TOO_LARGE', message: 'Parte do arquivo excede 8 MB.' },
          });
          return;
        }
        res.status(400).json({
          success: false,
          error: {
            code: errObj?.code || 'CHUNK_UPLOAD_ERROR',
            message: errObj?.message || 'Falha ao receber parte do arquivo.',
          },
        });
      });
    },
    (req: Request, res: Response) => {
      const sessionDir = resolveChunkSessionDir(String(req.params.uploadId || ''));
      if (!sessionDir || !fs.existsSync(path.join(sessionDir, 'meta.json'))) {
        res.status(404).json({
          success: false,
          error: { code: 'UPLOAD_SESSION_NOT_FOUND', message: 'Sessão de envio expirada ou inexistente.' },
        });
        return;
      }

      const meta = JSON.parse(fs.readFileSync(path.join(sessionDir, 'meta.json'), 'utf8')) as {
        totalChunks: number;
        totalSize: number;
      };
      const index = Number(req.params.index);
      if (!Number.isInteger(index) || index < 0 || index >= meta.totalChunks) {
        res.status(400).json({
          success: false,
          error: { code: 'INVALID_CHUNK_INDEX', message: 'Índice de parte inválido.' },
        });
        return;
      }

      if (!req.file || req.file.buffer.length === 0) {
        res.status(400).json({
          success: false,
          error: { code: 'EMPTY_CHUNK', message: 'Parte do arquivo recebida sem dados.' },
        });
        return;
      }

      writeFileAtomic(path.join(sessionDir, `part_${index}.bin`), req.file.buffer);
      res.json({
        success: true,
        uploadId: req.params.uploadId,
        index,
        bytesReceived: req.file.buffer.length,
      });
    }
  );

  router.post(
    '/books/import/chunked/:uploadId/complete',
    asyncHandler(async (req: Request, res: Response) => {
      const sessionDir = resolveChunkSessionDir(String(req.params.uploadId || ''));
      const metaPath = sessionDir ? path.join(sessionDir, 'meta.json') : '';
      if (!sessionDir || !fs.existsSync(metaPath)) {
        res.status(404).json({
          success: false,
          error: { code: 'UPLOAD_SESSION_NOT_FOUND', message: 'Sessão de envio expirada ou inexistente.' },
        });
        return;
      }

      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
          originalFilename: string;
          totalSize: number;
          totalChunks: number;
          title?: string;
          author?: string;
          language?: string;
          deviceId?: string | null;
        };

        const parts: Buffer[] = [];
        let assembledSize = 0;
        for (let i = 0; i < meta.totalChunks; i++) {
          const partPath = path.join(sessionDir, `part_${i}.bin`);
          if (!fs.existsSync(partPath)) {
            res.status(400).json({
              success: false,
              error: {
                code: 'MISSING_UPLOAD_CHUNK',
                message: `Parte ${i + 1} de ${meta.totalChunks} está ausente.`,
              },
            });
            return;
          }
          const partBuf = fs.readFileSync(partPath);
          assembledSize += partBuf.length;
          if (assembledSize > MAX_BOOK_UPLOAD_BYTES) {
            res.status(413).json({
              success: false,
              error: {
                code: 'FILE_TOO_LARGE',
                message: 'O arquivo montado excede o limite máximo permitido de 60 MB.',
              },
            });
            return;
          }
          parts.push(partBuf);
        }

        if (assembledSize !== meta.totalSize) {
          res.status(400).json({
            success: false,
            error: {
              code: 'UPLOAD_SIZE_MISMATCH',
              message: `Tamanho recebido (${assembledSize} bytes) diverge do arquivo original (${meta.totalSize} bytes).`,
            },
          });
          return;
        }

        const fullBuffer = Buffer.concat(parts, assembledSize);
        await processImportedBookBuffer({
          buffer: fullBuffer,
          originalFilename: meta.originalFilename,
          title: meta.title,
          author: meta.author,
          language: meta.language,
          deviceId: meta.deviceId ?? extractRequestDeviceId(req),
          res,
        });
      } finally {
        try {
          fs.rmSync(sessionDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup failure
        }
      }
    })
  );

  router.post('/books/import-text', (req: Request, res: Response) => {
    try {
      const { title, author, language, text } = req.body as {
        title?: string;
        author?: string;
        language?: string;
        text?: string;
      };

      if (typeof text !== 'string' || !text.trim()) {
        res.status(400).json({ error: 'Cole o texto integral do livro antes de importar.' });
        return;
      }

      const extracted = extractBookFromPastedText(
        text,
        title || 'Livro Colado',
        author || 'Autor não informado',
        language || 'pt-BR'
      );

      if (!extracted.validation.valid) {
        res.status(422).json({
          error: extracted.validation.errors[0] || 'Conteúdo inválido para conversão.',
          validation: extracted.validation,
        });
        return;
      }

      const bookId = `book_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const bookDir = getBookDir(bookId);
      const fullTextPath = path.join(bookDir, 'book.txt');
      writeFileAtomic(fullTextPath, extracted.fullText);

      const book: BookRecord = {
        id: bookId,
        title: extracted.title,
        author: extracted.author,
        language: extracted.language,
        sourceFormat: 'text',
        originalFilename: `${sanitizeFilename(extracted.title)}.txt`,
        fileSizeBytes: Buffer.byteLength(extracted.fullText, 'utf8'),
        extractionMethod: 'pasted',
        ocrUsed: false,
        wordCount: extracted.validation.wordCount,
        charCount: extracted.validation.charCount,
        estimatedPages: extracted.validation.estimatedPages,
        validationStatus: extracted.validation.status,
        validationWarnings: extracted.warnings,
        textHash: computeTextHash(extracted.fullText),
        fullTextPath,
        chapters: extracted.chapters,
        previewStart: extracted.validation.previewStart,
        previewEnd: extracted.validation.previewEnd,
        deviceId: extractRequestDeviceId(req),
        createdAt: new Date().toISOString(),
      };

      store.insertBook(book);
      res.status(201).json({ book, validation: extracted.validation });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  router.get('/books', (req: Request, res: Response) => {
    const reqDeviceId = extractRequestDeviceId(req);
    res.json({ books: store.listBooks(reqDeviceId) });
  });

  router.get('/books/:id', (req: Request, res: Response) => {
    const book = store.getBook(String(req.params.id));
    if (!book) {
      res.status(404).json({ error: 'Livro não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(book.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este livro em outro dispositivo.' });
      return;
    }
    const includeText = req.query.includeText === '1';
    const fullText =
      includeText && fs.existsSync(book.fullTextPath)
        ? fs.readFileSync(book.fullTextPath, 'utf8')
        : undefined;
    res.json({ book, fullText });
  });

  // Paginated/windowed UTF-8 text slice so 50h+ books open instantaneously in the reader
  router.get('/books/:id/text-chunk', asyncHandler(async (req: Request, res: Response) => {
    const book = store.getBook(String(req.params.id));
    if (!book) {
      res.status(404).json({ error: 'Livro não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(book.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este livro em outro dispositivo.' });
      return;
    }
    if (!book.fullTextPath || !fs.existsSync(book.fullTextPath)) {
      res.json({
        bookId: book.id,
        totalChars: book.charCount,
        offset: 0,
        limit: 0,
        nextOffset: null,
        hasMore: false,
        text: book.previewStart || '',
      });
      return;
    }

    const reqOffset = Math.max(0, Math.floor(Number(req.query.offset ?? 0) || 0));
    const reqLimit = Math.max(
      1024,
      Math.min(200_000, Math.floor(Number(req.query.limit ?? 80_000) || 80_000))
    );

    const stream = fs.createReadStream(book.fullTextPath, {
      encoding: 'utf8',
      highWaterMark: 64 * 1024,
    });
    let charPos = 0;
    const chunks: string[] = [];
    let collected = 0;
    let reachedEnd = true;

    try {
      for await (const chunk of stream as AsyncIterable<string>) {
        const chunkLen = chunk.length;
        const chunkEnd = charPos + chunkLen;
        if (chunkEnd <= reqOffset) {
          charPos = chunkEnd;
          continue;
        }
        const localStart = Math.max(0, reqOffset - charPos);
        const remainingNeeded = reqLimit - collected;
        const localEnd = Math.min(chunkLen, localStart + remainingNeeded);
        if (localEnd > localStart) {
          const piece = chunk.slice(localStart, localEnd);
          chunks.push(piece);
          collected += piece.length;
        }
        charPos = chunkEnd;
        if (collected >= reqLimit) {
          reachedEnd = false;
          stream.destroy();
          break;
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
        throw err;
      }
    }

    const text = chunks.join('');
    const nextOffset = reqOffset + text.length;
    const hasMore = !reachedEnd || nextOffset < book.charCount;

    res.json({
      bookId: book.id,
      totalChars: Math.max(book.charCount, nextOffset),
      offset: reqOffset,
      limit: reqLimit,
      nextOffset: hasMore ? nextOffset : null,
      hasMore,
      text,
    });
  }));

  router.get('/covers/preset/:key', asyncHandler(async (req: Request, res: Response) => {
    const key = String(req.params.key || '').trim();
    const cover = await getOrCreateCoverThumbnail(key);
    if (!cover || !fs.existsSync(cover.filePath)) {
      res.status(404).json({ error: 'Capa não encontrada.' });
      return;
    }
    const stat = fs.statSync(cover.filePath);
    const etag = `W/"cover-${key}-${stat.size}-${Math.floor(stat.mtimeMs)}"`;
    res.removeHeader('Pragma');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('ETag', etag);
    res.setHeader('Content-Type', cover.mimeType);
    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }
    res.setHeader('Content-Length', String(stat.size));
    fs.createReadStream(cover.filePath).pipe(res);
  }));

  router.patch('/books/:id/metadata', (req: Request, res: Response) => {
    const bookId = String(req.params.id);
    const existingBook = store.getBook(bookId);
    if (!existingBook) {
      res.status(404).json({ error: 'Livro não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(existingBook.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este livro em outro dispositivo.' });
      return;
    }
    const { seriesId, isFavorite } = req.body as {
      seriesId?: string | null;
      isFavorite?: boolean;
    };
    const updated = store.updateBookMetadata(bookId, { seriesId, isFavorite });
    if (!updated) {
      res.status(404).json({ error: 'Livro não encontrado.' });
      return;
    }
    res.json({ book: updated });
  });

  router.delete('/books/:id', (req: Request, res: Response) => {
    const bookId = String(req.params.id);
    const book = store.getBook(bookId);
    if (!book) {
      res.status(404).json({ error: 'Livro não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(book.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este livro em outro dispositivo.' });
      return;
    }
    const jobs = store.listJobs().filter((j) => j.bookId === bookId);
    for (const j of jobs) {
      jobRunner.stopJobForDeletion(j.id);
    }
    store.deleteBook(bookId);
    res.json({ deleted: true });
  });

  router.post('/jobs/estimate', asyncHandler(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      bookId?: string;
      jobId?: string;
      wordCount?: number;
      charCount?: number;
      chapterCount?: number;
      providerId?: string;
      narrationSpeed?: number;
      useDirection?: boolean;
      useSoundtrack?: boolean;
      soundtrackMode?: string;
      productionMode?: 'audiobook_only' | 'audiobook_and_video';
      videoConfig?: Partial<JobVideoConfig> | null;
      outputFormat?: 'mp3' | 'wav';
      sampleRate?: number;
      bitDepth?: number;
      channels?: number;
      clientFreeBytes?: number;
    };

    const reqDeviceId = extractRequestDeviceId(req);
    const existingJob = body.jobId ? store.getJob(String(body.jobId)) : null;
    if (existingJob && !isAllowedDeviceOwner(existingJob.deviceId, reqDeviceId)) {
      res.status(403).json({ error: 'Acesso não autorizado a este trabalho em outro dispositivo.' });
      return;
    }
    const book = body.bookId
      ? store.getBook(String(body.bookId))
      : existingJob
        ? store.getBook(existingJob.bookId)
        : null;
    if (book && !isAllowedDeviceOwner(book.deviceId, reqDeviceId)) {
      res.status(403).json({ error: 'Acesso não autorizado a este livro em outro dispositivo.' });
      return;
    }
    const checkpoint = existingJob ? getProgressiveCheckpointSummary(existingJob.id) : null;
    const managerState = await getProviderManagerState();
    const selectedProviderId = body.providerId || existingJob?.providerId || managerState.config.primaryProviderId;
    const providerInfo = managerState.providers.find((p) => p.id === selectedProviderId);
    const segOpts = getRecommendedSegmentationOptions(providerInfo?.engineType ?? 'piper_local');

    const estimate = estimateProductionResources({
      book,
      wordCount: body.wordCount,
      charCount: body.charCount,
      chapterCount: body.chapterCount,
      targetSegmentChars: segOpts.targetChars,
      narrationSpeed: typeof body.narrationSpeed === 'number' ? body.narrationSpeed : existingJob?.narrationSpeed ?? 1.0,
      useDirection: Boolean(body.useDirection),
      useSoundtrack: Boolean(body.useSoundtrack),
      soundtrackMode: body.soundtrackMode,
      includeVideo: body.productionMode === 'audiobook_and_video',
      videoResolution: body.videoConfig?.resolution === '1080p' ? '1080p' : '720p',
      videoVisualStyle: body.videoConfig?.visualStyle ?? 'static_cover',
      subtitlesEnabled: Boolean(body.videoConfig?.subtitlesEnabled),
      providerId: selectedProviderId,
      completedSegmentsCount: existingJob?.completedSegments ?? 0,
      committedBytes: checkpoint?.committedBytes ?? 0,
      storageOverrideFreeBytes:
        typeof body.clientFreeBytes === 'number' && body.clientFreeBytes > 0
          ? body.clientFreeBytes
          : undefined,
      outputFormat: body.outputFormat === 'wav' ? 'wav' : body.outputFormat === 'mp3' ? 'mp3' : undefined,
      sampleRate: typeof body.sampleRate === 'number' ? body.sampleRate : undefined,
      bitDepth: typeof body.bitDepth === 'number' ? body.bitDepth : undefined,
      channels: typeof body.channels === 'number' ? body.channels : undefined,
    });

    res.json({ estimate });
  }));

  router.post('/jobs', asyncHandler(async (req: Request, res: Response) => {
    try {
      const {
        bookId,
        providerId,
        voiceId,
        voiceName,
        narrationStyle,
        allowFreeFallback,
        narrationSpeed,
        masteringPreset,
        lovecraftConfig,
        directionConfig,
        soundtrackConfig,
        productionMode,
        videoConfig,
      } = req.body as {
        bookId?: string;
        providerId?: string;
        voiceId?: string;
        voiceName?: string;
        narrationStyle?: string;
        allowFreeFallback?: boolean;
        narrationSpeed?: number;
        masteringPreset?: string;
        lovecraftConfig?: LovecraftConfig | null;
        directionConfig?: NarrativeDirectionSettings | null;
        soundtrackConfig?: Partial<SoundtrackJobConfig> | null;
        productionMode?: 'audiobook_only' | 'audiobook_and_video';
        videoConfig?: Partial<JobVideoConfig> | null;
      };

      if (!bookId) {
        res.status(400).json({ error: 'bookId é obrigatório.' });
        return;
      }

      const book = store.getBook(bookId);
      if (!book) {
        res.status(404).json({ error: 'Livro não encontrado.' });
        return;
      }
      const reqDeviceId = extractRequestDeviceId(req);
      if (!isAllowedDeviceOwner(book.deviceId, reqDeviceId)) {
        res.status(403).json({ error: 'Acesso não autorizado a este livro em outro dispositivo.' });
        return;
      }

      if (!fs.existsSync(book.fullTextPath)) {
        res.status(404).json({ error: 'Arquivo de texto integral do livro não localizado no servidor.' });
        return;
      }

      const managerState = await getProviderManagerState();
      const providers = managerState.providers;
      const selectedProviderId = providerId || managerState.config.primaryProviderId;
      const providerInfo = providers.find((p) => p.id === selectedProviderId);

      if (!providerInfo) {
        res.status(400).json({ error: `Provedor inválido: ${selectedProviderId}` });
        return;
      }

      if (!providerInfo.configured) {
        const missingMsg =
          selectedProviderId === 'external-custom-tts'
            ? 'Provedor externo não configurado. Defina CUSTOM_TTS_ENDPOINT e CUSTOM_TTS_API_KEY nas variáveis de ambiente do servidor.'
            : selectedProviderId === 'piper-local-tts'
              ? 'Motor Piper TTS local não está pronto no servidor. Verifique data/engines/piper.'
              : 'Chave GEMINI_API_KEY não configurada no servidor. Adicione a chave no painel Settings > Secrets para executar a síntese real de voz.';
        res.status(400).json({ error: missingMsg });
        return;
      }

      if (!doesProviderSupportLanguage(providerInfo, book.language) && selectedProviderId !== 'piper-local-tts') {
        res.status(400).json({
          error: `O provedor ${providerInfo.name} não oferece suporte ao idioma ${book.language}.`,
        });
        return;
      }

      const fullText = fs.readFileSync(book.fullTextPath, 'utf8');
      const segOpts = getRecommendedSegmentationOptions(providerInfo.engineType);
      const chunks = segmentBookText(fullText, book.chapters, segOpts);
      if (chunks.length === 0) {
        res.status(422).json({ error: 'Não foi possível segmentar o texto deste livro.' });
        return;
      }

      const now = new Date().toISOString();
      const jobId = `job_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const studioCfg = selectedProviderId === 'piper-local-tts' ? store.getPiperStudioConfig() : null;
      const requestedVoiceId = voiceId || studioCfg?.defaultVoiceId;
      const chosenVoice =
        pickCompatibleVoiceForLanguage(providerInfo, book.language, requestedVoiceId) ??
        providerInfo.voices[0];
      const chosenVoiceId = chosenVoice?.id || requestedVoiceId || 'Kore';
      const chosenVoiceName = voiceName || chosenVoice?.name || chosenVoiceId;

      // For Piper jobs where directionConfig is omitted (undefined), automatically apply
      // active Piper Studio Literary Performance defaults — while honoring explicit `null` or `off`
      // for 100% reversibility.
      const effectiveDirectionConfig: NarrativeDirectionSettings | null =
        directionConfig === undefined && studioCfg
          ? resolvePiperStudioToDirectionSettings(studioCfg)
          : (directionConfig ?? null);
      const effectiveNarrationSpeed =
        typeof narrationSpeed === 'number'
          ? narrationSpeed
          : studioCfg
            ? studioCfg.speed
            : 1.0;

      const resolvedSoundtrackConfig: SoundtrackJobConfig | null = (() => {
        if (soundtrackConfig === null) return null;
        const stStudio = store.getSoundtrackStudioConfig();
        if (soundtrackConfig === undefined) {
          if (!stStudio.enabled || stStudio.mode === 'sem_musica') return null;
          return {
            enabled: stStudio.enabled,
            mode: stStudio.mode,
            intensityPreset: stStudio.intensityPreset,
            categoryId: stStudio.categoryId,
            selectedTrackId: stStudio.selectedTrackId,
            continuityMode: stStudio.continuityMode,
            transitionStyle: stStudio.transitionStyle,
            transitionSec: stStudio.transitionSec,
            voiceVolumeDb: stStudio.voiceVolumeDb,
            musicVolumeDb: stStudio.musicVolumeDb,
            duckingIntensity: stStudio.duckingIntensity,
            vocalPresenceCarve: stStudio.vocalPresenceCarve,
            introFadeSec: stStudio.introFadeSec,
            outroFadeSec: stStudio.outroFadeSec,
            minCueSpanSec: stStudio.minCueSpanSec,
          };
        }
        return {
          enabled: soundtrackConfig.enabled ?? true,
          mode: soundtrackConfig.mode ?? stStudio.mode,
          intensityPreset: soundtrackConfig.intensityPreset ?? stStudio.intensityPreset,
          categoryId: soundtrackConfig.categoryId ?? stStudio.categoryId,
          selectedTrackId: soundtrackConfig.selectedTrackId ?? stStudio.selectedTrackId,
          genre: soundtrackConfig.genre ?? stStudio.genre,
          subgenre: soundtrackConfig.subgenre ?? stStudio.subgenre,
          continuityMode: soundtrackConfig.continuityMode ?? stStudio.continuityMode,
          transitionStyle: soundtrackConfig.transitionStyle ?? stStudio.transitionStyle,
          transitionSec: soundtrackConfig.transitionSec ?? stStudio.transitionSec,
          voiceVolumeDb: soundtrackConfig.voiceVolumeDb ?? stStudio.voiceVolumeDb,
          musicVolumeDb: soundtrackConfig.musicVolumeDb ?? stStudio.musicVolumeDb,
          duckingIntensity: soundtrackConfig.duckingIntensity ?? stStudio.duckingIntensity,
          vocalPresenceCarve:
            soundtrackConfig.vocalPresenceCarve ?? stStudio.vocalPresenceCarve,
          introFadeSec: soundtrackConfig.introFadeSec ?? stStudio.introFadeSec,
          outroFadeSec: soundtrackConfig.outroFadeSec ?? stStudio.outroFadeSec,
          minCueSpanSec: soundtrackConfig.minCueSpanSec ?? stStudio.minCueSpanSec,
        };
      })();

      if (resolvedSoundtrackConfig && resolvedSoundtrackConfig.enabled && resolvedSoundtrackConfig.mode !== 'sem_musica') {
        const targetSpec = getSoundtrackTrack(resolvedSoundtrackConfig.selectedTrackId);
        const needsDruidicImport =
          resolvedSoundtrackConfig.categoryId === DRUIDIC_CATEGORY_ID ||
          resolvedSoundtrackConfig.selectedTrackId === DRUIDIC_TRACK_ID ||
          Boolean(targetSpec.requiresUserImport);
        if (needsDruidicImport && !getCustomTrackImportStatus(targetSpec.id).imported) {
          res.status(409).json({
            error: `TRACK_REQUIRES_USER_IMPORT: A categoria Música Druídica usa como referência ${DRUIDIC_REFERENCE_URL}, mas exige a importação de um arquivo de áudio local autorizado antes de iniciar a produção.`,
            code: 'TRACK_REQUIRES_USER_IMPORT',
            referenceUrl: DRUIDIC_REFERENCE_URL,
          });
          return;
        }
      }

      const job: JobRecord = {
        id: jobId,
        bookId: book.id,
        bookLanguage: book.language,
        providerId: selectedProviderId,
        originalProviderId: selectedProviderId,
        allowFreeFallback: allowFreeFallback !== undefined ? Boolean(allowFreeFallback) : true,
        pendingFallback: null,
        voiceId: chosenVoiceId,
        voiceName: chosenVoiceName,
        narrationStyle: narrationStyle || '',
        status: 'queued',
        totalSegments: chunks.length,
        completedSegments: 0,
        failedSegments: 0,
        errorCode: null,
        errorMessage: null,
        retryCount: 0,
        quotaPausedSince: null,
        lastQuotaCheckAt: null,
        nextQuotaCheckAt: null,
        quotaWaitAttempts: 0,
        finalMp3Path: null,
        finalDurationSec: null,
        finalSizeBytes: null,
        finalBitrate: null,
        finalSampleRate: null,
        finalVerified: false,
        playbackPositionSec: 0,
        playbackSpeed: 1.0,
        narrationSpeed: effectiveNarrationSpeed,
        masteringPreset: masteringPreset || 'standard',
        lovecraftConfig: lovecraftConfig ?? null,
        directionConfig: effectiveDirectionConfig,
        soundtrackConfig: resolvedSoundtrackConfig,
        productionMode:
          productionMode === 'audiobook_and_video' ? 'audiobook_and_video' : 'audiobook_only',
        videoConfig:
          productionMode === 'audiobook_and_video'
            ? {
                coverId: videoConfig?.coverId ?? null,
                aspectRatio:
                  videoConfig?.aspectRatio === '9:16' || videoConfig?.aspectRatio === '1:1'
                    ? videoConfig.aspectRatio
                    : '16:9',
                resolution: videoConfig?.resolution === '1080p' ? '1080p' : '720p',
                framingMode:
                  videoConfig?.framingMode === 'fill' || videoConfig?.framingMode === 'blur'
                    ? videoConfig.framingMode
                    : 'fit',
                visualStyle: (videoConfig?.visualStyle ?? 'cover_info_card') as VideoVisualStyle,
                subtitlesEnabled: Boolean(videoConfig?.subtitlesEnabled),
                genre: videoConfig?.genre ?? soundtrackConfig?.genre ?? undefined,
                subgenre: videoConfig?.subgenre ?? soundtrackConfig?.subgenre ?? undefined,
                collectionName: videoConfig?.collectionName ?? undefined,
                overlayOptions: videoConfig?.overlayOptions ?? {
                  showTitle: true,
                  showAuthor: true,
                  showNarrator: true,
                  showCollection: true,
                  showBrandMark: true,
                },
              }
            : null,
        linkedVideoJobId: null,
        deviceId: reqDeviceId ?? book.deviceId ?? null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      };

      const segments: SegmentRecord[] = chunks.map((chunk) => ({
        id: `seg_${jobId}_${String(chunk.segmentIndex).padStart(5, '0')}`,
        jobId,
        segmentIndex: chunk.segmentIndex,
        chapterTitle: chunk.chapterTitle,
        textContent: chunk.textContent,
        textHash: chunk.textHash,
        charCount: chunk.charCount,
        wordCount: chunk.wordCount,
        status: 'pending',
        attempts: 0,
        lastError: null,
        lastErrorCode: null,
        audioPath: null,
        durationSec: null,
        sizeBytes: null,
        rmsLevel: null,
        verified: false,
        updatedAt: now,
      }));

      if (!store.getBook(book.id)) {
        res.status(404).json({ error: 'Livro não encontrado ou removido durante o preparo.' });
        return;
      }

      store.createJobWithSegments(job, segments);

      if (
        effectiveDirectionConfig &&
        effectiveDirectionConfig.actingMode !== 'off' &&
        effectiveDirectionConfig.userMode !== 'simples'
      ) {
        const existingPlan = store.getBookDirectionPlan(book.id);
        if (existingPlan && existingPlan.characters.length > 0) {
          for (const ch of existingPlan.characters) {
            store.saveJobCharacter({
              jobId,
              name: ch.name,
              role: ch.role,
              voiceId: ch.assignedVoiceId || chosenVoiceId,
              voiceName: ch.assignedVoiceName || chosenVoiceName,
              description: ch.vocalNotes,
            });
          }
        }
      }

      store.addJobEvent(
        jobId,
        'info',
        'JOB_CREATED',
        `Trabalho criado com ${chunks.length} segmento(s) interno(s) usando ${providerInfo.name} (${chosenVoiceName}).`
      );

      jobRunner.enqueue(jobId);

      res.status(201).json({
        job: store.getJob(jobId),
        segmentsCount: segments.length,
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  }));

  router.get('/jobs', (req: Request, res: Response) => {
    const reqDeviceId = extractRequestDeviceId(req);
    res.json({ jobs: store.listJobs(reqDeviceId) });
  });

  router.get('/jobs/:id', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    const job = store.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }

    const hasPaginationQuery =
      req.query.segmentLimit !== undefined ||
      req.query.segmentOffset !== undefined ||
      req.query.segmentStatus !== undefined;

    let rawSegments: SegmentRecord[];
    let segmentsTotal = job.totalSegments;
    if (hasPaginationQuery) {
      const offset = Number(req.query.segmentOffset ?? 0) || 0;
      const limit = Number(req.query.segmentLimit ?? 200) || 200;
      const statusRaw = req.query.segmentStatus ? String(req.query.segmentStatus) : undefined;
      const validStatus =
        statusRaw === 'pending' ||
        statusRaw === 'processing' ||
        statusRaw === 'completed' ||
        statusRaw === 'failed'
          ? (statusRaw as SegmentStatus)
          : undefined;
      const page = store.listSegmentsPaginated(jobId, offset, limit, validStatus);
      rawSegments = page.segments;
      segmentsTotal = page.total;
    } else {
      rawSegments = store.listSegments(jobId);
      segmentsTotal = rawSegments.length;
    }

    const segments = rawSegments.map((s) => ({
      id: s.id,
      segmentIndex: s.segmentIndex,
      chapterTitle: s.chapterTitle,
      charCount: s.charCount,
      wordCount: s.wordCount,
      status: s.status,
      attempts: s.attempts,
      lastError: s.lastError,
      lastErrorCode: s.lastErrorCode,
      durationSec: s.durationSec,
      sizeBytes: s.sizeBytes,
      verified: s.verified,
      textPreview: s.textContent.slice(0, 140),
    }));
    const events = store.listJobEvents(jobId, 80);
    const linkedVideoJob = job.linkedVideoJobId
      ? store.getVideoJob(job.linkedVideoJobId)
      : null;

    res.json({
      job,
      segments,
      segmentsTotal,
      events,
      linkedVideoJob,
    });
  });

  router.get('/jobs/:id/playback-index', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    if (!jobId || !/^[a-zA-Z0-9_-]+$/.test(jobId)) {
      res.status(403).json({ error: 'Identificador de audiolivro inválido.' });
      return;
    }
    const existingJob = store.getJob(jobId);
    if (!existingJob) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(existingJob.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }
    const speedParam = Number(req.query.speed);
    const forceRebuild = req.query.rebuild === '1';
    const index = getOrBuildPlaybackIndex(jobId, {
      forceRebuild,
      playbackSpeed: Number.isFinite(speedParam) && speedParam > 0 ? speedParam : undefined,
    });
    if (!index) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }

    const timeSecParam = req.query.timeSec !== undefined ? Number(req.query.timeSec) : NaN;
    const seekTarget = Number.isFinite(timeSecParam)
      ? findSegmentAtTime(index.segments, timeSecParam)
      : undefined;

    const etag = `W/"pidx-${index.signature}-${index.adaptiveBuffer.speedMultiplier.toFixed(2)}"`;
    res.removeHeader('Pragma');
    res.setHeader('Cache-Control', 'private, max-age=15');
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag && seekTarget === undefined) {
      res.status(304).end();
      return;
    }

    res.json({
      index,
      seekTarget: seekTarget
        ? {
            segmentIndex: seekTarget[0],
            startSec: seekTarget[1],
            endSec: seekTarget[2],
            offsetInSegmentSec: Math.max(0, timeSecParam - seekTarget[1]),
          }
        : undefined,
    });
  });

  router.get('/system/resources', (_req: Request, res: Response) => {
    const hardware = getHardwareRuntimeProfile();
    const cache = getSegmentCacheStats();
    const playbackCache = getPlaybackCacheStats();
    res.json({
      hardware,
      cache,
      playbackCache,
      maxTargetHours: MAX_TARGET_AUDIOBOOK_HOURS,
    });
  });

  router.post('/system/cache/clear', (_req: Request, res: Response) => {
    const removed = clearSegmentCache();
    const removedPlayback = clearAllPlaybackCache();
    res.json({
      ok: true,
      removed,
      removedPlayback,
      cache: getSegmentCacheStats(),
      playbackCache: getPlaybackCacheStats(),
    });
  });

  router.get('/system/performance', (_req: Request, res: Response) => {
    res.json({ performance: getSystemPerformanceSnapshot() });
  });

  const buildUltraPerformancePayload = () => {
    const speedConfig = loadSpeedModeConfig();
    const hardwareProbe = probeHardwareAcceleration();
    const workerPool = getPiperWorkerPoolSnapshot();
    const bottleneckReport = buildPipelineBottleneckReport();
    const lastBenchmark = getLastBenchmarkReport();
    const perfSnap = getSystemPerformanceSnapshot();
    const measuredMultiplier =
      lastBenchmark?.winnerMultiplier ??
      speedConfig.calibratedMultiplier ??
      (perfSnap.engines?.find((e) => e.providerId === 'piper-local-tts')?.avgRealtimeFactor ||
        null);
    return {
      speedConfig,
      effectiveWorkerCount: getEffectiveAdaptiveWorkerCount(true),
      effectiveFfmpegThreads: getEffectiveFfmpegThreads(),
      hardwareProbe,
      workerPool,
      bottleneckReport,
      lastBenchmark,
      targetEstimates: buildAudiobookTargetEstimates(measuredMultiplier),
      measuredMultiplier,
      memory: getMemoryTelemetrySnapshot(),
    };
  };

  router.get('/system/performance/ultra', (_req: Request, res: Response) => {
    res.json({ ultra: buildUltraPerformancePayload() });
  });

  router.put('/system/performance/mode', (req: Request, res: Response) => {
    const rawMode = String((req.body as { mode?: string } | undefined)?.mode ?? '').trim();
    if (rawMode !== 'max_speed' && rawMode !== 'balanced' && rawMode !== 'economic') {
      res.status(400).json({
        error: 'Modo de velocidade inválido. Escolha: max_speed, balanced ou economic.',
      });
      return;
    }
    const mode = rawMode as SpeedMode;
    saveSpeedModeConfig({ mode });
    // Dynamically align active pool ceiling without killing running workers mid-sentence
    piperWorkerPool.setMaxWorkersOverride(null);
    res.json({
      ok: true,
      ultra: buildUltraPerformancePayload(),
    });
  });

  router.post('/system/performance/benchmark', async (req: Request, res: Response) => {
    try {
      const requestedVoice = String((req.body as { voiceId?: string } | undefined)?.voiceId ?? '').trim();
      const validVoiceId =
        requestedVoice && PIPER_VOICES.some((v) => v.id === requestedVoice)
          ? requestedVoice
          : undefined;
      const report = await runRealPiperWorkerBenchmark(validVoiceId);
      res.json({
        ok: true,
        report,
        ultra: buildUltraPerformancePayload(),
      });
    } catch (err) {
      res.status(400).json({
        error: (err as Error)?.message || 'Falha ao executar benchmark real do motor Piper.',
      });
    }
  });

  router.post('/system/performance/playback', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      jobId?: string;
      indexLoadMs?: number | null;
      firstAudioMs?: number | null;
      lastSeekMs?: number | null;
      totalDurationSec?: number | null;
    };
    const sample = recordPlaybackPerformanceSample({
      jobId: String(body.jobId ?? ''),
      indexLoadMs: body.indexLoadMs,
      firstAudioMs: body.firstAudioMs,
      lastSeekMs: body.lastSeekMs,
      totalDurationSec: body.totalDurationSec,
    });
    res.json({ ok: true, sample });
  });

  router.get('/jobs/:id/telemetry', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    const job = store.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }
    const telemetry = jobRunner.getJobTelemetry(jobId);
    if (!telemetry) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    res.json({ telemetry });
  });

  router.post('/jobs/:id/storage/cleanup', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    const job = store.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }
    const body = (req.body ?? {}) as { pruneSegments?: boolean };
    const result = cleanupVerifiedJobTempFiles(jobId, {
      pruneSegments: Boolean(body.pruneSegments),
    });
    res.json({
      ok: true,
      ...result,
      telemetry: jobRunner.getJobTelemetry(jobId),
    });
  });

  router.get('/storage/config', (_req: Request, res: Response) => {
    res.json({ storage: getStorageStatusReport() });
  });

  router.put('/storage/config', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      externalStoragePath?: string | null;
      autoPruneCommittedSegments?: boolean;
      exportMode?: 'progressive_mp3' | 'progressive_wav_rf64' | 'keep_segments';
      safetyMarginBytes?: number;
    };
    const saved = saveStorageSettings(body);
    if (!saved.ok) {
      res.status(400).json({ error: saved.error });
      return;
    }
    res.json({ ok: true, storage: saved.report });
  });

  router.post('/storage/test', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { path?: string };
    const probe = probeStoragePath(String(body.path ?? ''));
    if (!probe.writable) {
      res.status(400).json({ ok: false, probe, error: probe.error });
      return;
    }
    res.json({ ok: true, probe });
  });

  router.get('/storage/volumes', (_req: Request, res: Response) => {
    res.json({
      platform: process.platform,
      storageScope: process.platform === 'win32' ? 'local_node' : 'remote_server',
      volumes: listAvailableStorageVolumes(),
    });
  });

  router.post('/storage/migrate', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { targetPath?: string; allowOverwrite?: boolean };
    const targetPath = String(body.targetPath ?? '').trim();
    if (!targetPath) {
      res.status(400).json({ error: 'Informe a pasta de destino para migrar os trabalhos existentes.' });
      return;
    }
    const migrated = migrateJobsToExternalStorage(targetPath, {
      allowOverwrite: Boolean(body.allowOverwrite),
    });
    if (!migrated.ok) {
      res.status(400).json({ error: migrated.error });
      return;
    }
    res.json({
      ok: true,
      result: migrated.result,
      storage: migrated.report,
    });
  });

  router.post('/jobs/:id/pause', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    const existing = store.getJob(jobId);
    if (!existing) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(existing.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }
    const job = jobRunner.pauseJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    res.json({ job });
  });

  router.post('/jobs/:id/cancel', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    const existing = store.getJob(jobId);
    if (!existing) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(existing.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }
    const job = jobRunner.cancelJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    res.json({ job });
  });

  router.post(
    '/jobs/:id/resume',
    asyncHandler(async (req: Request, res: Response) => {
      const jobId = String(req.params.id);
      const existing = store.getJob(jobId);
      if (!existing) {
        res.status(404).json({ error: 'Trabalho não encontrado.' });
        return;
      }
      if (!isAllowedDeviceOwner(existing.deviceId, extractRequestDeviceId(req))) {
        res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
        return;
      }
      const job = await jobRunner.resumeJob(jobId);
      if (!job) {
        res.status(404).json({ error: 'Trabalho não encontrado.' });
        return;
      }
      res.json({ job });
    })
  );

  router.get('/recovery/productions', (req: Request, res: Response) => {
    const reqDeviceId = extractRequestDeviceId(req);
    const productions = listRecoverableProductions(reqDeviceId);
    const persistence = getStoragePersistenceReport();
    res.json({
      productions,
      persistence,
      serverTime: new Date().toISOString(),
    });
  });

  router.get('/jobs/:id/checkpoint', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    if (!jobId || !/^[a-zA-Z0-9_-]+$/.test(jobId)) {
      res.status(400).json({ error: 'Identificador de produção inválido.' });
      return;
    }
    const job = store.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }
    const loaded = loadValidProductionCheckpoint(jobId);
    res.json({
      jobId,
      source: loaded.source,
      backupAvailable: loaded.backupAvailable,
      recoveredFromBackup: loaded.recoveredFromBackup,
      checkpoint: loaded.checkpoint,
    });
  });

  router.post(
    '/jobs/:id/checkpoint/verify',
    asyncHandler(async (req: Request, res: Response) => {
      const jobId = String(req.params.id);
      if (!jobId || !/^[a-zA-Z0-9_-]+$/.test(jobId)) {
        res.status(400).json({ error: 'Identificador de produção inválido.' });
        return;
      }
      const job = store.getJob(jobId);
      if (!job) {
        res.status(404).json({ error: 'Trabalho não encontrado.' });
        return;
      }
      if (!isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
        res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
        return;
      }
      const fullAudioDecodeAll = Boolean((req.body ?? {}).fullAudioDecodeAll);
      const report = await verifyJobRecoveryIntegrity(jobId, { fullAudioDecodeAll });
      res.json({
        ok: true,
        report,
        job: store.getJob(jobId),
      });
    })
  );

  // Progressive device-storage sync manifest & server-temp offload confirmation
  router.get('/jobs/:id/client-sync-manifest', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    if (!jobId || !/^[a-zA-Z0-9_-]+$/.test(jobId)) {
      res.status(403).json({ error: 'Identificador de audiolivro inválido.' });
      return;
    }
    const job = store.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }

    const segments = store
      .listSegments(jobId)
      .filter((s) => s.status === 'completed' && s.verified)
      .map((s) => {
        const segPath = s.audioPath ? path.resolve(s.audioPath) : '';
        const extRaw = segPath ? path.extname(segPath).toLowerCase().replace('.', '') : 'wav';
        const extension = extRaw === 'mp3' ? 'mp3' : 'wav';
        let sha256 = s.audioSha256 ?? null;
        if (!sha256 && segPath && isPathWithinJobsRoot(segPath) && fs.existsSync(segPath)) {
          try {
            sha256 = computeFileSha256(segPath);
          } catch {
            sha256 = null;
          }
        }
        return {
          segmentIndex: s.segmentIndex,
          chapterTitle: s.chapterTitle ?? null,
          extension,
          sizeBytes: Number(s.sizeBytes ?? 0),
          durationSec: Number(s.durationSec ?? 0),
          sha256,
          audioUrl: `/api/jobs/${jobId}/segments/${s.segmentIndex}/audio`,
          offloadedToDevice: Boolean(s.offloadedToDevice),
        };
      });

    res.json({
      jobId: job.id,
      title: job.bookTitle || 'Audiolivro',
      author: job.bookAuthor || '',
      voiceName: job.voiceName,
      status: job.status,
      totalSegments: job.totalSegments,
      completedSegments: job.completedSegments,
      segments,
    });
  });

  router.post('/jobs/:id/segments/:segmentIndex/offloaded', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    if (!jobId || !/^[a-zA-Z0-9_-]+$/.test(jobId)) {
      res.status(403).json({ error: 'Identificador de audiolivro inválido.' });
      return;
    }
    const segIdx = Number(req.params.segmentIndex);
    if (!Number.isInteger(segIdx) || segIdx < 0) {
      res.status(400).json({ error: 'Índice de segmento inválido.' });
      return;
    }
    const job = store.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }

    const seg = store.listSegments(jobId).find((s) => s.segmentIndex === segIdx);
    if (!seg || seg.status !== 'completed' || !seg.verified) {
      res.status(404).json({ error: 'Segmento não encontrado ou ainda não concluído.' });
      return;
    }

    const body = (req.body ?? {}) as {
      sha256?: string;
      bytesSaved?: number;
      deviceBackend?: string;
      purgeServerCopy?: boolean;
    };

    if (body.sha256 && seg.audioSha256 && body.sha256 !== seg.audioSha256) {
      res.status(409).json({
        error: 'Checksum SHA-256 enviado pelo dispositivo diverge do fragmento validado no servidor.',
      });
      return;
    }

    store.markSegmentOffloaded(jobId, segIdx);

    let serverFilePurged = false;
    let freedBytes = 0;
    const wantsPurge = Boolean(body.purgeServerCopy);
    if (wantsPurge && job.status !== 'assembling' && seg.audioPath) {
      const resolvedSeg = path.resolve(seg.audioPath);
      const baseName = path.basename(resolvedSeg);
      if (
        isPathWithinJobsRoot(resolvedSeg) &&
        baseName !== 'audiobook.mp3' &&
        baseName !== 'audiobook.wav' &&
        fs.existsSync(resolvedSeg)
      ) {
        try {
          freedBytes = fs.statSync(resolvedSeg).size;
          fs.unlinkSync(resolvedSeg);
          serverFilePurged = true;
        } catch {
          serverFilePurged = false;
          freedBytes = 0;
        }
      }
    }

    res.json({
      ok: true,
      jobId,
      segmentIndex: segIdx,
      offloadedToDevice: true,
      serverFilePurged,
      freedBytes,
    });
  });

  router.post(
    '/jobs/:id/export/wav',
    asyncHandler(async (req: Request, res: Response) => {
      const jobId = String(req.params.id);
      if (!jobId || !/^[a-zA-Z0-9_-]+$/.test(jobId)) {
        res.status(403).json({ error: 'Identificador de audiolivro inválido.' });
        return;
      }
      const existing = store.getJob(jobId);
      if (!existing) {
        res.status(404).json({ error: 'Trabalho não encontrado.' });
        return;
      }
      if (!isAllowedDeviceOwner(existing.deviceId, extractRequestDeviceId(req))) {
        res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
        return;
      }
      const body = (req.body || {}) as {
        forceRf64?: boolean;
        forceRebuild?: boolean;
        interSegmentSilenceMs?: number;
      };
      try {
        const result = await jobRunner.exportJobWav(jobId, {
          forceRf64: Boolean(body.forceRf64),
          forceRebuild: Boolean(body.forceRebuild),
          interSegmentSilenceMs:
            typeof body.interSegmentSilenceMs === 'number'
              ? Math.max(0, Math.min(5000, body.interSegmentSilenceMs))
              : 0,
        });
        res.json({
          ok: true,
          format: result.format,
          sampleRate: result.sampleRate,
          channels: result.channels,
          bitsPerSample: result.bitsPerSample,
          dataBytes: Number(result.dataBytes),
          fileSizeBytes: Number(result.fileSizeBytes),
          durationSec: result.durationSec,
          segmentCount: result.segmentCount,
          verified: result.verified,
          downloadUrl: `/api/jobs/${jobId}/export/wav`,
          manifestUrl: `/api/jobs/${jobId}/export/wav-manifest`,
        });
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
      }
    })
  );

  router.post(
    '/jobs/:id/authorize-fallback',
    asyncHandler(async (req: Request, res: Response) => {
      try {
        const jobId = String(req.params.id);
        const existing = store.getJob(jobId);
        if (!existing) {
          res.status(404).json({ error: 'Trabalho não encontrado.' });
          return;
        }
        if (!isAllowedDeviceOwner(existing.deviceId, extractRequestDeviceId(req))) {
          res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
          return;
        }
        const { providerId, voiceId, mode } = req.body as {
          providerId?: string;
          voiceId?: string;
          mode?: 'continue_pending' | 'restart_single_voice';
        };

        if (!providerId) {
          res.status(400).json({ error: 'providerId é obrigatório para autorizar a alternativa.' });
          return;
        }

        const job = await jobRunner.authorizeFallback(jobId, {
          providerId,
          voiceId,
          mode,
        });
        res.json({ job });
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
      }
    })
  );

  router.post(
    '/jobs/:id/reassemble',
    asyncHandler(async (req: Request, res: Response) => {
      const jobId = String(req.params.id);
      const existing = store.getJob(jobId);
      if (!existing) {
        res.status(404).json({ error: 'Trabalho não encontrado.' });
        return;
      }
      if (!isAllowedDeviceOwner(existing.deviceId, extractRequestDeviceId(req))) {
        res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
        return;
      }
      const job = await jobRunner.reassembleOnly(jobId);
      if (!job) {
        res.status(404).json({ error: 'Trabalho não encontrado.' });
        return;
      }
      res.json({ job });
    })
  );

  router.patch('/jobs/:id/playback', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    const job = store.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }
    const { positionSec, speed } = req.body as { positionSec?: number; speed?: number };
    store.updatePlaybackState(
      jobId,
      typeof positionSec === 'number' ? positionSec : job.playbackPositionSec,
      typeof speed === 'number' ? speed : job.playbackSpeed
    );
    res.json({ ok: true });
  });

  router.delete('/jobs/:id', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    const job = store.getJob(jobId);
    if (!job) {
      res.json({ deleted: true, alreadyDeleted: true });
      return;
    }
    if (!isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }
    jobRunner.stopJobForDeletion(jobId);
    store.deleteJob(jobId);
    res.json({ deleted: true });
  });

  router.get('/jobs/:id/events', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    const job = store.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const sendPayload = (payload: unknown) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    sendPayload({
      type: 'snapshot',
      job: store.getJob(jobId),
      events: store.listJobEvents(jobId, 40),
    });

    const listener = (payload: unknown) => {
      sendPayload(payload);
    };

    jobRunner.events.on(`job:${jobId}`, listener);
    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 15_000);

    req.on('close', () => {
      clearInterval(heartbeat);
      jobRunner.events.off(`job:${jobId}`, listener);
    });
  });

  function streamMp3Response(params: {
    req: Request;
    res: Response;
    jobId: string;
    filePath: string;
    sizeBytes: number;
    isHead: boolean;
    asAttachment: boolean;
    contentDisposition?: string;
  }): void {
    const { req, res, jobId, filePath, sizeBytes, isHead, asAttachment, contentDisposition } =
      params;

    try {
      const stat = fs.statSync(filePath);
      const isVersionedStream = !asAttachment && typeof req.query.v === 'string' && req.query.v.length > 0;
      const etag = `W/"mp3-${jobId}-${sizeBytes}-${Math.floor(stat.mtimeMs)}"`;

      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('ETag', etag);
      res.setHeader('Last-Modified', stat.mtime.toUTCString());
      if (isVersionedStream) {
        res.removeHeader('Pragma');
        res.setHeader('Cache-Control', 'private, max-age=3600');
      } else {
        res.setHeader('Cache-Control', 'no-store');
      }
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader(
        'Access-Control-Expose-Headers',
        'Content-Disposition, Content-Length, Content-Range, Accept-Ranges, ETag'
      );
      if (asAttachment && contentDisposition) {
        res.setHeader('Content-Disposition', contentDisposition);
      }

      if (isVersionedStream && !req.headers.range && req.headers['if-none-match'] === etag) {
        res.status(304).end();
        return;
      }

      const rangeHeader = req.headers.range;
      let start = 0;
      let end = sizeBytes - 1;
      let statusCode = 200;

      if (rangeHeader) {
        const parsed = parseByteRange(rangeHeader, sizeBytes);
        if (!parsed.ok) {
          res.status(416).setHeader('Content-Range', `bytes */${sizeBytes}`).end();
          return;
        }
        start = parsed.start;
        end = parsed.end;
        statusCode = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${sizeBytes}`);
      }

      const contentLength = end - start + 1;
      res.status(statusCode);
      res.setHeader('Content-Length', String(contentLength));

      if (isHead) {
        res.end();
        return;
      }

      const hw = getHardwareRuntimeProfile(path.dirname(filePath));
      const streamChunkSize =
        hw.mode === 'modesto' ? 128 * 1024 : hw.mode === 'alto_desempenho' ? 512 * 1024 : 256 * 1024;
      const stream = fs.createReadStream(filePath, {
        start,
        end,
        highWaterMark: streamChunkSize,
      });

      const cleanup = () => {
        if (!stream.destroyed) stream.destroy();
      };

      stream.on('error', (err) => {
        console.error('[VozDeEpona][Download] Stream read error', {
          jobId,
          code: (err as NodeJS.ErrnoException)?.code,
          message: err.message,
        });
        if (!res.headersSent) {
          const code = (err as NodeJS.ErrnoException)?.code;
          const errStatus =
            code === 'ENOENT' ? 404 : code === 'EACCES' || code === 'EPERM' ? 403 : 500;
          res.status(errStatus).json({
            error:
              errStatus === 404
                ? 'Arquivo MP3 não encontrado no armazenamento.'
                : errStatus === 403
                  ? 'Sem permissão de leitura para o arquivo MP3.'
                  : 'Erro ao transmitir o arquivo MP3 completo.',
            canReassemble: errStatus === 404,
          });
        } else if (!res.destroyed) {
          res.destroy();
        }
        cleanup();
      });

      res.on('error', (err) => {
        console.warn('[VozDeEpona][Download] Response socket error', {
          jobId,
          code: (err as NodeJS.ErrnoException)?.code,
        });
        cleanup();
      });

      req.on('close', cleanup);
      res.on('close', cleanup);

      stream.pipe(res);
    } catch (err) {
      console.error('[VozDeEpona][Download] Unexpected delivery error', {
        jobId,
        error: (err as Error)?.message,
      });
      if (!res.headersSent) {
        res.status(500).json({
          error: 'Erro interno ao entregar o arquivo MP3. Tente novamente sem reconverter o livro.',
          code: 'DELIVERY_INTERNAL_ERROR',
          canReassemble: false,
        });
      } else if (!res.destroyed) {
        res.destroy();
      }
    }
  }

  function handleAudioStream(req: Request, res: Response, isHead: boolean): void {
    const jobId = String(req.params.id);
    const check = validateJobMp3ForDelivery(jobId);
    if (!check.ok) {
      res.status(check.statusCode).json({
        error: check.error,
        code: check.code,
        canReassemble: check.canReassemble,
      });
      return;
    }
    if (!isAllowedDeviceOwner(check.job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({
        error: 'Acesso não autorizado a este audiolivro em outro dispositivo.',
        code: 'DEVICE_FORBIDDEN',
        canReassemble: false,
      });
      return;
    }

    streamMp3Response({
      req,
      res,
      jobId,
      filePath: check.filePath,
      sizeBytes: check.sizeBytes,
      isHead,
      asAttachment: false,
    });
  }

  // Stream single verified MP3 with full HTTP Range support
  router.head('/jobs/:id/audio', (req: Request, res: Response) => {
    handleAudioStream(req, res, true);
  });

  router.get('/jobs/:id/audio', (req: Request, res: Response) => {
    handleAudioStream(req, res, false);
  });

  // Progressive segment-by-segment audio streaming (supports Range 206, server LRU RAM cache, and RIFF/RF64 fallback)
  function handleSegmentAudioStream(req: Request, res: Response, isHead: boolean): void {
    const jobId = String(req.params.id);
    if (!jobId || !/^[a-zA-Z0-9_-]+$/.test(jobId)) {
      res.status(403).json({ error: 'Identificador de audiolivro inválido.' });
      return;
    }
    const segIdx = Number(req.params.segmentIndex);
    if (!Number.isInteger(segIdx) || segIdx < 0) {
      res.status(400).json({ error: 'Índice de segmento inválido.' });
      return;
    }
    const job = store.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }

    const row = store.getSegmentTimelineRow(jobId, segIdx);
    if (!row || row.status !== 'completed' || !row.verified) {
      res.status(404).json({ error: 'Segmento ainda não disponível para reprodução.' });
      return;
    }

    const segPath = row.audioPath ? path.resolve(row.audioPath) : '';
    if (segPath && isPathWithinJobsRoot(segPath) && fs.existsSync(segPath)) {
      const stat = fs.statSync(segPath);
      const sizeBytes = stat.size;
      if (sizeBytes < 64) {
        res.status(422).json({ error: 'Arquivo do segmento está vazio.' });
        return;
      }

      const ext = path.extname(segPath).toLowerCase();
      const contentType = ext === '.mp3' ? 'audio/mpeg' : 'audio/wav';
      const etag = `W/"seg-${jobId}-${segIdx}-${sizeBytes}-${Math.floor(stat.mtimeMs)}"`;

      res.removeHeader('Pragma');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.setHeader('ETag', etag);
      res.setHeader('Last-Modified', stat.mtime.toUTCString());
      res.setHeader('X-Content-Type-Options', 'nosniff');

      if (!req.headers.range && req.headers['if-none-match'] === etag) {
        res.status(304).end();
        return;
      }

      let start = 0;
      let end = sizeBytes - 1;
      let statusCode = 200;
      if (req.headers.range) {
        const parsed = parseByteRange(req.headers.range, sizeBytes);
        if (!parsed.ok) {
          res.status(416).setHeader('Content-Range', `bytes */${sizeBytes}`).end();
          return;
        }
        start = parsed.start;
        end = parsed.end;
        statusCode = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${sizeBytes}`);
      }

      const len = end - start + 1;
      res.status(statusCode);
      res.setHeader('Content-Length', String(len));

      if (isHead) {
        res.end();
        return;
      }

      const cached = getCachedSegmentBuffer({
        jobId,
        segmentIndex: segIdx,
        filePath: segPath,
        sizeBytes,
        mtimeMs: Math.floor(stat.mtimeMs),
      });
      res.setHeader('X-Epona-Buffer-Cache', cached.cacheHit ? 'HIT' : 'MISS');

      if (cached.buffer) {
        res.end(cached.buffer.subarray(start, end + 1));
        return;
      }

      const stream = fs.createReadStream(segPath, {
        start,
        end,
        highWaterMark: 128 * 1024,
      });
      const cleanup = () => {
        if (!stream.destroyed) stream.destroy();
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      stream.pipe(res);
      return;
    }

    // Fallback: slice segment directly from RIFF/RF64 audiobook.wav master if standalone segment was pruned
    const jobDir = getJobDir(jobId);
    const wavPath = path.join(jobDir, 'audiobook.wav');
    const manifestPath = path.join(jobDir, 'audiobook.wav.manifest.json');
    if (fs.existsSync(wavPath)) {
      const desc = resolveWavSubrange({ wavPath, manifestPath, segmentIndex: segIdx });
      if (desc && desc.totalWaveBytes > 44) {
        res.removeHeader('Pragma');
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Type', 'audio/wav');
        res.setHeader('Cache-Control', 'private, max-age=3600');
        res.setHeader('X-Epona-Wav-Source', desc.sourceFormat);
        let start = 0;
        let end = desc.totalWaveBytes - 1;
        let statusCode = 200;
        if (req.headers.range) {
          const parsed = parseByteRange(req.headers.range, desc.totalWaveBytes);
          if (!parsed.ok) {
            res.status(416).setHeader('Content-Range', `bytes */${desc.totalWaveBytes}`).end();
            return;
          }
          start = parsed.start;
          end = parsed.end;
          statusCode = 206;
          res.setHeader('Content-Range', `bytes ${start}-${end}/${desc.totalWaveBytes}`);
        }
        res.status(statusCode);
        res.setHeader('Content-Length', String(end - start + 1));
        if (isHead) {
          res.end();
          return;
        }
        void pipeWavSubrangeToWritable({
          wavPath,
          descriptor: desc,
          rangeStart: start,
          rangeEnd: end,
          writable: res,
        }).catch(() => {
          if (!res.destroyed) res.destroy();
        });
        return;
      }
    }

    res.status(404).json({ error: 'Arquivo de áudio do segmento não encontrado no armazenamento.' });
  }

  router.head('/jobs/:id/segments/:segmentIndex/audio', (req: Request, res: Response) => {
    handleSegmentAudioStream(req, res, true);
  });

  router.get('/jobs/:id/segments/:segmentIndex/audio', (req: Request, res: Response) => {
    handleSegmentAudioStream(req, res, false);
  });

  // O(1)-RAM RIFF/RF64 WAV time/segment subrange streamer
  function handleWavSliceStream(req: Request, res: Response, isHead: boolean): void {
    const jobId = String(req.params.id);
    if (!jobId || !/^[a-zA-Z0-9_-]+$/.test(jobId)) {
      res.status(403).json({ error: 'Identificador de audiolivro inválido.' });
      return;
    }
    const wavJob = store.getJob(jobId);
    if (!wavJob) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(wavJob.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }
    const jobDir = getJobDir(jobId);
    const wavPath = path.join(jobDir, 'audiobook.wav');
    const manifestPath = path.join(jobDir, 'audiobook.wav.manifest.json');
    if (!isPathWithinJobsRoot(wavPath) || !fs.existsSync(wavPath)) {
      res.status(404).json({ error: 'Arquivo WAV/RF64 ainda não gerado para este audiolivro.' });
      return;
    }
    const segIdx =
      req.query.segmentIndex !== undefined ? Number(req.query.segmentIndex) : undefined;
    const startSec = req.query.startSec !== undefined ? Number(req.query.startSec) : undefined;
    const endSec = req.query.endSec !== undefined ? Number(req.query.endSec) : undefined;
    const desc = resolveWavSubrange({
      wavPath,
      manifestPath,
      segmentIndex: Number.isInteger(segIdx) ? segIdx : undefined,
      startSec: typeof startSec === 'number' && Number.isFinite(startSec) ? startSec : undefined,
      endSec: typeof endSec === 'number' && Number.isFinite(endSec) ? endSec : undefined,
    });
    if (!desc) {
      res.status(422).json({ error: 'Não foi possível resolver o trecho no arquivo WAV/RF64.' });
      return;
    }

    const etag = `W/"wavslice-${jobId}-${Number.isInteger(segIdx) ? segIdx : 't'}-${desc.pcmStartOffset}-${desc.pcmLengthBytes}-${desc.sourceFormat}"`;
    res.removeHeader('Pragma');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('ETag', etag);
    res.setHeader('X-Epona-Wav-Source', desc.sourceFormat);
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (!req.headers.range && req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }

    let start = 0;
    let end = desc.totalWaveBytes - 1;
    let statusCode = 200;
    if (req.headers.range) {
      const parsed = parseByteRange(req.headers.range, desc.totalWaveBytes);
      if (!parsed.ok) {
        res.status(416).setHeader('Content-Range', `bytes */${desc.totalWaveBytes}`).end();
        return;
      }
      start = parsed.start;
      end = parsed.end;
      statusCode = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${desc.totalWaveBytes}`);
    }
    res.status(statusCode);
    res.setHeader('Content-Length', String(end - start + 1));
    if (isHead) {
      res.end();
      return;
    }
    void pipeWavSubrangeToWritable({
      wavPath,
      descriptor: desc,
      rangeStart: start,
      rangeEnd: end,
      writable: res,
    }).catch(() => {
      if (!res.destroyed) res.destroy();
    });
  }

  router.head('/jobs/:id/wav/slice', (req: Request, res: Response) => {
    handleWavSliceStream(req, res, true);
  });

  router.get('/jobs/:id/wav/slice', (req: Request, res: Response) => {
    handleWavSliceStream(req, res, false);
  });

  router.get('/jobs/:id/verify-download', (req: Request, res: Response) => {
    const check = validateJobMp3ForDelivery(String(req.params.id));
    if (!check.ok) {
      res.status(check.statusCode).json({
        ready: false,
        code: check.code,
        error: check.error,
        canReassemble: check.canReassemble,
      });
      return;
    }
    if (!isAllowedDeviceOwner(check.job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({
        ready: false,
        code: 'DEVICE_FORBIDDEN',
        error: 'Acesso não autorizado a este audiolivro em outro dispositivo.',
        canReassemble: false,
      });
      return;
    }

    res.json({
      ready: true,
      fileName: check.utf8Filename,
      asciiFilename: check.asciiFilename,
      sizeBytes: check.sizeBytes,
      durationSec: check.job.finalDurationSec,
      checks: {
        allSegmentsCompleted: true,
        allSegmentsVerified: true,
        singleFileAssembled: true,
        fileExists: true,
        playableDecoded: true,
        validDurationAndSize: true,
        downloadAccessible: true,
      },
    });
  });

  function handleDownloadDelivery(req: Request, res: Response, isHead: boolean): void {
    const jobId = String(req.params.id);
    const check = validateJobMp3ForDelivery(jobId);
    if (!check.ok) {
      res.status(check.statusCode).json({
        error: check.error,
        code: check.code,
        canReassemble: check.canReassemble,
      });
      return;
    }
    if (!isAllowedDeviceOwner(check.job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({
        error: 'Acesso não autorizado a este audiolivro em outro dispositivo.',
        code: 'DEVICE_FORBIDDEN',
        canReassemble: false,
      });
      return;
    }

    streamMp3Response({
      req,
      res,
      jobId,
      filePath: check.filePath,
      sizeBytes: check.sizeBytes,
      isHead,
      asAttachment: true,
      contentDisposition: check.contentDisposition,
    });
  }

  router.head('/jobs/:id/download', (req: Request, res: Response) => {
    handleDownloadDelivery(req, res, true);
  });

  router.get('/jobs/:id/download', (req: Request, res: Response) => {
    handleDownloadDelivery(req, res, false);
  });

  function handleWavExportDelivery(req: Request, res: Response, isHead: boolean): void {
    const jobId = String(req.params.id);
    if (!jobId || !/^[a-zA-Z0-9_-]+$/.test(jobId)) {
      res.status(403).json({ error: 'Identificador de audiolivro inválido.' });
      return;
    }
    const job = store.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }
    const wavPath = path.join(getJobDir(jobId), 'audiobook.wav');
    if (!isPathWithinJobsRoot(wavPath) || !fs.existsSync(wavPath)) {
      res.status(404).json({
        error: 'Arquivo WAV ainda não foi exportado para este trabalho. Clique em Exportar WAV (RF64).',
      });
      return;
    }
    const header = inspectWavFileHeaderStreaming(wavPath);
    if (!header.validHeader) {
      res.status(422).json({
        error: 'Cabeçalho WAV inválido ou corrompido. Regenere a exportação WAV.',
      });
      return;
    }
    const stat = fs.statSync(wavPath);
    const sizeBytes = stat.size;
    if (sizeBytes <= 0) {
      res.status(422).json({ error: 'Arquivo WAV vazio.' });
      return;
    }

    const baseNames = buildMp3DownloadFilenames(job.bookTitle || 'audiolivro');
    const wavAscii = baseNames.asciiFilename.replace(/\.mp3$/i, '.wav');
    const wavUtf8 = baseNames.utf8Filename.replace(/\.mp3$/i, '.wav');
    let encodedUtf8 = wavAscii;
    try {
      encodedUtf8 = encodeURIComponent(wavUtf8).replace(
        /['()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
      );
    } catch {
      encodedUtf8 = encodeURIComponent(wavAscii);
    }

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Epona-Wav-Format', header.isRf64 ? 'rf64' : 'riff');
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Disposition, Content-Length, Content-Range, Accept-Ranges, X-Epona-Wav-Format'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${wavAscii}"; filename*=UTF-8''${encodedUtf8}`
    );

    const rangeHeader = req.headers.range;
    let start = 0;
    let end = sizeBytes - 1;
    let statusCode = 200;

    if (rangeHeader) {
      const parsed = parseByteRange(rangeHeader, sizeBytes);
      if (!parsed.ok) {
        res.status(416).setHeader('Content-Range', `bytes */${sizeBytes}`).end();
        return;
      }
      start = parsed.start;
      end = parsed.end;
      statusCode = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${sizeBytes}`);
    }

    res.status(statusCode);
    res.setHeader('Content-Length', String(end - start + 1));

    if (isHead) {
      res.end();
      return;
    }

    const stream = fs.createReadStream(wavPath, {
      start,
      end,
      highWaterMark: 1024 * 1024,
    });
    const cleanup = () => {
      if (!stream.destroyed) stream.destroy();
    };
    stream.on('error', () => {
      if (!res.headersSent) {
        res.status(500).json({ error: 'Erro ao transmitir o arquivo WAV.' });
      } else if (!res.destroyed) {
        res.destroy();
      }
      cleanup();
    });
    req.on('close', cleanup);
    res.on('close', cleanup);
    stream.pipe(res);
  }

  router.head('/jobs/:id/export/wav', (req: Request, res: Response) => {
    handleWavExportDelivery(req, res, true);
  });

  router.get('/jobs/:id/export/wav', (req: Request, res: Response) => {
    handleWavExportDelivery(req, res, false);
  });

  router.get('/jobs/:id/export/wav-manifest', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    if (!jobId || !/^[a-zA-Z0-9_-]+$/.test(jobId)) {
      res.status(403).json({ error: 'Identificador de audiolivro inválido.' });
      return;
    }
    const job = store.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }
    const manifestPath = path.join(getJobDir(jobId), 'audiobook.wav.manifest.json');
    if (!isPathWithinJobsRoot(manifestPath) || !fs.existsSync(manifestPath)) {
      res.status(404).json({ error: 'Manifesto WAV ainda não gerado para este trabalho.' });
      return;
    }
    try {
      const content = fs.readFileSync(manifestPath, 'utf8');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="epona-${jobId}-wav-manifest.json"`
      );
      res.send(content);
    } catch {
      res.status(500).json({ error: 'Falha ao ler manifesto WAV.' });
    }
  });

  // Character Casting & Multi-Character Voice Distribution
  router.get('/jobs/:id/characters', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    const job = store.getJob(jobId);
    if (job && !isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }
    const chars = store.listJobCharacters(jobId);
    res.json({ characters: chars });
  });

  router.post('/jobs/:id/characters', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    const job = store.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }
    const { name, role, voiceId, voiceName, description, id } = req.body as {
      id?: string;
      name?: string;
      role?: string;
      voiceId?: string;
      voiceName?: string;
      description?: string;
    };
    if (!name || !role || !voiceId) {
      res.status(400).json({ error: 'Nome, papel e voz do personagem são obrigatórios.' });
      return;
    }
    store.saveJobCharacter({
      id,
      jobId,
      name: name.trim(),
      role: role.trim(),
      voiceId: voiceId.trim(),
      voiceName: voiceName?.trim() || voiceId,
      description: description?.trim() || '',
    });
    res.json({ characters: store.listJobCharacters(jobId) });
  });

  router.delete('/jobs/:id/characters/:charId', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    const job = store.getJob(jobId);
    if (job && !isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }
    store.deleteJobCharacter(String(req.params.charId));
    res.json({ characters: store.listJobCharacters(jobId) });
  });

  // Bookmarks & Notes
  router.get('/jobs/:id/bookmarks', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    const job = store.getJob(jobId);
    if (job && !isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }
    const bookmarks = store.listJobBookmarks(jobId);
    res.json({ bookmarks });
  });

  router.post('/jobs/:id/bookmarks', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    const job = store.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }
    const { positionSec, note } = req.body as { positionSec?: number; note?: string };
    if (typeof positionSec !== 'number') {
      res.status(400).json({ error: 'positionSec é obrigatório.' });
      return;
    }
    store.addJobBookmark(jobId, positionSec, note);
    res.json({ bookmarks: store.listJobBookmarks(jobId) });
  });

  router.delete('/jobs/:id/bookmarks/:bookmarkId', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    const job = store.getJob(jobId);
    if (job && !isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }
    store.deleteJobBookmark(Number(req.params.bookmarkId));
    res.json({ bookmarks: store.listJobBookmarks(jobId) });
  });

  // Series Collections
  router.get('/series', (_req: Request, res: Response) => {
    res.json({ series: store.listSeries() });
  });

  router.post('/series', (req: Request, res: Response) => {
    const { id, name, description } = req.body as { id?: string; name?: string; description?: string };
    if (!name?.trim()) {
      res.status(400).json({ error: 'Nome da série é obrigatório.' });
      return;
    }
    const seriesId = id || `series_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    store.saveSeries({ id: seriesId, name: name.trim(), description: description?.trim() });
    res.json({ series: store.listSeries() });
  });

  // Lovecraftian / Atmospheric Narration Config Persistence
  router.put('/jobs/:id/lovecraft', (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    const job = store.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: 'Trabalho não encontrado.' });
      return;
    }
    if (!isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
      return;
    }

    const { preset, subMode, ambientReverb, eldritchPitch, pacingStyle, narrationStyle } =
      (req.body ?? {}) as {
        preset?: string;
        subMode?: string;
        ambientReverb?: number;
        eldritchPitch?: number;
        pacingStyle?: string;
        narrationStyle?: string;
      };

    const config: LovecraftConfig = {
      preset: preset || 'arkham',
      subMode: subMode || 'Horror cósmico',
      ambientReverb: typeof ambientReverb === 'number' ? ambientReverb : 40,
      eldritchPitch: typeof eldritchPitch === 'number' ? eldritchPitch : -2,
      pacingStyle: pacingStyle || 'solene e pausado',
    };

    const updatedStyle =
      narrationStyle?.trim() ||
      `Estilo Lovecraftiano (${config.subMode}): leitura fiel sem adicionar texto, ritmo ${config.pacingStyle}, atmosfera de suspense cósmico.`;

    const updated = store.updateJobLovecraftConfig(jobId, config, updatedStyle);
    store.addJobEvent(
      jobId,
      'info',
      'LOVECRAFT_CONFIG_SAVED',
      `Perfil atmosférico Lovecraftiano salvo (${config.preset} · ${config.subMode}).`
    );

    res.json({ ok: true, job: updated, lovecraftConfig: updated?.lovecraftConfig ?? config });
  });

  // FFmpeg Diagnostics, Verification, Auto-Recovery, and Executable Path Configuration
  router.get(
    '/system/ffmpeg',
    asyncHandler(async (_req: Request, res: Response) => {
      const snapshot = await getFfmpegDiagnostics(false);
      const pausedFfmpegJobs = store.listJobs().filter((j) => j.status === 'paused_ffmpeg').length;
      res.json({
        ...snapshot,
        pausedFfmpegJobs,
      });
    })
  );

  router.post(
    '/system/ffmpeg/verify',
    asyncHandler(async (_req: Request, res: Response) => {
      const snapshot = await getFfmpegDiagnostics(true);
      const pausedFfmpegJobs = store.listJobs().filter((j) => j.status === 'paused_ffmpeg').length;
      res.json({
        ...snapshot,
        pausedFfmpegJobs,
      });
    })
  );

  router.post(
    '/system/ffmpeg/recover',
    asyncHandler(async (req: Request, res: Response) => {
      const body = (req.body ?? {}) as { autoResume?: boolean };
      const snapshot = await recoverFfmpegExecutable();
      let resumedJobIds: string[] = [];
      if (snapshot.found && body.autoResume !== false) {
        resumedJobIds = await jobRunner.resumePausedFfmpegJobs();
      }
      const pausedFfmpegJobs = store.listJobs().filter((j) => j.status === 'paused_ffmpeg').length;
      res.json({
        recovered: snapshot.found,
        snapshot,
        resumedJobIds,
        pausedFfmpegJobs,
      });
    })
  );

  router.post(
    '/system/ffmpeg/configure',
    asyncHandler(async (req: Request, res: Response) => {
      const body = (req.body ?? {}) as {
        executablePath?: string | null;
        autoResume?: boolean;
      };
      try {
        const snapshot = await configureFfmpegPath(body.executablePath ?? null);
        let resumedJobIds: string[] = [];
        if (snapshot.found && body.autoResume !== false) {
          resumedJobIds = await jobRunner.resumePausedFfmpegJobs();
        }
        const pausedFfmpegJobs = store.listJobs().filter((j) => j.status === 'paused_ffmpeg').length;
        res.json({
          ok: snapshot.found,
          snapshot,
          resumedJobIds,
          pausedFfmpegJobs,
        });
      } catch (err) {
        res.status(400).json({
          error: (err as Error).message,
          code: 'FFMPEG_INVALID_EXECUTABLE',
        });
      }
    })
  );

  // System-wide Technical Diagnostics (Piper, FFmpeg, Queues, Disk Storage, Errors)
  router.get(
    '/system/diagnostics',
    asyncHandler(async (req: Request, res: Response) => {
      const [piper, state, ffmpeg] = await Promise.all([
        getPiperDiagnostics(),
        getProviderManagerState(),
        getFfmpegDiagnostics(false),
      ]);
      const runtimeEnvironment = getRuntimeEnvironmentProfile();
      const storage = store.getSystemStorageStats();
      const sqliteIntegrity = store.getSqliteIntegrityStatus();
      const queue = jobRunner.getQueueSnapshot();
      const jobs = store.listJobs(extractRequestDeviceId(req));
      const recentErrors = store.getRecentErrorEvents(15);

      res.json({
        piper,
        ffmpeg,
        runtimeEnvironment,
        manager: state.config,
        providers: state.providers.map((p) => ({
          id: p.id,
          name: p.name,
          configured: p.configured,
          quotaIndependent: p.quotaIndependent,
          capabilityOk: p.capabilityOk,
          capabilityReason: p.capabilityReason,
          exhaustedCooldownUntil: p.exhaustedCooldownUntil ?? null,
          exhaustedScope: p.exhaustedScope ?? null,
        })),
        queue: {
          ...queue,
          totalJobs: jobs.length,
          pausedQuotaJobs: jobs.filter((j) => j.status === 'paused_quota').length,
          pausedFfmpegJobs: jobs.filter((j) => j.status === 'paused_ffmpeg').length,
          completedJobs: jobs.filter((j) => j.status === 'completed' && j.finalVerified).length,
        },
        storage: {
          ...storage,
          databaseStorePath: store.getDatabasePath(),
          sqliteIntegrity,
        },
        capacity: {
          maxTargetHours: MAX_TARGET_AUDIOBOOK_HOURS,
          hostResources: getHostSystemResources(),
        },
        memory: getMemoryTelemetrySnapshot(),
        recentErrors,
      });
    })
  );

  // Diagnostics & Quality Report
  router.get(
    '/jobs/:id/diagnostics',
    asyncHandler(async (req: Request, res: Response) => {
      const jobId = String(req.params.id);
      const job = store.getJob(jobId);
      if (!job) {
        res.status(404).json({ error: 'Trabalho não encontrado.' });
        return;
      }
      if (!isAllowedDeviceOwner(job.deviceId, extractRequestDeviceId(req))) {
        res.status(403).json({ error: 'Acesso não autorizado a este audiolivro em outro dispositivo.' });
        return;
      }
      const segments = store.listSegments(jobId);
      const missingAudio = segments.filter(
        (s) => s.status === 'completed' && (!s.audioPath || !fs.existsSync(s.audioPath))
      );
      const completedWithDur = segments.filter((s) => s.durationSec && s.durationSec > 0);
      const avgDuration =
        completedWithDur.reduce((acc, s) => acc + (s.durationSec || 0), 0) /
        (completedWithDur.length || 1);
      const avgRms =
        completedWithDur.reduce((acc, s) => acc + (s.rmsLevel || 0.05), 0) /
        (completedWithDur.length || 1);

      const mp3Exists = Boolean(job.finalMp3Path && fs.existsSync(job.finalMp3Path));
      const mp3FileSize =
        job.finalSizeBytes ??
        (mp3Exists && job.finalMp3Path ? fs.statSync(job.finalMp3Path).size : 0);

      const jobEvents = store.listJobEvents(jobId, 40);
      const quotaExhaustedCount = jobEvents.filter(
        (e) => e.eventType === 'QUOTA_EXHAUSTED' || e.eventType === 'QUOTA_STILL_EXHAUSTED'
      ).length;

      const [piper, managerState] = await Promise.all([
        getPiperDiagnostics(),
        getProviderManagerState(),
      ]);

      res.json({
        jobId,
        bookTitle: job.bookTitle || 'Audiolivro',
        status: job.status,
        providerId: job.providerId,
        originalProviderId: job.originalProviderId,
        voiceName: job.voiceName,
        totalSegments: job.totalSegments,
        completedSegments: job.completedSegments,
        failedSegments: job.failedSegments,
        pendingSegments: Math.max(0, job.totalSegments - job.completedSegments),
        missingAudioFiles: missingAudio.length,
        averageSegmentDurationSec: Number(avgDuration.toFixed(2)),
        averageRmsLevel: Number(avgRms.toFixed(4)),
        finalMp3Verified: job.finalVerified,
        finalVerified: job.finalVerified,
        finalMp3Exists: mp3Exists,
        mp3Exists,
        mp3FileSize,
        finalDurationSec: job.finalDurationSec,
        databaseStorePath: store.getDatabasePath(),
        sqliteIntegrity: store.getSqliteIntegrityStatus(),
        storage: store.getSystemStorageStats(),
        queue: jobRunner.getQueueSnapshot(),
        piper,
        providerMetrics: {
          primaryProvider: managerState.config.primaryProviderId,
          activeProvider: job.providerId,
          fallbackActive: job.providerId !== job.originalProviderId || job.providerId === 'piper-local-tts',
          quotaExhaustedCount,
        },
        recentErrors: jobEvents.filter((e) => e.level === 'error' || e.level === 'warn').slice(0, 10),
        qualityReport: {
          allSegmentsAccounted: segments.length === job.totalSegments,
          noSilenceAnomaly: completedWithDur.length === 0 || avgRms > 0.001,
          consistentDuration: completedWithDur.length === 0 || avgDuration >= 0.3,
          storageHealthy: missingAudio.length === 0,
        },
      });
    })
  );

  router.use('/direction', createDirectionApiRouter());
  router.use('/recovery', createRecoveryApiRouter());
  router.use('/soundtrack', createSoundtrackApiRouter());
  router.use('/videos', createVideoApiRouter());

  return router;
}
