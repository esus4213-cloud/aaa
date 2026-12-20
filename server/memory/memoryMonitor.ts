import fs from 'node:fs';
import os from 'node:os';
import { getHardwareRuntimeProfile } from '../capacity/hardwareProfile.ts';
import { getActiveFfmpegChildCount } from '../media/ffmpegResolver.ts';
import type { MemoryTelemetrySnapshot } from '../types.ts';

function readLinuxSwapInfo(): { total: number; free: number } {
  try {
    if (fs.existsSync('/proc/meminfo')) {
      const text = fs.readFileSync('/proc/meminfo', 'utf8');
      const totalM = /SwapTotal:\s+(\d+)\s+kB/i.exec(text);
      const freeM = /SwapFree:\s+(\d+)\s+kB/i.exec(text);
      return {
        total: totalM ? Number(totalM[1]) * 1024 : 0,
        free: freeM ? Number(freeM[1]) * 1024 : 0,
      };
    }
  } catch {
    // Non-Linux or restricted /proc
  }
  return { total: 0, free: 0 };
}

export interface AdaptiveMemoryOptions {
  /** Optional override for tests simulating tight RAM without starving the host. */
  simulatedFreeRamBytes?: number;
  simulatedTotalRamBytes?: number;
  targetDir?: string;
}

/**
 * Returns real-time Node.js and OS memory telemetry, including RSS, heap,
 * external buffers, ArrayBuffers, system RAM/swap, active FFmpeg child processes,
 * and adaptive batch/concurrency recommendations for memory-safe processing.
 */
export function getMemoryTelemetrySnapshot(
  options?: AdaptiveMemoryOptions
): MemoryTelemetrySnapshot {
  const mem = process.memoryUsage();
  const profile = getHardwareRuntimeProfile(options?.targetDir);
  const swap = readLinuxSwapInfo();

  const totalRamBytes = options?.simulatedTotalRamBytes ?? os.totalmem();
  const freeRamBytes = Math.min(
    totalRamBytes,
    Math.max(0, options?.simulatedFreeRamBytes ?? os.freemem())
  );
  const usedRamBytes = Math.max(0, totalRamBytes - freeRamBytes);
  const usedRamPercent =
    totalRamBytes > 0 ? Number(((usedRamBytes / totalRamBytes) * 100).toFixed(1)) : 0;

  const freeMb = freeRamBytes / (1024 * 1024);
  const freeRatio = totalRamBytes > 0 ? freeRamBytes / totalRamBytes : 0.5;

  let pressure: MemoryTelemetrySnapshot['pressure'] = 'normal';
  if (freeMb < 320 || freeRatio < 0.08) {
    pressure = 'critical';
  } else if (freeMb < 768 || freeRatio < 0.16) {
    pressure = 'elevated';
  }

  const activeFfmpegChildren = getActiveFfmpegChildCount();
  const lowRamMode = pressure !== 'normal' || profile.mode === 'modesto';

  // Adaptive batching scales down cleanly when RAM is tight so 1,000+ fragments
  // never accumulate in memory.
  const recommendedBatchSize =
    pressure === 'critical'
      ? 4
      : pressure === 'elevated'
        ? 10
        : profile.mode === 'modesto'
          ? 16
          : profile.mode === 'alto_desempenho'
            ? 48
            : 28;

  const recommendedConcurrency =
    pressure === 'critical'
      ? 1
      : pressure === 'elevated'
        ? 1
        : profile.mode === 'alto_desempenho'
          ? 3
          : 2;

  const recommendedChunkBytes =
    pressure === 'critical'
      ? 128 * 1024
      : pressure === 'elevated'
        ? 256 * 1024
        : profile.wavChunkBytes;

  const backpressureDelayMs =
    pressure === 'critical' ? 250 : pressure === 'elevated' ? 80 : 0;

  const notes: string[] = [];
  if (pressure === 'critical') {
    notes.push(
      `Pressão crítica de RAM (${Math.round(freeMb)} MB livres). Lotes reduzidos automaticamente para ${recommendedBatchSize} arquivo(s) por vez e concorrência 1.`
    );
  } else if (pressure === 'elevated') {
    notes.push(
      `RAM livre moderada (${Math.round(freeMb)} MB livres). Processamento em modo econômico (lotes de ${recommendedBatchSize}).`
    );
  } else {
    notes.push(
      `Memória estável (${Math.round(freeMb)} MB livres). Processamento em streaming sem carregar audiolivros inteiros na RAM.`
    );
  }
  if (activeFfmpegChildren > 0) {
    notes.push(`${activeFfmpegChildren} processo(s) filho(s) FFmpeg/FFprobe em execução.`);
  }

  return {
    capturedAt: new Date().toISOString(),
    platform: process.platform,
    processRssBytes: mem.rss,
    processHeapUsedBytes: mem.heapUsed,
    processHeapTotalBytes: mem.heapTotal,
    processExternalBytes: mem.external,
    processArrayBuffersBytes: mem.arrayBuffers,
    totalRamBytes,
    freeRamBytes,
    usedRamBytes,
    usedRamPercent,
    swapTotalBytes: swap.total,
    swapFreeBytes: swap.free,
    pressure,
    hardwareMode: profile.mode,
    activeFfmpegChildren,
    recommendedBatchSize,
    recommendedConcurrency,
    recommendedChunkBytes,
    backpressureDelayMs,
    lowRamMode,
    notes,
  };
}

/**
 * Yields briefly to the event loop (and invokes optional GC if exposed) when
 * processing large fragment collections under memory pressure.
 */
export async function applyMemoryBackpressure(
  snapshot: MemoryTelemetrySnapshot
): Promise<void> {
  if (snapshot.pressure !== 'normal') {
    const maybeGc = (globalThis as { gc?: () => void }).gc;
    if (typeof maybeGc === 'function') {
      try {
        maybeGc();
      } catch {
        // ignore
      }
    }
  }
  if (snapshot.backpressureDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, snapshot.backpressureDelayMs));
  } else {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
