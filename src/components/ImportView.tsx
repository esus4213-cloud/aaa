import { useEffect, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  FileText,
  Film,
  HardDrive,
  Loader2,
  Mic,
  Music,
  Play,
  SlidersHorizontal,
  Sparkles,
  Subtitles,
  Upload,
  Volume2,
} from 'lucide-react';
import { safeApiFetch } from '../lib/apiHelper';
import { formatBytes, formatDuration, formatNumber } from '../lib/format';
import {
  PageHeader,
  StatusBanner,
  UI_BTN_PRIMARY,
  UI_BTN_SECONDARY,
  UI_CARD,
  UI_INPUT,
  UI_INPUT_COMPACT,
  UI_WELL,
} from './ui';
import type {
  ActingMode,
  BookRecord,
  BookValidationResult,
  DirectionPresetRecord,
  EngineDirectionCapabilities,
  IntensityLevel,
  JobVideoConfig,
  NarrativeDirectionSettings,
  NarrationStyleId,
  NarrationStyleSpec,
  NarratorProfileId,
  PacingMode,
  PiperStudioConfig,
  ProductionResourceEstimate,
  ProviderManagerConfig,
  SoundtrackBookAnalysis,
  SoundtrackIntensityPreset,
  SoundtrackJobConfig,
  SoundtrackMode,
  SoundtrackStudioConfig,
  SoundtrackTrackSpec,
  TtsProviderInfo,
  UserDirectionMode,
  VideoAspectRatio,
  VideoCoverRecord,
  VideoFramingMode,
  VideoResolution,
  VideoVisualStyle,
} from '../types';

const NARRATION_STYLE_PRESETS = [
  {
    id: 'Natural',
    label: 'Natural',
    prompt: 'Narração literária limpa, humana e fluida, respeitando pausas naturais sem excessos.',
  },
  {
    id: 'Literário',
    label: 'Literário',
    prompt: 'Narração literária clássica de audiolivro com dicção clara e ritmo equilibrado.',
  },
  {
    id: 'Cinematográfico',
    label: 'Cinematográfico',
    prompt: 'Narração cinematográfica grandiosa com pausas estratégicas e contraste entre cenas.',
  },
  {
    id: 'Dramático',
    label: 'Dramático',
    prompt: 'Narração dramática com presença emocional firme em diálogos e viradas de tensão.',
  },
  {
    id: 'Contemplativo',
    label: 'Contemplativo',
    prompt: 'Narração serena e contemplativa, valorizando descrições poéticas e reflexões.',
  },
  {
    id: 'Suspense',
    label: 'Suspense',
    prompt: 'Narração envolvente com construção gradual de expectativa e pausas pré-revelação.',
  },
  {
    id: 'Terror',
    label: 'Terror',
    prompt: 'Narração sombria e opressiva com cadência firme e pausas inquietantes.',
  },
  {
    id: 'Épico',
    label: 'Épico',
    prompt: 'Narração solene e heroica para grandes crônicas, batalhas e sagas literárias.',
  },
];

const PIPER_QUICK_EMOTIONS: Array<{ id: string; label: string }> = [
  { id: 'auto', label: 'Automático pelo contexto' },
  { id: 'alegria', label: 'Alegria' },
  { id: 'tristeza', label: 'Tristeza' },
  { id: 'medo', label: 'Medo' },
  { id: 'raiva', label: 'Raiva' },
  { id: 'surpresa', label: 'Surpresa' },
  { id: 'ansiedade', label: 'Ansiedade' },
  { id: 'curiosidade', label: 'Curiosidade' },
  { id: 'esperanca', label: 'Esperança' },
  { id: 'saudade', label: 'Saudade' },
  { id: 'solidao', label: 'Solidão' },
  { id: 'alivio', label: 'Alívio' },
  { id: 'ironia', label: 'Ironia' },
  { id: 'admiracao', label: 'Admiração' },
  { id: 'desespero', label: 'Desespero' },
  { id: 'serenidade', label: 'Serenidade' },
  { id: 'melancolia', label: 'Melancolia' },
];

export const LITERARY_GENRES = [
  { id: 'fantasia', label: 'Fantasia', categoryId: 'fantasia', subcategories: ['Fantasia épica', 'Fantasia sombria', 'Fantasia medieval', 'Fantasia mitológica', 'Fantasia celta', 'Alta fantasia', 'Fantasia de aventura'] },
  { id: 'ficcao_cientifica', label: 'Ficção científica', categoryId: 'contemplativo', subcategories: ['Ficção científica espacial', 'Ficção científica distópica', 'Cyberpunk', 'Pós-apocalíptico', 'Biopunk', 'Ficção científica filosófica'] },
  { id: 'romance', label: 'Romance', categoryId: 'romance', subcategories: ['Romance dramático', 'Romance histórico', 'Romance fantástico', 'Romance contemplativo'] },
  { id: 'drama', label: 'Drama', categoryId: 'drama', subcategories: ['Drama psicológico', 'Drama histórico', 'Tragédia', 'Drama familiar', 'Drama existencial'] },
  { id: 'aventura', label: 'Aventura', categoryId: 'aventura', subcategories: ['Exploração', 'Viagem', 'Sobrevivência', 'Ação heroica'] },
  { id: 'terror', label: 'Terror', categoryId: 'terror_psicologico', subcategories: ['Terror psicológico', 'Terror sobrenatural', 'Horror cósmico', 'Entidades ancestrais', 'Relatos proibidos', 'Investigação macabra', 'Horror atmosférico', 'Desespero e sobrevivência'] },
  { id: 'suspense', label: 'Suspense e mistério', categoryId: 'suspense', subcategories: ['Investigação', 'Mistério sobrenatural', 'Suspense psicológico', 'Suspense policial', 'Segredos e conspirações'] },
  { id: 'horror_cosmico', label: 'Horror cósmico', categoryId: 'horror_cosmico', subcategories: ['Pesquisa proibida', 'Abismo ancestral', 'Entidades estelares', 'Loucura sutil'] },
  { id: 'historico', label: 'Histórico', categoryId: 'historico_documental', subcategories: ['Crônicas seculares', 'Guerra e paz', 'Antiguidade', 'Época clássica'] },
  { id: 'mitologia', label: 'Mitologia e fantasia mitológica', categoryId: 'fantasia_epica', subcategories: ['Deuses e heróis', 'Lendas antigas', 'Panteões perdidos', 'Épico mitológico'] },
  { id: 'filosofia', label: 'Filosofia e reflexão', categoryId: 'contemplativo', subcategories: ['Ensaios morais', 'Diálogos reflexivos', 'Contemplação existencial', 'Sabedoria clássica'] },
  { id: 'documental', label: 'Documental e biográfico', categoryId: 'historico_documental', subcategories: ['Biografia narrativa', 'Investigação documental', 'Retrato histórico', 'Memórias reais'] },
];

const GENRE_DIRECTION_PROFILES: Record<
  string,
  {
    narrationStyleId: NarrationStyleId;
    narratorProfile: NarratorProfileId;
    pacing: PacingMode;
    intensity: IntensityLevel;
    presetId: string;
    videoStyle: VideoVisualStyle;
  }
> = {
  fantasia: { narrationStyleId: 'fantasia', narratorProfile: 'fantasia', pacing: 'dinamico', intensity: 'expressiva', presetId: 'Épico', videoStyle: 'fantasy_adventure' },
  ficcao_cientifica: { narrationStyleId: 'cinematografico', narratorProfile: 'cinematografico', pacing: 'dinamico', intensity: 'moderada', presetId: 'Cinematográfico', videoStyle: 'atmospheric' },
  romance: { narrationStyleId: 'romance', narratorProfile: 'intimo', pacing: 'natural', intensity: 'expressiva', presetId: 'Dramático', videoStyle: 'romance_drama' },
  drama: { narrationStyleId: 'dramatico', narratorProfile: 'dramatico', pacing: 'natural', intensity: 'expressiva', presetId: 'Dramático', videoStyle: 'romance_drama' },
  aventura: { narrationStyleId: 'aventura', narratorProfile: 'epico', pacing: 'dinamico', intensity: 'expressiva', presetId: 'Épico', videoStyle: 'fantasy_adventure' },
  terror: { narrationStyleId: 'terror', narratorProfile: 'terror', pacing: 'suspense', intensity: 'expressiva', presetId: 'Terror', videoStyle: 'terror_horror' },
  suspense: { narrationStyleId: 'suspense', narratorProfile: 'suspense', pacing: 'suspense', intensity: 'moderada', presetId: 'Suspense', videoStyle: 'terror_horror' },
  horror_cosmico: { narrationStyleId: 'horror_cosmico', narratorProfile: 'horror_cosmico', pacing: 'contemplativo', intensity: 'expressiva', presetId: 'Terror', videoStyle: 'terror_horror' },
  historico: { narrationStyleId: 'documental', narratorProfile: 'documental', pacing: 'contemplativo', intensity: 'moderada', presetId: 'Literário', videoStyle: 'documental' },
  mitologia: { narrationStyleId: 'epico', narratorProfile: 'epico', pacing: 'contemplativo', intensity: 'expressiva', presetId: 'Épico', videoStyle: 'fantasy_adventure' },
  filosofia: { narrationStyleId: 'contemplativo', narratorProfile: 'contemplativo', pacing: 'contemplativo', intensity: 'suave', presetId: 'Contemplativo', videoStyle: 'atmospheric' },
  documental: { narrationStyleId: 'documental', narratorProfile: 'documental', pacing: 'natural', intensity: 'suave', presetId: 'Natural', videoStyle: 'documental' },
};

export const VIDEO_VISUAL_STYLE_OPTIONS: Array<{
  id: VideoVisualStyle;
  label: string;
  description: string;
}> = [
  { id: 'cover_info_card', label: 'Capa + Card Editorial', description: 'Capa limpa com título, autor e selo discreto.' },
  { id: 'static_cover', label: 'Capa Estática Pura', description: 'Renderização mais rápida e leve (ideal para livros longos).' },
  { id: 'animated_cover', label: 'Capa com Movimento Suave', description: 'Flutuação e respiração visual contínua de baixa sobrecarga.' },
  { id: 'audio_visualizer', label: 'Visualizador de Áudio', description: 'Ondas sonoras sincronizadas com a voz do narrador.' },
  { id: 'atmospheric', label: 'Atmosférico', description: 'Vinheta suave e contraste cinematográfico equilibrado.' },
  { id: 'fantasy_adventure', label: 'Fantasia e Aventura', description: 'Tons dourados quentes com movimento épico.' },
  { id: 'terror_horror', label: 'Terror e Suspense', description: 'Contraste sombrio e vinheta densa.' },
  { id: 'romance_drama', label: 'Romance e Drama', description: 'Paleta acolhedora com foco emocional.' },
  { id: 'documental', label: 'Documental / Histórico', description: 'Estética sóbria e nítida para não-ficção.' },
  { id: 'cinematic', label: 'Cinematográfico Widescreen', description: 'Moldura dramática e gradiente profundo.' },
];

interface ImportViewProps {
  providers: TtsProviderInfo[];
  providerManager: ProviderManagerConfig | null;
  preselectedBook?: BookRecord | null;
  onClearPreselectedBook: () => void;
  onBookImported: (book: BookRecord) => void;
  onJobStarted: (jobId: string) => void;
  onOpenDirectionStudio?: (bookId: string) => void;
  onOpenSoundtrackStudio?: () => void;
}

export function ImportView({
  providers,
  providerManager,
  preselectedBook,
  onClearPreselectedBook,
  onBookImported,
  onJobStarted,
  onOpenDirectionStudio,
  onOpenSoundtrackStudio,
}: ImportViewProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [inputMode, setInputMode] = useState<'file' | 'paste'>('file');
  const [dragActive, setDragActive] = useState(false);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [titleInput, setTitleInput] = useState('');
  const [authorInput, setAuthorInput] = useState('');
  const [languageInput, setLanguageInput] = useState('pt-BR');
  const [pastedText, setPastedText] = useState('');

  const [extracting, setExtracting] = useState(false);
  const [extractProgressLabel, setExtractProgressLabel] = useState<string | null>(null);
  const [extractError, setExtractError] = useState<string | null>(null);
  const [extractNeedsReload, setExtractNeedsReload] = useState(false);

  const [importedBook, setImportedBook] = useState<BookRecord | null>(preselectedBook ?? null);
  const [validation, setValidation] = useState<BookValidationResult | null>(null);

  const activeBook = preselectedBook ?? importedBook;

  const userSelectedProviderRef = useRef(false);

  const preferredPrimary = providerManager?.primaryProviderId
    ? providers.find(
        (p) =>
          p.id === providerManager.primaryProviderId &&
          p.configured &&
          !p.exhaustedCooldownUntil
      )
    : undefined;

  const defaultProvider =
    preferredPrimary ??
    providers.find((p) => p.id === 'piper-local-tts' && p.configured) ??
    providers.find((p) => p.configured && !p.exhaustedCooldownUntil) ??
    providers.find((p) => p.configured) ??
    providers[0];

  const [providerId, setProviderId] = useState<string>(
    defaultProvider?.id || 'piper-local-tts'
  );
  const currentProvider = providers.find((p) => p.id === providerId) ?? defaultProvider;
  const [voiceId, setVoiceId] = useState<string>(currentProvider?.voices[0]?.id || 'Kore');
  const [narrationPreset, setNarrationPreset] = useState<string>('Natural');
  const [narrationStyle, setNarrationStyle] = useState(NARRATION_STYLE_PRESETS[0].prompt);
  const [narrationSpeed, setNarrationSpeed] = useState<number>(1.0);
  const [masteringPreset, setMasteringPreset] = useState<string>('audiobook_clean');
  const [allowFreeFallback, setAllowFreeFallback] = useState(true);
  const [directionSettings, setDirectionSettings] = useState<NarrativeDirectionSettings>({
    actingMode: 'auto_inteligente',
    userMode: 'automatico',
    narrationStyleId: 'literario',
    directionPresetId: null,
    intensity: 'moderada',
    pacing: 'natural',
    narratorProfile: 'literario',
    resources: {
      interpretativePauses: true,
      contextualBreathing: false,
      whispers: false,
      pacingVariation: true,
      emotionalTransitions: true,
    },
    fidelity: {
      preserveFullText: true,
      noAddedDialogue: true,
      noInventedEffects: true,
      consistentCharacters: true,
    },
  });
  const [dnaStyles, setDnaStyles] = useState<NarrationStyleSpec[]>([]);
  const [dnaPresets, setDnaPresets] = useState<DirectionPresetRecord[]>([]);
  const [directionCaps, setDirectionCaps] = useState<EngineDirectionCapabilities | null>(null);

  const [soundtrackTracks, setSoundtrackTracks] = useState<SoundtrackTrackSpec[]>([]);
  const [soundtrackConfig, setSoundtrackConfig] = useState<SoundtrackJobConfig>({
    enabled: true,
    mode: 'suave',
    intensityPreset: 'equilibrada',
    categoryId: 'universal',
    selectedTrackId: 'universal_horizonte_sereno',
    continuityMode: 'adaptativa_cenas',
    transitionStyle: 'cruzamento_suave',
    transitionSec: 3.5,
    voiceVolumeDb: 0,
    musicVolumeDb: -6,
    duckingIntensity: 0.5,
    vocalPresenceCarve: true,
    introFadeSec: 1.8,
    outroFadeSec: 2.6,
    minCueSpanSec: 45,
  });
  const [selectedGenreId, setSelectedGenreId] = useState<string>('fantasia');
  const [selectedSubgenre, setSelectedSubgenre] = useState<string>('Fantasia épica');
  const [productionMode, setProductionMode] = useState<'audiobook_only' | 'audiobook_and_video'>(
    'audiobook_only'
  );
  const [videoConfig, setVideoConfig] = useState<JobVideoConfig>({
    coverId: 'auto',
    aspectRatio: '16:9',
    resolution: '720p',
    framingMode: 'fit',
    visualStyle: 'cover_info_card',
    subtitlesEnabled: false,
    overlayOptions: {
      showTitle: true,
      showAuthor: true,
      showNarrator: true,
      showCollection: true,
      showBrandMark: true,
    },
    genre: 'Fantasia',
    subgenre: 'Fantasia épica',
  });
  const [availableCovers, setAvailableCovers] = useState<VideoCoverRecord[]>([]);
  const [uploadingCover, setUploadingCover] = useState(false);
  const coverUploadRef = useRef<HTMLInputElement | null>(null);
  const [resourceEstimate, setResourceEstimate] = useState<ProductionResourceEstimate | null>(
    null
  );
  const [estimatingResources, setEstimatingResources] = useState(false);

  const handleGenreChange = (genreId: string) => {
    setSelectedGenreId(genreId);
    const found = LITERARY_GENRES.find((g) => g.id === genreId);
    if (found) {
      const sub = found.subcategories[0] || '';
      setSelectedSubgenre(sub);
      const defaultTrack =
        soundtrackTracks.find((t) => t.categoryId === found.categoryId) || soundtrackTracks[0];
      setSoundtrackConfig((prev) => ({
        ...prev,
        categoryId: found.categoryId as SoundtrackJobConfig['categoryId'],
        genre: found.label,
        subgenre: sub,
        ...(prev.mode === 'automatico' && defaultTrack
          ? { selectedTrackId: defaultTrack.id }
          : {}),
      }));

      const mapped = GENRE_DIRECTION_PROFILES[genreId];
      if (mapped) {
        const matchedPreset = NARRATION_STYLE_PRESETS.find((p) => p.id === mapped.presetId);
        if (matchedPreset) {
          setNarrationPreset(matchedPreset.id);
          setNarrationStyle(matchedPreset.prompt);
        }
        setDirectionSettings((prev) => ({
          ...prev,
          narrationStyleId: mapped.narrationStyleId,
          narratorProfile: mapped.narratorProfile,
          pacing: mapped.pacing,
          intensity: mapped.intensity,
        }));
        setVideoConfig((prev) => ({
          ...prev,
          visualStyle: mapped.videoStyle,
          genre: found.label,
          subgenre: sub,
        }));
      }
    }
  };

  const handleSubgenreChange = (sub: string) => {
    setSelectedSubgenre(sub);
    setSoundtrackConfig((prev) => ({
      ...prev,
      subgenre: sub,
    }));
    setVideoConfig((prev) => ({
      ...prev,
      subgenre: sub,
    }));
  };

  const [soundtrackAnalysis, setSoundtrackAnalysis] =
    useState<SoundtrackBookAnalysis | null>(null);
  const [previewingSoundtrack, setPreviewingSoundtrack] = useState(false);

  const [startingJob, setStartingJob] = useState(false);
  const [jobError, setJobError] = useState<string | null>(null);
  const [testingVoice, setTestingVoice] = useState(false);
  const [testSampleUrl, setTestSampleUrl] = useState<string | null>(null);
  const [testSampleInfo, setTestSampleInfo] = useState<string | null>(null);
  const [testSampleError, setTestSampleError] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      const [libRes, studioRes, stLibRes, covRes] = await Promise.all([
        safeApiFetch<{
          narrationStyles: NarrationStyleSpec[];
          presets: DirectionPresetRecord[];
        }>('/api/direction/library'),
        safeApiFetch<{ config?: PiperStudioConfig }>('/api/providers/piper-local-tts/studio'),
        safeApiFetch<{
          tracks: SoundtrackTrackSpec[];
          studioConfig: SoundtrackStudioConfig;
        }>('/api/soundtrack/library'),
        safeApiFetch<{ covers: VideoCoverRecord[] }>('/api/videos/covers'),
      ]);

      if (libRes.ok && libRes.data) {
        setDnaStyles(libRes.data.narrationStyles || []);
        setDnaPresets(libRes.data.presets || []);
      }

      if (covRes.ok && covRes.data?.covers) {
        setAvailableCovers(covRes.data.covers);
      }

      if (stLibRes.ok && stLibRes.data) {
        setSoundtrackTracks(stLibRes.data.tracks || []);
        if (stLibRes.data.studioConfig) {
          const s = stLibRes.data.studioConfig;
          setSoundtrackConfig({
            enabled: s.enabled,
            mode: s.mode,
            intensityPreset: s.intensityPreset ?? 'equilibrada',
            categoryId: s.categoryId,
            selectedTrackId: s.selectedTrackId,
            continuityMode: s.continuityMode,
            transitionStyle: s.transitionStyle,
            transitionSec: s.transitionSec,
            voiceVolumeDb: s.voiceVolumeDb,
            musicVolumeDb: s.musicVolumeDb,
            duckingIntensity: s.duckingIntensity,
            vocalPresenceCarve: s.vocalPresenceCarve,
            introFadeSec: s.introFadeSec,
            outroFadeSec: s.outroFadeSec,
            minCueSpanSec: s.minCueSpanSec,
          });
        }
      }

      if (studioRes.ok && studioRes.data?.config) {
        const st = studioRes.data.config;
        setNarrationSpeed(st.speed);
        const reversePresetMap: Record<string, string> = {
          natural: 'Natural',
          literario: 'Literário',
          cinematografico: 'Cinematográfico',
          dramatico: 'Dramático',
          contemplativo: 'Contemplativo',
          suspense: 'Suspense',
          terror: 'Terror',
          epico: 'Épico',
        };
        const matchedPresetId = reversePresetMap[st.specialProfileId];
        if (matchedPresetId) {
          const matchedPreset = NARRATION_STYLE_PRESETS.find((p) => p.id === matchedPresetId);
          if (matchedPreset) {
            setNarrationPreset(matchedPreset.id);
            setNarrationStyle(matchedPreset.prompt);
          }
        }
        setDirectionSettings((prev) => ({
          ...prev,
          actingMode:
            st.autoEmotionalDirection || st.autoNarrativeMovement
              ? 'auto_inteligente'
              : 'natural',
          userMode: st.advancedMode ? 'personalizado' : 'automatico',
          narrationStyleId: st.specialProfileId,
          emotionalProfileId: st.emotionalProfileId ?? 'auto',
          narratorProfile: st.narratorProfile,
          intensity:
            st.naturalness >= 0.72
              ? 'expressiva'
              : st.naturalness >= 0.38
                ? 'moderada'
                : 'suave',
          resources: {
            ...prev.resources,
            interpretativePauses: st.pauseIntensity > 0.45,
            pacingVariation: st.autoNarrativeMovement,
            emotionalTransitions: st.autoEmotionalDirection,
          },
          pauseIntensity: st.pauseIntensity,
          naturalness: st.naturalness,
          autoEmotionalDirection: st.autoEmotionalDirection,
          autoNarrativeMovement: st.autoNarrativeMovement,
          piperAdvancedParams: st.advancedParams,
        }));
      }
    })();
  }, []);

  useEffect(() => {
    if (!activeBook?.id) {
      setSoundtrackAnalysis(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      const res = await safeApiFetch<{ analysis?: SoundtrackBookAnalysis }>(
        `/api/soundtrack/analyze-book/${activeBook.id}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            preferredStyleId: directionSettings.narrationStyleId ?? null,
            preferredCategoryId: soundtrackConfig.categoryId ?? null,
            preferredGenreLabel: soundtrackConfig.genre ?? null,
          }),
        }
      );
      if (!cancelled && res.ok && res.data?.analysis) {
        setSoundtrackAnalysis(res.data.analysis);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    activeBook?.id,
    directionSettings.narrationStyleId,
    soundtrackConfig.categoryId,
    soundtrackConfig.genre,
  ]);

  useEffect(() => {
    if (!activeBook?.id) {
      setResourceEstimate(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setEstimatingResources(true);
      void safeApiFetch<{ estimate?: ProductionResourceEstimate }>('/api/jobs/estimate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bookId: activeBook.id,
          providerId: currentProvider?.id || providerId,
          narrationSpeed,
          useDirection:
            directionSettings.actingMode !== 'off' && directionSettings.userMode !== 'simples',
          useSoundtrack: soundtrackConfig.enabled && soundtrackConfig.mode !== 'sem_musica',
          soundtrackMode: soundtrackConfig.mode,
          productionMode,
          videoConfig: productionMode === 'audiobook_and_video' ? videoConfig : null,
        }),
      })
        .then((res) => {
          if (!cancelled && res.ok && res.data?.estimate) {
            setResourceEstimate(res.data.estimate);
          }
        })
        .finally(() => {
          if (!cancelled) setEstimatingResources(false);
        });
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    activeBook?.id,
    currentProvider?.id,
    providerId,
    narrationSpeed,
    directionSettings.actingMode,
    directionSettings.userMode,
    soundtrackConfig.enabled,
    soundtrackConfig.mode,
    productionMode,
    videoConfig,
  ]);

  useEffect(() => {
    const pid = currentProvider?.id || providerId;
    if (!pid) return;
    void (async () => {
      const qs = new URLSearchParams({ providerId: pid, voiceId });
      const res = await safeApiFetch<{ capabilities: EngineDirectionCapabilities }>(
        `/api/direction/capabilities?${qs.toString()}`
      );
      if (res.ok && res.data?.capabilities) {
        setDirectionCaps(res.data.capabilities);
      }
    })();
  }, [currentProvider?.id, providerId, voiceId]);

  // Sync default provider once async providers/manager load (unless user already changed it manually)
  useEffect(() => {
    if (!userSelectedProviderRef.current && defaultProvider?.id) {
      setProviderId(defaultProvider.id);
    }
  }, [defaultProvider?.id]);

  useEffect(() => {
    if (!currentProvider) return;
    const validVoice = currentProvider.voices.some((v) => v.id === voiceId);
    if (!validVoice && currentProvider.voices.length > 0) {
      const bookLang = (activeBook?.language || languageInput).toLowerCase().split('-')[0];
      const langMatch = currentProvider.voices.find(
        (v) =>
          (v.installed === undefined || v.installed) &&
          v.language?.toLowerCase().includes(bookLang)
      );
      setVoiceId((langMatch ?? currentProvider.voices[0]).id);
    }
  }, [currentProvider, voiceId, activeBook?.language, languageInput]);

  const handleFileSelected = (file: File | null) => {
    if (!file) return;
    setSelectedFile(file);
    setExtractError(null);
    setExtractNeedsReload(false);
    if (!titleInput.trim()) {
      const cleanName = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
      setTitleInput(cleanName);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
    const file = e.dataTransfer.files?.[0];
    if (file) handleFileSelected(file);
  };

  const uploadBookChunked = async (
    file: File
  ): Promise<
    Awaited<ReturnType<typeof safeApiFetch<{ book: BookRecord; validation: BookValidationResult }>>>
  > => {
    const chunkSize = 4 * 1024 * 1024;
    const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));

    setExtractProgressLabel(`Preparando envio segmentado (${totalChunks} partes)...`);
    const initRes = await safeApiFetch<{
      success: boolean;
      uploadId: string;
      chunkSizeBytes: number;
    }>('/api/books/import/chunked/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: file.name,
        totalSize: file.size,
        totalChunks,
        title: titleInput.trim() || undefined,
        author: authorInput.trim() || undefined,
        language: languageInput,
      }),
    });

    if (!initRes.ok || !initRes.data?.uploadId) {
      return initRes as unknown as Awaited<
        ReturnType<typeof safeApiFetch<{ book: BookRecord; validation: BookValidationResult }>>
      >;
    }

    const uploadId = initRes.data.uploadId;
    for (let idx = 0; idx < totalChunks; idx++) {
      const start = idx * chunkSize;
      const end = Math.min(file.size, start + chunkSize);
      const slice = file.slice(start, end);
      setExtractProgressLabel(`Enviando parte ${idx + 1} de ${totalChunks}...`);
      const chunkForm = new FormData();
      chunkForm.append('chunk', slice, `part_${idx}.bin`);
      const chunkRes = await safeApiFetch<{ success: boolean }>(
        `/api/books/import/chunked/${encodeURIComponent(uploadId)}/chunk/${idx}`,
        {
          method: 'POST',
          body: chunkForm,
        }
      );
      if (!chunkRes.ok) {
        return chunkRes as unknown as Awaited<
          ReturnType<typeof safeApiFetch<{ book: BookRecord; validation: BookValidationResult }>>
        >;
      }
    }

    setExtractProgressLabel('Extraindo texto e validando conteúdo...');
    return safeApiFetch<{ book: BookRecord; validation: BookValidationResult }>(
      `/api/books/import/chunked/${encodeURIComponent(uploadId)}/complete`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }
    );
  };

  const handleExtractSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setExtractError(null);
    setExtractNeedsReload(false);
    setExtractProgressLabel(null);
    setExtracting(true);

    try {
      let apiRes: Awaited<ReturnType<typeof safeApiFetch<{ book: BookRecord; validation: BookValidationResult }>>>;
      if (inputMode === 'file') {
        if (!selectedFile) {
          throw new Error('Selecione um arquivo de livro (PDF, EPUB, DOCX, TXT, MD ou HTML).');
        }
        if (selectedFile.size === 0) {
          throw new Error('O arquivo selecionado está vazio (0 bytes).');
        }
        if (selectedFile.size > 60 * 1024 * 1024) {
          throw new Error('O arquivo selecionado excede o limite máximo de 60 MB.');
        }

        // Above 20 MB, automatically use 4 MB chunked transfer to avoid Cloud Run / Nginx 32 MiB single-request caps
        if (selectedFile.size > 20 * 1024 * 1024) {
          apiRes = await uploadBookChunked(selectedFile);
        } else {
          const formData = new FormData();
          formData.append('file', selectedFile);
          if (titleInput.trim()) formData.append('title', titleInput.trim());
          if (authorInput.trim()) formData.append('author', authorInput.trim());
          formData.append('language', languageInput);

          apiRes = await safeApiFetch('/api/books/import', {
            method: 'POST',
            body: formData,
          });

          const shouldFallbackChunked =
            !apiRes.ok &&
            !apiRes.authRedirect &&
            !apiRes.serverWarmingUp &&
            selectedFile.size > 2 * 1024 * 1024 &&
            (apiRes.status === 413 || (apiRes.status === 0 && apiRes.backendReachable));

          if (shouldFallbackChunked) {
            apiRes = await uploadBookChunked(selectedFile);
          }
        }
      } else {
        if (!pastedText.trim()) {
          throw new Error('Cole o texto do livro antes de validar.');
        }
        apiRes = await safeApiFetch('/api/books/import-text', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: titleInput.trim() || 'Livro Importado',
            author: authorInput.trim() || 'Autor não informado',
            language: languageInput,
            text: pastedText,
          }),
        });
      }

      if (!apiRes.ok || !apiRes.data?.book) {
        if (apiRes.authRedirect) {
          setExtractNeedsReload(true);
        }
        throw new Error(apiRes.errorText || 'Falha ao extrair conteúdo do livro.');
      }

      setImportedBook(apiRes.data.book);
      setValidation(apiRes.data.validation);
      onBookImported(apiRes.data.book);
    } catch (err) {
      setExtractError((err as Error).message);
    } finally {
      setExtracting(false);
      setExtractProgressLabel(null);
    }
  };

  const handleProviderChange = (nextProviderId: string) => {
    userSelectedProviderRef.current = true;
    setProviderId(nextProviderId);
    setTestSampleUrl(null);
    setTestSampleInfo(null);
    setTestSampleError(null);
    const found = providers.find((p) => p.id === nextProviderId);
    if (found && found.voices.length > 0) {
      const bookLang = (activeBook?.language || languageInput).toLowerCase().split('-')[0];
      const langMatch = found.voices.find(
        (v) =>
          (v.installed === undefined || v.installed) &&
          v.language?.toLowerCase().includes(bookLang)
      );
      setVoiceId((langMatch ?? found.voices[0]).id);
    }
  };

  const handleTestVoiceSample = async () => {
    const targetProvider = currentProvider?.id || providerId;
    setTestingVoice(true);
    setTestSampleError(null);
    setTestSampleInfo(null);
    try {
      const previewExcerpt = activeBook?.previewStart
        ? activeBook.previewStart.slice(0, 180).trim()
        : 'Voz de Epona. Teste real de voz antes de iniciar a produção do audiolivro.';
      if (targetProvider === 'piper-local-tts') {
        const res = await safeApiFetch<{
          ok: boolean;
          audioBase64?: string;
          mimeType?: string;
          metrics?: { durationSec?: number; wordsPerMinute?: number; peakDb?: number };
        }>('/api/providers/piper-local-tts/studio/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            voiceId,
            sampleText: previewExcerpt,
            configOverride: {
              defaultVoiceId: voiceId,
              narratorProfile: directionSettings.narratorProfile,
              specialProfileId: directionSettings.narrationStyleId ?? 'literario',
              emotionalProfileId: directionSettings.emotionalProfileId ?? 'auto',
              speed: narrationSpeed,
              pauseIntensity: directionSettings.pauseIntensity ?? 1.0,
              naturalness: directionSettings.naturalness ?? 0.78,
              autoEmotionalDirection: directionSettings.actingMode !== 'off',
              autoNarrativeMovement: directionSettings.resources.pacingVariation,
            },
          }),
        });
        if (!res.ok || !res.data?.audioBase64) {
          throw new Error(res.errorText || 'Não foi possível sintetizar amostra de voz.');
        }
        setTestSampleUrl(`data:${res.data.mimeType || 'audio/wav'};base64,${res.data.audioBase64}`);
        setTestSampleInfo(
          `${res.data.metrics?.durationSec?.toFixed(2) ?? '—'}s · ${res.data.metrics?.wordsPerMinute ?? '—'} ppm · WAV aprimorado`
        );
        return;
      }

      const res = await safeApiFetch<{
        ok: boolean;
        audioBase64?: string;
        mimeType?: string;
        durationSec?: number;
        sampleRate?: number;
        sizeBytes?: number;
      }>(`/api/providers/${targetProvider}/test-synthesis`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          voiceId,
          narrationStyle,
          language: activeBook?.language || languageInput,
          text: previewExcerpt,
        }),
      });
      if (!res.ok || !res.data?.audioBase64) {
        throw new Error(res.errorText || 'Não foi possível sintetizar amostra de voz.');
      }
      setTestSampleUrl(`data:${res.data.mimeType || 'audio/wav'};base64,${res.data.audioBase64}`);
      setTestSampleInfo(
        `${res.data.durationSec?.toFixed(2) ?? '—'}s · ${Math.round((res.data.sampleRate || 22050) / 1000)} kHz · ${formatBytes(res.data.sizeBytes)}`
      );
    } catch (err) {
      setTestSampleError((err as Error).message);
    } finally {
      setTestingVoice(false);
    }
  };

  const handleUploadInlineCover = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingCover(true);
    setJobError(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await safeApiFetch<{ cover: VideoCoverRecord; error?: string }>(
        '/api/videos/covers',
        { method: 'POST', body: fd }
      );
      if (!res.ok || !res.data?.cover) {
        setJobError(res.errorText || res.data?.error || 'Não foi possível enviar a capa.');
        return;
      }
      const uploaded = res.data.cover;
      setAvailableCovers((prev) => [uploaded, ...prev.filter((c) => c.id !== uploaded.id)]);
      setVideoConfig((prev) => ({ ...prev, coverId: uploaded.id }));
    } finally {
      setUploadingCover(false);
      if (coverUploadRef.current) coverUploadRef.current.value = '';
    }
  };

  const handleStartAudiobook = async () => {
    if (!activeBook) return;
    const chosenTrack = soundtrackTracks.find(
      (t) => t.id === soundtrackConfig.selectedTrackId
    );
    const missingDruidicImport = Boolean(
      soundtrackConfig.enabled &&
        soundtrackConfig.mode !== 'sem_musica' &&
        (soundtrackConfig.categoryId === 'musica_druidica' ||
          soundtrackConfig.selectedTrackId === 'musica_druidica_referencia' ||
          chosenTrack?.requiresUserImport) &&
        !chosenTrack?.isImported
    );
    if (missingDruidicImport) {
      setJobError(
        'A categoria Música Druídica exige a importação de um arquivo de áudio local autorizado no Estúdio de Trilhas antes de iniciar a produção.'
      );
      return;
    }

    setJobError(null);
    setStartingJob(true);

    try {
      const voiceObj = currentProvider?.voices.find((v) => v.id === voiceId);
      const selectedGenreObj = LITERARY_GENRES.find((g) => g.id === selectedGenreId);
      const res = await safeApiFetch<{ job: { id: string } }>('/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bookId: activeBook.id,
          providerId: currentProvider?.id || providerId,
          voiceId,
          voiceName: voiceObj?.name || voiceId,
          narrationStyle,
          narrationSpeed,
          masteringPreset,
          allowFreeFallback,
          directionConfig:
            directionSettings.actingMode === 'off' || directionSettings.userMode === 'simples'
              ? null
              : directionSettings,
          soundtrackConfig,
          productionMode,
          videoConfig:
            productionMode === 'audiobook_and_video'
              ? {
                  ...videoConfig,
                  genre: selectedGenreObj?.label ?? videoConfig.genre,
                  subgenre: selectedSubgenre || videoConfig.subgenre,
                }
              : null,
        }),
      });
      if (!res.ok || !res.data?.job) {
        throw new Error(res.errorText || 'Não foi possível iniciar a conversão do audiolivro.');
      }
      onJobStarted(res.data.job.id);
    } catch (err) {
      setJobError((err as Error).message);
    } finally {
      setStartingJob(false);
    }
  };

  const handleResetImport = () => {
    onClearPreselectedBook();
    setImportedBook(null);
    setValidation(null);
    setSelectedFile(null);
    setTitleInput('');
    setAuthorInput('');
    setPastedText('');
    setExtractError(null);
    setJobError(null);
  };

  const scrollToStep = (elementId: string) => {
    const el = document.getElementById(elementId);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const selectedGenreObj = LITERARY_GENRES.find((g) => g.id === selectedGenreId);
  const selectedVoiceObj = currentProvider?.voices.find((v) => v.id === voiceId);
  const selectedTrackObj = soundtrackTracks.find(
    (t) => t.id === soundtrackConfig.selectedTrackId
  );

  const CREATION_STEPS = [
    { id: 'step-1-book', num: 1, label: 'Importar livro' },
    { id: 'step-2-genre', num: 2, label: 'Gênero e atmosfera' },
    { id: 'step-3-voice', num: 3, label: 'Configurar vozes' },
    { id: 'step-4-soundtrack', num: 4, label: 'Selecionar música' },
    { id: 'step-5-video', num: 5, label: 'Vídeo MP4' },
    { id: 'step-6-start', num: 6, label: 'Iniciar produção' },
  ];

  return (
    <div className="space-y-6 sm:space-y-8">
      <PageHeader
        eyebrow="Estúdio de Criação"
        title="Criar Audiolivro"
        description="Envie seu livro nos formatos PDF (nativo ou digitalizado com OCR), EPUB, DOCX, TXT, Markdown ou HTML. Todo o texto é preservado integralmente sem resumos ou alterações."
        actions={
          activeBook ? (
            <button
              type="button"
              onClick={handleResetImport}
              className={UI_BTN_SECONDARY}
            >
              Importar outro arquivo
            </button>
          ) : undefined
        }
      />

      {/* Barra de Fluxo em 6 Etapas */}
      <nav aria-label="Etapas de criação do audiolivro" className={`${UI_CARD} p-3 sm:p-4`}>
        <ol className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
          {CREATION_STEPS.map((st, idx) => {
            const isStepOneDone = Boolean(activeBook) && idx === 0;
            const isStepOneActive = !activeBook && idx === 0;
            const isAvailable = Boolean(activeBook) || idx === 0;
            return (
              <li key={st.id}>
                <button
                  type="button"
                  disabled={!isAvailable}
                  onClick={() => isAvailable && scrollToStep(st.id)}
                  className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-lg border text-left transition-colors min-h-[42px] ${
                    isStepOneDone
                      ? 'bg-emerald-50/70 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/50 text-emerald-900 dark:text-emerald-200'
                      : isStepOneActive || (activeBook && idx > 0)
                        ? 'bg-slate-50 dark:bg-[#0e1219] border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 hover:border-teal-700/60 dark:hover:border-amber-400/50'
                        : 'bg-slate-50/50 dark:bg-[#0e1219]/40 border-slate-200/70 dark:border-slate-800/60 text-slate-400 dark:text-slate-600 cursor-not-allowed'
                  }`}
                >
                  <span
                    className={`w-5 h-5 rounded-full text-[11px] font-mono tabular-nums font-bold inline-flex items-center justify-center shrink-0 ${
                      isStepOneDone
                        ? 'bg-emerald-600 text-white'
                        : isStepOneActive
                          ? 'bg-teal-700 text-white dark:bg-amber-400 dark:text-slate-950'
                          : activeBook
                            ? 'bg-teal-700/15 text-teal-800 dark:bg-amber-400/15 dark:text-amber-300'
                            : 'bg-slate-200 dark:bg-slate-800 text-slate-500 dark:text-slate-500'
                    }`}
                  >
                    {isStepOneDone ? <Check className="w-3 h-3" aria-hidden="true" /> : st.num}
                  </span>
                  <span className="text-xs font-medium truncate">{st.label}</span>
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      {!activeBook ? (
        <form id="step-1-book" onSubmit={handleExtractSubmit} className="grid grid-cols-1 lg:grid-cols-12 gap-6 sm:gap-8">
          <div className="lg:col-span-7 space-y-5">
            <div className="inline-flex p-1 bg-slate-100 dark:bg-[#12161f] rounded-lg border border-slate-200 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setInputMode('file')}
                className={`px-4 py-2 text-sm font-medium rounded-md transition-colors whitespace-nowrap min-h-[40px] ${
                  inputMode === 'file'
                    ? 'bg-white dark:bg-[#1b2230] text-slate-900 dark:text-amber-200 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                Enviar arquivo do livro
              </button>
              <button
                type="button"
                onClick={() => setInputMode('paste')}
                className={`px-4 py-2 text-sm font-medium rounded-md transition-colors whitespace-nowrap min-h-[40px] ${
                  inputMode === 'paste'
                    ? 'bg-white dark:bg-[#1b2230] text-slate-900 dark:text-amber-200 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                Colar texto integral
              </button>
            </div>

            {inputMode === 'file' ? (
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragActive(true);
                }}
                onDragLeave={() => setDragActive(false)}
                onDrop={handleDrop}
                onClick={() => fileInputRef.current?.click()}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') fileInputRef.current?.click();
                }}
                className={`bg-white dark:bg-[#12161f] border-2 border-dashed rounded-xl p-8 sm:p-12 text-center cursor-pointer transition-colors ${
                  dragActive
                    ? 'border-teal-700 dark:border-amber-400 bg-teal-50/40 dark:bg-amber-500/10'
                    : 'border-slate-300 dark:border-slate-700 hover:border-slate-400 dark:hover:border-slate-500'
                }`}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pdf,.epub,.docx,.txt,.md,.markdown,.html,.htm"
                  className="hidden"
                  onChange={(e: ChangeEvent<HTMLInputElement>) =>
                    handleFileSelected(e.target.files?.[0] ?? null)
                  }
                />

                <div className="mx-auto w-12 h-12 rounded-xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-slate-700 dark:text-amber-300 mb-4">
                  <Upload className="w-6 h-6" aria-hidden="true" />
                </div>

                {selectedFile ? (
                  <div className="space-y-1.5">
                    <p className="text-base font-semibold text-slate-900 dark:text-slate-50 break-all">
                      {selectedFile.name}
                    </p>
                    <p className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {formatBytes(selectedFile.size)} · Clique para substituir
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <p className="text-base font-semibold text-slate-900 dark:text-slate-50">
                      Arraste o arquivo do livro ou clique para selecionar
                    </p>
                    <p className="text-sm text-slate-500 dark:text-slate-400">
                      Formatos aceitos: PDF (com OCR automático para digitalizados), EPUB, DOCX,
                      TXT, MD e HTML (até 60 MB).
                    </p>
                  </div>
                )}
              </div>
            ) : (
              <div className={`${UI_CARD} p-5 space-y-2`}>
                <label
                  htmlFor="book-pasted-text"
                  className="block text-sm font-semibold text-slate-900 dark:text-slate-100"
                >
                  Texto integral do livro
                </label>
                <textarea
                  id="book-pasted-text"
                  rows={12}
                  value={pastedText}
                  onChange={(e) => setPastedText(e.target.value)}
                  placeholder="Cole aqui os capítulos ou o conteúdo completo do livro que deseja converter em audiolivro..."
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0e1219] px-3.5 py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-teal-700 dark:focus:border-amber-400 focus:outline-none focus:ring-2 focus:ring-teal-700/20 dark:focus:ring-amber-400/20"
                />
                <p className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  {formatNumber(pastedText.split(/\s+/).filter(Boolean).length)} palavras ·{' '}
                  {formatNumber(pastedText.length)} caracteres
                </p>
              </div>
            )}

            {extractError && (
              <StatusBanner
                variant="error"
                title="Não foi possível extrair o conteúdo"
                message={extractError}
                action={
                  extractNeedsReload ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => window.location.reload()}
                        className="px-3 py-1.5 text-xs font-semibold rounded-md bg-red-700 text-white hover:bg-red-800 transition-colors"
                      >
                        Atualizar sessão da página
                      </button>
                      <a
                        href={typeof window !== 'undefined' ? window.location.href : '/'}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-3 py-1.5 text-xs font-semibold rounded-md border border-red-300 dark:border-red-700 bg-white dark:bg-red-950/60 text-red-900 dark:text-red-100 hover:bg-red-50 dark:hover:bg-red-900/40 transition-colors"
                      >
                        Abrir em nova aba (sessão direta)
                      </a>
                    </div>
                  ) : undefined
                }
              />
            )}
          </div>

          <div className={`lg:col-span-5 ${UI_CARD} p-6 space-y-5 h-fit`}>
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Metadados da edição (opcional)
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Ajuste título, autor ou idioma antes da validação inicial.
              </p>
            </div>

            <div className="space-y-4">
              <div>
                <label
                  htmlFor="book-title"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Título do livro
                </label>
                <input
                  id="book-title"
                  type="text"
                  value={titleInput}
                  onChange={(e) => setTitleInput(e.target.value)}
                  placeholder="Detectado automaticamente se disponível"
                  className={UI_INPUT}
                />
              </div>

              <div>
                <label
                  htmlFor="book-author"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Autor(a)
                </label>
                <input
                  id="book-author"
                  type="text"
                  value={authorInput}
                  onChange={(e) => setAuthorInput(e.target.value)}
                  placeholder="Autor não informado"
                  className={UI_INPUT}
                />
              </div>

              <div>
                <label
                  htmlFor="book-language"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Idioma principal da obra
                </label>
                <select
                  id="book-language"
                  value={languageInput}
                  onChange={(e) => setLanguageInput(e.target.value)}
                  className={UI_INPUT}
                >
                  <option value="pt-BR">Português (Brasil)</option>
                  <option value="pt-PT">Português (Portugal)</option>
                  <option value="en">Inglês</option>
                  <option value="es">Espanhol</option>
                  <option value="fr">Francês</option>
                </select>
              </div>
            </div>

            <div className="pt-2">
              <button
                type="submit"
                disabled={extracting || (inputMode === 'file' ? !selectedFile : !pastedText.trim())}
                className={`w-full ${UI_BTN_PRIMARY}`}
              >
                {extracting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    <span>{extractProgressLabel || 'Extraindo e validando texto...'}</span>
                  </>
                ) : (
                  <>
                    <FileText className="w-4 h-4" aria-hidden="true" />
                    <span>Extrair e validar conteúdo</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </form>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 sm:gap-8 items-start">
          {/* Coluna Principal (Etapas 1 a 5) */}
          <div className="lg:col-span-8 space-y-6">
            {/* Etapa 1: Livro Importado */}
            <section id="step-1-book" className={`${UI_CARD} p-5 sm:p-6 space-y-5 scroll-mt-24`}>
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-4">
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                    <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>
                      1. Livro validado ·{' '}
                      {activeBook.ocrUsed
                        ? 'OCR integral via Gemini'
                        : activeBook.extractionMethod === 'pasted'
                          ? 'Texto colado'
                          : 'Extração nativa'}
                    </span>
                  </div>
                  <h2 className="font-editorial text-xl sm:text-2xl font-semibold text-slate-900 dark:text-slate-50 truncate">
                    {activeBook.title}
                  </h2>
                  <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400">
                    {activeBook.author} · Formato {activeBook.sourceFormat.toUpperCase()}
                  </p>
                </div>
              </div>

              {activeBook.validationWarnings.length > 0 && (
                <div className="p-3.5 rounded-lg bg-amber-50 dark:bg-amber-950/35 border border-amber-200 dark:border-amber-800/50 space-y-1">
                  {activeBook.validationWarnings.map((w, idx) => (
                    <p key={idx} className="text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                      <span>{w}</span>
                    </p>
                  ))}
                </div>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 py-2">
                <div>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Palavras</p>
                  <p className="text-base sm:text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                    {formatNumber(activeBook.wordCount)}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Páginas est.</p>
                  <p className="text-base sm:text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                    ~{formatNumber(activeBook.estimatedPages)}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Áudio estimado</p>
                  <p className="text-base sm:text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                    ~{formatDuration((validation?.estimatedAudioMinutes ?? Math.max(1, Math.round(activeBook.wordCount / 145))) * 60)}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Segmentos internos</p>
                  <p className="text-base sm:text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                    {formatNumber(
                      Math.max(
                        1,
                        Math.ceil(
                          activeBook.charCount /
                            (currentProvider?.recommendedTargetSegmentChars ?? 1400)
                        )
                      )
                    )}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1 border-t border-slate-100 dark:border-slate-800">
                {activeBook.chapters.length > 0 && (
                  <details className={`${UI_WELL} p-3 group`}>
                    <summary className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer list-none">
                      <span>Capítulos identificados ({activeBook.chapters.length})</span>
                      <ChevronDown className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-180" aria-hidden="true" />
                    </summary>
                    <div className="mt-2.5 max-h-40 overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-lg divide-y divide-slate-100 dark:divide-slate-800 bg-white dark:bg-[#12161f]">
                      {activeBook.chapters.map((ch) => (
                        <div
                          key={ch.index}
                          className="px-3 py-2 flex items-center justify-between gap-3 text-xs"
                        >
                          <span className="text-slate-800 dark:text-slate-200 font-medium truncate">
                            {ch.title}
                          </span>
                          <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400 shrink-0">
                            {formatNumber(ch.wordCount)} pal.
                          </span>
                        </div>
                      ))}
                    </div>
                  </details>
                )}

                <details className={`${UI_WELL} p-3 group ${activeBook.chapters.length === 0 ? 'md:col-span-2' : ''}`}>
                  <summary className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer list-none">
                    <span className="inline-flex items-center gap-1.5">
                      <BookOpen className="w-3.5 h-3.5 text-teal-700 dark:text-amber-400" aria-hidden="true" />
                      Conferência fiel do texto extraído
                    </span>
                    <ChevronDown className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-180" aria-hidden="true" />
                  </summary>
                  <div className="mt-2.5 bg-white dark:bg-[#12161f] border border-slate-200 dark:border-slate-800 rounded-lg p-3 text-xs text-slate-700 dark:text-slate-300 leading-relaxed whitespace-pre-wrap max-h-44 overflow-y-auto">
                    {activeBook.previewStart}
                    {activeBook.previewEnd ? (
                      <>
                        {'\n\n'}[... trecho intermediário preservado integralmente ...]{'\n\n'}
                        {activeBook.previewEnd}
                      </>
                    ) : null}
                  </div>
                </details>
              </div>
            </section>

            {/* Etapa 2: Gênero Literário e Atmosfera */}
            <section id="step-2-genre" className={`${UI_CARD} p-5 sm:p-6 space-y-4 scroll-mt-24`}>
              <div className="flex items-start justify-between gap-3">
                <div>
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-teal-700 dark:text-amber-400">
                    Etapa 2 de 6
                  </span>
                  <h2 className="text-base sm:text-lg font-semibold text-slate-900 dark:text-slate-50 flex items-center gap-2 mt-0.5">
                    <Sparkles className="w-4 h-4 text-teal-700 dark:text-amber-400" aria-hidden="true" />
                    <span>Gênero Literário e Atmosfera</span>
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                    Define automaticamente o perfil de atuação narrativa, estilo visual do vídeo e a atmosfera sonora sugerida.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2">
                {LITERARY_GENRES.map((g) => {
                  const active = selectedGenreId === g.id;
                  return (
                    <button
                      key={g.id}
                      type="button"
                      onClick={() => handleGenreChange(g.id)}
                      className={`px-3 py-2.5 rounded-lg text-left text-xs font-medium border transition-colors min-h-[42px] ${
                        active
                          ? 'border-teal-700 dark:border-amber-400 bg-teal-50/70 dark:bg-[#19202e] text-slate-900 dark:text-amber-100 font-semibold shadow-xs'
                          : 'border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-[#0e1219] text-slate-700 dark:text-slate-300 hover:border-slate-300 dark:hover:border-slate-700'
                      }`}
                    >
                      <div className="truncate">{g.label}</div>
                    </button>
                  );
                })}
              </div>

              {selectedGenreObj && selectedGenreObj.subcategories.length > 0 && (
                <div className="max-w-md space-y-1.5 pt-1">
                  <label
                    htmlFor="import-subgenre"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                  >
                    Subcategoria / Atmosfera específica
                  </label>
                  <select
                    id="import-subgenre"
                    value={selectedSubgenre}
                    onChange={(e) => handleSubgenreChange(e.target.value)}
                    className={UI_INPUT_COMPACT}
                  >
                    {selectedGenreObj.subcategories.map((sub) => (
                      <option key={sub} value={sub}>
                        {sub}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </section>

            {/* Etapa 3: Configurar Vozes e Direção */}
            <section id="step-3-voice" className={`${UI_CARD} p-5 sm:p-6 space-y-5 scroll-mt-24`}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-teal-700 dark:text-amber-400">
                    Etapa 3 de 6
                  </span>
                  <h2 className="text-base sm:text-lg font-semibold text-slate-900 dark:text-slate-50 flex items-center gap-2 mt-0.5">
                    <Mic className="w-4 h-4 text-teal-700 dark:text-amber-400" aria-hidden="true" />
                    <span>Vozes e Direção Narrativa</span>
                  </h2>
                </div>
                {onOpenDirectionStudio && (
                  <button
                    type="button"
                    onClick={() => onOpenDirectionStudio(activeBook.id)}
                    className="text-xs font-semibold text-teal-700 dark:text-amber-400 hover:underline whitespace-nowrap"
                  >
                    Revisar cenas e elenco no Estúdio
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="tts-provider"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Motor / Provedor de voz
                  </label>
                  <select
                    id="tts-provider"
                    value={currentProvider?.id || providerId}
                    onChange={(e) => handleProviderChange(e.target.value)}
                    className={UI_INPUT}
                  >
                    {providers.map((p) => (
                      <option key={p.id} value={p.id} disabled={!p.configured}>
                        {p.name}
                        {!p.configured
                          ? ' (Não configurado)'
                          : p.exhaustedCooldownUntil
                            ? ' (Cota em espera)'
                            : p.quotaIndependent
                              ? ' (Sem cota)'
                              : ''}
                      </option>
                    ))}
                  </select>
                  {currentProvider && (
                    <p className="mt-1.5 text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                      {currentProvider.quotaIndependent
                        ? 'Motor local sem cota externa: execução contínua sem pausa entre segmentos.'
                        : `Cadência controlada (${((currentProvider.recommendedPacingMs ?? 4200) / 1000).toFixed(1)}s por bloco de até ~${currentProvider.recommendedTargetSegmentChars ?? 2400} caracteres).`}
                    </p>
                  )}
                </div>

                <div>
                  <div className="flex items-center justify-between gap-2 mb-1.5">
                    <label
                      htmlFor="tts-voice"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                    >
                      Voz da narração
                    </label>
                    <button
                      type="button"
                      onClick={handleTestVoiceSample}
                      disabled={testingVoice || !currentProvider?.configured}
                      className="inline-flex items-center gap-1.5 text-xs font-semibold text-teal-700 dark:text-amber-400 hover:underline disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      {testingVoice ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                      <span>{testingVoice ? 'Gerando amostra...' : 'Testar amostra'}</span>
                    </button>
                  </div>
                  <select
                    id="tts-voice"
                    value={voiceId}
                    onChange={(e) => {
                      setVoiceId(e.target.value);
                      setTestSampleUrl(null);
                      setTestSampleInfo(null);
                    }}
                    className={UI_INPUT}
                  >
                    {(currentProvider?.voices ?? []).map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name} {v.gender ? `(${v.gender})` : ''}
                        {v.installed === false ? ' [Baixar modelo automaticamente]' : ''} —{' '}
                        {v.description}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {currentProvider?.exhaustedCooldownUntil &&
                providers.some((p) => p.id === 'piper-local-tts' && p.configured) && (
                  <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/35 border border-amber-200 dark:border-amber-700/50 text-xs text-amber-900 dark:text-amber-200 flex flex-wrap items-center justify-between gap-3">
                    <span>
                      Este motor em nuvem está temporariamente sem cota. Use o motor local para produzir imediatamente.
                    </span>
                    <button
                      type="button"
                      onClick={() => handleProviderChange('piper-local-tts')}
                      className="px-3 py-1.5 font-semibold bg-amber-900 dark:bg-amber-500 text-white dark:text-slate-950 rounded-md hover:bg-amber-950 dark:hover:bg-amber-400 transition-colors"
                    >
                      Alternar para Piper TTS Local
                    </button>
                  </div>
                )}

              {testSampleError && (
                <p className="text-xs text-red-700 dark:text-red-400">{testSampleError}</p>
              )}
              {testSampleUrl && (
                <div className={`${UI_WELL} p-3 space-y-1.5`}>
                  <div className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                    <span>Prévia real sintetizada</span>
                    {testSampleInfo && <span>{testSampleInfo}</span>}
                  </div>
                  <audio controls src={testSampleUrl} className="w-full h-9" />
                </div>
              )}

              <div className="space-y-2">
                <span className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Estilo de interpretação
                </span>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {NARRATION_STYLE_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => {
                        setNarrationPreset(preset.id);
                        setNarrationStyle(preset.prompt);
                        const mapId: Record<string, NarrationStyleId> = {
                          Natural: 'natural',
                          Literário: 'literario',
                          Cinematográfico: 'cinematografico',
                          Dramático: 'dramatico',
                          Contemplativo: 'contemplativo',
                          Suspense: 'suspense',
                          Terror: 'terror',
                          Épico: 'epico',
                        };
                        const mappedStyleId = mapId[preset.id];
                        if (mappedStyleId) {
                          const st = dnaStyles.find((x) => x.id === mappedStyleId);
                          setDirectionSettings((prev) => ({
                            ...prev,
                            narrationStyleId: mappedStyleId,
                            narratorProfile: st?.narratorProfile ?? prev.narratorProfile,
                            pacing: st?.pacing ?? prev.pacing,
                            intensity: st?.intensity ?? prev.intensity,
                          }));
                        }
                      }}
                      className={`px-3 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap min-h-[38px] ${
                        narrationPreset === preset.id
                          ? 'bg-teal-700 text-white border-teal-700 dark:bg-amber-500 dark:text-slate-950 dark:border-amber-500'
                          : 'bg-slate-50 dark:bg-[#0e1219] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-slate-400'
                      }`}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="tts-speed"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Cadência base ({narrationSpeed.toFixed(2)}x)
                  </label>
                  <select
                    id="tts-speed"
                    value={String(narrationSpeed)}
                    onChange={(e) => setNarrationSpeed(Number(e.target.value))}
                    className={UI_INPUT_COMPACT}
                  >
                    {![0.85, 0.95, 1, 1.15].includes(narrationSpeed) && (
                      <option value={String(narrationSpeed)}>
                        {narrationSpeed.toFixed(2)}x · Personalizada (Estúdio)
                      </option>
                    )}
                    <option value="0.85">0.85x · Solene e pausado</option>
                    <option value="0.95">0.95x · Literário</option>
                    <option value="1">1.00x · Natural padrão</option>
                    <option value="1.15">1.15x · Dinâmico</option>
                  </select>
                </div>
                <div>
                  <label
                    htmlFor="tts-mastering"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Masterização final MP3
                  </label>
                  <select
                    id="tts-mastering"
                    value={masteringPreset}
                    onChange={(e) => setMasteringPreset(e.target.value)}
                    className={UI_INPUT_COMPACT}
                  >
                    <option value="audiobook_clean">Audiolivro limpo (padrão)</option>
                    <option value="warm_studio">Estúdio acolhedor</option>
                    <option value="crisp_broadcast">Presença vocal nítida</option>
                    <option value="intimista">Intimista (próximo e sereno)</option>
                    <option value="cinematografico">Cinematográfico (dublagem)</option>
                    <option value="claro_documental">Claro documental</option>
                  </select>
                </div>
              </div>

              {/* Configurações Avançadas de Direção (DNA) recolhíveis */}
              <details className={`${UI_WELL} p-4 group`}>
                <summary className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer list-none">
                  <span className="inline-flex items-center gap-2">
                    <SlidersHorizontal className="w-3.5 h-3.5 text-teal-700 dark:text-amber-400" aria-hidden="true" />
                    <span>Configurações avançadas de direção narrativa (DNA)</span>
                  </span>
                  <ChevronDown className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-180" aria-hidden="true" />
                </summary>

                <div className="mt-4 space-y-4 pt-3 border-t border-slate-200 dark:border-slate-800">
                  <div>
                    <label
                      htmlFor="tts-style"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      Instrução textual de direção de leitura
                    </label>
                    <textarea
                      id="tts-style"
                      rows={2}
                      value={narrationStyle}
                      onChange={(e) => setNarrationStyle(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#12161f] px-3.5 py-2 text-xs text-slate-900 dark:text-slate-100 focus:border-teal-700 dark:focus:border-amber-400 focus:outline-none focus:ring-2 focus:ring-teal-700/20 dark:focus:ring-amber-400/20"
                    />
                  </div>

                  {/* 3 DNA User Modes */}
                  <div className="grid grid-cols-3 gap-2 text-xs">
                    {(
                      [
                        { id: 'automatico' as UserDirectionMode, label: 'Automático' },
                        { id: 'personalizado' as UserDirectionMode, label: 'Personalizado' },
                        { id: 'simples' as UserDirectionMode, label: 'Simples' },
                      ] as const
                    ).map((m) => {
                      const active = (directionSettings.userMode ?? 'automatico') === m.id;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() =>
                            setDirectionSettings((prev) => ({
                              ...prev,
                              userMode: m.id,
                              actingMode:
                                m.id === 'simples'
                                  ? 'off'
                                  : m.id === 'automatico'
                                    ? 'auto_inteligente'
                                    : prev.actingMode === 'off'
                                      ? 'interpretativo'
                                      : prev.actingMode,
                            }))
                          }
                          className={`px-2.5 py-2 rounded-lg border font-medium transition-colors min-h-[38px] ${
                            active
                              ? 'bg-teal-700 text-white border-teal-700 dark:bg-amber-500 dark:text-slate-950 dark:border-amber-500'
                              : 'bg-white dark:bg-[#12161f] text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700'
                          }`}
                        >
                          {m.label}
                        </button>
                      );
                    })}
                  </div>

                  {dnaStyles.length > 0 && directionSettings.userMode !== 'simples' && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                      <div>
                        <label
                          htmlFor="import-dna-style"
                          className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                        >
                          Estilo DNA ({dnaStyles.length} perfis)
                        </label>
                        <select
                          id="import-dna-style"
                          value={directionSettings.narrationStyleId ?? 'literario'}
                          onChange={(e) => {
                            const styleId = e.target.value as NarrationStyleId;
                            const st = dnaStyles.find((x) => x.id === styleId);
                            setDirectionSettings((prev) => ({
                              ...prev,
                              narrationStyleId: styleId,
                              narratorProfile: st?.narratorProfile ?? prev.narratorProfile,
                              pacing: st?.pacing ?? prev.pacing,
                              intensity: st?.intensity ?? prev.intensity,
                            }));
                          }}
                          className={UI_INPUT_COMPACT}
                        >
                          {dnaStyles.map((st) => (
                            <option key={st.id} value={st.id}>
                              {st.name}
                            </option>
                          ))}
                        </select>
                      </div>

                      {dnaPresets.length > 0 && (
                        <div>
                          <label
                            htmlFor="import-dna-preset"
                            className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                          >
                            Preset salvo
                          </label>
                          <select
                            id="import-dna-preset"
                            value={directionSettings.directionPresetId ?? ''}
                            onChange={(e) => {
                              const found = dnaPresets.find((p) => p.id === e.target.value);
                              if (found) {
                                setDirectionSettings({
                                  ...found.settings,
                                  directionPresetId: found.id,
                                });
                              } else {
                                setDirectionSettings((prev) => ({ ...prev, directionPresetId: null }));
                              }
                            }}
                            className={UI_INPUT_COMPACT}
                          >
                            <option value="">Configuração atual</option>
                            {dnaPresets.map((pr) => (
                              <option key={pr.id} value={pr.id}>
                                {pr.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div>
                      <label
                        htmlFor="dir-studio-mode"
                        className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                      >
                        Modo de atuação
                      </label>
                      <select
                        id="dir-studio-mode"
                        value={directionSettings.actingMode}
                        onChange={(e) => {
                          const actingMode = e.target.value as ActingMode;
                          setDirectionSettings((prev) => ({
                            ...prev,
                            actingMode,
                            userMode:
                              actingMode === 'off'
                                ? 'simples'
                                : actingMode === 'auto_inteligente'
                                  ? 'automatico'
                                  : 'personalizado',
                          }));
                        }}
                        className={UI_INPUT_COMPACT}
                      >
                        <option value="auto_inteligente">Automático inteligente</option>
                        <option value="natural">Natural</option>
                        <option value="interpretativo">Interpretativo</option>
                        <option value="cinematografico">Cinematográfico</option>
                        <option value="dramatico">Dramático</option>
                        <option value="off">Desativada (Modo simples)</option>
                      </select>
                    </div>

                    {directionSettings.actingMode !== 'off' && (
                      <div>
                        <label
                          htmlFor="dir-studio-narrator"
                          className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                        >
                          Perfil de narrador
                        </label>
                        <select
                          id="dir-studio-narrator"
                          value={directionSettings.narratorProfile}
                          onChange={(e) =>
                            setDirectionSettings((prev) => ({
                              ...prev,
                              narratorProfile: e.target.value as NarratorProfileId,
                            }))
                          }
                          className={UI_INPUT_COMPACT}
                        >
                          <option value="literario">Literário</option>
                          <option value="cinematografico">Cinematográfico</option>
                          <option value="intimo">Íntimo</option>
                          <option value="documental">Documental</option>
                          <option value="contemplativo">Contemplativo</option>
                          <option value="dramatico">Dramático</option>
                          <option value="fantasia">Fantasia</option>
                          <option value="suspense">Suspense</option>
                          <option value="terror">Terror</option>
                          <option value="horror_cosmico">Horror Cósmico</option>
                        </select>
                      </div>
                    )}
                  </div>

                  {directionSettings.actingMode !== 'off' && (
                    <>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                        <div>
                          <label
                            htmlFor="dir-studio-intensity"
                            className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                          >
                            Intensidade
                          </label>
                          <select
                            id="dir-studio-intensity"
                            value={directionSettings.intensity}
                            onChange={(e) =>
                              setDirectionSettings((prev) => ({
                                ...prev,
                                intensity: e.target.value as IntensityLevel,
                              }))
                            }
                            className={UI_INPUT_COMPACT}
                          >
                            <option value="suave">Suave</option>
                            <option value="moderada">Moderada</option>
                            <option value="expressiva">Expressiva</option>
                          </select>
                        </div>
                        <div>
                          <label
                            htmlFor="dir-studio-pacing"
                            className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                          >
                            Ritmo
                          </label>
                          <select
                            id="dir-studio-pacing"
                            value={directionSettings.pacing}
                            onChange={(e) =>
                              setDirectionSettings((prev) => ({
                                ...prev,
                                pacing: e.target.value as PacingMode,
                              }))
                            }
                            className={UI_INPUT_COMPACT}
                          >
                            <option value="natural">Natural</option>
                            <option value="contemplativo">Contemplativo</option>
                            <option value="dinamico">Dinâmico</option>
                            <option value="suspense">Suspense</option>
                          </select>
                        </div>
                      </div>

                      {currentProvider?.engineType === 'piper_local' && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs pt-2 border-t border-slate-200 dark:border-slate-800">
                          <div>
                            <label
                              htmlFor="import-piper-emotion"
                              className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                            >
                              Perfil emocional (Piper local)
                            </label>
                            <select
                              id="import-piper-emotion"
                              value={directionSettings.emotionalProfileId ?? 'auto'}
                              onChange={(e) =>
                                setDirectionSettings((prev) => ({
                                  ...prev,
                                  emotionalProfileId: e.target.value,
                                }))
                              }
                              className={UI_INPUT_COMPACT}
                            >
                              {PIPER_QUICK_EMOTIONS.map((emo) => (
                                <option key={emo.id} value={emo.id}>
                                  {emo.label}
                                </option>
                              ))}
                            </select>
                          </div>

                          <div>
                            <div className="flex items-center justify-between text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                              <label htmlFor="import-piper-pauses">Intensidade de pausas</label>
                              <span className="font-mono tabular-nums">
                                {Math.round((directionSettings.pauseIntensity ?? 1.0) * 100)}%
                              </span>
                            </div>
                            <input
                              id="import-piper-pauses"
                              type="range"
                              min={0.5}
                              max={1.8}
                              step={0.05}
                              value={directionSettings.pauseIntensity ?? 1.0}
                              onChange={(e) =>
                                setDirectionSettings((prev) => ({
                                  ...prev,
                                  pauseIntensity: Number(e.target.value),
                                }))
                              }
                              className="w-full accent-teal-700 dark:accent-amber-400 mt-1.5"
                            />
                          </div>
                        </div>
                      )}

                      <div className="flex flex-wrap gap-x-5 gap-y-2 text-xs text-slate-700 dark:text-slate-300">
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={directionSettings.resources.interpretativePauses}
                            onChange={(e) =>
                              setDirectionSettings((prev) => ({
                                ...prev,
                                resources: {
                                  ...prev.resources,
                                  interpretativePauses: e.target.checked,
                                },
                              }))
                            }
                          />
                          <span>Pausas interpretativas</span>
                        </label>
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={directionSettings.resources.pacingVariation}
                            onChange={(e) =>
                              setDirectionSettings((prev) => ({
                                ...prev,
                                resources: {
                                  ...prev.resources,
                                  pacingVariation: e.target.checked,
                                },
                              }))
                            }
                          />
                          <span>Variação de ritmo</span>
                        </label>
                        <label
                          className={`inline-flex items-center gap-2 ${
                            directionCaps?.supportsBreathMarkers
                              ? 'cursor-pointer'
                              : 'opacity-50 cursor-not-allowed'
                          }`}
                        >
                          <input
                            type="checkbox"
                            disabled={!directionCaps?.supportsBreathMarkers}
                            checked={
                              Boolean(directionCaps?.supportsBreathMarkers) &&
                              directionSettings.resources.contextualBreathing
                            }
                            onChange={(e) =>
                              setDirectionSettings((prev) => ({
                                ...prev,
                                resources: {
                                  ...prev.resources,
                                  contextualBreathing: e.target.checked,
                                },
                              }))
                            }
                          />
                          <span>Respiração contextual</span>
                        </label>
                        <label
                          className={`inline-flex items-center gap-2 ${
                            directionCaps?.supportsWhispers
                              ? 'cursor-pointer'
                              : 'opacity-50 cursor-not-allowed'
                          }`}
                        >
                          <input
                            type="checkbox"
                            disabled={!directionCaps?.supportsWhispers}
                            checked={
                              Boolean(directionCaps?.supportsWhispers) &&
                              directionSettings.resources.whispers
                            }
                            onChange={(e) =>
                              setDirectionSettings((prev) => ({
                                ...prev,
                                resources: {
                                  ...prev.resources,
                                  whispers: e.target.checked,
                                },
                              }))
                            }
                          />
                          <span>Sussurros</span>
                        </label>
                      </div>

                      <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
                        Fidelidade ativa: texto 100% integral, sem acréscimo de falas ou remoção de parágrafos.
                      </p>
                    </>
                  )}
                </div>
              </details>
            </section>

            {/* Etapa 4: Selecionar Trilha Sonora */}
            <section id="step-4-soundtrack" className={`${UI_CARD} p-5 sm:p-6 space-y-4 scroll-mt-24`}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-teal-700 dark:text-amber-400">
                    Etapa 4 de 6
                  </span>
                  <h2 className="text-base sm:text-lg font-semibold text-slate-900 dark:text-slate-50 flex items-center gap-2 mt-0.5">
                    <Music className="w-4 h-4 text-teal-700 dark:text-amber-400" aria-hidden="true" />
                    <span>Trilha Sonora de Fundo</span>
                  </h2>
                </div>
                {onOpenSoundtrackStudio && (
                  <button
                    type="button"
                    onClick={onOpenSoundtrackStudio}
                    className="text-xs font-semibold text-teal-700 dark:text-amber-400 hover:underline whitespace-nowrap"
                  >
                    Abrir Estúdio de Trilhas
                  </button>
                )}
              </div>

              {soundtrackAnalysis && (
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                  Sugestão para esta obra:{' '}
                  <strong className="text-slate-900 dark:text-slate-100">
                    {soundtrackAnalysis.detectedGenreLabel}
                  </strong>{' '}
                  ({Math.round(soundtrackAnalysis.confidence * 100)}% confiança)
                </p>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {(
                  [
                    { id: 'suave', label: 'Suave' },
                    { id: 'automatico', label: 'Automático' },
                    { id: 'cinematografico', label: 'Cinematográfico' },
                    { id: 'sem_musica', label: 'Sem Música' },
                  ] as Array<{ id: SoundtrackMode; label: string }>
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() =>
                      setSoundtrackConfig((prev) => ({
                        ...prev,
                        enabled: m.id !== 'sem_musica',
                        mode: m.id,
                        ...(m.id === 'automatico' && soundtrackAnalysis
                          ? {
                              categoryId: soundtrackAnalysis.recommendedCategoryId,
                              selectedTrackId: soundtrackAnalysis.recommendedTrackId,
                            }
                          : {}),
                      }))
                    }
                    className={`px-3 py-2 rounded-lg text-xs font-medium border transition-colors min-h-[38px] ${
                      soundtrackConfig.mode === m.id
                        ? 'border-teal-700 dark:border-amber-400 bg-teal-50/70 dark:bg-[#19202e] text-slate-900 dark:text-amber-100 font-semibold'
                        : 'border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-[#0e1219] text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              {soundtrackConfig.enabled && soundtrackConfig.mode !== 'sem_musica' && (() => {
                const activeTrack = selectedTrackObj;
                const needsUserImport = Boolean(
                  (soundtrackConfig.categoryId === 'musica_druidica' ||
                    soundtrackConfig.selectedTrackId === 'musica_druidica_referencia' ||
                    activeTrack?.requiresUserImport) &&
                    !activeTrack?.isImported
                );
                const previewVersion = encodeURIComponent(activeTrack?.importedAt || 'builtin');

                return (
                  <div className="space-y-4 pt-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={soundtrackConfig.selectedTrackId}
                        onChange={(e) => {
                          const track = soundtrackTracks.find((t) => t.id === e.target.value);
                          setPreviewingSoundtrack(false);
                          setSoundtrackConfig((prev) => ({
                            ...prev,
                            selectedTrackId: e.target.value,
                            categoryId: track?.categoryId ?? prev.categoryId,
                          }));
                        }}
                        className={`flex-1 min-w-[200px] ${UI_INPUT_COMPACT}`}
                      >
                        {soundtrackTracks.map((t) => (
                          <option key={t.id} value={t.id}>
                            [{t.categoryName}] {t.title}
                            {t.requiresUserImport
                              ? t.isImported
                                ? ' (Importada)'
                                : ' (Requer importação)'
                              : ''}
                          </option>
                        ))}
                      </select>

                      <button
                        type="button"
                        disabled={needsUserImport}
                        onClick={() => setPreviewingSoundtrack((v) => !v)}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#141923] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1c2331] disabled:opacity-50 disabled:cursor-not-allowed min-h-[38px]"
                      >
                        <Play className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>{previewingSoundtrack ? 'Fechar' : 'Ouvir'}</span>
                      </button>
                    </div>

                    {needsUserImport && (
                      <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 text-xs text-amber-900 dark:text-amber-200 space-y-1.5">
                        <p className="font-semibold">
                          Música Druídica aguarda importação local autorizada
                        </p>
                        <p className="leading-relaxed">
                          Referência:{' '}
                          <a
                            href={activeTrack?.referenceUrl || 'https://www.youtube.com/watch?v=tk-74lmkacs'}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="underline font-mono break-all"
                          >
                            {activeTrack?.referenceUrl || 'https://www.youtube.com/watch?v=tk-74lmkacs'}
                          </a>
                          . Por direitos autorais, não baixamos do YouTube automaticamente. Importe seu arquivo de áudio autorizado no Estúdio de Trilhas antes de iniciar.
                        </p>
                        {onOpenSoundtrackStudio && (
                          <button
                            type="button"
                            onClick={onOpenSoundtrackStudio}
                            className="px-3 py-1.5 font-semibold bg-amber-700 text-white rounded-md hover:bg-amber-800"
                          >
                            Importar arquivo na aba Trilhas Sonoras
                          </button>
                        )}
                      </div>
                    )}

                    {previewingSoundtrack && !needsUserImport && (
                      <audio
                        key={`${soundtrackConfig.selectedTrackId}-${previewVersion}`}
                        controls
                        autoPlay
                        preload="none"
                        src={`/api/soundtrack/tracks/${encodeURIComponent(soundtrackConfig.selectedTrackId)}/preview?v=${previewVersion}`}
                        className="w-full h-9"
                      />
                    )}

                    <div className="space-y-1.5">
                      <span className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                        Intensidade da música durante a narração
                      </span>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        {(
                          [
                            { id: 'discreta', label: 'Discreta', db: -9.5, duck: 0.55 },
                            { id: 'equilibrada', label: 'Equilibrada', db: -6.0, duck: 0.5 },
                            { id: 'imersiva', label: 'Imersiva', db: -3.5, duck: 0.42 },
                            { id: 'personalizada', label: 'Personalizada', db: null, duck: null },
                          ] as Array<{
                            id: SoundtrackIntensityPreset;
                            label: string;
                            db: number | null;
                            duck: number | null;
                          }>
                        ).map((p) => {
                          const active = (soundtrackConfig.intensityPreset ?? 'equilibrada') === p.id;
                          return (
                            <button
                              key={p.id}
                              type="button"
                              onClick={() =>
                                setSoundtrackConfig((prev) => ({
                                  ...prev,
                                  intensityPreset: p.id,
                                  ...(p.db !== null && p.duck !== null
                                    ? { musicVolumeDb: p.db, duckingIntensity: p.duck }
                                    : {}),
                                }))
                              }
                              className={`px-2.5 py-2 rounded-lg text-xs font-medium border transition-colors min-h-[38px] ${
                                active
                                  ? 'border-teal-700 dark:border-amber-400 bg-teal-50/70 dark:bg-[#19202e] text-slate-900 dark:text-amber-100 font-semibold'
                                  : 'border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-[#0e1219] text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                              }`}
                            >
                              {p.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <details className={`${UI_WELL} p-3.5 group`}>
                      <summary className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer list-none">
                        <span>Ajustes finos de mixagem e ducking</span>
                        <ChevronDown className="w-4 h-4 text-slate-400 transition-transform group-open:rotate-180" aria-hidden="true" />
                      </summary>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-3 mt-3 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-300">
                        <label className="block">
                          <div className="flex justify-between mb-1">
                            <span>Volume da trilha</span>
                            <span className="font-mono tabular-nums">
                              {soundtrackConfig.musicVolumeDb >= 0
                                ? `+${soundtrackConfig.musicVolumeDb}`
                                : soundtrackConfig.musicVolumeDb}{' '}
                              dB
                            </span>
                          </div>
                          <input
                            type="range"
                            min={-18}
                            max={2}
                            step={0.5}
                            value={soundtrackConfig.musicVolumeDb}
                            onChange={(e) =>
                              setSoundtrackConfig((prev) => ({
                                ...prev,
                                intensityPreset: 'personalizada',
                                musicVolumeDb: Number(e.target.value),
                              }))
                            }
                            className="w-full accent-teal-700 dark:accent-amber-400"
                          />
                        </label>

                        <label className="block">
                          <div className="flex justify-between mb-1">
                            <span>Ducking na fala</span>
                            <span className="font-mono tabular-nums">
                              {Math.round(soundtrackConfig.duckingIntensity * 100)}%
                            </span>
                          </div>
                          <input
                            type="range"
                            min={0.15}
                            max={1.0}
                            step={0.05}
                            value={soundtrackConfig.duckingIntensity}
                            onChange={(e) =>
                              setSoundtrackConfig((prev) => ({
                                ...prev,
                                intensityPreset: 'personalizada',
                                duckingIntensity: Number(e.target.value),
                              }))
                            }
                            className="w-full accent-teal-700 dark:accent-amber-400"
                          />
                        </label>
                      </div>
                    </details>
                  </div>
                );
              })()}
            </section>

            {/* Etapa 5: Escolher se deseja Vídeo MP4 */}
            <section id="step-5-video" className={`${UI_CARD} p-5 sm:p-6 space-y-4 scroll-mt-24`}>
              <div>
                <span className="text-[11px] font-semibold uppercase tracking-wider text-teal-700 dark:text-amber-400">
                  Etapa 5 de 6
                </span>
                <h2 className="text-base sm:text-lg font-semibold text-slate-900 dark:text-slate-50 flex items-center gap-2 mt-0.5">
                  <Film className="w-4 h-4 text-teal-700 dark:text-amber-400" aria-hidden="true" />
                  <span>Formato de Entrega e Vídeo MP4</span>
                </h2>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => setProductionMode('audiobook_only')}
                  data-testid="mode-audiobook-only"
                  className={`p-3.5 rounded-xl border text-left transition-colors ${
                    productionMode === 'audiobook_only'
                      ? 'border-teal-700 dark:border-amber-400 bg-teal-50/70 dark:bg-[#19202e] shadow-xs'
                      : 'border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-[#0e1219] hover:border-slate-300'
                  }`}
                >
                  <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Somente audiolivro (MP3)
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                    Gera o MP3 único verificado com mixagem opcional de trilha.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => setProductionMode('audiobook_and_video')}
                  data-testid="mode-audiobook-and-video"
                  className={`p-3.5 rounded-xl border text-left transition-colors ${
                    productionMode === 'audiobook_and_video'
                      ? 'border-teal-700 dark:border-amber-400 bg-teal-50/70 dark:bg-[#19202e] shadow-xs'
                      : 'border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-[#0e1219] hover:border-slate-300'
                  }`}
                >
                  <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Audiolivro + Vídeo (MP4)
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                    Ao concluir o MP3, inicia automaticamente a renderização MP4 em blocos.
                  </p>
                </button>
              </div>

              {productionMode === 'audiobook_and_video' && (
                <div className={`${UI_WELL} p-4 space-y-3 text-xs`}>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label
                        htmlFor="import-video-style"
                        className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                      >
                        Estilo visual do vídeo
                      </label>
                      <select
                        id="import-video-style"
                        value={videoConfig.visualStyle}
                        onChange={(e) =>
                          setVideoConfig((prev) => ({
                            ...prev,
                            visualStyle: e.target.value as VideoVisualStyle,
                          }))
                        }
                        className={UI_INPUT_COMPACT}
                      >
                        {VIDEO_VISUAL_STYLE_OPTIONS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label
                        htmlFor="import-video-cover"
                        className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                      >
                        Capa do vídeo
                      </label>
                      <div className="flex items-center gap-2">
                        <select
                          id="import-video-cover"
                          value={videoConfig.coverId || 'auto'}
                          onChange={(e) =>
                            setVideoConfig((prev) => ({
                              ...prev,
                              coverId: e.target.value,
                            }))
                          }
                          className={`flex-1 min-w-0 ${UI_INPUT_COMPACT}`}
                        >
                          <option value="auto">Capa editorial automática do livro</option>
                          {availableCovers.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.originalFilename} ({c.width}×{c.height})
                            </option>
                          ))}
                        </select>
                        <input
                          ref={coverUploadRef}
                          type="file"
                          accept=".jpg,.jpeg,.png,.webp"
                          onChange={handleUploadInlineCover}
                          className="hidden"
                        />
                        <button
                          type="button"
                          disabled={uploadingCover}
                          onClick={() => coverUploadRef.current?.click()}
                          className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#141923] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1c2331] shrink-0 min-h-[38px]"
                        >
                          {uploadingCover ? '...' : 'Enviar'}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                        Proporção
                      </label>
                      <select
                        value={videoConfig.aspectRatio}
                        onChange={(e) =>
                          setVideoConfig((prev) => ({
                            ...prev,
                            aspectRatio: e.target.value as VideoAspectRatio,
                          }))
                        }
                        className={UI_INPUT_COMPACT}
                      >
                        <option value="16:9">16:9 (Widescreen)</option>
                        <option value="9:16">9:16 (Vertical)</option>
                        <option value="1:1">1:1 (Quadrado)</option>
                      </select>
                    </div>

                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                        Resolução
                      </label>
                      <select
                        value={videoConfig.resolution}
                        onChange={(e) =>
                          setVideoConfig((prev) => ({
                            ...prev,
                            resolution: e.target.value as VideoResolution,
                          }))
                        }
                        className={UI_INPUT_COMPACT}
                      >
                        <option value="720p">720p HD</option>
                        <option value="1080p">1080p Full HD</option>
                      </select>
                    </div>

                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                        Enquadramento
                      </label>
                      <select
                        value={videoConfig.framingMode}
                        onChange={(e) =>
                          setVideoConfig((prev) => ({
                            ...prev,
                            framingMode: e.target.value as VideoFramingMode,
                          }))
                        }
                        className={UI_INPUT_COMPACT}
                      >
                        <option value="fit">Ajustar</option>
                        <option value="blur">Fundo desfocado</option>
                        <option value="fill">Preencher</option>
                      </select>
                    </div>
                  </div>

                  <label className="flex items-start gap-2.5 cursor-pointer select-none pt-1">
                    <input
                      type="checkbox"
                      checked={videoConfig.subtitlesEnabled}
                      onChange={(e) =>
                        setVideoConfig((prev) => ({
                          ...prev,
                          subtitlesEnabled: e.target.checked,
                        }))
                      }
                      className="mt-0.5 rounded border-slate-300 text-teal-700 dark:text-amber-500"
                    />
                    <span className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed flex items-center gap-1.5">
                      <Subtitles className="w-3.5 h-3.5 text-teal-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
                      <span>
                        Incluir legendas sincronizadas fiéis ao texto do livro (queimadas no MP4 + download .SRT)
                      </span>
                    </span>
                  </label>
                </div>
              )}
            </section>
          </div>

          {/* Coluna Lateral Sticky — Etapa 6: Resumo & Iniciar Produção */}
          <aside id="step-6-start" className={`lg:col-span-4 lg:sticky lg:top-20 ${UI_CARD} p-5 sm:p-6 space-y-5 scroll-mt-24`}>
            <div>
              <span className="text-[11px] font-semibold uppercase tracking-wider text-teal-700 dark:text-amber-400">
                Etapa 6 de 6
              </span>
              <h2 className="text-base sm:text-lg font-semibold text-slate-900 dark:text-slate-50 mt-0.5">
                Resumo e Lançamento
              </h2>
            </div>

            <dl className="space-y-2.5 text-xs border-y border-slate-100 dark:border-slate-800 py-4">
              <div className="flex justify-between gap-3">
                <dt className="text-slate-500 dark:text-slate-400 shrink-0">Obra</dt>
                <dd className="font-semibold text-slate-900 dark:text-slate-100 text-right truncate">
                  {activeBook.title}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-slate-500 dark:text-slate-400 shrink-0">Gênero</dt>
                <dd className="font-medium text-slate-800 dark:text-slate-200 text-right truncate">
                  {selectedGenreObj?.label || '—'} · {selectedSubgenre}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-slate-500 dark:text-slate-400 shrink-0">Motor & Voz</dt>
                <dd className="font-medium text-slate-800 dark:text-slate-200 text-right truncate">
                  {currentProvider?.name || providerId} · {selectedVoiceObj?.name || voiceId}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-slate-500 dark:text-slate-400 shrink-0">Direção</dt>
                <dd className="font-medium text-slate-800 dark:text-slate-200 text-right truncate">
                  {narrationPreset} ({narrationSpeed.toFixed(2)}x)
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-slate-500 dark:text-slate-400 shrink-0">Trilha sonora</dt>
                <dd className="font-medium text-slate-800 dark:text-slate-200 text-right truncate">
                  {soundtrackConfig.enabled && soundtrackConfig.mode !== 'sem_musica'
                    ? selectedTrackObj?.title || soundtrackConfig.mode
                    : 'Sem música de fundo'}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-slate-500 dark:text-slate-400 shrink-0">Entrega</dt>
                <dd className="font-semibold text-teal-800 dark:text-amber-300 text-right">
                  {productionMode === 'audiobook_and_video'
                    ? `MP3 + Vídeo MP4 (${videoConfig.resolution})`
                    : 'Audiolivro MP3 único'}
                </dd>
              </div>
            </dl>

            {/* Estimativa de Capacidade e Armazenamento Dinâmico */}
            {(resourceEstimate || estimatingResources) && (
              <div
                data-testid="resource-estimate-card"
                className={`p-3.5 rounded-lg border space-y-2.5 text-xs ${
                  resourceEstimate?.status === 'blocked'
                    ? 'bg-red-50 dark:bg-red-950/35 border-red-200 dark:border-red-900/60'
                    : resourceEstimate?.status === 'warning'
                      ? 'bg-amber-50 dark:bg-amber-950/25 border-amber-200 dark:border-amber-800/60'
                      : 'bg-slate-50 dark:bg-[#0e121a] border-slate-200 dark:border-slate-800'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
                    <HardDrive className="w-3.5 h-3.5 text-teal-700 dark:text-amber-400" aria-hidden="true" />
                    <span>Capacidade e Armazenamento</span>
                  </span>
                  {estimatingResources && (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-500" aria-hidden="true" />
                  )}
                </div>

                {resourceEstimate && (
                  <>
                    <p className="text-[11px] font-medium text-teal-800 dark:text-amber-300">
                      {resourceEstimate.storageBreakdown?.strategyLabel ||
                        'Exportação progressiva em lotes (disco local)'}
                    </p>
                    {resourceEstimate.storageBreakdown?.activeRoot && (
                      <p className="text-[10px] font-mono text-slate-500 dark:text-slate-400 break-all">
                        Unidade: {resourceEstimate.storageBreakdown.activeRoot}
                      </p>
                    )}

                    <dl className="grid grid-cols-2 gap-2 font-mono tabular-nums text-[11px]">
                      <div>
                        <dt className="text-slate-500 dark:text-slate-400 font-sans">Duração est.</dt>
                        <dd className="font-semibold text-slate-900 dark:text-slate-100">
                          {formatDuration(resourceEstimate.estimatedDurationSec)} ({resourceEstimate.estimatedHours.toFixed(1)}h)
                        </dd>
                      </div>
                      <div>
                        <dt className="text-slate-500 dark:text-slate-400 font-sans">Segmentos</dt>
                        <dd className="font-semibold text-slate-900 dark:text-slate-100">
                          {formatNumber(resourceEstimate.segmentCount)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-slate-500 dark:text-slate-400 font-sans">Tamanho final est.</dt>
                        <dd className="font-semibold text-slate-900 dark:text-slate-100">
                          {formatBytes(resourceEstimate.estimatedFinalBytes ?? resourceEstimate.estimatedMp3Bytes)}
                          {typeof resourceEstimate.mbPerHour === 'number'
                            ? ` (~${resourceEstimate.mbPerHour} MB/h)`
                            : ''}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-slate-500 dark:text-slate-400 font-sans">Temp. simultâneo (lote)</dt>
                        <dd className="font-semibold text-slate-900 dark:text-slate-100">
                          {formatBytes(
                            resourceEstimate.storageBreakdown?.estimatedTempWorkingBytes ??
                              resourceEstimate.storageBreakdown?.estimatedTempBytes ??
                              resourceEstimate.estimatedVoiceTempBytes
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-slate-500 dark:text-slate-400 font-sans">Checkpoints + margem</dt>
                        <dd className="font-semibold text-slate-900 dark:text-slate-100">
                          {formatBytes(
                            (resourceEstimate.estimatedCheckpointBytes ?? 0) +
                              (resourceEstimate.safetyMarginBytes ?? 256 * 1024 * 1024)
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-slate-500 dark:text-slate-400 font-sans">Tempo est. CPU</dt>
                        <dd className="font-semibold text-slate-900 dark:text-slate-100">
                          ~{Math.round(resourceEstimate.estimatedProcessingMinutes.totalMin)} min
                        </dd>
                      </div>
                    </dl>

                    {resourceEstimate.hostResources.freeDiskBytes > 0 && (() => {
                      const required = resourceEstimate.storageBreakdown?.totalRequiredBytes ?? resourceEstimate.estimatedTotalPeakBytes;
                      const free = resourceEstimate.storageBreakdown?.freeDiskBytes ?? resourceEstimate.hostResources.freeDiskBytes;
                      const total = resourceEstimate.storageBreakdown?.totalDiskBytes ?? resourceEstimate.hostResources.totalDiskBytes;
                      const ratio = Math.min(100, Math.round((required / Math.max(1, free)) * 100));
                      return (
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400">
                            <span>Nec.: {formatBytes(required)}</span>
                            <span>
                              Livre: {formatBytes(free)}
                              {total > 0 ? ` / ${formatBytes(total)}` : ''}
                            </span>
                          </div>
                          <div className="h-1.5 w-full rounded bg-slate-200 dark:bg-slate-800 overflow-hidden">
                            <div
                              className={`h-full transition-all ${
                                required > free
                                  ? 'bg-red-600'
                                  : ratio > 75
                                    ? 'bg-amber-500'
                                    : 'bg-teal-600 dark:bg-amber-400'
                              }`}
                              style={{ width: `${ratio}%` }}
                            />
                          </div>
                        </div>
                      );
                    })()}

                    {resourceEstimate.capacityTiers && resourceEstimate.capacityTiers.length > 0 && (
                      <div className="pt-2 border-t border-slate-200/70 dark:border-slate-800 space-y-1.5">
                        <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                          Capacidade estimada no disco atual (sem trava de duração)
                        </p>
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 font-mono text-[10px] tabular-nums">
                          {resourceEstimate.capacityTiers.map((tier) => (
                            <div
                              key={tier.hours}
                              className={`px-2 py-1 rounded border ${
                                tier.fitsMp3
                                  ? 'border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/50 dark:bg-emerald-950/20 text-slate-800 dark:text-slate-200'
                                  : 'border-red-200 dark:border-red-900/60 bg-red-50/50 dark:bg-red-950/20 text-red-800 dark:text-red-300'
                              }`}
                            >
                              <div className="font-semibold">
                                {tier.hours}h · {formatBytes(tier.mp3Bytes)}
                              </div>
                              <div className="text-[9px] text-slate-600 dark:text-slate-400">
                                {tier.fitsWav
                                  ? 'MP3 e WAV cabem'
                                  : tier.fitsMp3
                                    ? 'MP3 cabe'
                                    : 'Requer mais disco'}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    <p className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      Host: {resourceEstimate.hostResources.cpuCores} vCPU · RAM{' '}
                      {formatBytes(resourceEstimate.hostResources.totalRamBytes)}
                      {typeof resourceEstimate.estimatedMaxSupportedHours === 'number' &&
                      resourceEstimate.estimatedMaxSupportedHours > 0
                        ? ` · Cap. disp.: ~${resourceEstimate.estimatedMaxSupportedHours.toFixed(0)}h`
                        : ''}
                    </p>

                    {resourceEstimate.blockers.map((b, i) => (
                      <p key={i} className="text-[11px] font-semibold text-red-700 dark:text-red-300">
                        • {b}
                      </p>
                    ))}
                    {resourceEstimate.warnings.map((w, i) => (
                      <p key={i} className="text-[11px] text-amber-800 dark:text-amber-300">
                        • {w}
                      </p>
                    ))}
                    {resourceEstimate.recommendations.map((r, i) => (
                      <p key={i} className="text-[11px] text-slate-600 dark:text-slate-400">
                        • {r}
                      </p>
                    ))}
                  </>
                )}
              </div>
            )}

            <label className="flex items-start gap-2.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={allowFreeFallback}
                onChange={(e) => setAllowFreeFallback(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-teal-700 dark:text-amber-500 focus:ring-teal-700 dark:focus:ring-amber-400"
              />
              <span className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                Permitir alternância automática para outro provedor gratuito{' '}
                <strong className="text-slate-800 dark:text-slate-200">
                  previamente autorizado
                </strong>{' '}
                que mantenha a mesma voz. Se houver troca de voz (como Piper TTS Local), você será avisado antes.
              </span>
            </label>

            {jobError && (
              <StatusBanner variant="error" message={jobError} />
            )}

            <button
              type="button"
              onClick={handleStartAudiobook}
              disabled={
                startingJob ||
                !currentProvider?.configured ||
                resourceEstimate?.status === 'blocked'
              }
              className={`w-full ${UI_BTN_PRIMARY}`}
            >
              {startingJob ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  <span>Enfileirando segmentos...</span>
                </>
              ) : (
                <>
                  <Play className="w-4 h-4" aria-hidden="true" />
                  <span>
                    {productionMode === 'audiobook_and_video'
                      ? 'Iniciar produção do audiolivro + vídeo MP4'
                      : 'Iniciar produção do audiolivro'}
                  </span>
                </>
              )}
            </button>

            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              A geração roda no servidor em segundo plano, com salvamento após cada segmento. Você pode fechar o navegador e retornar depois; ao concluir, tudo será unido em um único MP3 contínuo.
            </p>
          </aside>
        </div>
      )}
    </div>
  );
}
