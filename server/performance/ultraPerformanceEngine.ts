import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../db.ts';
import { getMemoryTelemetrySnapshot } from '../memory/memoryMonitor.ts';

export type SpeedMode = 'max_speed' | 'balanced' | 'economic';

export type PipelineStageId =
  | 'import'
  | 'text_prep'
  | 'segmentation'
  | 'piper_synth'
  | 'wav_generation'
  | 'fragment_write'
  | 'ffmpeg_convert'
  | 'fragment_concat'
  | 'music_mix'
  | 'video_render'
  | 'finalization'
  | 'playback_ready';

export const PIPELINE_STAGE_LABELS: Record<PipelineStageId, string> = {
  import: '1. Importação do documento',
  text_prep: '2. Preparação e organização do texto',
  segmentation: '3. Divisão em segmentos',
  piper_synth: '4. Síntese de voz pelo Piper',
  wav_generation: '5. Produção dos arquivos WAV',
  fragment_write: '6. Gravação e validação dos fragmentos',
  ffmpeg_convert: '7. Conversão pelo FFmpeg',
  fragment_concat: '8. União dos fragmentos',
  music_mix: '9. Integração da música',
  video_render: '10. Produção do vídeo',
  finalization: '11. Finalização',
  playback_ready: '12. Disponibilização para reprodução/download',
};

export interface PipelineStageTiming {
  stage: PipelineStageId;
  label: string;
  totalMs: number;
  count: number;
  avgMs: number;
  sharePct: number;
}

export interface TargetEstimateEntry {
  hours: number;
  targetMinutes: number;
  idealMinutes: number;
  requiredMultiplierFor40m: number;
  requiredMultiplierFor20m: number;
  estimatedMinutesAtMeasuredRate: number | null;
  meets40mTarget: boolean | null;
  meets20mIdeal: boolean | null;
}

export interface HardwareAccelerationProbe {
  cpuModel: string;
  cpuCores: number;
  arch: string;
  platform: string;
  simdFlags: string[];
  hasAvx2: boolean;
  hasAvx512: boolean;
  hasAvxVnni: boolean;
  gpuAvailable: boolean;
  gpuName: string | null;
  gpuReason: string;
  onnxBackend: 'cuda_gpu' | 'cpu_avx512' | 'cpu_avx2' | 'cpu_generic';
  onnxBackendNote: string;
  totalRamBytes: number;
  freeRamBytes: number;
  recommendedFfmpegThreads: number;
}

export interface SpeedModeConfig {
  mode: SpeedMode;
  calibratedWorkerCount: number | null;
  calibratedAt: string | null;
  calibratedMultiplier: number | null;
  calibratedVoiceId: string | null;
  updatedAt: string;
}

export interface WorkerBenchmarkSample {
  workers: number;
  audioSec: number;
  wallMs: number;
  multiplier: number;
  est10hMin: number;
  est15hMin: number;
  est20hMin: number;
  workerRssMb: number;
  avgMsPerSegment: number;
}

export interface PiperBenchmarkReport {
  testedAt: string;
  voiceId: string;
  segmentCount: number;
  baselineOneShotMultiplier: number | null;
  samples: WorkerBenchmarkSample[];
  winnerWorkers: number;
  winnerMultiplier: number;
  speedupVsOneShot: number | null;
  hardwareNote: string;
}

const CONFIG_PATH = path.resolve(process.cwd(), 'data', 'config', 'performance.json');

let cachedSpeedConfig: SpeedModeConfig | null = null;
let cachedHardwareProbe: HardwareAccelerationProbe | null = null;
let lastBenchmarkReport: PiperBenchmarkReport | null = null;

// In-memory rolling stage timing aggregator across current server process
const stageTotals = new Map<PipelineStageId, { totalMs: number; count: number }>();

export function recordPipelineStageTiming(stage: PipelineStageId, durationMs: number): void {
  if (!Number.isFinite(durationMs) || durationMs < 0) return;
  const cur = stageTotals.get(stage) ?? { totalMs: 0, count: 0 };
  cur.totalMs += durationMs;
  cur.count += 1;
  stageTotals.set(stage, cur);
}

export function resetPipelineStageTimings(): void {
  stageTotals.clear();
}

export function buildPipelineBottleneckReport(): {
  stages: PipelineStageTiming[];
  totalMeasuredMs: number;
  primaryBottleneck: PipelineStageTiming | null;
} {
  const orderedIds = Object.keys(PIPELINE_STAGE_LABELS) as PipelineStageId[];
  let totalMeasuredMs = 0;
  for (const id of orderedIds) {
    totalMeasuredMs += stageTotals.get(id)?.totalMs ?? 0;
  }

  const stages: PipelineStageTiming[] = orderedIds.map((stage) => {
    const entry = stageTotals.get(stage) ?? { totalMs: 0, count: 0 };
    const totalMs = Math.round(entry.totalMs);
    const avgMs = entry.count > 0 ? Math.round(entry.totalMs / entry.count) : 0;
    const sharePct =
      totalMeasuredMs > 0 ? Number(((entry.totalMs / totalMeasuredMs) * 100).toFixed(1)) : 0;
    return {
      stage,
      label: PIPELINE_STAGE_LABELS[stage],
      totalMs,
      count: entry.count,
      avgMs,
      sharePct,
    };
  });

  const nonZero = stages.filter((s) => s.totalMs > 0);
  const primaryBottleneck =
    nonZero.length > 0 ? [...nonZero].sort((a, b) => b.totalMs - a.totalMs)[0] : null;

  return {
    stages,
    totalMeasuredMs: Math.round(totalMeasuredMs),
    primaryBottleneck,
  };
}

export function getLastBenchmarkReport(): PiperBenchmarkReport | null {
  return lastBenchmarkReport;
}

export function setLastBenchmarkReport(report: PiperBenchmarkReport): void {
  lastBenchmarkReport = report;
}

export function loadSpeedModeConfig(): SpeedModeConfig {
  if (cachedSpeedConfig) return cachedSpeedConfig;
  const fallback: SpeedModeConfig = {
    mode: 'max_speed',
    calibratedWorkerCount: null,
    calibratedAt: null,
    calibratedMultiplier: null,
    calibratedVoiceId: null,
    updatedAt: new Date().toISOString(),
  };
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as Partial<SpeedModeConfig>;
      const mode: SpeedMode =
        parsed.mode === 'balanced' || parsed.mode === 'economic' || parsed.mode === 'max_speed'
          ? parsed.mode
          : 'max_speed';
      cachedSpeedConfig = {
        mode,
        calibratedWorkerCount:
          typeof parsed.calibratedWorkerCount === 'number' && parsed.calibratedWorkerCount >= 1
            ? Math.min(8, Math.floor(parsed.calibratedWorkerCount))
            : null,
        calibratedAt: typeof parsed.calibratedAt === 'string' ? parsed.calibratedAt : null,
        calibratedMultiplier:
          typeof parsed.calibratedMultiplier === 'number' && parsed.calibratedMultiplier > 0
            ? parsed.calibratedMultiplier
            : null,
        calibratedVoiceId:
          typeof parsed.calibratedVoiceId === 'string' ? parsed.calibratedVoiceId : null,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : fallback.updatedAt,
      };
      return cachedSpeedConfig;
    }
  } catch {
    // ignore corrupt config and fall back safely
  }
  cachedSpeedConfig = fallback;
  return fallback;
}

export function saveSpeedModeConfig(partial: Partial<SpeedModeConfig>): SpeedModeConfig {
  const current = loadSpeedModeConfig();
  const next: SpeedModeConfig = {
    ...current,
    ...partial,
    updatedAt: new Date().toISOString(),
  };
  if (next.mode !== 'max_speed' && next.mode !== 'balanced' && next.mode !== 'economic') {
    next.mode = 'max_speed';
  }
  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    writeFileAtomic(CONFIG_PATH, JSON.stringify(next, null, 2));
  } catch {
    // Keep in-memory even if read-only fs
  }
  cachedSpeedConfig = next;
  return next;
}

/**
 * Reads real Linux process RSS bytes from `/proc/<pid>/status`.
 * Returns `null` honestly if unavailable (e.g., exited PID or non-Linux OS).
 */
export function readChildProcessRssBytes(pid?: number): number | null {
  if (!pid || !Number.isFinite(pid) || pid <= 0) return null;
  if (process.platform === 'linux') {
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const m = /VmRSS:\s+(\d+)\s+kB/i.exec(status);
      if (m) return Number(m[1]) * 1024;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Probes real CPU SIMD instructions, RAM, and GPU presence without fabricating
 * capabilities. Never enables GPU acceleration unless a real CUDA device responds.
 */
export function probeHardwareAcceleration(forceRefresh = false): HardwareAccelerationProbe {
  if (cachedHardwareProbe && !forceRefresh) {
    // Refresh dynamic free RAM without re-spawning nvidia-smi
    return {
      ...cachedHardwareProbe,
      freeRamBytes: os.freemem(),
      totalRamBytes: os.totalmem(),
    };
  }

  const cpus = os.cpus() || [];
  const cpuCores = Math.max(1, cpus.length);
  const cpuModel = cpus[0]?.model || 'CPU genérica';
  let simdFlags: string[] = [];

  if (process.platform === 'linux') {
    try {
      const cpuInfo = fs.readFileSync('/proc/cpuinfo', 'utf8');
      const flagLine = /^flags\s*:\s*(.+)$/im.exec(cpuInfo);
      if (flagLine) {
        const all = new Set(flagLine[1].trim().split(/\s+/));
        const interesting = [
          'sse4_2',
          'avx',
          'avx2',
          'fma',
          'f16c',
          'avx512f',
          'avx512_vnni',
          'avx512_bf16',
          'avx512_fp16',
          'avx_vnni',
        ];
        simdFlags = interesting.filter((f) => all.has(f));
      }
    } catch {
      // ignore
    }
  }

  const hasAvx2 = simdFlags.includes('avx2');
  const hasAvx512 = simdFlags.includes('avx512f');
  const hasAvxVnni = simdFlags.includes('avx512_vnni') || simdFlags.includes('avx_vnni');

  // Honest NVIDIA GPU check (never assume GPU exists)
  let gpuAvailable = false;
  let gpuName: string | null = null;
  let gpuReason = 'Nenhuma GPU compatível detectada (execução otimizada em CPU).';
  try {
    const out = execFileSync(
      'nvidia-smi',
      ['--query-gpu=name', '--format=csv,noheader'],
      { timeout: 1500, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    if (out) {
      gpuAvailable = true;
      gpuName = out.split(/\r?\n/)[0].trim();
      gpuReason = `GPU NVIDIA detectada: ${gpuName}.`;
    }
  } catch {
    gpuAvailable = false;
  }

  const onnxBackend: HardwareAccelerationProbe['onnxBackend'] = gpuAvailable
    ? 'cuda_gpu'
    : hasAvx512
      ? 'cpu_avx512'
      : hasAvx2
        ? 'cpu_avx2'
        : 'cpu_generic';

  const onnxBackendNote =
    onnxBackend === 'cuda_gpu'
      ? `GPU ${gpuName} detectada. O binário Piper padrão usa CPU; para CUDA/TensorRT é necessário build ONNX Runtime GPU.`
      : onnxBackend === 'cpu_avx512'
        ? `CPU com AVX-512${hasAvxVnni ? ' + VNNI' : ''} (${cpuCores} núcleos): melhor backend CPU ativo automaticamente no ONNX Runtime.`
        : onnxBackend === 'cpu_avx2'
          ? `CPU com AVX2 (${cpuCores} núcleos): aceleração vetorial CPU ativa no ONNX Runtime.`
          : `Execução CPU padrão (${cpuCores} núcleos).`;

  const totalRamBytes = os.totalmem();
  const freeRamBytes = os.freemem();
  const recommendedFfmpegThreads = Math.max(1, Math.min(cpuCores, cpuCores >= 4 ? cpuCores : 2));

  cachedHardwareProbe = {
    cpuModel,
    cpuCores,
    arch: process.arch,
    platform: process.platform,
    simdFlags,
    hasAvx2,
    hasAvx512,
    hasAvxVnni,
    gpuAvailable,
    gpuName,
    gpuReason,
    onnxBackend,
    onnxBackendNote,
    totalRamBytes,
    freeRamBytes,
    recommendedFfmpegThreads,
  };
  return cachedHardwareProbe;
}

/**
 * Pure adaptive concurrency calculator.
 * IMPORTANT: Measured benchmarks on 4-core AVX-512 CPUs showed that 1 warm
 * persistent Piper worker (~21x realtime) beats 2-4 workers (~14-18x) because
 * Piper's ONNX Runtime already multi-threads internally across CPU cores.
 * Larger machines (8+ cores & >= 8 GB RAM) or explicit auto-calibration can
 * scale up dynamically when RAM is healthy.
 */
export function computeRecommendedWorkerCount(input: {
  speedMode: SpeedMode;
  cpuCores: number;
  freeRamBytes: number;
  totalRamBytes: number;
  pressure: 'normal' | 'elevated' | 'critical';
  engineIsLocalPiper: boolean;
  calibratedWorkerCount?: number | null;
}): number {
  if (input.pressure === 'critical' || input.speedMode === 'economic') {
    return 1;
  }

  if (!input.engineIsLocalPiper) {
    // Cloud/HTTP engines remain conservative to avoid 429 storms
    return 1;
  }

  const freeMb = input.freeRamBytes / (1024 * 1024);
  const ramCap = Math.max(1, Math.floor((freeMb - 512) / 320));

  if (input.pressure === 'elevated') {
    return 1;
  }

  if (
    input.calibratedWorkerCount &&
    input.calibratedWorkerCount >= 1 &&
    input.speedMode === 'max_speed'
  ) {
    return Math.max(1, Math.min(input.calibratedWorkerCount, ramCap, 6));
  }

  if (input.speedMode === 'balanced') {
    return input.cpuCores >= 8 && ramCap >= 2 ? 2 : 1;
  }

  // max_speed default: Piper ORT saturates <= 6 cores efficiently with 1 persistent worker
  // and minimal RSS (~160 MB). Scale up only on larger multi-socket/8+ core hosts.
  if (input.cpuCores >= 16 && ramCap >= 4) return 4;
  if (input.cpuCores >= 12 && ramCap >= 3) return 3;
  if (input.cpuCores >= 8 && ramCap >= 2) return 2;
  return 1;
}

export function computeRecommendedFfmpegThreads(
  speedMode: SpeedMode,
  cpuCores: number,
  pressure: 'normal' | 'elevated' | 'critical'
): number {
  if (pressure === 'critical' || speedMode === 'economic') return 1;
  if (pressure === 'elevated' || speedMode === 'balanced') {
    return Math.max(1, Math.min(2, cpuCores));
  }
  return Math.max(1, Math.min(cpuCores, 8));
}

export function computeSpeedMetrics(input: {
  audioProducedSec: number;
  elapsedWallMs: number;
  segmentsProcessed: number;
  cacheHits: number;
  cacheMisses: number;
  estimatedTotalDurationSec?: number;
  pendingSegments?: number;
}): {
  multiplier: number;
  segmentsPerMin: number;
  avgMsPerSegment: number;
  audioProducedPerMinSec: number;
  cacheHitRatePct: number;
  etaSeconds: number | null;
} {
  const wallSec = Math.max(0.001, input.elapsedWallMs / 1000);
  const multiplier =
    input.audioProducedSec > 0 && input.elapsedWallMs >= 100
      ? Number((input.audioProducedSec / wallSec).toFixed(2))
      : 0;
  const elapsedMin = wallSec / 60;
  const segmentsPerMin =
    input.segmentsProcessed > 0 && input.elapsedWallMs >= 100
      ? Number((input.segmentsProcessed / elapsedMin).toFixed(2))
      : 0;
  const avgMsPerSegment =
    input.segmentsProcessed > 0 ? Math.round(input.elapsedWallMs / input.segmentsProcessed) : 0;
  const audioProducedPerMinSec =
    input.audioProducedSec > 0 && input.elapsedWallMs >= 100
      ? Number((input.audioProducedSec / elapsedMin).toFixed(1))
      : 0;
  const cacheTotal = input.cacheHits + input.cacheMisses;
  const cacheHitRatePct =
    cacheTotal > 0 ? Number(((input.cacheHits / cacheTotal) * 100).toFixed(1)) : 0;

  let etaSeconds: number | null = null;
  if (
    typeof input.estimatedTotalDurationSec === 'number' &&
    input.estimatedTotalDurationSec > input.audioProducedSec &&
    multiplier > 0
  ) {
    etaSeconds = Math.round(
      (input.estimatedTotalDurationSec - input.audioProducedSec) / multiplier
    );
  } else if (
    typeof input.pendingSegments === 'number' &&
    input.pendingSegments > 0 &&
    segmentsPerMin > 0
  ) {
    etaSeconds = Math.round((input.pendingSegments / segmentsPerMin) * 60);
  }

  return {
    multiplier,
    segmentsPerMin,
    avgMsPerSegment,
    audioProducedPerMinSec,
    cacheHitRatePct,
    etaSeconds,
  };
}

export function buildAudiobookTargetEstimates(
  measuredMultiplier: number | null
): TargetEstimateEntry[] {
  const durations = [1, 5, 10, 15, 20];
  return durations.map((hours) => {
    const minutes = hours * 60;
    const req40 = Number((minutes / 40).toFixed(1));
    const req20 = Number((minutes / 20).toFixed(1));
    const estMin =
      measuredMultiplier && measuredMultiplier > 0
        ? Number((minutes / measuredMultiplier).toFixed(1))
        : null;
    return {
      hours,
      targetMinutes: 40,
      idealMinutes: 20,
      requiredMultiplierFor40m: req40,
      requiredMultiplierFor20m: req20,
      estimatedMinutesAtMeasuredRate: estMin,
      meets40mTarget: estMin !== null ? estMin <= 40 : null,
      meets20mIdeal: estMin !== null ? estMin <= 20 : null,
    };
  });
}

export function canStreamCopyConcatSegments(
  probes: Array<{ codecName: string; sampleRate: number; channels: number; bitrate?: number }>,
  targetCodec: 'mp3' | 'wav' = 'mp3'
): boolean {
  if (probes.length === 0) return false;
  const first = probes[0];
  if (!first.codecName || first.codecName.toLowerCase() !== targetCodec) return false;
  if (!first.sampleRate || first.sampleRate < 8000 || !first.channels) return false;
  for (let i = 1; i < probes.length; i++) {
    const p = probes[i];
    if (p.codecName.toLowerCase() !== first.codecName.toLowerCase()) return false;
    if (p.sampleRate !== first.sampleRate) return false;
    if (p.channels !== first.channels) return false;
    // Allow minor bitrate variance for VBR MP3 only if both are MP3; WAV must match strictly
    if (targetCodec === 'wav' && p.bitrate && first.bitrate && p.bitrate !== first.bitrate) {
      return false;
    }
  }
  return true;
}

export function getEffectiveAdaptiveWorkerCount(engineIsLocalPiper = true): number {
  const cfg = loadSpeedModeConfig();
  const mem = probeHardwareAcceleration();
  const telemetry = getMemoryTelemetrySnapshot();
  return computeRecommendedWorkerCount({
    speedMode: cfg.mode,
    cpuCores: mem.cpuCores,
    freeRamBytes: telemetry.freeRamBytes,
    totalRamBytes: telemetry.totalRamBytes,
    pressure: telemetry.pressure,
    engineIsLocalPiper,
    calibratedWorkerCount: cfg.calibratedWorkerCount,
  });
}

export function getEffectiveFfmpegThreads(): number {
  const cfg = loadSpeedModeConfig();
  const hw = probeHardwareAcceleration();
  const telemetry = getMemoryTelemetrySnapshot();
  return computeRecommendedFfmpegThreads(cfg.mode, hw.cpuCores, telemetry.pressure);
}
