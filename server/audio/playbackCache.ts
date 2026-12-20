import fs from 'node:fs';
import { getHardwareRuntimeProfile } from '../capacity/hardwareProfile.ts';

interface CachedAudioEntry {
  key: string;
  jobId: string;
  filePath: string;
  mtimeMs: number;
  sizeBytes: number;
  buffer: Buffer;
  lastAccessedAt: number;
}

const MAX_SINGLE_CACHED_ENTRY_BYTES = 8 * 1024 * 1024; // Never cache giant >8 MiB blobs in RAM
const lruEntries = new Map<string, CachedAudioEntry>();
let currentCacheBytes = 0;
let cacheHits = 0;
let cacheMisses = 0;
let cacheEvictions = 0;

function getAdaptiveServerCacheBudgetBytes(): number {
  const hw = getHardwareRuntimeProfile();
  if (hw.memoryPressure === 'critical') return 8 * 1024 * 1024;
  if (hw.memoryPressure === 'elevated') return 24 * 1024 * 1024;
  if (hw.mode === 'modesto') return 24 * 1024 * 1024;
  if (hw.mode === 'alto_desempenho') return 128 * 1024 * 1024;
  return 64 * 1024 * 1024;
}

function pruneToBudget(maxBytes: number): void {
  while (currentCacheBytes > maxBytes && lruEntries.size > 0) {
    const oldestKey = lruEntries.keys().next().value;
    if (!oldestKey) break;
    const entry = lruEntries.get(oldestKey);
    lruEntries.delete(oldestKey);
    if (entry) {
      currentCacheBytes = Math.max(0, currentCacheBytes - entry.sizeBytes);
      cacheEvictions++;
    }
  }
}

export function getPlaybackCacheStats(): {
  entryCount: number;
  usedBytes: number;
  maxBytes: number;
  hits: number;
  misses: number;
  evictions: number;
} {
  return {
    entryCount: lruEntries.size,
    usedBytes: currentCacheBytes,
    maxBytes: getAdaptiveServerCacheBudgetBytes(),
    hits: cacheHits,
    misses: cacheMisses,
    evictions: cacheEvictions,
  };
}

export function clearPlaybackCacheForJob(jobId: string): number {
  let removed = 0;
  for (const [key, entry] of lruEntries.entries()) {
    if (entry.jobId === jobId) {
      lruEntries.delete(key);
      currentCacheBytes = Math.max(0, currentCacheBytes - entry.sizeBytes);
      removed++;
    }
  }
  return removed;
}

export function clearAllPlaybackCache(): number {
  const count = lruEntries.size;
  lruEntries.clear();
  currentCacheBytes = 0;
  return count;
}

/**
 * Bounded LRU segment buffer cache for instant seeking & segment transitions.
 * Files larger than 8 MiB bypass memory caching and stream directly from disk.
 */
export function getCachedSegmentBuffer(params: {
  jobId: string;
  segmentIndex: number;
  filePath: string;
  sizeBytes: number;
  mtimeMs: number;
}): { buffer: Buffer | null; cacheHit: boolean } {
  const { jobId, segmentIndex, filePath, sizeBytes, mtimeMs } = params;
  const budget = getAdaptiveServerCacheBudgetBytes();
  pruneToBudget(budget);

  if (sizeBytes <= 0 || sizeBytes > MAX_SINGLE_CACHED_ENTRY_BYTES || sizeBytes > budget * 0.5) {
    cacheMisses++;
    return { buffer: null, cacheHit: false };
  }

  const key = `${jobId}:${segmentIndex}`;
  const existing = lruEntries.get(key);
  if (existing && existing.sizeBytes === sizeBytes && existing.mtimeMs === mtimeMs && existing.filePath === filePath) {
    lruEntries.delete(key);
    existing.lastAccessedAt = Date.now();
    lruEntries.set(key, existing);
    cacheHits++;
    return { buffer: existing.buffer, cacheHit: true };
  }

  cacheMisses++;
  try {
    const buffer = fs.readFileSync(filePath);
    if (existing) {
      lruEntries.delete(key);
      currentCacheBytes = Math.max(0, currentCacheBytes - existing.sizeBytes);
    }
    const entry: CachedAudioEntry = {
      key,
      jobId,
      filePath,
      mtimeMs,
      sizeBytes: buffer.length,
      buffer,
      lastAccessedAt: Date.now(),
    };
    currentCacheBytes += entry.sizeBytes;
    lruEntries.set(key, entry);
    pruneToBudget(budget);
    return { buffer, cacheHit: false };
  } catch {
    return { buffer: null, cacheHit: false };
  }
}
