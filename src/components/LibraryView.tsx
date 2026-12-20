import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Award,
  BookOpen,
  CheckCircle2,
  Clock,
  Download,
  Film,
  FolderPlus,
  Headphones,
  Loader2,
  Music,
  Play,
  RefreshCw,
  Search,
  Star,
  Trash2,
  Users,
  Wrench,
  X,
} from 'lucide-react';
import { safeApiFetch } from '../lib/apiHelper';
import type { JobDownloadState } from '../lib/download';
import {
  formatBytes,
  formatDateTime,
  formatDuration,
  formatNumber,
  getJobStatusLabel,
} from '../lib/format';
import type { BookRecord, BookSeriesRecord, JobRecord } from '../types';
import { EponaCelticEmblem } from './EponaCelticEmblem';
import { RecoverableProductionsPanel } from './RecoverableProductionsPanel';
import {
  ConfirmModal,
  UI_BTN_PRIMARY,
  UI_BTN_SECONDARY,
  UI_CARD,
  UI_CARD_ACCENT,
  UI_INPUT,
  UI_INPUT_COMPACT,
} from './ui';

interface LibraryViewProps {
  books: BookRecord[];
  jobs: JobRecord[];
  downloadState: JobDownloadState;
  onStartNewImport: () => void;
  onConvertBook: (book: BookRecord) => void;
  onInspectJob: (jobId: string) => void;
  onOpenCompletion: (job: JobRecord) => void;
  onPlayJob: (job: JobRecord) => void;
  onResumeJob: (jobId: string) => Promise<void>;
  onReassembleJob: (jobId: string) => Promise<void>;
  onDeleteJob: (jobId: string) => Promise<void>;
  onDeleteBook: (bookId: string) => Promise<void>;
  onRefreshBooks?: () => Promise<void>;
  onCreateVideo?: (jobId: string) => void;
  onOpenRecovery?: () => void;
}

type FilterMode = 'all' | 'ready' | 'active' | 'books' | 'favorites';

const EDITORIAL_COVERS = [
  {
    thumb: '/api/covers/preset/teal',
    fallback: '/src/assets/images/cover_literary_teal_1796942225875.jpg',
  },
  {
    thumb: '/api/covers/preset/indigo',
    fallback: '/src/assets/images/cover_literary_indigo_1796942225893.jpg',
  },
  {
    thumb: '/api/covers/preset/slate',
    fallback: '/src/assets/images/cover_literary_slate_1796942225397.jpg',
  },
];

function getDeterministicCoverIndex(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % EDITORIAL_COVERS.length;
}

function EditorialCoverThumb({
  title,
  badge,
  seed,
  size = 'md',
}: {
  title: string;
  badge: string;
  seed: string;
  size?: 'sm' | 'md';
}) {
  const [imgStage, setImgStage] = useState<'thumb' | 'fallback' | 'failed'>('thumb');
  const cover = EDITORIAL_COVERS[getDeterministicCoverIndex(seed)];
  const dims = size === 'sm' ? 'w-16 h-20' : 'w-20 h-28';

  return (
    <div
      aria-hidden="true"
      className={`${dims} relative rounded-lg border border-slate-800 dark:border-amber-500/30 bg-slate-900 overflow-hidden shrink-0 select-none`}
    >
      {imgStage !== 'failed' && (
        <img
          src={imgStage === 'thumb' ? cover.thumb : cover.fallback}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() =>
            setImgStage((prev) => (prev === 'thumb' ? 'fallback' : 'failed'))
          }
          className="absolute inset-0 w-full h-full object-cover opacity-55"
        />
      )}
      <div className="absolute inset-0 bg-gradient-to-t from-slate-950/95 via-slate-950/55 to-slate-900/40" />
      <div className="relative h-full p-2 flex flex-col justify-between text-slate-50">
        <div className="flex items-center justify-between gap-1">
          <span className="text-[9px] font-mono uppercase tracking-wider text-amber-300/95">
            {badge}
          </span>
          <EponaCelticEmblem className="w-3 h-3 text-amber-300/80 shrink-0" />
        </div>
        <span className="font-editorial text-[11px] font-semibold leading-tight line-clamp-3 text-white">
          {title}
        </span>
      </div>
    </div>
  );
}

export function LibraryView({
  books,
  jobs,
  downloadState,
  onStartNewImport,
  onConvertBook,
  onInspectJob,
  onOpenCompletion,
  onPlayJob,
  onResumeJob,
  onReassembleJob,
  onDeleteJob,
  onDeleteBook,
  onRefreshBooks,
  onCreateVideo,
  onOpenRecovery,
}: LibraryViewProps) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<FilterMode>('all');
  const [seriesList, setSeriesList] = useState<BookSeriesRecord[]>([]);
  const [selectedSeriesId, setSelectedSeriesId] = useState<string>('all');
  const [newSeriesName, setNewSeriesName] = useState('');
  const [showNewSeries, setShowNewSeries] = useState(false);
  const [readingBook, setReadingBook] = useState<{
    book: BookRecord;
    fullText: string;
    nextOffset: number;
    hasMore: boolean;
    totalChars: number;
    loadingMore: boolean;
  } | null>(null);
  const [loadingText, setLoadingText] = useState(false);
  const [heroImgStage, setHeroImgStage] = useState<'thumb' | 'fallback' | 'failed'>('thumb');

  const [confirmDelete, setConfirmDelete] = useState<{
    type: 'job' | 'book';
    id: string;
    title: string;
  } | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);

  const loadSeries = useCallback(async () => {
    const res = await safeApiFetch<{ series: BookSeriesRecord[] }>('/api/series');
    if (res.ok && res.data) {
      setSeriesList(res.data.series || []);
    }
  }, []);

  useEffect(() => {
    void loadSeries();
  }, [loadSeries]);

  const normalizedQuery = search.trim().toLowerCase();
  const booksById = useMemo(() => new Map(books.map((b) => [b.id, b])), [books]);

  const filteredJobs = useMemo(() => {
    return jobs.filter((j) => {
      if (filter === 'books') return false;
      if (filter === 'ready' && !(j.status === 'completed' && j.finalVerified)) return false;
      if (filter === 'active' && j.status === 'completed') return false;
      const parentBook = booksById.get(j.bookId);
      if (filter === 'favorites' && !parentBook?.isFavorite) return false;
      if (selectedSeriesId !== 'all' && parentBook?.seriesId !== selectedSeriesId) return false;

      if (!normalizedQuery) return true;
      return (
        (j.bookTitle || '').toLowerCase().includes(normalizedQuery) ||
        (j.bookAuthor || '').toLowerCase().includes(normalizedQuery) ||
        j.voiceName.toLowerCase().includes(normalizedQuery)
      );
    });
  }, [jobs, filter, normalizedQuery, booksById, selectedSeriesId]);

  const filteredBooks = useMemo(() => {
    if (filter === 'ready' || filter === 'active') return [];
    return books.filter((b) => {
      if (filter === 'favorites' && !b.isFavorite) return false;
      if (selectedSeriesId !== 'all' && b.seriesId !== selectedSeriesId) return false;
      if (!normalizedQuery) return true;
      return (
        b.title.toLowerCase().includes(normalizedQuery) ||
        b.author.toLowerCase().includes(normalizedQuery) ||
        b.sourceFormat.toLowerCase().includes(normalizedQuery)
      );
    });
  }, [books, filter, normalizedQuery, selectedSeriesId]);

  const readyCount = jobs.filter((j) => j.status === 'completed' && j.finalVerified).length;

  const handleOpenReader = async (book: BookRecord) => {
    setLoadingText(true);
    try {
      const res = await safeApiFetch<{
        text: string;
        nextOffset: number | null;
        hasMore: boolean;
        totalChars: number;
      }>(`/api/books/${book.id}/text-chunk?offset=0&limit=80000`);
      if (!res.ok || !res.data) {
        const legacyRes = await safeApiFetch<{ fullText?: string }>(
          `/api/books/${book.id}?includeText=1`
        );
        if (!legacyRes.ok || !legacyRes.data) return;
        const text = legacyRes.data.fullText || book.previewStart;
        setReadingBook({
          book,
          fullText: text,
          nextOffset: text.length,
          hasMore: false,
          totalChars: text.length,
          loadingMore: false,
        });
        return;
      }
      const initialText = res.data.text || book.previewStart;
      setReadingBook({
        book,
        fullText: initialText,
        nextOffset: res.data.nextOffset ?? initialText.length,
        hasMore: Boolean(res.data.hasMore),
        totalChars: res.data.totalChars || initialText.length,
        loadingMore: false,
      });
    } finally {
      setLoadingText(false);
    }
  };

  const handleLoadMoreReaderText = async () => {
    if (!readingBook || !readingBook.hasMore || readingBook.loadingMore) return;
    const targetBookId = readingBook.book.id;
    const offset = readingBook.nextOffset;
    setReadingBook((prev) => (prev ? { ...prev, loadingMore: true } : prev));
    try {
      const res = await safeApiFetch<{
        text: string;
        nextOffset: number | null;
        hasMore: boolean;
        totalChars: number;
      }>(`/api/books/${targetBookId}/text-chunk?offset=${offset}&limit=80000`);
      if (!res.ok || !res.data) {
        setReadingBook((prev) => (prev ? { ...prev, loadingMore: false } : prev));
        return;
      }
      setReadingBook((prev) => {
        if (!prev || prev.book.id !== targetBookId) return prev;
        const appended = res.data!.text || '';
        const merged = prev.fullText + appended;
        return {
          ...prev,
          fullText: merged,
          nextOffset: res.data!.nextOffset ?? merged.length,
          hasMore: Boolean(res.data!.hasMore),
          totalChars: res.data!.totalChars || prev.totalChars,
          loadingMore: false,
        };
      });
    } catch {
      setReadingBook((prev) => (prev ? { ...prev, loadingMore: false } : prev));
    }
  };

  const handleToggleFavorite = async (book: BookRecord) => {
    const res = await safeApiFetch(`/api/books/${book.id}/metadata`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isFavorite: !book.isFavorite }),
    });
    if (res.ok) {
      await onRefreshBooks?.();
    }
  };

  const handleAssignSeries = async (bookId: string, seriesId: string) => {
    const res = await safeApiFetch(`/api/books/${bookId}/metadata`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seriesId: seriesId || null }),
    });
    if (res.ok) {
      await onRefreshBooks?.();
    }
  };

  const handleCreateSeries = async () => {
    if (!newSeriesName.trim()) return;
    const res = await safeApiFetch<{ series: BookSeriesRecord[] }>('/api/series', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: newSeriesName.trim() }),
    });
    if (res.ok && res.data) {
      setSeriesList(res.data.series || []);
      setNewSeriesName('');
      setShowNewSeries(false);
    }
  };

  const executeConfirmedDelete = async () => {
    if (!confirmDelete) return;
    setDeletingBusy(true);
    try {
      if (confirmDelete.type === 'job') {
        await onDeleteJob(confirmDelete.id);
      } else {
        await onDeleteBook(confirmDelete.id);
      }
      setConfirmDelete(null);
    } finally {
      setDeletingBusy(false);
    }
  };

  return (
    <div className="space-y-10">
      {/* Editorial Hero Presentation */}
      <section className={`${UI_CARD_ACCENT} overflow-hidden`}>
        <div className="grid grid-cols-1 lg:grid-cols-12 items-stretch">
          <div className="lg:col-span-6 p-6 sm:p-10 flex flex-col justify-between gap-6">
            <div className="space-y-4">
              <p className="inline-flex items-center gap-2 text-xs font-medium text-teal-800 dark:text-amber-400 tracking-wide">
                <EponaCelticEmblem className="w-4 h-4 shrink-0" />
                <span>Estúdio editorial de audiolivros</span>
              </p>
              <h1 className="font-editorial text-3xl sm:text-4xl font-semibold text-slate-900 dark:text-slate-50 leading-tight text-balance">
                Transforme livros existentes em audiolivros completos e vídeos MP4.
              </h1>
              <p className="text-sm sm:text-base text-slate-600 dark:text-slate-300 leading-relaxed max-w-xl">
                Importe PDF, EPUB, DOCX, TXT, Markdown ou HTML mantendo 100% da obra original.
                Configure narração contínua, dublagem por personagens, trilha sonora adaptativa e
                exportação em MP3 único ou vídeo MP4 com capa.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-4 pt-1">
              <button type="button" onClick={onStartNewImport} className={`${UI_BTN_PRIMARY} px-5 min-h-[44px]`}>
                Importar livro e produzir
              </button>
              <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                {formatNumber(books.length)} livro(s) · {formatNumber(readyCount)} audiolivro(s) pronto(s)
              </span>
            </div>
          </div>

          <div className="lg:col-span-6 relative min-h-[220px] lg:min-h-[310px] bg-slate-900">
            {heroImgStage !== 'failed' && (
              <img
                src={
                  heroImgStage === 'thumb'
                    ? '/api/covers/preset/banner'
                    : '/src/assets/images/epona_studio_banner_1796942226501.jpg'
                }
                alt="Mesa de estúdio literário com livro aberto e microfone condensador para gravação de audiolivros"
                decoding="async"
                referrerPolicy="no-referrer"
                onError={() =>
                  setHeroImgStage((prev) => (prev === 'thumb' ? 'fallback' : 'failed'))
                }
                className="w-full h-full object-cover lg:absolute lg:inset-0"
              />
            )}
            <div
              aria-hidden="true"
              className="absolute inset-0 bg-gradient-to-t from-slate-950/90 via-slate-950/35 to-slate-950/10"
            />
            <div className="absolute bottom-4 left-5 right-5 text-xs text-slate-100/95 flex flex-wrap items-center justify-between gap-2">
              <span>Texto integral preservado · Checkpoints no servidor · MP3 contínuo</span>
            </div>
          </div>
        </div>

        {/* Clean 4-column editorial capabilities bar (factual, zero fake numbers) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 dark:divide-slate-800/90 border-t border-slate-200 dark:border-slate-800/90 bg-slate-50/70 dark:bg-[#0e121a]">
          <div className="p-4 flex items-start gap-3">
            <BookOpen className="w-4 h-4 text-teal-700 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="text-xs space-y-0.5">
              <p className="font-semibold text-slate-900 dark:text-slate-100">Leitura integral</p>
              <p className="text-slate-500 dark:text-slate-400 leading-snug">
                Extração nativa ou OCR sem resumir nem alterar o livro.
              </p>
            </div>
          </div>
          <div className="p-4 flex items-start gap-3">
            <Users className="w-4 h-4 text-teal-700 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="text-xs space-y-0.5">
              <p className="font-semibold text-slate-900 dark:text-slate-100">Vozes e dublagem</p>
              <p className="text-slate-500 dark:text-slate-400 leading-snug">
                Direção narrativa e atribuição de vozes por personagem.
              </p>
            </div>
          </div>
          <div className="p-4 flex items-start gap-3">
            <Music className="w-4 h-4 text-teal-700 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="text-xs space-y-0.5">
              <p className="font-semibold text-slate-900 dark:text-slate-100">Trilha sincronizada</p>
              <p className="text-slate-500 dark:text-slate-400 leading-snug">
                Ducking vocal contínuo encerrando no tempo exato da narração.
              </p>
            </div>
          </div>
          <div className="p-4 flex items-start gap-3">
            <Film className="w-4 h-4 text-teal-700 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="text-xs space-y-0.5">
              <p className="font-semibold text-slate-900 dark:text-slate-100">Vídeo MP4 opcional</p>
              <p className="text-slate-500 dark:text-slate-400 leading-snug">
                Renderização com capa estática e legendas fiéis ao texto.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Search, Favorites & Series Filter Toolbar */}
      <section className="space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-[#12161f] border border-slate-200 dark:border-slate-800 rounded-lg w-fit max-w-full">
            {(
              [
                ['all', 'Todos'],
                ['ready', 'Prontos para ouvir'],
                ['active', 'Em produção'],
                ['books', 'Livros importados'],
                ['favorites', 'Favoritos'],
              ] as Array<[FilterMode, string]>
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setFilter(id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 min-h-[36px] ${
                  filter === id
                    ? 'bg-white dark:bg-[#1b2230] text-slate-900 dark:text-amber-200 shadow-xs font-semibold'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <select
              aria-label="Filtrar por série ou coleção"
              value={selectedSeriesId}
              onChange={(e) => setSelectedSeriesId(e.target.value)}
              className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 text-xs bg-white dark:bg-[#12161f] text-slate-900 dark:text-slate-100 min-h-[40px]"
            >
              <option value="all">Todas as séries</option>
              {seriesList.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => setShowNewSeries((prev) => !prev)}
              className={UI_BTN_SECONDARY}
            >
              <FolderPlus className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Nova série</span>
            </button>

            <div className="relative w-full sm:w-64">
              <Search
                className="w-4 h-4 text-slate-400 dark:text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar por título, autor ou voz..."
                aria-label="Buscar na biblioteca"
                className={`${UI_INPUT} pl-9`}
              />
            </div>
          </div>
        </div>

        {showNewSeries && (
          <div className={`${UI_CARD} flex flex-wrap items-center gap-2 p-3`}>
            <input
              type="text"
              value={newSeriesName}
              onChange={(e) => setNewSeriesName(e.target.value)}
              placeholder="Nome da série ou coleção (ex: Ciclo de Arkham)..."
              className={`${UI_INPUT_COMPACT} flex-1 min-w-[200px]`}
            />
            <button type="button" onClick={handleCreateSeries} className={UI_BTN_PRIMARY}>
              Criar série
            </button>
          </div>
        )}
      </section>

      {/* Saved & Recoverable Productions */}
      <RecoverableProductionsPanel
        jobs={jobs}
        onResumeJob={onResumeJob}
        onInspectJob={onInspectJob}
        onOpenRecovery={onOpenRecovery}
      />

      {/* Audiobooks / Production Jobs */}
      {filter !== 'books' && (
        <section className="space-y-4">
          <div className="flex items-baseline justify-between">
            <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
              Audiolivros e produções ({formatNumber(filteredJobs.length)})
            </h2>
          </div>

          {filteredJobs.length === 0 ? (
            <div className={`${UI_CARD} p-8 text-center space-y-3`}>
              <p className="text-sm text-slate-600 dark:text-slate-400">
                {jobs.length === 0
                  ? 'Você ainda não iniciou nenhuma conversão de audiolivro.'
                  : 'Nenhum audiolivro corresponde ao filtro aplicado.'}
              </p>
              {jobs.length === 0 && (
                <button type="button" onClick={onStartNewImport} className={UI_BTN_PRIMARY}>
                  Importar primeiro livro
                </button>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              {filteredJobs.map((job) => {
                const isReady = job.status === 'completed' && job.finalVerified;
                const isRunning =
                  job.status === 'processing' ||
                  job.status === 'assembling' ||
                  job.status === 'queued';
                const pct =
                  job.totalSegments > 0
                    ? Math.round((job.completedSegments / job.totalSegments) * 100)
                    : 0;
                const isDownloading = downloadState.downloadingJobId === job.id;
                const dlError =
                  downloadState.error?.jobId === job.id ? downloadState.error : null;

                return (
                  <article
                    key={job.id}
                    className={`${UI_CARD} p-5 flex flex-col justify-between gap-4 hover:border-slate-300 dark:hover:border-slate-700 transition-colors`}
                  >
                    <div className="space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-start gap-3.5 min-w-0">
                          <EditorialCoverThumb
                            title={job.bookTitle || 'Audiolivro'}
                            badge="MP3"
                            seed={job.bookId || job.id}
                            size="sm"
                          />
                          <div className="min-w-0 space-y-1">
                            <h3 className="font-editorial text-lg sm:text-xl font-semibold text-slate-900 dark:text-slate-50 truncate">
                              {job.bookTitle || 'Audiolivro'}
                            </h3>
                            <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                              {job.bookAuthor || 'Autor não informado'} · Voz {job.voiceName}
                            </p>
                            <p className="text-[11px] font-mono tabular-nums text-slate-400 dark:text-slate-500">
                              {formatDateTime(job.createdAt)}
                            </p>
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={() =>
                            setConfirmDelete({
                              type: 'job',
                              id: job.id,
                              title: job.bookTitle || 'Audiolivro',
                            })
                          }
                          aria-label={`Excluir audiolivro ${job.bookTitle}`}
                          className="p-2 text-slate-400 dark:text-slate-500 hover:text-red-700 dark:hover:text-red-400 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0 min-h-[36px] min-w-[36px] flex items-center justify-center"
                        >
                          <Trash2 className="w-4 h-4" aria-hidden="true" />
                        </button>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-medium">
                        {isReady ? (
                          <span className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400">
                            <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                            <span>
                              MP3 único · {formatDuration(job.finalDurationSec)} ·{' '}
                              {formatBytes(job.finalSizeBytes)}
                            </span>
                          </span>
                        ) : isRunning ? (
                          <span className="inline-flex items-center gap-1.5 text-teal-700 dark:text-amber-300">
                            <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                            <span>
                              {getJobStatusLabel(job.status, {
                                providerId: job.providerId,
                                originalProviderId: job.originalProviderId,
                              })}{' '}
                              ({job.completedSegments}/{job.totalSegments})
                            </span>
                          </span>
                        ) : job.status === 'paused_quota' ? (
                          <span className="inline-flex items-center gap-1.5 text-amber-800 dark:text-amber-300">
                            <Clock className="w-4 h-4 shrink-0" aria-hidden="true" />
                            <span>
                              {getJobStatusLabel(job.status, {
                                providerId: job.providerId,
                                originalProviderId: job.originalProviderId,
                              })}{' '}
                              ({job.completedSegments}/{job.totalSegments})
                            </span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 text-amber-700 dark:text-amber-400">
                            <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
                            <span>
                              {getJobStatusLabel(job.status, {
                                providerId: job.providerId,
                                originalProviderId: job.originalProviderId,
                              })}{' '}
                              ({job.completedSegments}/{job.totalSegments})
                            </span>
                          </span>
                        )}

                        {job.soundtrackReport?.status === 'applied' && (
                          <span className="inline-flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400 font-normal">
                            <Music className="w-3 h-3 text-teal-700 dark:text-amber-400" aria-hidden="true" />
                            <span>{job.soundtrackReport.primaryTrackTitle || 'Com trilha'}</span>
                          </span>
                        )}
                      </div>

                      {!isReady && (
                        <div className="space-y-1">
                          <div className="h-1.5 w-full bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                            <div
                              className={`h-full transition-all ${
                                job.status === 'paused_quota' || job.status === 'paused_ffmpeg'
                                  ? 'bg-amber-500'
                                  : 'bg-teal-700 dark:bg-amber-400'
                              }`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          {job.status === 'paused_ffmpeg' && (
                            <p className="text-[11px] font-medium text-amber-900 dark:text-amber-300">
                              Fragmentos WAV preservados. Abra &ldquo;Ver produção&rdquo; ou &ldquo;Manutenção&rdquo; para localizar o FFmpeg e concluir o MP3 sem refazer a voz.
                            </p>
                          )}
                          {job.status === 'paused_quota' && job.pendingFallback && (
                            <p className="text-[11px] font-medium text-amber-900 dark:text-amber-300">
                              Alternativa disponível ({job.pendingFallback.providerName}) aguardando
                              autorização em &ldquo;Ver produção&rdquo;.
                            </p>
                          )}
                          {job.status === 'paused_quota' && job.nextQuotaCheckAt && (
                            <p className="text-[11px] font-mono tabular-nums text-amber-800 dark:text-amber-400/90">
                              Próxima verificação: {formatDateTime(job.nextQuotaCheckAt)}
                            </p>
                          )}
                        </div>
                      )}

                      {isReady && job.playbackPositionSec > 5 && (
                        <p className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          Posição salva em {formatDuration(job.playbackPositionSec)}
                        </p>
                      )}

                      {dlError && (
                        <div
                          role="alert"
                          className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-xs text-red-900 dark:text-red-200 space-y-2"
                        >
                          <p>{dlError.message}</p>
                          <div className="flex flex-wrap gap-2">
                            <button
                              type="button"
                              onClick={() => downloadState.startDownload(job.id, job.bookTitle)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 font-semibold bg-red-700 text-white rounded hover:bg-red-800"
                            >
                              <RefreshCw className="w-3 h-3" aria-hidden="true" />
                              <span>Tentar novamente</span>
                            </button>
                            {dlError.canReassemble && (
                              <button
                                type="button"
                                onClick={() => onReassembleJob(job.id)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 font-medium bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded"
                              >
                                <Wrench className="w-3 h-3" aria-hidden="true" />
                                <span>Remontar MP3</span>
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                      {isReady ? (
                        <>
                          <button
                            type="button"
                            onClick={() => onPlayJob(job)}
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400 rounded-lg transition-colors min-h-[38px]"
                          >
                            <Headphones className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>
                              {job.playbackPositionSec > 5 ? 'Continuar ouvindo' : 'Ouvir agora'}
                            </span>
                          </button>

                          <button
                            type="button"
                            disabled={isDownloading}
                            onClick={() => downloadState.startDownload(job.id, job.bookTitle)}
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#191f2c] border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-[#222a3a] disabled:opacity-60 rounded-lg transition-colors min-h-[38px]"
                          >
                            {isDownloading ? (
                              <>
                                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                                <span>
                                  {downloadState.progress?.percent != null
                                    ? `${downloadState.progress.percent}%`
                                    : 'Baixando...'}
                                </span>
                              </>
                            ) : (
                              <>
                                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                                <span>Baixar MP3</span>
                              </>
                            )}
                          </button>

                          <button
                            type="button"
                            onClick={() => onOpenCompletion(job)}
                            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-teal-800 dark:text-amber-300 hover:bg-teal-50 dark:hover:bg-slate-800 rounded-lg transition-colors min-h-[38px]"
                          >
                            <Award className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Finalização</span>
                          </button>

                          {onCreateVideo && (
                            <button
                              type="button"
                              onClick={() => onCreateVideo(job.id)}
                              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors min-h-[38px]"
                            >
                              <Film className="w-3.5 h-3.5 text-teal-700 dark:text-amber-400" aria-hidden="true" />
                              <span>Criar vídeo</span>
                            </button>
                          )}
                        </>
                      ) : !isRunning ? (
                        <button
                          type="button"
                          onClick={() => onResumeJob(job.id)}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400 rounded-lg transition-colors min-h-[38px]"
                        >
                          <Play className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>Retomar</span>
                        </button>
                      ) : null}

                      <button
                        type="button"
                        onClick={() => onInspectJob(job.id)}
                        className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors min-h-[38px]"
                      >
                        <span>Ver produção</span>
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Imported Source Books */}
      {filter !== 'ready' && filter !== 'active' && (
        <section className="space-y-4">
          <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
            Livros importados ({formatNumber(filteredBooks.length)})
          </h2>

          {filteredBooks.length === 0 ? (
            <div className={`${UI_CARD} p-8 text-center text-sm text-slate-500 dark:text-slate-400`}>
              Nenhum livro importado encontrado.
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
              {filteredBooks.map((book) => (
                <article
                  key={book.id}
                  className={`${UI_CARD} p-5 flex flex-col justify-between gap-4 hover:border-slate-300 dark:hover:border-slate-700 transition-colors`}
                >
                  <div className="flex gap-4">
                    <EditorialCoverThumb
                      title={book.title}
                      badge={book.sourceFormat}
                      seed={book.id}
                      size="md"
                    />

                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="font-editorial text-base font-semibold text-slate-900 dark:text-slate-50 line-clamp-2">
                          {book.title}
                        </h3>
                        <button
                          type="button"
                          onClick={() => handleToggleFavorite(book)}
                          aria-label={
                            book.isFavorite
                              ? `Remover ${book.title} dos favoritos`
                              : `Marcar ${book.title} como favorito`
                          }
                          className={`p-1.5 rounded-lg transition-colors shrink-0 ${
                            book.isFavorite
                              ? 'text-amber-500'
                              : 'text-slate-400 hover:text-amber-500'
                          }`}
                        >
                          <Star
                            className={`w-4 h-4 ${book.isFavorite ? 'fill-amber-400' : ''}`}
                            aria-hidden="true"
                          />
                        </button>
                      </div>
                      <p className="text-xs text-slate-600 dark:text-slate-400 truncate">
                        {book.author}
                      </p>
                      <p className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        {formatNumber(book.wordCount)} pal. · ~{formatNumber(book.estimatedPages)} págs.
                      </p>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        {book.ocrUsed ? 'Extraído via OCR Gemini' : 'Extração nativa'}
                      </p>
                    </div>
                  </div>

                  {seriesList.length > 0 && (
                    <select
                      aria-label={`Série de ${book.title}`}
                      value={book.seriesId || ''}
                      onChange={(e) => handleAssignSeries(book.id, e.target.value)}
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0e1219] px-2.5 py-1.5 text-xs text-slate-700 dark:text-slate-300"
                    >
                      <option value="">Sem série / coleção</option>
                      {seriesList.map((s) => (
                        <option key={s.id} value={s.id}>
                          Série: {s.name}
                        </option>
                      ))}
                    </select>
                  )}

                  <div className="flex items-center justify-between gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onConvertBook(book)}
                        className="px-3 py-1.5 text-xs font-semibold text-teal-800 dark:text-amber-300 bg-teal-50 dark:bg-amber-500/15 hover:bg-teal-100 dark:hover:bg-amber-500/25 rounded-lg transition-colors min-h-[38px] whitespace-nowrap"
                      >
                        Gerar audiolivro
                      </button>
                      <button
                        type="button"
                        onClick={() => handleOpenReader(book)}
                        disabled={loadingText}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors min-h-[38px]"
                      >
                        <BookOpen className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Texto</span>
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() =>
                        setConfirmDelete({
                          type: 'book',
                          id: book.id,
                          title: book.title,
                        })
                      }
                      aria-label={`Excluir livro ${book.title}`}
                      className="p-2 text-slate-400 dark:text-slate-500 hover:text-red-700 dark:hover:text-red-400 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors min-h-[36px] min-w-[36px] flex items-center justify-center"
                    >
                      <Trash2 className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Full Extracted Text Reader Modal */}
      {readingBook && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="reader-title"
          className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setReadingBook(null);
          }}
        >
          <div className="bg-white dark:bg-[#12161f] border border-slate-200 dark:border-slate-700 rounded-2xl max-w-3xl w-full max-h-[85vh] flex flex-col overflow-hidden shadow-2xl">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
              <div className="min-w-0">
                <h2
                  id="reader-title"
                  className="font-editorial text-lg font-semibold text-slate-900 dark:text-slate-50 truncate"
                >
                  {readingBook.book.title}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Texto integral extraído · {formatNumber(readingBook.book.wordCount)} palavras
                  {readingBook.hasMore
                    ? ` · exibindo ${formatNumber(readingBook.fullText.length)} de ${formatNumber(readingBook.totalChars)} caracteres`
                    : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReadingBook(null)}
                aria-label="Fechar leitor"
                className="p-2 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 min-h-[40px] min-w-[40px] flex items-center justify-center"
              >
                <X className="w-5 h-5" aria-hidden="true" />
              </button>
            </div>
            <div className="p-6 overflow-y-auto text-sm text-slate-800 dark:text-slate-200 leading-relaxed whitespace-pre-wrap">
              {readingBook.fullText}
              {readingBook.hasMore && (
                <div className="pt-6 pb-2 flex justify-center">
                  <button
                    type="button"
                    onClick={handleLoadMoreReaderText}
                    disabled={readingBook.loadingMore}
                    className={UI_BTN_SECONDARY}
                  >
                    {readingBook.loadingMore ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                        <span>Carregando trecho seguinte...</span>
                      </>
                    ) : (
                      <span>Carregar próximo trecho do livro</span>
                    )}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Safe Deletion Confirmation Modal */}
      <ConfirmModal
        open={Boolean(confirmDelete)}
        title={
          confirmDelete?.type === 'job'
            ? 'Excluir audiolivro?'
            : 'Excluir livro importado?'
        }
        description={
          confirmDelete?.type === 'job'
            ? `Tem certeza que deseja excluir "${confirmDelete?.title}"? O arquivo MP3 gerado e os segmentos dessa produção serão removidos.`
            : `Tem certeza que deseja excluir o livro "${confirmDelete?.title}" e as produções associadas a ele?`
        }
        confirmLabel="Excluir definitivamente"
        busy={deletingBusy}
        onCancel={() => {
          if (!deletingBusy) setConfirmDelete(null);
        }}
        onConfirm={executeConfirmedDelete}
      />
    </div>
  );
}
