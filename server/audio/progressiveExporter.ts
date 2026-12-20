import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getHardwareRuntimeProfile } from '../capacity/hardwareProfile.ts';
import { getJobDir, store } from '../db.ts';
import { runFfmpeg, withHeavyFfmpegLock } from '../media/ffmpegResolver.ts';
import {
  checkDiskSpaceForBatch,
  DiskSpaceLowError,
  getEffectiveJobOutputDir,
  getStorageSettings,
} from '../storage/storageManager.ts';
import type { ProgressiveCheckpointSummary, SegmentRecord } from '../types.ts';
import { verifyDownloadReadyMp3, verifyFinalMp3 } from './mp3Assembler.ts';

export interface ProgressiveBatchEntry {
  batchIndex: number;
  startSegmentIndex: number;
  endSegmentIndex: number;
  segmentCount: number;
  offsetBytes: number;
  sizeBytes: number;
  durationSec: number;
  sha256: string;
  committedAt: string;
}

export interface ProgressiveManifest {
  version: 1;
  jobId: string;
  storageMode: 'internal' | 'external';
  outputPath: string;
  committedSegments: number;
  committedThroughIndex: number;
  committedBytes: number;
  committedDurationSec: number;
  prunedSegmentFiles: number;
  integrityHash: string;
  lastBatchAt: string | null;
  batches: ProgressiveBatchEntry[];
}

function getManifestLocations(jobId: string): {
  dir: string;
  storageMode: 'internal' | 'external';
  manifestPath: string;
  outputPath: string;
} {
  // Prefer an existing manifest location so an interrupted job stays consistent
  const internalDir = getJobDir(jobId);
  const internalManifest = path.join(internalDir, 'progressive_manifest.json');
  if (fs.existsSync(internalManifest)) {
    return {
      dir: internalDir,
      storageMode: 'internal',
      manifestPath: internalManifest,
      outputPath: path.join(internalDir, 'progressive_output.mp3'),
    };
  }

  const effective = getEffectiveJobOutputDir(jobId);
  return {
    dir: effective.dir,
    storageMode: effective.storageMode,
    manifestPath: path.join(effective.dir, 'progressive_manifest.json'),
    outputPath: path.join(effective.dir, 'progressive_output.mp3'),
  };
}

export function loadProgressiveManifest(jobId: string): ProgressiveManifest | null {
  const internalDir = getJobDir(jobId);
  const effective = getEffectiveJobOutputDir(jobId);
  const candidates = [
    path.join(effective.dir, 'progressive_manifest.json'),
    path.join(internalDir, 'progressive_manifest.json'),
  ];

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as ProgressiveManifest;
      if (parsed && parsed.version === 1 && parsed.jobId === jobId && typeof parsed.outputPath === 'string') {
        return parsed;
      }
    } catch {
      // Ignore corrupt manifest candidate
    }
  }
  return null;
}

function saveManifestAtomically(manifestPath: string, manifest: ProgressiveManifest): void {
  const tmpPath = `${manifestPath}.tmp-${process.pid}-${Date.now()}`;
  const content = JSON.stringify(manifest, null, 2);
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, manifestPath);
}

function computeIntegrityHash(batches: ProgressiveBatchEntry[]): string {
  const h = crypto.createHash('sha256');
  for (const b of batches) {
    h.update(`${b.batchIndex}:${b.startSegmentIndex}-${b.endSegmentIndex}:${b.offsetBytes}:${b.sizeBytes}:${b.sha256}\n`);
  }
  return h.digest('hex').slice(0, 24);
}

export function getProgressiveCheckpointSummary(jobId: string): ProgressiveCheckpointSummary {
  const manifest = loadProgressiveManifest(jobId);
  if (!manifest) {
    const loc = getEffectiveJobOutputDir(jobId);
    return {
      active: false,
      manifestExists: false,
      storageMode: loc.storageMode,
      outputPath: null,
      committedSegments: 0,
      committedThroughIndex: -1,
      committedBytes: 0,
      committedDurationSec: 0,
      batchesCommitted: 0,
      prunedSegmentFiles: 0,
      lastBatchAt: null,
      integrityHash: null,
    };
  }

  return {
    active: manifest.committedSegments > 0,
    manifestExists: true,
    storageMode: manifest.storageMode,
    outputPath: manifest.outputPath,
    committedSegments: manifest.committedSegments,
    committedThroughIndex: manifest.committedThroughIndex,
    committedBytes: manifest.committedBytes,
    committedDurationSec: manifest.committedDurationSec,
    batchesCommitted: manifest.batches.length,
    prunedSegmentFiles: manifest.prunedSegmentFiles,
    lastBatchAt: manifest.lastBatchAt,
    integrityHash: manifest.integrityHash,
  };
}

/**
 * Stream-appends a verified batch MP3 file onto `progressive_output.mp3` using a single
 * reusable fixed-size Buffer (no full-file RAM buffering). Truncates any dangling crash
 * tail beyond `manifest.committedBytes` before appending.
 */
function streamAppendFileWithReusableBuffer(params: {
  sourcePath: string;
  targetPath: string;
  expectedOffsetBytes: number;
  chunkBytes: number;
}): { writtenBytes: number; sha256: string } {
  const { sourcePath, targetPath, expectedOffsetBytes, chunkBytes } = params;
  const safeChunkBytes = Math.max(64 * 1024, Math.min(2 * 1024 * 1024, chunkBytes));
  const reusableBuffer = Buffer.allocUnsafe(safeChunkBytes);
  const hash = crypto.createHash('sha256');

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const srcFd = fs.openSync(sourcePath, 'r');
  const dstFlags = fs.existsSync(targetPath) ? 'r+' : 'w+';
  const dstFd = fs.openSync(targetPath, dstFlags);

  let totalWritten = 0;
  try {
    const dstStat = fs.fstatSync(dstFd);
    // Crash recovery: truncate any partial tail left by a killed previous append
    if (dstStat.size !== expectedOffsetBytes) {
      if (dstStat.size > expectedOffsetBytes) {
        fs.ftruncateSync(dstFd, expectedOffsetBytes);
      } else {
        throw new Error(
          `Arquivo progressivo menor que o checkpoint esperado (${dstStat.size} < ${expectedOffsetBytes} bytes).`
        );
      }
    }

    let readPos = 0;
    let writePos = expectedOffsetBytes;
    while (true) {
      const bytesRead = fs.readSync(srcFd, reusableBuffer, 0, safeChunkBytes, readPos);
      if (bytesRead <= 0) break;
      const chunkView = reusableBuffer.subarray(0, bytesRead);
      hash.update(chunkView);
      let writtenThisChunk = 0;
      while (writtenThisChunk < bytesRead) {
        writtenThisChunk += fs.writeSync(
          dstFd,
          reusableBuffer,
          writtenThisChunk,
          bytesRead - writtenThisChunk,
          writePos + writtenThisChunk
        );
      }
      readPos += bytesRead;
      writePos += bytesRead;
      totalWritten += bytesRead;
    }

    fs.fsyncSync(dstFd);
  } finally {
    fs.closeSync(srcFd);
    fs.closeSync(dstFd);
  }

  return {
    writtenBytes: totalWritten,
    sha256: hash.digest('hex').slice(0, 24),
  };
}

/**
 * Encodes a batch of verified segments directly to a temporary MP3 batch (without Xing tag
 * so progressive concatenation remains exact), stream-appends it onto `progressive_output.mp3`,
 * commits the manifest atomically, deletes the temp batch MP3 immediately, and optionally prunes
 * committed raw WAV segment files to keep peak disk usage strictly bounded.
 */
export async function appendSegmentsBatchToProgressiveOutput(params: {
  jobId: string;
  segments: SegmentRecord[];
  pruneCommittedWavs?: boolean;
  safetyMarginOverrideBytes?: number;
  bitrateKbps?: number;
}): Promise<{
  committed: boolean;
  manifest: ProgressiveManifest;
  batchEntry: ProgressiveBatchEntry;
  prunedFilesCount: number;
  freedWavBytes: number;
}> {
  const { jobId, segments } = params;
  if (segments.length === 0) {
    throw new Error('Nenhum segmento fornecido para lote progressivo.');
  }

  const ordered = [...segments].sort((a, b) => a.segmentIndex - b.segmentIndex);
  const existing = loadProgressiveManifest(jobId);
  const loc = existing
    ? {
        dir: path.dirname(existing.outputPath),
        storageMode: existing.storageMode,
        manifestPath: path.join(path.dirname(existing.outputPath), 'progressive_manifest.json'),
        outputPath: existing.outputPath,
      }
    : getManifestLocations(jobId);

  fs.mkdirSync(loc.dir, { recursive: true });

  const manifest: ProgressiveManifest = existing ?? {
    version: 1,
    jobId,
    storageMode: loc.storageMode,
    outputPath: loc.outputPath,
    committedSegments: 0,
    committedThroughIndex: -1,
    committedBytes: 0,
    committedDurationSec: 0,
    prunedSegmentFiles: 0,
    integrityHash: '',
    lastBatchAt: null,
    batches: [],
  };

  // Validate contiguous ordering relative to committedThroughIndex
  const expectedStart = manifest.committedThroughIndex + 1;
  if (ordered[0].segmentIndex !== expectedStart) {
    throw new Error(
      `Lote progressivo fora de ordem: esperado segmento ${expectedStart}, recebido ${ordered[0].segmentIndex}.`
    );
  }
  for (let i = 0; i < ordered.length; i++) {
    const seg = ordered[i];
    if (seg.segmentIndex !== expectedStart + i) {
      throw new Error(`Lote progressivo possui lacuna no segmento ${expectedStart + i}.`);
    }
    if (seg.status !== 'completed' || !seg.audioPath || !fs.existsSync(seg.audioPath)) {
      throw new Error(`Segmento ${seg.segmentIndex} ausente ou não concluído para commit progressivo.`);
    }
  }

  const hw = getHardwareRuntimeProfile(loc.dir);
  const batchDurSec = ordered.reduce((acc, s) => acc + Math.max(0, s.durationSec ?? 0), 0);
  const bitrateKbps = params.bitrateKbps ?? 128;
  const estimatedBatchMp3Bytes = Math.max(
    4 * 1024 * 1024,
    Math.round(((Math.max(10, batchDurSec) * bitrateKbps * 1000) / 8) * 1.35)
  );

  const spaceCheck = checkDiskSpaceForBatch(
    loc.dir,
    estimatedBatchMp3Bytes * 2, // temp batch + appended bytes
    params.safetyMarginOverrideBytes
  );
  if (!spaceCheck.ok) {
    throw new DiskSpaceLowError({
      freeBytes: spaceCheck.freeBytes,
      requiredBytes: spaceCheck.requiredBytes,
      targetDir: loc.dir,
      message: spaceCheck.message || undefined,
    });
  }

  const batchIndex = manifest.batches.length;
  const batchTmpDir = path.join(loc.dir, 'assembly_batches');
  fs.mkdirSync(batchTmpDir, { recursive: true });
  const batchId = String(batchIndex).padStart(6, '0');
  const batchListPath = path.join(batchTmpDir, `prog_${batchId}.txt`);
  const batchMp3Path = path.join(batchTmpDir, `prog_${batchId}.tmp.mp3`);

  try {
    const lines = ordered.map((s) => `file '${s.audioPath!.replace(/'/g, "'\\''")}'`);
    fs.writeFileSync(batchListPath, lines.join('\n'), 'utf8');

    await withHeavyFfmpegLock(() =>
      runFfmpeg(
        [
          '-y',
          '-f',
          'concat',
          '-safe',
          '0',
          '-i',
          batchListPath,
          '-vn',
          '-af',
          'aresample=async=1:first_pts=0',
          '-c:a',
          'libmp3lame',
          '-b:a',
          `${bitrateKbps}k`,
          '-ar',
          '24000',
          '-ac',
          '1',
          '-write_xing',
          '0',
          '-f',
          'mp3',
          batchMp3Path,
        ],
        { maxBuffer: 16 * 1024 * 1024 }
      )
    );

    const check = verifyDownloadReadyMp3(batchMp3Path);
    if (!check.ok) {
      throw new Error(`Lote progressivo ${batchId} inválido após codificação: ${check.reason}`);
    }

    const appended = streamAppendFileWithReusableBuffer({
      sourcePath: batchMp3Path,
      targetPath: manifest.outputPath,
      expectedOffsetBytes: manifest.committedBytes,
      chunkBytes: hw.wavChunkBytes,
    });

    if (appended.writtenBytes !== check.sizeBytes) {
      throw new Error(
        `Divergência de bytes ao anexar lote ${batchId} (${appended.writtenBytes} vs ${check.sizeBytes}).`
      );
    }

    const nowIso = new Date().toISOString();
    const batchEntry: ProgressiveBatchEntry = {
      batchIndex,
      startSegmentIndex: ordered[0].segmentIndex,
      endSegmentIndex: ordered[ordered.length - 1].segmentIndex,
      segmentCount: ordered.length,
      offsetBytes: manifest.committedBytes,
      sizeBytes: appended.writtenBytes,
      durationSec: Number(batchDurSec.toFixed(3)),
      sha256: appended.sha256,
      committedAt: nowIso,
    };

    manifest.batches.push(batchEntry);
    manifest.committedSegments += ordered.length;
    manifest.committedThroughIndex = ordered[ordered.length - 1].segmentIndex;
    manifest.committedBytes += appended.writtenBytes;
    manifest.committedDurationSec = Number(
      (manifest.committedDurationSec + batchDurSec).toFixed(3)
    );
    manifest.integrityHash = computeIntegrityHash(manifest.batches);
    manifest.lastBatchAt = nowIso;

    saveManifestAtomically(loc.manifestPath, manifest);

    // Immediately remove temp batch MP3 + concat list so only the progressive output remains
    if (fs.existsSync(batchMp3Path)) fs.unlinkSync(batchMp3Path);
    if (fs.existsSync(batchListPath)) fs.unlinkSync(batchListPath);
    try {
      if (fs.readdirSync(batchTmpDir).length === 0) {
        fs.rmdirSync(batchTmpDir);
      }
    } catch {
      // ignore
    }

    // Optionally prune raw WAV files now that they are durably fsynced into progressive_output.mp3
    let prunedFilesCount = 0;
    let freedWavBytes = 0;
    const settings = getStorageSettings();
    const shouldPrune = params.pruneCommittedWavs ?? settings.autoPruneCommittedSegments;
    if (shouldPrune) {
      for (const seg of ordered) {
        if (!seg.audioPath || !fs.existsSync(seg.audioPath)) continue;
        try {
          const st = fs.statSync(seg.audioPath);
          fs.unlinkSync(seg.audioPath);
          freedWavBytes += st.size;
          prunedFilesCount++;
        } catch {
          // ignore
        }
      }
      if (prunedFilesCount > 0) {
        manifest.prunedSegmentFiles += prunedFilesCount;
        saveManifestAtomically(loc.manifestPath, manifest);
      }
    }

    return {
      committed: true,
      manifest,
      batchEntry,
      prunedFilesCount,
      freedWavBytes,
    };
  } catch (err) {
    try {
      if (fs.existsSync(batchMp3Path)) fs.unlinkSync(batchMp3Path);
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(batchListPath)) fs.unlinkSync(batchListPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Checks contiguous completed segments starting right after `committedThroughIndex`.
 * If at least `minBatchSize` segments are ready (or `flushAll` is true), commits a batch.
 */
export async function commitContiguousSegmentsBatch(params: {
  jobId: string;
  batchSize: number;
  flushAll?: boolean;
  pruneCommittedWavs?: boolean;
}): Promise<{
  batchesCommittedNow: number;
  prunedFilesCount: number;
  freedWavBytes: number;
  manifest: ProgressiveManifest | null;
}> {
  const { jobId, batchSize, flushAll, pruneCommittedWavs } = params;
  const segments = store.listSegments(jobId);
  if (segments.length === 0) {
    return { batchesCommittedNow: 0, prunedFilesCount: 0, freedWavBytes: 0, manifest: null };
  }

  const ordered = [...segments].sort((a, b) => a.segmentIndex - b.segmentIndex);
  let manifest = loadProgressiveManifest(jobId);
  let nextExpected = manifest ? manifest.committedThroughIndex + 1 : 0;
  let batchesCommittedNow = 0;
  let prunedFilesCount = 0;
  let freedWavBytes = 0;

  while (nextExpected < ordered.length) {
    const contiguous: SegmentRecord[] = [];
    for (let i = nextExpected; i < ordered.length && contiguous.length < batchSize; i++) {
      const seg = ordered[i];
      if (
        seg.segmentIndex === nextExpected + contiguous.length &&
        seg.status === 'completed' &&
        seg.verified &&
        seg.audioPath &&
        fs.existsSync(seg.audioPath)
      ) {
        contiguous.push(seg);
      } else {
        break;
      }
    }

    if (contiguous.length === 0) break;
    if (!flushAll && contiguous.length < batchSize) break;

    const result = await appendSegmentsBatchToProgressiveOutput({
      jobId,
      segments: contiguous,
      pruneCommittedWavs,
    });
    manifest = result.manifest;
    batchesCommittedNow++;
    prunedFilesCount += result.prunedFilesCount;
    freedWavBytes += result.freedWavBytes;
    nextExpected = manifest.committedThroughIndex + 1;
  }

  return { batchesCommittedNow, prunedFilesCount, freedWavBytes, manifest };
}

/**
 * Promotes a verified `progressive_output.mp3` into the canonical `audiobook.mp3` with ID3
 * metadata via stream-copy (zero re-encoding, minimal temp disk).
 */
export async function finalizeProgressiveOutputToMp3(params: {
  jobId: string;
  title: string;
  author: string;
}): Promise<{
  mp3Path: string;
  durationSec: number;
  sizeBytes: number;
  bitrate: number;
  sampleRate: number;
  verified: boolean;
}> {
  const manifest = loadProgressiveManifest(params.jobId);
  if (!manifest || !fs.existsSync(manifest.outputPath)) {
    throw new Error('Manifesto progressivo ou arquivo intermediário não encontrado.');
  }

  const outDir = path.dirname(manifest.outputPath);
  const finalMp3Path = path.join(outDir, 'audiobook.mp3');
  const tmpMp3Path = path.join(outDir, `audiobook.tmp-${Date.now()}.mp3`);

  const spaceCheck = checkDiskSpaceForBatch(outDir, manifest.committedBytes);
  if (!spaceCheck.ok) {
    throw new DiskSpaceLowError({
      freeBytes: spaceCheck.freeBytes,
      requiredBytes: spaceCheck.requiredBytes,
      targetDir: outDir,
      message:
        'Espaço insuficiente para gravar cabeçalho ID3 final sem duplicar o arquivo progressivo. Libere espaço ou use armazenamento externo.',
    });
  }

  try {
    await withHeavyFfmpegLock(() =>
      runFfmpeg(
        [
          '-y',
          '-i',
          manifest.outputPath,
          '-vn',
          '-c:a',
          'copy',
          '-id3v2_version',
          '3',
          '-metadata',
          `title=${params.title || 'Audiolivro'}`,
          '-metadata',
          `artist=${params.author || 'Voz de Epona'}`,
          '-metadata',
          'album=Voz de Epona',
          tmpMp3Path,
        ],
        { maxBuffer: 16 * 1024 * 1024 }
      )
    );

    const verified = await verifyFinalMp3(tmpMp3Path);
    const readyCheck = verifyDownloadReadyMp3(tmpMp3Path);
    if (!readyCheck.ok) {
      throw new Error(readyCheck.reason);
    }

    fs.renameSync(tmpMp3Path, finalMp3Path);

    // Safe cleanup: only remove progressive_output.mp3 after finalMp3Path exists & is verified
    if (
      fs.existsSync(finalMp3Path) &&
      fs.statSync(finalMp3Path).size >= 512 &&
      path.resolve(manifest.outputPath) !== path.resolve(finalMp3Path)
    ) {
      try {
        fs.unlinkSync(manifest.outputPath);
      } catch {
        // ignore
      }
    }

    return {
      mp3Path: finalMp3Path,
      durationSec: verified.durationSec,
      sizeBytes: verified.sizeBytes,
      bitrate: verified.bitrate,
      sampleRate: verified.sampleRate,
      verified: true,
    };
  } catch (err) {
    try {
      if (fs.existsSync(tmpMp3Path)) fs.unlinkSync(tmpMp3Path);
    } catch {
      // ignore
    }
    throw err;
  }
}
