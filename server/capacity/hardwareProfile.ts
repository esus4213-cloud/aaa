import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type HardwareMode = 'modesto' | 'equilibrado' | 'alto_desempenho';
export type MemoryPressure = 'normal' | 'elevated' | 'critical';

export interface HardwareRuntimeProfile {
  mode: HardwareMode;
  cpuCores: number;
  totalRamBytes: number;
  freeRamBytes: number;
  swapBytes: number;
  processRssBytes: number;
  processHeapUsedBytes: number;
  processHeapTotalBytes: number;
  freeDiskBytes: number;
  totalDiskBytes: number;
  memoryPressure: MemoryPressure;
  maxConcurrentJobs: number;
  mp3BatchSize: number;
  wavChunkBytes: number;
  checkpointEverySegments: number;
  recommendedTargetSegmentChars: number;
  recommendedMaxSegmentChars: number;
  backpressureDelayMs: number;
  summary: string;
}

function readSwapTotalBytes(): number {
  try {
    if (fs.existsSync('/proc/meminfo')) {
      const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
      const m = /SwapTotal:\s+(\d+)\s+kB/i.exec(meminfo);
      if (m) return Number(m[1]) * 1024;
    }
  } catch {
    // ignore on non-Linux hosts
  }
  return 0;
}

export function probeDiskSpace(targetDir?: string): {
  freeDiskBytes: number;
  totalDiskBytes: number;
} {
  const probeDir = targetDir || path.resolve(process.cwd(), 'data');
  try {
    fs.mkdirSync(probeDir, { recursive: true });
    const stats = fs.statfsSync(probeDir);
    return {
      freeDiskBytes: Number(stats.bavail) * Number(stats.bsize),
      totalDiskBytes: Number(stats.blocks) * Number(stats.bsize),
    };
  } catch {
    return { freeDiskBytes: 0, totalDiskBytes: 0 };
  }
}

export function getDirectorySizeBytes(dirPath: string, maxEntries = 25_000): number {
  if (!dirPath || !fs.existsSync(dirPath)) return 0;
  let total = 0;
  let visited = 0;
  const stack = [dirPath];
  while (stack.length > 0 && visited < maxEntries) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (visited >= maxEntries) break;
      visited++;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // ignore race
        }
      }
    }
  }
  return total;
}

/**
 * Computes an adaptive hardware profile so modest computers stay stable
 * while stronger hosts gain higher throughput without unbounded memory use.
 */
export function getHardwareRuntimeProfile(targetDir?: string): HardwareRuntimeProfile {
  const totalRamBytes = os.totalmem();
  const freeRamBytes = os.freemem();
  const swapBytes = readSwapTotalBytes();
  const cpuCores = Math.max(1, os.cpus()?.length || 1);
  const mem = process.memoryUsage();
  const { freeDiskBytes, totalDiskBytes } = probeDiskSpace(targetDir);

  const freeRatio = totalRamBytes > 0 ? freeRamBytes / totalRamBytes : 0.5;
  const freeMb = freeRamBytes / (1024 * 1024);

  let memoryPressure: MemoryPressure = 'normal';
  if (freeMb < 320 || freeRatio < 0.08) {
    memoryPressure = 'critical';
  } else if (freeMb < 768 || freeRatio < 0.16) {
    memoryPressure = 'elevated';
  }

  const totalGb = totalRamBytes / 1024 ** 3;
  let mode: HardwareMode = 'equilibrado';
  if (totalGb <= 4.5 || cpuCores <= 2 || memoryPressure === 'critical') {
    mode = 'modesto';
  } else if (totalGb >= 12 && cpuCores >= 6 && memoryPressure === 'normal') {
    mode = 'alto_desempenho';
  }

  // On ~4 GB RAM with 4-5+ vCPUs, keep memory footprint tight (1 job at a time)
  // while using balanced rolling batches for high CPU throughput.
  const isFourGbMultiCore = totalGb <= 4.5 && cpuCores >= 4 && memoryPressure === 'normal';

  const maxConcurrentJobs =
    memoryPressure !== 'normal'
      ? 1
      : mode === 'alto_desempenho'
        ? 3
        : mode === 'equilibrado'
          ? 2
          : 1;

  const mp3BatchSize =
    memoryPressure === 'critical'
      ? 20
      : memoryPressure === 'elevated'
        ? 24
        : isFourGbMultiCore
          ? 28
          : mode === 'modesto'
            ? 24
            : mode === 'alto_desempenho'
              ? 40
              : 32;

  const wavChunkBytes =
    memoryPressure === 'critical'
      ? 256 * 1024
      : mode === 'modesto'
        ? 512 * 1024
        : mode === 'alto_desempenho'
          ? 2 * 1024 * 1024
          : 1024 * 1024;

  const checkpointEverySegments = mode === 'modesto' ? 1 : 2;
  const recommendedTargetSegmentChars = mode === 'modesto' ? 1200 : 1400;
  const recommendedMaxSegmentChars = mode === 'modesto' ? 1650 : 1950;
  const backpressureDelayMs =
    memoryPressure === 'critical' ? 400 : memoryPressure === 'elevated' ? 120 : 0;

  const summary =
    mode === 'modesto'
      ? `Modo econômico (${cpuCores} CPU, ${totalGb.toFixed(1)} GB RAM): lotes progressivos de ${mp3BatchSize} seg., 1 trabalho simultâneo e liberação imediata de temporários.`
      : mode === 'alto_desempenho'
        ? `Modo alto desempenho (${cpuCores} CPU, ${totalGb.toFixed(1)} GB RAM): até ${maxConcurrentJobs} trabalhos simultâneos e lotes progressivos de ${mp3BatchSize} seg.`
        : `Modo equilibrado (${cpuCores} CPU, ${totalGb.toFixed(1)} GB RAM): até ${maxConcurrentJobs} trabalhos simultâneos e lotes progressivos de ${mp3BatchSize} seg.`;

  return {
    mode,
    cpuCores,
    totalRamBytes,
    freeRamBytes,
    swapBytes,
    processRssBytes: mem.rss,
    processHeapUsedBytes: mem.heapUsed,
    processHeapTotalBytes: mem.heapTotal,
    freeDiskBytes,
    totalDiskBytes,
    memoryPressure,
    maxConcurrentJobs,
    mp3BatchSize,
    wavChunkBytes,
    checkpointEverySegments,
    recommendedTargetSegmentChars,
    recommendedMaxSegmentChars,
    backpressureDelayMs,
    summary,
  };
}
