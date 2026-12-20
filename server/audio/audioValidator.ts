import fs from 'node:fs';
import { runFfprobe } from '../media/ffmpegResolver.ts';
import { inspectWavFileHeaderStreaming, verifyWavFileIntegrityStreaming } from './wavStreamEngine.ts';

const STREAMING_WAV_THRESHOLD_BYTES = 16 * 1024 * 1024;

export interface AudioValidationReport {
  valid: boolean;
  reasonCode: string | null;
  reasonMessage: string | null;
  durationSec: number;
  sizeBytes: number;
  rmsLevel: number;
  sampleRate: number;
}

export function buildWavFromPcm16(
  pcmBuffer: Buffer,
  sampleRate = 24000,
  channels = 1,
  bitsPerSample = 16
): Buffer {
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuffer.length, 40);

  return Buffer.concat([header, pcmBuffer]);
}

function parseWavStructure(buf: Buffer): {
  validHeader: boolean;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  declaredDataBytes: number;
  actualDataBytes: number;
  dataOffset: number;
} {
  if (buf.length < 44) {
    return {
      validHeader: false,
      sampleRate: 0,
      channels: 0,
      bitsPerSample: 0,
      declaredDataBytes: 0,
      actualDataBytes: 0,
      dataOffset: 0,
    };
  }

  const riff = buf.subarray(0, 4).toString('ascii');
  const wave = buf.subarray(8, 12).toString('ascii');
  if (riff !== 'RIFF' || wave !== 'WAVE') {
    return {
      validHeader: false,
      sampleRate: 0,
      channels: 0,
      bitsPerSample: 0,
      declaredDataBytes: 0,
      actualDataBytes: 0,
      dataOffset: 0,
    };
  }

  let offset = 12;
  let sampleRate = 24000;
  let channels = 1;
  let bitsPerSample = 16;
  let declaredDataBytes = 0;
  let dataOffset = 0;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buf.readUInt32LE(offset + 4);
    const chunkDataStart = offset + 8;

    if (chunkId === 'fmt ' && chunkDataStart + 16 <= buf.length) {
      channels = buf.readUInt16LE(chunkDataStart + 2);
      sampleRate = buf.readUInt32LE(chunkDataStart + 4);
      bitsPerSample = buf.readUInt16LE(chunkDataStart + 14);
    } else if (chunkId === 'data') {
      declaredDataBytes = chunkSize;
      dataOffset = chunkDataStart;
      break;
    }

    offset = chunkDataStart + chunkSize + (chunkSize % 2);
  }

  if (!dataOffset) {
    return {
      validHeader: false,
      sampleRate,
      channels,
      bitsPerSample,
      declaredDataBytes: 0,
      actualDataBytes: 0,
      dataOffset: 0,
    };
  }

  const actualDataBytes = Math.max(0, buf.length - dataOffset);
  return {
    validHeader: true,
    sampleRate,
    channels,
    bitsPerSample,
    declaredDataBytes,
    actualDataBytes,
    dataOffset,
  };
}

function computePcm16Rms(pcm: Buffer): number {
  const sampleCount = Math.floor(pcm.length / 2);
  if (sampleCount === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const s = pcm.readInt16LE(i * 2) / 32768;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / sampleCount);
}

export async function validateSegmentAudioFile(
  filePath: string,
  wordCount: number
): Promise<AudioValidationReport> {
  if (!fs.existsSync(filePath)) {
    return {
      valid: false,
      reasonCode: 'AUDIO_MISSING',
      reasonMessage: 'Arquivo de áudio do segmento não encontrado no armazenamento.',
      durationSec: 0,
      sizeBytes: 0,
      rmsLevel: 0,
      sampleRate: 0,
    };
  }

  const stat = fs.statSync(filePath);
  if (stat.size <= 44) {
    return {
      valid: false,
      reasonCode: 'AUDIO_TRUNCATED',
      reasonMessage: 'Arquivo de áudio vazio ou menor que o cabeçalho mínimo.',
      durationSec: 0,
      sizeBytes: stat.size,
      rmsLevel: 0,
      sampleRate: 0,
    };
  }

  // Avoid loading large WAV or RF64 files fully into RAM
  const quickHeader = inspectWavFileHeaderStreaming(filePath);
  if (quickHeader.validHeader && (quickHeader.isRf64 || stat.size > STREAMING_WAV_THRESHOLD_BYTES)) {
    const rep = verifyWavFileIntegrityStreaming(filePath, {
      minDurationSec: wordCount >= 30 ? Math.max(1.2, wordCount / 6.5) : 0.2,
      requireSignal: true,
    });
    return {
      valid: rep.valid,
      reasonCode: rep.reasonCode,
      reasonMessage: rep.reasonMessage,
      durationSec: rep.header.durationSec,
      sizeBytes: stat.size,
      rmsLevel: rep.sampledRms,
      sampleRate: rep.header.sampleRate,
    };
  }

  const buf = fs.readFileSync(filePath);
  const wav = parseWavStructure(buf);

  if (wav.validHeader) {
    // Detect truncated WAV where declared RIFF/data length exceeds actual disk bytes
    if (wav.declaredDataBytes > wav.actualDataBytes + 64) {
      return {
        valid: false,
        reasonCode: 'AUDIO_TRUNCATED',
        reasonMessage: `Áudio truncado: cabeçalho esperava ${wav.declaredDataBytes} bytes PCM, mas apenas ${wav.actualDataBytes} bytes foram recebidos.`,
        durationSec: 0,
        sizeBytes: stat.size,
        rmsLevel: 0,
        sampleRate: wav.sampleRate,
      };
    }

    const bytesPerSec = wav.sampleRate * wav.channels * (wav.bitsPerSample / 8);
    const durationSec = bytesPerSec > 0 ? wav.actualDataBytes / bytesPerSec : 0;
    const pcmSlice = buf.subarray(wav.dataOffset, wav.dataOffset + Math.min(wav.actualDataBytes, wav.declaredDataBytes || wav.actualDataBytes));
    const rmsLevel = wav.bitsPerSample === 16 ? computePcm16Rms(pcmSlice) : 0.05;

    if (durationSec < 0.2) {
      return {
        valid: false,
        reasonCode: 'AUDIO_TRUNCATED',
        reasonMessage: `Duração insuficiente (${durationSec.toFixed(2)}s) para representar fala válida.`,
        durationSec,
        sizeBytes: stat.size,
        rmsLevel,
        sampleRate: wav.sampleRate,
      };
    }

    // Plausibility check against text length (at max ~5 words/sec even for very fast speech)
    const minExpectedSec = wordCount >= 30 ? Math.max(1.2, wordCount / 6.5) : 0.25;
    if (durationSec < minExpectedSec) {
      return {
        valid: false,
        reasonCode: 'AUDIO_TRUNCATED',
        reasonMessage: `Áudio possivelmente truncado: ${durationSec.toFixed(2)}s é curto demais para ${wordCount} palavras (esperado >= ${minExpectedSec.toFixed(1)}s).`,
        durationSec,
        sizeBytes: stat.size,
        rmsLevel,
        sampleRate: wav.sampleRate,
      };
    }

    if (rmsLevel < 0.0005) {
      return {
        valid: false,
        reasonCode: 'AUDIO_TRUNCATED',
        reasonMessage: 'Áudio recebido contém apenas silêncio absoluto (RMS ~ 0).',
        durationSec,
        sizeBytes: stat.size,
        rmsLevel,
        sampleRate: wav.sampleRate,
      };
    }

    return {
      valid: true,
      reasonCode: null,
      reasonMessage: null,
      durationSec,
      sizeBytes: stat.size,
      rmsLevel,
      sampleRate: wav.sampleRate,
    };
  }

  // Fallback for non-WAV formats (e.g., MP3/OGG from external TTS) via ffprobe
  try {
    const { stdout } = await runFfprobe([
      '-v',
      'error',
      '-show_entries',
      'format=duration:stream=sample_rate,codec_type',
      '-of',
      'json',
      filePath,
    ]);
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{ sample_rate?: string; codec_type?: string }>;
    };
    const audioStream = parsed.streams?.find((s) => s.codec_type === 'audio');
    const durationSec = Number(parsed.format?.duration ?? 0);
    const sampleRate = Number(audioStream?.sample_rate ?? 24000);

    if (!audioStream || !Number.isFinite(durationSec) || durationSec < 0.2) {
      return {
        valid: false,
        reasonCode: 'AUDIO_TRUNCATED',
        reasonMessage: 'Fluxo de áudio inválido ou duração insuficiente.',
        durationSec: 0,
        sizeBytes: stat.size,
        rmsLevel: 0,
        sampleRate: 0,
      };
    }

    return {
      valid: true,
      reasonCode: null,
      reasonMessage: null,
      durationSec,
      sizeBytes: stat.size,
      rmsLevel: 0.05,
      sampleRate,
    };
  } catch (err) {
    return {
      valid: false,
      reasonCode: 'AUDIO_TRUNCATED',
      reasonMessage: `Falha na validação ffprobe do segmento: ${(err as Error).message}`,
      durationSec: 0,
      sizeBytes: stat.size,
      rmsLevel: 0,
      sampleRate: 0,
    };
  }
}
