import fs from 'node:fs';
import path from 'node:path';
import { getHardwareRuntimeProfile, type HardwareMode, type MemoryPressure } from '../capacity/hardwareProfile.ts';
import { getJobDir, store, writeFileAtomic } from '../db.ts';
import { inspectWavFileHeaderStreaming } from './wavStreamEngine.ts';

export type PlaybackRecommendedMode = 'mp3_range' | 'progressive_segments' | 'wav_stream';

export interface PlaybackAdaptiveBufferPlan {
  hardwareMode: HardwareMode;
  memoryPressure: MemoryPressure;
  lookaheadSegments: number;
  lookbehindSegments: number;
  maxClientCachedSegments: number;
  maxClientBufferBytes: number;
  serverCacheMaxBytes: number;
  streamChunkBytes: number;
  prefetchConcurrency: number;
  speedMultiplier: number;
  description: string;
}

export interface PlaybackChapterMarker {
  index: number;
  title: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  startSegmentIndex: number;
  endSegmentIndex: number;
}

export interface PlaybackSourcesInfo {
  mp3Ready: boolean;
  mp3SizeBytes: number | null;
  mp3DurationSec: number | null;
  wavReady: boolean;
  wavFormat: 'riff' | 'rf64' | null;
  wavSizeBytes: number | null;
  segmentsReadyCount: number;
  totalSegments: number;
  recommendedMode: PlaybackRecommendedMode;
}

/**
 * Compact tuple per segment so even 50h (11,000+ segments) serializes cleanly in ~300 KB
 * and supports O(log N) binary-search seek in < 0.01 ms without scanning disk or SQLite text_content.
 * Tuple: [segmentIndex, startSec, endSec, durationSec, sizeBytes, extCode (0=wav, 1=mp3, -1=unavailable)]
 */
export type CompactSegmentTimelineEntry = [number, number, number, number, number, -1 | 0 | 1];

export interface PlaybackIndex {
  version: number;
  signature: string;
  jobId: string;
  bookId: string;
  title: string;
  author: string;
  language: string;
  voiceName: string;
  status: string;
  totalDurationSec: number;
  playbackPositionSec: number;
  playbackSpeed: number;
  sources: PlaybackSourcesInfo;
  adaptiveBuffer: PlaybackAdaptiveBufferPlan;
  chapters: PlaybackChapterMarker[];
  segments: CompactSegmentTimelineEntry[];
  generatedAt: string;
}

const INDEX_VERSION = 1;
const MAX_INDEX_LRU_JOBS = 12;
const indexLru = new Map<string, PlaybackIndex>();

export function buildPlaybackAdaptiveBufferPlan(playbackSpeed = 1.0): PlaybackAdaptiveBufferPlan {
  const hw = getHardwareRuntimeProfile();
  const clampedSpeed = Math.max(0.5, Math.min(3.0, Number.isFinite(playbackSpeed) ? playbackSpeed : 1.0));
  const speedBoost = clampedSpeed >= 1.5 ? 1 : 0;

  let lookaheadSegments =
    hw.mode === 'modesto' ? 2 : hw.mode === 'alto_desempenho' ? 6 : 4;
  let lookbehindSegments = hw.mode === 'modesto' ? 1 : 2;
  let maxClientCachedSegments =
    hw.mode === 'modesto' ? 5 : hw.mode === 'alto_desempenho' ? 14 : 9;
  let maxClientBufferBytes =
    hw.mode === 'modesto'
      ? 16 * 1024 * 1024
      : hw.mode === 'alto_desempenho'
        ? 64 * 1024 * 1024
        : 32 * 1024 * 1024;
  let serverCacheMaxBytes =
    hw.mode === 'modesto'
      ? 24 * 1024 * 1024
      : hw.mode === 'alto_desempenho'
        ? 128 * 1024 * 1024
        : 64 * 1024 * 1024;
  let streamChunkBytes =
    hw.mode === 'modesto'
      ? 128 * 1024
      : hw.mode === 'alto_desempenho'
        ? 512 * 1024
        : 256 * 1024;
  let prefetchConcurrency = hw.mode === 'alto_desempenho' ? 2 : 1;

  if (hw.memoryPressure === 'critical') {
    lookaheadSegments = 1;
    lookbehindSegments = 1;
    maxClientCachedSegments = 3;
    maxClientBufferBytes = 8 * 1024 * 1024;
    serverCacheMaxBytes = 8 * 1024 * 1024;
    streamChunkBytes = 64 * 1024;
    prefetchConcurrency = 1;
  } else if (hw.memoryPressure === 'elevated') {
    lookaheadSegments = Math.min(lookaheadSegments, 2);
    maxClientCachedSegments = Math.min(maxClientCachedSegments, 5);
    maxClientBufferBytes = Math.min(maxClientBufferBytes, 16 * 1024 * 1024);
    serverCacheMaxBytes = Math.min(serverCacheMaxBytes, 24 * 1024 * 1024);
    streamChunkBytes = Math.min(streamChunkBytes, 128 * 1024);
    prefetchConcurrency = 1;
  } else {
    lookaheadSegments = Math.min(8, lookaheadSegments + speedBoost);
    maxClientCachedSegments = Math.max(lookaheadSegments + lookbehindSegments + 1, maxClientCachedSegments);
  }

  const description =
    hw.memoryPressure === 'critical'
      ? `Modo de proteção de RAM: pré-carregamento mínimo (${lookaheadSegments} seg. à frente, cache máx. ${Math.round(maxClientBufferBytes / (1024 * 1024))} MB).`
      : `Perfil ${hw.mode} (${clampedSpeed.toFixed(2).replace(/\.00$/, '.0')}x): janela adaptativa de ${lookaheadSegments} seg. à frente, cache limitado a ${Math.round(maxClientBufferBytes / (1024 * 1024))} MB.`;

  return {
    hardwareMode: hw.mode,
    memoryPressure: hw.memoryPressure,
    lookaheadSegments,
    lookbehindSegments,
    maxClientCachedSegments,
    maxClientBufferBytes,
    serverCacheMaxBytes,
    streamChunkBytes,
    prefetchConcurrency,
    speedMultiplier: clampedSpeed,
    description,
  };
}

function setLruEntry(jobId: string, index: PlaybackIndex): void {
  if (indexLru.has(jobId)) {
    indexLru.delete(jobId);
  }
  indexLru.set(jobId, index);
  while (indexLru.size > MAX_INDEX_LRU_JOBS) {
    const oldest = indexLru.keys().next().value;
    if (!oldest) break;
    indexLru.delete(oldest);
  }
}

export function invalidatePlaybackIndex(jobId: string): void {
  indexLru.delete(jobId);
  try {
    const filePath = path.join(getJobDir(jobId), 'playback_index.json');
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore cleanup failure
  }
}

/**
 * O(log N) binary search returning the compact entry covering `timeSec`.
 */
export function findSegmentAtTime(
  segments: CompactSegmentTimelineEntry[],
  timeSec: number
): CompactSegmentTimelineEntry | null {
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
      return entry;
    }
  }
  return segments[Math.max(0, Math.min(segments.length - 1, lo))];
}

function buildJobSignature(params: {
  completedSegments: number;
  totalSegments: number;
  finalVerified: boolean;
  finalSizeBytes: number | null;
  finalDurationSec: number | null;
  wavSizeBytes: number | null;
  updatedAt: string;
}): string {
  return [
    INDEX_VERSION,
    params.completedSegments,
    params.totalSegments,
    params.finalVerified ? 1 : 0,
    params.finalSizeBytes ?? 0,
    params.finalDurationSec ? params.finalDurationSec.toFixed(2) : '0',
    params.wavSizeBytes ?? 0,
    params.updatedAt || '',
  ].join('|');
}

export function getOrBuildPlaybackIndex(
  jobId: string,
  options?: { forceRebuild?: boolean; playbackSpeed?: number }
): PlaybackIndex | null {
  const job = store.getJob(jobId);
  if (!job) return null;

  const jobDir = getJobDir(jobId);
  const mp3Path = job.finalMp3Path;
  let mp3Ready = false;
  let mp3SizeBytes: number | null = job.finalSizeBytes;
  if (job.status === 'completed' && job.finalVerified && mp3Path && fs.existsSync(mp3Path)) {
    try {
      const st = fs.statSync(mp3Path);
      if (st.isFile() && st.size >= 512) {
        mp3Ready = true;
        mp3SizeBytes = st.size;
      }
    } catch {
      mp3Ready = false;
    }
  }

  const wavPath = path.join(jobDir, 'audiobook.wav');
  let wavReady = false;
  let wavFormat: 'riff' | 'rf64' | null = null;
  let wavSizeBytes: number | null = null;
  if (fs.existsSync(wavPath)) {
    const h = inspectWavFileHeaderStreaming(wavPath);
    if (h.validHeader && !h.truncated) {
      wavReady = true;
      wavFormat = h.isRf64 ? 'rf64' : 'riff';
      wavSizeBytes = Number(h.actualFileBytes);
    }
  }

  const signature = buildJobSignature({
    completedSegments: job.completedSegments,
    totalSegments: job.totalSegments,
    finalVerified: job.finalVerified,
    finalSizeBytes: mp3SizeBytes,
    finalDurationSec: job.finalDurationSec,
    wavSizeBytes,
    updatedAt: job.updatedAt,
  });

  const effectiveSpeed = options?.playbackSpeed ?? job.playbackSpeed ?? 1.0;
  const adaptiveBuffer = buildPlaybackAdaptiveBufferPlan(effectiveSpeed);

  if (!options?.forceRebuild) {
    const memCached = indexLru.get(jobId);
    if (memCached && memCached.signature === signature) {
      setLruEntry(jobId, memCached);
      return {
        ...memCached,
        playbackPositionSec: job.playbackPositionSec,
        playbackSpeed: job.playbackSpeed,
        adaptiveBuffer,
      };
    }

    const indexPath = path.join(jobDir, 'playback_index.json');
    if (fs.existsSync(indexPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as PlaybackIndex;
        if (parsed && parsed.version === INDEX_VERSION && parsed.signature === signature) {
          const refreshed: PlaybackIndex = {
            ...parsed,
            playbackPositionSec: job.playbackPositionSec,
            playbackSpeed: job.playbackSpeed,
            adaptiveBuffer,
          };
          setLruEntry(jobId, refreshed);
          return refreshed;
        }
      } catch {
        // Rebuild cleanly if disk index was corrupted
      }
    }
  }

  const timelineRows = store.listSegmentTimelineRows(jobId);
  const rawSegments: CompactSegmentTimelineEntry[] = [];
  let rawSumDur = 0;
  let readySegmentsCount = 0;

  for (const row of timelineRows) {
    const isReady = row.status === 'completed' && row.verified && Boolean(row.audioPath);
    if (isReady) readySegmentsCount++;
    const dur =
      typeof row.durationSec === 'number' && Number.isFinite(row.durationSec) && row.durationSec > 0
        ? row.durationSec
        : 0;
    const size = typeof row.sizeBytes === 'number' && row.sizeBytes > 0 ? row.sizeBytes : 0;
    const extLower = row.audioPath ? path.extname(row.audioPath).toLowerCase() : '';
    const extCode: -1 | 0 | 1 = !isReady ? -1 : extLower === '.mp3' ? 1 : 0;
    rawSegments.push([row.segmentIndex, rawSumDur, rawSumDur + dur, dur, size, extCode]);
    rawSumDur += dur;
  }

  const totalDurationSec =
    job.finalDurationSec && job.finalDurationSec > 0
      ? Number(job.finalDurationSec.toFixed(3))
      : Number(rawSumDur.toFixed(3));

  // Scale segment timestamps proportionally if final MP3/soundtrack duration differs slightly
  const scale = rawSumDur > 0 && totalDurationSec > 0 ? totalDurationSec / rawSumDur : 1;
  const segments: CompactSegmentTimelineEntry[] =
    Math.abs(scale - 1) <= 0.002
      ? rawSegments.map(([idx, s, e, d, bytes, ext]) => [
          idx,
          Number(s.toFixed(3)),
          Number(e.toFixed(3)),
          Number(d.toFixed(3)),
          bytes,
          ext,
        ])
      : rawSegments.map(([idx, s, e, d, bytes, ext]) => [
          idx,
          Number((s * scale).toFixed(3)),
          Number((e * scale).toFixed(3)),
          Number((d * scale).toFixed(3)),
          bytes,
          ext,
        ]);

  // Build exact chapter markers using real segment boundaries
  const chapters: PlaybackChapterMarker[] = [];
  let currentChapter: PlaybackChapterMarker | null = null;
  for (let i = 0; i < timelineRows.length; i++) {
    const row = timelineRows[i];
    const segTuple = segments[i];
    const segStart = segTuple[1];
    const segEnd = segTuple[2];
    const chTitle = (row.chapterTitle || '').trim() || `Capítulo ${chapters.length + 1}`;

    if (!currentChapter || currentChapter.title !== chTitle) {
      if (currentChapter) {
        currentChapter.durationSec = Number(
          Math.max(0, currentChapter.endSec - currentChapter.startSec).toFixed(3)
        );
        chapters.push(currentChapter);
      }
      currentChapter = {
        index: chapters.length,
        title: chTitle,
        startSec: segStart,
        endSec: segEnd,
        durationSec: Number(Math.max(0, segEnd - segStart).toFixed(3)),
        startSegmentIndex: row.segmentIndex,
        endSegmentIndex: row.segmentIndex,
      };
    } else {
      currentChapter.endSec = segEnd;
      currentChapter.endSegmentIndex = row.segmentIndex;
    }
  }
  if (currentChapter) {
    currentChapter.durationSec = Number(
      Math.max(0, currentChapter.endSec - currentChapter.startSec).toFixed(3)
    );
    chapters.push(currentChapter);
  }

  // Fallback: if segment metadata had <= 1 chapter label, map multi-chapter book TOC cleanly
  if (chapters.length <= 1 && segments.length > 0 && totalDurationSec > 0) {
    const book = store.getBook(job.bookId);
    if (book && Array.isArray(book.chapters) && book.chapters.length > 1) {
      const totalChars = Math.max(1, book.charCount || 1);
      const fallbackChapters: PlaybackChapterMarker[] = [];
      for (let i = 0; i < book.chapters.length; i++) {
        const ch = book.chapters[i];
        const nextCh = book.chapters[i + 1];
        const approxStart = Math.max(
          0,
          Math.min(totalDurationSec, (Math.max(0, ch.charOffset) / totalChars) * totalDurationSec)
        );
        const approxEnd = nextCh
          ? Math.max(
              approxStart,
              Math.min(
                totalDurationSec,
                (Math.max(0, nextCh.charOffset) / totalChars) * totalDurationSec
              )
            )
          : totalDurationSec;
        const startPos = Math.min(
          segments.length - 1,
          Math.max(0, Math.floor((approxStart / Math.max(0.001, totalDurationSec)) * segments.length))
        );
        const endPos = Math.min(
          segments.length - 1,
          Math.max(startPos, Math.floor((approxEnd / Math.max(0.001, totalDurationSec)) * segments.length))
        );
        fallbackChapters.push({
          index: i,
          title: ch.title || `Capítulo ${i + 1}`,
          startSec: Number(approxStart.toFixed(3)),
          endSec: Number(approxEnd.toFixed(3)),
          durationSec: Number(Math.max(0, approxEnd - approxStart).toFixed(3)),
          startSegmentIndex: segments[startPos]?.[0] ?? startPos,
          endSegmentIndex: segments[endPos]?.[0] ?? endPos,
        });
      }
      if (fallbackChapters.length > 1) {
        chapters.splice(0, chapters.length, ...fallbackChapters);
      }
    }
  }

  const recommendedMode: PlaybackRecommendedMode = mp3Ready
    ? 'mp3_range'
    : readySegmentsCount > 0
      ? 'progressive_segments'
      : wavReady
        ? 'wav_stream'
        : 'mp3_range';

  const index: PlaybackIndex = {
    version: INDEX_VERSION,
    signature,
    jobId: job.id,
    bookId: job.bookId,
    title: job.bookTitle || 'Audiolivro',
    author: job.bookAuthor || 'Autor não informado',
    language: job.bookLanguage || 'pt-BR',
    voiceName: job.voiceName,
    status: job.status,
    totalDurationSec,
    playbackPositionSec: job.playbackPositionSec,
    playbackSpeed: job.playbackSpeed,
    sources: {
      mp3Ready,
      mp3SizeBytes,
      mp3DurationSec: job.finalDurationSec,
      wavReady,
      wavFormat,
      wavSizeBytes,
      segmentsReadyCount: readySegmentsCount,
      totalSegments: job.totalSegments,
      recommendedMode,
    },
    adaptiveBuffer,
    chapters,
    segments,
    generatedAt: new Date().toISOString(),
  };

  try {
    writeFileAtomic(path.join(jobDir, 'playback_index.json'), JSON.stringify(index));
  } catch {
    // non-fatal disk write warning
  }
  setLruEntry(jobId, index);
  return index;
}
