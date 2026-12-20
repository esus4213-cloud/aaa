import os from 'node:os';
import { getPlaybackCacheStats } from '../audio/playbackCache.ts';
import { getSegmentCacheStats } from '../audio/segmentCache.ts';
import { getHardwareRuntimeProfile } from '../capacity/hardwareProfile.ts';
import { db } from '../db.ts';
import { getStorageStatusReport } from '../storage/storageManager.ts';

db.exec(`
  CREATE TABLE IF NOT EXISTS engine_perf_stats (
    provider_id TEXT PRIMARY KEY,
    samples_count INTEGER NOT NULL DEFAULT 0,
    total_audio_sec REAL NOT NULL DEFAULT 0,
    total_synth_ms INTEGER NOT NULL DEFAULT 0,
    total_retries INTEGER NOT NULL DEFAULT 0,
    total_429_count INTEGER NOT NULL DEFAULT 0,
    total_429_wait_ms INTEGER NOT NULL DEFAULT 0,
    total_failures INTEGER NOT NULL DEFAULT 0,
    cache_hits INTEGER NOT NULL DEFAULT 0,
    cache_misses INTEGER NOT NULL DEFAULT 0,
    last_rtf REAL,
    best_rtf REAL,
    updated_at TEXT NOT NULL
  );
`);

export interface EnginePerformanceRecord {
  providerId: string;
  samplesCount: number;
  totalAudioSec: number;
  totalSynthMs: number;
  avgRealtimeFactor: number | null;
  lastRealtimeFactor: number | null;
  bestRealtimeFactor: number | null;
  totalRetries: number;
  total429Count: number;
  total429WaitMs: number;
  totalFailures: number;
  failureRatePct: number;
  cacheHits: number;
  cacheMisses: number;
  cacheHitRatePct: number;
  updatedAt: string;
}

export interface PlaybackPerfSample {
  jobId: string;
  indexLoadMs: number | null;
  firstAudioMs: number | null;
  lastSeekMs: number | null;
  totalDurationSec: number | null;
  recordedAt: string;
}

export interface PerformanceFeedbackItem {
  severity: 'info' | 'warn' | 'good';
  area: 'motor_tts' | 'http_429' | 'cache' | 'memoria' | 'disco' | 'reproducao';
  title: string;
  detail: string;
  recommendation: string;
}

export interface SystemPerformanceSnapshot {
  capturedAt: string;
  cpu: {
    cores: number;
    processPercent: number | null;
    loadAvg1m: number | null;
  };
  memory: {
    processRssBytes: number;
    processHeapUsedBytes: number;
    freeRamBytes: number;
    totalRamBytes: number;
    pressure: string;
  };
  storage: {
    activeRoot: string;
    freeDiskBytes: number;
    totalDiskBytes: number;
    strategy: string;
  };
  hardwareMode: string;
  maxConcurrentJobs: number;
  mp3BatchSize: number;
  segmentCache: ReturnType<typeof getSegmentCacheStats>;
  playbackCache: ReturnType<typeof getPlaybackCacheStats>;
  engines: EnginePerformanceRecord[];
  lastPlayback: PlaybackPerfSample | null;
  feedback: PerformanceFeedbackItem[];
}

// Track real process CPU delta honestly over elapsed wall time
let lastCpuUsage = process.cpuUsage();
let lastCpuAtMs = Date.now();
let lastPlaybackSample: PlaybackPerfSample | null = null;

function sampleProcessCpuPercent(): number | null {
  const now = Date.now();
  const elapsedMs = now - lastCpuAtMs;
  if (elapsedMs < 200) {
    return null;
  }
  const diff = process.cpuUsage(lastCpuUsage);
  lastCpuUsage = process.cpuUsage();
  lastCpuAtMs = now;
  const totalCpuMs = (diff.user + diff.system) / 1000;
  const cores = Math.max(1, os.cpus()?.length || 1);
  const pct = (totalCpuMs / (elapsedMs * cores)) * 100;
  return Math.max(0, Math.min(100, Number(pct.toFixed(1))));
}

export function recordEngineSegmentMetric(params: {
  providerId: string;
  audioSec: number;
  synthMs: number;
  cacheHit: boolean;
  retries?: number;
  rateLimit429?: number;
  rateLimitWaitMs?: number;
  failed?: boolean;
}): void {
  if (!params.providerId) return;
  try {
    const now = new Date().toISOString();
    const audioSec = Math.max(0, Number(params.audioSec) || 0);
    const synthMs = Math.max(0, Math.round(Number(params.synthMs) || 0));
    const segRtf = !params.failed && !params.cacheHit && synthMs >= 20 && audioSec > 0
      ? Number((audioSec / (synthMs / 1000)).toFixed(2))
      : null;

    const existing = db
      .prepare('SELECT best_rtf FROM engine_perf_stats WHERE provider_id = ?')
      .get(params.providerId) as { best_rtf: number | null } | undefined;

    const nextBest =
      segRtf !== null
        ? existing?.best_rtf != null
          ? Math.max(existing.best_rtf, segRtf)
          : segRtf
        : existing?.best_rtf ?? null;

    db.prepare(`
      INSERT INTO engine_perf_stats (
        provider_id, samples_count, total_audio_sec, total_synth_ms,
        total_retries, total_429_count, total_429_wait_ms, total_failures,
        cache_hits, cache_misses, last_rtf, best_rtf, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider_id) DO UPDATE SET
        samples_count = samples_count + excluded.samples_count,
        total_audio_sec = total_audio_sec + excluded.total_audio_sec,
        total_synth_ms = total_synth_ms + excluded.total_synth_ms,
        total_retries = total_retries + excluded.total_retries,
        total_429_count = total_429_count + excluded.total_429_count,
        total_429_wait_ms = total_429_wait_ms + excluded.total_429_wait_ms,
        total_failures = total_failures + excluded.total_failures,
        cache_hits = cache_hits + excluded.cache_hits,
        cache_misses = cache_misses + excluded.cache_misses,
        last_rtf = COALESCE(excluded.last_rtf, engine_perf_stats.last_rtf),
        best_rtf = COALESCE(excluded.best_rtf, engine_perf_stats.best_rtf),
        updated_at = excluded.updated_at
    `).run(
      params.providerId,
      params.failed ? 0 : 1,
      params.cacheHit ? 0 : audioSec,
      params.cacheHit ? 0 : synthMs,
      Math.max(0, Math.round(params.retries ?? 0)),
      Math.max(0, Math.round(params.rateLimit429 ?? 0)),
      Math.max(0, Math.round(params.rateLimitWaitMs ?? 0)),
      params.failed ? 1 : 0,
      params.cacheHit ? 1 : 0,
      params.cacheHit ? 0 : 1,
      segRtf,
      nextBest,
      now
    );
  } catch {
    // Telemetry must never interrupt synthesis
  }
}

export function recordPlaybackPerformanceSample(params: {
  jobId: string;
  indexLoadMs?: number | null;
  firstAudioMs?: number | null;
  lastSeekMs?: number | null;
  totalDurationSec?: number | null;
}): PlaybackPerfSample {
  lastPlaybackSample = {
    jobId: String(params.jobId || ''),
    indexLoadMs:
      typeof params.indexLoadMs === 'number' && Number.isFinite(params.indexLoadMs)
        ? Math.max(0, Math.round(params.indexLoadMs))
        : lastPlaybackSample?.indexLoadMs ?? null,
    firstAudioMs:
      typeof params.firstAudioMs === 'number' && Number.isFinite(params.firstAudioMs)
        ? Math.max(0, Math.round(params.firstAudioMs))
        : lastPlaybackSample?.firstAudioMs ?? null,
    lastSeekMs:
      typeof params.lastSeekMs === 'number' && Number.isFinite(params.lastSeekMs)
        ? Math.max(0, Math.round(params.lastSeekMs))
        : lastPlaybackSample?.lastSeekMs ?? null,
    totalDurationSec:
      typeof params.totalDurationSec === 'number' && Number.isFinite(params.totalDurationSec)
        ? Math.max(0, Number(params.totalDurationSec.toFixed(1)))
        : lastPlaybackSample?.totalDurationSec ?? null,
    recordedAt: new Date().toISOString(),
  };
  return lastPlaybackSample;
}

export function listEnginePerformanceStats(): EnginePerformanceRecord[] {
  try {
    const rows = db
      .prepare('SELECT * FROM engine_perf_stats ORDER BY samples_count DESC, updated_at DESC')
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const samplesCount = Number(r.samples_count ?? 0);
      const totalAudioSec = Number(r.total_audio_sec ?? 0);
      const totalSynthMs = Number(r.total_synth_ms ?? 0);
      const totalFailures = Number(r.total_failures ?? 0);
      const cacheHits = Number(r.cache_hits ?? 0);
      const cacheMisses = Number(r.cache_misses ?? 0);
      const denomAttempts = samplesCount + totalFailures;
      const denomCache = cacheHits + cacheMisses;

      return {
        providerId: String(r.provider_id),
        samplesCount,
        totalAudioSec: Number(totalAudioSec.toFixed(1)),
        totalSynthMs,
        avgRealtimeFactor:
          totalSynthMs > 0 && totalAudioSec > 0
            ? Number((totalAudioSec / (totalSynthMs / 1000)).toFixed(2))
            : null,
        lastRealtimeFactor: r.last_rtf != null ? Number(r.last_rtf) : null,
        bestRealtimeFactor: r.best_rtf != null ? Number(r.best_rtf) : null,
        totalRetries: Number(r.total_retries ?? 0),
        total429Count: Number(r.total_429_count ?? 0),
        total429WaitMs: Number(r.total_429_wait_ms ?? 0),
        totalFailures,
        failureRatePct: denomAttempts > 0 ? Number(((totalFailures / denomAttempts) * 100).toFixed(1)) : 0,
        cacheHits,
        cacheMisses,
        cacheHitRatePct: denomCache > 0 ? Number(((cacheHits / denomCache) * 100).toFixed(1)) : 0,
        updatedAt: String(r.updated_at || ''),
      };
    });
  } catch {
    return [];
  }
}

export function getSystemPerformanceSnapshot(): SystemPerformanceSnapshot {
  const storage = getStorageStatusReport({ skipProbe: true });
  const hw = getHardwareRuntimeProfile(storage.activeRoot);
  const segCache = getSegmentCacheStats();
  const playCache = getPlaybackCacheStats();
  const engines = listEnginePerformanceStats();
  const load = os.loadavg();
  const feedback: PerformanceFeedbackItem[] = [];

  if (hw.memoryPressure !== 'normal') {
    feedback.push({
      severity: 'warn',
      area: 'memoria',
      title: `Pressão de memória ${hw.memoryPressure === 'critical' ? 'crítica' : 'elevada'}`,
      detail: `${Math.round(hw.freeRamBytes / 1024 ** 2)} MB livres de ${(hw.totalRamBytes / 1024 ** 3).toFixed(1)} GB.`,
      recommendation: 'O modo econômico reduz automaticamente lotes MP3 e cache de reprodução para evitar travamentos.',
    });
  }

  if (storage.activeFreeBytes > 0 && storage.activeFreeBytes < 2 * 1024 ** 3) {
    feedback.push({
      severity: 'warn',
      area: 'disco',
      title: 'Pouco espaço livre no armazenamento ativo',
      detail: `${(storage.activeFreeBytes / 1024 ** 3).toFixed(2)} GB livres em ${storage.activeRoot}.`,
      recommendation: 'Mantenha a limpeza automática de segmentos já gravados ativa ou selecione outro volume em Configurações.',
    });
  }

  const total429 = engines.reduce((acc, e) => acc + e.total429Count, 0);
  if (total429 > 0) {
    const worst = [...engines].sort((a, b) => b.total429Count - a.total429Count)[0];
    feedback.push({
      severity: total429 >= 5 ? 'warn' : 'info',
      area: 'http_429',
      title: `${total429} ocorrência(s) de limite HTTP 429 registrada(s)`,
      detail: `Provedor mais afetado: ${worst.providerId} (${Math.round(worst.total429WaitMs / 1000)}s de espera acumulada).`,
      recommendation: 'O sistema respeita Retry-After e preserva checkpoints automaticamente. Para obras de 20h–80h sem limite de cota, prefira motor local (Piper TTS).',
    });
  }

  const fastest = engines
    .filter((e) => e.avgRealtimeFactor != null && e.samplesCount >= 1)
    .sort((a, b) => (b.avgRealtimeFactor ?? 0) - (a.avgRealtimeFactor ?? 0))[0];
  if (fastest && fastest.avgRealtimeFactor != null) {
    feedback.push({
      severity: fastest.avgRealtimeFactor >= 10 ? 'good' : 'info',
      area: 'motor_tts',
      title: `Motor mais rápido medido: ${fastest.providerId} (${fastest.avgRealtimeFactor}x tempo real)`,
      detail: `${fastest.samplesCount} seg. medidos · ${fastest.totalAudioSec.toFixed(1)}s de áudio · taxa de falha ${fastest.failureRatePct}%.`,
      recommendation:
        fastest.avgRealtimeFactor < 10
          ? 'Em 20h–80h, concluir em menos de 1h exige motor >= 20x–80x tempo real (ou mais núcleos/GPU no servidor).'
          : 'Velocidade acima de 10x tempo real favorece produções extensas com menor tempo total.',
    });
  }

  const playDenom = playCache.hits + playCache.misses;
  if (playDenom >= 4) {
    const hitRate = Math.round((playCache.hits / playDenom) * 100);
    feedback.push({
      severity: hitRate >= 50 ? 'good' : 'info',
      area: 'cache',
      title: `Cache de reprodução com ${hitRate}% de acerto`,
      detail: `${playCache.hits} acerto(s) / ${playCache.misses} leitura(s) de disco (${Math.round(playCache.usedBytes / 1024 ** 2)} MB em uso).`,
      recommendation:
        hitRate >= 50
          ? 'Reprodução e navegação entre trechos estão aproveitando bem o cache em RAM.'
          : 'Leituras sequenciais frias estão indo direto do disco em streaming leve.',
    });
  }

  if (lastPlaybackSample?.firstAudioMs != null) {
    feedback.push({
      severity: lastPlaybackSample.firstAudioMs <= 1200 ? 'good' : 'info',
      area: 'reproducao',
      title: `Início real de reprodução: ${lastPlaybackSample.firstAudioMs} ms`,
      detail: `Índice: ${lastPlaybackSample.indexLoadMs ?? '—'} ms · último salto: ${lastPlaybackSample.lastSeekMs ?? '—'} ms.`,
      recommendation:
        lastPlaybackSample.firstAudioMs <= 1200
          ? 'Abertura progressiva sem carregar o arquivo inteiro na memória.'
          : 'Considere manter os segmentos indexados para acelerar a abertura inicial.',
    });
  }

  return {
    capturedAt: new Date().toISOString(),
    cpu: {
      cores: hw.cpuCores,
      processPercent: sampleProcessCpuPercent(),
      loadAvg1m: Array.isArray(load) && Number.isFinite(load[0]) ? Number(load[0].toFixed(2)) : null,
    },
    memory: {
      processRssBytes: hw.processRssBytes,
      processHeapUsedBytes: hw.processHeapUsedBytes,
      freeRamBytes: hw.freeRamBytes,
      totalRamBytes: hw.totalRamBytes,
      pressure: hw.memoryPressure,
    },
    storage: {
      activeRoot: storage.activeRoot,
      freeDiskBytes: storage.activeFreeBytes,
      totalDiskBytes: storage.activeTotalBytes,
      strategy: storage.strategy,
    },
    hardwareMode: hw.mode,
    maxConcurrentJobs: hw.maxConcurrentJobs,
    mp3BatchSize: hw.mp3BatchSize,
    segmentCache: segCache,
    playbackCache: playCache,
    engines,
    lastPlayback: lastPlaybackSample,
    feedback,
  };
}
