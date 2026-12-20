import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  Film,
  ImagePlus,
  Loader2,
  Play,
  RefreshCw,
  Square,
  Subtitles,
  Trash2,
  Upload,
  Volume2,
  X,
} from 'lucide-react';
import { isRateLimitCoolingDown, safeApiFetch } from '../lib/apiHelper';
import { formatBytes, formatDateTime, formatDuration } from '../lib/format';
import { useVideoDownload } from '../lib/videoDownload';
import {
  PageHeader,
  PanelSkeleton,
  StatusBanner,
  UI_BTN_PRIMARY,
  UI_BTN_SECONDARY,
  UI_CARD,
  UI_CARD_ACCENT,
  UI_INPUT,
  UI_INPUT_COMPACT,
  UI_WELL,
} from './ui';
import type {
  BookRecord,
  JobRecord,
  ProductionResourceEstimate,
  VideoAspectRatio,
  VideoCapabilitiesSnapshot,
  VideoCoverRecord,
  VideoFramingMode,
  VideoJobRecord,
  VideoOverlayOptions,
  VideoResolution,
  VideoVisualStyle,
} from '../types';

interface VideoStudioViewProps {
  books: BookRecord[];
  jobs: JobRecord[];
  preselectedJobId?: string | null;
  onClearPreselectedJob?: () => void;
}

type VideoSubTab = 'create' | 'list';

const DEFAULT_OVERLAYS: VideoOverlayOptions = {
  showTitle: false,
  showAuthor: false,
  showNarrator: false,
  showCollection: false,
  showBrandMark: false,
};

const ASPECT_RATIO_OPTIONS: Array<{
  id: VideoAspectRatio;
  label: string;
  hint: string;
}> = [
  { id: '16:9', label: '16:9 Horizontal', hint: 'YouTube e Desktop' },
  { id: '9:16', label: '9:16 Vertical', hint: 'Shorts, Reels e TikTok' },
  { id: '1:1', label: '1:1 Quadrado', hint: 'Feed e redes sociais' },
];

const FRAMING_OPTIONS: Array<{
  id: VideoFramingMode;
  label: string;
  description: string;
}> = [
  {
    id: 'fit',
    label: 'Ajustar imagem inteira',
    description: 'Mantém 100% da capa visível sem cortar títulos ou bordas.',
  },
  {
    id: 'blur',
    label: 'Desfocar fundo',
    description: 'Preenche as laterais com a própria capa desfocada em segundo plano.',
  },
  {
    id: 'fill',
    label: 'Preencher a tela',
    description: 'Amplia a capa para ocupar todo o quadro; pode recortar bordas conforme a proporção.',
  },
];

const VISUAL_STYLE_OPTIONS: Array<{
  id: VideoVisualStyle;
  label: string;
  description: string;
}> = [
  { id: 'cover_info_card', label: 'Capa + Card Editorial', description: 'Capa nítida com título, autor e selo do audiolivro.' },
  { id: 'static_cover', label: 'Capa Estática Pura', description: 'Mais leve e rápida para livros longos de até 80h.' },
  { id: 'animated_cover', label: 'Capa com Movimento Suave', description: 'Respiração visual contínua ao longo da narração.' },
  { id: 'audio_visualizer', label: 'Visualizador de Áudio', description: 'Ondas sonoras reais sincronizadas com a voz.' },
  { id: 'atmospheric', label: 'Atmosférico', description: 'Vinheta suave e contraste cinematográfico.' },
  { id: 'fantasy_adventure', label: 'Fantasia e Aventura', description: 'Paleta dourada quente com movimento envolvente.' },
  { id: 'terror_horror', label: 'Terror e Suspense', description: 'Atmosfera sombria de alto contraste.' },
  { id: 'romance_drama', label: 'Romance e Drama', description: 'Tonalidade acolhedora para histórias emocionais.' },
  { id: 'documental', label: 'Documental / Histórico', description: 'Apresentação sóbria para não-ficção e biografias.' },
  { id: 'cinematic', label: 'Cinematográfico Widescreen', description: 'Profundidade e enquadramento fílmico.' },
];

function estimateMp4SizeBytes(durationSec: number, resolution: VideoResolution): number {
  const safeDur = Math.max(1, durationSec);
  const perSec = resolution === '1080p' ? 26 * 1024 : 22 * 1024;
  return Math.round(safeDur * perSec + 512 * 1024);
}

function getVideoStatusLabel(status: VideoJobRecord['status']): string {
  switch (status) {
    case 'queued':
      return 'Aguardando arquivos';
    case 'rendering':
      return 'Convertendo vídeo';
    case 'verifying':
      return 'Vídeo em validação';
    case 'completed':
      return 'Vídeo pronto';
    case 'failed':
      return 'Falha na conversão';
    case 'cancelled':
      return 'Conversão cancelada';
  }
}

const CAPABILITIES_CACHE_TTL_MS = 60_000;
let cachedCapabilities: { value: VideoCapabilitiesSnapshot; fetchedAt: number } | null = null;

export function VideoStudioView({
  books,
  jobs,
  preselectedJobId,
  onClearPreselectedJob,
}: VideoStudioViewProps) {
  const [subTab, setSubTab] = useState<VideoSubTab>('create');
  const [capabilities, setCapabilities] = useState<VideoCapabilitiesSnapshot | null>(null);
  const [covers, setCovers] = useState<VideoCoverRecord[]>([]);
  const [videos, setVideos] = useState<VideoJobRecord[]>([]);
  const [loadingInit, setLoadingInit] = useState(true);

  const completedJobs = useMemo(
    () =>
      jobs.filter(
        (j) =>
          j.status === 'completed' &&
          j.finalVerified &&
          Boolean(j.finalDurationSec && j.finalDurationSec > 0.1)
      ),
    [jobs]
  );

  const booksById = useMemo(() => new Map(books.map((b) => [b.id, b])), [books]);

  const [selectedJobId, setSelectedJobId] = useState<string>('');
  const [selectedCoverId, setSelectedCoverId] = useState<string>('auto');
  const [aspectRatio, setAspectRatio] = useState<VideoAspectRatio>('16:9');
  const [resolution, setResolution] = useState<VideoResolution>('720p');
  const [framingMode, setFramingMode] = useState<VideoFramingMode>('fit');
  const [visualStyle, setVisualStyle] = useState<VideoVisualStyle>('cover_info_card');
  const [subtitlesEnabled, setSubtitlesEnabled] = useState<boolean>(false);
  const [overlays, setOverlays] = useState<VideoOverlayOptions>(DEFAULT_OVERLAYS);
  const [videoEstimate, setVideoEstimate] = useState<ProductionResourceEstimate | null>(null);

  const [customTitle, setCustomTitle] = useState('');
  const [customAuthor, setCustomAuthor] = useState('');
  const [customNarrator, setCustomNarrator] = useState('');
  const [customCollection, setCustomCollection] = useState('');

  const [uploadingCover, setUploadingCover] = useState(false);
  const [submittingVideo, setSubmittingVideo] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formNotice, setFormNotice] = useState<string | null>(null);
  const [playingVideoId, setPlayingVideoId] = useState<string | null>(null);
  const [videoPlaybackError, setVideoPlaybackError] = useState<{
    videoId: string;
    message: string;
  } | null>(null);
  const [lastDownloaded, setLastDownloaded] = useState<{
    videoId: string;
    fileName: string;
  } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [audioPreviewState, setAudioPreviewState] = useState<{
    status: 'idle' | 'checking' | 'ready' | 'error';
    previewUrl: string | null;
    durationSec: number | null;
    sizeBytes: number | null;
    error: string | null;
  }>({
    status: 'idle',
    previewUrl: null,
    durationSec: null,
    sizeBytes: null,
    error: null,
  });
  const [audioPlayError, setAudioPlayError] = useState<string | null>(null);

  const coverInputRef = useRef<HTMLInputElement | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const loadAllInFlightRef = useRef(false);
  const videoDownload = useVideoDownload();

  const loadAll = useCallback(async (forceCapabilities = false) => {
    if (loadAllInFlightRef.current) return;
    loadAllInFlightRef.current = true;
    try {
      const hasFreshCaps =
        !forceCapabilities &&
        cachedCapabilities &&
        Date.now() - cachedCapabilities.fetchedAt < CAPABILITIES_CACHE_TTL_MS;

      if (hasFreshCaps && cachedCapabilities) {
        setCapabilities(cachedCapabilities.value);
      }

      const [capRes, covRes, vidRes] = await Promise.all([
        hasFreshCaps
          ? Promise.resolve(null)
          : safeApiFetch<{ capabilities: VideoCapabilitiesSnapshot }>('/api/videos/capabilities'),
        safeApiFetch<{ covers: VideoCoverRecord[] }>('/api/videos/covers'),
        safeApiFetch<{ videos: VideoJobRecord[] }>('/api/videos'),
      ]);

      if (capRes?.ok && capRes.data?.capabilities) {
        cachedCapabilities = {
          value: capRes.data.capabilities,
          fetchedAt: Date.now(),
        };
        setCapabilities(capRes.data.capabilities);
      }
      if (covRes.ok && covRes.data?.covers) {
        setCovers(covRes.data.covers);
      }
      if (vidRes.ok && vidRes.data?.videos) {
        setVideos(vidRes.data.videos);
      }
    } finally {
      loadAllInFlightRef.current = false;
      setLoadingInit(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (preselectedJobId) {
      setSelectedJobId(preselectedJobId);
      setSubTab('create');
      onClearPreselectedJob?.();
    }
  }, [preselectedJobId, onClearPreselectedJob]);

  useEffect(() => {
    if (!selectedJobId && completedJobs.length > 0) {
      setSelectedJobId(completedJobs[0].id);
    }
  }, [selectedJobId, completedJobs]);

  useEffect(() => {
    if (selectedCoverId !== 'auto' && selectedCoverId && !covers.some((c) => c.id === selectedCoverId)) {
      setSelectedCoverId(covers[0]?.id || 'auto');
    }
  }, [selectedCoverId, covers]);

  const selectedJob = useMemo(
    () => completedJobs.find((j) => j.id === selectedJobId) ?? null,
    [completedJobs, selectedJobId]
  );

  useEffect(() => {
    if (!selectedJob) return;
    const book = booksById.get(selectedJob.bookId);
    setCustomTitle(selectedJob.bookTitle || book?.title || '');
    setCustomAuthor(selectedJob.bookAuthor || book?.author || '');
    setCustomNarrator(selectedJob.voiceName || '');
    setCustomCollection('');
  }, [selectedJob, booksById]);

  useEffect(() => {
    if (!selectedJob) {
      setVideoEstimate(null);
      return;
    }
    let cancelled = false;
    void safeApiFetch<{ estimate?: ProductionResourceEstimate }>('/api/videos/estimate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobId: selectedJob.id,
        resolution,
        visualStyle,
        subtitlesEnabled,
        durationSec: selectedJob.finalDurationSec ?? undefined,
      }),
    }).then((res) => {
      if (!cancelled && res.ok && res.data?.estimate) {
        setVideoEstimate(res.data.estimate);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [selectedJob, resolution, visualStyle, subtitlesEnabled]);

  useEffect(() => {
    if (!selectedJob) {
      setAudioPreviewState({
        status: 'idle',
        previewUrl: null,
        durationSec: null,
        sizeBytes: null,
        error: null,
      });
      setAudioPlayError(null);
      return;
    }

    let cancelled = false;
    setAudioPlayError(null);
    setAudioPreviewState({
      status: 'checking',
      previewUrl: null,
      durationSec: selectedJob.finalDurationSec ?? null,
      sizeBytes: selectedJob.finalSizeBytes ?? null,
      error: null,
    });

    void safeApiFetch<{
      ready: boolean;
      previewUrl: string;
      durationSec: number;
      sizeBytes: number;
      error?: string;
    }>(`/api/videos/audiobooks/${selectedJob.id}/audio-status`).then((res) => {
      if (cancelled) return;
      if (res.ok && res.data?.ready) {
        const basePreviewUrl =
          res.data.previewUrl || `/api/videos/audiobooks/${selectedJob.id}/audio-preview`;
        const versionToken = encodeURIComponent(
          `${selectedJob.updatedAt || '0'}-${res.data.sizeBytes ?? selectedJob.finalSizeBytes ?? 0}`
        );
        const sep = basePreviewUrl.includes('?') ? '&' : '?';
        setAudioPreviewState({
          status: 'ready',
          previewUrl: `${basePreviewUrl}${sep}v=${versionToken}`,
          durationSec: res.data.durationSec ?? selectedJob.finalDurationSec ?? null,
          sizeBytes: res.data.sizeBytes ?? selectedJob.finalSizeBytes ?? null,
          error: null,
        });
      } else {
        setAudioPreviewState({
          status: 'error',
          previewUrl: null,
          durationSec: null,
          sizeBytes: null,
          error:
            res.errorText ||
            res.data?.error ||
            'Não foi possível acessar o MP3 original do audiolivro para vídeo.',
        });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [selectedJob]);

  const selectedCover = useMemo(
    () => covers.find((c) => c.id === selectedCoverId) ?? null,
    [covers, selectedCoverId]
  );

  const hasActiveRender = useMemo(
    () =>
      videos.some(
        (v) => v.status === 'queued' || v.status === 'rendering' || v.status === 'verifying'
      ),
    [videos]
  );

  useEffect(() => {
    if (!hasActiveRender) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let backoffStep = 0;

    const scheduleNext = (delayMs: number) => {
      if (cancelled) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void pollOnce();
      }, delayMs);
    };

    const pollOnce = async () => {
      if (cancelled) return;
      if (typeof document !== 'undefined' && document.hidden) {
        scheduleNext(5000);
        return;
      }
      if (isRateLimitCoolingDown()) {
        backoffStep = Math.min(3, backoffStep + 1);
        scheduleNext(Math.min(30_000, 5000 * Math.pow(2, backoffStep)));
        return;
      }

      const res = await safeApiFetch<{ videos: VideoJobRecord[] }>('/api/videos', {
        retryOn429: false,
      });
      if (cancelled) return;

      if (res.ok && res.data?.videos) {
        backoffStep = 0;
        setVideos(res.data.videos);
        scheduleNext(3500);
        return;
      }

      if (res.status === 429 || res.rateLimited) {
        backoffStep = Math.min(3, backoffStep + 1);
        const delay = Math.min(
          30_000,
          Math.max(res.retryAfterMs || 6000, 4000 * Math.pow(2, backoffStep))
        );
        scheduleNext(delay);
        return;
      }

      scheduleNext(6000);
    };

    scheduleNext(3000);

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [hasActiveRender]);

  useEffect(() => {
    if (!capabilities) return;
    const currentRes = capabilities.supportedResolutions.find((r) => r.id === resolution);
    if (!currentRes?.available) {
      const firstAvail = capabilities.supportedResolutions.find((r) => r.available);
      if (firstAvail) setResolution(firstAvail.id);
    }
  }, [capabilities, resolution]);

  const activeDimensions = useMemo(() => {
    const resObj = capabilities?.supportedResolutions.find((r) => r.id === resolution);
    return (
      resObj?.dimensions[aspectRatio] ??
      (resolution === '1080p'
        ? aspectRatio === '9:16'
          ? { width: 1080, height: 1920 }
          : aspectRatio === '1:1'
            ? { width: 1080, height: 1080 }
            : { width: 1920, height: 1080 }
        : aspectRatio === '9:16'
          ? { width: 720, height: 1280 }
          : aspectRatio === '1:1'
            ? { width: 720, height: 720 }
            : { width: 1280, height: 720 })
    );
  }, [capabilities, resolution, aspectRatio]);

  const estimatedSizeBytes = useMemo(() => {
    const dur = selectedJob?.finalDurationSec ?? 0;
    return dur > 0 ? estimateMp4SizeBytes(dur, resolution) : 0;
  }, [selectedJob, resolution]);

  const estimatedRequiredDiskBytes = useMemo(
    () => (estimatedSizeBytes > 0 ? estimatedSizeBytes * 1.5 + 80 * 1024 * 1024 : 0),
    [estimatedSizeBytes]
  );

  const hasEnoughDisk =
    !capabilities ||
    estimatedRequiredDiskBytes === 0 ||
    capabilities.storage.freeBytes >= estimatedRequiredDiskBytes;

  const overlayCapabilityAvailable = Boolean(
    capabilities?.filters.drawtext && capabilities?.fontPath
  );

  const anyOverlayEnabled =
    overlays.showTitle ||
    overlays.showAuthor ||
    overlays.showNarrator ||
    overlays.showCollection ||
    overlays.showBrandMark;

  const handleCoverUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFormError(null);
    setFormNotice(null);
    setUploadingCover(true);

    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await safeApiFetch<{ cover: VideoCoverRecord; error?: string }>(
        '/api/videos/covers',
        {
          method: 'POST',
          body: fd,
        }
      );

      if (!res.ok || !res.data?.cover) {
        setFormError(
          res.errorText || res.data?.error || 'Não foi possível carregar a imagem de capa.'
        );
        return;
      }

      const newCover = res.data.cover;
      setCovers((prev) => [newCover, ...prev.filter((c) => c.id !== newCover.id)]);
      setSelectedCoverId(newCover.id);
      setFormNotice(
        `Capa carregada: ${newCover.originalFilename} (${newCover.width}×${newCover.height}).`
      );
    } finally {
      setUploadingCover(false);
      if (coverInputRef.current) coverInputRef.current.value = '';
    }
  };

  const handleDeleteCover = async (coverId: string) => {
    const res = await safeApiFetch('/api/videos/covers/' + coverId, { method: 'DELETE' });
    if (res.ok) {
      setCovers((prev) => {
        const next = prev.filter((c) => c.id !== coverId);
        if (selectedCoverId === coverId) {
          setSelectedCoverId(next[0]?.id || '');
        }
        return next;
      });
    }
  };

  const handleCreateVideo = async () => {
    setFormError(null);
    setFormNotice(null);

    if (!selectedJob) {
      setFormError('Selecione um audiolivro concluído para gerar o vídeo.');
      return;
    }

    setSubmittingVideo(true);
    try {
      const res = await safeApiFetch<{ video: VideoJobRecord; error?: string }>('/api/videos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobId: selectedJob.id,
          coverId: selectedCover ? selectedCover.id : 'auto',
          aspectRatio,
          resolution,
          framingMode,
          visualStyle,
          subtitlesEnabled,
          genre:
            selectedJob.soundtrackConfig?.genre ||
            selectedJob.soundtrackConfig?.categoryId ||
            selectedJob.directionConfig?.narrationStyleId ||
            undefined,
          title: customTitle.trim() || selectedJob.bookTitle,
          author: customAuthor.trim() || selectedJob.bookAuthor,
          narrator: customNarrator.trim() || selectedJob.voiceName,
          collectionName: customCollection.trim(),
          overlayOptions: overlays,
        }),
      });

      if (!res.ok || !res.data?.video) {
        setFormError(res.errorText || res.data?.error || 'Falha ao iniciar geração do vídeo.');
        return;
      }

      const created = res.data.video;
      setVideos((prev) => [created, ...prev]);
      setSubTab('list');
      setFormNotice('Renderização iniciada em fila dedicada. Acompanhe o progresso abaixo.');
    } finally {
      setSubmittingVideo(false);
    }
  };

  const handleCancelVideo = async (videoId: string) => {
    const res = await safeApiFetch<{ video: VideoJobRecord }>(`/api/videos/${videoId}/cancel`, {
      method: 'POST',
    });
    if (res.ok && res.data?.video) {
      setVideos((prev) => prev.map((v) => (v.id === videoId ? res.data!.video : v)));
    }
  };

  const handleRetryVideo = async (videoId: string) => {
    const res = await safeApiFetch<{ video: VideoJobRecord }>(`/api/videos/${videoId}/retry`, {
      method: 'POST',
    });
    if (res.ok && res.data?.video) {
      setVideos((prev) => prev.map((v) => (v.id === videoId ? res.data!.video : v)));
    }
  };

  const handleDeleteVideo = async (videoId: string) => {
    const res = await safeApiFetch(`/api/videos/${videoId}`, { method: 'DELETE' });
    if (res.ok) {
      if (playingVideoId === videoId) setPlayingVideoId(null);
      setConfirmDeleteId(null);
      setVideos((prev) => prev.filter((v) => v.id !== videoId));
    }
  };

  const handleCloneVersion = (video: VideoJobRecord) => {
    if (video.jobId && completedJobs.some((j) => j.id === video.jobId)) {
      setSelectedJobId(video.jobId);
    }
    if (video.coverId && covers.some((c) => c.id === video.coverId)) {
      setSelectedCoverId(video.coverId);
    } else {
      setSelectedCoverId('auto');
    }
    setAspectRatio(video.aspectRatio);
    setResolution(video.resolution);
    setFramingMode(video.framingMode);
    setVisualStyle(video.visualStyle ?? 'cover_info_card');
    setSubtitlesEnabled(Boolean(video.subtitlesEnabled));
    setOverlays(video.overlayOptions);
    setCustomTitle(video.title);
    setCustomAuthor(video.author);
    setCustomNarrator(video.narrator);
    setCustomCollection(video.collectionName);
    setSubTab('create');
  };

  const aspectMismatchWarning = useMemo(() => {
    if (!selectedCover || framingMode !== 'fill') return null;
    const coverRatio = selectedCover.width / Math.max(1, selectedCover.height);
    const targetRatio = activeDimensions.width / Math.max(1, activeDimensions.height);
    const ratioDelta = Math.abs(coverRatio - targetRatio) / Math.max(coverRatio, targetRatio);
    if (ratioDelta > 0.15) {
      return 'O modo "Preencher a tela" recortará partes da capa porque a proporção da imagem difere do formato escolhido. Use "Ajustar imagem inteira" ou "Desfocar fundo" para manter títulos e bordas intactos.';
    }
    return null;
  }, [selectedCover, framingMode, activeDimensions]);

  const acceptedFormatsString = useMemo(() => {
    const fmts = capabilities?.supportedFormats ?? ['jpg', 'jpeg', 'png'];
    return fmts.map((f) => `.${f}`).join(',');
  }, [capabilities]);

  if (loadingInit) {
    return (
      <div className="space-y-6" data-testid="video-studio-view">
        <PanelSkeleton lines={2} />
        <PanelSkeleton lines={5} />
      </div>
    );
  }

  return (
    <div className="space-y-6 sm:space-y-8" data-testid="video-studio-view">
      <PageHeader
        eyebrow="Estúdio de Vídeos MP4 com Capa Estática"
        title="Vídeos a partir dos seus audiolivros"
        description="Combine o MP3 completo de um audiolivro pronto com uma imagem de capa fixa em arquivo MP4 (H.264 + AAC) compatível com YouTube, redes sociais e dispositivos móveis."
        actions={
          <div className="inline-flex items-center gap-1 p-1 bg-slate-100 dark:bg-[#12161f] border border-slate-200 dark:border-slate-800 rounded-lg w-fit shrink-0">
            <button
              type="button"
              onClick={() => setSubTab('create')}
              className={`px-3.5 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap min-h-[36px] ${
                subTab === 'create'
                  ? 'bg-white dark:bg-[#1b2230] text-slate-900 dark:text-amber-200 shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              Criar vídeo com capa
            </button>
            <button
              type="button"
              onClick={() => setSubTab('list')}
              className={`px-3.5 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap min-h-[36px] font-mono tabular-nums ${
                subTab === 'list'
                  ? 'bg-white dark:bg-[#1b2230] text-slate-900 dark:text-amber-200 shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              Meus vídeos ({videos.length})
            </button>
          </div>
        }
      />

      {capabilities && !capabilities.ready && (
        <StatusBanner
          variant="error"
          title="Motor FFmpeg indisponível para renderização"
          message={capabilities.statusMessage}
        />
      )}

      {subTab === 'create' ? (
        completedJobs.length === 0 ? (
          <div className={`${UI_CARD} p-10 text-center space-y-3`}>
            <Film className="w-8 h-8 mx-auto text-slate-400 dark:text-slate-500" aria-hidden="true" />
            <h2 className="font-editorial text-xl font-semibold text-slate-900 dark:text-slate-100">
              Nenhum audiolivro concluído disponível ainda
            </h2>
            <p className="text-sm text-slate-600 dark:text-slate-400 max-w-md mx-auto">
              Conclua a geração de pelo menos um audiolivro em MP3 verificado na aba
              Importar/Produção para transformá-lo em vídeo com capa estática.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
            <div className="lg:col-span-7 space-y-6">
              <section className={`${UI_CARD} p-5 space-y-3`}>
                <label
                  htmlFor="video-audiobook-select"
                  className="block text-sm font-semibold text-slate-900 dark:text-slate-100"
                >
                  1. Selecionar audiolivro concluído (MP3 verificado)
                </label>
                <select
                  id="video-audiobook-select"
                  value={selectedJobId}
                  onChange={(e) => setSelectedJobId(e.target.value)}
                  className={UI_INPUT}
                >
                  {completedJobs.map((j) => (
                    <option key={j.id} value={j.id}>
                      {j.bookTitle || 'Audiolivro'} · {formatDuration(j.finalDurationSec)} ·{' '}
                      {j.voiceName} ({formatBytes(j.finalSizeBytes)})
                    </option>
                  ))}
                </select>
                {selectedJob && (
                  <div className="pt-2 space-y-2.5 border-t border-slate-100 dark:border-slate-800">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="inline-flex items-center gap-1.5 font-medium text-slate-700 dark:text-slate-200">
                        <Volume2 className="w-3.5 h-3.5 text-teal-700 dark:text-amber-400" />
                        <span>Prévia do áudio MP3 original (antes da conversão)</span>
                      </span>
                      <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        {formatDuration(audioPreviewState.durationSec ?? selectedJob.finalDurationSec)} ·{' '}
                        {formatBytes(audioPreviewState.sizeBytes ?? selectedJob.finalSizeBytes)}
                      </span>
                    </div>

                    {audioPreviewState.status === 'checking' && (
                      <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>Verificando leitura e integridade do MP3 original...</span>
                      </div>
                    )}

                    {audioPreviewState.status === 'error' && (
                      <div
                        role="alert"
                        className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/35 border border-red-200 dark:border-red-900/60 text-xs text-red-900 dark:text-red-200"
                      >
                        {audioPreviewState.error}
                      </div>
                    )}

                    {audioPreviewState.status === 'ready' && audioPreviewState.previewUrl && (
                      <div className="space-y-1.5">
                        <audio
                          ref={previewAudioRef}
                          key={audioPreviewState.previewUrl}
                          controls
                          preload="metadata"
                          src={audioPreviewState.previewUrl}
                          onPlay={() => {
                            setAudioPlayError(null);
                            setPlayingVideoId(null);
                          }}
                          onError={() => {
                            setAudioPlayError(
                              'Falha ao carregar a prévia do MP3 neste navegador. Verifique sua conexão e tente reproduzir novamente.'
                            );
                          }}
                          className="w-full h-10"
                          data-testid="video-source-audio-preview"
                        />
                        {audioPlayError ? (
                          <p className="text-xs text-red-700 dark:text-red-400">{audioPlayError}</p>
                        ) : (
                          <p className="text-[11px] text-emerald-700 dark:text-emerald-400">
                            Áudio MP3 pronto e reutilizado integralmente sem nova síntese.
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </section>

              <section className={`${UI_CARD} p-5 space-y-4`}>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      2. Imagem de capa estática
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Formatos aceitos:{' '}
                      {(capabilities?.supportedFormats ?? ['jpg', 'jpeg', 'png'])
                        .map((f) => f.toUpperCase())
                        .join(', ')}{' '}
                      (máx. 25 MB).
                    </p>
                  </div>

                  <input
                    ref={coverInputRef}
                    type="file"
                    accept={acceptedFormatsString}
                    onChange={handleCoverUpload}
                    className="hidden"
                    data-testid="cover-file-input"
                  />
                  <button
                    type="button"
                    disabled={uploadingCover}
                    onClick={() => coverInputRef.current?.click()}
                    className={UI_BTN_PRIMARY}
                  >
                    {uploadingCover ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                        <span>Validando imagem...</span>
                      </>
                    ) : (
                      <>
                        <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Enviar nova capa</span>
                      </>
                    )}
                  </button>
                </div>

                <div className="space-y-3">
                  <button
                    type="button"
                    onClick={() => setSelectedCoverId('auto')}
                    className={`w-full p-3.5 rounded-lg border text-left transition-colors flex items-center justify-between gap-3 ${
                      selectedCoverId === 'auto' || !selectedCover
                        ? 'border-teal-700 dark:border-amber-400 bg-teal-50/50 dark:bg-amber-500/10'
                        : 'border-slate-200 dark:border-slate-800 hover:border-slate-300'
                    }`}
                  >
                    <div>
                      <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        Capa editorial automática (recomendada se não houver imagem própria)
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                        Gera capa PNG em alta definição no estilo visual escolhido com título e autor do livro.
                      </p>
                    </div>
                    <span className="text-[11px] font-mono text-teal-700 dark:text-amber-300 shrink-0">
                      AUTO PNG
                    </span>
                  </button>

                  {covers.length === 0 ? (
                    <button
                      type="button"
                      onClick={() => coverInputRef.current?.click()}
                      className="w-full border border-dashed border-slate-300 dark:border-slate-700 rounded-xl p-5 text-center hover:border-teal-600 dark:hover:border-amber-400 transition-colors space-y-1.5"
                    >
                      <ImagePlus className="w-5 h-5 mx-auto text-slate-400" />
                      <p className="text-xs text-slate-600 dark:text-slate-300">
                        Opcional: clique aqui para enviar sua própria arte ou capa personalizada
                      </p>
                    </button>
                  ) : (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                      {covers.map((cov) => {
                        const active = cov.id === selectedCoverId;
                        return (
                          <div
                            key={cov.id}
                            className={`group relative rounded-lg border overflow-hidden transition-colors ${
                              active
                                ? 'border-teal-700 dark:border-amber-400 ring-2 ring-teal-700/20 dark:ring-amber-400/20'
                                : 'border-slate-200 dark:border-slate-800 hover:border-slate-400 dark:hover:border-slate-600'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => setSelectedCoverId(cov.id)}
                              className="w-full text-left block"
                            >
                              <div className="aspect-square bg-slate-100 dark:bg-slate-900 overflow-hidden">
                                <img
                                  src={`/api/videos/covers/${cov.id}/image`}
                                  alt={cov.originalFilename}
                                  className="w-full h-full object-cover"
                                />
                              </div>
                              <div className="p-2 bg-white dark:bg-[#0e1219]">
                                <p className="text-[11px] font-medium text-slate-800 dark:text-slate-200 truncate">
                                  {cov.originalFilename}
                                </p>
                                <p className="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                                  {cov.width}×{cov.height}
                                </p>
                              </div>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteCover(cov.id)}
                              title="Remover capa salva"
                              aria-label={`Remover capa ${cov.originalFilename}`}
                              className="absolute top-1.5 right-1.5 p-1 rounded bg-slate-950/75 text-white opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity hover:bg-red-600"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </section>

              <section className={`${UI_CARD} p-5 space-y-5`}>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  3. Formato, resolução e enquadramento
                </h2>

                <div className="space-y-2">
                  <span className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                    Proporção do vídeo
                  </span>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    {ASPECT_RATIO_OPTIONS.map((opt) => {
                      const active = aspectRatio === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setAspectRatio(opt.id)}
                          className={`p-3 rounded-lg border text-left transition-colors ${
                            active
                              ? 'border-teal-700 dark:border-amber-400 bg-teal-50/60 dark:bg-amber-500/10'
                              : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                          }`}
                        >
                          <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                            {opt.label}
                          </p>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                            {opt.hint}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-2">
                  <span className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                    Resolução real suportada pelo servidor
                  </span>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {(capabilities?.supportedResolutions ?? []).map((resOpt) => {
                      const active = resolution === resOpt.id;
                      const dims = resOpt.dimensions[aspectRatio];
                      return (
                        <button
                          key={resOpt.id}
                          type="button"
                          disabled={!resOpt.available}
                          onClick={() => setResolution(resOpt.id)}
                          className={`p-3 rounded-lg border text-left transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                            active
                              ? 'border-teal-700 dark:border-amber-400 bg-teal-50/60 dark:bg-amber-500/10'
                              : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                              {resOpt.label}
                            </span>
                            <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                              {dims.width}×{dims.height}
                            </span>
                          </div>
                          {!resOpt.available && resOpt.reason && (
                            <p className="text-[11px] text-amber-700 dark:text-amber-400 mt-1">
                              {resOpt.reason}
                            </p>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-2">
                  <span className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                    Ajuste da capa no quadro
                  </span>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    {FRAMING_OPTIONS.map((opt) => {
                      const active = framingMode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setFramingMode(opt.id)}
                          className={`p-3 rounded-lg border text-left transition-colors ${
                            active
                              ? 'border-teal-700 dark:border-amber-400 bg-teal-50/60 dark:bg-amber-500/10'
                              : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                          }`}
                        >
                          <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                            {opt.label}
                          </p>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
                            {opt.description}
                          </p>
                        </button>
                      );
                    })}
                  </div>

                  {aspectMismatchWarning && (
                    <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                      <span>{aspectMismatchWarning}</span>
                    </div>
                  )}
                </div>

                <div className="space-y-2.5 pt-2 border-t border-slate-100 dark:border-slate-800">
                  <span className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                    Estilo visual do vídeo (10 modos)
                  </span>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {VISUAL_STYLE_OPTIONS.map((opt) => {
                      const active = visualStyle === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setVisualStyle(opt.id)}
                          className={`p-2.5 rounded-lg border text-left transition-colors ${
                            active
                              ? 'border-teal-700 dark:border-amber-400 bg-teal-50/60 dark:bg-amber-500/10'
                              : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                          }`}
                        >
                          <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                            {opt.label}
                          </p>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                            {opt.description}
                          </p>
                        </button>
                      );
                    })}
                  </div>

                  <label className="flex items-start gap-2.5 p-3 rounded-lg border border-slate-200 dark:border-slate-800 cursor-pointer hover:bg-slate-50 dark:hover:bg-[#171c28]">
                    <input
                      type="checkbox"
                      checked={subtitlesEnabled}
                      onChange={(e) => setSubtitlesEnabled(e.target.checked)}
                      className="mt-0.5 rounded border-slate-300 text-teal-700 focus:ring-teal-700 dark:focus:ring-amber-400"
                    />
                    <div className="space-y-0.5">
                      <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 inline-flex items-center gap-1.5">
                        <Subtitles className="w-3.5 h-3.5 text-teal-700 dark:text-amber-400" />
                        <span>Gerar e embutir legendas sincronizadas fiéis ao livro (.ASS + .SRT)</span>
                      </span>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        Derivadas diretamente dos segmentos reais sintetizados e seus tempos exatos, sem inventar texto.
                      </p>
                    </div>
                  </label>
                </div>
              </section>

              <section className={`${UI_CARD} p-5 space-y-4`}>
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    4. Informações sobrepostas opcionais
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Todas desativadas por padrão (capa pura + áudio). Ative somente se desejar exibir
                    texto discreto no rodapé do vídeo.
                  </p>
                </div>

                {!overlayCapabilityAvailable ? (
                  <p className="text-xs text-amber-700 dark:text-amber-400">
                    Sobreposição de texto desabilitada porque o filtro drawtext ou fonte do sistema
                    não está disponível neste servidor.
                  </p>
                ) : (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                      {(
                        [
                          ['showTitle', 'Mostrar título do livro'],
                          ['showAuthor', 'Mostrar nome do autor'],
                          ['showNarrator', 'Mostrar narrador / voz'],
                          ['showCollection', 'Mostrar série ou coleção'],
                          ['showBrandMark', 'Marca discreta "Voz de Epona"'],
                        ] as Array<[keyof VideoOverlayOptions, string]>
                      ).map(([key, label]) => (
                        <label
                          key={key}
                          className="flex items-center gap-2.5 p-2.5 rounded-lg border border-slate-200 dark:border-slate-800 cursor-pointer hover:bg-slate-50 dark:hover:bg-[#171c28]"
                        >
                          <input
                            type="checkbox"
                            checked={overlays[key]}
                            onChange={(e) =>
                              setOverlays((prev) => ({ ...prev, [key]: e.target.checked }))
                            }
                            className="rounded border-slate-300 text-teal-700 focus:ring-teal-700 dark:focus:ring-amber-400"
                          />
                          <span className="text-slate-800 dark:text-slate-200 font-medium">
                            {label}
                          </span>
                        </label>
                      ))}
                    </div>

                    {anyOverlayEnabled && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-slate-100 dark:border-slate-800">
                        {overlays.showTitle && (
                          <div>
                            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                              Título exibido no vídeo
                            </label>
                            <input
                              type="text"
                              value={customTitle}
                              onChange={(e) => setCustomTitle(e.target.value)}
                              className={UI_INPUT_COMPACT}
                            />
                          </div>
                        )}
                        {overlays.showAuthor && (
                          <div>
                            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                              Autor exibido no vídeo
                            </label>
                            <input
                              type="text"
                              value={customAuthor}
                              onChange={(e) => setCustomAuthor(e.target.value)}
                              className={UI_INPUT_COMPACT}
                            />
                          </div>
                        )}
                        {overlays.showNarrator && (
                          <div>
                            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                              Narrador / voz exibida
                            </label>
                            <input
                              type="text"
                              value={customNarrator}
                              onChange={(e) => setCustomNarrator(e.target.value)}
                              className={UI_INPUT_COMPACT}
                            />
                          </div>
                        )}
                        {overlays.showCollection && (
                          <div>
                            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                              Série ou coleção
                            </label>
                            <input
                              type="text"
                              value={customCollection}
                              placeholder="Ex.: Crônicas de Arkham"
                              onChange={(e) => setCustomCollection(e.target.value)}
                              className={UI_INPUT_COMPACT}
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </>
                )}
              </section>
            </div>

            <aside className="lg:col-span-5 space-y-5 lg:sticky lg:top-24">
              <section className={`${UI_CARD_ACCENT} p-5 space-y-4`}>
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Pré-visualização fiel do vídeo
                  </h2>
                  <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    {aspectRatio} · {activeDimensions.width}×{activeDimensions.height}
                  </span>
                </div>

                <div className="bg-slate-950 rounded-xl p-3 flex items-center justify-center min-h-[240px]">
                  <div
                    className={`relative overflow-hidden bg-[#0b0e14] border border-slate-800 shadow-inner w-full ${
                      aspectRatio === '16:9'
                        ? 'aspect-video max-w-full'
                        : aspectRatio === '9:16'
                          ? 'aspect-[9/16] max-w-[200px]'
                          : 'aspect-square max-w-[270px]'
                    }`}
                  >
                    {selectedCover ? (
                      <>
                        {framingMode === 'blur' && (
                          <img
                            src={`/api/videos/covers/${selectedCover.id}/image`}
                            alt=""
                            aria-hidden="true"
                            className="absolute inset-0 w-full h-full object-cover blur-xl scale-110 brightness-75"
                          />
                        )}
                        <img
                          src={`/api/videos/covers/${selectedCover.id}/image`}
                          alt={selectedCover.originalFilename}
                          className={`relative w-full h-full ${
                            framingMode === 'fill' ? 'object-cover' : 'object-contain'
                          }`}
                        />
                      </>
                    ) : (
                      <div className="absolute inset-0 flex flex-col items-center justify-center text-slate-300 p-4 text-center gap-2 bg-gradient-to-br from-slate-900 via-[#121a28] to-slate-950">
                        <Film className="w-7 h-7 text-amber-400" />
                        <span className="text-xs font-editorial font-semibold">
                          {customTitle.trim() || selectedJob?.bookTitle || 'Capa Editorial Automática'}
                        </span>
                        <span className="text-[10px] text-slate-400">
                          Capa gerada automaticamente no estilo {VISUAL_STYLE_OPTIONS.find((s) => s.id === visualStyle)?.label}
                        </span>
                      </div>
                    )}

                    {anyOverlayEnabled && overlayCapabilityAvailable && (
                      <div className="absolute inset-x-0 bottom-0 bg-black/65 px-3 py-2 text-left space-y-0.5">
                        {overlays.showCollection && customCollection.trim() && (
                          <p className="text-[9px] uppercase tracking-wider font-semibold text-amber-400 truncate">
                            {customCollection.trim()}
                          </p>
                        )}
                        {overlays.showTitle && customTitle.trim() && (
                          <p className="text-xs font-semibold text-white truncate">
                            {customTitle.trim()}
                          </p>
                        )}
                        <div className="flex items-center justify-between gap-2 text-[10px] text-slate-200">
                          <span className="truncate">
                            {[
                              overlays.showAuthor ? customAuthor.trim() : '',
                              overlays.showNarrator && customNarrator.trim()
                                ? `Narração: ${customNarrator.trim()}`
                                : '',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                          {overlays.showBrandMark && (
                            <span className="shrink-0 text-[9px] text-slate-300/90 font-medium">
                              Voz de Epona
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-xs pt-2 border-t border-slate-100 dark:border-slate-800">
                  <div>
                    <dt className="text-slate-500 dark:text-slate-400">Audiolivro</dt>
                    <dd className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {selectedJob?.bookTitle || '—'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500 dark:text-slate-400">Capa selecionada</dt>
                    <dd className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {selectedCover ? selectedCover.originalFilename : 'Capa editorial automática'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500 dark:text-slate-400">Duração estimada</dt>
                    <dd className="font-mono tabular-nums font-semibold text-slate-900 dark:text-amber-300">
                      {formatDuration(selectedJob?.finalDurationSec)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500 dark:text-slate-400">Tamanho MP4 estimado</dt>
                    <dd className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                      {estimatedSizeBytes > 0 ? `~${formatBytes(estimatedSizeBytes)}` : '—'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500 dark:text-slate-400">Espaço necessário</dt>
                    <dd className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                      {estimatedRequiredDiskBytes > 0
                        ? formatBytes(estimatedRequiredDiskBytes)
                        : '—'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500 dark:text-slate-400">Disco livre no servidor</dt>
                    <dd
                      className={`font-mono tabular-nums font-semibold ${
                        hasEnoughDisk
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-red-700 dark:text-red-400'
                      }`}
                    >
                      {capabilities ? formatBytes(capabilities.storage.freeBytes) : '—'}
                    </dd>
                  </div>
                </dl>

                {videoEstimate && (
                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800 space-y-1 text-[11px]">
                    <div className="flex items-center justify-between font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      <span>Tempo estimado de renderização</span>
                      <strong>~{Math.round(videoEstimate.estimatedProcessingMinutes.videoMin)} min</strong>
                    </div>
                    {videoEstimate.warnings.map((w, idx) => (
                      <p key={idx} className="text-amber-800 dark:text-amber-300">
                        • {w}
                      </p>
                    ))}
                    {videoEstimate.blockers.map((b, idx) => (
                      <p key={idx} className="text-red-700 dark:text-red-300 font-semibold">
                        • {b}
                      </p>
                    ))}
                  </div>
                )}

                {formError && (
                  <StatusBanner
                    variant="error"
                    message={formError}
                    onDismiss={() => setFormError(null)}
                  />
                )}

                {formNotice && (
                  <StatusBanner
                    variant="success"
                    message={formNotice}
                    onDismiss={() => setFormNotice(null)}
                  />
                )}

                <button
                  type="button"
                  disabled={
                    submittingVideo ||
                    !capabilities?.ready ||
                    !selectedJob ||
                    audioPreviewState.status === 'error' ||
                    !hasEnoughDisk
                  }
                  onClick={handleCreateVideo}
                  data-testid="generate-video-button"
                  className={`${UI_BTN_PRIMARY} w-full`}
                >
                  {submittingVideo ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                      <span>Iniciando renderização...</span>
                    </>
                  ) : (
                    <>
                      <Film className="w-4 h-4" aria-hidden="true" />
                      <span>Gerar vídeo MP4 completo</span>
                    </>
                  )}
                </button>
              </section>

              {capabilities && (
                <section className={`${UI_WELL} p-4 space-y-2`}>
                  <p className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    Capacidade e limites reais da hospedagem
                  </p>
                  <ul className="space-y-1.5 text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
                    {capabilities.hostingLimitations.map((item, idx) => (
                      <li key={idx}>• {item}</li>
                    ))}
                  </ul>
                </section>
              )}
            </aside>
          </div>
        )
      ) : (
        <section className="space-y-4" data-testid="my-videos-section">
          {videos.length === 0 ? (
            <div className={`${UI_CARD} p-10 text-center space-y-3`}>
              <Film className="w-8 h-8 mx-auto text-slate-400 dark:text-slate-500" aria-hidden="true" />
              <h2 className="font-editorial text-xl font-semibold text-slate-900 dark:text-slate-100">
                Nenhum vídeo MP4 gerado ainda
              </h2>
              <p className="text-sm text-slate-600 dark:text-slate-400 max-w-md mx-auto">
                Use a aba &ldquo;Criar vídeo com capa&rdquo; para transformar qualquer audiolivro
                concluído em um vídeo MP4 para reprodução e download.
              </p>
              <button
                type="button"
                onClick={() => setSubTab('create')}
                className={UI_BTN_PRIMARY}
              >
                Criar primeiro vídeo
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              {videos.map((video) => {
                const isReady = video.status === 'completed' && video.outputVerified;
                const isRunning =
                  video.status === 'queued' ||
                  video.status === 'rendering' ||
                  video.status === 'verifying';
                const isDownloading = videoDownload.downloadingVideoId === video.id;
                const dlError =
                  videoDownload.error?.videoId === video.id ? videoDownload.error : null;

                return (
                  <article
                    key={video.id}
                    className={`${UI_CARD} p-5 space-y-4`}
                  >
                    <div className="flex flex-col sm:flex-row gap-4 justify-between">
                      <div className="flex gap-4 min-w-0">
                        <div className="w-20 h-20 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-950 overflow-hidden shrink-0 flex items-center justify-center">
                          {video.coverId ? (
                            <img
                              src={`/api/videos/covers/${video.coverId}/image`}
                              alt={video.title}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <Film className="w-6 h-6 text-slate-500" />
                          )}
                        </div>

                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="font-editorial text-lg font-semibold text-slate-900 dark:text-slate-50 truncate">
                              {video.title}
                            </h3>
                            <span
                              className={`text-[11px] font-semibold px-2 py-0.5 rounded border ${
                                isReady
                                  ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/60'
                                  : isRunning
                                    ? 'bg-teal-50 dark:bg-amber-500/10 text-teal-800 dark:text-amber-300 border-teal-200 dark:border-amber-500/30'
                                    : 'bg-red-50 dark:bg-red-950/35 text-red-700 dark:text-red-300 border-red-200 dark:border-red-900/60'
                              }`}
                            >
                              {getVideoStatusLabel(video.status)}
                            </span>
                          </div>

                          <p className="text-xs text-slate-600 dark:text-slate-400">
                            {video.author ? `${video.author} · ` : ''}
                            Criado em {formatDateTime(video.createdAt)}
                          </p>

                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 pt-0.5">
                            <span>{video.aspectRatio}</span>
                            <span>
                              {video.resolution} ({video.width}×{video.height})
                            </span>
                            <span>
                              {VISUAL_STYLE_OPTIONS.find((s) => s.id === video.visualStyle)?.label ||
                                video.visualStyle ||
                                'Capa estática'}
                            </span>
                            {video.subtitlesEnabled && (
                              <span className="text-teal-700 dark:text-amber-300">Legendas SRT</span>
                            )}
                            <span>
                              {formatDuration(video.outputDurationSec ?? video.sourceDurationSec)}
                            </span>
                            {video.outputSizeBytes && (
                              <span>{formatBytes(video.outputSizeBytes)}</span>
                            )}
                            {video.videoCodec && video.audioCodec && (
                              <span className="uppercase">
                                {video.videoCodec}/{video.audioCodec}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-start gap-2 shrink-0">
                        {confirmDeleteId === video.id ? (
                          <div className="flex items-center gap-2 bg-red-50 dark:bg-red-950/35 border border-red-200 dark:border-red-900/60 rounded-lg px-2.5 py-1.5 text-xs">
                            <span className="text-red-900 dark:text-red-200">
                              Excluir só este vídeo?
                            </span>
                            <button
                              type="button"
                              onClick={() => handleDeleteVideo(video.id)}
                              className="px-2 py-1 font-semibold bg-red-700 text-white rounded hover:bg-red-800"
                            >
                              Sim
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="px-2 py-1 font-medium text-slate-700 dark:text-slate-300 hover:underline"
                            >
                              Não
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(video.id)}
                            title="Excluir apenas este vídeo MP4 (preserva o audiolivro original)"
                            className="p-2 text-slate-400 hover:text-red-600 dark:hover:text-red-400 rounded-lg transition-colors"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </div>

                    {isRunning && (
                      <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800 space-y-2">
                        <div className="flex items-center justify-between gap-2 text-xs font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          <span className="inline-flex items-center gap-2 font-sans font-medium">
                            <Loader2 className="w-3.5 h-3.5 animate-spin text-teal-700 dark:text-amber-400" />
                            <span>
                              {video.status === 'verifying'
                                ? 'Vídeo em validação (sincronia, codecs e cabeçalho)...'
                                : video.status === 'queued'
                                  ? 'Aguardando arquivos na fila de conversão...'
                                  : video.progressPercent <= 3
                                    ? 'Preparando áudio e imagem...'
                                    : 'Convertendo vídeo MP4 com capa estática...'}
                            </span>
                          </span>
                          <div className="flex items-center gap-3">
                            <span>
                              {Math.round(video.progressPercent)}%
                              {video.chunksTotal > 1
                                ? ` · Bloco ${video.chunksCompleted}/${video.chunksTotal}`
                                : ''}{' '}
                              ({formatDuration(video.encodedTimeSec)} /{' '}
                              {formatDuration(video.sourceDurationSec)})
                            </span>
                            <button
                              type="button"
                              onClick={() => handleCancelVideo(video.id)}
                              className="inline-flex items-center gap-1 font-sans text-xs font-semibold text-red-600 dark:text-red-400 hover:underline"
                            >
                              <Square className="w-3 h-3" />
                              <span>Cancelar</span>
                            </button>
                          </div>
                        </div>
                        <div className="h-2 w-full bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                          <div
                            className="h-full bg-teal-700 dark:bg-amber-400 transition-all duration-300"
                            style={{ width: `${Math.max(2, Math.round(video.progressPercent))}%` }}
                          />
                        </div>
                      </div>
                    )}

                    {(video.status === 'failed' || video.status === 'cancelled') && (
                      <div className="p-3.5 rounded-lg bg-red-50 dark:bg-red-950/35 border border-red-200 dark:border-red-900/60 text-xs text-red-900 dark:text-red-200 flex flex-wrap items-center justify-between gap-3">
                        <div className="space-y-0.5">
                          <p className="font-semibold">
                            {video.status === 'cancelled'
                              ? 'Conversão de vídeo cancelada'
                              : 'Falha na conversão do vídeo MP4'}
                          </p>
                          <p>
                            {video.errorMessage || 'O audiolivro MP3 original permanece intacto.'}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleRetryVideo(video.id)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 font-semibold bg-red-700 text-white hover:bg-red-800 rounded-lg"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          <span>Tentar novamente</span>
                        </button>
                      </div>
                    )}

                    {isDownloading && (
                      <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800 space-y-1.5">
                        <div className="flex items-center justify-between text-xs font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          <span>Baixando MP4 em blocos verificados...</span>
                          <div className="flex items-center gap-3">
                            <span>
                              {videoDownload.progress?.percent != null
                                ? `${videoDownload.progress.percent}% (${formatBytes(videoDownload.progress.loadedBytes)} / ${formatBytes(videoDownload.progress.totalBytes)})`
                                : formatBytes(videoDownload.progress?.loadedBytes)}
                            </span>
                            <button
                              type="button"
                              onClick={videoDownload.cancelDownload}
                              className="font-sans font-semibold text-red-600 dark:text-red-400 hover:underline"
                            >
                              Interromper
                            </button>
                          </div>
                        </div>
                        <div className="h-1.5 w-full bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                          <div
                            className="h-full bg-teal-700 dark:bg-amber-400 transition-all duration-150"
                            style={{ width: `${videoDownload.progress?.percent ?? 5}%` }}
                          />
                        </div>
                      </div>
                    )}

                    {lastDownloaded?.videoId === video.id && !isDownloading && !dlError && (
                      <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/35 border border-emerald-200 dark:border-emerald-800/60 text-xs text-emerald-800 dark:text-emerald-300 flex items-center gap-2">
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                        <span>Download concluído e verificado: {lastDownloaded.fileName}</span>
                      </div>
                    )}

                    {dlError && (
                      <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/35 border border-red-200 dark:border-red-900/60 text-xs text-red-900 dark:text-red-200 flex flex-wrap items-center justify-between gap-2">
                        <span>Falha no download: {dlError.message}</span>
                        <button
                          type="button"
                          onClick={async () => {
                            setLastDownloaded(null);
                            const completedName = await videoDownload.startDownload(
                              video.id,
                              video.title
                            );
                            if (completedName) {
                              setLastDownloaded({ videoId: video.id, fileName: completedName });
                            }
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 font-semibold bg-red-700 text-white rounded hover:bg-red-800"
                        >
                          <RefreshCw className="w-3 h-3" />
                          <span>Tentar novamente</span>
                        </button>
                      </div>
                    )}

                    {isReady && playingVideoId === video.id && (
                      <div className="space-y-2">
                        <div className="rounded-xl overflow-hidden border border-slate-200 dark:border-slate-800 bg-black">
                          <video
                            key={`${video.id}-${video.updatedAt || '0'}-${video.outputSizeBytes ?? 0}`}
                            controls
                            playsInline
                            preload="metadata"
                            src={`/api/videos/${video.id}/stream?v=${encodeURIComponent(
                              `${video.updatedAt || '0'}-${video.outputSizeBytes ?? 0}`
                            )}`}
                            onPlay={() => {
                              previewAudioRef.current?.pause();
                              if (videoPlaybackError?.videoId === video.id) {
                                setVideoPlaybackError(null);
                              }
                            }}
                            onLoadedMetadata={() => {
                              if (videoPlaybackError?.videoId === video.id) {
                                setVideoPlaybackError(null);
                              }
                            }}
                            onError={() => {
                              setVideoPlaybackError({
                                videoId: video.id,
                                message:
                                  'Não foi possível transmitir o vídeo MP4 para reprodução neste player. Verifique sua conexão ou utilize "Baixar MP4" para assistir localmente.',
                              });
                            }}
                            className="w-full max-h-[420px] mx-auto"
                            data-testid={`mp4-player-${video.id}`}
                          />
                        </div>
                        {videoPlaybackError?.videoId === video.id && (
                          <div
                            role="alert"
                            className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/35 border border-red-200 dark:border-red-900/60 text-xs text-red-900 dark:text-red-200 flex items-center justify-between gap-2"
                          >
                            <span>{videoPlaybackError.message}</span>
                            <button
                              type="button"
                              onClick={() => {
                                setVideoPlaybackError(null);
                                setPlayingVideoId(null);
                                setTimeout(() => setPlayingVideoId(video.id), 50);
                              }}
                              className="px-2.5 py-1 font-semibold bg-red-700 text-white rounded hover:bg-red-800 shrink-0"
                            >
                              Recarregar player
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2.5 pt-2 border-t border-slate-100 dark:border-slate-800">
                      {isReady && (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              previewAudioRef.current?.pause();
                              setVideoPlaybackError(null);
                              setPlayingVideoId((prev) => (prev === video.id ? null : video.id));
                            }}
                            className={UI_BTN_PRIMARY}
                          >
                            <Play className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>
                              {playingVideoId === video.id ? 'Fechar player' : 'Reproduzir MP4'}
                            </span>
                          </button>

                          <button
                            type="button"
                            disabled={isDownloading}
                            onClick={async () => {
                              setLastDownloaded(null);
                              const completedName = await videoDownload.startDownload(
                                video.id,
                                video.title
                              );
                              if (completedName) {
                                setLastDownloaded({ videoId: video.id, fileName: completedName });
                              }
                            }}
                            className={UI_BTN_SECONDARY}
                          >
                            {isDownloading ? (
                              <>
                                <Loader2 className="w-3.5 h-3.5 animate-spin text-teal-700 dark:text-amber-400" aria-hidden="true" />
                                <span>
                                  {videoDownload.progress?.percent != null
                                    ? `Baixando ${videoDownload.progress.percent}%`
                                    : 'Baixando...'}
                                </span>
                              </>
                            ) : (
                              <>
                                <Download className="w-3.5 h-3.5 text-teal-700 dark:text-amber-400" aria-hidden="true" />
                                <span>Baixar MP4</span>
                              </>
                            )}
                          </button>
                        </>
                      )}

                      {isReady && video.subtitlesEnabled && (
                        <a
                          href={`/api/videos/${video.id}/subtitles.srt`}
                          download
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-800 dark:text-slate-100 bg-slate-100 dark:bg-[#191f2c] border border-slate-300 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-[#222a3a] rounded-lg transition-colors min-h-[38px]"
                        >
                          <Subtitles className="w-3.5 h-3.5 text-teal-700 dark:text-amber-400" />
                          <span>Baixar legendas .SRT</span>
                        </a>
                      )}

                      <button
                        type="button"
                        onClick={() => handleCloneVersion(video)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors min-h-[38px]"
                      >
                        <Copy className="w-3.5 h-3.5" />
                        <span>Gerar outra versão</span>
                      </button>

                      {isReady && (
                        <span className="ml-auto inline-flex items-center gap-1 text-[11px] text-emerald-700 dark:text-emerald-400">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>Disponível para reprodução e download</span>
                        </span>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
