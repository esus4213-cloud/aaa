import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runFfmpeg } from '../media/ffmpegResolver.ts';

export type StudioVocalPresetId =
  | 'natural'
  | 'standard'
  | 'audiobook_clean'
  | 'warm_studio'
  | 'crisp_broadcast'
  | 'intimista'
  | 'cinematografico'
  | 'claro_documental';

export interface StudioVocalPresetSpec {
  id: StudioVocalPresetId;
  label: string;
  description: string;
  recommendedGenres: string[];
  targetRmsDb: number;
  highpassHz: number;
  lowpassHz: number | null;
  denoiseFloorDb: number | null;
  mudCutDb: number;
  warmthDb: number;
  presenceDb: number;
  deesserIntensity: number | null;
  compressor: {
    thresholdDb: number;
    ratio: number;
    attackMs: number;
    releaseMs: number;
    makeupLinear: number;
  } | null;
  limiterLimit: number;
}

export interface WavAcousticMetrics {
  sampleRate: number;
  channels: number;
  durationSec: number;
  rmsLinear: number;
  rmsDb: number;
  peakLinear: number;
  peakDb: number;
  crestFactorDb: number;
  clipCount: number;
  silenceRatio: number;
}

export interface StudioVocalChainResult {
  wavBuffer: Buffer;
  appliedPreset: StudioVocalPresetId;
  filtersApplied: string[];
  fallbackUsed: boolean;
  before: WavAcousticMetrics;
  after: WavAcousticMetrics;
}

export const STUDIO_VOCAL_PRESETS: StudioVocalPresetSpec[] = [
  {
    id: 'natural',
    label: 'Natural (Original)',
    description: 'Mantém a identidade bruta do motor com filtro subsônico leve e limitador transparente.',
    recommendedGenres: ['Geral', 'Preservação Fiel'],
    targetRmsDb: -18.0,
    highpassHz: 65,
    lowpassHz: null,
    denoiseFloorDb: null,
    mudCutDb: 0,
    warmthDb: 0,
    presenceDb: 0,
    deesserIntensity: null,
    compressor: null,
    limiterLimit: 0.9,
  },
  {
    id: 'audiobook_clean',
    label: 'Audiolivro Limpo (Padrão)',
    description: 'Cadeia equilibrada de estúdio: remove ruído subsônico e lama nos médios, presença suave, de-esser discreto e dinâmica controlada.',
    recommendedGenres: ['Ficção Literária', 'Não Ficção', 'Geral'],
    targetRmsDb: -17.5,
    highpassHz: 70,
    lowpassHz: 10800,
    denoiseFloorDb: -34,
    mudCutDb: -1.3,
    warmthDb: 0.6,
    presenceDb: 1.3,
    deesserIntensity: 0.22,
    compressor: { thresholdDb: -21, ratio: 2.0, attackMs: 14, releaseMs: 150, makeupLinear: 1.3 },
    limiterLimit: 0.9,
  },
  {
    id: 'warm_studio',
    label: 'Estúdio Acolhedor',
    description: 'Graves redondos e agudos sedosos para longas sessões confortáveis de audição sem fadiga.',
    recommendedGenres: ['Romance', 'Drama', 'Contemplativo', 'Fantasia'],
    targetRmsDb: -17.8,
    highpassHz: 65,
    lowpassHz: 9800,
    denoiseFloorDb: -35,
    mudCutDb: -1.0,
    warmthDb: 1.4,
    presenceDb: 0.8,
    deesserIntensity: 0.28,
    compressor: { thresholdDb: -20, ratio: 1.8, attackMs: 18, releaseMs: 180, makeupLinear: 1.25 },
    limiterLimit: 0.89,
  },
  {
    id: 'crisp_broadcast',
    label: 'Presença Vocal Nítida',
    description: 'Articulação cristalina nos médios-altos e compressão moderada estilo estúdio de dublagem.',
    recommendedGenres: ['Aventura', 'Suspense', 'Ação', 'Documentário'],
    targetRmsDb: -17.0,
    highpassHz: 75,
    lowpassHz: 11200,
    denoiseFloorDb: -33,
    mudCutDb: -1.8,
    warmthDb: 0.4,
    presenceDb: 1.9,
    deesserIntensity: 0.26,
    compressor: { thresholdDb: -22, ratio: 2.5, attackMs: 10, releaseMs: 120, makeupLinear: 1.4 },
    limiterLimit: 0.91,
  },
  {
    id: 'intimista',
    label: 'Intimista / Confessional',
    description: 'Colocação vocal próxima e delicada, preservando nuances sutis e respirações naturais.',
    recommendedGenres: ['Romance', 'Melancolia', 'Memórias', 'Poesia'],
    targetRmsDb: -18.2,
    highpassHz: 62,
    lowpassHz: 9500,
    denoiseFloorDb: -36,
    mudCutDb: -0.9,
    warmthDb: 1.2,
    presenceDb: 0.7,
    deesserIntensity: 0.24,
    compressor: { thresholdDb: -19, ratio: 1.7, attackMs: 20, releaseMs: 200, makeupLinear: 1.2 },
    limiterLimit: 0.88,
  },
  {
    id: 'cinematografico',
    label: 'Cinematográfico (Dublagem)',
    description: 'Corpo controlado, dicção firme e consistência dinâmica para terror, épicos e horror cósmico.',
    recommendedGenres: ['Terror', 'Horror Cósmico', 'Fantasia Épica', 'Suspense'],
    targetRmsDb: -17.2,
    highpassHz: 68,
    lowpassHz: 10600,
    denoiseFloorDb: -33,
    mudCutDb: -1.5,
    warmthDb: 1.1,
    presenceDb: 1.7,
    deesserIntensity: 0.24,
    compressor: { thresholdDb: -22, ratio: 2.4, attackMs: 12, releaseMs: 145, makeupLinear: 1.38 },
    limiterLimit: 0.9,
  },
  {
    id: 'claro_documental',
    label: 'Claro / Documental & Ficção Científica',
    description: 'Máxima inteligibilidade para termos técnicos, nomes complexos e longas exposições.',
    recommendedGenres: ['Ficção Científica', 'Histórico', 'Documental', 'Ensaios'],
    targetRmsDb: -17.4,
    highpassHz: 78,
    lowpassHz: 11500,
    denoiseFloorDb: -34,
    mudCutDb: -1.9,
    warmthDb: 0.0,
    presenceDb: 1.8,
    deesserIntensity: 0.25,
    compressor: { thresholdDb: -21, ratio: 2.2, attackMs: 12, releaseMs: 130, makeupLinear: 1.35 },
    limiterLimit: 0.9,
  },
];

export function resolveStudioVocalPreset(presetId?: string | null): StudioVocalPresetSpec {
  const norm = String(presetId || 'natural').trim().toLowerCase();
  if (norm === 'standard' || norm === 'default') {
    return STUDIO_VOCAL_PRESETS[0];
  }
  return (
    STUDIO_VOCAL_PRESETS.find((p) => p.id === norm) ??
    STUDIO_VOCAL_PRESETS.find((p) => p.id === 'audiobook_clean')!
  );
}

function getTmpStudioDir(): string {
  const dir = path.resolve(process.cwd(), 'data', 'direction_tmp');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function dbFromLinear(v: number): number {
  if (v <= 1e-7) return -120;
  return Number((20 * Math.log10(v)).toFixed(2));
}

/**
 * Measures real acoustic metrics from a PCM16 RIFF WAV buffer without loading external binaries.
 */
export function measureWavAcoustics(wavBuf: Buffer): WavAcousticMetrics {
  const empty: WavAcousticMetrics = {
    sampleRate: 0,
    channels: 0,
    durationSec: 0,
    rmsLinear: 0,
    rmsDb: -120,
    peakLinear: 0,
    peakDb: -120,
    crestFactorDb: 0,
    clipCount: 0,
    silenceRatio: 1,
  };
  if (wavBuf.length < 44 || wavBuf.subarray(0, 4).toString('ascii') !== 'RIFF') {
    return empty;
  }
  const channels = wavBuf.readUInt16LE(22) || 1;
  const sampleRate = wavBuf.readUInt32LE(24) || 16000;
  const bitsPerSample = wavBuf.readUInt16LE(34) || 16;
  if (bitsPerSample !== 16) return empty;

  let offset = 12;
  let dataStart = -1;
  let dataLen = 0;
  while (offset + 8 <= wavBuf.length) {
    const id = wavBuf.subarray(offset, offset + 4).toString('ascii');
    const size = wavBuf.readUInt32LE(offset + 4);
    if (id === 'data') {
      dataStart = offset + 8;
      dataLen = Math.min(size, wavBuf.length - dataStart);
      break;
    }
    const next = offset + 8 + size + (size % 2);
    if (next <= offset) break;
    offset = next;
  }
  if (dataStart < 0 || dataLen < 2) return empty;

  const totalSamples = Math.floor(dataLen / 2);
  let sumSq = 0;
  let peakRaw = 0;
  let clipCount = 0;
  let silentSamples = 0;

  for (let i = 0; i < totalSamples; i++) {
    const raw = wavBuf.readInt16LE(dataStart + i * 2);
    const absRaw = Math.abs(raw);
    if (absRaw > peakRaw) peakRaw = absRaw;
    if (absRaw >= 32758) clipCount++;
    if (absRaw < 180) silentSamples++;
    const norm = raw / 32768;
    sumSq += norm * norm;
  }

  const rmsLinear = Math.sqrt(sumSq / Math.max(1, totalSamples));
  const peakLinear = peakRaw / 32768;
  const rmsDb = dbFromLinear(rmsLinear);
  const peakDb = dbFromLinear(peakLinear);
  const crestFactorDb = peakLinear > 1e-7 && rmsLinear > 1e-7 ? Number((peakDb - rmsDb).toFixed(2)) : 0;
  const durationSec = Number((totalSamples / (sampleRate * channels)).toFixed(3));
  const silenceRatio = Number((silentSamples / Math.max(1, totalSamples)).toFixed(3));

  return {
    sampleRate,
    channels,
    durationSec,
    rmsLinear: Number(rmsLinear.toFixed(5)),
    rmsDb,
    peakLinear: Number(peakLinear.toFixed(5)),
    peakDb,
    crestFactorDb,
    clipCount,
    silenceRatio,
  };
}

/**
 * Builds a deterministic, transparent FFmpeg 4.4+ studio vocal filter graph.
 * Zero artificial reverb, zero metallic pitch shifting, zero aggressive distortion.
 */
export function buildStudioVocalFilterGraph(
  spec: StudioVocalPresetSpec,
  sampleRate: number,
  options?: { enableLimiter?: boolean }
): string[] {
  const filters: string[] = [];

  // 1. Sub-bass rumble & DC removal
  filters.push(`highpass=f=${spec.highpassHz}`);

  // 2. Subtle click/pop removal for edited segment seams
  if (spec.id !== 'natural' && spec.id !== 'standard') {
    filters.push('adeclick=window=45:overlap=75');
  }

  // 3. Gentle FFT noise floor cleanup (never muffles voice)
  if (spec.denoiseFloorDb !== null) {
    filters.push(`afftdn=nf=${spec.denoiseFloorDb}:tn=1`);
  }

  // 4. Tonal placement EQ: mud cut, natural chest warmth, clear speech presence
  if (Math.abs(spec.mudCutDb) >= 0.1) {
    filters.push(`equalizer=f=250:t=q:w=1.4:g=${spec.mudCutDb.toFixed(1)}`);
  }
  if (Math.abs(spec.warmthDb) >= 0.1) {
    filters.push(`equalizer=f=150:t=q:w=1.1:g=${spec.warmthDb.toFixed(1)}`);
  }
  if (Math.abs(spec.presenceDb) >= 0.1) {
    filters.push(`equalizer=f=3100:t=q:w=1.2:g=${spec.presenceDb.toFixed(1)}`);
  }

  // 5. High-frequency roll-off respects Nyquist safely (important for 16 kHz Piper voices!)
  const nyquist = Math.floor((sampleRate || 16000) / 2);
  if (spec.lowpassHz !== null && spec.lowpassHz < nyquist - 400) {
    filters.push(`lowpass=f=${spec.lowpassHz}`);
  }

  // 6. Soft de-esser (only active when Nyquist supports sibilance band cleanly)
  if (spec.deesserIntensity !== null && nyquist >= 7500) {
    filters.push(`deesser=i=${spec.deesserIntensity.toFixed(2)}:m=0.5:f=0.5`);
  }

  // 7. Gentle studio compression for natural, even vocal placement
  if (spec.compressor) {
    const c = spec.compressor;
    filters.push(
      `acompressor=threshold=${c.thresholdDb}dB:ratio=${c.ratio}:attack=${c.attackMs}:release=${c.releaseMs}:makeup=${c.makeupLinear}:knee=4`
    );
  }

  // 8. Transparent lookahead peak limiter (prevents clipping without squashing dynamics)
  if (options?.enableLimiter !== false) {
    filters.push(`alimiter=limit=${spec.limiterLimit}:attack=4:release=45:level=disabled`);
  }

  return filters;
}

/**
 * Applies the selected studio vocal placement chain to a WAV buffer safely via FFmpeg.
 * Preserves exact sample rate, mono channel layout, and original duration.
 */
export async function applyStudioVocalChain(params: {
  inputWavBuf: Buffer;
  presetId?: string | null;
  sampleRate?: number;
  enableLimiter?: boolean;
}): Promise<StudioVocalChainResult> {
  const before = measureWavAcoustics(params.inputWavBuf);
  const spec = resolveStudioVocalPreset(params.presetId);
  const effectiveSr = params.sampleRate || before.sampleRate || 16000;
  const filtersApplied = buildStudioVocalFilterGraph(spec, effectiveSr, {
    enableLimiter: params.enableLimiter,
  });

  if (filtersApplied.length === 0 || before.durationSec <= 0.04) {
    return {
      wavBuffer: params.inputWavBuf,
      appliedPreset: spec.id,
      filtersApplied: [],
      fallbackUsed: false,
      before,
      after: before,
    };
  }

  const tmpDir = getTmpStudioDir();
  const id = crypto.randomUUID().slice(0, 10);
  const inPath = path.join(tmpDir, `svc_in_${id}.wav`);
  const outPath = path.join(tmpDir, `svc_out_${id}.wav`);

  try {
    fs.writeFileSync(inPath, params.inputWavBuf);
    await runFfmpeg([
      '-y',
      '-v',
      'error',
      '-i',
      inPath,
      '-af',
      filtersApplied.join(','),
      '-ar',
      String(effectiveSr),
      '-ac',
      '1',
      '-c:a',
      'pcm_s16le',
      outPath,
    ]);
    const processed = fs.readFileSync(outPath);
    const after = measureWavAcoustics(processed);
    // Sanity guard: never return corrupted or drastically shortened output
    if (
      after.durationSec < Math.max(0.05, before.durationSec * 0.9) ||
      (before.rmsLinear > 0.004 && after.rmsLinear < 0.001)
    ) {
      return {
        wavBuffer: params.inputWavBuf,
        appliedPreset: spec.id,
        filtersApplied,
        fallbackUsed: true,
        before,
        after: before,
      };
    }

    return {
      wavBuffer: processed,
      appliedPreset: spec.id,
      filtersApplied,
      fallbackUsed: false,
      before,
      after,
    };
  } catch {
    return {
      wavBuffer: params.inputWavBuf,
      appliedPreset: spec.id,
      filtersApplied,
      fallbackUsed: true,
      before,
      after: before,
    };
  } finally {
    try {
      if (fs.existsSync(inPath)) fs.unlinkSync(inPath);
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    } catch {
      // ignore
    }
  }
}
