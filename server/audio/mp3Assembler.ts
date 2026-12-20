import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateSegmentAudioFile } from './audioValidator.ts';
import { getHardwareRuntimeProfile } from '../capacity/hardwareProfile.ts';
import { runFfmpeg, runFfprobe, withHeavyFfmpegLock } from '../media/ffmpegResolver.ts';
import {
  canStreamCopyConcatSegments,
  getEffectiveFfmpegThreads,
  recordPipelineStageTiming,
} from '../performance/ultraPerformanceEngine.ts';
import type { SegmentRecord } from '../types.ts';

const BATCH_CONCAT_SIZE = 100;

export interface AssemblyResult {
  mp3Path: string;
  durationSec: number;
  sizeBytes: number;
  bitrate: number;
  sampleRate: number;
  verified: boolean;
}

export class AssemblyValidationError extends Error {
  corruptSegmentIds: string[];
  constructor(message: string, corruptSegmentIds: string[] = []) {
    super(message);
    this.name = 'AssemblyValidationError';
    this.corruptSegmentIds = corruptSegmentIds;
  }
}

export function verifyDownloadReadyMp3(mp3Path: string):
  | { ok: true; sizeBytes: number }
  | { ok: false; code: 'NOT_FOUND' | 'FORBIDDEN' | 'INVALID'; reason: string } {
  if (!mp3Path || !fs.existsSync(mp3Path)) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      reason: 'Arquivo MP3 final não encontrado no armazenamento.',
    };
  }

  try {
    fs.accessSync(mp3Path, fs.constants.R_OK);
  } catch {
    return {
      ok: false,
      code: 'FORBIDDEN',
      reason: 'Sem permissão de leitura para entregar o arquivo MP3 final.',
    };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(mp3Path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      code: code === 'EACCES' || code === 'EPERM' ? 'FORBIDDEN' : 'NOT_FOUND',
      reason: 'Não foi possível ler os atributos do arquivo MP3 final.',
    };
  }

  if (!stat.isFile() || stat.size < 512) {
    return {
      ok: false,
      code: 'INVALID',
      reason: 'Arquivo MP3 final está vazio ou incompleto no disco.',
    };
  }

  let fd: number | null = null;
  try {
    fd = fs.openSync(mp3Path, 'r');
    const head = Buffer.alloc(Math.min(4096, stat.size));
    const bytesRead = fs.readSync(fd, head, 0, head.length, 0);
    if (bytesRead < 32) {
      return {
        ok: false,
        code: 'INVALID',
        reason: 'Leitura inicial do arquivo MP3 retornou dados insuficientes.',
      };
    }

    let hasValidHeader = head.subarray(0, 3).toString('ascii') === 'ID3';
    if (!hasValidHeader) {
      for (let i = 0; i < bytesRead - 1; i++) {
        if (head[i] === 0xff && (head[i + 1] & 0xe0) === 0xe0) {
          hasValidHeader = true;
          break;
        }
      }
    }

    if (!hasValidHeader) {
      return {
        ok: false,
        code: 'INVALID',
        reason: 'Cabeçalho MP3/ID3 inválido detectado na verificação de download.',
      };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      code: code === 'EACCES' || code === 'EPERM' ? 'FORBIDDEN' : 'INVALID',
      reason: 'Falha ao abrir stream de leitura do arquivo MP3 final.',
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }

  return { ok: true, sizeBytes: stat.size };
}

function parseFfmpegFinalTimeSec(stderr: string): number {
  const rx = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/g;
  let lastSec = 0;
  let match: RegExpExecArray | null;
  while ((match = rx.exec(stderr)) !== null) {
    const h = Number(match[1]);
    const m = Number(match[2]);
    const s = Number(match[3]);
    const total = h * 3600 + m * 60 + s;
    if (Number.isFinite(total) && total > 0) {
      lastSec = total;
    }
  }
  return lastSec;
}

export async function probeExactAudioDurationSec(
  audioPath: string,
  options?: { verifyDecode?: boolean }
): Promise<{
  durationSec: number;
  formatDurationSec: number;
  streamDurationSec: number;
  actualDurationSec: number;
  bitrate: number;
  sampleRate: number;
  channels: number;
  codecName: string;
  mismatchSec: number;
}> {
  const { stdout } = await runFfprobe([
    '-v',
    'error',
    '-show_entries',
    'format=duration,bit_rate,size:stream=codec_name,codec_type,sample_rate,channels,duration',
    '-of',
    'json',
    audioPath,
  ]);

  const probe = JSON.parse(stdout) as {
    format?: { duration?: string; bit_rate?: string; size?: string };
    streams?: Array<{
      codec_name?: string;
      codec_type?: string;
      sample_rate?: string;
      channels?: number;
      duration?: string;
    }>;
  };

  const stream = probe.streams?.find((s) => s.codec_type === 'audio');
  if (!stream) {
    throw new Error('Nenhum stream de áudio encontrado no arquivo.');
  }

  const formatDurationSec = Number(probe.format?.duration ?? 0) || 0;
  const streamDurationSec = Number(stream.duration ?? 0) || 0;
  const approxDur = Math.max(formatDurationSec, streamDurationSec);
  const bitrate = Number(probe.format?.bit_rate ?? 128000) || 128000;
  const sampleRate = Number(stream.sample_rate ?? 24000) || 24000;
  const channels = Number(stream.channels ?? 1) || 1;
  const codecName = stream.codec_name ?? '';

  const shouldFullDecode = options?.verifyDecode
    ? approxDur <= 1800
    : approxDur > 0 && approxDur <= 180;

  let actualDurationSec = 0;
  if (shouldFullDecode) {
    const { stderr } = await runFfmpeg(['-v', 'info', '-i', audioPath, '-f', 'null', '-'], {
      maxBuffer: 12 * 1024 * 1024,
    });
    actualDurationSec = parseFfmpegFinalTimeSec(stderr);
  } else {
    const { stderr } = await runFfmpeg(
      ['-v', 'info', '-i', audioPath, '-vn', '-c:a', 'copy', '-f', 'null', '-'],
      { maxBuffer: 12 * 1024 * 1024 }
    );
    actualDurationSec = parseFfmpegFinalTimeSec(stderr);
  }

  const canonical =
    actualDurationSec > 0
      ? actualDurationSec
      : streamDurationSec > 0
        ? streamDurationSec
        : formatDurationSec;
  const mismatchSec =
    formatDurationSec > 0 && canonical > 0 ? Math.abs(formatDurationSec - canonical) : 0;

  return {
    durationSec: canonical,
    formatDurationSec,
    streamDurationSec,
    actualDurationSec,
    bitrate,
    sampleRate,
    channels,
    codecName,
    mismatchSec,
  };
}

export async function verifyFinalMp3(mp3Path: string): Promise<{
  durationSec: number;
  sizeBytes: number;
  bitrate: number;
  sampleRate: number;
}> {
  if (!fs.existsSync(mp3Path)) {
    throw new Error('Arquivo MP3 final não foi encontrado após montagem.');
  }

  const stat = fs.statSync(mp3Path);
  if (stat.size < 512) {
    throw new Error('Arquivo MP3 final gerado está vazio ou corrompido.');
  }

  // 1. Inspect metadata, stream & actual decoded/packet duration (never rely solely on header metadata)
  const probe = await probeExactAudioDurationSec(mp3Path, { verifyDecode: true });

  if (probe.codecName !== 'mp3') {
    throw new Error(`Codec inválido no arquivo final (${probe.codecName || 'ausente'}). Esperado MP3.`);
  }

  const durationSec = probe.durationSec;
  if (!Number.isFinite(durationSec) || durationSec < 0.2) {
    throw new Error('Duração do arquivo MP3 final inválida (arquivo vazio ou muito curto).');
  }

  if (probe.formatDurationSec > 0 && Math.abs(probe.formatDurationSec - durationSec) > 2.0) {
    throw new Error(
      `Inconsistência grave no cabeçalho de duração do MP3 (metadado=${probe.formatDurationSec.toFixed(2)}s vs áudio real=${durationSec.toFixed(2)}s).`
    );
  }

  // 2. For multi-hour files (> 30 min), supplement packet scan with sampled PCM decode at start, mid, and tail.
  if (durationSec > 1800) {
    const midSec = Math.max(0, durationSec * 0.5 - 10);
    await Promise.all([
      runFfmpeg(['-v', 'error', '-ss', '0', '-t', '20', '-i', mp3Path, '-f', 'null', '-'], {
        maxBuffer: 2 * 1024 * 1024,
      }),
      runFfmpeg(
        ['-v', 'error', '-ss', midSec.toFixed(1), '-t', '20', '-i', mp3Path, '-f', 'null', '-'],
        { maxBuffer: 2 * 1024 * 1024 }
      ),
      runFfmpeg(['-v', 'error', '-sseof', '-20', '-i', mp3Path, '-f', 'null', '-'], {
        maxBuffer: 2 * 1024 * 1024,
      }),
    ]);
  }

  return {
    durationSec,
    sizeBytes: stat.size,
    bitrate: probe.bitrate,
    sampleRate: probe.sampleRate,
  };
}

function hashBatchManifest(segments: SegmentRecord[]): string {
  const h = crypto.createHash('sha256');
  for (const s of segments) {
    h.update(`${s.id}:${s.textHash}:${s.sizeBytes ?? 0}:${s.durationSec ?? 0}\n`);
  }
  return h.digest('hex').slice(0, 24);
}

async function probeStreamCopyCompatibility(
  segments: SegmentRecord[]
): Promise<{ compatible: boolean; sampleRate: number; channels: number }> {
  if (segments.length === 0) return { compatible: false, sampleRate: 0, channels: 0 };
  if (!segments.every((s) => s.audioPath && s.audioPath.toLowerCase().endsWith('.mp3'))) {
    return { compatible: false, sampleRate: 0, channels: 0 };
  }
  // Probe first, middle, and last (or all if <= 12) for fast compatibility check
  const sampleIdxs =
    segments.length <= 12
      ? segments.map((_, i) => i)
      : [0, Math.floor(segments.length * 0.25), Math.floor(segments.length * 0.5), Math.floor(segments.length * 0.75), segments.length - 1];
  const probes: Array<{ codecName: string; sampleRate: number; channels: number; bitrate?: number }> = [];
  for (const idx of sampleIdxs) {
    const p = segments[idx].audioPath;
    if (!p) return { compatible: false, sampleRate: 0, channels: 0 };
    try {
      const { stdout } = await runFfprobe([
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-show_entries',
        'stream=codec_name,sample_rate,channels,bit_rate',
        '-of',
        'json',
        p,
      ]);
      const parsed = JSON.parse(stdout) as {
        streams?: Array<{
          codec_name?: string;
          sample_rate?: string;
          channels?: number;
          bit_rate?: string;
        }>;
      };
      const st = parsed.streams?.[0];
      if (!st) return { compatible: false, sampleRate: 0, channels: 0 };
      probes.push({
        codecName: String(st.codec_name ?? ''),
        sampleRate: Number(st.sample_rate ?? 0),
        channels: Number(st.channels ?? 0),
        bitrate: st.bit_rate ? Number(st.bit_rate) : undefined,
      });
    } catch {
      return { compatible: false, sampleRate: 0, channels: 0 };
    }
  }
  const ok = canStreamCopyConcatSegments(probes, 'mp3');
  return {
    compatible: ok,
    sampleRate: ok ? probes[0].sampleRate : 0,
    channels: ok ? probes[0].channels : 0,
  };
}

async function encodeConcatListToMp3(params: {
  concatListPath: string;
  outMp3Path: string;
  title?: string;
  author?: string;
  withMetadata: boolean;
  streamCopy?: boolean;
}): Promise<void> {
  const t0 = performance.now();
  const threads = getEffectiveFfmpegThreads();
  const args = [
    '-y',
    '-threads',
    String(threads),
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    params.concatListPath,
    '-vn',
  ];
  if (params.streamCopy) {
    args.push('-c:a', 'copy');
  } else {
    args.push(
      '-af',
      'aresample=async=1:first_pts=0',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '128k',
      '-ar',
      '24000',
      '-ac',
      '1'
    );
  }
  if (params.withMetadata) {
    args.push(
      '-id3v2_version',
      '3',
      '-metadata',
      `title=${params.title || 'Audiolivro'}`,
      '-metadata',
      `artist=${params.author || 'Voz de Epona'}`,
      '-metadata',
      'album=Voz de Epona'
    );
  } else if (!params.streamCopy) {
    // Critical: intermediate batches concatenated via -c:a copy must not embed per-batch Xing frame counts
    args.push('-write_xing', '0');
  }
  args.push('-f', 'mp3', params.outMp3Path);
  await runFfmpeg(args, { maxBuffer: 16 * 1024 * 1024 });
  recordPipelineStageTiming(
    params.streamCopy ? 'fragment_concat' : 'ffmpeg_convert',
    performance.now() - t0
  );
}

export async function assembleContinuousMp3(params: {
  jobDir: string;
  segments: SegmentRecord[];
  title: string;
  author: string;
  batchSize?: number;
  onBatchProgress?: (completedBatches: number, totalBatches: number) => void;
}): Promise<AssemblyResult> {
  return withHeavyFfmpegLock(async () => {
    const { jobDir, segments, title, author, onBatchProgress } = params;
  if (segments.length === 0) {
    throw new AssemblyValidationError('Nenhum segmento disponível para montar o audiolivro.');
  }
  const effectiveBatchSize = Math.max(
    20,
    Math.min(250, params.batchSize ?? getHardwareRuntimeProfile(jobDir).mp3BatchSize ?? BATCH_CONCAT_SIZE)
  );

  const ordered = [...segments].sort((a, b) => a.segmentIndex - b.segmentIndex);
  const corruptIds: string[] = [];
  const useFastPreVerifiedCheck = ordered.length > 50;

  for (let i = 0; i < ordered.length; i++) {
    const seg = ordered[i];
    if (seg.status !== 'completed' || !seg.audioPath) {
      corruptIds.push(seg.id);
      continue;
    }

    const isBoundary = i < 2 || i >= ordered.length - 2;
    if (
      useFastPreVerifiedCheck &&
      !isBoundary &&
      seg.verified &&
      seg.sizeBytes &&
      seg.sizeBytes >= 512 &&
      seg.durationSec &&
      seg.durationSec >= 0.1
    ) {
      try {
        const st = fs.statSync(seg.audioPath);
        if (st.isFile() && st.size === seg.sizeBytes && st.size >= 512) {
          continue;
        }
      } catch {
        // Fall through to full check
      }
    }

    const check = await validateSegmentAudioFile(seg.audioPath, seg.wordCount);
    if (!check.valid) {
      corruptIds.push(seg.id);
    }
  }

  if (corruptIds.length > 0) {
    throw new AssemblyValidationError(
      `${corruptIds.length} segmento(s) ausente(s) ou corrompido(s) impedem a montagem íntegra do MP3 final.`,
      corruptIds
    );
  }

  const concatListPath = path.join(jobDir, 'concat_list.txt');
  const tmpMp3Path = path.join(jobDir, `audiobook.tmp-${Date.now()}.mp3`);
  const finalMp3Path = path.join(jobDir, 'audiobook.mp3');
  const batchesDir = path.join(jobDir, 'assembly_batches');

  try {
    if (ordered.length <= 120) {
      const lines = ordered.map((seg) => {
        const escaped = seg.audioPath!.replace(/'/g, "'\\''");
        return `file '${escaped}'`;
      });
      fs.writeFileSync(concatListPath, lines.join('\n'), 'utf8');

      // Fast path: stream-copy (-c:a copy) when all fragments are already homogeneous MP3
      const copyCheck = await probeStreamCopyCompatibility(ordered);
      if (copyCheck.compatible) {
        try {
          await encodeConcatListToMp3({
            concatListPath,
            outMp3Path: tmpMp3Path,
            title,
            author,
            withMetadata: true,
            streamCopy: true,
          });
        } catch {
          await encodeConcatListToMp3({
            concatListPath,
            outMp3Path: tmpMp3Path,
            title,
            author,
            withMetadata: true,
            streamCopy: false,
          });
        }
      } else {
        await encodeConcatListToMp3({
          concatListPath,
          outMp3Path: tmpMp3Path,
          title,
          author,
          withMetadata: true,
          streamCopy: false,
        });
      }
    } else {
      // Rolling progressive MP3 assembly: encodes one batch at a time, stream-appends directly
      // into a single temp file with a reusable Buffer, fsyncs, and IMMEDIATELY deletes the batch
      // MP3 so disk NEVER holds all batches + final MP3 simultaneously.
      fs.mkdirSync(batchesDir, { recursive: true });
      const totalBatches = Math.ceil(ordered.length / effectiveBatchSize);
      const progConcatPath = path.join(jobDir, `progressive_concat.tmp-${Date.now()}.mp3`);
      const hwChunkBytes = Math.max(
        64 * 1024,
        Math.min(2 * 1024 * 1024, getHardwareRuntimeProfile(jobDir).wavChunkBytes)
      );
      const reusableBuffer = Buffer.allocUnsafe(hwChunkBytes);
      let writtenOffset = 0;

      const progFd = fs.openSync(progConcatPath, 'w+');
      try {
        for (let b = 0; b < totalBatches; b++) {
          const slice = ordered.slice(b * effectiveBatchSize, (b + 1) * effectiveBatchSize);
          const batchId = String(b).padStart(6, '0');
          const batchMp3Path = path.join(batchesDir, `batch_${batchId}.mp3`);
          const batchMetaPath = path.join(batchesDir, `batch_${batchId}.json`);
          const batchListPath = path.join(batchesDir, `batch_${batchId}.txt`);
          const manifestHash = hashBatchManifest(slice);

          let reused = false;
          if (fs.existsSync(batchMp3Path) && fs.existsSync(batchMetaPath)) {
            try {
              const meta = JSON.parse(fs.readFileSync(batchMetaPath, 'utf8')) as {
                hash?: string;
                sizeBytes?: number;
              };
              const st = fs.statSync(batchMp3Path);
              if (
                meta.hash === manifestHash &&
                meta.sizeBytes === st.size &&
                st.size >= 512 &&
                verifyDownloadReadyMp3(batchMp3Path).ok
              ) {
                reused = true;
              }
            } catch {
              reused = false;
            }
          }

          if (!reused) {
            const lines = slice.map((seg) => {
              const escaped = seg.audioPath!.replace(/'/g, "'\\''");
              return `file '${escaped}'`;
            });
            fs.writeFileSync(batchListPath, lines.join('\n'), 'utf8');
            const batchTmp = path.join(batchesDir, `batch_${batchId}.tmp.mp3`);
            await encodeConcatListToMp3({
              concatListPath: batchListPath,
              outMp3Path: batchTmp,
              withMetadata: false,
            });
            const batchCheck = verifyDownloadReadyMp3(batchTmp);
            if (!batchCheck.ok) {
              throw new Error(`Lote de montagem ${batchId} falhou na validação: ${batchCheck.reason}`);
            }
            fs.renameSync(batchTmp, batchMp3Path);
            if (fs.existsSync(batchListPath)) fs.unlinkSync(batchListPath);
          }

          // Stream-append validated batch immediately using reusable fixed-size buffer
          const srcFd = fs.openSync(batchMp3Path, 'r');
          try {
            let readPos = 0;
            while (true) {
              const bytesRead = fs.readSync(srcFd, reusableBuffer, 0, hwChunkBytes, readPos);
              if (bytesRead <= 0) break;
              let writtenThis = 0;
              while (writtenThis < bytesRead) {
                writtenThis += fs.writeSync(
                  progFd,
                  reusableBuffer,
                  writtenThis,
                  bytesRead - writtenThis,
                  writtenOffset + writtenThis
                );
              }
              readPos += bytesRead;
              writtenOffset += bytesRead;
            }
          } finally {
            fs.closeSync(srcFd);
          }
          fs.fsyncSync(progFd);

          // Immediately delete this batch MP3 + metadata so only one batch ever exists on disk
          try {
            if (fs.existsSync(batchMp3Path)) fs.unlinkSync(batchMp3Path);
            if (fs.existsSync(batchMetaPath)) fs.unlinkSync(batchMetaPath);
          } catch {
            // ignore
          }

          onBatchProgress?.(b + 1, totalBatches);
        }
      } finally {
        fs.closeSync(progFd);
      }

      const finalConcatT0 = performance.now();
      try {
        await runFfmpeg(
          [
            '-y',
            '-threads',
            String(getEffectiveFfmpegThreads()),
            '-i',
            progConcatPath,
            '-vn',
            '-c:a',
            'copy',
            '-id3v2_version',
            '3',
            '-metadata',
            `title=${title}`,
            '-metadata',
            `artist=${author}`,
            '-metadata',
            'album=Voz de Epona',
            tmpMp3Path,
          ],
          { maxBuffer: 16 * 1024 * 1024 }
        );
        recordPipelineStageTiming('fragment_concat', performance.now() - finalConcatT0);
      } finally {
        try {
          if (fs.existsSync(progConcatPath)) fs.unlinkSync(progConcatPath);
        } catch {
          // ignore
        }
      }
    }

    // Single full integrity verification BEFORE atomic rename (eliminates duplicate decode pass!)
    const finalizeT0 = performance.now();
    const verifiedStats = await verifyFinalMp3(tmpMp3Path);
    fs.renameSync(tmpMp3Path, finalMp3Path);

    // Lightweight header/read-readiness check at canonical path after rename
    const downloadCheck = verifyDownloadReadyMp3(finalMp3Path);
    if (!downloadCheck.ok) {
      throw new Error(downloadCheck.reason);
    }
    recordPipelineStageTiming('finalization', performance.now() - finalizeT0);

    // Only clean intermediate batch cache after final MP3 passes every check
    if (fs.existsSync(batchesDir)) {
      try {
        fs.rmSync(batchesDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }

    return {
      mp3Path: finalMp3Path,
      durationSec: verifiedStats.durationSec,
      sizeBytes: verifiedStats.sizeBytes,
      bitrate: verifiedStats.bitrate,
      sampleRate: verifiedStats.sampleRate,
      verified: true,
    };
  } catch (err) {
    try {
      if (fs.existsSync(tmpMp3Path)) fs.unlinkSync(tmpMp3Path);
    } catch {
      // ignore
    }
    throw err;
  } finally {
    try {
      if (fs.existsSync(concatListPath)) fs.unlinkSync(concatListPath);
    } catch {
      // ignore
    }
  }
  });
}
