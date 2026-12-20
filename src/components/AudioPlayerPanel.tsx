import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bookmark,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  SkipBack,
  SkipForward,
  Trash2,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { safeApiFetch } from '../lib/apiHelper';
import { getOrCreateDeviceId, withDeviceQueryParam } from '../lib/deviceIdentity';
import { getDeviceStoredJobRecord } from '../lib/deviceStorageEngine';
import type { JobDownloadState } from '../lib/download';
import { formatBytes, formatDuration } from '../lib/format';
import {
  buildVirtualWavSliceEntries,
  DEFAULT_ADAPTIVE_BUFFER,
  findChapterAtTime,
  findSegmentEntryAtTime,
  loadQuickResumeState,
  saveQuickResumeState,
  SegmentBlobLruCache,
  type SegmentCacheDetailedStats,
} from '../lib/playbackBuffer';
import type {
  BookmarkRecord,
  BookRecord,
  CompactSegmentTimelineEntry,
  JobRecord,
  PlaybackIndex,
} from '../types';
import { EponaCelticEmblem } from './EponaCelticEmblem';

interface AudioPlayerPanelProps {
  job: JobRecord;
  book?: BookRecord;
  downloadState: JobDownloadState;
  onClose: () => void;
  onPositionSaved?: (jobId: string, positionSec: number, speed: number) => void;
}

type PlaybackSourceMode =
  | 'resolving'
  | 'mp3_range'
  | 'progressive_segments'
  | 'wav_stream'
  | 'unavailable';

type PlaybackLoadStage =
  | 'resolving'
  | 'loading_first'
  | 'ready'
  | 'playing'
  | 'buffering_next'
  | 'error';

const SPEEDS = [0.75, 1.0, 1.25, 1.5, 1.75, 2.0];
const VOLUME_STORAGE_KEY = 'voz_epona_player_volume';

function loadStoredVolume(): number {
  try {
    const raw = localStorage.getItem(VOLUME_STORAGE_KEY);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
        return parsed;
      }
    }
  } catch {
    // ignore storage errors
  }
  return 1.0;
}

function buildChunkUrl(
  mode: 'progressive_segments' | 'wav_stream',
  jobId: string,
  entry: CompactSegmentTimelineEntry
): string {
  if (mode === 'wav_stream') {
    return withDeviceQueryParam(
      `/api/jobs/${jobId}/wav/slice?startSec=${entry[1].toFixed(3)}&endSec=${entry[2].toFixed(3)}`
    );
  }
  return withDeviceQueryParam(`/api/jobs/${jobId}/segments/${entry[0]}/audio`);
}

function getStageLabel(stage: PlaybackLoadStage): string {
  switch (stage) {
    case 'resolving':
      return 'Carregando audiolivro...';
    case 'loading_first':
      return 'Preparando primeiro trecho...';
    case 'buffering_next':
      return 'Preparando próximo trecho...';
    case 'playing':
      return 'Reproduzindo';
    case 'error':
      return 'Erro no áudio';
    case 'ready':
    default:
      return 'Pronto para reproduzir';
  }
}

export function AudioPlayerPanel({
  job,
  book,
  downloadState,
  onClose,
  onPositionSaved,
}: AudioPlayerPanelProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const prewarmAudioRef = useRef<HTMLAudioElement | null>(null);
  const quickResume = loadQuickResumeState(job.id);
  const initialSavedPos =
    job.playbackPositionSec > 0 ? job.playbackPositionSec : quickResume?.positionSec || 0;
  const initialSavedSpeed =
    job.playbackSpeed && job.playbackSpeed !== 1.0
      ? job.playbackSpeed
      : quickResume?.speed || job.playbackSpeed || 1.0;

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(initialSavedPos);
  const [duration, setDuration] = useState(job.finalDurationSec || 0);
  const [speed, setSpeed] = useState(initialSavedSpeed);
  const [volume, setVolume] = useState<number>(loadStoredVolume);
  const [muted, setMuted] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [bookmarks, setBookmarks] = useState<BookmarkRecord[]>([]);
  const [bookmarkNote, setBookmarkNote] = useState('');
  const [sleepMinutes, setSleepMinutes] = useState<number>(0);
  const [sleepRemainingSec, setSleepRemainingSec] = useState<number | null>(null);
  const [playbackIndex, setPlaybackIndex] = useState<PlaybackIndex | null>(null);
  const [activeSegmentArrayPos, setActiveSegmentArrayPos] = useState<number>(0);
  const [segmentBlobUrl, setSegmentBlobUrl] = useState<string | null>(null);
  const [mp3BufferedEndSec, setMp3BufferedEndSec] = useState<number>(0);
  const [loadStage, setLoadStage] = useState<PlaybackLoadStage>(
    job.status === 'completed' && job.finalVerified ? 'loading_first' : 'resolving'
  );
  const [cacheStats, setCacheStats] = useState<SegmentCacheDetailedStats>({
    count: 0,
    totalBytes: 0,
    maxEntries: DEFAULT_ADAPTIVE_BUFFER.maxClientCachedSegments,
    maxBytes: DEFAULT_ADAPTIVE_BUFFER.maxClientBufferBytes,
    inFlightCount: 0,
    hits: 0,
    misses: 0,
    evictions: 0,
    cachedIndices: [],
  });

  const lastSavedRef = useRef<number>(initialSavedPos);
  const segmentCacheRef = useRef<SegmentBlobLruCache>(new SegmentBlobLruCache());
  const prefetchAbortRef = useRef<AbortController | null>(null);
  const activeLoadAbortRef = useRef<AbortController | null>(null);
  const loadRequestIdRef = useRef<number>(0);
  const pendingSegmentSeekRef = useRef<{ offsetSec: number; autoPlay: boolean } | null>(null);
  const activeSegmentArrayPosRef = useRef<number>(0);
  const playbackIndexRef = useRef<PlaybackIndex | null>(null);
  const speedRef = useRef<number>(initialSavedSpeed);
  const currentTimeRef = useRef<number>(initialSavedPos);
  const isPlayingRef = useRef<boolean>(false);

  playbackIndexRef.current = playbackIndex;
  speedRef.current = speed;
  currentTimeRef.current = currentTime;
  isPlayingRef.current = isPlaying;

  const isThisDownloading = downloadState.downloadingJobId === job.id;
  const thisError =
    downloadState.error?.jobId === job.id ? downloadState.error : null;
  const audioVersion = `${job.updatedAt || '0'}-${job.finalSizeBytes ?? 0}-${job.soundtrackReport?.appliedAt ?? 'voice'}`;

  const isMp3Verified = Boolean(
    job.status === 'completed' &&
      job.finalVerified &&
      (playbackIndex ? playbackIndex.sources.mp3Ready : true)
  );

  const sourceMode: PlaybackSourceMode = useMemo(() => {
    if (isMp3Verified) return 'mp3_range';
    if (!playbackIndex) return 'resolving';
    if (
      playbackIndex.sources.recommendedMode === 'progressive_segments' &&
      playbackIndex.sources.segmentsReadyCount > 0
    ) {
      return 'progressive_segments';
    }
    if (playbackIndex.sources.wavReady && playbackIndex.totalDurationSec > 0) {
      return 'wav_stream';
    }
    if (playbackIndex.sources.segmentsReadyCount > 0) {
      return 'progressive_segments';
    }
    return 'unavailable';
  }, [isMp3Verified, playbackIndex]);

  const isChunkedMode = sourceMode === 'progressive_segments' || sourceMode === 'wav_stream';
  const effectiveSegments = useMemo<CompactSegmentTimelineEntry[]>(() => {
    if (sourceMode === 'progressive_segments') {
      return playbackIndex?.segments ?? [];
    }
    if (sourceMode === 'wav_stream' && playbackIndex) {
      return buildVirtualWavSliceEntries(playbackIndex.totalDurationSec, 30);
    }
    return [];
  }, [sourceMode, playbackIndex]);

  const effectiveSegmentsRef = useRef<CompactSegmentTimelineEntry[]>(effectiveSegments);
  effectiveSegmentsRef.current = effectiveSegments;

  const audioStreamSrc =
    sourceMode === 'mp3_range'
      ? withDeviceQueryParam(`/api/jobs/${job.id}/audio?v=${encodeURIComponent(audioVersion)}`)
      : isChunkedMode
        ? segmentBlobUrl || undefined
        : undefined;

  const persistProgress = useCallback(
    async (pos: number, spd: number) => {
      saveQuickResumeState(job.id, pos, spd);
      const res = await safeApiFetch(`/api/jobs/${job.id}/playback`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ positionSec: pos, speed: spd }),
      });
      if (res.ok) {
        lastSavedRef.current = pos;
        onPositionSaved?.(job.id, pos, spd);
      }
    },
    [job.id, onPositionSaved]
  );

  const loadBookmarks = useCallback(async () => {
    const res = await safeApiFetch<{ bookmarks: BookmarkRecord[] }>(
      `/api/jobs/${job.id}/bookmarks`
    );
    if (res.ok && res.data) {
      setBookmarks(res.data.bookmarks || []);
    }
  }, [job.id]);

  useEffect(() => {
    void loadBookmarks();
  }, [loadBookmarks]);

  // Subscribe UI buffer badge cleanly to LRU cache updates
  useEffect(() => {
    const cache = segmentCacheRef.current;
    cache.setStatsListener((stats) => {
      setCacheStats(stats);
    });
    return () => {
      cache.setStatsListener(undefined);
    };
  }, []);

  // Load lightweight playback index (metadata, chapters, adaptive buffer budget) non-blockingly
  useEffect(() => {
    let cancelled = false;
    const openStartedAt = performance.now();
    (window as unknown as { __eponaPlayerOpenAt?: number; __eponaFirstAudioReportedFor?: string }).__eponaPlayerOpenAt = openStartedAt;
    (window as unknown as { __eponaFirstAudioReportedFor?: string }).__eponaFirstAudioReportedFor = '';
    setPlaybackIndex(null);
    setSegmentBlobUrl(null);
    setMp3BufferedEndSec(0);
    setAudioError(null);
    setLoadStage(job.status === 'completed' && job.finalVerified ? 'loading_first' : 'resolving');

    void safeApiFetch<{ index?: PlaybackIndex }>(
      `/api/jobs/${job.id}/playback-index?speed=${encodeURIComponent(String(speedRef.current || 1.0))}`
    ).then(async (res) => {
      if (cancelled) return;
      const indexLoadMs = Math.round(performance.now() - openStartedAt);
      if (!res.ok || !res.data?.index) {
        const localRec = await getDeviceStoredJobRecord(job.id).catch(() => null);
        if (cancelled) return;
        if (localRec && localRec.savedSegmentsCount > 0) {
          const ordered = Object.values(localRec.segments).sort(
            (a, b) => a.segmentIndex - b.segmentIndex
          );
          let cursorSec = 0;
          const localSegments: CompactSegmentTimelineEntry[] = ordered.map((s) => {
            const dur = s.durationSec > 0 ? s.durationSec : 1;
            const start = Number(cursorSec.toFixed(3));
            const end = Number((cursorSec + dur).toFixed(3));
            cursorSec += dur;
            return [s.segmentIndex, start, end, dur, s.sizeBytes, s.extension === 'mp3' ? 1 : 0];
          });
          const offlineIdx: PlaybackIndex = {
            version: 1,
            signature: `local-${localRec.jobId}-${localRec.savedSegmentsCount}`,
            jobId: localRec.jobId,
            bookId: job.bookId,
            title: localRec.title || job.bookTitle || 'Audiolivro',
            author: localRec.author || job.bookAuthor || '',
            language: job.bookLanguage || 'pt-BR',
            voiceName: localRec.voiceName || job.voiceName,
            status: job.status,
            totalDurationSec: Number(cursorSec.toFixed(3)),
            playbackPositionSec: job.playbackPositionSec || 0,
            playbackSpeed: speedRef.current || 1.0,
            sources: {
              mp3Ready: false,
              mp3SizeBytes: null,
              mp3DurationSec: null,
              wavReady: false,
              wavFormat: null,
              wavSizeBytes: null,
              segmentsReadyCount: ordered.length,
              totalSegments: localRec.totalSegments || ordered.length,
              recommendedMode: 'progressive_segments',
            },
            adaptiveBuffer: DEFAULT_ADAPTIVE_BUFFER,
            chapters: [],
            segments: localSegments,
            generatedAt: localRec.lastCheckpointAt || new Date().toISOString(),
          };
          setPlaybackIndex(offlineIdx);
          if (offlineIdx.totalDurationSec > 0) {
            setDuration((prev) => (prev > 0 ? prev : offlineIdx.totalDurationSec));
          }
          setAudioError(null);
          return;
        }
        if (!(job.status === 'completed' && job.finalVerified)) {
          setLoadStage('error');
          setAudioError('Não foi possível inicializar o índice de reprodução deste audiolivro.');
        }
        return;
      }
      const idx = res.data.index;
      void fetch('/api/system/performance/playback', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Epona-Device-Id': getOrCreateDeviceId(),
        },
        body: JSON.stringify({
          jobId: job.id,
          indexLoadMs,
          totalDurationSec: idx.totalDurationSec || null,
        }),
      }).catch(() => {});
      setPlaybackIndex(idx);
      segmentCacheRef.current.updateLimits(idx.adaptiveBuffer || DEFAULT_ADAPTIVE_BUFFER);
      if (idx.totalDurationSec > 0) {
        setDuration((prev) => (prev > 0 ? prev : idx.totalDurationSec));
      }
      if (!idx.sources.mp3Ready && idx.sources.segmentsReadyCount === 0 && !idx.sources.wavReady) {
        setLoadStage('error');
        setAudioError('Nenhum trecho de áudio pronto foi encontrado para este audiolivro.');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [job.id, audioVersion, job.status, job.finalVerified]);

  // Clean up Blob ObjectURLs, prewarm element & abort in-flight prefetches on unmount or job switch
  useEffect(() => {
    return () => {
      prefetchAbortRef.current?.abort();
      activeLoadAbortRef.current?.abort();
      if (prewarmAudioRef.current) {
        prewarmAudioRef.current.src = '';
        prewarmAudioRef.current = null;
      }
      segmentCacheRef.current.clearAll();
    };
  }, [job.id]);

  const prewarmNextChunk = useCallback((blobUrl: string) => {
    try {
      if (!prewarmAudioRef.current) {
        prewarmAudioRef.current = new Audio();
      }
      const el = prewarmAudioRef.current;
      if (el.src !== blobUrl) {
        el.preload = 'auto';
        el.muted = true;
        el.src = blobUrl;
        el.load();
      }
    } catch {
      // ignore prewarm failure on restricted browsers
    }
  }, []);

  const scheduleSegmentLookahead = useCallback(
    (
      idx: PlaybackIndex,
      mode: 'progressive_segments' | 'wav_stream',
      segments: CompactSegmentTimelineEntry[],
      currentArrayPos: number
    ) => {
      prefetchAbortRef.current?.abort();
      const controller = new AbortController();
      prefetchAbortRef.current = controller;

      const plan = idx.adaptiveBuffer || DEFAULT_ADAPTIVE_BUFFER;
      const currentSegIdx = segments[currentArrayPos]?.[0] ?? 0;
      segmentCacheRef.current.updateLimits(plan);
      segmentCacheRef.current.prune(currentSegIdx);

      const targets: CompactSegmentTimelineEntry[] = [];
      for (let step = 1; step <= plan.lookaheadSegments; step++) {
        const entry = segments[currentArrayPos + step];
        if (!entry || entry[5] === -1) break;
        if (!segmentCacheRef.current.has(entry[0])) {
          targets.push(entry);
        }
      }

      const immediateNext = segments[currentArrayPos + 1];
      if (immediateNext && segmentCacheRef.current.has(immediateNext[0])) {
        const nextUrl = segmentCacheRef.current.getObjectUrl(immediateNext[0]);
        if (nextUrl) prewarmNextChunk(nextUrl);
      }

      if (targets.length === 0) return;

      let cursor = 0;
      const workerCount = Math.max(1, Math.min(plan.prefetchConcurrency, targets.length));
      for (let w = 0; w < workerCount; w++) {
        void (async () => {
          while (cursor < targets.length && !controller.signal.aborted) {
            const targetEntry = targets[cursor++];
            const url = await segmentCacheRef.current.ensureSegmentUrl({
              jobId: idx.jobId,
              segmentIndex: targetEntry[0],
              fetchUrl: buildChunkUrl(mode, idx.jobId, targetEntry),
              signal: controller.signal,
              anchorIndex: currentSegIdx,
            });
            if (url && immediateNext && targetEntry[0] === immediateNext[0] && !controller.signal.aborted) {
              prewarmNextChunk(url);
            }
          }
        })();
      }
    },
    [prewarmNextChunk]
  );

  const loadProgressiveSegmentAtTime = useCallback(
    async (targetSec: number, autoPlay: boolean) => {
      const idx = playbackIndexRef.current;
      const segments = effectiveSegmentsRef.current;
      if (!idx || segments.length === 0) return;
      if (sourceMode !== 'progressive_segments' && sourceMode !== 'wav_stream') return;

      const match = findSegmentEntryAtTime(segments, targetSec);
      if (!match) return;
      const { arrayPos, entry } = match;
      const segIdx = entry[0];
      const segStart = entry[1];
      const offsetInSeg = Math.max(0, targetSec - segStart);

      const reqId = ++loadRequestIdRef.current;
      activeLoadAbortRef.current?.abort();
      const loadController = new AbortController();
      activeLoadAbortRef.current = loadController;

      activeSegmentArrayPosRef.current = arrayPos;
      setActiveSegmentArrayPos(arrayPos);
      pendingSegmentSeekRef.current = { offsetSec: offsetInSeg, autoPlay };

      const alreadyCached = segmentCacheRef.current.has(segIdx);
      if (!alreadyCached) {
        setLoadStage(isPlayingRef.current || autoPlay ? 'buffering_next' : 'loading_first');
      }

      const blobUrl = await segmentCacheRef.current.ensureSegmentUrl({
        jobId: idx.jobId,
        segmentIndex: segIdx,
        fetchUrl: buildChunkUrl(sourceMode, idx.jobId, entry),
        signal: loadController.signal,
        anchorIndex: segIdx,
      });

      if (reqId !== loadRequestIdRef.current || loadController.signal.aborted) {
        return;
      }

      if (!blobUrl) {
        setLoadStage('error');
        setAudioError('Não foi possível carregar o segmento de áudio para streaming.');
        return;
      }

      setAudioError(null);
      setSegmentBlobUrl(blobUrl);

      if (audioRef.current && audioRef.current.src === blobUrl) {
        if (offsetInSeg < (audioRef.current.duration || Infinity)) {
          audioRef.current.currentTime = offsetInSeg;
        }
        audioRef.current.playbackRate = speedRef.current;
        if (autoPlay) {
          setLoadStage('playing');
          void audioRef.current.play().catch(() => {});
        } else {
          setLoadStage('ready');
        }
        pendingSegmentSeekRef.current = null;
      } else if (!autoPlay) {
        setLoadStage('ready');
      }

      scheduleSegmentLookahead(idx, sourceMode, segments, arrayPos);
    },
    [sourceMode, scheduleSegmentLookahead]
  );

  // Initialize first chunk priorities as soon as chunked mode is ready
  useEffect(() => {
    if (!isChunkedMode || !playbackIndex || effectiveSegments.length === 0) return;
    if (!segmentBlobUrl) {
      void loadProgressiveSegmentAtTime(currentTimeRef.current || 0, false);
    }
  }, [isChunkedMode, playbackIndex, effectiveSegments.length, segmentBlobUrl, loadProgressiveSegmentAtTime]);

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = volume;
      audioRef.current.muted = muted;
    }
    try {
      localStorage.setItem(VOLUME_STORAGE_KEY, String(volume));
    } catch {
      // ignore
    }
  }, [volume, muted]);

  useEffect(() => {
    if (sleepMinutes <= 0) {
      setSleepRemainingSec(null);
      return;
    }
    setSleepRemainingSec(sleepMinutes * 60);
    const interval = setInterval(() => {
      setSleepRemainingSec((prev) => {
        if (prev === null) return null;
        if (prev <= 1) {
          audioRef.current?.pause();
          setSleepMinutes(0);
          return null;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(interval);
  }, [sleepMinutes]);

  const handleAddBookmark = async () => {
    const pos = Math.floor(currentTime);
    const note = bookmarkNote.trim() || `Marcador em ${formatDuration(pos)}`;
    const res = await safeApiFetch<{ bookmarks: BookmarkRecord[] }>(
      `/api/jobs/${job.id}/bookmarks`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ positionSec: pos, note }),
      }
    );
    if (res.ok && res.data) {
      setBookmarks(res.data.bookmarks || []);
      setBookmarkNote('');
    }
  };

  const handleDeleteBookmark = async (bookmarkId: number) => {
    const res = await safeApiFetch<{ bookmarks: BookmarkRecord[] }>(
      `/api/jobs/${job.id}/bookmarks/${bookmarkId}`,
      { method: 'DELETE' }
    );
    if (res.ok && res.data) {
      setBookmarks(res.data.bookmarks || []);
    }
  };

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    const resumePos =
      job.playbackPositionSec > 0
        ? job.playbackPositionSec
        : loadQuickResumeState(job.id)?.positionSec || 0;
    const resumeSpeed =
      job.playbackSpeed && job.playbackSpeed !== 1.0
        ? job.playbackSpeed
        : loadQuickResumeState(job.id)?.speed || job.playbackSpeed || 1.0;

    if (!isChunkedMode) {
      setCurrentTime(resumePos);
      setSpeed(resumeSpeed);
      setDuration(job.finalDurationSec || 0);
    }
    setAudioError(null);
    audio.volume = volume;
    audio.muted = muted;

    const syncMp3BufferedRange = () => {
      if (isChunkedMode || !audio.buffered || audio.buffered.length === 0) return;
      const t = audio.currentTime || 0;
      let maxEnd = 0;
      for (let i = 0; i < audio.buffered.length; i++) {
        const s = audio.buffered.start(i);
        const e = audio.buffered.end(i);
        if (t >= s - 1 && t <= e + 1) {
          maxEnd = Math.max(maxEnd, e);
        } else {
          maxEnd = Math.max(maxEnd, e);
        }
      }
      setMp3BufferedEndSec(maxEnd);
    };

    const onLoadedMetadata = () => {
      if (isChunkedMode) {
        const pending = pendingSegmentSeekRef.current;
        if (pending) {
          if (pending.offsetSec > 0 && pending.offsetSec < (audio.duration || Infinity)) {
            audio.currentTime = pending.offsetSec;
          }
          audio.playbackRate = speedRef.current;
          if (pending.autoPlay) {
            void audio.play().catch(() => {});
          } else {
            setLoadStage('ready');
          }
          pendingSegmentSeekRef.current = null;
        } else {
          audio.playbackRate = speedRef.current;
          setLoadStage(audio.paused ? 'ready' : 'playing');
        }
        return;
      }

      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setDuration(audio.duration);
      }
      if (resumePos > 0 && resumePos < (audio.duration || Infinity)) {
        audio.currentTime = resumePos;
      }
      audio.playbackRate = resumeSpeed;
      syncMp3BufferedRange();
      setLoadStage(audio.paused ? 'ready' : 'playing');
    };

    const onCanPlay = () => {
      syncMp3BufferedRange();
      setLoadStage((prev) => (prev === 'error' ? prev : audio.paused ? 'ready' : 'playing'));
      const win = window as unknown as { __eponaPlayerOpenAt?: number; __eponaFirstAudioReportedFor?: string };
      if (win.__eponaPlayerOpenAt && win.__eponaFirstAudioReportedFor !== job.id) {
        win.__eponaFirstAudioReportedFor = job.id;
        const firstAudioMs = Math.round(performance.now() - win.__eponaPlayerOpenAt);
        void fetch('/api/system/performance/playback', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Epona-Device-Id': getOrCreateDeviceId(),
          },
          body: JSON.stringify({ jobId: job.id, firstAudioMs }),
        }).catch(() => {});
      }
    };

    const onProgress = () => {
      syncMp3BufferedRange();
    };

    const onWaiting = () => {
      if (!audio.paused) {
        setLoadStage('buffering_next');
      }
    };

    const onTimeUpdate = () => {
      if (isChunkedMode) {
        const activeEntry = effectiveSegmentsRef.current[activeSegmentArrayPosRef.current];
        const globalSec = (activeEntry?.[1] ?? 0) + audio.currentTime;
        setCurrentTime(globalSec);
        if (Math.abs(globalSec - lastSavedRef.current) >= 5) {
          void persistProgress(globalSec, audio.playbackRate);
        }
        return;
      }

      setCurrentTime(audio.currentTime);
      syncMp3BufferedRange();
      if (Math.abs(audio.currentTime - lastSavedRef.current) >= 5) {
        void persistProgress(audio.currentTime, audio.playbackRate);
      }
    };

    const onPlay = () => {
      setIsPlaying(true);
      setLoadStage('playing');
    };
    const onPlaying = () => {
      setIsPlaying(true);
      setLoadStage('playing');
    };
    const onPause = () => {
      setIsPlaying(false);
      setLoadStage((prev) => (prev === 'error' ? 'error' : 'ready'));
      void persistProgress(currentTimeRef.current, audio.playbackRate);
    };
    const onEnded = () => {
      if (isChunkedMode) {
        const idx = playbackIndexRef.current;
        const segments = effectiveSegmentsRef.current;
        const nextArrPos = activeSegmentArrayPosRef.current + 1;
        const nextEntry = segments[nextArrPos];
        if (idx && nextEntry && nextEntry[5] !== -1) {
          void loadProgressiveSegmentAtTime(nextEntry[1], true);
          return;
        }
      }
      setIsPlaying(false);
      setLoadStage('ready');
      void persistProgress(0, audio.playbackRate);
    };
    const onError = () => {
      if (sourceMode === 'resolving' || sourceMode === 'unavailable') return;
      setIsPlaying(false);
      setLoadStage('error');
      setAudioError('Não foi possível carregar o stream de áudio.');
    };

    audio.addEventListener('loadedmetadata', onLoadedMetadata);
    audio.addEventListener('canplay', onCanPlay);
    audio.addEventListener('progress', onProgress);
    audio.addEventListener('waiting', onWaiting);
    audio.addEventListener('playing', onPlaying);
    audio.addEventListener('timeupdate', onTimeUpdate);
    audio.addEventListener('play', onPlay);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onError);

    return () => {
      audio.removeEventListener('loadedmetadata', onLoadedMetadata);
      audio.removeEventListener('canplay', onCanPlay);
      audio.removeEventListener('progress', onProgress);
      audio.removeEventListener('waiting', onWaiting);
      audio.removeEventListener('playing', onPlaying);
      audio.removeEventListener('timeupdate', onTimeUpdate);
      audio.removeEventListener('play', onPlay);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('error', onError);
    };
  }, [
    job.id,
    audioVersion,
    isChunkedMode,
    sourceMode,
    loadProgressiveSegmentAtTime,
    persistProgress,
  ]);

  const togglePlay = async () => {
    const audio = audioRef.current;
    if (!audio) return;
    setAudioError(null);
    if (sourceMode === 'resolving') {
      setLoadStage('resolving');
      return;
    }
    if (sourceMode === 'unavailable') {
      setLoadStage('error');
      setAudioError('Nenhum stream de áudio está disponível ainda para este audiolivro.');
      return;
    }
    if (audio.paused) {
      if (isChunkedMode && !segmentBlobUrl) {
        await loadProgressiveSegmentAtTime(currentTimeRef.current || 0, true);
        return;
      }
      try {
        await audio.play();
      } catch (err) {
        if ((err as { name?: string })?.name !== 'AbortError') {
          setLoadStage('error');
          setAudioError(
            'Não foi possível iniciar a reprodução do áudio. Verifique a conexão ou tente novamente.'
          );
        }
      }
    } else {
      audio.pause();
    }
  };

  const seekTo = (targetSec: number) => {
    const maxDur = duration || audioRef.current?.duration || playbackIndex?.totalDurationSec || 0;
    const clamped =
      typeof maxDur === 'number' && Number.isFinite(maxDur) && maxDur > 0
        ? Math.max(0, Math.min(maxDur, targetSec))
        : Math.max(0, targetSec);

    if (isChunkedMode) {
      setCurrentTime(clamped);
      void loadProgressiveSegmentAtTime(clamped, isPlayingRef.current);
      void persistProgress(clamped, speed);
      return;
    }

    const audio = audioRef.current;
    if (!audio) return;
    audio.currentTime = clamped;
    setCurrentTime(clamped);
    void persistProgress(clamped, speed);
  };

  const seekBy = (deltaSec: number) => {
    seekTo(currentTimeRef.current + deltaSec);
  };

  const cycleSpeed = () => {
    const idx = SPEEDS.indexOf(speed);
    const nextSpeed = SPEEDS[(idx + 1) % SPEEDS.length];
    setSpeed(nextSpeed);
    if (audioRef.current) {
      audioRef.current.playbackRate = nextSpeed;
    }
    void persistProgress(currentTime, nextSpeed);
  };

  const indexedChapters = playbackIndex?.chapters ?? [];
  const bookChapters = book?.chapters ?? [];
  const totalChars = book?.charCount || 1;
  const chapterJumpItems = useMemo(() => {
    if (indexedChapters.length > 0) {
      return indexedChapters.map((ch) => ({
        index: ch.index,
        title: ch.title,
        startSec: ch.startSec,
        endSec: ch.endSec,
      }));
    }
    return bookChapters.map((ch, idx) => {
      const nextCh = bookChapters[idx + 1];
      const startSec = duration > 0 ? (ch.charOffset / totalChars) * duration : 0;
      const endSec = nextCh && duration > 0 ? (nextCh.charOffset / totalChars) * duration : duration;
      return {
        index: ch.index,
        title: ch.title,
        startSec,
        endSec,
      };
    });
  }, [indexedChapters, bookChapters, duration, totalChars]);

  const activeChapter = useMemo(() => {
    if (indexedChapters.length > 0) {
      return findChapterAtTime(indexedChapters, currentTime);
    }
    if (chapterJumpItems.length === 0) return null;
    for (let i = chapterJumpItems.length - 1; i >= 0; i--) {
      if (currentTime >= chapterJumpItems[i].startSec - 0.2) {
        return chapterJumpItems[i];
      }
    }
    return chapterJumpItems[0] || null;
  }, [indexedChapters, chapterJumpItems, currentTime]);

  const activeChapterArrayPos = activeChapter
    ? chapterJumpItems.findIndex((c) => c.index === activeChapter.index)
    : -1;
  const prevChapter =
    activeChapterArrayPos > 0 ? chapterJumpItems[activeChapterArrayPos - 1] : null;
  const nextChapter =
    activeChapterArrayPos >= 0 && activeChapterArrayPos < chapterJumpItems.length - 1
      ? chapterJumpItems[activeChapterArrayPos + 1]
      : null;

  const progressPct =
    duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;

  // Separate Loading/Buffering percentage calculation (distinct from currentTime)
  const bufferedPct = useMemo(() => {
    if (duration <= 0) return 0;
    if (isChunkedMode && effectiveSegments.length > 0) {
      const startIdx = activeSegmentArrayPos;
      let contiguousEndSec = effectiveSegments[startIdx]?.[1] ?? currentTime;
      for (let i = startIdx; i < effectiveSegments.length; i++) {
        const entry = effectiveSegments[i];
        if (!cacheStats.cachedIndices.includes(entry[0])) break;
        contiguousEndSec = entry[2];
      }
      return Math.min(100, Math.max(progressPct, (contiguousEndSec / duration) * 100));
    }
    if (mp3BufferedEndSec > 0) {
      return Math.min(100, Math.max(progressPct, (mp3BufferedEndSec / duration) * 100));
    }
    return progressPct;
  }, [
    duration,
    isChunkedMode,
    effectiveSegments,
    activeSegmentArrayPos,
    cacheStats.cachedIndices,
    currentTime,
    mp3BufferedEndSec,
    progressPct,
  ]);

  const remainingSec = Math.max(0, duration - currentTime);
  const stageLabel = getStageLabel(loadStage);
  const isBusyStage =
    loadStage === 'resolving' || loadStage === 'loading_first' || loadStage === 'buffering_next';

  const readyChunksCount =
    sourceMode === 'wav_stream'
      ? effectiveSegments.length
      : playbackIndex?.sources.segmentsReadyCount ?? job.completedSegments ?? 0;
  const totalChunksCount =
    sourceMode === 'wav_stream'
      ? effectiveSegments.length
      : playbackIndex?.sources.totalSegments ?? job.totalSegments ?? 0;
  const pendingChunksCount = Math.max(0, totalChunksCount - readyChunksCount);

  const modeLabel =
    sourceMode === 'mp3_range'
      ? 'MP3 Contínuo (Range 206)'
      : sourceMode === 'progressive_segments'
        ? 'Trechos Progressivos'
        : sourceMode === 'wav_stream'
          ? `WAV ${(playbackIndex?.sources.wavFormat || 'riff').toUpperCase()} Sob Demanda`
          : 'Inicializando';

  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;

  return (
    <aside
      aria-label="Reprodutor de audiolivro"
      className="fixed bottom-15 md:bottom-0 inset-x-0 z-40 bg-slate-900 dark:bg-[#090c11] text-slate-50 border-t border-slate-800 dark:border-amber-500/25 shadow-2xl"
    >
      <audio
        key={`${job.id}-${audioVersion}-${isChunkedMode ? 'chunked' : 'mp3'}`}
        ref={audioRef}
        src={audioStreamSrc}
        preload="metadata"
      />

      {/* Ultra-slim layered visual loading + playback bar on mobile */}
      <div className="sm:hidden relative h-1.5 w-full bg-slate-800 overflow-hidden" aria-hidden="true">
        <div
          className="absolute inset-y-0 left-0 bg-slate-500/55 transition-all duration-200"
          style={{ width: `${bufferedPct}%` }}
        />
        <div
          className="relative h-full bg-teal-500 dark:bg-amber-400 transition-all duration-150"
          style={{ width: `${progressPct}%` }}
        />
      </div>

      {expanded && (
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4 border-b border-slate-800 space-y-4 max-h-[64vh] overflow-y-auto">
          {/* Header: Cover + Audiobook Info + Status + Download */}
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3.5 min-w-0">
              <div
                aria-hidden="true"
                className="w-12 h-14 rounded-lg bg-[#0d1420] border border-amber-500/35 flex flex-col items-center justify-center shrink-0 text-amber-300"
              >
                <EponaCelticEmblem className="w-5 h-5" />
                <span className="text-[8px] font-mono uppercase tracking-wider mt-0.5 text-amber-200/80">
                  {sourceMode === 'wav_stream' ? 'WAV' : 'MP3'}
                </span>
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-editorial text-lg font-semibold text-white truncate">
                    {job.bookTitle || book?.title || 'Audiolivro'}
                  </p>
                  <span
                    className={`inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded border ${
                      loadStage === 'error'
                        ? 'bg-red-950/60 border-red-700/70 text-red-200'
                        : isBusyStage
                          ? 'bg-amber-950/50 border-amber-500/40 text-amber-200'
                          : 'bg-slate-800/90 border-slate-700 text-slate-200'
                    }`}
                  >
                    {isBusyStage && <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />}
                    {stageLabel}
                  </span>
                </div>
                <p className="text-xs text-slate-300 truncate">
                  {job.bookAuthor || book?.author || 'Autor não informado'} · Voz {job.voiceName} ·{' '}
                  {job.finalSizeBytes
                    ? formatBytes(job.finalSizeBytes)
                    : playbackIndex?.sources.wavSizeBytes
                      ? formatBytes(playbackIndex.sources.wavSizeBytes)
                      : 'Streaming progressivo'}
                </p>
                <p className="text-[11px] text-slate-400 truncate">
                  {job.soundtrackReport?.status === 'applied'
                    ? `Trilha sonora: ${job.soundtrackReport.primaryTrackTitle || 'Ativa'}`
                    : 'Somente narração falada (sem música)'}{' '}
                  · {job.bookLanguage || book?.language || 'pt-BR'}
                </p>
              </div>
            </div>

            {job.status === 'completed' && job.finalVerified && (
              <button
                type="button"
                disabled={isThisDownloading}
                onClick={() => downloadState.startDownload(job.id, job.bookTitle)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-900 bg-white dark:bg-amber-400 dark:text-slate-950 hover:bg-slate-100 dark:hover:bg-amber-300 disabled:opacity-60 rounded-lg transition-colors min-h-[38px]"
              >
                {isThisDownloading ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    <span>
                      Baixando{' '}
                      {downloadState.progress?.percent != null
                        ? `${downloadState.progress.percent}%`
                        : '...'}
                    </span>
                  </>
                ) : (
                  <>
                    <Download className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Baixar MP3 completo</span>
                  </>
                )}
              </button>
            )}
          </div>

          {/* Organized Loading, Buffer & Active Chapter Bar */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 p-3 rounded-lg bg-slate-800/50 border border-slate-800 text-xs">
            <div className="min-w-0">
              <p className="text-[11px] text-slate-400">Modo de carregamento</p>
              <p className="font-medium text-slate-100 truncate">{modeLabel}</p>
            </div>
            <div className="min-w-0">
              <p className="text-[11px] text-slate-400">Buffer & Cache</p>
              <p className="font-mono tabular-nums text-slate-100 truncate">
                {Math.round(bufferedPct)}% em buffer ·{' '}
                {isChunkedMode
                  ? `${cacheStats.count} em RAM (${formatBytes(cacheStats.totalBytes)})`
                  : `${readyChunksCount}/${totalChunksCount || 1} trechos`}
              </p>
              {isChunkedMode && (
                <p className="text-[11px] text-slate-400 truncate">
                  Prontos: {readyChunksCount} · Pendentes: {pendingChunksCount}
                </p>
              )}
            </div>
            <div className="flex items-center justify-between gap-2 min-w-0">
              <div className="min-w-0">
                <p className="text-[11px] text-slate-400">Capítulo atual</p>
                <p className="font-medium text-amber-200 truncate">
                  {activeChapter ? activeChapter.title : 'Reprodução contínua'}
                </p>
              </div>
              {chapterJumpItems.length > 1 && (
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    disabled={!prevChapter}
                    onClick={() => prevChapter && seekTo(prevChapter.startSec)}
                    aria-label="Capítulo anterior"
                    title="Capítulo anterior"
                    className="p-1.5 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 border border-slate-700"
                  >
                    <SkipBack className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    disabled={!nextChapter}
                    onClick={() => nextChapter && seekTo(nextChapter.startSec)}
                    aria-label="Próximo capítulo"
                    title="Próximo capítulo"
                    className="p-1.5 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 border border-slate-700"
                  >
                    <SkipForward className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Mobile Timeline & Volume Controls inside drawer */}
          <div className="sm:hidden space-y-3 p-3 rounded-lg bg-slate-800/60 border border-slate-800">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => seekBy(-15)}
                aria-label="Retroceder 15 segundos"
                className="p-2 text-slate-200 hover:text-white rounded-lg bg-slate-800 min-h-[38px] min-w-[38px] flex items-center justify-center"
              >
                <RotateCcw className="w-4 h-4" aria-hidden="true" />
              </button>
              <div className="flex-1 space-y-1">
                <div className="h-1 w-full rounded-full bg-slate-700 overflow-hidden relative" aria-hidden="true">
                  <div
                    className="absolute inset-y-0 left-0 bg-slate-400/50 transition-all duration-200"
                    style={{ width: `${bufferedPct}%` }}
                  />
                  <div
                    className="relative h-full bg-teal-500 dark:bg-amber-400 transition-all duration-150"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
                <input
                  type="range"
                  min={0}
                  max={Math.max(1, duration)}
                  step={0.5}
                  value={Math.min(currentTime, duration || currentTime)}
                  onChange={(e) => seekTo(Number(e.target.value))}
                  aria-label="Posição de reprodução"
                  className="w-full accent-teal-500 dark:accent-amber-400 cursor-pointer"
                />
              </div>
              <button
                type="button"
                onClick={() => seekBy(30)}
                aria-label="Avançar 30 segundos"
                className="p-2 text-slate-200 hover:text-white rounded-lg bg-slate-800 min-h-[38px] min-w-[38px] flex items-center justify-center"
              >
                <RotateCw className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
            <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-300">
              <span>{formatDuration(currentTime)}</span>
              <span>Restam {formatDuration(remainingSec)}</span>
              <span>{formatDuration(duration)}</span>
            </div>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => setMuted((m) => !m)}
                aria-label={muted ? 'Reativar som' : 'Silenciar'}
                className="p-1.5 text-slate-300 hover:text-white"
              >
                <VolumeIcon className="w-4 h-4" aria-hidden="true" />
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : volume}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setMuted(next === 0);
                  setVolume(next);
                }}
                aria-label="Volume do reprodutor"
                className="flex-1 accent-teal-500 dark:accent-amber-400 cursor-pointer"
              />
              <span className="text-[11px] font-mono tabular-nums text-slate-400 w-9 text-right">
                {muted ? '0%' : `${Math.round(volume * 100)}%`}
              </span>
            </div>
          </div>

          {(audioError || thisError) && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg bg-red-950/60 border border-red-800/70 text-xs text-red-200"
            >
              <span className="inline-flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                {thisError?.message || audioError}
              </span>
              {thisError && (
                <button
                  type="button"
                  onClick={() => downloadState.startDownload(job.id, job.bookTitle)}
                  className="px-2.5 py-1 font-semibold bg-red-700 hover:bg-red-600 text-white rounded"
                >
                  Tentar novamente
                </button>
              )}
            </div>
          )}

          {chapterJumpItems.length > 0 && duration > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-slate-400">
                Capítulos do livro ({chapterJumpItems.length})
              </p>
              <div className="flex flex-wrap gap-2 max-h-24 overflow-y-auto">
                {chapterJumpItems.map((ch) => {
                  const isActiveCh = activeChapter?.index === ch.index;
                  return (
                    <button
                      key={ch.index}
                      type="button"
                      onClick={() => seekTo(ch.startSec)}
                      className={`px-2.5 py-1 text-xs rounded border transition-colors truncate max-w-[240px] ${
                        isActiveCh
                          ? 'text-amber-200 bg-amber-500/20 border-amber-400/60 font-semibold'
                          : 'text-slate-200 bg-slate-800 hover:bg-slate-700 border-slate-700'
                      }`}
                    >
                      {ch.title} ({formatDuration(ch.startSec)})
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Bookmarks & Sleep Timer */}
          <div className="grid grid-cols-1 md:grid-cols-12 gap-4 pt-2 border-t border-slate-800/80">
            <div className="md:col-span-8 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={bookmarkNote}
                  onChange={(e) => setBookmarkNote(e.target.value)}
                  placeholder="Nota para marcador neste trecho..."
                  className="flex-1 min-w-[180px] rounded-lg border border-slate-700 bg-slate-800/70 px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-400 focus:outline-none min-h-[36px]"
                />
                <button
                  type="button"
                  onClick={handleAddBookmark}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-950 bg-amber-400 hover:bg-amber-300 rounded-lg whitespace-nowrap shrink-0 min-h-[36px]"
                >
                  <Bookmark className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Salvar marcador ({formatDuration(currentTime)})</span>
                </button>
              </div>
              {bookmarks.length > 0 && (
                <div className="flex flex-wrap gap-2 max-h-20 overflow-y-auto">
                  {bookmarks.map((bm) => (
                    <div
                      key={bm.id}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs bg-slate-800 border border-slate-700 rounded-md"
                    >
                      <button
                        type="button"
                        onClick={() => seekTo(bm.positionSec)}
                        className="text-amber-300 hover:underline font-mono tabular-nums"
                      >
                        {formatDuration(bm.positionSec)}
                      </button>
                      <span className="text-slate-300 truncate max-w-[160px]">{bm.note}</span>
                      <button
                        type="button"
                        onClick={() => handleDeleteBookmark(bm.id)}
                        aria-label="Excluir marcador"
                        className="text-slate-400 hover:text-red-400"
                      >
                        <Trash2 className="w-3 h-3" aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="md:col-span-4 flex flex-col justify-between gap-1.5">
              <label
                htmlFor="sleep-timer"
                className="text-xs font-medium text-slate-400 flex items-center gap-1.5"
              >
                <Clock className="w-3.5 h-3.5 text-amber-400" aria-hidden="true" />
                <span>
                  Temporizador{sleepRemainingSec !== null ? ` (${formatDuration(sleepRemainingSec)})` : ''}
                </span>
              </label>
              <select
                id="sleep-timer"
                value={String(sleepMinutes)}
                onChange={(e) => setSleepMinutes(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-100 min-h-[36px]"
              >
                <option value="0">Desligado</option>
                <option value="15">Pausar em 15 minutos</option>
                <option value="30">Pausar em 30 minutos</option>
                <option value="45">Pausar em 45 minutos</option>
                <option value="60">Pausar em 60 minutos</option>
              </select>
            </div>
          </div>
        </div>
      )}

      {/* Compact Control Strip */}
      <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-3">
        {/* Left: Play/Pause + Editorial Mini Cover + Title + Chapter/Time/Remaining */}
        <div className="flex items-center gap-2.5 sm:gap-3 min-w-0 flex-1 max-w-xs">
          <button
            type="button"
            onClick={togglePlay}
            aria-label={isPlaying ? 'Pausar audiolivro' : 'Reproduzir audiolivro'}
            className="w-10 h-10 rounded-full bg-teal-600 hover:bg-teal-500 dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 flex items-center justify-center shrink-0 transition-colors"
          >
            {isBusyStage ? (
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
            ) : isPlaying ? (
              <Pause className="w-4 h-4" aria-hidden="true" />
            ) : (
              <Play className="w-4 h-4 ml-0.5" aria-hidden="true" />
            )}
          </button>

          <div
            aria-hidden="true"
            className="hidden sm:flex w-9 h-10 rounded bg-[#101827] border border-amber-500/30 items-center justify-center shrink-0 text-amber-300"
          >
            <EponaCelticEmblem className="w-4 h-4" />
          </div>

          <div className="min-w-0">
            <p className="text-xs sm:text-sm font-semibold text-white truncate">
              {job.bookTitle || book?.title || 'Audiolivro'}
            </p>
            <p className="text-[11px] text-slate-400 truncate font-mono tabular-nums">
              {activeChapter ? (
                <span className="font-sans text-amber-300/90 mr-1.5 hidden md:inline">
                  {activeChapter.title} ·
                </span>
              ) : job.bookAuthor ? (
                <span className="font-sans mr-1.5 hidden md:inline">{job.bookAuthor} ·</span>
              ) : null}
              {formatDuration(currentTime)} / {formatDuration(duration)}
              {duration > 0 ? (
                <span className="hidden lg:inline text-slate-500">
                  {' '}
                  (-{formatDuration(remainingSec)})
                </span>
              ) : null}
            </p>
          </div>
        </div>

        {/* Center: Scrubber + Layered Buffer Indicator (Desktop/Tablet) */}
        <div className="hidden sm:flex items-center gap-2.5 flex-1 max-w-lg">
          <button
            type="button"
            onClick={() => seekBy(-15)}
            aria-label="Retroceder 15 segundos"
            className="p-2 text-slate-300 hover:text-white rounded-lg hover:bg-slate-800"
          >
            <RotateCcw className="w-4 h-4" aria-hidden="true" />
          </button>

          <div className="flex-1 flex flex-col gap-1 min-w-0">
            <input
              type="range"
              min={0}
              max={Math.max(1, duration)}
              step={0.5}
              value={Math.min(currentTime, duration || currentTime)}
              onChange={(e) => seekTo(Number(e.target.value))}
              aria-label="Posição de reprodução"
              className="w-full accent-teal-500 dark:accent-amber-400 cursor-pointer"
            />
            <div
              className="h-1 w-full rounded-full bg-slate-800 overflow-hidden relative"
              aria-hidden="true"
              title={`Reprodução ${Math.round(progressPct)}% · Carregado em buffer ${Math.round(bufferedPct)}%`}
            >
              <div
                className="absolute inset-y-0 left-0 bg-slate-400/55 transition-all duration-200"
                style={{ width: `${bufferedPct}%` }}
              />
              <div
                className="relative h-full bg-teal-500 dark:bg-amber-400 transition-all duration-150"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>

          <button
            type="button"
            onClick={() => seekBy(30)}
            aria-label="Avançar 30 segundos"
            className="p-2 text-slate-300 hover:text-white rounded-lg hover:bg-slate-800"
          >
            <RotateCw className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Right: Volume + Speed + Expand + Close */}
        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <div className="hidden lg:flex items-center gap-1.5 pr-1">
            <button
              type="button"
              onClick={() => setMuted((m) => !m)}
              aria-label={muted ? 'Reativar som' : 'Silenciar'}
              className="p-1.5 text-slate-300 hover:text-white rounded-lg hover:bg-slate-800"
            >
              <VolumeIcon className="w-4 h-4" aria-hidden="true" />
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              onChange={(e) => {
                const next = Number(e.target.value);
                setMuted(next === 0);
                setVolume(next);
              }}
              aria-label="Volume do reprodutor"
              className="w-20 accent-teal-500 dark:accent-amber-400 cursor-pointer"
            />
          </div>

          <button
            type="button"
            onClick={() => seekBy(-15)}
            aria-label="Retroceder 15 segundos"
            className="sm:hidden p-2 text-slate-200 hover:text-white rounded-lg hover:bg-slate-800 min-h-[38px] min-w-[38px] flex items-center justify-center"
          >
            <RotateCcw className="w-4 h-4" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={cycleSpeed}
            aria-label="Alterar velocidade de reprodução"
            className="px-2.5 py-1.5 text-xs font-mono tabular-nums font-semibold text-slate-200 bg-slate-800 hover:bg-slate-700 rounded-md min-h-[36px]"
          >
            {speed.toFixed(2).replace(/\.00$/, '.0')}x
          </button>

          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            aria-label={expanded ? 'Recolher detalhes do player' : 'Expandir detalhes do player'}
            className="p-2 text-slate-300 hover:text-white rounded-lg hover:bg-slate-800 min-h-[38px] min-w-[38px] flex items-center justify-center"
          >
            {expanded ? (
              <ChevronDown className="w-4 h-4" aria-hidden="true" />
            ) : (
              <ChevronUp className="w-4 h-4" aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar player"
            className="p-2 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 min-h-[38px] min-w-[38px] flex items-center justify-center"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>
    </aside>
  );
}
