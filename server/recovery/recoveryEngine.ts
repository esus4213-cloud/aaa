import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { probeDiskSpace } from '../capacity/hardwareProfile.ts';
import { db, getJobDir, store, writeFileAtomic } from '../db.ts';
import { getPiperDiagnostics } from '../tts/engines/piperEngine.ts';
import {
  getFfmpegDiagnostics,
  isFfmpegEnoentError,
  runFfmpeg,
  runFfprobe,
  withHeavyFfmpegLock,
} from '../media/ffmpegResolver.ts';
import {
  applyMemoryBackpressure,
  getMemoryTelemetrySnapshot,
} from '../memory/memoryMonitor.ts';
import { validateExternalStoragePath } from '../storage/storageManager.ts';
import { saveProductionCheckpoint } from '../storage/checkpointManager.ts';
import type {
  AudioContainerFormat,
  BookRecord,
  CorruptFragmentDetail,
  DetectedProjectGroup,
  DuplicateFragmentGroup,
  FragmentClassification,
  FragmentIntegrityState,
  FragmentRecord,
  JobRecord,
  ProjectManifestV1,
  RecoveredProjectRecord,
  RecoveryAssemblyResult,
  RecoveryAuditReport,
  RecoveryFolderOrganizationResult,
  SegmentRecord,
} from '../types.ts';
import {
  buildContiguousRanges,
  compareNaturalStrings,
  detectAudioFormatFromMagicBytes,
  formatStandardFragmentFilename,
  getFormatFromExtension,
  inspectWavHeaderFromChunk,
  isTempOrPartialFilename,
  KNOWN_AUDIO_EXTENSIONS,
  parseFragmentFilename,
  shouldIgnoreDirectoryName,
} from './fragmentParser.ts';

// Ensure durable SQLite table for recovered projects catalog
db.exec(`
  CREATE TABLE IF NOT EXISTS recovered_projects (
    id TEXT PRIMARY KEY,
    device_id TEXT,
    title TEXT NOT NULL,
    source_root_path TEXT NOT NULL,
    organized_root_path TEXT,
    manifest_path TEXT,
    linked_book_id TEXT,
    linked_job_id TEXT,
    status TEXT NOT NULL,
    total_found INTEGER NOT NULL DEFAULT 0,
    valid_count INTEGER NOT NULL DEFAULT 0,
    missing_count INTEGER NOT NULL DEFAULT 0,
    duplicate_count INTEGER NOT NULL DEFAULT 0,
    corrupt_count INTEGER NOT NULL DEFAULT 0,
    total_duration_sec REAL NOT NULL DEFAULT 0,
    total_bytes INTEGER NOT NULL DEFAULT 0,
    assembled_output_path TEXT,
    assembled_duration_sec REAL,
    assembled_size_bytes INTEGER,
    assembled_verified INTEGER NOT NULL DEFAULT 0,
    last_error_code TEXT,
    last_error_message TEXT,
    audit_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_recovered_projects_device ON recovered_projects(device_id, updated_at DESC);
`);

const RECOVERY_ROOT = path.resolve(process.cwd(), 'data', 'recovery');
const RECOVERY_UPLOADS_ROOT = path.resolve(process.cwd(), 'data', 'recovery_uploads');
fs.mkdirSync(RECOVERY_ROOT, { recursive: true });
fs.mkdirSync(RECOVERY_UPLOADS_ROOT, { recursive: true });

export function getRecoveryUploadsDir(projectId: string): string {
  const safeId = sanitizeSafeId(projectId);
  const dir = path.join(RECOVERY_UPLOADS_ROOT, safeId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getRecoveryProjectWorkspaceDir(projectId: string): string {
  const safeId = sanitizeSafeId(projectId);
  const dir = path.join(RECOVERY_ROOT, safeId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sanitizeSafeId(raw: string): string {
  const cleaned = String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
  if (!cleaned) {
    throw new Error('Identificador de projeto inválido.');
  }
  return cleaned;
}

function sanitizeFolderTitle(raw: string): string {
  const cleaned = String(raw || 'Projeto_Recuperado')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  return cleaned || 'Projeto_Recuperado';
}

function escapeConcatPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  return `'${normalized.replace(/'/g, "'\\''")}'`;
}

/** Streaming SHA-256 hash so even huge fragments never load fully into RAM. */
export function computeStreamingSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { highWaterMark: 128 * 1024 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function readHeaderBytes(filePath: string, maxBytes = 4096): Buffer {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

interface ProbeResult {
  ok: boolean;
  durationSec: number | null;
  sampleRate: number | null;
  channels: number | null;
  codec: string | null;
  bitrateBps: number | null;
  error: string | null;
}

async function probeWithFfprobe(filePath: string): Promise<ProbeResult> {
  try {
    const { stdout } = await runFfprobe(
      [
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-show_entries',
        'stream=codec_name,sample_rate,channels,bit_rate,duration:format=duration,bit_rate',
        '-of',
        'json',
        filePath,
      ],
      { timeout: 15_000 }
    );
    const parsed = JSON.parse(stdout || '{}') as {
      streams?: Array<{
        codec_name?: string;
        sample_rate?: string | number;
        channels?: number;
        bit_rate?: string | number;
        duration?: string | number;
      }>;
      format?: { duration?: string | number; bit_rate?: string | number };
    };
    const stream = parsed.streams?.[0];
    if (!stream) {
      return {
        ok: false,
        durationSec: null,
        sampleRate: null,
        channels: null,
        codec: null,
        bitrateBps: null,
        error: 'Nenhuma faixa de áudio válida encontrada pelo FFprobe.',
      };
    }
    const durRaw = stream.duration ?? parsed.format?.duration;
    const dur = durRaw !== undefined ? Number(durRaw) : NaN;
    const sr = stream.sample_rate !== undefined ? Number(stream.sample_rate) : NaN;
    const brRaw = stream.bit_rate ?? parsed.format?.bit_rate;
    const br = brRaw !== undefined ? Number(brRaw) : NaN;
    return {
      ok: Number.isFinite(dur) && dur > 0,
      durationSec: Number.isFinite(dur) && dur >= 0 ? Number(dur.toFixed(3)) : null,
      sampleRate: Number.isFinite(sr) && sr > 0 ? Math.round(sr) : null,
      channels: typeof stream.channels === 'number' && stream.channels > 0 ? stream.channels : null,
      codec: stream.codec_name || null,
      bitrateBps: Number.isFinite(br) && br > 0 ? Math.round(br) : null,
      error: Number.isFinite(dur) && dur > 0 ? null : 'Duração ausente ou zerada.',
    };
  } catch (err) {
    if (isFfmpegEnoentError(err)) {
      return {
        ok: false,
        durationSec: null,
        sampleRate: null,
        channels: null,
        codec: null,
        bitrateBps: null,
        error: 'FFPROBE_UNAVAILABLE',
      };
    }
    return {
      ok: false,
      durationSec: null,
      sampleRate: null,
      channels: null,
      codec: null,
      bitrateBps: null,
      error: (err as Error).message || 'Falha ao ler metadados do áudio.',
    };
  }
}

/**
 * Basic non-FFmpeg sanity check for MP3/M4A/AAC/OGG/FLAC when FFprobe is absent.
 * Estimates duration only when safely derivable (null otherwise — never fabricates).
 */
function inspectNonWavWithoutFfprobe(
  filePath: string,
  sizeBytes: number,
  format: AudioContainerFormat
): {
  valid: boolean;
  integrityState: FragmentIntegrityState;
  reason: string | null;
  durationSec: number | null;
} {
  if (sizeBytes === 0) {
    return {
      valid: false,
      integrityState: 'empty',
      reason: 'Arquivo de áudio vazio (0 bytes).',
      durationSec: 0,
    };
  }
  if (sizeBytes < 256) {
    return {
      valid: false,
      integrityState: 'truncated',
      reason: `Arquivo ${format.toUpperCase()} muito pequeno (${sizeBytes} bytes) para conter áudio válido.`,
      durationSec: null,
    };
  }
  // Confirm readable header + tail bytes without loading whole file
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const tail = Buffer.alloc(16);
      fs.readSync(fd, tail, 0, Math.min(16, sizeBytes), Math.max(0, sizeBytes - 16));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return {
      valid: false,
      integrityState: 'unreadable',
      reason: 'Não foi possível ler os dados finais do arquivo.',
      durationSec: null,
    };
  }
  return {
    valid: true,
    integrityState: 'verified',
    reason: null,
    durationSec: null,
  };
}

/**
 * Safely creates a repaired WAV copy with corrected RIFF/data chunk lengths.
 * Never modifies or deletes the original file.
 */
export function repairWavHeaderToCopy(
  sourcePath: string,
  destPath: string
): { ok: boolean; durationSec: number | null; error?: string } {
  try {
    const stat = fs.statSync(sourcePath);
    if (stat.size < 44) {
      return { ok: false, durationSec: null, error: 'Arquivo pequeno demais para reparo.' };
    }
    const header = readHeaderBytes(sourcePath, 4096);
    const riff = header.subarray(0, 4).toString('ascii');
    const wave = header.subarray(8, 12).toString('ascii');
    if (riff !== 'RIFF' || wave !== 'WAVE') {
      return { ok: false, durationSec: null, error: 'Apenas WAV RIFF PCM pode ser reparado automaticamente.' };
    }

    let offset = 12;
    let byteRate = 0;
    let dataOffset = -1;
    let dataSizeFieldOffset = -1;
    let audioFormat = 0;

    while (offset + 8 <= header.length) {
      const chunkId = header.subarray(offset, offset + 4).toString('ascii');
      const chunkSize = header.readUInt32LE(offset + 4);
      const payloadStart = offset + 8;
      if (chunkId === 'fmt ' && payloadStart + 16 <= header.length) {
        audioFormat = header.readUInt16LE(payloadStart);
        byteRate = header.readUInt32LE(payloadStart + 8);
      } else if (chunkId === 'data') {
        dataSizeFieldOffset = offset + 4;
        dataOffset = payloadStart;
        break;
      }
      offset = payloadStart + chunkSize + (chunkSize % 2);
    }

    if (audioFormat !== 1 || byteRate <= 0 || dataOffset < 0 || dataSizeFieldOffset < 0) {
      return { ok: false, durationSec: null, error: 'Formato interno WAV não suportado para reparo de cabeçalho.' };
    }

    const payloadBytes = Math.max(0, stat.size - dataOffset);
    if (payloadBytes <= 0 || stat.size > 0xffffffff) {
      return { ok: false, durationSec: null, error: 'Sem payload reparável ou excede limite RIFF 4GB.' };
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    // Stream copy to destination so large files don't blow RAM
    fs.copyFileSync(sourcePath, destPath);
    const fd = fs.openSync(destPath, 'r+');
    try {
      const riffSizeBuf = Buffer.alloc(4);
      riffSizeBuf.writeUInt32LE(stat.size - 8, 0);
      fs.writeSync(fd, riffSizeBuf, 0, 4, 4);

      const dataSizeBuf = Buffer.alloc(4);
      dataSizeBuf.writeUInt32LE(payloadBytes, 0);
      fs.writeSync(fd, dataSizeBuf, 0, 4, dataSizeFieldOffset);
    } finally {
      fs.closeSync(fd);
    }

    return {
      ok: true,
      durationSec: Number((payloadBytes / byteRate).toFixed(3)),
    };
  } catch (err) {
    return {
      ok: false,
      durationSec: null,
      error: (err as Error).message || 'Falha ao criar cópia reparada.',
    };
  }
}

interface ScannedFileEntry {
  fullPath: string;
  relativePath: string;
  relativeDir: string;
  filename: string;
  stat: fs.Stats;
}

function collectFilesRecursively(
  rootDir: string,
  maxDepth = 8
): {
  files: ScannedFileEntry[];
  manifestPaths: string[];
  ignoredNonAudioCount: number;
  ignoredTempCount: number;
} {
  const files: ScannedFileEntry[] = [];
  const manifestPaths: string[] = [];
  let ignoredNonAudioCount = 0;
  let ignoredTempCount = 0;

  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const name = entry.name;
      if (entry.isDirectory()) {
        if (depth < maxDepth && !shouldIgnoreDirectoryName(name)) {
          stack.push({ dir: path.join(dir, name), depth: depth + 1 });
        }
        continue;
      }
      if (!entry.isFile()) continue;

      const fullPath = path.join(dir, name);
      if (name.toLowerCase() === 'projeto.json') {
        manifestPaths.push(fullPath);
        continue;
      }
      if (isTempOrPartialFilename(name)) {
        ignoredTempCount++;
        continue;
      }

      const ext = path.extname(name).toLowerCase();
      // Always inspect known audio extensions; also inspect extensionless or unusual
      // files only if they aren't obvious text/json/image files.
      if (KNOWN_AUDIO_EXTENSIONS.has(ext)) {
        try {
          const stat = fs.statSync(fullPath);
          const rel = path.relative(rootDir, fullPath);
          files.push({
            fullPath,
            relativePath: rel,
            relativeDir: path.dirname(rel) === '.' ? '' : path.dirname(rel),
            filename: name,
            stat,
          });
        } catch {
          ignoredTempCount++;
        }
      } else if (!ext || ext === '.bin' || ext === '.dat' || ext === '.aud') {
        // Sniff magic bytes to catch real audio files saved with generic extensions
        try {
          const header = readHeaderBytes(fullPath, 32);
          const magic = detectAudioFormatFromMagicBytes(header);
          if (magic !== 'unknown') {
            const stat = fs.statSync(fullPath);
            const rel = path.relative(rootDir, fullPath);
            files.push({
              fullPath,
              relativePath: rel,
              relativeDir: path.dirname(rel) === '.' ? '' : path.dirname(rel),
              filename: name,
              stat,
            });
          } else {
            ignoredNonAudioCount++;
          }
        } catch {
          ignoredNonAudioCount++;
        }
      } else {
        ignoredNonAudioCount++;
      }
    }
  }

  return { files, manifestPaths, ignoredNonAudioCount, ignoredTempCount };
}

function tryLoadManifest(manifestPaths: string[]): {
  manifest: ProjectManifestV1 | null;
  manifestPath: string | null;
} {
  for (const mp of manifestPaths) {
    try {
      const raw = fs.readFileSync(mp, 'utf8');
      const parsed = JSON.parse(raw) as Partial<ProjectManifestV1>;
      if (parsed && parsed.schemaVersion === 1 && Array.isArray(parsed.fragments)) {
        return { manifest: parsed as ProjectManifestV1, manifestPath: mp };
      }
    } catch {
      // ignore corrupted manifest and continue safely
    }
  }
  return { manifest: null, manifestPath: null };
}

function scoreFragmentForDedup(frag: FragmentRecord): number {
  let score = 0;
  if (frag.integrityState === 'verified') score += 1000;
  if (frag.durationSec && frag.durationSec > 0) score += 200;
  if (frag.sampleRate && frag.sampleRate > 0) score += 50;
  if (frag.orderSource === 'manifest') score += 40;
  if (frag.sizeBytes > 0) score += Math.min(30, frag.sizeBytes / 100_000);
  // Prefer cleaner standardized filename when otherwise identical
  if (/^fragmento_\d+\./i.test(frag.filename)) score += 10;
  return score;
}

export interface ScanFolderOptions {
  folderPath: string;
  projectId?: string;
  title?: string;
  selectedGroupKey?: string | null;
  deviceId?: string | null;
  persistProject?: boolean;
  /** Optional override for tests simulating tight RAM without affecting the host. */
  simulatedFreeRamBytes?: number;
  /** Optional override for tests simulating low disk space. */
  simulatedFreeDiskBytes?: number;
  /** Optional deep FFprobe validation even for WAV files (slower on 1,000+ files). */
  deepFfprobeAll?: boolean;
  /** Bypass external path restriction ONLY for internal staging directories. */
  allowInternalStagingPath?: boolean;
}

/**
 * Core universal recursive scanner & integrity auditor.
 * Processes files in adaptive memory-safe batches, uses streaming SHA-256,
 * validates WAV headers natively even without FFmpeg, detects duplicates and
 * corruption without deleting any original file, and produces a complete
 * RecoveryAuditReport.
 */
export async function scanFolderForRecovery(
  options: ScanFolderOptions
): Promise<{ audit: RecoveryAuditReport; project?: RecoveredProjectRecord }> {
  let normalizedRoot: string;
  if (options.allowInternalStagingPath) {
    normalizedRoot = path.resolve(options.folderPath);
    const uploadsRoot = path.resolve(RECOVERY_UPLOADS_ROOT);
    const recoveryRoot = path.resolve(RECOVERY_ROOT);
    const inUploads =
      normalizedRoot === uploadsRoot || normalizedRoot.startsWith(`${uploadsRoot}${path.sep}`);
    const inRecovery =
      normalizedRoot === recoveryRoot || normalizedRoot.startsWith(`${recoveryRoot}${path.sep}`);
    if (!inUploads && !inRecovery) {
      throw new Error('Diretório interno de staging inválido.');
    }
  } else {
    const check = validateExternalStoragePath(options.folderPath);
    if (!check.ok) {
      throw new Error(check.error);
    }
    normalizedRoot = check.normalized;
  }

  if (!fs.existsSync(normalizedRoot) || !fs.statSync(normalizedRoot).isDirectory()) {
    throw new Error('A pasta informada não existe ou não é um diretório válido.');
  }

  const projectId =
    options.projectId && /^[a-zA-Z0-9_-]{4,80}$/.test(options.projectId)
      ? options.projectId
      : `rec_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

  const [ffmpegDiag, piperDiag] = await Promise.all([
    getFfmpegDiagnostics(false),
    getPiperDiagnostics().catch(() => null),
  ]);

  const ffmpegAvailable = Boolean(ffmpegDiag.found && ffmpegDiag.compatible);
  const ffprobeAvailable = Boolean(ffmpegDiag.ffprobeFound && ffmpegDiag.ffprobePath);
  const piperAvailable = Boolean(
    piperDiag &&
      piperDiag.binaryExists &&
      piperDiag.binaryExecutable &&
      Array.isArray(piperDiag.installedVoices) &&
      piperDiag.installedVoices.length > 0
  );

  const collected = collectFilesRecursively(normalizedRoot);
  const { manifest, manifestPath } = tryLoadManifest(collected.manifestPaths);

  const manifestByPath = new Map<string, FragmentRecord>();
  const manifestByName = new Map<string, FragmentRecord>();
  if (manifest) {
    for (const mf of manifest.fragments) {
      if (mf.originalPath) manifestByPath.set(path.resolve(mf.originalPath), mf);
      if (mf.storagePath) manifestByPath.set(path.resolve(mf.storagePath), mf);
      manifestByName.set(mf.filename.toLowerCase(), mf);
    }
  }

  const fragments: FragmentRecord[] = [];
  const warnings: string[] = [];

  // Process files in memory-adaptive batches so 1,000+ fragments stay safe on low RAM
  let idx = 0;
  while (idx < collected.files.length) {
    const memSnap = getMemoryTelemetrySnapshot({
      simulatedFreeRamBytes: options.simulatedFreeRamBytes,
      targetDir: normalizedRoot,
    });
    const batchSize = Math.max(1, memSnap.recommendedBatchSize);
    const batch = collected.files.slice(idx, idx + batchSize);
    idx += batch.length;

    for (const entry of batch) {
      const ext = path.extname(entry.filename).toLowerCase() || '';
      const extFormat = getFormatFromExtension(entry.filename);
      const manifestEntry =
        manifestByPath.get(path.resolve(entry.fullPath)) ??
        manifestByName.get(entry.filename.toLowerCase()) ??
        null;

      const parsedId = parseFragmentFilename(entry.filename, entry.relativeDir);
      const fragmentNumber =
        manifestEntry?.fragmentNumber ?? parsedId.fragmentNumber;
      const orderSource: FragmentRecord['orderSource'] = manifestEntry
        ? 'manifest'
        : parsedId.orderSource;

      let detectedFormat: AudioContainerFormat = extFormat;
      let integrityState: FragmentIntegrityState = 'verified';
      const integrityNotes: string[] = [];
      let durationSec: number | null = manifestEntry?.durationSec ?? null;
      let sampleRate: number | null = manifestEntry?.sampleRate ?? null;
      let channels: number | null = manifestEntry?.channels ?? null;
      let codec: string | null = manifestEntry?.codec ?? null;
      let bitrateBps: number | null = manifestEntry?.bitrateBps ?? null;
      let sha256: string | null = null;
      let status: FragmentClassification = 'completo';

      if (entry.stat.size === 0) {
        integrityState = 'empty';
        status = 'corrompido';
        integrityNotes.push('Arquivo vazio (0 bytes).');
      } else {
        let headerBuf: Buffer;
        try {
          headerBuf = readHeaderBytes(entry.fullPath, 4096);
        } catch {
          headerBuf = Buffer.alloc(0);
          integrityState = 'unreadable';
          status = 'corrompido';
          integrityNotes.push('Falha ao ler cabeçalho do arquivo.');
        }

        if (headerBuf.length > 0) {
          const magicFormat = detectAudioFormatFromMagicBytes(headerBuf);
          if (magicFormat === 'unknown') {
            integrityState = 'corrupt_header';
            status = 'corrompido';
            integrityNotes.push(
              extFormat !== 'unknown'
                ? `Conteúdo não corresponde a um cabeçalho ${extFormat.toUpperCase()} válido.`
                : 'Formato de áudio desconhecido ou cabeçalho corrompido.'
            );
          } else {
            detectedFormat = magicFormat;
            if (extFormat !== 'unknown' && extFormat !== magicFormat) {
              integrityNotes.push(
                `Extensão "${ext}" diverge do formato real "${magicFormat.toUpperCase()}".`
              );
            }
          }

          if (status === 'completo' && detectedFormat === 'wav') {
            const wavCheck = inspectWavHeaderFromChunk(headerBuf, entry.stat.size);
            sampleRate = wavCheck.sampleRate;
            channels = wavCheck.channels;
            codec = 'pcm_s16le';
            durationSec = wavCheck.durationSec;
            if (wavCheck.sampleRate && wavCheck.channels && wavCheck.bitsPerSample) {
              bitrateBps = wavCheck.sampleRate * wavCheck.channels * wavCheck.bitsPerSample;
            }
            if (!wavCheck.valid) {
              integrityState = wavCheck.integrityState;
              status = wavCheck.integrityState === 'truncated' ? 'incompleto' : 'corrompido';
              if (wavCheck.reason) integrityNotes.push(wavCheck.reason);
            } else if (options.deepFfprobeAll && ffprobeAvailable) {
              const probe = await probeWithFfprobe(entry.fullPath);
              if (!probe.ok && probe.error !== 'FFPROBE_UNAVAILABLE') {
                integrityState = 'corrupt_header';
                status = 'corrompido';
                integrityNotes.push(probe.error || 'Falha na validação FFprobe.');
              } else if (probe.ok) {
                durationSec = probe.durationSec ?? durationSec;
                sampleRate = probe.sampleRate ?? sampleRate;
                channels = probe.channels ?? channels;
                codec = probe.codec ?? codec;
                bitrateBps = probe.bitrateBps ?? bitrateBps;
              }
            }
          } else if (status === 'completo') {
            if (ffprobeAvailable) {
              const probe = await probeWithFfprobe(entry.fullPath);
              if (probe.error === 'FFPROBE_UNAVAILABLE') {
                const basic = inspectNonWavWithoutFfprobe(
                  entry.fullPath,
                  entry.stat.size,
                  detectedFormat
                );
                if (!basic.valid) {
                  integrityState = basic.integrityState;
                  status = basic.integrityState === 'truncated' ? 'incompleto' : 'corrompido';
                  if (basic.reason) integrityNotes.push(basic.reason);
                } else {
                  integrityNotes.push(
                    'FFprobe indisponível: integridade básica verificada, duração precisa aguarda FFmpeg.'
                  );
                }
              } else if (!probe.ok) {
                integrityState = 'corrupt_header';
                status = 'corrompido';
                integrityNotes.push(probe.error || 'Arquivo inválido segundo o FFprobe.');
              } else {
                durationSec = probe.durationSec;
                sampleRate = probe.sampleRate;
                channels = probe.channels;
                codec = probe.codec;
                bitrateBps = probe.bitrateBps;
              }
            } else {
              const basic = inspectNonWavWithoutFfprobe(
                entry.fullPath,
                entry.stat.size,
                detectedFormat
              );
              if (!basic.valid) {
                integrityState = basic.integrityState;
                status = basic.integrityState === 'truncated' ? 'incompleto' : 'corrompido';
                if (basic.reason) integrityNotes.push(basic.reason);
              }
            }
          }

          // Compute streaming SHA-256 for reliable duplicate & integrity tracking
          try {
            sha256 = await computeStreamingSha256(entry.fullPath);
          } catch {
            integrityNotes.push('Não foi possível calcular hash SHA-256.');
          }
        }
      }

      const fragId =
        manifestEntry?.id ||
        `frag_${crypto
          .createHash('sha1')
          .update(`${projectId}|${entry.relativePath}`)
          .digest('hex')
          .slice(0, 12)}`;

      fragments.push({
        id: fragId,
        projectId,
        fragmentNumber,
        playOrder: manifestEntry?.playOrder ?? 0,
        filename: entry.filename,
        originalPath: entry.fullPath,
        storagePath: entry.fullPath,
        relativePath: entry.relativePath,
        projectGroupKey: manifestEntry?.projectGroupKey ?? parsedId.projectGroupKey,
        format: detectedFormat,
        extension: ext || (detectedFormat !== 'unknown' ? `.${detectedFormat}` : ''),
        sizeBytes: entry.stat.size,
        durationSec,
        sampleRate,
        channels,
        codec,
        bitrateBps,
        createdAt: entry.stat.birthtime.toISOString(),
        modifiedAt: entry.stat.mtime.toISOString(),
        segmentId: manifestEntry?.segmentId ?? null,
        segmentIndex: manifestEntry?.segmentIndex ?? (fragmentNumber !== null ? Math.max(0, fragmentNumber - 1) : null),
        status,
        integrityState,
        integrityNotes,
        sha256,
        duplicateOfFragmentId: null,
        duplicateGroupId: null,
        orderSource,
        repairedCopyPath: manifestEntry?.repairedCopyPath ?? null,
      });
    }

    if (idx < collected.files.length) {
      await applyMemoryBackpressure(memSnap);
    }
  }

  // Group detection to prevent silently mixing different projects in one folder
  const groupMap = new Map<
    string,
    { label: string; frags: FragmentRecord[]; formats: Set<AudioContainerFormat> }
  >();
  for (const frag of fragments) {
    const parsed = parseFragmentFilename(frag.filename, path.dirname(frag.relativePath) === '.' ? '' : path.dirname(frag.relativePath));
    const key = frag.projectGroupKey || parsed.projectGroupKey;
    const label = parsed.projectGroupLabel || key;
    if (!groupMap.has(key)) {
      groupMap.set(key, { label, frags: [], formats: new Set() });
    }
    const g = groupMap.get(key)!;
    g.frags.push(frag);
    if (frag.format !== 'unknown') g.formats.add(frag.format);
  }

  const detectedGroups: DetectedProjectGroup[] = Array.from(groupMap.entries())
    .map(([groupKey, g]) => {
      const nums = g.frags
        .map((f) => f.fragmentNumber)
        .filter((n): n is number => n !== null);
      return {
        groupKey,
        label: g.label,
        fragmentCount: g.frags.length,
        minNumber: nums.length > 0 ? Math.min(...nums) : null,
        maxNumber: nums.length > 0 ? Math.max(...nums) : null,
        formats: Array.from(g.formats),
        sampleFilenames: g.frags.slice(0, 3).map((f) => f.filename),
      };
    })
    .sort((a, b) => b.fragmentCount - a.fragmentCount);

  // Ambiguous only when there are >= 2 substantial groups without a manifest selecting them
  const substantialGroups = detectedGroups.filter((g) => g.fragmentCount >= 2);
  const ambiguousMultipleProjects =
    !manifest && !options.selectedGroupKey && substantialGroups.length >= 2;

  const activeGroupKey =
    options.selectedGroupKey && groupMap.has(options.selectedGroupKey)
      ? options.selectedGroupKey
      : null;

  const scopedFragments = activeGroupKey
    ? fragments.filter((f) => f.projectGroupKey === activeGroupKey)
    : fragments;

  // Natural sequence sorting: manifest playOrder > numeric fragmentNumber > segmentIndex > natural filename
  scopedFragments.sort((a, b) => {
    if (a.orderSource === 'manifest' && b.orderSource === 'manifest' && a.playOrder !== b.playOrder) {
      return a.playOrder - b.playOrder;
    }
    if (a.fragmentNumber !== null && b.fragmentNumber !== null) {
      if (a.fragmentNumber !== b.fragmentNumber) return a.fragmentNumber - b.fragmentNumber;
    } else if (a.fragmentNumber !== null) {
      return -1;
    } else if (b.fragmentNumber !== null) {
      return 1;
    }
    return compareNaturalStrings(a.relativePath, b.relativePath);
  });

  // Duplicate detection (never deletes anything):
  // Pass 1: exact SHA-256 hash matches
  // Pass 2: duplicate numeric fragment slots (keep highest-scoring intact file)
  const duplicateGroups: DuplicateFragmentGroup[] = [];
  const handledDupIds = new Set<string>();

  const byHash = new Map<string, FragmentRecord[]>();
  for (const frag of scopedFragments) {
    if (!frag.sha256 || frag.sizeBytes === 0) continue;
    if (!byHash.has(frag.sha256)) byHash.set(frag.sha256, []);
    byHash.get(frag.sha256)!.push(frag);
  }

  const COPY_NAME_RE = /(?:^|[_\-\s.])(copy|copia|bak|dup|duplicado|old)(?:[_\-\s.]|$)|\(\d+\)/i;
  for (const [hash, list] of byHash.entries()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => scoreFragmentForDedup(b) - scoreFragmentForDedup(a));
    const keep = sorted[0];
    const duplicatesToFlag: FragmentRecord[] = [];
    for (let i = 1; i < sorted.length; i++) {
      const cand = sorted[i];
      const sameSlot =
        keep.fragmentNumber !== null &&
        cand.fragmentNumber !== null &&
        keep.fragmentNumber === cand.fragmentNumber;
      const missingNum = keep.fragmentNumber === null || cand.fragmentNumber === null;
      const explicitCopyName = COPY_NAME_RE.test(cand.filename);
      if (sameSlot || missingNum || explicitCopyName) {
        duplicatesToFlag.push(cand);
      } else {
        cand.integrityNotes.push(
          `Mesmo hash SHA-256 do fragmento "${keep.filename}", mantido por possuir numeração distinta (#${cand.fragmentNumber}).`
        );
      }
    }
    if (duplicatesToFlag.length === 0) continue;
    const groupId = `dup_${hash.slice(0, 10)}`;
    let wasted = 0;
    for (const dup of duplicatesToFlag) {
      dup.status = 'duplicado';
      dup.duplicateOfFragmentId = keep.id;
      dup.duplicateGroupId = groupId;
      dup.integrityNotes.push(`Conteúdo idêntico (SHA-256) ao arquivo "${keep.filename}".`);
      handledDupIds.add(dup.id);
      wasted += dup.sizeBytes;
    }
    duplicateGroups.push({
      groupId,
      reason: 'sha256_exact',
      sha256: hash,
      fragmentNumber: keep.fragmentNumber,
      keepFragmentId: keep.id,
      fragmentIds: [keep.id, ...duplicatesToFlag.map((f) => f.id)],
      filenames: [keep.filename, ...duplicatesToFlag.map((f) => f.filename)],
      totalWastedBytes: wasted,
    });
  }

  // Pass 2: multiple active non-duplicate fragments claiming the same fragmentNumber
  const byNumber = new Map<number, FragmentRecord[]>();
  for (const frag of scopedFragments) {
    if (frag.fragmentNumber === null) continue;
    if (handledDupIds.has(frag.id)) continue;
    if (frag.status !== 'completo') continue;
    if (!byNumber.has(frag.fragmentNumber)) byNumber.set(frag.fragmentNumber, []);
    byNumber.get(frag.fragmentNumber)!.push(frag);
  }

  for (const [num, list] of byNumber.entries()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => scoreFragmentForDedup(b) - scoreFragmentForDedup(a));
    const keep = sorted[0];
    const groupId = `dup_num_${num}`;
    let wasted = 0;
    const sameSize = sorted.every((f) => f.sizeBytes === keep.sizeBytes);
    for (let i = 1; i < sorted.length; i++) {
      const dup = sorted[i];
      dup.status = 'duplicado';
      dup.duplicateOfFragmentId = keep.id;
      dup.duplicateGroupId = groupId;
      dup.integrityNotes.push(
        `Duplica a numeração #${num} já ocupada por "${keep.filename}".`
      );
      handledDupIds.add(dup.id);
      wasted += dup.sizeBytes;
    }
    duplicateGroups.push({
      groupId,
      reason: sameSize ? 'same_number_and_size' : 'same_fragment_number',
      sha256: null,
      fragmentNumber: num,
      keepFragmentId: keep.id,
      fragmentIds: sorted.map((f) => f.id),
      filenames: sorted.map((f) => f.filename),
      totalWastedBytes: wasted,
    });
  }

  // Reassign clean playOrder across scoped fragments
  let orderCounter = 1;
  for (const frag of scopedFragments) {
    if (frag.status === 'completo') {
      frag.playOrder = orderCounter++;
    } else {
      frag.playOrder = frag.fragmentNumber ?? orderCounter;
    }
  }

  // Missing number detection & contiguous ranges
  const validFrags = scopedFragments.filter((f) => f.status === 'completo');
  const duplicateFrags = scopedFragments.filter((f) => f.status === 'duplicado');
  const corruptFrags = scopedFragments.filter((f) => f.status === 'corrompido');
  const incompleteFrags = scopedFragments.filter((f) => f.status === 'incompleto');

  const allNumbers = scopedFragments
    .map((f) => f.fragmentNumber)
    .filter((n): n is number => n !== null);
  const validNumberSet = new Set(
    validFrags
      .map((f) => f.fragmentNumber)
      .filter((n): n is number => n !== null)
  );
  const corruptNumberMap = new Map<number, FragmentClassification>();
  for (const f of [...corruptFrags, ...incompleteFrags]) {
    if (f.fragmentNumber !== null && !validNumberSet.has(f.fragmentNumber)) {
      corruptNumberMap.set(f.fragmentNumber, f.status);
    }
  }

  const missingNumbers: number[] = [];
  let expectedTotalCount = validFrags.length;
  const rangeEntries: Array<{ number: number; status: FragmentClassification }> = [];

  if (allNumbers.length > 0) {
    const minNum = manifest ? 1 : Math.min(...allNumbers);
    const maxNum = Math.max(
      manifest?.totalExpectedFragments || 0,
      ...allNumbers
    );
    const startBound = minNum === 0 ? 0 : 1;
    // Cap synthetic gap enumeration only when numbering is wildly sparse (e.g. timestamps)
    const span = maxNum - startBound + 1;
    if (span <= 25_000) {
      expectedTotalCount = span;
      for (let n = startBound; n <= maxNum; n++) {
        if (validNumberSet.has(n)) {
          rangeEntries.push({ number: n, status: 'completo' });
        } else if (corruptNumberMap.has(n)) {
          rangeEntries.push({ number: n, status: corruptNumberMap.get(n)! });
        } else {
          missingNumbers.push(n);
          rangeEntries.push({ number: n, status: 'ausente' });
        }
      }
    } else {
      warnings.push(
        'A numeração detectada possui intervalos muito amplos (ex.: carimbos de tempo). Os fragmentos foram ordenados numericamente sem listar milhões de lacunas.'
      );
      for (const n of Array.from(validNumberSet).sort((a, b) => a - b)) {
        rangeEntries.push({ number: n, status: 'completo' });
      }
    }
  }

  const ranges = buildContiguousRanges(rangeEntries);

  // Build corrupt details
  const corruptDetails: CorruptFragmentDetail[] = [
    ...corruptFrags,
    ...incompleteFrags,
  ].map((f) => ({
    fragmentId: f.id,
    filename: f.filename,
    originalPath: f.originalPath,
    fragmentNumber: f.fragmentNumber,
    integrityState: f.integrityState,
    reason: f.integrityNotes[0] || 'Arquivo danificado ou incompleto.',
    repairable:
      f.format === 'wav' &&
      (f.integrityState === 'truncated' || f.integrityState === 'corrupt_header') &&
      f.sizeBytes > 100,
    repairedCopyPath: f.repairedCopyPath,
  }));

  // Format & audio param compatibility analysis
  const formatsDetected: Record<string, number> = {};
  const paramKeys = new Set<string>();
  let totalValidDurationSec = 0;
  let totalValidBytes = 0;

  for (const f of validFrags) {
    formatsDetected[f.format] = (formatsDetected[f.format] || 0) + 1;
    totalValidBytes += f.sizeBytes;
    if (f.durationSec) totalValidDurationSec += f.durationSec;
    if (f.sampleRate || f.channels || f.format) {
      paramKeys.add(`${f.format}|${f.sampleRate ?? '?'}|${f.channels ?? '?'}`);
    }
  }
  const mixedFormats = Object.keys(formatsDetected).length > 1;
  const mixedAudioParams = paramKeys.size > 1;

  // Disk & capacity estimates
  const diskInfo = probeDiskSpace(normalizedRoot);
  const freeDiskBytes =
    options.simulatedFreeDiskBytes !== undefined
      ? options.simulatedFreeDiskBytes
      : diskInfo.freeDiskBytes;

  const onlyWav =
    Object.keys(formatsDetected).length === 1 && Boolean(formatsDetected.wav);
  const estimatedFinalOutputBytes = onlyWav
    ? Math.max(1024 * 1024, Math.round(totalValidBytes * 0.14))
    : Math.max(1024 * 1024, Math.round(totalValidBytes * 1.05));
  const estimatedTempSpaceBytes = mixedFormats || mixedAudioParams
    ? Math.round(totalValidBytes * 1.2)
    : Math.round(estimatedFinalOutputBytes * 0.35);
  const diskSpaceSufficient =
    freeDiskBytes === 0 || freeDiskBytes > estimatedFinalOutputBytes + estimatedTempSpaceBytes;

  if (ambiguousMultipleProjects) {
    warnings.push(
      `Foram detectados ${substantialGroups.length} grupos distintos de arquivos na mesma pasta. Selecione o projeto desejado para evitar misturar audiolivros.`
    );
  }
  if (mixedFormats) {
    warnings.push(
      `Formatos mistos encontrados (${Object.keys(formatsDetected).join(', ')}). A montagem aplicará normalização controlada.`
    );
  }
  if (!diskSpaceSufficient) {
    warnings.push(
      `Espaço em disco apertado para cópia/temporários (${Math.round(freeDiskBytes / (1024 * 1024))} MB livres). Use organização por referência ou libere espaço.`
    );
  }
  if (!ffmpegAvailable) {
    warnings.push(
      'FFmpeg indisponível no momento. A análise e organização funcionam normalmente; a montagem final aguardará o FFmpeg.'
    );
  }

  const hasGaps = missingNumbers.length > 0 || corruptFrags.length > 0 || incompleteFrags.length > 0;
  const canContinueWithOriginalDoc = Boolean(manifest?.sourceBookId);

  let recommendedAction: RecoveryAuditReport['recommendedAction'] = 'assemble_complete';
  let recommendedActionMessage =
    'Todos os fragmentos estão válidos e prontos para montagem do audiolivro.';

  if (ambiguousMultipleProjects) {
    recommendedAction = 'review_ambiguity';
    recommendedActionMessage =
      'Selecione qual projeto recuperar antes de montar ou organizar os arquivos.';
  } else if (!hasGaps && validFrags.length > 0 && !ffmpegAvailable) {
    recommendedAction = 'wait_ffmpeg';
    recommendedActionMessage =
      'Todos os fragmentos de áudio estão válidos e preservados. Assim que o FFmpeg estiver disponível, a montagem será concluída sem repetir narração.';
  } else if (hasGaps && canContinueWithOriginalDoc) {
    recommendedAction = 'continue_gaps';
    recommendedActionMessage =
      'Há lacunas ou arquivos danificados. Como o documento original está vinculado, você pode narrar somente os trechos ausentes preservando todos os fragmentos válidos.';
  } else if (hasGaps) {
    recommendedAction = 'assemble_partial_or_attach_doc';
    recommendedActionMessage =
      'Anexe o documento original para preencher apenas os trechos faltantes, ou monte o audiolivro com os fragmentos válidos disponíveis.';
  }

  const resolvedTitle =
    options.title?.trim() ||
    manifest?.title ||
    (activeGroupKey ? groupMap.get(activeGroupKey)?.label : null) ||
    path.basename(normalizedRoot) ||
    'Projeto Recuperado';

  const audit: RecoveryAuditReport = {
    projectId,
    title: resolvedTitle,
    scannedRoot: normalizedRoot,
    scannedAt: new Date().toISOString(),
    manifestFound: Boolean(manifest),
    manifestPath,
    ambiguousMultipleProjects,
    detectedGroups,
    selectedGroupKey: activeGroupKey,
    totalFilesScanned:
      collected.files.length +
      collected.ignoredNonAudioCount +
      collected.ignoredTempCount,
    ignoredNonAudioCount: collected.ignoredNonAudioCount,
    ignoredTempCount: collected.ignoredTempCount,
    foundCount: scopedFragments.length,
    validCount: validFrags.length,
    duplicateCount: duplicateFrags.length,
    corruptCount: corruptFrags.length,
    incompleteCount: incompleteFrags.length,
    missingCount: missingNumbers.length,
    expectedTotalCount,
    missingNumbers,
    ranges,
    duplicateGroups,
    corruptDetails,
    formatsDetected,
    mixedFormats,
    mixedAudioParams,
    totalValidDurationSec: Number(totalValidDurationSec.toFixed(2)),
    totalValidBytes,
    estimatedTempSpaceBytes,
    estimatedFinalOutputBytes,
    freeDiskBytes,
    diskSpaceSufficient,
    ffmpegAvailable,
    ffmpegVersion: ffmpegDiag.version,
    piperAvailable,
    canAssembleAvailable: validFrags.length > 0,
    canContinueWithOriginalDoc,
    recommendedAction,
    recommendedActionMessage,
    warnings,
    fragments: scopedFragments,
  };

  if (options.persistProject !== false) {
    const status: RecoveredProjectRecord['status'] = ambiguousMultipleProjects
      ? 'needs_review'
      : !hasGaps && validFrags.length > 0 && !ffmpegAvailable
        ? 'waiting_assembly'
        : 'analyzed';
    const project = upsertRecoveredProject({
      id: projectId,
      deviceId: options.deviceId ?? null,
      title: resolvedTitle,
      sourceRootPath: normalizedRoot,
      organizedRootPath: manifest?.organizedRootPath ?? null,
      manifestPath: manifestPath ?? null,
      linkedBookId: manifest?.sourceBookId ?? null,
      linkedJobId: manifest?.linkedJobId ?? null,
      status,
      audit,
      lastErrorCode: !ffmpegAvailable ? 'FFMPEG_ENOENT' : null,
      lastErrorMessage: !ffmpegAvailable
        ? 'Aguardando FFmpeg para montagem final. Todos os fragmentos válidos foram preservados.'
        : null,
    });
    return { audit, project };
  }

  return { audit };
}

function buildManifestFromProject(
  project: RecoveredProjectRecord,
  organizationMode: ProjectManifestV1['organizationMode'],
  organizedRootPath: string | null,
  checkpointPath: string | null
): ProjectManifestV1 {
  const a = project.audit;
  return {
    schemaVersion: 1,
    projectId: project.id,
    title: project.title,
    author: '',
    sourceBookId: project.linkedBookId,
    linkedJobId: project.linkedJobId,
    createdAt: project.createdAt,
    updatedAt: new Date().toISOString(),
    sourceRootPath: project.sourceRootPath,
    organizedRootPath,
    organizationMode,
    totalExpectedFragments: a.expectedTotalCount,
    validFragmentsCount: a.validCount,
    missingNumbers: a.missingNumbers,
    status:
      project.status === 'assembled'
        ? 'assembled'
        : project.status === 'waiting_assembly'
          ? 'waiting_assembly'
          : a.missingCount > 0 || a.corruptCount > 0 || a.incompleteCount > 0
            ? 'incomplete_gaps'
            : a.ambiguousMultipleProjects
              ? 'needs_review'
              : 'ready_to_assemble',
    totalDurationSec: a.totalValidDurationSec,
    totalBytes: a.totalValidBytes,
    originalDocumentAttached: Boolean(project.linkedBookId),
    originalDocumentName: project.linkedBookId
      ? store.getBook(project.linkedBookId)?.title ?? null
      : null,
    fragments: a.fragments,
    checkpointPath,
  };
}

/**
 * Organizes a recovered project into the standardized Voz de Epona layout:
 *   projeto.json
 *   fonte/
 *   fragmentos/wav/
 *   fragmentos/outros_formatos/
 *   checkpoints/
 *   logs/
 *   temporarios/
 *   recuperacao/
 *   final/
 *
 * Copies files only when disk space suffices (zero-padded names like
 * fragmento_000001.wav). Otherwise falls back safely to in_place_reference
 * mode without moving or deleting any original file.
 */
export function organizeRecoveredProject(
  projectId: string,
  options?: {
    targetRootDir?: string;
    preferCopy?: boolean;
    attemptWavRepair?: boolean;
    simulatedFreeDiskBytes?: number;
  }
): { result: RecoveryFolderOrganizationResult; project: RecoveredProjectRecord } {
  const project = getRecoveredProject(projectId);
  if (!project) {
    throw new Error('Projeto recuperado não encontrado.');
  }

  let rootPath: string;
  if (options?.targetRootDir) {
    const check = validateExternalStoragePath(options.targetRootDir);
    if (!check.ok) throw new Error(check.error);
    rootPath = path.join(check.normalized, sanitizeFolderTitle(project.title));
  } else {
    rootPath = getRecoveryProjectWorkspaceDir(project.id);
  }

  const subdirs = [
    'fonte',
    path.join('fragmentos', 'wav'),
    path.join('fragmentos', 'outros_formatos'),
    'checkpoints',
    'logs',
    'temporarios',
    'recuperacao',
    path.join('recuperacao', 'reparados'),
    'final',
  ];
  const directoriesCreated: string[] = [];
  fs.mkdirSync(rootPath, { recursive: true });
  for (const rel of subdirs) {
    const full = path.join(rootPath, rel);
    fs.mkdirSync(full, { recursive: true });
    directoriesCreated.push(full);
  }

  const diskInfo = probeDiskSpace(rootPath);
  const freeDiskBytes =
    options?.simulatedFreeDiskBytes !== undefined
      ? options.simulatedFreeDiskBytes
      : diskInfo.freeDiskBytes;

  const validFrags = project.audit.fragments.filter((f) => f.status === 'completo');
  const requiredCopyBytes = validFrags.reduce((acc, f) => acc + f.sizeBytes, 0);
  const safetyBufferBytes = Math.min(256 * 1024 * 1024, Math.max(1024 * 1024, requiredCopyBytes * 0.25));
  const shouldCopy =
    options?.preferCopy !== false &&
    (freeDiskBytes === 0 || freeDiskBytes > requiredCopyBytes + safetyBufferBytes);

  const mode: RecoveryFolderOrganizationResult['mode'] = shouldCopy
    ? 'copied_standard'
    : 'in_place_reference';

  let copiedCount = 0;
  let referencedCount = 0;
  let repairedCount = 0;
  let skippedCount = 0;

  const updatedFragments: FragmentRecord[] = [];
  for (const frag of project.audit.fragments) {
    const clone = { ...frag };
    if (clone.status === 'completo') {
      if (mode === 'copied_standard' && fs.existsSync(clone.originalPath)) {
        const subFolder =
          clone.format === 'wav'
            ? path.join('fragmentos', 'wav')
            : path.join('fragmentos', 'outros_formatos');
        const numForName = clone.fragmentNumber ?? clone.playOrder;
        const stdExt = clone.format !== 'unknown' ? `.${clone.format}` : clone.extension || '.wav';
        const stdName = formatStandardFragmentFilename(numForName, stdExt);
        const destPath = path.join(rootPath, subFolder, stdName);
        try {
          if (path.resolve(clone.originalPath) !== path.resolve(destPath)) {
            fs.copyFileSync(clone.originalPath, destPath);
          }
          clone.storagePath = destPath;
          copiedCount++;
        } catch {
          clone.storagePath = clone.originalPath;
          referencedCount++;
        }
      } else {
        clone.storagePath = clone.originalPath;
        referencedCount++;
      }
    } else if (
      options?.attemptWavRepair &&
      (clone.status === 'corrompido' || clone.status === 'incompleto') &&
      clone.format === 'wav' &&
      fs.existsSync(clone.originalPath)
    ) {
      const repairPath = path.join(
        rootPath,
        'recuperacao',
        'reparados',
        `reparado_${clone.filename}`
      );
      const rep = repairWavHeaderToCopy(clone.originalPath, repairPath);
      if (rep.ok) {
        clone.repairedCopyPath = repairPath;
        clone.integrityNotes = [
          ...clone.integrityNotes,
          `Cópia com cabeçalho reparado salva em recuperacao/reparados/ (original preservado).`,
        ];
        repairedCount++;
      } else {
        skippedCount++;
      }
    } else {
      skippedCount++;
    }
    updatedFragments.push(clone);
  }

  // Save manifest + checkpoint backup atomically
  const manifestPath = path.join(rootPath, 'projeto.json');
  const checkpointPath = path.join(rootPath, 'checkpoints', 'projeto.checkpoint.json');
  const updatedAudit: RecoveryAuditReport = {
    ...project.audit,
    fragments: updatedFragments,
    manifestFound: true,
    manifestPath,
  };
  const updatedRecord = upsertRecoveredProject({
    id: project.id,
    deviceId: project.deviceId,
    title: project.title,
    sourceRootPath: project.sourceRootPath,
    organizedRootPath: rootPath,
    manifestPath,
    linkedBookId: project.linkedBookId,
    linkedJobId: project.linkedJobId,
    status: project.status === 'waiting_assembly' ? 'waiting_assembly' : 'organized',
    audit: updatedAudit,
    lastErrorCode: project.lastErrorCode,
    lastErrorMessage: project.lastErrorMessage,
  });

  const manifest = buildManifestFromProject(updatedRecord, mode, rootPath, checkpointPath);
  const manifestJson = JSON.stringify(manifest, null, 2);
  writeFileAtomic(manifestPath, manifestJson);
  writeFileAtomic(checkpointPath, manifestJson);

  const note =
    mode === 'copied_standard'
      ? `${copiedCount} fragmento(s) organizados em cópia padronizada (${path.basename(rootPath)}). Os arquivos originais não foram alterados.`
      : `Modo por referência aplicado devido ao espaço livre disponível: ${referencedCount} fragmento(s) indexados no manifesto sem duplicar arquivos no disco.`;

  return {
    result: {
      projectId: project.id,
      mode,
      rootPath,
      manifestPath,
      checkpointPath,
      copiedCount,
      referencedCount,
      repairedCount,
      skippedCount,
      freeDiskBytes,
      requiredCopyBytes,
      directoriesCreated,
      note,
    },
    project: updatedRecord,
  };
}

/**
 * Links an existing library BookRecord (original document) to a recovered project
 * so missing/corrupt gaps can be narrated without re-narrating valid fragments.
 */
export function attachBookToRecoveredProject(
  projectId: string,
  bookId: string
): RecoveredProjectRecord {
  const project = getRecoveredProject(projectId);
  if (!project) throw new Error('Projeto recuperado não encontrado.');
  const book = store.getBook(bookId);
  if (!book) throw new Error('Livro/documento não encontrado na biblioteca.');

  const updatedAudit: RecoveryAuditReport = {
    ...project.audit,
    canContinueWithOriginalDoc: true,
    recommendedAction:
      project.audit.missingCount > 0 ||
      project.audit.corruptCount > 0 ||
      project.audit.incompleteCount > 0
        ? 'continue_gaps'
        : project.audit.ffmpegAvailable
          ? 'assemble_complete'
          : 'wait_ffmpeg',
  };

  return upsertRecoveredProject({
    id: project.id,
    deviceId: project.deviceId,
    title: project.title,
    sourceRootPath: project.sourceRootPath,
    organizedRootPath: project.organizedRootPath,
    manifestPath: project.manifestPath,
    linkedBookId: book.id,
    linkedJobId: project.linkedJobId,
    status: project.status,
    audit: updatedAudit,
    lastErrorCode: project.lastErrorCode,
    lastErrorMessage: project.lastErrorMessage,
  });
}

function splitTextIntoTargetSegments(
  fullText: string,
  targetCount: number
): Array<{ text: string; chapterTitle: string | null }> {
  const cleaned = fullText.replace(/\r\n/g, '\n').trim();
  if (!cleaned) return [];
  const paragraphs = cleaned.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const count = Math.max(1, targetCount);

  if (paragraphs.length >= count) {
    const out: Array<{ text: string; chapterTitle: string | null }> = [];
    for (let i = 0; i < count; i++) {
      const start = Math.floor((i * paragraphs.length) / count);
      const end = Math.floor(((i + 1) * paragraphs.length) / count);
      const slice = paragraphs.slice(start, Math.max(start + 1, end)).join('\n\n');
      out.push({ text: slice, chapterTitle: null });
    }
    return out;
  }

  // Split by sentences/words to cover every expected fragment slot faithfully
  const words = cleaned.split(/\s+/).filter(Boolean);
  const out: Array<{ text: string; chapterTitle: string | null }> = [];
  for (let i = 0; i < count; i++) {
    const start = Math.floor((i * words.length) / count);
    const end = Math.floor(((i + 1) * words.length) / count);
    const slice = words.slice(start, Math.max(start + 1, end)).join(' ');
    out.push({ text: slice || cleaned, chapterTitle: null });
  }
  return out;
}

/**
 * Reconstructs a real Voz de Epona JobRecord from a recovered project + original
 * BookRecord. Maps ALL valid fragments (including trailing valid fragments after
 * a gap!) to `completed` segments so the worker NEVER re-narrates them.
 */
export function reconstructJobFromRecovery(params: {
  projectId: string;
  bookId?: string;
  providerId?: string;
  voiceId?: string;
  voiceName?: string;
}): { job: JobRecord; project: RecoveredProjectRecord; mappedValidCount: number; pendingGapCount: number } {
  const project = getRecoveredProject(params.projectId);
  if (!project) throw new Error('Projeto recuperado não encontrado.');

  const resolvedBookId = params.bookId || project.linkedBookId;
  if (!resolvedBookId) {
    throw new Error(
      'É necessário vincular o documento original antes de continuar a narração dos trechos ausentes.'
    );
  }
  const book: BookRecord | null = store.getBook(resolvedBookId);
  if (!book) throw new Error('Documento original não encontrado na biblioteca.');

  const fullText = fs.existsSync(book.fullTextPath)
    ? fs.readFileSync(book.fullTextPath, 'utf8')
    : '';
  if (!fullText.trim()) {
    throw new Error('O texto do documento original está vazio ou indisponível.');
  }

  const validByNumber = new Map<number, FragmentRecord>();
  for (const frag of project.audit.fragments) {
    if (frag.status === 'completo' && frag.fragmentNumber !== null) {
      validByNumber.set(frag.fragmentNumber, frag);
    }
  }

  const expectedCount = Math.max(
    project.audit.expectedTotalCount,
    project.audit.validCount + project.audit.missingCount,
    1
  );
  const textSlots = splitTextIntoTargetSegments(fullText, expectedCount);

  const jobId = `job_rec_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const jobDir = getJobDir(jobId);
  const segmentsDir = path.join(jobDir, 'segments');
  fs.mkdirSync(segmentsDir, { recursive: true });

  const now = new Date().toISOString();
  const segments: SegmentRecord[] = [];
  let mappedValidCount = 0;
  let pendingGapCount = 0;

  for (let i = 0; i < expectedCount; i++) {
    const fragNum = i + 1;
    const validFrag = validByNumber.get(fragNum) ?? null;
    const slot = textSlots[i] ?? { text: `Trecho ${fragNum}`, chapterTitle: null };
    const segId = `${jobId}_seg_${String(i).padStart(6, '0')}`;
    const textHash = crypto.createHash('sha256').update(slot.text).digest('hex');

    if (validFrag && fs.existsSync(validFrag.storagePath)) {
      const ext = validFrag.format === 'mp3' ? '.mp3' : '.wav';
      const targetSegPath = path.join(segmentsDir, `seg_${String(i).padStart(6, '0')}${ext}`);
      try {
        fs.copyFileSync(validFrag.storagePath, targetSegPath);
      } catch {
        // Fallback reference path if copy fails
      }
      const effectiveAudioPath = fs.existsSync(targetSegPath)
        ? targetSegPath
        : validFrag.storagePath;

      segments.push({
        id: segId,
        jobId,
        segmentIndex: i,
        chapterTitle: slot.chapterTitle,
        textContent: slot.text,
        textHash,
        charCount: slot.text.length,
        wordCount: slot.text.split(/\s+/).filter(Boolean).length,
        status: 'completed',
        attempts: 1,
        lastError: null,
        lastErrorCode: null,
        audioPath: effectiveAudioPath,
        durationSec: validFrag.durationSec ?? 0.5,
        sizeBytes: validFrag.sizeBytes,
        rmsLevel: 0.08,
        verified: true,
        audioSha256: validFrag.sha256,
        integrityState: 'verified',
        offloadedToDevice: false,
        updatedAt: now,
      });
      mappedValidCount++;
    } else {
      segments.push({
        id: segId,
        jobId,
        segmentIndex: i,
        chapterTitle: slot.chapterTitle,
        textContent: slot.text,
        textHash,
        charCount: slot.text.length,
        wordCount: slot.text.split(/\s+/).filter(Boolean).length,
        status: 'pending',
        attempts: 0,
        lastError: null,
        lastErrorCode: null,
        audioPath: null,
        durationSec: null,
        sizeBytes: null,
        rmsLevel: null,
        verified: false,
        audioSha256: null,
        integrityState: 'pending',
        offloadedToDevice: false,
        updatedAt: now,
      });
      pendingGapCount++;
    }
  }

  const allComplete = pendingGapCount === 0 && mappedValidCount > 0;
  const initialStatus: JobRecord['status'] =
    allComplete && !project.audit.ffmpegAvailable
      ? 'paused_ffmpeg'
      : allComplete
        ? 'queued'
        : 'paused_user';

  const job: JobRecord = {
    id: jobId,
    bookId: book.id,
    deviceId: project.deviceId,
    bookTitle: project.title || book.title,
    bookAuthor: book.author,
    bookLanguage: book.language,
    providerId: params.providerId || 'piper-local-tts',
    originalProviderId: params.providerId || 'piper-local-tts',
    allowFreeFallback: true,
    voiceId: params.voiceId || 'pt_BR-edresson-low',
    voiceName: params.voiceName || 'Edresson (Piper PT-BR)',
    narrationStyle: '',
    status: initialStatus,
    totalSegments: segments.length,
    completedSegments: mappedValidCount,
    failedSegments: 0,
    errorCode: initialStatus === 'paused_ffmpeg' ? 'FFMPEG_ENOENT' : null,
    errorMessage:
      initialStatus === 'paused_ffmpeg'
        ? 'Todos os fragmentos válidos foram recuperados. Aguardando FFmpeg para concluir a montagem final.'
        : null,
    retryCount: 0,
    quotaPausedSince: null,
    lastQuotaCheckAt: null,
    nextQuotaCheckAt: null,
    quotaWaitAttempts: 0,
    pendingFallback: null,
    finalMp3Path: null,
    finalDurationSec: null,
    finalSizeBytes: null,
    finalBitrate: null,
    finalSampleRate: null,
    finalVerified: false,
    playbackPositionSec: 0,
    playbackSpeed: 1.0,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };

  store.createJobWithSegments(job, segments);
  try {
    saveProductionCheckpoint(jobId, {
      currentSegmentIndex: pendingGapCount > 0
        ? segments.find((s) => s.status === 'pending')?.segmentIndex ?? null
        : null,
    });
  } catch {
    // non-blocking
  }

  const updatedProject = upsertRecoveredProject({
    id: project.id,
    deviceId: project.deviceId,
    title: project.title,
    sourceRootPath: project.sourceRootPath,
    organizedRootPath: project.organizedRootPath,
    manifestPath: project.manifestPath,
    linkedBookId: book.id,
    linkedJobId: jobId,
    status: initialStatus === 'paused_ffmpeg' ? 'waiting_assembly' : 'continuing',
    audit: { ...project.audit, canContinueWithOriginalDoc: true },
    lastErrorCode: job.errorCode,
    lastErrorMessage: job.errorMessage,
  });

  return { job, project: updatedProject, mappedValidCount, pendingGapCount };
}

/**
 * Memory-safe progressive assembly of all valid fragments in a recovered project
 * without loading audio files into RAM.
 *
 * - Checks sequence, gaps, format compatibility, temp/output disk space, FFmpeg.
 * - Uses concat demuxer stream-copy (`-c copy`) when codecs/sampleRate/channels match.
 * - Uses controlled normalization (44.1kHz stereo MP3 or matching WAV) when mixed.
 * - If FFmpeg is missing, sets status `'waiting_assembly'` preserving every fragment.
 */
export async function assembleRecoveredFragments(
  projectId: string,
  options?: {
    targetFormat?: 'mp3' | 'wav';
    simulatedFreeDiskBytes?: number;
  }
): Promise<{ result: RecoveryAssemblyResult; project: RecoveredProjectRecord }> {
  const project = getRecoveredProject(projectId);
  if (!project) throw new Error('Projeto recuperado não encontrado.');

  const validFrags = project.audit.fragments
    .filter((f) => f.status === 'completo' && fs.existsSync(f.storagePath))
    .sort((a, b) => a.playOrder - b.playOrder);

  if (validFrags.length === 0) {
    throw new Error('Não há fragmentos válidos disponíveis para montar o audiolivro.');
  }

  const ffmpegDiag = await getFfmpegDiagnostics(false);
  const now = new Date().toISOString();

  // If FFmpeg is unavailable, pause gracefully in waiting_assembly state
  if (!ffmpegDiag.found || !ffmpegDiag.compatible) {
    const waitingProject = upsertRecoveredProject({
      id: project.id,
      deviceId: project.deviceId,
      title: project.title,
      sourceRootPath: project.sourceRootPath,
      organizedRootPath: project.organizedRootPath,
      manifestPath: project.manifestPath,
      linkedBookId: project.linkedBookId,
      linkedJobId: project.linkedJobId,
      status: 'waiting_assembly',
      audit: {
        ...project.audit,
        ffmpegAvailable: false,
        recommendedAction: 'wait_ffmpeg',
      },
      lastErrorCode: 'FFMPEG_ENOENT',
      lastErrorMessage:
        'Aguardando FFmpeg para concluir a montagem final. Todos os fragmentos válidos foram preservados.',
    });
    return {
      result: {
        projectId,
        status: 'waiting_assembly',
        outputPath: null,
        outputFormat: null,
        durationSec: 0,
        fileSizeBytes: 0,
        fragmentCountAssembled: 0,
        usedStreamCopy: false,
        normalizedMixedFormats: false,
        verified: false,
        errorCode: 'FFMPEG_ENOENT',
        message:
          'FFmpeg indisponível no momento. Projeto salvo em "aguardando montagem" — nenhum fragmento foi perdido.',
        assembledAt: now,
      },
      project: waitingProject,
    };
  }

  const workspaceDir = project.organizedRootPath || getRecoveryProjectWorkspaceDir(project.id);
  const tempDir = path.join(workspaceDir, 'temporarios');
  const finalDir = path.join(workspaceDir, 'final');
  fs.mkdirSync(tempDir, { recursive: true });
  fs.mkdirSync(finalDir, { recursive: true });

  const diskInfo = probeDiskSpace(finalDir);
  const freeDiskBytes =
    options?.simulatedFreeDiskBytes !== undefined
      ? options.simulatedFreeDiskBytes
      : diskInfo.freeDiskBytes;

  const totalInputBytes = validFrags.reduce((acc, f) => acc + f.sizeBytes, 0);
  const minNeededBytes = Math.max(1024 * 1024, Math.round(totalInputBytes * 0.2));
  if (freeDiskBytes > 0 && freeDiskBytes < minNeededBytes) {
    throw new Error(
      `Espaço em disco insuficiente para montar o audiolivro (${Math.round(freeDiskBytes / (1024 * 1024))} MB livres).`
    );
  }

  // Determine parameter homogeneity for stream-copy eligibility
  const formatsSet = new Set(validFrags.map((f) => f.format));
  const paramSet = new Set(
    validFrags.map((f) => `${f.format}|${f.sampleRate ?? '?'}|${f.channels ?? '?'}`)
  );
  const homogeneous = formatsSet.size === 1 && paramSet.size === 1;
  const singleFormat = Array.from(formatsSet)[0];
  const requestedFormat: 'mp3' | 'wav' =
    options?.targetFormat || (singleFormat === 'wav' && !homogeneous ? 'mp3' : 'mp3');

  const canStreamCopy =
    homogeneous &&
    ((singleFormat === 'mp3' && requestedFormat === 'mp3') ||
      (singleFormat === 'wav' && requestedFormat === 'wav'));

  const normalizedMixedFormats = !canStreamCopy;
  const outputFilename = `${sanitizeFolderTitle(project.title)}_recuperado.${requestedFormat}`;
  const finalOutputPath = path.join(finalDir, outputFilename);
  const tempOutputPath = `${finalOutputPath}.building.${requestedFormat}`;
  const concatListPath = path.join(tempDir, `concat_${Date.now()}.txt`);

  // Write concat list straight to disk — zero audio buffering in Node.js heap
  const normalizedPaths: string[] = [];

  try {
    await withHeavyFfmpegLock(async () => {
      if (canStreamCopy) {
        const listContent = validFrags
          .map((f) => `file ${escapeConcatPath(path.resolve(f.storagePath))}`)
          .join('\n');
        writeFileAtomic(concatListPath, listContent);

        await runFfmpeg(
          [
            '-y',
            '-f',
            'concat',
            '-safe',
            '0',
            '-i',
            concatListPath,
            '-c',
            'copy',
            '-f',
            requestedFormat,
            tempOutputPath,
          ],
          { timeout: 600_000 }
        );
      } else {
        // Progressive normalization chunk-by-chunk into temporary homogeneous segments
        // (keeps memory flat even for 1,000+ mixed WAV/MP3/M4A/OGG/FLAC files)
        const listLines: string[] = [];
        const memSnap = getMemoryTelemetrySnapshot({ targetDir: tempDir });
        for (let i = 0; i < validFrags.length; i++) {
          const f = validFrags[i];
          const needsNorm =
            requestedFormat === 'mp3'
              ? f.format !== 'mp3' || !homogeneous
              : f.format !== 'wav' || !homogeneous;

          if (!needsNorm) {
            listLines.push(`file ${escapeConcatPath(path.resolve(f.storagePath))}`);
          } else {
            const normExt = requestedFormat === 'wav' ? '.wav' : '.mp3';
            const normPath = path.join(
              tempDir,
              `norm_${String(i).padStart(6, '0')}${normExt}`
            );
            const normArgs =
              requestedFormat === 'wav'
                ? [
                    '-y',
                    '-i',
                    f.storagePath,
                    '-vn',
                    '-ar',
                    '24000',
                    '-ac',
                    '1',
                    '-c:a',
                    'pcm_s16le',
                    normPath,
                  ]
                : [
                    '-y',
                    '-i',
                    f.storagePath,
                    '-vn',
                    '-ar',
                    '24000',
                    '-ac',
                    '1',
                    '-c:a',
                    'libmp3lame',
                    '-b:a',
                    '96k',
                    normPath,
                  ];
            await runFfmpeg(normArgs, { timeout: 120_000 });
            normalizedPaths.push(normPath);
            listLines.push(`file ${escapeConcatPath(path.resolve(normPath))}`);
          }

          if (memSnap.lowRamMode && (i + 1) % memSnap.recommendedBatchSize === 0) {
            await applyMemoryBackpressure(memSnap);
          }
        }

        writeFileAtomic(concatListPath, listLines.join('\n'));
        await runFfmpeg(
          [
            '-y',
            '-f',
            'concat',
            '-safe',
            '0',
            '-i',
            concatListPath,
            '-c',
            'copy',
            '-f',
            requestedFormat,
            tempOutputPath,
          ],
          { timeout: 600_000 }
        );
      }
    });

    if (!fs.existsSync(tempOutputPath) || fs.statSync(tempOutputPath).size < 128) {
      throw new Error('O arquivo final gerado está vazio ou incompleto.');
    }

    // Verify assembled output duration & integrity
    const stat = fs.statSync(tempOutputPath);
    let durationSec = project.audit.totalValidDurationSec;
    const probe = await probeWithFfprobe(tempOutputPath);
    if (probe.ok && probe.durationSec) {
      durationSec = probe.durationSec;
    }

    // Atomic finalize
    fs.renameSync(tempOutputPath, finalOutputPath);

    // Save updated manifest + checkpoint
    const manifestPath = path.join(workspaceDir, 'projeto.json');
    const updatedProject = upsertRecoveredProject({
      id: project.id,
      deviceId: project.deviceId,
      title: project.title,
      sourceRootPath: project.sourceRootPath,
      organizedRootPath: workspaceDir,
      manifestPath,
      linkedBookId: project.linkedBookId,
      linkedJobId: project.linkedJobId,
      status: 'assembled',
      audit: {
        ...project.audit,
        ffmpegAvailable: true,
        recommendedAction: 'assemble_complete',
      },
      assembledOutputPath: finalOutputPath,
      assembledDurationSec: durationSec,
      assembledSizeBytes: stat.size,
      assembledVerified: true,
      lastErrorCode: null,
      lastErrorMessage: null,
    });
    const manifest = buildManifestFromProject(
      updatedProject,
      project.organizedRootPath ? 'copied_standard' : 'in_place_reference',
      workspaceDir,
      path.join(workspaceDir, 'checkpoints', 'projeto.checkpoint.json')
    );
    writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2));

    return {
      result: {
        projectId: project.id,
        status: 'assembled',
        outputPath: finalOutputPath,
        outputFormat: requestedFormat,
        durationSec,
        fileSizeBytes: stat.size,
        fragmentCountAssembled: validFrags.length,
        usedStreamCopy: canStreamCopy,
        normalizedMixedFormats,
        verified: true,
        errorCode: null,
        message: `Audiolivro montado com ${validFrags.length} fragmento(s) válido(s) (${durationSec.toFixed(1)}s, ${(stat.size / (1024 * 1024)).toFixed(2)} MB).`,
        assembledAt: now,
      },
      project: updatedProject,
    };
  } catch (err) {
    try {
      if (fs.existsSync(tempOutputPath)) fs.unlinkSync(tempOutputPath);
    } catch {
      // ignore cleanup
    }

    if (isFfmpegEnoentError(err)) {
      const waitingProject = upsertRecoveredProject({
        id: project.id,
        deviceId: project.deviceId,
        title: project.title,
        sourceRootPath: project.sourceRootPath,
        organizedRootPath: project.organizedRootPath,
        manifestPath: project.manifestPath,
        linkedBookId: project.linkedBookId,
        linkedJobId: project.linkedJobId,
        status: 'waiting_assembly',
        audit: { ...project.audit, ffmpegAvailable: false },
        lastErrorCode: 'FFMPEG_ENOENT',
        lastErrorMessage: 'FFmpeg desapareceu durante a montagem. Fragmentos preservados.',
      });
      return {
        result: {
          projectId: project.id,
          status: 'waiting_assembly',
          outputPath: null,
          outputFormat: null,
          durationSec: 0,
          fileSizeBytes: 0,
          fragmentCountAssembled: 0,
          usedStreamCopy: false,
          normalizedMixedFormats: false,
          verified: false,
          errorCode: 'FFMPEG_ENOENT',
          message: 'FFmpeg indisponível durante a montagem. Todos os fragmentos permanecem salvos.',
          assembledAt: now,
        },
        project: waitingProject,
      };
    }

    const msg = (err as Error).message || 'Falha na montagem dos fragmentos.';
    const failedProject = upsertRecoveredProject({
      id: project.id,
      deviceId: project.deviceId,
      title: project.title,
      sourceRootPath: project.sourceRootPath,
      organizedRootPath: project.organizedRootPath,
      manifestPath: project.manifestPath,
      linkedBookId: project.linkedBookId,
      linkedJobId: project.linkedJobId,
      status: 'error',
      audit: project.audit,
      lastErrorCode: 'ASSEMBLY_FAILED',
      lastErrorMessage: msg,
    });
    return {
      result: {
        projectId: project.id,
        status: 'failed',
        outputPath: null,
        outputFormat: null,
        durationSec: 0,
        fileSizeBytes: 0,
        fragmentCountAssembled: 0,
        usedStreamCopy: false,
        normalizedMixedFormats: false,
        verified: false,
        errorCode: 'ASSEMBLY_FAILED',
        message: msg,
        assembledAt: now,
      },
      project: failedProject,
    };
  } finally {
    try {
      if (fs.existsSync(concatListPath)) fs.unlinkSync(concatListPath);
    } catch {
      // ignore
    }
    for (const p of normalizedPaths) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }
  }
}

// ---------------------------------------------------------------------------
// SQLite CRUD for recovered_projects
// ---------------------------------------------------------------------------

interface RecoveredRow {
  id: string;
  device_id: string | null;
  title: string;
  source_root_path: string;
  organized_root_path: string | null;
  manifest_path: string | null;
  linked_book_id: string | null;
  linked_job_id: string | null;
  status: RecoveredProjectRecord['status'];
  total_found: number;
  valid_count: number;
  missing_count: number;
  duplicate_count: number;
  corrupt_count: number;
  total_duration_sec: number;
  total_bytes: number;
  assembled_output_path: string | null;
  assembled_duration_sec: number | null;
  assembled_size_bytes: number | null;
  assembled_verified: number;
  last_error_code: string | null;
  last_error_message: string | null;
  audit_json: string;
  created_at: string;
  updated_at: string;
}

function rowToRecoveredProject(row: RecoveredRow): RecoveredProjectRecord {
  return {
    id: row.id,
    deviceId: row.device_id,
    title: row.title,
    sourceRootPath: row.source_root_path,
    organizedRootPath: row.organized_root_path,
    manifestPath: row.manifest_path,
    linkedBookId: row.linked_book_id,
    linkedJobId: row.linked_job_id,
    status: row.status,
    totalFound: row.total_found,
    validCount: row.valid_count,
    missingCount: row.missing_count,
    duplicateCount: row.duplicate_count,
    corruptCount: row.corrupt_count,
    totalDurationSec: row.total_duration_sec,
    totalBytes: row.total_bytes,
    assembledOutputPath: row.assembled_output_path,
    assembledDurationSec: row.assembled_duration_sec,
    assembledSizeBytes: row.assembled_size_bytes,
    assembledVerified: Boolean(row.assembled_verified),
    lastErrorCode: row.last_error_code,
    lastErrorMessage: row.last_error_message,
    audit: JSON.parse(row.audit_json) as RecoveryAuditReport,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function upsertRecoveredProject(params: {
  id: string;
  deviceId: string | null;
  title: string;
  sourceRootPath: string;
  organizedRootPath: string | null;
  manifestPath: string | null;
  linkedBookId: string | null;
  linkedJobId: string | null;
  status: RecoveredProjectRecord['status'];
  audit: RecoveryAuditReport;
  assembledOutputPath?: string | null;
  assembledDurationSec?: number | null;
  assembledSizeBytes?: number | null;
  assembledVerified?: boolean;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
}): RecoveredProjectRecord {
  const existing = getRecoveredProject(params.id);
  const now = new Date().toISOString();
  const createdAt = existing?.createdAt || now;
  const assembledOutputPath =
    params.assembledOutputPath !== undefined
      ? params.assembledOutputPath
      : existing?.assembledOutputPath ?? null;
  const assembledDurationSec =
    params.assembledDurationSec !== undefined
      ? params.assembledDurationSec
      : existing?.assembledDurationSec ?? null;
  const assembledSizeBytes =
    params.assembledSizeBytes !== undefined
      ? params.assembledSizeBytes
      : existing?.assembledSizeBytes ?? null;
  const assembledVerified =
    params.assembledVerified !== undefined
      ? params.assembledVerified
      : existing?.assembledVerified ?? false;

  db.prepare(
    `INSERT INTO recovered_projects (
      id, device_id, title, source_root_path, organized_root_path, manifest_path,
      linked_book_id, linked_job_id, status, total_found, valid_count, missing_count,
      duplicate_count, corrupt_count, total_duration_sec, total_bytes,
      assembled_output_path, assembled_duration_sec, assembled_size_bytes,
      assembled_verified, last_error_code, last_error_message, audit_json,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      source_root_path = excluded.source_root_path,
      organized_root_path = excluded.organized_root_path,
      manifest_path = excluded.manifest_path,
      linked_book_id = excluded.linked_book_id,
      linked_job_id = excluded.linked_job_id,
      status = excluded.status,
      total_found = excluded.total_found,
      valid_count = excluded.valid_count,
      missing_count = excluded.missing_count,
      duplicate_count = excluded.duplicate_count,
      corrupt_count = excluded.corrupt_count,
      total_duration_sec = excluded.total_duration_sec,
      total_bytes = excluded.total_bytes,
      assembled_output_path = excluded.assembled_output_path,
      assembled_duration_sec = excluded.assembled_duration_sec,
      assembled_size_bytes = excluded.assembled_size_bytes,
      assembled_verified = excluded.assembled_verified,
      last_error_code = excluded.last_error_code,
      last_error_message = excluded.last_error_message,
      audit_json = excluded.audit_json,
      updated_at = excluded.updated_at`
  ).run(
    params.id,
    params.deviceId,
    params.title,
    params.sourceRootPath,
    params.organizedRootPath,
    params.manifestPath,
    params.linkedBookId,
    params.linkedJobId,
    params.status,
    params.audit.foundCount,
    params.audit.validCount,
    params.audit.missingCount,
    params.audit.duplicateCount,
    params.audit.corruptCount + params.audit.incompleteCount,
    params.audit.totalValidDurationSec,
    params.audit.totalValidBytes,
    assembledOutputPath,
    assembledDurationSec,
    assembledSizeBytes,
    assembledVerified ? 1 : 0,
    params.lastErrorCode ?? null,
    params.lastErrorMessage ?? null,
    JSON.stringify(params.audit),
    createdAt,
    now
  );

  return getRecoveredProject(params.id)!;
}

export function listRecoveredProjects(
  deviceId?: string | null
): RecoveredProjectRecord[] {
  const rows = deviceId
    ? (db
        .prepare(
          `SELECT * FROM recovered_projects
           WHERE device_id IS NULL OR device_id = ?
           ORDER BY updated_at DESC`
        )
        .all(deviceId) as unknown as RecoveredRow[])
    : (db
        .prepare(`SELECT * FROM recovered_projects ORDER BY updated_at DESC`)
        .all() as unknown as RecoveredRow[]);
  return rows.map(rowToRecoveredProject);
}

export function getRecoveredProject(id: string): RecoveredProjectRecord | null {
  const row = db
    .prepare(`SELECT * FROM recovered_projects WHERE id = ?`)
    .get(id) as unknown as RecoveredRow | undefined;
  return row ? rowToRecoveredProject(row) : null;
}

/**
 * Deletes only the catalog record inside Voz de Epona.
 * NEVER deletes the user's original source folder or audio files.
 */
export function deleteRecoveredProjectRecord(id: string): boolean {
  const res = db
    .prepare(`DELETE FROM recovered_projects WHERE id = ?`)
    .run(id);
  return Number(res.changes) > 0;
}
