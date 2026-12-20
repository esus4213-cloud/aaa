import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getHardwareRuntimeProfile } from '../capacity/hardwareProfile.ts';
import { runFfmpeg } from '../media/ffmpegResolver.ts';

/** Maximum byte size representable in standard 32-bit RIFF WAV header (4 GiB - 1). */
export const RIFF_MAX_BYTES = 0xffffffff;
/** Size of RF64 header when written with ds64 + fmt + data chunks. */
export const RF64_HEADER_BYTES = 80;
/** Standard RIFF PCM header size. */
export const RIFF_HEADER_BYTES = 44;

export interface StreamingWavHeaderInfo {
  validHeader: boolean;
  isRf64: boolean;
  audioFormat: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  byteRate: number;
  blockAlign: number;
  declaredRiffBytes: bigint;
  declaredDataBytes: bigint;
  actualFileBytes: bigint;
  actualDataBytes: bigint;
  dataOffset: number;
  durationSec: number;
  truncated: boolean;
  reason?: string;
}

export interface StreamingWavIntegrityReport {
  valid: boolean;
  header: StreamingWavHeaderInfo;
  sampledRms: number;
  hasSignal: boolean;
  reasonCode: string | null;
  reasonMessage: string | null;
}

export interface StreamingWavAssemblyResult {
  wavPath: string;
  manifestPath: string;
  format: 'riff' | 'rf64';
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataBytes: bigint;
  fileSizeBytes: bigint;
  durationSec: number;
  segmentCount: number;
  verified: boolean;
}

/** Build a standard 44-byte RIFF PCM header (for payloads <= 4 GiB - 44). */
export function buildRiffHeader(params: {
  dataBytes: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
}): Buffer {
  const { dataBytes, sampleRate, channels, bitsPerSample } = params;
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(RIFF_HEADER_BYTES);
  header.write('RIFF', 0);
  header.writeUInt32LE(Math.min(RIFF_MAX_BYTES, 36 + dataBytes), 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(Math.min(RIFF_MAX_BYTES, dataBytes), 40);
  return header;
}

/**
 * Build an 80-byte EBU RF64 header (RF64 + ds64 + fmt + data) supporting >4 GiB audio
 * seamlessly for multi-thousand-hour lossless WAV masters.
 *
 * Layout:
 *   0..11   : 'RF64' | 0xFFFFFFFF | 'WAVE'
 *   12..47  : 'ds64' | 28 | riffSize(u64) | dataSize(u64) | sampleCount(u64) | tableLen(0)
 *   48..71  : 'fmt ' | 16 | pcmFmt(1) | ch | sr | byteRate | blockAlign | bps
 *   72..79  : 'data' | 0xFFFFFFFF
 */
export function buildRf64Header(params: {
  dataBytes: bigint;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
}): Buffer {
  const { dataBytes, sampleRate, channels, bitsPerSample } = params;
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const riffSize = dataBytes + BigInt(RF64_HEADER_BYTES - 8);
  const sampleCount = blockAlign > 0 ? dataBytes / BigInt(blockAlign) : 0n;

  const header = Buffer.alloc(RF64_HEADER_BYTES);
  header.write('RF64', 0);
  header.writeUInt32LE(RIFF_MAX_BYTES, 4);
  header.write('WAVE', 8);

  // ds64 chunk
  header.write('ds64', 12);
  header.writeUInt32LE(28, 16);
  header.writeBigUInt64LE(riffSize, 20);
  header.writeBigUInt64LE(dataBytes, 28);
  header.writeBigUInt64LE(sampleCount, 36);
  header.writeUInt32LE(0, 44); // table length

  // fmt chunk
  header.write('fmt ', 48);
  header.writeUInt32LE(16, 52);
  header.writeUInt16LE(1, 56); // PCM
  header.writeUInt16LE(channels, 58);
  header.writeUInt32LE(sampleRate, 60);
  header.writeUInt32LE(byteRate, 64);
  header.writeUInt16LE(blockAlign, 68);
  header.writeUInt16LE(bitsPerSample, 70);

  // data chunk
  header.write('data', 72);
  header.writeUInt32LE(RIFF_MAX_BYTES, 76);

  return header;
}

/**
 * Inspect RIFF or RF64 WAV header using O(1) memory (never reads full file into RAM).
 */
export function inspectWavFileHeaderStreaming(filePath: string): StreamingWavHeaderInfo {
  const empty = (reason: string, actualFileBytes = 0n): StreamingWavHeaderInfo => ({
    validHeader: false,
    isRf64: false,
    audioFormat: 0,
    sampleRate: 0,
    channels: 0,
    bitsPerSample: 0,
    byteRate: 0,
    blockAlign: 0,
    declaredRiffBytes: 0n,
    declaredDataBytes: 0n,
    actualFileBytes,
    actualDataBytes: 0n,
    dataOffset: 0,
    durationSec: 0,
    truncated: true,
    reason,
  });

  if (!filePath || !fs.existsSync(filePath)) {
    return empty('Arquivo WAV não encontrado.');
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath, { bigint: true }) as unknown as fs.Stats;
  } catch (err) {
    return empty(`Falha ao ler metadados do arquivo: ${(err as Error).message}`);
  }

  const fileSize = BigInt(stat.size);
  if (fileSize < 44n) {
    return empty('Arquivo menor que o cabeçalho WAV mínimo (44 bytes).', fileSize);
  }

  const probeLen = Number(fileSize < 512n ? fileSize : 512n);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(probeLen);
    fs.readSync(fd, buf, 0, probeLen, 0);

    const containerId = buf.subarray(0, 4).toString('ascii');
    const waveId = buf.subarray(8, 12).toString('ascii');
    const isRf64 = containerId === 'RF64';

    if ((!isRf64 && containerId !== 'RIFF') || waveId !== 'WAVE') {
      return empty(`Cabeçalho não é RIFF/RF64 WAVE (${containerId}/${waveId}).`, fileSize);
    }

    let declaredRiffBytes = BigInt(buf.readUInt32LE(4));
    let declaredDataBytes = 0n;
    let ds64DataBytes = 0n;
    let audioFormat = 1;
    let channels = 0;
    let sampleRate = 0;
    let byteRate = 0;
    let blockAlign = 0;
    let bitsPerSample = 0;
    let dataOffset = 0;

    let offset = 12;
    const fileSizeNum = fileSize > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(fileSize);

    while (offset + 8 <= fileSizeNum) {
      let chunkHeader: Buffer;
      if (offset + 8 <= probeLen) {
        chunkHeader = buf.subarray(offset, offset + 8);
      } else {
        chunkHeader = Buffer.alloc(8);
        fs.readSync(fd, chunkHeader, 0, 8, offset);
      }

      const chunkId = chunkHeader.subarray(0, 4).toString('ascii');
      const chunkSize32 = chunkHeader.readUInt32LE(4);
      const dataStart = offset + 8;

      if (chunkId === 'ds64' && chunkSize32 >= 24) {
        const dsBuf = Buffer.alloc(Math.min(32, chunkSize32));
        fs.readSync(fd, dsBuf, 0, dsBuf.length, dataStart);
        declaredRiffBytes = dsBuf.readBigUInt64LE(0);
        ds64DataBytes = dsBuf.readBigUInt64LE(8);
      } else if (chunkId === 'fmt ' && chunkSize32 >= 16) {
        const fmtBuf = Buffer.alloc(16);
        fs.readSync(fd, fmtBuf, 0, 16, dataStart);
        audioFormat = fmtBuf.readUInt16LE(0);
        channels = fmtBuf.readUInt16LE(2);
        sampleRate = fmtBuf.readUInt32LE(4);
        byteRate = fmtBuf.readUInt32LE(8);
        blockAlign = fmtBuf.readUInt16LE(12);
        bitsPerSample = fmtBuf.readUInt16LE(14);
      } else if (chunkId === 'data') {
        dataOffset = dataStart;
        declaredDataBytes =
          isRf64 && chunkSize32 === RIFF_MAX_BYTES ? ds64DataBytes : BigInt(chunkSize32);
        break;
      }

      const nextOffset = dataStart + chunkSize32 + (chunkSize32 % 2);
      if (nextOffset <= offset) break;
      offset = nextOffset;
      if (offset > 16 * 1024 * 1024) {
        return empty('Chunk data não localizado nos primeiros 16 MB.', fileSize);
      }
    }

    if (!dataOffset || sampleRate <= 0 || channels <= 0 || bitsPerSample <= 0) {
      return empty('Chunks obrigatórios fmt/data ausentes ou inválidos.', fileSize);
    }

    const actualDataBytes = fileSize > BigInt(dataOffset) ? fileSize - BigInt(dataOffset) : 0n;
    const effectiveBytesPerSec = byteRate > 0 ? byteRate : (sampleRate * channels * bitsPerSample) / 8;
    const effectiveDataBytes =
      declaredDataBytes > 0n && declaredDataBytes <= actualDataBytes
        ? declaredDataBytes
        : actualDataBytes;
    const durationSec =
      effectiveBytesPerSec > 0 ? Number(effectiveDataBytes) / effectiveBytesPerSec : 0;

    // Truncation check: declared payload exceeds actual bytes on disk beyond 64-byte slack
    const truncated =
      declaredDataBytes > 0n && declaredDataBytes > actualDataBytes + 64n;

    return {
      validHeader: true,
      isRf64,
      audioFormat,
      sampleRate,
      channels,
      bitsPerSample,
      byteRate: effectiveBytesPerSec,
      blockAlign: blockAlign || (channels * bitsPerSample) / 8,
      declaredRiffBytes,
      declaredDataBytes,
      actualFileBytes: fileSize,
      actualDataBytes,
      dataOffset,
      durationSec,
      truncated,
      reason: truncated
        ? `Arquivo truncado: cabeçalho declara ${declaredDataBytes.toString()} bytes, disco contém ${actualDataBytes.toString()} bytes.`
        : undefined,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function computePcm16RmsChunk(buf: Buffer): { sumSq: number; count: number } {
  const count = Math.floor(buf.length / 2);
  let sumSq = 0;
  for (let i = 0; i < count; i++) {
    const s = buf.readInt16LE(i * 2) / 32768;
    sumSq += s * s;
  }
  return { sumSq, count };
}

/**
 * Verifies WAV (RIFF or RF64) integrity with O(1) memory by sampling start, mid, and end windows.
 * Safe for multi-gigabyte / multi-hundred-hour files.
 */
export function verifyWavFileIntegrityStreaming(
  filePath: string,
  options?: { minDurationSec?: number; requireSignal?: boolean }
): StreamingWavIntegrityReport {
  const header = inspectWavFileHeaderStreaming(filePath);
  if (!header.validHeader) {
    return {
      valid: false,
      header,
      sampledRms: 0,
      hasSignal: false,
      reasonCode: 'INVALID_WAV_HEADER',
      reasonMessage: header.reason || 'Cabeçalho WAV inválido.',
    };
  }

  if (header.truncated) {
    return {
      valid: false,
      header,
      sampledRms: 0,
      hasSignal: false,
      reasonCode: 'AUDIO_TRUNCATED',
      reasonMessage: header.reason || 'Arquivo WAV truncado.',
    };
  }

  const minDur = options?.minDurationSec ?? 0.2;
  if (header.durationSec < minDur) {
    return {
      valid: false,
      header,
      sampledRms: 0,
      hasSignal: false,
      reasonCode: 'DURATION_TOO_SHORT',
      reasonMessage: `Duração insuficiente (${header.durationSec.toFixed(2)}s).`,
    };
  }

  let sampledRms = 0.05;
  if (header.bitsPerSample === 16 && header.actualDataBytes > 0n) {
    const windowSize = 64 * 1024; // 64 KB per sample window
    const actualNum = Number(
      header.actualDataBytes > BigInt(Number.MAX_SAFE_INTEGER)
        ? BigInt(Number.MAX_SAFE_INTEGER)
        : header.actualDataBytes
    );
    const offsets: number[] = [header.dataOffset];
    if (actualNum > windowSize * 3) {
      const midOff =
        header.dataOffset + Math.floor((actualNum - windowSize) / 2);
      const alignedMid = midOff - ((midOff - header.dataOffset) % Math.max(2, header.blockAlign));
      offsets.push(alignedMid);
      const endOff = header.dataOffset + Math.max(0, actualNum - windowSize);
      const alignedEnd = endOff - ((endOff - header.dataOffset) % Math.max(2, header.blockAlign));
      offsets.push(alignedEnd);
    }

    const fd = fs.openSync(filePath, 'r');
    try {
      let totalSumSq = 0;
      let totalSamples = 0;
      const buf = Buffer.alloc(windowSize);
      for (const off of offsets) {
        const readLen = Math.min(windowSize, Math.max(0, header.dataOffset + actualNum - off));
        if (readLen < 4) continue;
        const n = fs.readSync(fd, buf, 0, readLen, off);
        const { sumSq, count } = computePcm16RmsChunk(buf.subarray(0, n));
        totalSumSq += sumSq;
        totalSamples += count;
      }
      sampledRms = totalSamples > 0 ? Math.sqrt(totalSumSq / totalSamples) : 0;
    } finally {
      fs.closeSync(fd);
    }
  }

  const hasSignal = sampledRms >= 0.0004;
  if (options?.requireSignal !== false && !hasSignal) {
    return {
      valid: false,
      header,
      sampledRms,
      hasSignal: false,
      reasonCode: 'SILENCE_ONLY',
      reasonMessage: 'Arquivo WAV contém apenas silêncio nas janelas verificadas.',
    };
  }

  return {
    valid: true,
    header,
    sampledRms,
    hasSignal,
    reasonCode: null,
    reasonMessage: null,
  };
}

/**
 * Recovers an incomplete RIFF/RF64 file whose header was not finalized (e.g., power loss)
 * by truncating dangling partial frame bytes and rewriting the exact size header in-place.
 */
export function repairIncompleteWavFile(filePath: string): {
  repaired: boolean;
  header: StreamingWavHeaderInfo;
  message: string;
} {
  const header = inspectWavFileHeaderStreaming(filePath);
  if (!header.validHeader) {
    return {
      repaired: false,
      header,
      message: `Não foi possível reparar: ${header.reason || 'cabeçalho irreconhecível'}.`,
    };
  }

  const align = BigInt(Math.max(2, header.blockAlign || 2));
  const alignedDataBytes = (header.actualDataBytes / align) * align;
  const targetFileSize = BigInt(header.dataOffset) + alignedDataBytes;

  const fd = fs.openSync(filePath, 'r+');
  try {
    if (targetFileSize < header.actualFileBytes) {
      fs.ftruncateSync(fd, Number(targetFileSize));
    }
    const newHeader = header.isRf64
      ? buildRf64Header({
          dataBytes: alignedDataBytes,
          sampleRate: header.sampleRate,
          channels: header.channels,
          bitsPerSample: header.bitsPerSample,
        })
      : buildRiffHeader({
          dataBytes: Number(alignedDataBytes),
          sampleRate: header.sampleRate,
          channels: header.channels,
          bitsPerSample: header.bitsPerSample,
        });
    fs.writeSync(fd, newHeader, 0, Math.min(newHeader.length, header.dataOffset), 0);
  } finally {
    fs.closeSync(fd);
  }

  const after = inspectWavFileHeaderStreaming(filePath);
  return {
    repaired: after.validHeader && !after.truncated,
    header: after,
    message: `Cabeçalho ${after.isRf64 ? 'RF64' : 'RIFF'} reparado para ${after.durationSec.toFixed(2)}s (${alignedDataBytes.toString()} bytes PCM).`,
  };
}

/**
 * Applies gentle linear micro-fade on first/last few samples of a boundary PCM buffer
 * to prevent clicks between concatenated segments without changing duration.
 */
function applyBoundaryMicroFade(pcmBuf: Buffer, isFirstChunk: boolean, isLastChunk: boolean, channels: number): void {
  const frameBytes = channels * 2;
  const totalFrames = Math.floor(pcmBuf.length / frameBytes);
  const fadeFrames = Math.min(120, Math.floor(totalFrames / 4)); // ~5ms at 24kHz
  if (fadeFrames <= 4) return;

  if (isFirstChunk) {
    for (let f = 0; f < fadeFrames; f++) {
      const gain = f / fadeFrames;
      for (let c = 0; c < channels; c++) {
        const off = f * frameBytes + c * 2;
        const val = pcmBuf.readInt16LE(off);
        pcmBuf.writeInt16LE(Math.round(val * gain), off);
      }
    }
  }
  if (isLastChunk) {
    for (let f = 0; f < fadeFrames; f++) {
      const idx = totalFrames - 1 - f;
      const gain = f / fadeFrames;
      for (let c = 0; c < channels; c++) {
        const off = idx * frameBytes + c * 2;
        const val = pcmBuf.readInt16LE(off);
        pcmBuf.writeInt16LE(Math.round(val * gain), off);
      }
    }
  }
}

async function decodeNonMatchingSegmentToPcmStream(params: {
  sourcePath: string;
  sampleRate: number;
  channels: number;
  outFd: number;
}): Promise<bigint> {
  const tmpPcm = `${params.sourcePath}.conv-${process.pid}-${Date.now()}.pcm`;
  try {
    await runFfmpeg(
      [
        '-y',
        '-v',
        'error',
        '-i',
        params.sourcePath,
        '-ac',
        String(params.channels),
        '-ar',
        String(params.sampleRate),
        '-f',
        's16le',
        tmpPcm,
      ],
      { maxBuffer: 8 * 1024 * 1024 }
    );
    const chunkSize = 512 * 1024;
    const buf = Buffer.alloc(chunkSize);
    let written = 0n;
    const inFd = fs.openSync(tmpPcm, 'r');
    try {
      let pos = 0;
      const total = fs.statSync(tmpPcm).size;
      while (pos < total) {
        const n = fs.readSync(inFd, buf, 0, Math.min(chunkSize, total - pos), pos);
        if (n <= 0) break;
        const slice = buf.subarray(0, n);
        applyBoundaryMicroFade(slice, pos === 0, pos + n >= total, params.channels);
        fs.writeSync(params.outFd, slice);
        pos += n;
        written += BigInt(n);
      }
    } finally {
      fs.closeSync(inFd);
    }
    return written;
  } finally {
    try {
      if (fs.existsSync(tmpPcm)) fs.unlinkSync(tmpPcm);
    } catch {
      // ignore
    }
  }
}

/**
 * Progressive streaming RIFF/RF64 WAV assembler.
 * Streams segments directly from disk in fixed-size chunks (zero full-audiobook RAM loading),
 * automatically using RF64 whenever total payload exceeds 4 GiB (or when forceRf64 is true).
 * Never mutates source segment files.
 */
export async function assembleStreamingWavFile(params: {
  jobDir: string;
  segments: Array<{
    segmentIndex: number;
    audioPath: string;
    durationSec?: number | null;
    textHash?: string;
  }>;
  outputFileName?: string;
  forceRf64?: boolean;
  interSegmentSilenceMs?: number;
  onProgress?: (completed: number, total: number) => void;
}): Promise<StreamingWavAssemblyResult> {
  const { jobDir, segments, onProgress } = params;
  if (segments.length === 0) {
    throw new Error('Nenhum segmento disponível para montagem WAV progressiva.');
  }

  const ordered = [...segments].sort((a, b) => a.segmentIndex - b.segmentIndex);
  const firstPath = ordered[0].audioPath;
  if (!firstPath || !fs.existsSync(firstPath)) {
    throw new Error('Arquivo do primeiro segmento WAV não encontrado.');
  }

  const hw = getHardwareRuntimeProfile(jobDir);
  const firstHeader = inspectWavFileHeaderStreaming(firstPath);
  const sampleRate = firstHeader.validHeader ? firstHeader.sampleRate : 24000;
  const channels = firstHeader.validHeader ? firstHeader.channels : 1;
  const bitsPerSample = 16;
  const blockAlign = (channels * bitsPerSample) / 8;

  // Estimate payload bytes upfront so we reserve RIFF (44B) or RF64 (80B) header in-place
  let estimatedDataBytes = 0n;
  for (const seg of ordered) {
    if (!fs.existsSync(seg.audioPath)) {
      throw new Error(`Segmento ${seg.segmentIndex + 1} ausente em disco: ${seg.audioPath}`);
    }
    const h = inspectWavFileHeaderStreaming(seg.audioPath);
    if (h.validHeader && h.sampleRate === sampleRate && h.channels === channels && h.bitsPerSample === 16) {
      estimatedDataBytes += h.actualDataBytes;
    } else {
      const approxSec = seg.durationSec && seg.durationSec > 0 ? seg.durationSec : 10;
      estimatedDataBytes += BigInt(Math.ceil(approxSec * sampleRate * blockAlign));
    }
  }

  const useRf64 = Boolean(
    params.forceRf64 || estimatedDataBytes + BigInt(RIFF_HEADER_BYTES) >= BigInt(RIFF_MAX_BYTES)
  );
  const headerSize = useRf64 ? RF64_HEADER_BYTES : RIFF_HEADER_BYTES;

  const outFileName = params.outputFileName || 'audiobook.wav';
  const finalWavPath = path.join(jobDir, outFileName);
  const tmpWavPath = `${finalWavPath}.part-${process.pid}-${Date.now()}`;
  const manifestPath = path.join(jobDir, `${outFileName}.manifest.json`);

  const silenceFrames = Math.max(
    0,
    Math.round(((params.interSegmentSilenceMs ?? 0) / 1000) * sampleRate)
  );
  const silenceBuf = silenceFrames > 0 ? Buffer.alloc(silenceFrames * blockAlign) : null;

  const copyBuf = Buffer.alloc(hw.wavChunkBytes);
  const manifestHash = crypto.createHash('sha256');
  const manifestEntries: Array<{
    segmentIndex: number;
    file: string;
    offsetBytes: string;
    lengthBytes: string;
    durationSec: number;
  }> = [];

  let totalDataBytes = 0n;
  const outFd = fs.openSync(tmpWavPath, 'w');
  try {
    // Write placeholder header of exact reserved size
    const initialHeader = useRf64
      ? buildRf64Header({ dataBytes: 0n, sampleRate, channels, bitsPerSample })
      : buildRiffHeader({ dataBytes: 0, sampleRate, channels, bitsPerSample });
    fs.writeSync(outFd, initialHeader, 0, headerSize, null);

    for (let i = 0; i < ordered.length; i++) {
      const seg = ordered[i];
      const segHeader = inspectWavFileHeaderStreaming(seg.audioPath);
      const segOffset = totalDataBytes;
      let segWritten = 0n;

      if (
        segHeader.validHeader &&
        !segHeader.truncated &&
        segHeader.sampleRate === sampleRate &&
        segHeader.channels === channels &&
        segHeader.bitsPerSample === bitsPerSample
      ) {
        const inFd = fs.openSync(seg.audioPath, 'r');
        try {
          const dataLen =
            segHeader.declaredDataBytes > 0n &&
            segHeader.declaredDataBytes <= segHeader.actualDataBytes
              ? segHeader.declaredDataBytes
              : segHeader.actualDataBytes;
          const align = BigInt(blockAlign);
          const alignedLen = Number((dataLen / align) * align);
          let readPos = 0;
          while (readPos < alignedLen) {
            const toRead = Math.min(copyBuf.length, alignedLen - readPos);
            const n = fs.readSync(inFd, copyBuf, 0, toRead, segHeader.dataOffset + readPos);
            if (n <= 0) break;
            const alignedN = n - (n % blockAlign);
            if (alignedN <= 0) break;
            const slice = copyBuf.subarray(0, alignedN);
            applyBoundaryMicroFade(slice, readPos === 0, readPos + alignedN >= alignedLen, channels);
            fs.writeSync(outFd, slice);
            readPos += alignedN;
            segWritten += BigInt(alignedN);
          }
        } finally {
          fs.closeSync(inFd);
        }
      } else {
        // Safe transcode fallback for MP3/mismatched sample rate segments
        segWritten = await decodeNonMatchingSegmentToPcmStream({
          sourcePath: seg.audioPath,
          sampleRate,
          channels,
          outFd,
        });
      }

      totalDataBytes += segWritten;

      // Optional smooth inter-segment pause
      if (silenceBuf && i < ordered.length - 1) {
        fs.writeSync(outFd, silenceBuf);
        totalDataBytes += BigInt(silenceBuf.length);
      }

      const segDur = Number(segWritten) / (sampleRate * blockAlign);
      manifestHash.update(`${seg.segmentIndex}:${seg.textHash || ''}:${segWritten.toString()}\n`);
      manifestEntries.push({
        segmentIndex: seg.segmentIndex,
        file: path.basename(seg.audioPath),
        offsetBytes: segOffset.toString(),
        lengthBytes: segWritten.toString(),
        durationSec: Number(segDur.toFixed(3)),
      });

      onProgress?.(i + 1, ordered.length);
    }

    // If actual size unexpectedly crossed 4 GiB boundary during streaming, report cleanly
    if (!useRf64 && totalDataBytes + BigInt(headerSize) >= BigInt(RIFF_MAX_BYTES)) {
      fs.closeSync(outFd);
      try {
        fs.unlinkSync(tmpWavPath);
      } catch {
        // ignore
      }
      return assembleStreamingWavFile({
        ...params,
        forceRf64: true,
      });
    }

    // Patch final exact header in-place (RIFF or RF64 ds64)
    const finalHeader = useRf64
      ? buildRf64Header({ dataBytes: totalDataBytes, sampleRate, channels, bitsPerSample })
      : buildRiffHeader({ dataBytes: Number(totalDataBytes), sampleRate, channels, bitsPerSample });
    fs.writeSync(outFd, finalHeader, 0, headerSize, 0);
    fs.fsyncSync(outFd);
  } catch (err) {
    try {
      fs.closeSync(outFd);
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(tmpWavPath)) fs.unlinkSync(tmpWavPath);
    } catch {
      // ignore
    }
    throw err;
  }
  fs.closeSync(outFd);

  // Verify integrity via O(1) streaming header + sampled RMS check before atomic promote
  const integrity = verifyWavFileIntegrityStreaming(tmpWavPath, { minDurationSec: 0.1 });
  if (!integrity.valid) {
    try {
      fs.unlinkSync(tmpWavPath);
    } catch {
      // ignore
    }
    throw new Error(`Falha na validação do arquivo WAV/RF64: ${integrity.reasonMessage}`);
  }

  fs.renameSync(tmpWavPath, finalWavPath);

  const fileSizeBytes = totalDataBytes + BigInt(headerSize);
  const durationSec = Number(totalDataBytes) / (sampleRate * blockAlign);
  const manifest = {
    version: 1,
    format: useRf64 ? 'rf64' : 'riff',
    outputFile: outFileName,
    sampleRate,
    channels,
    bitsPerSample,
    dataBytes: totalDataBytes.toString(),
    fileSizeBytes: fileSizeBytes.toString(),
    durationSec: Number(durationSec.toFixed(3)),
    segmentCount: ordered.length,
    manifestHash: manifestHash.digest('hex'),
    createdAt: new Date().toISOString(),
    segments: manifestEntries,
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  return {
    wavPath: finalWavPath,
    manifestPath,
    format: useRf64 ? 'rf64' : 'riff',
    sampleRate,
    channels,
    bitsPerSample,
    dataBytes: totalDataBytes,
    fileSizeBytes,
    durationSec,
    segmentCount: ordered.length,
    verified: true,
  };
}

export interface WavSubrangeDescriptor {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  sourceFormat: 'riff' | 'rf64';
  pcmStartOffset: bigint;
  pcmLengthBytes: number;
  totalWaveBytes: number;
  durationSec: number;
  headerBuffer: Buffer;
}

const MAX_MANIFEST_LOOKUP_CACHE = 4;
const manifestSegmentLookupLru = new Map<
  string,
  {
    mtimeMs: number;
    bySegment: Map<number, { offsetBytes: string; lengthBytes: string }>;
  }
>();

function lookupManifestSegmentOffset(
  manifestPath: string,
  segmentIndex: number
): { offsetBytes: string; lengthBytes: string } | null {
  try {
    const stat = fs.statSync(manifestPath);
    const mtimeMs = Math.floor(stat.mtimeMs);
    const existing = manifestSegmentLookupLru.get(manifestPath);
    if (existing && existing.mtimeMs === mtimeMs) {
      manifestSegmentLookupLru.delete(manifestPath);
      manifestSegmentLookupLru.set(manifestPath, existing);
      return existing.bySegment.get(segmentIndex) || null;
    }

    const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      segments?: Array<{ segmentIndex: number; offsetBytes: string; lengthBytes: string }>;
    };
    const bySegment = new Map<number, { offsetBytes: string; lengthBytes: string }>();
    if (Array.isArray(m.segments)) {
      for (const s of m.segments) {
        if (typeof s.segmentIndex === 'number') {
          bySegment.set(s.segmentIndex, {
            offsetBytes: s.offsetBytes || '0',
            lengthBytes: s.lengthBytes || '0',
          });
        }
      }
    }
    if (manifestSegmentLookupLru.has(manifestPath)) {
      manifestSegmentLookupLru.delete(manifestPath);
    }
    while (manifestSegmentLookupLru.size >= MAX_MANIFEST_LOOKUP_CACHE) {
      const oldest = manifestSegmentLookupLru.keys().next().value;
      if (!oldest) break;
      manifestSegmentLookupLru.delete(oldest);
    }
    manifestSegmentLookupLru.set(manifestPath, { mtimeMs, bySegment });
    return bySegment.get(segmentIndex) || null;
  } catch {
    return null;
  }
}

/**
 * Resolves an exact byte-aligned PCM sub-range inside a RIFF (<4 GiB) or RF64 (>=4 GiB)
 * WAV master using either segment indices (via manifest) or timestamp seconds, in O(1) RAM.
 */
export function resolveWavSubrange(params: {
  wavPath: string;
  manifestPath?: string;
  startSec?: number;
  endSec?: number;
  segmentIndex?: number;
}): WavSubrangeDescriptor | null {
  const { wavPath, manifestPath, startSec, endSec, segmentIndex } = params;
  const header = inspectWavFileHeaderStreaming(wavPath);
  if (!header.validHeader || header.blockAlign <= 0 || header.sampleRate <= 0) {
    return null;
  }

  const blockAlign = BigInt(header.blockAlign);
  const byteRate = header.sampleRate * header.blockAlign;
  let relPcmStart = 0n;
  let relPcmLen = header.actualDataBytes;

  if (
    typeof segmentIndex === 'number' &&
    manifestPath &&
    fs.existsSync(manifestPath)
  ) {
    const entry = lookupManifestSegmentOffset(manifestPath, segmentIndex);
    if (entry) {
      relPcmStart = BigInt(entry.offsetBytes || '0');
      relPcmLen = BigInt(entry.lengthBytes || '0');
    }
  } else if (typeof startSec === 'number' || typeof endSec === 'number') {
    const clampedStart = Math.max(0, startSec ?? 0);
    const clampedEnd =
      typeof endSec === 'number' && endSec > clampedStart
        ? Math.min(header.durationSec, endSec)
        : Math.min(header.durationSec, clampedStart + 30);
    const startByte = BigInt(Math.floor(clampedStart * byteRate));
    const endByte = BigInt(Math.floor(clampedEnd * byteRate));
    relPcmStart = (startByte / blockAlign) * blockAlign;
    const rawLen = endByte > relPcmStart ? endByte - relPcmStart : 0n;
    relPcmLen = (rawLen / blockAlign) * blockAlign;
  }

  if (relPcmStart >= header.actualDataBytes) {
    relPcmStart = 0n;
    relPcmLen = 0n;
  }
  const maxAvail = header.actualDataBytes - relPcmStart;
  if (relPcmLen > maxAvail) {
    relPcmLen = (maxAvail / blockAlign) * blockAlign;
  }

  // Clamp slice to 256 MiB max per single playable RIFF sub-slice
  const maxSlice = BigInt(256 * 1024 * 1024);
  if (relPcmLen > maxSlice) {
    relPcmLen = (maxSlice / blockAlign) * blockAlign;
  }

  const pcmLengthBytes = Number(relPcmLen);
  const pcmStartOffset = BigInt(header.dataOffset) + relPcmStart;
  const headerBuffer = buildRiffHeader({
    dataBytes: pcmLengthBytes,
    sampleRate: header.sampleRate,
    channels: header.channels,
    bitsPerSample: header.bitsPerSample,
  });

  return {
    sampleRate: header.sampleRate,
    channels: header.channels,
    bitsPerSample: header.bitsPerSample,
    sourceFormat: header.isRf64 ? 'rf64' : 'riff',
    pcmStartOffset,
    pcmLengthBytes,
    totalWaveBytes: headerBuffer.length + pcmLengthBytes,
    durationSec: byteRate > 0 ? pcmLengthBytes / byteRate : 0,
    headerBuffer,
  };
}

/**
 * Streams a valid 44-byte RIFF header followed by a sub-range from a RIFF or RF64 WAV file
 * in bounded chunks (O(1) memory).
 */
export async function pipeWavSubrangeToWritable(params: {
  wavPath: string;
  descriptor: WavSubrangeDescriptor;
  rangeStart?: number;
  rangeEnd?: number;
  chunkBytes?: number;
  writable: NodeJS.WritableStream;
}): Promise<void> {
  const { wavPath, descriptor, writable } = params;
  const total = descriptor.totalWaveBytes;
  const rStart = Math.max(0, params.rangeStart ?? 0);
  const rEnd = Math.min(total - 1, params.rangeEnd ?? total - 1);
  if (rEnd < rStart || total <= 0) {
    writable.end();
    return;
  }

  const headerLen = descriptor.headerBuffer.length;
  if (rStart < headerLen) {
    const hEnd = Math.min(headerLen - 1, rEnd);
    const slice = descriptor.headerBuffer.subarray(rStart, hEnd + 1);
    if (!writable.write(slice)) {
      await new Promise<void>((resolve) => writable.once('drain', resolve));
    }
  }

  if (rEnd >= headerLen && descriptor.pcmLengthBytes > 0) {
    const pcmRelStart = Math.max(0, rStart - headerLen);
    const pcmRelEnd = Math.min(descriptor.pcmLengthBytes - 1, rEnd - headerLen);
    if (pcmRelEnd >= pcmRelStart) {
      const absStart = Number(descriptor.pcmStartOffset) + pcmRelStart;
      const absEnd = Number(descriptor.pcmStartOffset) + pcmRelEnd;
      const hw = getHardwareRuntimeProfile(path.dirname(wavPath));
      const readStream = fs.createReadStream(wavPath, {
        start: absStart,
        end: absEnd,
        highWaterMark: params.chunkBytes ?? hw.wavChunkBytes,
      });
      await new Promise<void>((resolve, reject) => {
        readStream.on('error', reject);
        readStream.on('end', resolve);
        readStream.pipe(writable, { end: false });
      });
    }
  }
  writable.end();
}

