import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Download,
  Film,
  Headphones,
  Loader2,
  Music,
  RefreshCw,
  Wrench,
} from 'lucide-react';
import { useState } from 'react';
import type { JobDownloadState } from '../lib/download';
import { formatBytes, formatDateTime, formatDuration, formatNumber } from '../lib/format';
import type { BookRecord, JobRecord } from '../types';
import { CelticHairlineDivider, EponaCelticEmblem } from './EponaCelticEmblem';

interface CompletionViewProps {
  job: JobRecord;
  book?: BookRecord;
  downloadState: JobDownloadState;
  onPlayJob: (job: JobRecord) => void;
  onBackToLibrary: () => void;
  onInspectProduction: (jobId: string) => void;
  onReassembleJob: (jobId: string) => Promise<void>;
  onRemixSoundtrack?: (jobId: string) => Promise<void>;
  onOpenSoundtrackStudio?: () => void;
  onCreateVideo?: (jobId: string) => void;
}

const LANGUAGE_LABELS: Record<string, string> = {
  'pt-BR': 'Português (Brasil)',
  'pt-PT': 'Português (Portugal)',
  en: 'Inglês',
  es: 'Espanhol',
  fr: 'Francês',
};

export function CompletionView({
  job,
  book,
  downloadState,
  onPlayJob,
  onBackToLibrary,
  onInspectProduction,
  onReassembleJob,
  onRemixSoundtrack,
  onOpenSoundtrackStudio,
  onCreateVideo,
}: CompletionViewProps) {
  const [remixing, setRemixing] = useState(false);
  const isThisJobDownloading = downloadState.downloadingJobId === job.id;
  const thisJobError =
    downloadState.error?.jobId === job.id ? downloadState.error : null;
  const languageCode = job.bookLanguage || book?.language || 'pt-BR';
  const languageLabel = LANGUAGE_LABELS[languageCode] || languageCode;

  const isStrictlyReady =
    job.status === 'completed' &&
    job.finalVerified &&
    job.completedSegments === job.totalSegments &&
    job.totalSegments > 0 &&
    Boolean(job.finalDurationSec && job.finalDurationSec >= 0.2) &&
    Boolean(job.finalSizeBytes && job.finalSizeBytes >= 512);

  const percent = downloadState.progress?.percent;

  return (
    <div className="space-y-8" data-testid="completion-view">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-5">
        <button
          type="button"
          onClick={onBackToLibrary}
          className="inline-flex items-center gap-2 text-sm font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-amber-300 transition-colors"
        >
          <ArrowLeft className="w-4 h-4" aria-hidden="true" />
          <span>Voltar para Biblioteca</span>
        </button>

        <button
          type="button"
          onClick={() => onInspectProduction(job.id)}
          className="text-xs font-medium text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 underline-offset-4 hover:underline"
        >
          Inspecionar segmentos e histórico
        </button>
      </div>

      {/* Main Completion Card */}
      <section className="bg-white dark:bg-[#12161f] border border-slate-200 dark:border-amber-500/25 rounded-2xl overflow-hidden">
        <div className="grid grid-cols-1 lg:grid-cols-12">
          {/* Editorial Book Cover Framing */}
          <div className="lg:col-span-4 relative bg-slate-900 dark:bg-[#090c11] text-slate-50 p-8 sm:p-10 flex flex-col justify-between gap-8 border-b lg:border-b-0 lg:border-r border-slate-800 dark:border-amber-500/20 overflow-hidden">
            <img
              src="/api/covers/preset/teal"
              alt=""
              aria-hidden="true"
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
              onError={(e) => {
                const img = e.currentTarget as HTMLImageElement;
                if (!img.dataset.fallbackTried) {
                  img.dataset.fallbackTried = '1';
                  img.src = '/src/assets/images/cover_literary_teal_1796942225875.jpg';
                  return;
                }
                img.style.display = 'none';
              }}
              className="absolute inset-0 w-full h-full object-cover opacity-30"
            />
            <div
              aria-hidden="true"
              className="absolute inset-0 bg-gradient-to-b from-slate-950/75 via-slate-900/70 to-slate-950/90"
            />

            <div className="relative flex items-center justify-between text-amber-400">
              <EponaCelticEmblem className="w-8 h-8" />
              <span className="font-mono text-xs uppercase tracking-widest text-amber-300/90">
                MP3 Único
              </span>
            </div>

            <div className="relative space-y-3 py-4 border-y border-amber-500/25">
              <p className="text-[11px] font-mono uppercase tracking-wider text-slate-400">
                Audiolivro Integral
              </p>
              <h2 className="font-editorial text-2xl sm:text-3xl font-semibold text-white leading-tight text-balance">
                {job.bookTitle || book?.title || 'Audiolivro'}
              </h2>
              <p className="text-sm text-amber-200/90">
                {job.bookAuthor || book?.author || 'Autor não informado'}
              </p>
            </div>

            <div className="relative flex items-center justify-between text-xs text-slate-300 font-mono tabular-nums">
              <span>{languageCode}</span>
              <span>{formatDuration(job.finalDurationSec)}</span>
            </div>
          </div>

          {/* Details, Verification Summary & Actions */}
          <div className="lg:col-span-8 p-6 sm:p-10 flex flex-col justify-between gap-8">
            <div className="space-y-6">
              <div className="space-y-2">
                {isStrictlyReady ? (
                  <p className="inline-flex items-center gap-2 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                    <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>
                      Audiolivro concluído e aprovado em todas as verificações de reprodução e
                      download
                    </span>
                  </p>
                ) : (
                  <p className="inline-flex items-center gap-2 text-xs font-semibold text-amber-700 dark:text-amber-400">
                    <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>
                      A conclusão exige revalidação ou remontagem do arquivo final antes do download
                    </span>
                  </p>
                )}

                <h1 className="font-editorial text-3xl sm:text-4xl font-semibold text-slate-900 dark:text-slate-50 leading-tight">
                  {job.bookTitle || book?.title || 'Audiolivro Concluído'}
                </h1>
                <p className="text-sm text-slate-600 dark:text-slate-400">
                  por <span className="font-medium text-slate-800 dark:text-slate-200">{job.bookAuthor || book?.author || 'Autor não informado'}</span>
                  {job.completedAt ? ` · Concluído em ${formatDateTime(job.completedAt)}` : ''}
                </p>
              </div>

              <CelticHairlineDivider />

              {/* Audiobook Metadata Grid (Zero-pill clean tabular layout) */}
              <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-6 gap-y-5">
                <div>
                  <dt className="text-xs text-slate-500 dark:text-slate-400">Idioma</dt>
                  <dd className="text-sm font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                    {languageLabel}
                  </dd>
                </div>

                <div>
                  <dt className="text-xs text-slate-500 dark:text-slate-400">Voz utilizada</dt>
                  <dd className="text-sm font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                    {job.voiceName}
                  </dd>
                </div>

                <div>
                  <dt className="text-xs text-slate-500 dark:text-slate-400">Formato</dt>
                  <dd className="text-sm font-semibold font-mono text-slate-900 dark:text-slate-100 mt-0.5">
                    MP3 contínuo ({Math.round((job.finalBitrate || 128000) / 1000)} kbps)
                  </dd>
                </div>

                <div>
                  <dt className="text-xs text-slate-500 dark:text-slate-400">Duração total</dt>
                  <dd className="text-base font-semibold font-mono tabular-nums text-slate-900 dark:text-amber-300 mt-0.5">
                    {formatDuration(job.finalDurationSec)}
                  </dd>
                </div>

                <div>
                  <dt className="text-xs text-slate-500 dark:text-slate-400">Tamanho do arquivo</dt>
                  <dd className="text-base font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                    {formatBytes(job.finalSizeBytes)}
                  </dd>
                </div>

                <div>
                  <dt className="text-xs text-slate-500 dark:text-slate-400">Segmentos unidos</dt>
                  <dd className="text-base font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                    {formatNumber(job.completedSegments)} / {formatNumber(job.totalSegments)}
                  </dd>
                </div>

                <div>
                  <dt className="text-xs text-slate-500 dark:text-slate-400">Trilha sonora</dt>
                  <dd className="text-sm font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                    {job.soundtrackReport?.status === 'applied'
                      ? `${job.soundtrackReport.primaryTrackTitle || 'Ativa'} (${job.soundtrackReport.cues.length} faixa${job.soundtrackReport.cues.length > 1 ? 's' : ''}${job.soundtrackReport.telemetry?.musicToVoiceRatioPercent ? ` · música a ${job.soundtrackReport.telemetry.musicToVoiceRatioPercent}% da voz` : ''})`
                      : job.soundtrackReport?.status === 'failed_preserved_voice'
                        ? 'Falha na mixagem (voz pura preservada)'
                        : 'Somente narração (sem música)'}
                  </dd>
                </div>

                {(job.productionMode === 'audiobook_and_video' || job.linkedVideoJobId) && (
                  <div>
                    <dt className="text-xs text-slate-500 dark:text-slate-400">Vídeo MP4 integrado</dt>
                    <dd className="text-sm font-semibold text-teal-700 dark:text-amber-300 mt-0.5">
                      {job.linkedVideoJobId
                        ? 'Renderização vinculada no Estúdio de Vídeos'
                        : 'Solicitado ao concluir'}
                    </dd>
                  </div>
                )}
              </dl>

              {job.soundtrackReport?.status === 'failed_preserved_voice' && (
                <div
                  role="alert"
                  className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/35 border border-amber-200 dark:border-amber-800/60 text-xs text-amber-900 dark:text-amber-200 space-y-2.5"
                >
                  <p className="font-semibold">
                    A mixagem da trilha sonora falhou, mas a narração falada foi preservada 100% íntegra.
                  </p>
                  {job.soundtrackReport.errorMessage && (
                    <p className="opacity-90">{job.soundtrackReport.errorMessage}</p>
                  )}
                  {onRemixSoundtrack && (
                    <button
                      type="button"
                      disabled={remixing}
                      onClick={async () => {
                        setRemixing(true);
                        try {
                          await onRemixSoundtrack(job.id);
                        } finally {
                          setRemixing(false);
                        }
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 font-semibold text-slate-900 bg-amber-400 hover:bg-amber-300 rounded-lg transition-colors"
                    >
                      {remixing ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Music className="w-3.5 h-3.5" />
                      )}
                      <span>Tentar mixar trilha novamente (sem regerar voz)</span>
                    </button>
                  )}
                </div>
              )}

              {/* Download progress feedback */}
              {isThisJobDownloading && (
                <div className="p-4 rounded-xl bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800 space-y-2">
                  <div className="flex items-center justify-between gap-2 text-xs font-mono tabular-nums text-slate-700 dark:text-slate-300">
                    <span>Baixando MP3 completo...</span>
                    <div className="flex items-center gap-3">
                      <span>
                        {percent !== null && percent !== undefined
                          ? `${percent}% (${formatBytes(downloadState.progress?.loadedBytes)} / ${formatBytes(downloadState.progress?.totalBytes)})`
                          : formatBytes(downloadState.progress?.loadedBytes)}
                      </span>
                      <button
                        type="button"
                        onClick={downloadState.cancelDownload}
                        className="text-[11px] font-sans font-semibold text-slate-600 dark:text-slate-300 hover:text-red-600 dark:hover:text-red-400 underline underline-offset-2"
                      >
                        Interromper
                      </button>
                    </div>
                  </div>
                  <div className="h-2 w-full bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-teal-700 dark:bg-amber-400 transition-all duration-150"
                      style={{ width: `${percent ?? 35}%` }}
                    />
                  </div>
                </div>
              )}

              {/* Download success confirmation */}
              {!isThisJobDownloading &&
                !thisJobError &&
                downloadState.completedFileName && (
                  <div className="flex items-center gap-2.5 p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/60 text-xs text-emerald-800 dark:text-emerald-300">
                    <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>
                      Download iniciado com arquivo íntegro:{' '}
                      <strong className="font-mono">{downloadState.completedFileName}</strong>
                    </span>
                  </div>
                )}

              {/* Download failure notice with immediate retry without re-converting */}
              {thisJobError && (
                <div
                  role="alert"
                  className="p-4 rounded-xl bg-red-50 dark:bg-red-950/35 border border-red-200 dark:border-red-900/60 text-xs text-red-900 dark:text-red-200 space-y-3"
                >
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" aria-hidden="true" />
                    <div className="space-y-1">
                      <p className="font-semibold">Não foi possível concluir o download do MP3</p>
                      <p className="leading-relaxed">{thisJobError.message}</p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => downloadState.startDownload(job.id, job.bookTitle)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 font-semibold text-white bg-red-700 hover:bg-red-800 dark:bg-red-600 dark:hover:bg-red-500 rounded-lg transition-colors"
                    >
                      <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Tentar download novamente</span>
                    </button>

                    {thisJobError.canReassemble && (
                      <button
                        type="button"
                        onClick={() => onReassembleJob(job.id)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 font-medium text-slate-800 dark:text-slate-100 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-lg transition-colors"
                      >
                        <Wrench className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Remontar MP3 (sem reconverter segmentos)</span>
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Action Buttons */}
            <div className="flex flex-wrap items-center gap-3 pt-4 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                disabled={!isStrictlyReady}
                onClick={() => onPlayJob(job)}
                className="inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400 dark:disabled:bg-slate-700 dark:disabled:text-slate-400 rounded-lg transition-colors min-h-[44px]"
              >
                <Headphones className="w-4 h-4" aria-hidden="true" />
                <span>Reproduzir audiolivro</span>
              </button>

              <button
                type="button"
                disabled={!isStrictlyReady || isThisJobDownloading}
                onClick={() => downloadState.startDownload(job.id, job.bookTitle)}
                data-testid="completion-download-button"
                className="inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold text-slate-900 dark:text-slate-100 bg-white dark:bg-[#191f2c] border border-slate-300 dark:border-amber-500/40 hover:bg-slate-50 dark:hover:bg-[#21293a] disabled:opacity-50 rounded-lg transition-colors min-h-[44px]"
              >
                {isThisJobDownloading ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    <span>Baixando MP3...</span>
                  </>
                ) : (
                  <>
                    <Download className="w-4 h-4 text-teal-700 dark:text-amber-400" aria-hidden="true" />
                    <span>Baixar MP3 Completo</span>
                  </>
                )}
              </button>

              {onCreateVideo && (
                <button
                  type="button"
                  disabled={!isStrictlyReady}
                  onClick={() => onCreateVideo(job.id)}
                  className="inline-flex items-center justify-center gap-2 px-4 py-3 text-sm font-semibold text-slate-800 dark:text-slate-100 bg-slate-100 dark:bg-[#191f2c] border border-slate-300 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-[#222a3a] disabled:opacity-50 rounded-lg transition-colors min-h-[44px]"
                >
                  <Film className="w-4 h-4 text-teal-700 dark:text-amber-400" aria-hidden="true" />
                  <span>Criar vídeo com capa</span>
                </button>
              )}

              {onOpenSoundtrackStudio && (
                <button
                  type="button"
                  onClick={onOpenSoundtrackStudio}
                  className="inline-flex items-center justify-center gap-2 px-4 py-3 text-sm font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#191f2c] border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-[#222a3a] rounded-lg transition-colors min-h-[44px]"
                >
                  <Music className="w-4 h-4 text-teal-700 dark:text-amber-400" aria-hidden="true" />
                  <span>Ajustar / Remixar Trilha</span>
                </button>
              )}

              <button
                type="button"
                onClick={onBackToLibrary}
                className="inline-flex items-center justify-center gap-2 px-4 py-3 text-sm font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors min-h-[44px]"
              >
                <ArrowLeft className="w-4 h-4" aria-hidden="true" />
                <span>Voltar à Biblioteca</span>
              </button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
