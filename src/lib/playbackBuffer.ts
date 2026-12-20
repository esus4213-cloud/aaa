import type {
  CompactSegmentTimelineEntry,
  PlaybackAdaptiveBufferPlan,
  PlaybackChapterMarker,
} from '../types';
import { getOrCreateDeviceId } from './deviceIdentity';
import { loadDeviceSegmentObjectUrl } from './deviceStorageEngine';

export const DEFAULT_ADAPTIVE_BUFFER: PlaybackAdaptiveBufferPlan = {
  hardwareMode: 'equilibrado',
  memoryPressure: 'normal',
  lookaheadSegments: 3,
  lookbehindSegments: 1,
  maxClientCachedSegments: 7,
  maxClientBufferBytes: 24 * 1024 * 1024,
  serverCacheMaxBytes: 32 * 1024 * 1024,
  streamChunkBytes: 256 * 1024,
  prefetchConcurrency: 1,
  speedMultiplier: 1.0,
  description: 'Buffer adaptativo padrão',
};

export interface SegmentCacheDetailedStats {
  count: number;
  totalBytes: number;
  maxEntries: number;
  maxBytes: number;
  inFlightCount: number;
  hits: number;
  misses: number;
  evictions: number;
  cachedIndices: number[];
}

/**
 * O(log N) binary search mapping global book timestamp -> segment tuple.
 * Tuple layout: [segmentIndex, startSec, endSec, durationSec, sizeBytes, extCode]
 */
export function findSegmentEntryAtTime(
  segments: CompactSegmentTimelineEntry[],
  timeSec: number
): { arrayPos: number; entry: CompactSegmentTimelineEntry } | null {
  if (segments.length === 0) return null;
  const t = Math.max(0, timeSec);
  let lo = 0;
  let hi = segments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const entry = segments[mid];
    if (t < entry[1]) {
      hi = mid - 1;
    } else if (t >= entry[2] && mid < segments.length - 1) {
      lo = mid + 1;
    } else {
      return { arrayPos: mid, entry };
    }
  }
  const clamped = Math.max(0, Math.min(segments.length - 1, lo));
  return { arrayPos: clamped, entry: segments[clamped] };
}

/**
 * Generates uniform virtual 30-second slices for RIFF / RF64 (>4 GiB) WAV-only streaming
 * so multi-decade-hour WAV masters start in <100 ms with O(1) RAM.
 */
export function buildVirtualWavSliceEntries(
  totalDurationSec: number,
  sliceDurationSec = 30
): CompactSegmentTimelineEntry[] {
  if (!Number.isFinite(totalDurationSec) || totalDurationSec <= 0) return [];
  const step = Math.max(10, sliceDurationSec);
  const count = Math.ceil(totalDurationSec / step);
  const entries: CompactSegmentTimelineEntry[] = new Array(count);
  // PCM 24kHz mono 16-bit ~= 48 KB/s estimate for buffer accounting when unmeasured
  const estBytesPerSec = 48_000;
  for (let i = 0; i < count; i++) {
    const startSec = Number((i * step).toFixed(3));
    const endSec = Number(Math.min(totalDurationSec, (i + 1) * step).toFixed(3));
    const dur = Number(Math.max(0.1, endSec - startSec).toFixed(3));
    entries[i] = [i, startSec, endSec, dur, Math.round(dur * estBytesPerSec), 0];
  }
  return entries;
}

/**
 * Finds the active chapter containing timeSec via binary search.
 */
export function findChapterAtTime(
  chapters: PlaybackChapterMarker[],
  timeSec: number
): PlaybackChapterMarker | null {
  if (chapters.length === 0) return null;
  const t = Math.max(0, timeSec);
  let lo = 0;
  let hi = chapters.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const ch = chapters[mid];
    if (t < ch.startSec) {
      hi = mid - 1;
    } else if (t >= ch.endSec && mid < chapters.length - 1) {
      lo = mid + 1;
    } else {
      return ch;
    }
  }
  return chapters[Math.max(0, Math.min(chapters.length - 1, lo))] || null;
}

interface CachedBlobItem {
  segmentIndex: number;
  objectUrl: string;
  sizeBytes: number;
  lastUsedAt: number;
}

/**
 * Strictly bounded client-side LRU cache of segment Blob ObjectURLs.
 * Automatically revokes evicted ObjectURLs so RAM remains flat across 50h+ audiobooks.
 */
export class SegmentBlobLruCache {
  private entries = new Map<number, CachedBlobItem>();
  private inFlight = new Map<number, Promise<string | null>>();
  private totalBytes = 0;
  private maxEntries: number;
  private maxBytes: number;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private onStatsChange?: (stats: SegmentCacheDetailedStats) => void;

  constructor(
    maxEntries = 7,
    maxBytes = 24 * 1024 * 1024,
    onStatsChange?: (stats: SegmentCacheDetailedStats) => void
  ) {
    this.maxEntries = Math.max(2, maxEntries);
    this.maxBytes = Math.max(4 * 1024 * 1024, maxBytes);
    this.onStatsChange = onStatsChange;
  }

  setStatsListener(listener?: (stats: SegmentCacheDetailedStats) => void): void {
    this.onStatsChange = listener;
  }

  private emitStats(): void {
    if (this.onStatsChange) {
      this.onStatsChange(this.getDetailedStats());
    }
  }

  updateLimits(plan: PlaybackAdaptiveBufferPlan): void {
    this.maxEntries = Math.max(2, plan.maxClientCachedSegments);
    this.maxBytes = Math.max(4 * 1024 * 1024, plan.maxClientBufferBytes);
    this.prune();
    this.emitStats();
  }

  getObjectUrl(segmentIndex: number): string | null {
    const hit = this.entries.get(segmentIndex);
    if (!hit) return null;
    this.entries.delete(segmentIndex);
    hit.lastUsedAt = Date.now();
    this.entries.set(segmentIndex, hit);
    return hit.objectUrl;
  }

  has(segmentIndex: number): boolean {
    return this.entries.has(segmentIndex);
  }

  isInFlight(segmentIndex: number): boolean {
    return this.inFlight.has(segmentIndex);
  }

  getStats(): { count: number; totalBytes: number } {
    return { count: this.entries.size, totalBytes: this.totalBytes };
  }

  getDetailedStats(): SegmentCacheDetailedStats {
    return {
      count: this.entries.size,
      totalBytes: this.totalBytes,
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes,
      inFlightCount: this.inFlight.size,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      cachedIndices: Array.from(this.entries.keys()),
    };
  }

  async ensureSegmentUrl(params: {
    jobId: string;
    segmentIndex: number;
    fetchUrl?: string;
    signal?: AbortSignal;
    anchorIndex?: number;
  }): Promise<string | null> {
    const { jobId, segmentIndex, fetchUrl, signal, anchorIndex } = params;
    const existing = this.getObjectUrl(segmentIndex);
    if (existing) {
      this.hits++;
      this.emitStats();
      return existing;
    }

    const pending = this.inFlight.get(segmentIndex);
    if (pending) return pending;

    this.misses++;
    const resolvedUrl = fetchUrl || `/api/jobs/${jobId}/segments/${segmentIndex}/audio`;

    const loadPromise = (async () => {
      try {
        let objectUrl: string | null = null;
        let byteSize = 0;

        if (!resolvedUrl.includes('/wav/slice')) {
          try {
            const localSeg = await loadDeviceSegmentObjectUrl(jobId, segmentIndex);
            if (localSeg) {
              if (signal?.aborted) {
                URL.revokeObjectURL(localSeg.objectUrl);
                return null;
              }
              objectUrl = localSeg.objectUrl;
              byteSize = localSeg.sizeBytes;
            }
          } catch {
            // Fall back cleanly to network streaming
          }
        }

        if (!objectUrl) {
          const res = await fetch(resolvedUrl, {
            method: 'GET',
            headers: {
              'X-Epona-Device-Id': getOrCreateDeviceId(),
            },
            signal,
          });
          if (!res.ok || signal?.aborted) return null;
          const blob = await res.blob();
          if (blob.size < 64 || signal?.aborted) return null;
          objectUrl = URL.createObjectURL(blob);
          byteSize = blob.size;
        }

        const prev = this.entries.get(segmentIndex);
        if (prev) {
          this.entries.delete(segmentIndex);
          this.totalBytes = Math.max(0, this.totalBytes - prev.sizeBytes);
          URL.revokeObjectURL(prev.objectUrl);
        }

        this.entries.set(segmentIndex, {
          segmentIndex,
          objectUrl,
          sizeBytes: byteSize,
          lastUsedAt: Date.now(),
        });
        this.totalBytes += byteSize;
        this.prune(anchorIndex);
        return objectUrl;
      } catch {
        return null;
      } finally {
        this.inFlight.delete(segmentIndex);
        this.emitStats();
      }
    })();

    this.inFlight.set(segmentIndex, loadPromise);
    this.emitStats();
    return loadPromise;
  }

  prune(anchorIndex?: number): void {
    // Prefer evicting segments farthest away from current playhead first when exceeding budget
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      let victimKey: number | null = null;
      if (typeof anchorIndex === 'number') {
        let bestScore = -1;
        for (const [segIdx] of this.entries.entries()) {
          if (segIdx === anchorIndex) continue;
          const dist = Math.abs(segIdx - anchorIndex);
          // Favor keeping near lookahead segments over far-away ones
          const behindPenalty = segIdx < anchorIndex ? 2 : 0;
          const score = dist + behindPenalty;
          if (score > bestScore) {
            bestScore = score;
            victimKey = segIdx;
          }
        }
      }
      if (victimKey === null) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        victimKey = oldest;
      }
      const victim = this.entries.get(victimKey);
      this.entries.delete(victimKey);
      if (victim) {
        this.totalBytes = Math.max(0, this.totalBytes - victim.sizeBytes);
        this.evictions++;
        URL.revokeObjectURL(victim.objectUrl);
      }
    }
  }

  clearAll(): void {
    for (const item of this.entries.values()) {
      URL.revokeObjectURL(item.objectUrl);
    }
    this.entries.clear();
    this.inFlight.clear();
    this.totalBytes = 0;
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
    this.emitStats();
  }
}

export function loadQuickResumeState(
  jobId: string
): { positionSec: number; speed: number } | null {
  try {
    const raw = localStorage.getItem(`voz_epona_resume_${jobId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { positionSec?: number; speed?: number };
    if (
      typeof parsed.positionSec === 'number' &&
      Number.isFinite(parsed.positionSec) &&
      typeof parsed.speed === 'number' &&
      Number.isFinite(parsed.speed)
    ) {
      return { positionSec: Math.max(0, parsed.positionSec), speed: parsed.speed };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

export function saveQuickResumeState(jobId: string, positionSec: number, speed: number): void {
  try {
    localStorage.setItem(
      `voz_epona_resume_${jobId}`,
      JSON.stringify({
        positionSec: Math.max(0, Number(positionSec.toFixed(2))),
        speed: Math.min(3, Math.max(0.5, speed)),
        updatedAt: Date.now(),
      })
    );
  } catch {
    // ignore quota errors
  }
}
