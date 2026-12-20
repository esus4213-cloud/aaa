import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateSegmentAudioFile } from '../audio/audioValidator.ts';
import { getJobDir, store, writeFileAtomic } from '../db.ts';
import { getEffectiveJobOutputDir, getStorageStatusReport } from './storageManager.ts';
import type {
  JobRecord,
  ProductionStageStates,
  RecoverableProductionSummary,
  SegmentIntegrityState,
  SegmentRecord,
  StoragePersistenceInfo,
} from '../types.ts';

export function computeDefaultStageStates(
  job: JobRecord,
  overrides?: Partial<ProductionStageStates>
): ProductionStageStates {
  const allSegmentsDone = job.totalSegments > 0 && job.completedSegments >= job.totalSegments;
  const anySegmentsDone = job.completedSegments > 0;
  const isPausedState =
    job.status === 'paused_quota' ||
    job.status === 'paused_rate_limit' ||
    job.status === 'paused_user' ||
    job.status === 'paused_error' ||
    job.status === 'cancelled';

  const base: ProductionStageStates = {
    import: 'done',
    textPreparation: job.totalSegments > 0 ? 'done' : 'pending',
    narration: allSegmentsDone
      ? 'done'
      : job.status === 'processing'
        ? 'in_progress'
        : isPausedState
          ? 'paused'
          : job.status === 'failed'
            ? 'failed'
            : 'pending',
    wavRecording: allSegmentsDone
      ? 'done'
      : anySegmentsDone && job.status === 'processing'
        ? 'in_progress'
        : anySegmentsDone && isPausedState
          ? 'paused'
          : 'pending',
    conversion: job.finalVerified
      ? 'done'
      : job.status === 'paused_ffmpeg'
        ? 'waiting_ffmpeg'
        : job.status === 'assembling'
          ? 'in_progress'
          : allSegmentsDone && job.status === 'paused_error'
            ? 'failed'
            : 'pending',
    assembly: job.finalVerified
      ? 'done'
      : job.status === 'paused_ffmpeg'
        ? 'waiting_ffmpeg'
        : job.status === 'assembling'
          ? 'in_progress'
          : allSegmentsDone && job.status === 'paused_error'
            ? 'failed'
            : 'pending',
    soundtrack:
      !job.soundtrackConfig?.enabled || job.soundtrackConfig.mode === 'sem_musica'
        ? 'skipped'
        : job.soundtrackReport?.status === 'applied'
          ? 'done'
          : job.soundtrackReport?.status === 'failed_preserved_voice'
            ? 'failed'
            : job.status === 'paused_ffmpeg' && allSegmentsDone
              ? 'waiting_ffmpeg'
              : 'pending',
    video:
      job.productionMode !== 'audiobook_and_video'
        ? 'skipped'
        : job.status === 'completed' && job.linkedVideoJobId
          ? 'in_progress'
          : 'pending',
    finalization: job.finalVerified
      ? 'done'
      : job.status === 'paused_ffmpeg'
        ? 'waiting_ffmpeg'
        : 'pending',
    download: job.finalVerified && job.status === 'completed' ? 'done' : 'pending',
  };

  return {
    ...base,
    ...(job.stageStates ?? {}),
    ...(overrides ?? {}),
  };
}

export interface SavedSegmentCheckpointEntry {
  id: string;
  segmentIndex: number;
  chapterTitle: string | null;
  audioPath: string;
  durationSec: number;
  sizeBytes: number;
  sha256: string | null;
  integrityState: SegmentIntegrityState;
  savedAt: string;
}

export interface ProductionCheckpoint {
  version: 1;
  jobId: string;
  bookId: string;
  title: string;
  author: string;
  language: string;
  textReference: {
    fullTextPath: string | null;
    bookTextHash: string | null;
    wordCount: number;
    charCount: number;
    totalSegments: number;
  };
  settings: {
    narrationStyle: string;
    narrationSpeed: number;
    masteringPreset: string;
    lovecraftConfig: JobRecord['lovecraftConfig'];
    directionConfig: JobRecord['directionConfig'];
    soundtrackConfig: JobRecord['soundtrackConfig'];
    productionMode: 'audiobook_only' | 'audiobook_and_video';
    allowFreeFallback: boolean;
  };
  providerId: string;
  originalProviderId: string;
  voiceId: string;
  voiceName: string;
  voicesUsed: string[];
  currentChapter: string | null;
  currentSegmentIndex: number | null;
  lastCompletedSegmentIndex: number | null;
  savedSegmentsCount: number;
  pendingSegmentsCount: number;
  savedSegments: SavedSegmentCheckpointEntry[];
  pendingSegmentIndices: number[];
  status: JobRecord['status'];
  stageStates?: ProductionStageStates;
  savedAt: string;
  storageLocation: 'external' | 'internal';
  checksum: string;
}

const CHECKPOINT_FILENAME = 'production_checkpoint.json';
const CHECKPOINT_BACKUP_FILENAME = 'production_checkpoint.bak.json';

function isSafeJobId(jobId: string): boolean {
  return typeof jobId === 'string' && /^[a-zA-Z0-9_-]+$/.test(jobId);
}

export function computeFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function computeCheckpointChecksum(payload: Omit<ProductionCheckpoint, 'checksum'>): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload), 'utf8')
    .digest('hex');
}

function verifyCheckpointPayload(raw: unknown, expectedJobId: string): ProductionCheckpoint | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || obj.jobId !== expectedJobId || typeof obj.checksum !== 'string') {
    return null;
  }
  if (!Array.isArray(obj.savedSegments) || !Array.isArray(obj.pendingSegmentIndices)) {
    return null;
  }
  const { checksum, ...rest } = obj;
  const computed = computeCheckpointChecksum(rest as Omit<ProductionCheckpoint, 'checksum'>);
  if (computed !== checksum) {
    return null;
  }
  return obj as unknown as ProductionCheckpoint;
}

function getCheckpointPaths(jobId: string): {
  internalPrimary: string;
  internalBackup: string;
  externalPrimary: string | null;
  externalBackup: string | null;
  storageLocation: 'external' | 'internal';
} {
  const internalDir = path.resolve(getJobDir(jobId));
  const effective = getEffectiveJobOutputDir(jobId);
  const effectiveDir = path.resolve(effective.dir);
  const isExternal = effective.storageMode === 'external' && effectiveDir !== internalDir;
  return {
    internalPrimary: path.join(internalDir, CHECKPOINT_FILENAME),
    internalBackup: path.join(internalDir, CHECKPOINT_BACKUP_FILENAME),
    externalPrimary: isExternal ? path.join(effectiveDir, CHECKPOINT_FILENAME) : null,
    externalBackup: isExternal ? path.join(effectiveDir, CHECKPOINT_BACKUP_FILENAME) : null,
    storageLocation: isExternal ? 'external' : 'internal',
  };
}

function writeCheckpointWithBackup(primaryPath: string, backupPath: string, content: string): void {
  const baseDir = path.resolve(path.dirname(primaryPath));
  const resolvedPrimary = path.resolve(primaryPath);
  const resolvedBackup = path.resolve(backupPath);
  if (
    !resolvedPrimary.startsWith(baseDir + path.sep) ||
    !resolvedBackup.startsWith(baseDir + path.sep)
  ) {
    throw new Error('Caminho de checkpoint fora do diretório do trabalho.');
  }

  // Rotate previous valid primary checkpoint to backup BEFORE replacing primary
  if (fs.existsSync(resolvedPrimary)) {
    try {
      const prevContent = fs.readFileSync(resolvedPrimary, 'utf8');
      const prevParsed = JSON.parse(prevContent) as Record<string, unknown>;
      if (typeof prevParsed?.jobId === 'string' && verifyCheckpointPayload(prevParsed, prevParsed.jobId)) {
        writeFileAtomic(resolvedBackup, prevContent);
      }
    } catch {
      // Never overwrite a good backup with a corrupted primary
    }
  }

  writeFileAtomic(resolvedPrimary, content);
}

/**
 * Builds and atomically saves a durable production checkpoint (primary + previous .bak)
 * reflecting every verified saved fragment and all remaining pending fragments.
 */
export function saveProductionCheckpoint(
  jobId: string,
  opts?: { currentSegmentIndex?: number | null }
): ProductionCheckpoint | null {
  if (!isSafeJobId(jobId)) return null;
  const job = store.getJob(jobId);
  if (!job) return null;

  const book = store.getBook(job.bookId);
  const segments = store.listSegments(jobId);
  const paths = getCheckpointPaths(jobId);
  const now = new Date().toISOString();

  const savedSegments: SavedSegmentCheckpointEntry[] = [];
  const pendingSegmentIndices: number[] = [];
  const voicesSet = new Set<string>();
  if (job.voiceName) voicesSet.add(job.voiceName);
  else if (job.voiceId) voicesSet.add(job.voiceId);

  let lastCompletedSeg: SegmentRecord | null = null;
  let firstPendingSeg: SegmentRecord | null = null;

  for (const seg of segments) {
    if (seg.status === 'completed' && seg.verified && seg.audioPath) {
      savedSegments.push({
        id: seg.id,
        segmentIndex: seg.segmentIndex,
        chapterTitle: seg.chapterTitle ?? null,
        audioPath: seg.audioPath,
        durationSec: seg.durationSec ?? 0,
        sizeBytes: seg.sizeBytes ?? 0,
        sha256: seg.audioSha256 ?? null,
        integrityState: seg.integrityState ?? 'verified',
        savedAt: seg.savedAt ?? seg.updatedAt ?? now,
      });
      lastCompletedSeg = seg;
    } else {
      pendingSegmentIndices.push(seg.segmentIndex);
      if (!firstPendingSeg) firstPendingSeg = seg;
    }
  }

  const currentIdx =
    opts?.currentSegmentIndex !== undefined
      ? opts.currentSegmentIndex
      : firstPendingSeg?.segmentIndex ?? lastCompletedSeg?.segmentIndex ?? null;
  const currentSeg =
    currentIdx !== null
      ? segments.find((s) => s.segmentIndex === currentIdx) ?? firstPendingSeg ?? lastCompletedSeg
      : firstPendingSeg ?? lastCompletedSeg;

  const payloadWithoutChecksum: Omit<ProductionCheckpoint, 'checksum'> = {
    version: 1,
    jobId: job.id,
    bookId: job.bookId,
    title: book?.title || job.bookTitle || 'Audiolivro',
    author: book?.author || job.bookAuthor || '',
    language: book?.language || job.bookLanguage || 'pt-BR',
    textReference: {
      fullTextPath: book?.fullTextPath ?? null,
      bookTextHash: book?.textHash ?? null,
      wordCount: book?.wordCount ?? job.bookWordCount ?? 0,
      charCount: book?.charCount ?? 0,
      totalSegments: job.totalSegments,
    },
    settings: {
      narrationStyle: job.narrationStyle || '',
      narrationSpeed: job.narrationSpeed ?? 1.0,
      masteringPreset: job.masteringPreset || 'standard',
      lovecraftConfig: job.lovecraftConfig ?? null,
      directionConfig: job.directionConfig ?? null,
      soundtrackConfig: job.soundtrackConfig ?? null,
      productionMode: job.productionMode ?? 'audiobook_only',
      allowFreeFallback: job.allowFreeFallback,
    },
    providerId: job.providerId,
    originalProviderId: job.originalProviderId || job.providerId,
    voiceId: job.voiceId,
    voiceName: job.voiceName,
    voicesUsed: Array.from(voicesSet),
    currentChapter: currentSeg?.chapterTitle ?? null,
    currentSegmentIndex: currentIdx,
    lastCompletedSegmentIndex: lastCompletedSeg?.segmentIndex ?? null,
    savedSegmentsCount: savedSegments.length,
    pendingSegmentsCount: pendingSegmentIndices.length,
    savedSegments,
    pendingSegmentIndices,
    status: job.status,
    stageStates: computeDefaultStageStates(job),
    savedAt: now,
    storageLocation: paths.storageLocation,
  };

  const checkpoint: ProductionCheckpoint = {
    ...payloadWithoutChecksum,
    checksum: computeCheckpointChecksum(payloadWithoutChecksum),
  };
  const serialized = JSON.stringify(checkpoint, null, 2);

  writeCheckpointWithBackup(paths.internalPrimary, paths.internalBackup, serialized);

  if (paths.externalPrimary && paths.externalBackup) {
    try {
      writeCheckpointWithBackup(paths.externalPrimary, paths.externalBackup, serialized);
    } catch {
      // External mirror error must never erase the valid internal checkpoint
    }
  }

  store.updateJobCheckpointMeta(job.id, now, lastCompletedSeg?.segmentIndex ?? null);
  return checkpoint;
}

export interface LoadedCheckpointResult {
  checkpoint: ProductionCheckpoint | null;
  source: 'primary' | 'backup' | 'db_only';
  backupAvailable: boolean;
  recoveredFromBackup: boolean;
}

/**
 * Loads the most recent valid production checkpoint.
 * Automatically falls back to the previous `.bak.json` backup if the primary file is missing or corrupted,
 * and self-heals the primary file when recovering from backup.
 */
export function loadValidProductionCheckpoint(jobId: string): LoadedCheckpointResult {
  if (!isSafeJobId(jobId)) {
    return { checkpoint: null, source: 'db_only', backupAvailable: false, recoveredFromBackup: false };
  }
  const paths = getCheckpointPaths(jobId);

  const primaryCandidates = [paths.externalPrimary, paths.internalPrimary].filter(
    (p): p is string => Boolean(p)
  );
  const backupCandidates = [paths.externalBackup, paths.internalBackup].filter(
    (p): p is string => Boolean(p)
  );

  let backupAvailable = false;
  let validBackup: ProductionCheckpoint | null = null;
  for (const bp of backupCandidates) {
    if (!fs.existsSync(bp)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(bp, 'utf8'));
      const verified = verifyCheckpointPayload(parsed, jobId);
      if (verified) {
        backupAvailable = true;
        if (!validBackup || verified.savedAt > validBackup.savedAt) {
          validBackup = verified;
        }
      }
    } catch {
      // Corrupt backup candidate ignored
    }
  }

  let validPrimary: ProductionCheckpoint | null = null;
  for (const pp of primaryCandidates) {
    if (!fs.existsSync(pp)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(pp, 'utf8'));
      const verified = verifyCheckpointPayload(parsed, jobId);
      if (verified) {
        if (!validPrimary || verified.savedAt > validPrimary.savedAt) {
          validPrimary = verified;
        }
      }
    } catch {
      // Corrupt primary checkpoint triggers fallback below
    }
  }

  if (validPrimary) {
    return {
      checkpoint: validPrimary,
      source: 'primary',
      backupAvailable,
      recoveredFromBackup: false,
    };
  }

  if (validBackup) {
    // Self-heal corrupted primary using verified backup copy
    try {
      writeFileAtomic(paths.internalPrimary, JSON.stringify(validBackup, null, 2));
    } catch {
      // Keep returning validBackup even if disk is temporarily read-only
    }
    return {
      checkpoint: validBackup,
      source: 'backup',
      backupAvailable: true,
      recoveredFromBackup: true,
    };
  }

  return {
    checkpoint: null,
    source: 'db_only',
    backupAvailable,
    recoveredFromBackup: false,
  };
}

export interface JobIntegrityRecoveryReport {
  jobId: string;
  checkpointSource: 'primary' | 'backup' | 'db_only';
  recoveredFromBackup: boolean;
  totalSegments: number;
  verifiedCount: number;
  reQueuedCount: number;
  missingCount: number;
  corruptCount: number;
  firstPendingSegmentIndex: number | null;
}

/**
 * Verifies saved fragments before resuming or on user demand.
 * Checks existence, readable bytes, size match, SHA-256 checksum (when recorded),
 * and audio format validity. Never deletes or re-generates intact fragments.
 */
export async function verifyJobRecoveryIntegrity(
  jobId: string,
  opts?: { fullAudioDecodeAll?: boolean }
): Promise<JobIntegrityRecoveryReport> {
  const loaded = loadValidProductionCheckpoint(jobId);
  const segments = store.listSegments(jobId);
  const checkpointMap = new Map<string, SavedSegmentCheckpointEntry>();
  if (loaded.checkpoint) {
    for (const entry of loaded.checkpoint.savedSegments) {
      checkpointMap.set(entry.id, entry);
    }
  }

  const completedSegs = segments.filter((s) => s.status === 'completed');
  const tailThresholdIdx = Math.max(0, completedSegs.length - 2);
  const tailIds = new Set(completedSegs.slice(tailThresholdIdx).map((s) => s.id));

  let verifiedCount = 0;
  let missingCount = 0;
  let corruptCount = 0;
  let reQueuedCount = 0;

  for (const seg of segments) {
    const cpEntry = checkpointMap.get(seg.id);
    const candidatePath = seg.audioPath || cpEntry?.audioPath || null;

    if (seg.status !== 'completed') {
      // If checkpoint recorded a completed file that DB lost, restore only after verifying it
      if (cpEntry && candidatePath && fs.existsSync(candidatePath)) {
        try {
          const stat = fs.statSync(candidatePath);
          const actualSha = computeFileSha256(candidatePath);
          const shaMatches = !cpEntry.sha256 || actualSha === cpEntry.sha256;
          if (stat.size > 44 && shaMatches) {
            const check = await validateSegmentAudioFile(candidatePath, seg.wordCount);
            if (check.valid) {
              store.saveSegmentConfirmed(jobId, seg.id, seg.segmentIndex, {
                attempts: Math.max(1, seg.attempts),
                audioPath: candidatePath,
                durationSec: check.durationSec,
                sizeBytes: check.sizeBytes,
                rmsLevel: check.rmsLevel,
                audioSha256: actualSha,
                savedAt: cpEntry.savedAt,
              });
              verifiedCount++;
              continue;
            }
          }
        } catch {
          // Fall through and keep pending
        }
      }
      continue;
    }

    if (!candidatePath || !fs.existsSync(candidatePath)) {
      store.updateSegment(seg.id, {
        status: 'pending',
        verified: false,
        integrityState: 'missing',
        lastError: 'Arquivo do fragmento ausente no armazenamento. Marcado para refazer apenas este trecho.',
        lastErrorCode: 'AUDIO_MISSING',
      });
      missingCount++;
      reQueuedCount++;
      continue;
    }

    let statSize = 0;
    try {
      const fd = fs.openSync(candidatePath, 'r');
      try {
        statSize = fs.fstatSync(fd).size;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      store.updateSegment(seg.id, {
        status: 'pending',
        verified: false,
        integrityState: 'corrupt',
        lastError: 'Arquivo do fragmento não pôde ser lido. Marcado para refazer apenas este trecho.',
        lastErrorCode: 'AUDIO_UNREADABLE',
      });
      corruptCount++;
      reQueuedCount++;
      continue;
    }

    const expectedSize = seg.sizeBytes ?? cpEntry?.sizeBytes ?? null;
    const expectedSha = seg.audioSha256 ?? cpEntry?.sha256 ?? null;
    const mustDeepCheck =
      Boolean(opts?.fullAudioDecodeAll) ||
      tailIds.has(seg.id) ||
      !seg.verified ||
      (expectedSize !== null && statSize !== expectedSize) ||
      statSize <= 44;

    if (!mustDeepCheck && expectedSize !== null && statSize === expectedSize) {
      // Fast integrity check: verify SHA-256 only if missing mismatch or small file? Always verify checksum if stored!
      if (expectedSha) {
        try {
          const actualSha = computeFileSha256(candidatePath);
          if (actualSha !== expectedSha) {
            store.updateSegment(seg.id, {
              status: 'pending',
              verified: false,
              integrityState: 'corrupt',
              lastError: 'Checksum SHA-256 divergente (fragmento alterado ou corrompido).',
              lastErrorCode: 'CHECKSUM_MISMATCH',
            });
            corruptCount++;
            reQueuedCount++;
            continue;
          }
        } catch {
          store.updateSegment(seg.id, {
            status: 'pending',
            verified: false,
            integrityState: 'corrupt',
            lastError: 'Falha ao validar checksum SHA-256 do fragmento.',
            lastErrorCode: 'CHECKSUM_ERROR',
          });
          corruptCount++;
          reQueuedCount++;
          continue;
        }
      }
      verifiedCount++;
      continue;
    }

    const check = await validateSegmentAudioFile(candidatePath, seg.wordCount);
    if (!check.valid) {
      store.updateSegment(seg.id, {
        status: 'pending',
        verified: false,
        integrityState: 'corrupt',
        lastError: check.reasonMessage || 'Áudio do fragmento falhou na verificação de integridade.',
        lastErrorCode: check.reasonCode || 'AUDIO_CORRUPT',
      });
      corruptCount++;
      reQueuedCount++;
      continue;
    }

    const actualSha = computeFileSha256(candidatePath);
    if (expectedSha && actualSha !== expectedSha) {
      store.updateSegment(seg.id, {
        status: 'pending',
        verified: false,
        integrityState: 'corrupt',
        lastError: 'Checksum SHA-256 divergente (fragmento alterado ou corrompido).',
        lastErrorCode: 'CHECKSUM_MISMATCH',
      });
      corruptCount++;
      reQueuedCount++;
      continue;
    }

    // Backfill checksum if an older completed segment didn't have one yet
    if (!seg.audioSha256 || !seg.verified || seg.integrityState !== 'verified') {
      store.saveSegmentConfirmed(jobId, seg.id, seg.segmentIndex, {
        attempts: Math.max(1, seg.attempts),
        audioPath: candidatePath,
        durationSec: check.durationSec,
        sizeBytes: check.sizeBytes,
        rmsLevel: check.rmsLevel,
        audioSha256: actualSha,
        savedAt: seg.savedAt ?? seg.updatedAt,
      });
    }
    verifiedCount++;
  }

  store.refreshJobCounts(jobId);
  const nextPending = store.getNextPendingSegment(jobId);

  if (reQueuedCount > 0 || loaded.recoveredFromBackup) {
    saveProductionCheckpoint(jobId, {
      currentSegmentIndex: nextPending?.segmentIndex ?? null,
    });
  }

  return {
    jobId,
    checkpointSource: loaded.source,
    recoveredFromBackup: loaded.recoveredFromBackup,
    totalSegments: segments.length,
    verifiedCount,
    reQueuedCount,
    missingCount,
    corruptCount,
    firstPendingSegmentIndex: nextPending?.segmentIndex ?? null,
  };
}

export function getStoragePersistenceReport(): StoragePersistenceInfo {
  const status = getStorageStatusReport({ skipProbe: true });
  const isContainerEphemeral = Boolean(process.env.K_SERVICE || process.env.CLOUD_RUN_JOB);
  const warning = isContainerEphemeral
    ? 'Neste ambiente em nuvem, o disco interno do servidor é local à instância e pode ser redefinido em novos deploys. Para máxima segurança de longo prazo, configure uma pasta persistente externa em Configurações e mantenha o espelho no navegador (IndexedDB).'
    : null;

  return {
    serverDurableDisk: true,
    serverSqlitePersistent: true,
    externalStorageReady: status.externalReady,
    externalStoragePath: status.config.externalStoragePath,
    browserIndexedDbSupportedNote:
      'O navegador mantém uma cópia complementar dos checkpoints em IndexedDB (sem depender apenas de RAM ou localStorage).',
    warning,
  };
}

export function listRecoverableProductions(deviceId?: string | null): RecoverableProductionSummary[] {
  const jobs = store.listJobs(deviceId);
  const nowMs = Date.now();
  const out: RecoverableProductionSummary[] = [];

  for (const job of jobs) {
    const isCompletedVerified = job.status === 'completed' && job.finalVerified;
    if (isCompletedVerified) continue;

    const loaded = loadValidProductionCheckpoint(job.id);
    const cp = loaded.checkpoint;
    const stats = store.getJobTelemetryStats(job.id);
    const nextPending = store.getNextPendingSegment(job.id);

    const lockExpiresMs = job.lockExpiresAt ? new Date(job.lockExpiresAt).getTime() : 0;
    const lockActive = Boolean(job.lockOwner && lockExpiresMs > nowMs);
    const isAbandoned =
      (job.status === 'processing' || job.status === 'assembling') && !lockActive;

    const completedCount = stats.completedSegments;
    const pendingCount = Math.max(0, job.totalSegments - completedCount);
    const lastSavedIdx =
      cp?.lastCompletedSegmentIndex ?? job.lastSavedSegmentIndex ?? (completedCount > 0 ? completedCount - 1 : null);
    const hasFinalAudio = Boolean(job.finalMp3Path && fs.existsSync(job.finalMp3Path));
    const effective = getEffectiveJobOutputDir(job.id);

    out.push({
      jobId: job.id,
      bookId: job.bookId,
      title: job.bookTitle || cp?.title || 'Audiolivro',
      author: job.bookAuthor || cp?.author || '',
      language: job.bookLanguage || cp?.language || 'pt-BR',
      status: job.status,
      providerId: job.providerId,
      voiceId: job.voiceId,
      voiceName: job.voiceName,
      totalSegments: job.totalSegments,
      completedSegments: completedCount,
      pendingSegments: pendingCount,
      failedSegments: stats.failedSegments,
      lastSavedAt: cp?.savedAt ?? job.lastCheckpointAt ?? job.updatedAt,
      lastSavedSegmentIndex: lastSavedIdx,
      lastCheckpointChapter: cp?.currentChapter ?? nextPending?.chapterTitle ?? null,
      nextPendingSegmentIndex: nextPending?.segmentIndex ?? null,
      checkpointSource: loaded.source,
      checkpointBackupAvailable: loaded.backupAvailable,
      integrityState:
        stats.failedSegments > 0
          ? 'degraded'
          : loaded.recoveredFromBackup || isAbandoned
            ? 'needs_check'
            : 'ok',
      lockActive,
      lockOwner: lockActive ? job.lockOwner ?? null : null,
      lockExpiresAt: lockActive ? job.lockExpiresAt ?? null : null,
      isAbandoned,
      canResume: !lockActive && (pendingCount > 0 || !job.finalVerified),
      hasFinalAudio,
      errorCode: job.errorCode,
      errorMessage: job.errorMessage,
      storageLocation: effective.storageMode,
    });
  }

  out.sort((a, b) => (b.lastSavedAt || '').localeCompare(a.lastSavedAt || ''));
  return out;
}
