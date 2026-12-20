import { useCallback, useEffect, useState } from 'react';
import { AudioPlayerPanel } from './components/AudioPlayerPanel';
import { CharactersView } from './components/CharactersView';
import { CompletionView } from './components/CompletionView';
import { DiagnosticsView } from './components/DiagnosticsView';
import { DirectionStudioView } from './components/DirectionStudioView';
import { EponaCelticEmblem } from './components/EponaCelticEmblem';
import { ImportView } from './components/ImportView';
import { LibraryView } from './components/LibraryView';
import { LovecraftianStudioView } from './components/LovecraftianStudioView';
import { ProductionView } from './components/ProductionView';
import { ProvidersView } from './components/ProvidersView';
import { OfflineIndicator } from './components/PWAInstallControl';
import { RecoveryView } from './components/RecoveryView';
import { SettingsView } from './components/SettingsView';
import { SoundtrackStudioView } from './components/SoundtrackStudioView';
import { TopBar, type AppTab } from './components/TopBar';
import { VideoStudioView } from './components/VideoStudioView';
import { safeApiFetch } from './lib/apiHelper';
import { useAudiobookDownload } from './lib/download';
import { ThemeProvider } from './lib/theme';
import type { BookRecord, JobRecord, ProviderManagerConfig, TtsProviderInfo } from './types';

function AppShell() {
  const [activeTab, setActiveTab] = useState<AppTab>('library');
  const [books, setBooks] = useState<BookRecord[]>([]);
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [providers, setProviders] = useState<TtsProviderInfo[]>([]);
  const [providerManager, setProviderManager] = useState<ProviderManagerConfig | null>(null);
  const [loadingProviders, setLoadingProviders] = useState(false);

  const [preselectedBook, setPreselectedBook] = useState<BookRecord | null>(null);
  const [preselectedDirectionBookId, setPreselectedDirectionBookId] = useState<string | null>(null);
  const [preselectedVideoJobId, setPreselectedVideoJobId] = useState<string | null>(null);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [completionJobId, setCompletionJobId] = useState<string | null>(null);
  const [playingJob, setPlayingJob] = useState<JobRecord | null>(null);
  const [globalActionError, setGlobalActionError] = useState<string | null>(null);

  const downloadState = useAudiobookDownload();

  const refreshBooks = useCallback(async () => {
    const res = await safeApiFetch<{ books: BookRecord[] }>('/api/books');
    if (res.ok && res.data) {
      setBooks(res.data.books || []);
    }
  }, []);

  const refreshJobs = useCallback(async () => {
    const res = await safeApiFetch<{ jobs: JobRecord[] }>('/api/jobs');
    if (res.ok && res.data) {
      const nextJobs = res.data.jobs || [];
      setJobs(nextJobs);
      const validIds = new Set(nextJobs.map((j) => j.id));
      setSelectedJobId((prev) => (prev && !validIds.has(prev) ? null : prev));
      setCompletionJobId((prev) => (prev && !validIds.has(prev) ? null : prev));
      setPreselectedVideoJobId((prev) => (prev && !validIds.has(prev) ? null : prev));
      setPlayingJob((prev) => (prev && !validIds.has(prev.id) ? null : prev));
    }
  }, []);

  const refreshProviders = useCallback(async () => {
    setLoadingProviders(true);
    try {
      const res = await safeApiFetch<{
        providers: TtsProviderInfo[];
        manager?: ProviderManagerConfig;
      }>('/api/providers');
      if (res.ok && res.data) {
        setProviders(res.data.providers || []);
        if (res.data.manager) setProviderManager(res.data.manager);
      }
    } finally {
      setLoadingProviders(false);
    }
  }, []);

  useEffect(() => {
    void refreshBooks();
    void refreshJobs();
    void refreshProviders();
  }, [refreshBooks, refreshJobs, refreshProviders]);

  const handleSelectTab = (tab: AppTab) => {
    setCompletionJobId(null);
    setActiveTab(tab);
  };

  const handleNewAudiobook = () => {
    setCompletionJobId(null);
    setPreselectedBook(null);
    setActiveTab('import');
  };

  const handleConvertBook = (book: BookRecord) => {
    setCompletionJobId(null);
    setPreselectedBook(book);
    setActiveTab('import');
  };

  const handleJobStarted = async (jobId: string) => {
    setCompletionJobId(null);
    setPreselectedBook(null);
    setSelectedJobId(jobId);
    await refreshJobs();
    setActiveTab('production');
  };

  const handleInspectJob = (jobId: string) => {
    setCompletionJobId(null);
    setSelectedJobId(jobId);
    setActiveTab('production');
  };

  const handleOpenCompletion = (job: JobRecord) => {
    setSelectedJobId(job.id);
    setCompletionJobId(job.id);
  };

  const handleOpenVideoCreator = (jobId: string) => {
    setCompletionJobId(null);
    setPreselectedVideoJobId(jobId);
    setActiveTab('videos');
  };

  const handleClearPreselectedVideoJob = useCallback(() => {
    setPreselectedVideoJobId(null);
  }, []);

  const handleResumeJob = async (jobId: string) => {
    setGlobalActionError(null);
    setCompletionJobId(null);
    const res = await safeApiFetch(`/api/jobs/${jobId}/resume`, { method: 'POST' });
    if (!res.ok) {
      setGlobalActionError(res.errorText || 'Não foi possível retomar a produção.');
      return;
    }
    setSelectedJobId(jobId);
    await refreshJobs();
    setActiveTab('production');
  };

  const handleReassembleJob = async (jobId: string) => {
    setGlobalActionError(null);
    const res = await safeApiFetch(`/api/jobs/${jobId}/reassemble`, { method: 'POST' });
    if (!res.ok) {
      setGlobalActionError(res.errorText || 'Não foi possível remontar o MP3.');
      return;
    }
    await refreshJobs();
    downloadState.clearError();
  };

  const handleRemixSoundtrack = async (jobId: string) => {
    setGlobalActionError(null);
    const res = await safeApiFetch(`/api/soundtrack/jobs/${jobId}/remix`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!res.ok) {
      setGlobalActionError(res.errorText || 'Não foi possível remixar a trilha sonora.');
      return;
    }
    await refreshJobs();
  };

  const handleDeleteJob = async (jobId: string) => {
    setGlobalActionError(null);
    const res = await safeApiFetch(`/api/jobs/${jobId}`, { method: 'DELETE' });
    if (!res.ok) {
      setGlobalActionError(res.errorText || 'Não foi possível excluir o audiolivro.');
      return;
    }
    if (playingJob?.id === jobId) setPlayingJob(null);
    if (selectedJobId === jobId) setSelectedJobId(null);
    if (completionJobId === jobId) setCompletionJobId(null);
    await refreshJobs();
  };

  const handleDeleteBook = async (bookId: string) => {
    setGlobalActionError(null);
    const res = await safeApiFetch(`/api/books/${bookId}`, { method: 'DELETE' });
    if (!res.ok) {
      setGlobalActionError(res.errorText || 'Não foi possível excluir o livro.');
      return;
    }
    const deletedJobIds = new Set(jobs.filter((j) => j.bookId === bookId).map((j) => j.id));
    if (playingJob && deletedJobIds.has(playingJob.id)) setPlayingJob(null);
    if (selectedJobId && deletedJobIds.has(selectedJobId)) setSelectedJobId(null);
    if (completionJobId && deletedJobIds.has(completionJobId)) setCompletionJobId(null);
    if (preselectedVideoJobId && deletedJobIds.has(preselectedVideoJobId)) setPreselectedVideoJobId(null);
    if (preselectedBook?.id === bookId) setPreselectedBook(null);
    await Promise.all([refreshBooks(), refreshJobs()]);
  };

  const playingBook = playingJob
    ? books.find((b) => b.id === playingJob.bookId)
    : undefined;

  const completionJob = completionJobId
    ? jobs.find((j) => j.id === completionJobId) ?? null
    : null;
  const completionBook = completionJob
    ? books.find((b) => b.id === completionJob.bookId)
    : undefined;

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 transition-colors">
      <TopBar
        activeTab={activeTab}
        onSelectTab={handleSelectTab}
        onNewAudiobook={handleNewAudiobook}
      />

      <OfflineIndicator />

      <main
        className={`flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 ${
          playingJob ? 'pb-44 md:pb-28' : 'pb-24 md:pb-12'
        }`}
      >
        {globalActionError && (
          <div
            role="alert"
            className="mb-6 p-3.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-xs text-red-900 dark:text-red-200 flex items-center justify-between gap-3"
          >
            <span>{globalActionError}</span>
            <button
              type="button"
              onClick={() => setGlobalActionError(null)}
              className="px-2.5 py-1 font-semibold underline shrink-0"
            >
              Fechar
            </button>
          </div>
        )}
        {completionJob ? (
          <CompletionView
            job={completionJob}
            book={completionBook}
            downloadState={downloadState}
            onPlayJob={(job) => setPlayingJob(job)}
            onBackToLibrary={() => {
              setCompletionJobId(null);
              setActiveTab('library');
            }}
            onInspectProduction={handleInspectJob}
            onReassembleJob={handleReassembleJob}
            onRemixSoundtrack={handleRemixSoundtrack}
            onOpenSoundtrackStudio={() => {
              setCompletionJobId(null);
              setActiveTab('soundtrack');
            }}
            onCreateVideo={handleOpenVideoCreator}
          />
        ) : (
          <>
            {activeTab === 'library' && (
              <LibraryView
                books={books}
                jobs={jobs}
                downloadState={downloadState}
                onStartNewImport={handleNewAudiobook}
                onConvertBook={handleConvertBook}
                onInspectJob={handleInspectJob}
                onOpenCompletion={handleOpenCompletion}
                onPlayJob={(job) => setPlayingJob(job)}
                onResumeJob={handleResumeJob}
                onReassembleJob={handleReassembleJob}
                onDeleteJob={handleDeleteJob}
                onDeleteBook={handleDeleteBook}
                onRefreshBooks={refreshBooks}
                onCreateVideo={handleOpenVideoCreator}
                onOpenRecovery={() => handleSelectTab('recovery')}
              />
            )}

            {activeTab === 'import' && (
              <ImportView
                providers={providers}
                providerManager={providerManager}
                preselectedBook={preselectedBook}
                onClearPreselectedBook={() => setPreselectedBook(null)}
                onBookImported={(book) => {
                  setBooks((prev) => [book, ...prev.filter((b) => b.id !== book.id)]);
                }}
                onJobStarted={handleJobStarted}
                onOpenDirectionStudio={(bookId) => {
                  setPreselectedDirectionBookId(bookId);
                  setActiveTab('direction');
                }}
                onOpenSoundtrackStudio={() => setActiveTab('soundtrack')}
              />
            )}

            {activeTab === 'production' && (
              <ProductionView
                jobs={jobs}
                selectedJobId={selectedJobId}
                downloadState={downloadState}
                onSelectJob={setSelectedJobId}
                onRefreshJobs={refreshJobs}
                onPlayJob={(job) => setPlayingJob(job)}
                onOpenCompletion={handleOpenCompletion}
                onJobCompleted={(completed) => {
                  setCompletionJobId(completed.id);
                }}
                onGoToImport={handleNewAudiobook}
              />
            )}

            {activeTab === 'videos' && (
              <VideoStudioView
                books={books}
                jobs={jobs}
                preselectedJobId={preselectedVideoJobId}
                onClearPreselectedJob={handleClearPreselectedVideoJob}
              />
            )}

            {activeTab === 'providers' && (
              <ProvidersView
                providers={providers}
                providerManager={providerManager}
                loading={loadingProviders}
                onRefresh={refreshProviders}
                onProvidersUpdated={(nextProviders, nextManager) => {
                  setProviders(nextProviders);
                  if (nextManager) setProviderManager(nextManager);
                }}
                onToggleFallbackAuth={async (providerId, authorized) => {
                  const res = await safeApiFetch<{
                    providers?: TtsProviderInfo[];
                    manager?: ProviderManagerConfig;
                  }>(`/api/providers/${providerId}/fallback-auth`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ authorized }),
                  });
                  if (!res.ok || !res.data) {
                    throw new Error(
                      res.errorText || 'Falha ao atualizar autorização do provedor.'
                    );
                  }
                  setProviders(res.data.providers || []);
                  if (res.data.manager) setProviderManager(res.data.manager);
                }}
              />
            )}

            {activeTab === 'direction' && (
              <DirectionStudioView
                books={books}
                jobs={jobs}
                providers={providers}
                preselectedBookId={preselectedDirectionBookId}
                onSelectBookForConversion={handleConvertBook}
              />
            )}

            {activeTab === 'soundtrack' && (
              <SoundtrackStudioView
                books={books}
                jobs={jobs}
                onJobsUpdated={refreshJobs}
              />
            )}

            {activeTab === 'characters' && (
              <CharactersView jobs={jobs} providers={providers} />
            )}

            {activeTab === 'lovecraft' && (
              <LovecraftianStudioView jobs={jobs} />
            )}

            {activeTab === 'recovery' && (
              <RecoveryView
                books={books}
                onOpenJob={handleInspectJob}
                onRefreshJobs={refreshJobs}
              />
            )}

            {activeTab === 'diagnostics' && (
              <DiagnosticsView jobs={jobs} />
            )}

            {activeTab === 'settings' && (
              <SettingsView
                onGoToProviders={() => handleSelectTab('providers')}
                jobs={jobs}
                onRefreshJobs={refreshJobs}
              />
            )}
          </>
        )}
      </main>

      <footer className="border-t border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0e121a] py-5 mb-15 md:mb-0 transition-colors">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
          <span className="inline-flex items-center gap-2 font-medium text-slate-700 dark:text-amber-200">
            <EponaCelticEmblem className="w-4 h-4 text-teal-800 dark:text-amber-400" />
            <span>Voz de Epona</span>
          </span>
          <span>Plataforma de produção de audiolivros MP3 com narração, dublagem, trilha sonora e vídeo MP4</span>
        </div>
      </footer>

      {playingJob && (
        <AudioPlayerPanel
          job={playingJob}
          book={playingBook}
          downloadState={downloadState}
          onClose={() => setPlayingJob(null)}
          onPositionSaved={(jobId, pos, spd) => {
            setJobs((prev) =>
              prev.map((j) =>
                j.id === jobId
                  ? { ...j, playbackPositionSec: pos, playbackSpeed: spd }
                  : j
              )
            );
          }}
        />
      )}
    </div>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <AppShell />
    </ThemeProvider>
  );
}
