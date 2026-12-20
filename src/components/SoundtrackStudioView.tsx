import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Headphones,
  Loader2,
  Music,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Sliders,
  Sparkles,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { safeApiFetch } from '../lib/apiHelper';
import { formatBytes, formatDuration } from '../lib/format';
import {
  PageHeader,
  PanelSkeleton,
  StatusBanner,
  UI_BTN_PRIMARY,
  UI_BTN_SECONDARY,
  UI_CARD,
  UI_INPUT_COMPACT,
  UI_WELL,
} from './ui';
import type {
  BookRecord,
  JobRecord,
  SoundtrackBookAnalysis,
  SoundtrackCategoryId,
  SoundtrackCategorySpec,
  SoundtrackContinuityMode,
  SoundtrackIntensityPreset,
  SoundtrackMixTelemetry,
  SoundtrackMode,
  SoundtrackStudioConfig,
  SoundtrackTrackSpec,
  SoundtrackTransitionStyle,
} from '../types';

interface SoundtrackStudioViewProps {
  books: BookRecord[];
  jobs: JobRecord[];
  onJobsUpdated?: () => Promise<void>;
}

const INTENSITY_PRESET_OPTIONS: Array<{
  id: SoundtrackIntensityPreset;
  label: string;
  desc: string;
  musicVolumeDb: number;
  duckingIntensity: number;
}> = [
  {
    id: 'discreta',
    label: 'Discreta',
    desc: 'Base suave porém claramente perceptível (~18–21% da voz).',
    musicVolumeDb: -9.5,
    duckingIntensity: 0.55,
  },
  {
    id: 'equilibrada',
    label: 'Equilibrada (Padrão)',
    desc: 'Voz em primeiro plano e trilha presente na narração (~24–29% da voz).',
    musicVolumeDb: -6.0,
    duckingIntensity: 0.5,
  },
  {
    id: 'imersiva',
    label: 'Imersiva',
    desc: 'Presença atmosférica envolvente (~32–38% da voz), sem cobrir sílabas.',
    musicVolumeDb: -3.5,
    duckingIntensity: 0.42,
  },
  {
    id: 'personalizada',
    label: 'Personalizada',
    desc: 'Ajuste manual livre do volume base da trilha e do recuo na fala.',
    musicVolumeDb: -6.0,
    duckingIntensity: 0.5,
  },
];

const MODE_OPTIONS: Array<{
  id: SoundtrackMode;
  label: string;
  desc: string;
}> = [
  {
    id: 'suave',
    label: 'Suave',
    desc: 'Base instrumental contínua e acolhedora, mantendo foco principal na nitidez da voz.',
  },
  {
    id: 'automatico',
    label: 'Automático',
    desc: 'Analisa gênero, capítulos e atmosfera para escolher e adaptar a trilha ideal.',
  },
  {
    id: 'cinematografico',
    label: 'Cinematográfico',
    desc: 'Acompanha arcos emocionais e capítulos com presença musical ampliada nas transições.',
  },
  {
    id: 'sem_musica',
    label: 'Sem Música',
    desc: 'Desativa música de fundo e mantém apenas a narração falada limpa.',
  },
];

const CONTINUITY_OPTIONS: Array<{ id: SoundtrackContinuityMode; label: string }> = [
  { id: 'faixa_unica', label: 'Faixa única contínua' },
  { id: 'por_capitulo', label: 'Transição por capítulo' },
  { id: 'adaptativa_cenas', label: 'Adaptativa por arcos/cenas' },
];

export function SoundtrackStudioView({
  books,
  jobs,
  onJobsUpdated,
}: SoundtrackStudioViewProps) {
  const [categories, setCategories] = useState<SoundtrackCategorySpec[]>([]);
  const [tracks, setTracks] = useState<SoundtrackTrackSpec[]>([]);
  const [config, setConfig] = useState<SoundtrackStudioConfig | null>(null);
  const [cachedCount, setCachedCount] = useState<{ cached: number; total: number }>({
    cached: 0,
    total: 0,
  });
  const [activeCategory, setActiveCategory] = useState<SoundtrackCategoryId>('universal');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [prewarming, setPrewarming] = useState(false);
  const [playingTrackId, setPlayingTrackId] = useState<string | null>(null);
  const [compareTrackA, setCompareTrackA] = useState<string>('universal_horizonte_sereno');
  const [compareTrackB, setCompareTrackB] = useState<string>('fantasia_bosque_antigo');

  // Voice + Music Mix Preview
  const [previewText, setPreviewText] = useState(
    'O vento soprava suavemente pelas colinas antigas enquanto o viajante abria seu diário.'
  );
  const [mixingPreview, setMixingPreview] = useState(false);
  const [mixPreviewUrl, setMixPreviewUrl] = useState<string | null>(null);
  const [mixPreviewTelemetry, setMixPreviewTelemetry] =
    useState<SoundtrackMixTelemetry | null>(null);

  // Book Analyzer Test
  const [selectedBookId, setSelectedBookId] = useState<string>('');
  const [analyzingBook, setAnalyzingBook] = useState(false);
  const [bookAnalysis, setBookAnalysis] = useState<SoundtrackBookAnalysis | null>(null);

  // Remix Completed Job
  const completedJobs = jobs.filter((j) => j.status === 'completed' && j.finalVerified);
  const [selectedJobId, setSelectedJobId] = useState<string>('');
  const [remixing, setRemixing] = useState(false);
  const [remixStatusMsg, setRemixStatusMsg] = useState<string | null>(null);

  // Música Druídica (Importação Local Autorizada)
  const [druidicFile, setDruidicFile] = useState<File | null>(null);
  const [druidicRightsConfirmed, setDruidicRightsConfirmed] = useState(false);
  const [importingDruidic, setImportingDruidic] = useState(false);
  const [removingDruidic, setRemovingDruidic] = useState(false);
  const druidicInputRef = useRef<HTMLInputElement | null>(null);

  const loadLibrary = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await safeApiFetch<{
        categories: SoundtrackCategorySpec[];
        tracks: SoundtrackTrackSpec[];
        studioConfig: SoundtrackStudioConfig;
        cacheStatus: {
          cachedTracks: number;
          totalTracks: number;
          builtInCachedTracks?: number;
          builtInTotalTracks?: number;
        };
      }>('/api/soundtrack/library');

      if (!res.ok || !res.data) {
        throw new Error(res.errorText || 'Falha ao carregar biblioteca de trilhas.');
      }

      setCategories(res.data.categories || []);
      setTracks(res.data.tracks || []);
      setConfig(res.data.studioConfig);
      setActiveCategory((prev) =>
        prev && (res.data?.categories || []).some((c) => c.id === prev)
          ? prev
          : res.data!.studioConfig.categoryId || 'universal'
      );
      setCachedCount({
        cached: res.data.cacheStatus?.cachedTracks ?? 0,
        total: res.data.cacheStatus?.totalTracks ?? 0,
      });
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadLibrary();
  }, [loadLibrary]);

  useEffect(() => {
    if (!selectedBookId && books.length > 0) setSelectedBookId(books[0].id);
  }, [books, selectedBookId]);

  useEffect(() => {
    if (!selectedJobId && completedJobs.length > 0) setSelectedJobId(completedJobs[0].id);
  }, [completedJobs, selectedJobId]);

  const handleSaveConfig = async (override?: Partial<SoundtrackStudioConfig>) => {
    if (!config) return;
    const payload = { ...config, ...(override ?? {}) };
    setConfig(payload);
    setSaving(true);
    setSaveNotice(null);
    setErrorMsg(null);
    try {
      const res = await safeApiFetch<{ studioConfig: SoundtrackStudioConfig }>(
        '/api/soundtrack/studio',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );
      if (!res.ok || !res.data) {
        throw new Error(res.errorText || 'Falha ao salvar ajustes de trilha.');
      }
      setConfig(res.data.studioConfig);
      setSaveNotice('Preferências do Estúdio de Trilhas salvas.');
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleResetDefaults = async () => {
    setSaving(true);
    setSaveNotice(null);
    setErrorMsg(null);
    try {
      const res = await safeApiFetch<{ studioConfig: SoundtrackStudioConfig }>(
        '/api/soundtrack/studio/reset',
        { method: 'POST' }
      );
      if (!res.ok || !res.data) {
        throw new Error(res.errorText || 'Não foi possível restaurar o padrão.');
      }
      setConfig(res.data.studioConfig);
      setActiveCategory(res.data.studioConfig.categoryId);
      setSaveNotice('Padrão restaurado: Horizonte Sereno (Universal) + mixagem discreta.');
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handlePrewarmLibrary = async () => {
    setPrewarming(true);
    setErrorMsg(null);
    try {
      const res = await safeApiFetch<{
        cacheStatus: {
          cachedTracks: number;
          totalTracks: number;
          builtInCachedTracks?: number;
          builtInTotalTracks?: number;
        };
      }>('/api/soundtrack/library/prewarm', { method: 'POST' });
      if (!res.ok || !res.data) {
        throw new Error(res.errorText || 'Falha ao preparar faixas em cache.');
      }
      setCachedCount({
        cached: res.data.cacheStatus.cachedTracks,
        total: res.data.cacheStatus.totalTracks,
      });
      const builtInTotal =
        res.data.cacheStatus.builtInTotalTracks ?? res.data.cacheStatus.totalTracks;
      setSaveNotice(
        `As ${builtInTotal} trilhas integradas estão prontas no armazenamento local.`
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setPrewarming(false);
    }
  };

  const handleImportDruidic = async () => {
    if (!druidicFile) {
      setErrorMsg('Selecione um arquivo de áudio local (MP3, WAV, FLAC, M4A, AAC ou OGG) antes de importar.');
      return;
    }
    if (!druidicRightsConfirmed) {
      setErrorMsg('Marque a confirmação de direitos/autorização de uso do arquivo antes de importar.');
      return;
    }

    setImportingDruidic(true);
    setErrorMsg(null);
    setSaveNotice(null);
    try {
      const fd = new FormData();
      fd.append('file', druidicFile);
      fd.append('rightsConfirmed', 'true');

      const res = await safeApiFetch<{
        ok: boolean;
        track: SoundtrackTrackSpec;
        cacheStatus: { cachedTracks: number; totalTracks: number };
      }>('/api/soundtrack/druidic/import', {
        method: 'POST',
        body: fd,
      });

      if (!res.ok || !res.data?.track) {
        throw new Error(res.errorText || 'Falha ao importar arquivo de Música Druídica.');
      }

      const importedTrack = res.data.track;
      setTracks((prev) =>
        prev.map((t) => (t.id === importedTrack.id ? importedTrack : t))
      );
      setCachedCount({
        cached: res.data.cacheStatus.cachedTracks,
        total: res.data.cacheStatus.totalTracks,
      });
      setDruidicFile(null);
      if (druidicInputRef.current) druidicInputRef.current.value = '';
      setSaveNotice(
        `Música Druídica importada com sucesso: ${importedTrack.importedFilename || importedTrack.title} (${formatDuration(importedTrack.importedDurationSec ?? importedTrack.durationSec)}).`
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setImportingDruidic(false);
    }
  };

  const handleRemoveDruidic = async () => {
    setRemovingDruidic(true);
    setErrorMsg(null);
    setSaveNotice(null);
    try {
      const res = await safeApiFetch<{
        ok: boolean;
        track: SoundtrackTrackSpec;
        cacheStatus: { cachedTracks: number; totalTracks: number };
      }>('/api/soundtrack/druidic/import', {
        method: 'DELETE',
      });
      if (!res.ok || !res.data?.track) {
        throw new Error(res.errorText || 'Falha ao remover arquivo importado.');
      }
      const removedTrack = res.data.track;
      setTracks((prev) =>
        prev.map((t) => (t.id === removedTrack.id ? removedTrack : t))
      );
      setCachedCount({
        cached: res.data.cacheStatus.cachedTracks,
        total: res.data.cacheStatus.totalTracks,
      });
      if (playingTrackId === removedTrack.id) {
        setPlayingTrackId(null);
      }
      setDruidicRightsConfirmed(false);
      setSaveNotice('Arquivo importado da categoria Música Druídica removido.');
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setRemovingDruidic(false);
    }
  };

  const handlePreviewMix = async () => {
    if (!config) return;
    setMixingPreview(true);
    setErrorMsg(null);
    try {
      const res = await safeApiFetch<{
        preview: {
          audioBase64: string;
          mimeType: string;
          durationSec: number;
          trackId: string;
          trackTitle: string;
          telemetry: SoundtrackMixTelemetry | null;
        };
      }>('/api/soundtrack/studio/preview-mix', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trackId: config.selectedTrackId,
          sampleText: previewText,
          config,
        }),
      });
      if (!res.ok || !res.data?.preview) {
        throw new Error(res.errorText || 'Erro ao gerar prévia voz + música.');
      }
      const p = res.data.preview;
      setMixPreviewUrl(`data:${p.mimeType};base64,${p.audioBase64}`);
      setMixPreviewTelemetry(p.telemetry);
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setMixingPreview(false);
    }
  };

  const handleAnalyzeBook = async () => {
    if (!selectedBookId) return;
    setAnalyzingBook(true);
    setErrorMsg(null);
    try {
      const res = await safeApiFetch<{ analysis: SoundtrackBookAnalysis }>(
        `/api/soundtrack/analyze-book/${selectedBookId}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
      );
      if (!res.ok || !res.data?.analysis) {
        throw new Error(res.errorText || 'Falha ao analisar obra.');
      }
      setBookAnalysis(res.data.analysis);
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setAnalyzingBook(false);
    }
  };

  const handleRemixJob = async (disableMusic = false) => {
    if (!selectedJobId || !config) return;
    setRemixing(true);
    setRemixStatusMsg(null);
    setErrorMsg(null);
    try {
      const override = disableMusic
        ? { enabled: false, mode: 'sem_musica' as SoundtrackMode }
        : {
            enabled: config.enabled && config.mode !== 'sem_musica',
            mode: config.mode === 'sem_musica' ? ('suave' as SoundtrackMode) : config.mode,
            intensityPreset: config.intensityPreset ?? 'equilibrada',
            categoryId: config.categoryId,
            selectedTrackId: config.selectedTrackId,
            continuityMode: config.continuityMode,
            transitionStyle: config.transitionStyle,
            transitionSec: config.transitionSec,
            voiceVolumeDb: config.voiceVolumeDb,
            musicVolumeDb: config.musicVolumeDb,
            duckingIntensity: config.duckingIntensity,
            vocalPresenceCarve: config.vocalPresenceCarve,
            introFadeSec: config.introFadeSec,
            outroFadeSec: config.outroFadeSec,
            minCueSpanSec: config.minCueSpanSec,
          };

      const res = await safeApiFetch<{ job: JobRecord }>(
        `/api/soundtrack/jobs/${selectedJobId}/remix`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(override),
        }
      );
      if (!res.ok || !res.data?.job) {
        throw new Error(res.errorText || 'Falha ao remixar trilha do audiolivro.');
      }
      await onJobsUpdated?.();
      setRemixStatusMsg(
        disableMusic
          ? 'Trilha removida e narração falada original restaurada sem reprocessar o Piper.'
          : `Audiolivro remixado com "${res.data.job.soundtrackReport?.primaryTrackTitle || config.selectedTrackId}" sem regerar segmentos.`
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setRemixing(false);
    }
  };

  if (loading || !config) {
    return (
      <div className="space-y-6">
        <PanelSkeleton lines={2} />
        <PanelSkeleton lines={5} />
      </div>
    );
  }

  const categoryTracks = tracks.filter((t) => t.categoryId === activeCategory);
  const selectedTrackSpec =
    tracks.find((t) => t.id === config.selectedTrackId) ?? tracks[0];
  const selectedTrackNeedsImport = Boolean(
    selectedTrackSpec?.requiresUserImport && !selectedTrackSpec?.isImported
  );
  const compA = tracks.find((t) => t.id === compareTrackA) ?? tracks[0];
  const compB = tracks.find((t) => t.id === compareTrackB) ?? tracks[1] ?? tracks[0];
  const activeJobObj = completedJobs.find((j) => j.id === selectedJobId);

  return (
    <div className="space-y-6 sm:space-y-8">
      <PageHeader
        eyebrow="Epona Soundtrack Engine · Pós-produção Independente"
        title="Estúdio de Trilhas Sonoras"
        description="Ambientação instrumental inteligente aplicada após a síntese do Piper Local TTS. A voz permanece sempre em primeiro plano com ducking automático e recorte de frequências."
        actions={
          <>
            <button
              type="button"
              onClick={handlePrewarmLibrary}
              disabled={prewarming}
              className={UI_BTN_SECONDARY}
            >
              {prewarming ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>
                Cache local ({cachedCount.cached}/{cachedCount.total} faixas)
              </span>
            </button>

            <button
              type="button"
              onClick={handleResetDefaults}
              disabled={saving}
              className={UI_BTN_SECONDARY}
            >
              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Restaurar Padrão Universal</span>
            </button>
          </>
        }
      />

      {errorMsg && (
        <StatusBanner
          variant="error"
          message={errorMsg}
          onDismiss={() => setErrorMsg(null)}
        />
      )}

      {saveNotice && (
        <StatusBanner
          variant="success"
          message={saveNotice}
          onDismiss={() => setSaveNotice(null)}
        />
      )}

      {/* Mode Selection + Mix Controls */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className={`lg:col-span-7 ${UI_CARD} p-5 sm:p-6 space-y-5`}>
          <div className="flex items-center justify-between gap-4">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <Music className="w-4 h-4 text-teal-700 dark:text-amber-400" />
              <span>Modo de Ambientação Padrão</span>
            </h2>

            <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={config.enabled && config.mode !== 'sem_musica'}
                onChange={(e) => {
                  const enabled = e.target.checked;
                  void handleSaveConfig({
                    enabled,
                    mode: enabled
                      ? config.mode === 'sem_musica'
                        ? 'suave'
                        : config.mode
                      : 'sem_musica',
                  });
                }}
                className="h-4 w-4 rounded border-slate-300 dark:border-slate-600 text-teal-700 dark:text-amber-500"
              />
              <span>Trilha sonora ativada</span>
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {MODE_OPTIONS.map((m) => {
              const selected = config.mode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() =>
                    void handleSaveConfig({
                      enabled: m.id !== 'sem_musica',
                      mode: m.id,
                    })
                  }
                  className={`p-3.5 text-left rounded-lg border transition-colors ${
                    selected
                      ? 'border-teal-700 dark:border-amber-400 bg-teal-50/60 dark:bg-amber-500/10'
                      : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {m.label}
                    </span>
                    {m.id === 'sem_musica' ? (
                      <VolumeX className="w-4 h-4 text-slate-400" />
                    ) : (
                      <Volume2 className="w-4 h-4 text-teal-700 dark:text-amber-400" />
                    )}
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-400 mt-1 leading-relaxed">
                    {m.desc}
                  </p>
                </button>
              );
            })}
          </div>

          <div className="pt-2 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-xs text-slate-500 dark:text-slate-400">Trilha selecionada no estúdio</p>
              <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                {selectedTrackSpec?.title} ·{' '}
                <span className="font-normal text-slate-600 dark:text-slate-400">
                  {selectedTrackSpec?.categoryName}
                </span>
              </p>
            </div>

            <button
              type="button"
              onClick={() => handleSaveConfig()}
              disabled={saving}
              className={UI_BTN_PRIMARY}
            >
              {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Save className="w-3.5 h-3.5" aria-hidden="true" />}
              <span>Salvar Preferências</span>
            </button>
          </div>
        </div>

        {/* Mixagem, Intensidade da Música & Ducking */}
        <div className={`lg:col-span-5 ${UI_CARD} p-5 sm:p-6 space-y-4`}>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
            <Sliders className="w-4 h-4 text-teal-700 dark:text-amber-400" />
            <span>Intensidade da Música e Equilíbrio</span>
          </h2>

          {/* 4 Music Intensity Presets */}
          <div className="space-y-1.5">
            <span className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
              Presença musical durante a narração
            </span>
            <div className="grid grid-cols-2 gap-2">
              {INTENSITY_PRESET_OPTIONS.map((preset) => {
                const active = (config.intensityPreset ?? 'equilibrada') === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => {
                      if (preset.id === 'personalizada') {
                        void handleSaveConfig({ intensityPreset: 'personalizada' });
                      } else {
                        void handleSaveConfig({
                          intensityPreset: preset.id,
                          musicVolumeDb: preset.musicVolumeDb,
                          duckingIntensity: preset.duckingIntensity,
                        });
                      }
                    }}
                    className={`px-3 py-2 text-left rounded-lg border transition-colors ${
                      active
                        ? 'border-teal-700 dark:border-amber-400 bg-teal-50/70 dark:bg-amber-500/10'
                        : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                    }`}
                  >
                    <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      {preset.label}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug mt-0.5">
                      {preset.desc}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-3 text-xs pt-1 border-t border-slate-100 dark:border-slate-800">
            <label className="block">
              <div className="flex justify-between font-medium text-slate-700 dark:text-slate-300 mb-1">
                <span>Volume da narração</span>
                <span className="font-mono tabular-nums">
                  {config.voiceVolumeDb >= 0 ? `+${config.voiceVolumeDb}` : config.voiceVolumeDb} dB
                </span>
              </div>
              <input
                type="range"
                min={-6}
                max={6}
                step={0.5}
                value={config.voiceVolumeDb}
                onChange={(e) =>
                  setConfig({ ...config, voiceVolumeDb: Number(e.target.value) })
                }
                className="w-full accent-teal-700 dark:accent-amber-400"
              />
            </label>

            <label className="block">
              <div className="flex justify-between font-medium text-slate-700 dark:text-slate-300 mb-1">
                <span>Volume base da trilha (nas pausas)</span>
                <span className="font-mono tabular-nums">
                  {config.musicVolumeDb >= 0 ? `+${config.musicVolumeDb}` : config.musicVolumeDb} dB
                </span>
              </div>
              <input
                type="range"
                min={-18}
                max={2}
                step={0.5}
                value={config.musicVolumeDb}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    intensityPreset: 'personalizada',
                    musicVolumeDb: Number(e.target.value),
                  })
                }
                className="w-full accent-teal-700 dark:accent-amber-400"
              />
            </label>

            <label className="block">
              <div className="flex justify-between font-medium text-slate-700 dark:text-slate-300 mb-1">
                <span>Ducking suave na fala (redução natural)</span>
                <span className="font-mono tabular-nums">
                  {Math.round(config.duckingIntensity * 100)}%
                </span>
              </div>
              <input
                type="range"
                min={0.15}
                max={1.0}
                step={0.05}
                value={config.duckingIntensity}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    intensityPreset: 'personalizada',
                    duckingIntensity: Number(e.target.value),
                  })
                }
                className="w-full accent-teal-700 dark:accent-amber-400"
              />
            </label>

            <div className="grid grid-cols-2 gap-3 pt-1">
              <label className="block">
                <span className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                  Continuidade
                </span>
                <select
                  value={config.continuityMode}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      continuityMode: e.target.value as SoundtrackContinuityMode,
                    })
                  }
                  className={UI_INPUT_COMPACT}
                >
                  {CONTINUITY_OPTIONS.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                  Transição entre faixas
                </span>
                <select
                  value={config.transitionStyle}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      transitionStyle: e.target.value as SoundtrackTransitionStyle,
                    })
                  }
                  className={UI_INPUT_COMPACT}
                >
                  <option value="cruzamento_suave">Cruzamento Suave</option>
                  <option value="fade_neutro">Fade Neutro</option>
                </select>
              </label>
            </div>

            <label className="inline-flex items-center gap-2 pt-1 cursor-pointer text-slate-700 dark:text-slate-300">
              <input
                type="checkbox"
                checked={config.vocalPresenceCarve}
                onChange={(e) =>
                  setConfig({ ...config, vocalPresenceCarve: e.target.checked })
                }
                className="h-4 w-4 rounded border-slate-300 dark:border-slate-600 text-teal-700 dark:text-amber-500"
              />
              <span>Recorte espectral na faixa da voz (1,1 kHz / 2,4 kHz)</span>
            </label>
          </div>
        </div>
      </section>

      {/* 12 Categories & Track Browser */}
      <section className={`${UI_CARD} p-5 sm:p-6 space-y-5`}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Biblioteca Musical ({categories.length} categorias · {tracks.length} faixas)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              11 categorias originais do Epona Sound Lab (CC0 1.0) + Categoria L independente (Música Druídica via importação local autorizada pelo usuário).
            </p>
          </div>
        </div>

        {/* Category selector grid */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2.5">
          {categories.map((cat) => {
            const isActive = activeCategory === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => setActiveCategory(cat.id)}
                className={`px-3 py-2.5 text-left rounded-lg border transition-colors ${
                  isActive
                    ? 'border-teal-700 dark:border-amber-400 bg-teal-50/70 dark:bg-amber-500/10'
                    : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-[#171d29]'
                }`}
              >
                <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                  Categoria {cat.code}
                </div>
                <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 mt-0.5 truncate">
                  {cat.name}
                </div>
              </button>
            );
          })}
        </div>

        {/* Tracks for active category */}
        <div
          className={`grid grid-cols-1 ${
            categoryTracks.length === 1 ? '' : 'md:grid-cols-2'
          } gap-4 pt-2`}
        >
          {categoryTracks.map((track) => {
            const isSelected = config.selectedTrackId === track.id;
            const isPlaying = playingTrackId === track.id;
            const needsImport = Boolean(track.requiresUserImport && !track.isImported);
            const trackPreviewVersion = encodeURIComponent(track.importedAt || 'builtin');

            return (
              <div
                key={track.id}
                className={`p-4 rounded-xl border space-y-3 ${
                  isSelected
                    ? 'border-teal-700 dark:border-amber-400 bg-teal-50/30 dark:bg-amber-500/5'
                    : 'border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0e121a]'
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {track.title}
                      </h3>
                      {track.requiresUserImport && (
                        <span
                          className={`text-[10px] font-semibold px-2 py-0.5 rounded border ${
                            track.isImported
                              ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/60'
                              : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/60'
                          }`}
                        >
                          {track.isImported ? 'Importada pelo usuário' : 'Aguardando importação'}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      {track.instruments.join(' · ')}
                    </p>
                  </div>

                  <span className="font-mono text-[11px] text-slate-600 dark:text-amber-300 shrink-0">
                    {track.requiresUserImport
                      ? track.isImported && track.importedDurationSec
                        ? formatDuration(track.importedDurationSec)
                        : 'Sem arquivo'
                      : `${track.musicalKey} · ${track.bpm} BPM`}
                  </span>
                </div>

                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                  {track.description}
                </p>

                <div className="text-[11px] text-slate-500 dark:text-slate-400 space-y-0.5 border-t border-slate-200/70 dark:border-slate-800 pt-2">
                  <div>
                    <strong>Origem:</strong> {track.origin}
                  </div>
                  <div>
                    <strong>Licença:</strong> {track.license}
                  </div>
                  <div>
                    <strong>Segurança vocal:</strong> {track.verificationNote}
                  </div>
                </div>

                {track.requiresUserImport && (
                  <div
                    data-testid="druidic-import-panel"
                    className="p-3.5 rounded-lg bg-white dark:bg-[#12161f] border border-slate-200 dark:border-slate-700 space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        Importação Legal de Áudio Druídico
                      </span>
                      {track.referenceUrl && (
                        <a
                          href={track.referenceUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-teal-700 dark:text-amber-400 hover:underline"
                        >
                          <span>Abrir referência no YouTube (tk-74lmkacs)</span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </div>

                    <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
                      Para respeitar direitos autorais, o aplicativo não extrai nem baixa faixas do YouTube.
                      Se você possui o arquivo de áudio autorizado/licenciado localmente, envie abaixo (MP3, WAV, FLAC, M4A, AAC ou OGG).
                      O áudio será normalizado e repetido em loop contínuo durante toda a narração, encerrando exatamente com a voz.
                    </p>

                    {track.isImported && (
                      <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/50 text-xs text-emerald-900 dark:text-emerald-200">
                        <div className="space-y-0.5">
                          <p className="font-semibold">
                            Arquivo ativo: {track.importedFilename}
                          </p>
                          <p className="text-[11px] font-mono tabular-nums">
                            Duração real: {formatDuration(track.importedDurationSec ?? track.durationSec)} ·{' '}
                            {formatBytes(track.importedSizeBytes)}
                          </p>
                        </div>
                        <button
                          type="button"
                          disabled={removingDruidic}
                          onClick={handleRemoveDruidic}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold text-red-700 dark:text-red-300 bg-white dark:bg-[#191f2c] border border-red-200 dark:border-red-900/60 rounded hover:bg-red-50 dark:hover:bg-red-950/40"
                        >
                          {removingDruidic ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Trash2 className="w-3 h-3" />
                          )}
                          <span>Remover</span>
                        </button>
                      </div>
                    )}

                    <div className="space-y-2.5">
                      <input
                        ref={druidicInputRef}
                        type="file"
                        accept=".mp3,.wav,.flac,.m4a,.aac,.ogg,.webm,.opus"
                        onChange={(e) => setDruidicFile(e.target.files?.[0] ?? null)}
                        className="block w-full text-xs text-slate-700 dark:text-slate-300 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border file:border-slate-300 dark:file:border-slate-700 file:text-xs file:font-semibold file:bg-slate-100 dark:file:bg-[#191f2c] file:text-slate-800 dark:file:text-slate-100 hover:file:bg-slate-200"
                        data-testid="druidic-file-input"
                      />

                      <label className="flex items-start gap-2 text-[11px] text-slate-700 dark:text-slate-300 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={druidicRightsConfirmed}
                          onChange={(e) => setDruidicRightsConfirmed(e.target.checked)}
                          className="mt-0.5 h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-600 text-teal-700 dark:text-amber-500"
                          data-testid="druidic-rights-checkbox"
                        />
                        <span>
                          Confirmo que possuo os direitos autorais ou autorização/licença de uso para este arquivo de áudio local.
                        </span>
                      </label>

                      <button
                        type="button"
                        disabled={!druidicFile || !druidicRightsConfirmed || importingDruidic}
                        onClick={handleImportDruidic}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg transition-colors"
                        data-testid="druidic-import-submit"
                      >
                        {importingDruidic ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Upload className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {track.isImported
                            ? 'Substituir áudio druídico'
                            : 'Importar áudio druídico'}
                        </span>
                      </button>
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() =>
                      void handleSaveConfig({
                        enabled: true,
                        mode: config.mode === 'sem_musica' ? 'suave' : config.mode,
                        categoryId: track.categoryId,
                        selectedTrackId: track.id,
                      })
                    }
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                      isSelected
                        ? 'bg-teal-700 dark:bg-amber-500 text-white dark:text-slate-950'
                        : 'bg-white dark:bg-[#191f2c] text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-[#222a3a]'
                    }`}
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>{isSelected ? 'Selecionada' : 'Selecionar faixa'}</span>
                  </button>

                  <button
                    type="button"
                    disabled={needsImport}
                    onClick={() => setPlayingTrackId(isPlaying ? null : track.id)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#191f2c] border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-slate-100 dark:hover:bg-[#222a3a] disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>
                      {needsImport
                        ? 'Importe arquivo para ouvir'
                        : isPlaying
                          ? 'Fechar player'
                          : 'Ouvir trilha pura'}
                    </span>
                  </button>
                </div>

                {isPlaying && !needsImport && (
                  <audio
                    key={`${track.id}-${trackPreviewVersion}`}
                    controls
                    autoPlay
                    preload="none"
                    src={`/api/soundtrack/tracks/${encodeURIComponent(track.id)}/preview?v=${trackPreviewVersion}`}
                    className="w-full h-9 mt-2"
                  />
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Live Voice + Music Mix Previewer + Book Analysis */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className={`${UI_CARD} p-5 sm:p-6 space-y-4`}>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
            <Headphones className="w-4 h-4 text-teal-700 dark:text-amber-400" />
            <span>Testar Prévia Real: Voz (Piper) + Música (Ducking)</span>
          </h2>
          <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            Sintetiza duas frases reais com uma pausa central de 2,2 segundos para você ouvir a música recuando na fala e subindo com suavidade no silêncio.
          </p>

          <textarea
            rows={2}
            value={previewText}
            onChange={(e) => setPreviewText(e.target.value)}
            className={UI_INPUT_COMPACT}
          />

          <button
            type="button"
            onClick={handlePreviewMix}
            disabled={mixingPreview || selectedTrackNeedsImport}
            className={UI_BTN_PRIMARY}
          >
            {mixingPreview ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Play className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>Gerar Prévia Voz + Trilha</span>
          </button>

          {selectedTrackNeedsImport && (
            <p className="text-[11px] text-amber-700 dark:text-amber-300 flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>Importe um arquivo de áudio local na Categoria L (Música Druídica) acima para testar a prévia com esta faixa.</span>
            </p>
          )}

          {mixPreviewUrl && (
            <div className="space-y-2 pt-2">
              <audio controls autoPlay src={mixPreviewUrl} className="w-full h-10" />
              {mixPreviewTelemetry && (
                <dl className="grid grid-cols-2 sm:grid-cols-4 gap-2 p-3 rounded-lg bg-slate-50 dark:bg-[#0e121a] border border-slate-200 dark:border-slate-800 text-[11px] font-mono tabular-nums">
                  <div>
                    <dt className="text-slate-500">Voz na mix</dt>
                    <dd className="font-semibold text-slate-900 dark:text-slate-100">
                      {mixPreviewTelemetry.mixedSpeechRmsDb} dB
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Música na fala</dt>
                    <dd className="font-semibold text-teal-700 dark:text-amber-300">
                      {mixPreviewTelemetry.musicToVoiceRatioPercent}% ({mixPreviewTelemetry.estimatedSpeechMusicRmsDb} dB)
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Música na pausa</dt>
                    <dd className="font-semibold text-slate-900 dark:text-slate-100">
                      {mixPreviewTelemetry.mixedPauseMusicRmsDb} dB
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Contraste Voz/Fundo</dt>
                    <dd className="font-semibold text-emerald-700 dark:text-emerald-400">
                      +{mixPreviewTelemetry.speechToMusicContrastDb} dB
                    </dd>
                  </div>
                </dl>
              )}
            </div>
          )}
        </div>

        {/* Book Analyzer + Comparison */}
        <div className={`${UI_CARD} p-5 sm:p-6 space-y-4`}>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-teal-700 dark:text-amber-400" />
            <span>Inteligência Musical por Obra & Comparação</span>
          </h2>

          <div className="flex flex-wrap gap-2">
            <select
              value={selectedBookId}
              onChange={(e) => setSelectedBookId(e.target.value)}
              className={`${UI_INPUT_COMPACT} flex-1 min-w-[200px]`}
            >
              {books.length === 0 ? (
                <option value="">Nenhum livro importado ainda</option>
              ) : (
                books.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.title} ({b.author})
                  </option>
                ))
              )}
            </select>

            <button
              type="button"
              disabled={!selectedBookId || analyzingBook}
              onClick={handleAnalyzeBook}
              className={UI_BTN_SECONDARY}
            >
              {analyzingBook ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />}
              <span>Analisar Livro</span>
            </button>
          </div>

          {bookAnalysis && (
            <div className={`${UI_WELL} p-3.5 text-xs space-y-1.5`}>
              <div className="flex justify-between font-semibold text-slate-900 dark:text-slate-100">
                <span>Recomendação: {bookAnalysis.detectedGenreLabel}</span>
                <span className="font-mono">{Math.round(bookAnalysis.confidence * 100)}%</span>
              </div>
              <p className="text-slate-600 dark:text-slate-300">{bookAnalysis.atmosphereSummary}</p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {bookAnalysis.antiFalseAlarmNote}
              </p>
            </div>
          )}

          {/* Side-by-side Track Comparison */}
          <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-3">
            <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">
              Comparar duas trilhas lado a lado
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {[
                { val: compareTrackA, set: setCompareTrackA, spec: compA, label: 'Faixa A' },
                { val: compareTrackB, set: setCompareTrackB, spec: compB, label: 'Faixa B' },
              ].map((col) => (
                <div
                  key={col.label}
                  className={`${UI_WELL} p-3 space-y-2`}
                >
                  <select
                    value={col.val}
                    onChange={(e) => col.set(e.target.value)}
                    className={UI_INPUT_COMPACT}
                  >
                    {tracks.map((t) => (
                      <option key={t.id} value={t.id}>
                        [{t.categoryName}] {t.title}
                      </option>
                    ))}
                  </select>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    {col.spec.instruments.join(' · ')} (
                    {col.spec.requiresUserImport
                      ? col.spec.isImported && col.spec.importedDurationSec
                        ? formatDuration(col.spec.importedDurationSec)
                        : 'Aguardando importação'
                      : `${col.spec.bpm} BPM`}
                    )
                  </p>
                  {col.spec.requiresUserImport && !col.spec.isImported ? (
                    <p className="text-[11px] text-amber-700 dark:text-amber-300 py-1.5">
                      Importe um arquivo na Categoria L para ouvir esta faixa.
                    </p>
                  ) : (
                    <audio
                      key={`${col.spec.id}-${col.spec.importedAt || 'builtin'}`}
                      controls
                      preload="none"
                      src={`/api/soundtrack/tracks/${encodeURIComponent(col.spec.id)}/preview?v=${encodeURIComponent(col.spec.importedAt || 'builtin')}`}
                      className="w-full h-8"
                    />
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Remix existing completed audiobook without regenerating Piper voice */}
      <section className={`${UI_CARD} p-5 sm:p-6 space-y-4`}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Aplicar ou Remixar Trilha em Audiolivro Concluído (sem regerar voz)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Usa a gravação pura de voz preservada no servidor para trocar a trilha, ajustar volumes ou remover a música instantaneamente.
            </p>
          </div>
        </div>

        {completedJobs.length === 0 ? (
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Nenhum audiolivro concluído disponível ainda para remixagem.
          </p>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <select
                value={selectedJobId}
                onChange={(e) => setSelectedJobId(e.target.value)}
                className={`${UI_INPUT_COMPACT} flex-1 min-w-[240px]`}
              >
                {completedJobs.map((j) => (
                  <option key={j.id} value={j.id}>
                    {j.bookTitle || 'Audiolivro'} — {formatDuration(j.finalDurationSec)} (
                    {j.soundtrackReport?.status === 'applied'
                      ? `Trilha: ${j.soundtrackReport.primaryTrackTitle}`
                      : 'Sem trilha'}
                    )
                  </option>
                ))}
              </select>

              <button
                type="button"
                disabled={remixing || !selectedJobId || selectedTrackNeedsImport}
                onClick={() => handleRemixJob(false)}
                className={UI_BTN_PRIMARY}
              >
                {remixing ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Music className="w-3.5 h-3.5" aria-hidden="true" />}
                <span>Aplicar / Remixar Trilha Atual</span>
              </button>

              <button
                type="button"
                disabled={remixing || !selectedJobId}
                onClick={() => handleRemixJob(true)}
                className={UI_BTN_SECONDARY}
              >
                <VolumeX className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Remover Música (Voz Pura)</span>
              </button>
            </div>

            {selectedTrackNeedsImport && (
              <p className="text-[11px] text-amber-700 dark:text-amber-300 flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>A faixa Música Druídica selecionada requer importação de arquivo local autorizado acima antes da remixagem.</span>
              </p>
            )}

            {remixStatusMsg && (
              <StatusBanner
                variant="success"
                message={remixStatusMsg}
                onDismiss={() => setRemixStatusMsg(null)}
              />
            )}

            {activeJobObj?.soundtrackReport && (
              <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-[#0e121a] border border-slate-200 dark:border-slate-800 text-xs space-y-2">
                <div className="flex flex-wrap justify-between gap-2 font-medium text-slate-900 dark:text-slate-100">
                  <span>
                    Estado atual:{' '}
                    {activeJobObj.soundtrackReport.status === 'applied'
                      ? `Trilha aplicada (${activeJobObj.soundtrackReport.primaryTrackTitle})`
                      : activeJobObj.soundtrackReport.status === 'failed_preserved_voice'
                        ? 'Mixagem falhou (narração preservada)'
                        : 'Somente voz (sem música)'}
                  </span>
                  {activeJobObj.soundtrackReport.telemetry && (
                    <span className="font-mono text-emerald-700 dark:text-emerald-400">
                      Contraste Voz/Fundo: +{activeJobObj.soundtrackReport.telemetry.speechToMusicContrastDb} dB
                    </span>
                  )}
                </div>

                {activeJobObj.soundtrackReport.cues.length > 0 && (
                  <div className="space-y-1 pt-1">
                    {activeJobObj.soundtrackReport.cues.map((c) => (
                      <div
                        key={c.cueIndex}
                        className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-slate-600 dark:text-slate-400"
                      >
                        <span>
                          [{formatDuration(c.startSec)} – {formatDuration(c.endSec)}] {c.trackTitle}
                        </span>
                        <span className="font-sans">{c.arcLabel} · {c.reason}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
