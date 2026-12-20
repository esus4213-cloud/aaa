import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  Compass,
  Edit3,
  Loader2,
  Lock,
  Mic2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Sliders,
  Trash2,
  UserPlus,
  Volume2,
} from 'lucide-react';
import { safeApiFetch } from '../lib/apiHelper';
import { formatBytes, formatNumber } from '../lib/format';
import {
  PageHeader,
  PanelSkeleton,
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
  CharacterActingProfile,
  DirectionPresetRecord,
  EmotionPreset,
  EngineDirectionCapabilities,
  IntensityLevel,
  JobRecord,
  NarrativeDirectionPlan,
  NarrativeDirectionSettings,
  NarrativeScenePlan,
  NarrationStyleId,
  NarrationStyleSpec,
  NarratorProfileId,
  NarratorProfileSpec,
  NaturalnessReport,
  PacingMode,
  PronunciationEntry,
  SuspenseStage,
  TtsProviderInfo,
  UserDirectionMode,
} from '../types';

type StudioSection = 'direction' | 'scenes' | 'characters' | 'dictionary' | 'samples';

interface DirectionStudioViewProps {
  books: BookRecord[];
  jobs: JobRecord[];
  providers: TtsProviderInfo[];
  preselectedBookId?: string | null;
  onSelectBookForConversion?: (book: BookRecord) => void;
}

interface SuggestedPronunciation {
  term: string;
  category: PronunciationEntry['category'];
  occurrences: number;
}

interface SampleComparisonResult {
  styleId: string;
  label: string;
  audioBase64: string;
  mimeType: string;
  durationSec: number;
  sampleRate: number;
  sizeBytes: number;
  rmsLevel: number;
  appliedParamsSummary: string;
  limitations: string[];
}

const DEFAULT_SETTINGS: NarrativeDirectionSettings = {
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
  useGeminiAnalysis: false,
  autoAcceptPlan: true,
};

const SUSPENSE_LABELS: Record<SuspenseStage, string> = {
  normal: 'Normal',
  estranhamento: '1 · Estranhamento',
  investigacao: '2 · Investigação',
  tensao_crescente: '3 · Tensão crescente',
  pre_revelacao: '4 · Pausa pré-revelação',
  reacao_climax: '5 · Clímax / Reação',
  desaceleracao: '6 · Desaceleração',
};

const USER_MODE_OPTIONS: Array<{ id: UserDirectionMode; label: string; desc: string }> = [
  {
    id: 'automatico',
    label: 'Automático',
    desc: 'A DNA analisa capítulos, diálogos, cenas e pausas automaticamente.',
  },
  {
    id: 'personalizado',
    label: 'Personalizado',
    desc: 'Controle total sobre estilo, intensidade, ritmo, cenas, elenco e presets.',
  },
  {
    id: 'simples',
    label: 'Simples',
    desc: 'Executa o motor TTS original diretamente, reversível a qualquer momento.',
  },
];

const ACTING_MODE_OPTIONS: Array<{ id: ActingMode; label: string; desc: string }> = [
  { id: 'off', label: 'Desativada (Original)', desc: 'Executa o motor TTS exatamente como antes, sem modificações.' },
  { id: 'auto_inteligente', label: 'Automático Inteligente', desc: 'Adapta ritmo, pausas e intenção ao contexto de cada cena.' },
  { id: 'natural', label: 'Natural', desc: 'Leitura humana sutil com contrastes discretos.' },
  { id: 'interpretativo', label: 'Interpretativo', desc: 'Equilíbrio entre narrador literário e atuação em diálogos.' },
  { id: 'cinematografico', label: 'Cinematográfico', desc: 'Arco de suspense progressivo e pausas marcantes.' },
  { id: 'dramatico', label: 'Dramático', desc: 'Presença teatral para conflitos e grandes revelações.' },
];

const SAMPLE_STYLE_LIST = [
  { id: 'natural', label: 'Natural' },
  { id: 'literario', label: 'Literário' },
  { id: 'conversacional', label: 'Conversacional' },
  { id: 'cinematografico', label: 'Cinematográfico' },
  { id: 'dramatico', label: 'Dramático' },
  { id: 'romance', label: 'Romance' },
  { id: 'aventura', label: 'Aventura' },
  { id: 'suspense', label: 'Suspense' },
  { id: 'terror', label: 'Terror' },
  { id: 'terror_psicologico', label: 'Terror Psicológico' },
  { id: 'horror_cosmico', label: 'Horror Cósmico' },
  { id: 'contemplativo', label: 'Contemplativo' },
  { id: 'relato_proibido', label: 'Relato Proibido' },
];

export function DirectionStudioView({
  books,
  jobs,
  providers,
  preselectedBookId,
  onSelectBookForConversion,
}: DirectionStudioViewProps) {
  const [section, setSection] = useState<StudioSection>('direction');
  const [selectedBookId, setSelectedBookId] = useState<string>(
    preselectedBookId || books[0]?.id || ''
  );

  const defaultProvider =
    providers.find((p) => p.id === 'piper-local-tts' && p.configured) ??
    providers.find((p) => p.configured) ??
    providers[0];

  const [providerId, setProviderId] = useState<string>(defaultProvider?.id || 'piper-local-tts');
  const currentProvider = providers.find((p) => p.id === providerId) ?? defaultProvider;
  const [voiceId, setVoiceId] = useState<string>(currentProvider?.voices[0]?.id || 'Kore');

  const [emotions, setEmotions] = useState<EmotionPreset[]>([]);
  const [narratorProfiles, setNarratorProfiles] = useState<NarratorProfileSpec[]>([]);
  const [narrationStyles, setNarrationStyles] = useState<NarrationStyleSpec[]>([]);
  const [presets, setPresets] = useState<DirectionPresetRecord[]>([]);
  const [newPresetName, setNewPresetName] = useState('');
  const [savingPreset, setSavingPreset] = useState(false);

  const [settings, setSettings] = useState<NarrativeDirectionSettings>(DEFAULT_SETTINGS);
  const [plan, setPlan] = useState<NarrativeDirectionPlan | null>(null);
  const [capabilities, setCapabilities] = useState<EngineDirectionCapabilities | null>(null);
  const [pronunciations, setPronunciations] = useState<PronunciationEntry[]>([]);
  const [suggestedPronunciations, setSuggestedPronunciations] = useState<SuggestedPronunciation[]>([]);
  const [naturalness, setNaturalness] = useState<NaturalnessReport | null>(null);

  const [draftCharacters, setDraftCharacters] = useState<CharacterActingProfile[]>([]);
  const [savingCharacters, setSavingCharacters] = useState(false);
  const [newCustomCharName, setNewCustomCharName] = useState('');

  const [loadingPlan, setLoadingPlan] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Scene editing modal/panel state
  const [sceneFilter, setSceneFilter] = useState('');
  const [editingSceneId, setEditingSceneId] = useState<string | null>(null);
  const [editEmotionId, setEditEmotionId] = useState('calmaria');
  const [editSuspenseStage, setEditSuspenseStage] = useState<SuspenseStage>('normal');
  const [editPauseBeforeMs, setEditPauseBeforeMs] = useState(200);
  const [editPauseAfterMs, setEditPauseAfterMs] = useState(250);
  const [editSpeedMultiplier, setEditSpeedMultiplier] = useState(1.0);
  const [editSpeaker, setEditSpeaker] = useState('Narrador');
  const [editDirectorCue, setEditDirectorCue] = useState('');
  const [savingScene, setSavingScene] = useState(false);

  // Dictionary form state
  const [newTerm, setNewTerm] = useState('');
  const [newPhonetic, setNewPhonetic] = useState('');
  const [newCategory, setNewCategory] = useState<PronunciationEntry['category']>('nome_proprio');
  const [newNotes, setNewNotes] = useState('');
  const [newCaseSensitive, setNewCaseSensitive] = useState(false);
  const [savingDict, setSavingDict] = useState(false);

  // Sample comparator state
  const [sampleText, setSampleText] = useState(
    'A porta do corredor rangeu devagar no silêncio da madrugada. Helena conteve a respiração e deu um passo à frente.'
  );
  const [selectedSampleStyles, setSelectedSampleStyles] = useState<string[]>([
    'natural',
    'cinematografico',
    'suspense',
  ]);
  const [comparingSamples, setComparingSamples] = useState(false);
  const [sampleResults, setSampleResults] = useState<SampleComparisonResult[]>([]);

  // Job selector for real runtime naturalness inspection
  const bookJobs = useMemo(
    () => jobs.filter((j) => j.bookId === selectedBookId),
    [jobs, selectedBookId]
  );
  const [selectedJobId, setSelectedJobId] = useState<string>('');

  useEffect(() => {
    if (preselectedBookId && books.some((b) => b.id === preselectedBookId)) {
      setSelectedBookId(preselectedBookId);
    } else if (!selectedBookId && books.length > 0) {
      setSelectedBookId(books[0].id);
    }
  }, [preselectedBookId, books, selectedBookId]);

  useEffect(() => {
    if (currentProvider && !currentProvider.voices.some((v) => v.id === voiceId)) {
      setVoiceId(currentProvider.voices[0]?.id || '');
    }
  }, [currentProvider, voiceId]);

  useEffect(() => {
    if (bookJobs.length > 0 && !bookJobs.some((j) => j.id === selectedJobId)) {
      setSelectedJobId(bookJobs[0].id);
    } else if (bookJobs.length === 0) {
      setSelectedJobId('');
    }
  }, [bookJobs, selectedJobId]);

  // Load emotion library, 22 styles, narrator profiles & saved presets
  useEffect(() => {
    void (async () => {
      const res = await safeApiFetch<{
        emotions: EmotionPreset[];
        narratorProfiles: NarratorProfileSpec[];
        narrationStyles: NarrationStyleSpec[];
        defaultSettings: NarrativeDirectionSettings;
        presets: DirectionPresetRecord[];
      }>('/api/direction/library');
      if (res.ok && res.data) {
        setEmotions(res.data.emotions || []);
        setNarratorProfiles(res.data.narratorProfiles || []);
        setNarrationStyles(res.data.narrationStyles || []);
        setPresets(res.data.presets || []);
      }
    })();
  }, []);

  const loadCapabilities = useCallback(async () => {
    if (!providerId) return;
    const qs = new URLSearchParams({ providerId, voiceId });
    const res = await safeApiFetch<{ capabilities: EngineDirectionCapabilities }>(
      `/api/direction/capabilities?${qs.toString()}`
    );
    if (res.ok && res.data?.capabilities) {
      setCapabilities(res.data.capabilities);
    }
  }, [providerId, voiceId]);

  useEffect(() => {
    void loadCapabilities();
  }, [loadCapabilities]);

  const loadBookPlan = useCallback(async () => {
    if (!selectedBookId) return;
    setLoadingPlan(true);
    setErrorMessage(null);
    try {
      const qs = new URLSearchParams({ providerId, voiceId });
      const res = await safeApiFetch<{
        plan: NarrativeDirectionPlan | null;
        pronunciations: PronunciationEntry[];
        suggestedPronunciations: SuggestedPronunciation[];
        capabilities: EngineDirectionCapabilities;
        naturalness: NaturalnessReport | null;
      }>(`/api/direction/books/${selectedBookId}/plan?${qs.toString()}`);

      if (!res.ok || !res.data) {
        throw new Error(res.errorText || 'Falha ao carregar plano de direção.');
      }

      setPlan(res.data.plan);
      setDraftCharacters(res.data.plan?.characters ?? []);
      if (res.data.plan?.settings) {
        setSettings({
          ...DEFAULT_SETTINGS,
          ...res.data.plan.settings,
          resources: {
            ...DEFAULT_SETTINGS.resources,
            ...res.data.plan.settings.resources,
          },
          fidelity: {
            ...DEFAULT_SETTINGS.fidelity,
            ...res.data.plan.settings.fidelity,
          },
        });
      }
      setPronunciations(res.data.pronunciations || []);
      setSuggestedPronunciations(res.data.suggestedPronunciations || []);
      if (res.data.capabilities) setCapabilities(res.data.capabilities);
      setNaturalness(res.data.naturalness);
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setLoadingPlan(false);
    }
  }, [selectedBookId, providerId, voiceId]);

  useEffect(() => {
    void loadBookPlan();
  }, [loadBookPlan]);

  // If the book has a completed or active job, fetch real measured naturalness report for it
  useEffect(() => {
    if (!selectedJobId) return;
    void (async () => {
      const res = await safeApiFetch<{ report: NaturalnessReport }>(
        `/api/direction/jobs/${selectedJobId}/naturalness`
      );
      if (res.ok && res.data?.report) {
        setNaturalness(res.data.report);
      }
    })();
  }, [selectedJobId]);

  const selectedBook = books.find((b) => b.id === selectedBookId) ?? null;

  // Populate default sample text from book start when book changes
  useEffect(() => {
    if (selectedBook?.previewStart) {
      const snippet = selectedBook.previewStart.slice(0, 280).trim();
      if (snippet) setSampleText(snippet);
    }
  }, [selectedBook?.id, selectedBook?.previewStart]);

  const handleAnalyzeBook = async () => {
    if (!selectedBookId) return;
    setAnalyzing(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await safeApiFetch<{
        plan: NarrativeDirectionPlan;
        naturalness: NaturalnessReport;
        capabilities: EngineDirectionCapabilities;
      }>(`/api/direction/books/${selectedBookId}/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings,
          providerId,
          voiceId,
        }),
      });
      if (!res.ok || !res.data?.plan) {
        throw new Error(res.errorText || 'Falha ao analisar contexto literário.');
      }
      setPlan(res.data.plan);
      setDraftCharacters(res.data.plan.characters ?? []);
      setNaturalness(res.data.naturalness);
      setCapabilities(res.data.capabilities);
      setStatusMessage(
        `Análise DNA concluída: ${res.data.plan.scenes.length} cena(s) e ${res.data.plan.characters.length} perfil(is) vocais mapeados com 100% de fidelidade.`
      );
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setAnalyzing(false);
    }
  };

  const handleSaveSettings = async (nextSettings: NarrativeDirectionSettings) => {
    setSettings(nextSettings);
    if (!plan || !selectedBookId) return;
    setSavingSettings(true);
    try {
      const res = await safeApiFetch<{
        plan: NarrativeDirectionPlan;
        naturalness: NaturalnessReport;
      }>(`/api/direction/books/${selectedBookId}/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: nextSettings,
          providerId,
          voiceId,
        }),
      });
      if (res.ok && res.data?.plan) {
        setPlan(res.data.plan);
        setDraftCharacters(res.data.plan.characters ?? []);
        setNaturalness(res.data.naturalness);
      }
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSelectUserMode = (mode: UserDirectionMode) => {
    if (mode === 'simples') {
      void handleSaveSettings({
        ...settings,
        userMode: 'simples',
        actingMode: 'off',
      });
    } else if (mode === 'automatico') {
      void handleSaveSettings({
        ...settings,
        userMode: 'automatico',
        actingMode: 'auto_inteligente',
        autoAcceptPlan: true,
      });
    } else {
      void handleSaveSettings({
        ...settings,
        userMode: 'personalizado',
        actingMode: settings.actingMode === 'off' ? 'interpretativo' : settings.actingMode,
      });
    }
  };

  const handleSelectNarrationStyle = (styleId: NarrationStyleId) => {
    const style = narrationStyles.find((s) => s.id === styleId);
    const nextSettings: NarrativeDirectionSettings = {
      ...settings,
      userMode: settings.userMode === 'simples' ? 'personalizado' : settings.userMode,
      actingMode:
        settings.actingMode === 'off' ? 'auto_inteligente' : settings.actingMode,
      narrationStyleId: styleId,
      narratorProfile: style?.narratorProfile ?? settings.narratorProfile,
      pacing: style?.pacing ?? settings.pacing,
      intensity: style?.intensity ?? settings.intensity,
    };
    void handleSaveSettings(nextSettings);
  };

  const handleRestoreDefaults = () => {
    void handleSaveSettings({ ...DEFAULT_SETTINGS });
    setStatusMessage('Configurações da Direção Narrativa restauradas para o padrão.');
  };

  const handleSavePreset = async () => {
    if (!newPresetName.trim()) return;
    setSavingPreset(true);
    setErrorMessage(null);
    try {
      const styleLabel =
        narrationStyles.find((s) => s.id === settings.narrationStyleId)?.name || 'Literário';
      const res = await safeApiFetch<{
        preset: DirectionPresetRecord;
        presets: DirectionPresetRecord[];
      }>('/api/direction/presets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newPresetName.trim(),
          description: `Estilo ${styleLabel} · ${settings.intensity}`,
          settings,
        }),
      });
      if (!res.ok || !res.data) {
        throw new Error(res.errorText || 'Falha ao salvar preset.');
      }
      setPresets(res.data.presets);
      setNewPresetName('');
      await handleSaveSettings({ ...settings, directionPresetId: res.data.preset.id });
      setStatusMessage(`Preset "${res.data.preset.name}" salvo localmente.`);
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setSavingPreset(false);
    }
  };

  const handleDeletePreset = async (presetId: string) => {
    const res = await safeApiFetch<{ presets: DirectionPresetRecord[] }>(
      `/api/direction/presets/${presetId}`,
      { method: 'DELETE' }
    );
    if (res.ok && res.data) {
      setPresets(res.data.presets);
      if (settings.directionPresetId === presetId) {
        void handleSaveSettings({ ...settings, directionPresetId: null });
      }
    }
  };

  const handleSaveCharactersCast = async () => {
    if (!selectedBookId || !plan) return;
    setSavingCharacters(true);
    setErrorMessage(null);
    try {
      const res = await safeApiFetch<{ plan: NarrativeDirectionPlan }>(
        `/api/direction/books/${selectedBookId}/characters`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ characters: draftCharacters }),
        }
      );
      if (!res.ok || !res.data?.plan) {
        throw new Error(res.errorText || 'Falha ao salvar elenco revisado.');
      }
      setPlan(res.data.plan);
      setDraftCharacters(res.data.plan.characters);
      setStatusMessage(
        'Elenco e vozes de personagens salvos. Serão aplicados automaticamente ao iniciar a produção.'
      );
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setSavingCharacters(false);
    }
  };

  const handleAcceptAll = async () => {
    if (!selectedBookId || !plan) return;
    setErrorMessage(null);
    const res = await safeApiFetch<{ plan: NarrativeDirectionPlan }>(
      `/api/direction/books/${selectedBookId}/accept-all`,
      { method: 'POST' }
    );
    if (res.ok && res.data?.plan) {
      setPlan(res.data.plan);
      setStatusMessage('Todas as direções de cena foram aceitas e estão prontas para produção.');
    }
  };

  const openSceneEditor = (sc: NarrativeScenePlan) => {
    setEditingSceneId(sc.id);
    setEditEmotionId(sc.emotionId);
    setEditSuspenseStage(sc.suspenseStage);
    setEditPauseBeforeMs(sc.pauseBeforeMs);
    setEditPauseAfterMs(sc.pauseAfterMs);
    setEditSpeedMultiplier(sc.speedMultiplier);
    setEditSpeaker(sc.dominantSpeaker);
    setEditDirectorCue(sc.directorCue);
  };

  const handleSaveSceneEdit = async () => {
    if (!selectedBookId || !editingSceneId) return;
    setSavingScene(true);
    setErrorMessage(null);
    try {
      const res = await safeApiFetch<{ plan: NarrativeDirectionPlan }>(
        `/api/direction/books/${selectedBookId}/scenes/${editingSceneId}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            emotionId: editEmotionId,
            suspenseStage: editSuspenseStage,
            pauseBeforeMs: editPauseBeforeMs,
            pauseAfterMs: editPauseAfterMs,
            speedMultiplier: editSpeedMultiplier,
            dominantSpeaker: editSpeaker,
            directorCue: editDirectorCue,
          }),
        }
      );
      if (!res.ok || !res.data?.plan) {
        throw new Error(res.errorText || 'Falha ao salvar cena.');
      }
      setPlan(res.data.plan);
      setEditingSceneId(null);
      setStatusMessage('Cena atualizada no plano sem alterar o texto original do livro.');
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setSavingScene(false);
    }
  };

  const handleAddPronunciation = async (
    termVal = newTerm,
    phoneticVal = newPhonetic,
    catVal = newCategory
  ) => {
    if (!selectedBookId || !termVal.trim() || !phoneticVal.trim()) return;
    setSavingDict(true);
    setErrorMessage(null);
    try {
      const res = await safeApiFetch<{ pronunciations: PronunciationEntry[] }>(
        `/api/direction/books/${selectedBookId}/pronunciations`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            term: termVal.trim(),
            phoneticHint: phoneticVal.trim(),
            category: catVal,
            notes: newNotes.trim(),
            caseSensitive: newCaseSensitive,
          }),
        }
      );
      if (!res.ok || !res.data) {
        throw new Error(res.errorText || 'Erro ao adicionar regra de pronúncia.');
      }
      setPronunciations(res.data.pronunciations);
      setSuggestedPronunciations((prev) =>
        prev.filter((s) => s.term.toLowerCase() !== termVal.trim().toLowerCase())
      );
      if (termVal === newTerm) {
        setNewTerm('');
        setNewPhonetic('');
        setNewNotes('');
      }
      setStatusMessage(`Pronúncia registrada para "${termVal.trim()}" (ortografia original preservada).`);
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setSavingDict(false);
    }
  };

  const handleDeletePronunciation = async (entryId: string) => {
    if (!selectedBookId) return;
    const res = await safeApiFetch<{ pronunciations: PronunciationEntry[] }>(
      `/api/direction/books/${selectedBookId}/pronunciations/${entryId}`,
      { method: 'DELETE' }
    );
    if (res.ok && res.data) {
      setPronunciations(res.data.pronunciations);
    }
  };

  const handleCompareSamples = async () => {
    if (!sampleText.trim()) return;
    setComparingSamples(true);
    setErrorMessage(null);
    try {
      const res = await safeApiFetch<{
        samples: SampleComparisonResult[];
        capabilities: EngineDirectionCapabilities;
      }>('/api/direction/compare-samples', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: sampleText,
          styles: selectedSampleStyles,
          providerId,
          voiceId,
          language: selectedBook?.language || 'pt-BR',
          bookId: selectedBookId || undefined,
          settings,
        }),
      });
      if (!res.ok || !res.data?.samples) {
        throw new Error(res.errorText || 'Falha ao sintetizar comparação de estilos.');
      }
      setSampleResults(res.data.samples);
      if (res.data.capabilities) setCapabilities(res.data.capabilities);
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setComparingSamples(false);
    }
  };

  const filteredScenes = useMemo(() => {
    if (!plan) return [];
    const q = sceneFilter.trim().toLowerCase();
    if (!q) return plan.scenes;
    return plan.scenes.filter(
      (s) =>
        s.emotionLabel.toLowerCase().includes(q) ||
        s.excerpt.toLowerCase().includes(q) ||
        s.dominantSpeaker.toLowerCase().includes(q) ||
        (s.chapterTitle ?? '').toLowerCase().includes(q)
    );
  }, [plan, sceneFilter]);

  return (
    <div className="space-y-6 sm:space-y-8">
      <PageHeader
        eyebrow="Direção Literária & Prosódia"
        title="Direção Narrativa Inteligente — DNA"
        description="Análise literária 100% local com 22 estilos de narração, revisão prévia de personagens, pausas inteligentes e fidelidade integral ao texto original — funcionando offline com o Piper TTS Local ou motores externos."
        actions={
          selectedBook && onSelectBookForConversion ? (
            <button
              type="button"
              onClick={() => onSelectBookForConversion(selectedBook)}
              className={UI_BTN_PRIMARY}
            >
              <Play className="w-4 h-4" aria-hidden="true" />
              <span>Produzir Audiolivro</span>
            </button>
          ) : undefined
        }
      />

      {/* Book & Engine Selector Bar */}
      <div className={`${UI_CARD} p-4 sm:p-5 grid grid-cols-1 md:grid-cols-12 gap-4 items-end`}>
        <div className="md:col-span-5">
          <label
            htmlFor="dir-book-select"
            className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
          >
            Obra selecionada
          </label>
          <select
            id="dir-book-select"
            value={selectedBookId}
            onChange={(e) => setSelectedBookId(e.target.value)}
            className={UI_INPUT}
          >
            {books.length === 0 ? (
              <option value="">Nenhum livro importado ainda</option>
            ) : (
              books.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.title} ({formatNumber(b.wordCount)} palavras)
                </option>
              ))
            )}
          </select>
        </div>

        <div className="md:col-span-4">
          <label
            htmlFor="dir-provider-select"
            className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
          >
            Motor alvo (capacidade real)
          </label>
          <select
            id="dir-provider-select"
            value={currentProvider?.id || providerId}
            onChange={(e) => setProviderId(e.target.value)}
            className={UI_INPUT}
          >
            {providers.map((p) => (
              <option key={p.id} value={p.id} disabled={!p.configured}>
                {p.name} {!p.configured ? '(Não configurado)' : ''}
              </option>
            ))}
          </select>
        </div>

        <div className="md:col-span-3">
          <label
            htmlFor="dir-voice-select"
            className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
          >
            Voz base
          </label>
          <select
            id="dir-voice-select"
            value={voiceId}
            onChange={(e) => setVoiceId(e.target.value)}
            className={UI_INPUT}
          >
            {(currentProvider?.voices ?? []).map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Sub-navigation Tabs */}
      <div className="flex items-center gap-1 border-b border-slate-200 dark:border-slate-800 overflow-x-auto no-scrollbar">
        {[
          { id: 'direction' as const, label: 'Direção & Motor', icon: Sliders },
          {
            id: 'scenes' as const,
            label: `Mapa de Cenas${plan ? ` (${plan.scenes.length})` : ''}`,
            icon: Compass,
          },
          {
            id: 'characters' as const,
            label: `Personagens${plan ? ` (${plan.characters.length})` : ''}`,
            icon: Mic2,
          },
          {
            id: 'dictionary' as const,
            label: `Pronúncia (${pronunciations.length})`,
            icon: BookOpen,
          },
          { id: 'samples' as const, label: 'Amostras & Naturalidade', icon: Volume2 },
        ].map((tab) => {
          const Icon = tab.icon;
          const active = section === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSection(tab.id)}
              className={`inline-flex items-center gap-2 px-4 py-3 text-xs sm:text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                active
                  ? 'border-teal-700 dark:border-amber-400 text-teal-800 dark:text-amber-300 font-semibold'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              <Icon className="w-4 h-4" aria-hidden="true" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {statusMessage && (
        <StatusBanner
          variant="success"
          message={statusMessage}
          onDismiss={() => setStatusMessage(null)}
        />
      )}

      {errorMessage && (
        <StatusBanner
          variant="error"
          message={errorMessage}
          onDismiss={() => setErrorMessage(null)}
        />
      )}

      {/* SECTION 1: DIRECTION & ENGINE CAPABILITIES */}
      {section === 'direction' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className={`lg:col-span-7 ${UI_CARD} p-5 sm:p-6 space-y-6`}>
            <div className="flex items-center justify-between gap-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                  Parâmetros da Direção Narrativa (DNA)
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Alterne entre Automático, Personalizado ou Simples a qualquer momento.
                </p>
              </div>
              <div className="flex items-center gap-2">
                {savingSettings && (
                  <span className="inline-flex items-center gap-1.5 text-xs text-slate-500">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    Salvando...
                  </span>
                )}
                <button
                  type="button"
                  onClick={handleRestoreDefaults}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-[#0e1219] transition-colors"
                >
                  <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Restaurar padrão</span>
                </button>
              </div>
            </div>

            {/* 3 Operating Modes: Automático | Personalizado | Simples */}
            <div className="space-y-2">
              <span className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Modo de uso da direção
              </span>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {USER_MODE_OPTIONS.map((opt) => {
                  const active = (settings.userMode ?? 'automatico') === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => handleSelectUserMode(opt.id)}
                      className={`text-left p-3 rounded-lg border transition-colors ${
                        active
                          ? 'bg-teal-50/70 dark:bg-amber-500/10 border-teal-700 dark:border-amber-400'
                          : 'bg-slate-50/60 dark:bg-[#0e1219] border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                      }`}
                    >
                      <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {opt.label}
                      </div>
                      <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5 leading-snug">
                        {opt.desc}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 22 Narration Styles Selector */}
            <div className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800">
              <label
                htmlFor="dir-narration-style"
                className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
              >
                Estilo de narração literária (22 estilos, incluindo 8 perfis especiais de terror)
              </label>
              <select
                id="dir-narration-style"
                value={settings.narrationStyleId ?? 'literario'}
                onChange={(e) => handleSelectNarrationStyle(e.target.value as NarrationStyleId)}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0e1219] px-3 py-2 text-xs text-slate-900 dark:text-slate-100 min-h-[38px]"
              >
                <optgroup label="Estilos Literários e Gerais (16)">
                  {narrationStyles
                    .filter((s) => s.category === 'literario')
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} — {s.summary}
                      </option>
                    ))}
                </optgroup>
                <optgroup label="Perfis Especiais de Terror & Mistério">
                  {narrationStyles
                    .filter((s) => s.category === 'terror_especial')
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} — {s.summary}
                      </option>
                    ))}
                </optgroup>
              </select>
            </div>

            {/* Custom Presets Bar */}
            <div className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800">
              <span className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Presets personalizados salvos
              </span>
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                <div className="sm:col-span-5 flex items-center gap-1.5">
                  <select
                    aria-label="Selecionar preset personalizado"
                    value={settings.directionPresetId ?? ''}
                    onChange={(e) => {
                      const found = presets.find((p) => p.id === e.target.value);
                      if (found) {
                        void handleSaveSettings({
                          ...found.settings,
                          directionPresetId: found.id,
                        });
                        setStatusMessage(`Preset "${found.name}" aplicado.`);
                      } else {
                        void handleSaveSettings({ ...settings, directionPresetId: null });
                      }
                    }}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0e1219] px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100 min-h-[36px]"
                  >
                    <option value="">Selecionar preset ({presets.length})</option>
                    {presets.map((pr) => (
                      <option key={pr.id} value={pr.id}>
                        {pr.name}
                      </option>
                    ))}
                  </select>
                  {settings.directionPresetId && (
                    <button
                      type="button"
                      onClick={() => handleDeletePreset(settings.directionPresetId!)}
                      aria-label="Excluir preset selecionado"
                      className="p-2 text-slate-400 hover:text-red-600 border border-slate-300 dark:border-slate-700 rounded-lg"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <div className="sm:col-span-7 flex items-center gap-1.5">
                  <input
                    type="text"
                    value={newPresetName}
                    onChange={(e) => setNewPresetName(e.target.value)}
                    placeholder="Nome do novo preset (ex: Sombrio Noturno)"
                    className="flex-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0e1219] px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100 min-h-[36px]"
                  />
                  <button
                    type="button"
                    onClick={handleSavePreset}
                    disabled={savingPreset || !newPresetName.trim()}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 dark:bg-amber-500 dark:text-slate-950 disabled:opacity-50 rounded-lg whitespace-nowrap min-h-[36px]"
                  >
                    <Save className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Salvar preset</span>
                  </button>
                </div>
              </div>
            </div>

            {/* Acting Mode */}
            <div className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800">
              <span className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Submodo de atuação prosódica
              </span>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {ACTING_MODE_OPTIONS.map((opt) => {
                  const active = settings.actingMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() =>
                        handleSaveSettings({
                          ...settings,
                          actingMode: opt.id,
                          userMode:
                            opt.id === 'off'
                              ? 'simples'
                              : opt.id === 'auto_inteligente'
                                ? 'automatico'
                                : 'personalizado',
                        })
                      }
                      className={`text-left p-3 rounded-lg border transition-colors ${
                        active
                          ? 'bg-teal-50/70 dark:bg-amber-500/10 border-teal-700 dark:border-amber-400'
                          : 'bg-slate-50/60 dark:bg-[#0e1219] border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                      }`}
                    >
                      <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {opt.label}
                      </div>
                      <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5 leading-snug">
                        {opt.desc}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Intensity, Pacing, Narrator Profile */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label
                  htmlFor="dir-intensity"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Intensidade dramática
                </label>
                <select
                  id="dir-intensity"
                  value={settings.intensity}
                  onChange={(e) =>
                    handleSaveSettings({
                      ...settings,
                      intensity: e.target.value as IntensityLevel,
                    })
                  }
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0e1219] px-3 py-2 text-xs text-slate-900 dark:text-slate-100 min-h-[38px]"
                >
                  <option value="suave">Suave</option>
                  <option value="moderada">Moderada</option>
                  <option value="expressiva">Expressiva</option>
                </select>
              </div>

              <div>
                <label
                  htmlFor="dir-pacing"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Ritmo de leitura
                </label>
                <select
                  id="dir-pacing"
                  value={settings.pacing}
                  onChange={(e) =>
                    handleSaveSettings({ ...settings, pacing: e.target.value as PacingMode })
                  }
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0e1219] px-3 py-2 text-xs text-slate-900 dark:text-slate-100 min-h-[38px]"
                >
                  <option value="natural">Natural</option>
                  <option value="contemplativo">Contemplativo</option>
                  <option value="dinamico">Dinâmico</option>
                  <option value="suspense">Suspense</option>
                </select>
              </div>

              <div>
                <label
                  htmlFor="dir-narrator"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Perfil do narrador (10 estilos)
                </label>
                <select
                  id="dir-narrator"
                  value={settings.narratorProfile}
                  onChange={(e) =>
                    handleSaveSettings({
                      ...settings,
                      narratorProfile: e.target.value as NarratorProfileId,
                    })
                  }
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0e1219] px-3 py-2 text-xs text-slate-900 dark:text-slate-100 min-h-[38px]"
                >
                  {narratorProfiles.map((np) => (
                    <option key={np.id} value={np.id}>
                      {np.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {narratorProfiles.find((p) => p.id === settings.narratorProfile) && (
              <p className="text-xs text-slate-600 dark:text-slate-400 bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800 rounded-lg px-3.5 py-2.5">
                {narratorProfiles.find((p) => p.id === settings.narratorProfile)?.summary}
              </p>
            )}

            {/* Expressive Resources (Honest Engine Gating) */}
            <div className="space-y-3 pt-2 border-t border-slate-100 dark:border-slate-800">
              <span className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Recursos expressivos (habilitados conforme capacidade real do motor)
              </span>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                <label className="flex items-start gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.resources.interpretativePauses}
                    onChange={(e) =>
                      handleSaveSettings({
                        ...settings,
                        resources: {
                          ...settings.resources,
                          interpretativePauses: e.target.checked,
                        },
                      })
                    }
                    className="mt-0.5 rounded border-slate-300 dark:border-slate-600 text-teal-700 dark:text-amber-500"
                  />
                  <span className="text-slate-700 dark:text-slate-300">
                    Pausas interpretativas e silêncios pré-revelação
                  </span>
                </label>

                <label className="flex items-start gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.resources.pacingVariation}
                    onChange={(e) =>
                      handleSaveSettings({
                        ...settings,
                        resources: { ...settings.resources, pacingVariation: e.target.checked },
                      })
                    }
                    className="mt-0.5 rounded border-slate-300 dark:border-slate-600 text-teal-700 dark:text-amber-500"
                  />
                  <span className="text-slate-700 dark:text-slate-300">
                    Variação contextual de ritmo entre cenas
                  </span>
                </label>

                <label className="flex items-start gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.resources.emotionalTransitions}
                    onChange={(e) =>
                      handleSaveSettings({
                        ...settings,
                        resources: {
                          ...settings.resources,
                          emotionalTransitions: e.target.checked,
                        },
                      })
                    }
                    className="mt-0.5 rounded border-slate-300 dark:border-slate-600 text-teal-700 dark:text-amber-500"
                  />
                  <span className="text-slate-700 dark:text-slate-300">
                    Transições emocionais graduais entre blocos
                  </span>
                </label>

                <label
                  className={`flex items-start gap-2 ${
                    capabilities?.supportsBreathMarkers
                      ? 'cursor-pointer'
                      : 'opacity-55 cursor-not-allowed'
                  }`}
                >
                  <input
                    type="checkbox"
                    disabled={!capabilities?.supportsBreathMarkers}
                    checked={
                      Boolean(capabilities?.supportsBreathMarkers) &&
                      settings.resources.contextualBreathing
                    }
                    onChange={(e) =>
                      handleSaveSettings({
                        ...settings,
                        resources: {
                          ...settings.resources,
                          contextualBreathing: e.target.checked,
                        },
                      })
                    }
                    className="mt-0.5 rounded border-slate-300 dark:border-slate-600 text-teal-700 dark:text-amber-500"
                  />
                  <span className="text-slate-700 dark:text-slate-300">
                    Respiração contextual sutil
                    {!capabilities?.supportsBreathMarkers && ' (Indisponível neste motor)'}
                  </span>
                </label>

                <label
                  className={`flex items-start gap-2 ${
                    capabilities?.supportsWhispers
                      ? 'cursor-pointer'
                      : 'opacity-55 cursor-not-allowed'
                  }`}
                >
                  <input
                    type="checkbox"
                    disabled={!capabilities?.supportsWhispers}
                    checked={
                      Boolean(capabilities?.supportsWhispers) && settings.resources.whispers
                    }
                    onChange={(e) =>
                      handleSaveSettings({
                        ...settings,
                        resources: { ...settings.resources, whispers: e.target.checked },
                      })
                    }
                    className="mt-0.5 rounded border-slate-300 dark:border-slate-600 text-teal-700 dark:text-amber-500"
                  />
                  <span className="text-slate-700 dark:text-slate-300">
                    Sussurros em trechos íntimos
                    {!capabilities?.supportsWhispers && ' (Indisponível neste motor)'}
                  </span>
                </label>
              </div>
            </div>

            {/* Fidelity Locks */}
            <div className="space-y-2.5 pt-2 border-t border-slate-100 dark:border-slate-800">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300">
                <Lock className="w-3.5 h-3.5 text-teal-700 dark:text-amber-400" />
                Fidelidade literária obrigatória
              </span>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-slate-600 dark:text-slate-400">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={settings.fidelity.preserveFullText}
                    onChange={(e) =>
                      handleSaveSettings({
                        ...settings,
                        fidelity: { ...settings.fidelity, preserveFullText: e.target.checked },
                      })
                    }
                  />
                  <span>Preservar texto integral sem cortes</span>
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={settings.fidelity.noAddedDialogue}
                    onChange={(e) =>
                      handleSaveSettings({
                        ...settings,
                        fidelity: { ...settings.fidelity, noAddedDialogue: e.target.checked },
                      })
                    }
                  />
                  <span>Não acrescentar falas ou pensamentos</span>
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={settings.fidelity.noInventedEffects}
                    onChange={(e) =>
                      handleSaveSettings({
                        ...settings,
                        fidelity: { ...settings.fidelity, noInventedEffects: e.target.checked },
                      })
                    }
                  />
                  <span>Não inventar efeitos não suportados</span>
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={settings.fidelity.consistentCharacters}
                    onChange={(e) =>
                      handleSaveSettings({
                        ...settings,
                        fidelity: {
                          ...settings.fidelity,
                          consistentCharacters: e.target.checked,
                        },
                      })
                    }
                  />
                  <span>Manter consistência de personagens</span>
                </label>
              </div>
            </div>

            {/* Analyze CTA */}
            <div className="pt-2 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={handleAnalyzeBook}
                disabled={analyzing || !selectedBookId}
                className={UI_BTN_PRIMARY}
              >
                {analyzing ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    <span>Analisando cenas e arco narrativo...</span>
                  </>
                ) : (
                  <>
                    <RefreshCw className="w-4 h-4" aria-hidden="true" />
                    <span>
                      {plan ? 'Reanalisar contexto literário' : 'Analisar contexto literário do livro'}
                    </span>
                  </>
                )}
              </button>

              {plan && !plan.acceptedAll && (
                <button
                  type="button"
                  onClick={handleAcceptAll}
                  className={UI_BTN_SECONDARY}
                >
                  <Check className="w-4 h-4" aria-hidden="true" />
                  <span>Aceitar todas as sugestões</span>
                </button>
              )}
            </div>
          </div>

          {/* Right Panel: Real Engine Capabilities & Piper Profile */}
          <div className="lg:col-span-5 space-y-5">
            <div className={`${UI_CARD} p-5 space-y-4`}>
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-teal-700 dark:text-amber-400 shrink-0" />
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-50">
                  Diagnóstico Real do Motor Selecionado
                </h3>
              </div>

              {capabilities ? (
                <div className="space-y-3 text-xs">
                  <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
                    {capabilities.honestSummary}
                  </p>

                  <div className="grid grid-cols-2 gap-2 pt-1 font-mono tabular-nums">
                    <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800">
                      <span className="block text-[10px] text-slate-500">Cadência dinâmica</span>
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {capabilities.supportsDynamicTempo ? 'Real (Ativo)' : 'Fixa'}
                      </span>
                    </div>
                    <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800">
                      <span className="block text-[10px] text-slate-500">Pausas & RMS</span>
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {capabilities.supportsPauses ? 'Calibrado (FFmpeg)' : 'Padrão'}
                      </span>
                    </div>
                    <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800">
                      <span className="block text-[10px] text-slate-500">Respiração / Sussurro</span>
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {capabilities.supportsBreathMarkers
                          ? 'Suportado'
                          : 'Desativado c/ honestidade'}
                      </span>
                    </div>
                    <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800">
                      <span className="block text-[10px] text-slate-500">Direção de cena</span>
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {capabilities.supportsActingCues ? 'Estilística + Prosódia' : 'Acústica (CLI)'}
                      </span>
                    </div>
                  </div>

                  {capabilities.piperProfile && (
                    <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800 space-y-1.5">
                      <div className="text-[11px] font-semibold text-slate-800 dark:text-slate-200">
                        Perfil Piper: {capabilities.piperProfile.modelName} (
                        {capabilities.piperProfile.sampleRateHz} Hz ·{' '}
                        {capabilities.piperProfile.quality})
                      </div>
                      <p className="text-[11px] text-slate-600 dark:text-slate-400">
                        {capabilities.piperProfile.calibrationNote}
                      </p>
                      <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        length_scale [{capabilities.piperProfile.recommendedLengthScaleRange.join(' – ')}] ·
                        noise_scale [{capabilities.piperProfile.recommendedNoiseScaleRange.join(' – ')}] ·
                        locutores: {capabilities.piperProfile.numSpeakers}
                      </div>
                    </div>
                  )}

                  {capabilities.limitations.length > 0 && (
                    <div className="space-y-1 pt-1">
                      <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                        Limitações reais informadas com transparência:
                      </span>
                      <ul className="list-disc pl-4 space-y-1 text-[11px] text-slate-600 dark:text-slate-400">
                        {capabilities.limitations.map((lim, i) => (
                          <li key={i}>{lim}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              ) : (
                <p className="text-xs text-slate-500">Carregando capacidades do motor...</p>
              )}
            </div>

            {plan && (
              <div className="bg-white dark:bg-[#12161f] border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-2.5">
                <div className="flex items-center justify-between text-xs font-semibold text-slate-900 dark:text-slate-50">
                  <span>Resumo da Análise Literária (DNA)</span>
                  <span className="font-mono tabular-nums text-teal-700 dark:text-amber-400">
                    {plan.scenes.length} cenas
                  </span>
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-400">
                  {plan.fidelityMessage}
                </p>
                {plan.literaryStyleDetected && (
                  <p className="text-[11px] text-slate-600 dark:text-slate-300">
                    Estilo ativo: <strong>{plan.literaryStyleDetected}</strong>
                    {plan.environmentsDetected && plan.environmentsDetected.length > 0
                      ? ` · Ambientes: ${plan.environmentsDetected.join(', ')}`
                      : ''}
                  </p>
                )}
                {plan.fidelityCheck && (
                  <div className="grid grid-cols-3 gap-2 pt-1 font-mono tabular-nums text-[11px]">
                    <div className="p-2 rounded bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800">
                      <span className="block text-[10px] text-slate-500">Palavras</span>
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {formatNumber(plan.fidelityCheck.originalWordCount)}
                      </span>
                    </div>
                    <div className="p-2 rounded bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800">
                      <span className="block text-[10px] text-slate-500">Omissões</span>
                      <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                        {plan.fidelityCheck.omissionsCount}
                      </span>
                    </div>
                    <div className="p-2 rounded bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800">
                      <span className="block text-[10px] text-slate-500">Repetições</span>
                      <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                        {plan.fidelityCheck.repetitionsCount}
                      </span>
                    </div>
                  </div>
                )}
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Memória contínua: {plan.memory.recentContextSummary}
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* SECTION 2: SCENES & SUSPENSE MAP */}
      {section === 'scenes' && (
        <div className="space-y-4">
          {loadingPlan ? (
            <PanelSkeleton lines={4} />
          ) : !plan ? (
            <div className={`${UI_CARD} p-8 text-center space-y-3`}>
              <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                Este livro ainda não possui um plano de direção narrativa analisado.
              </p>
              <button
                type="button"
                onClick={handleAnalyzeBook}
                disabled={analyzing || !selectedBookId}
                className={UI_BTN_PRIMARY}
              >
                <RefreshCw className="w-4 h-4" aria-hidden="true" />
                <span>Analisar livro agora</span>
              </button>
            </div>
          ) : (
            <>
              {plan.chapterSummaries && plan.chapterSummaries.length > 0 && (
                <div className={`${UI_CARD} p-4 space-y-2`}>
                  <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    Mapa por Capítulos ({plan.chapterSummaries.length})
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                    {plan.chapterSummaries.slice(0, 9).map((chSum) => (
                      <div
                        key={chSum.index}
                        className={`${UI_WELL} p-2.5 text-[11px] space-y-0.5`}
                      >
                        <div className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                          {chSum.title || `Bloco Narrativo ${chSum.index + 1}`}
                        </div>
                        <div className="text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                          {chSum.dominantEmotionLabel} · {chSum.environmentCue} ·{' '}
                          {chSum.characterCount} personagem(ns)
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <input
                  type="text"
                  value={sceneFilter}
                  onChange={(e) => setSceneFilter(e.target.value)}
                  placeholder="Filtrar por capítulo, emoção, personagem ou trecho..."
                  className={`${UI_INPUT_COMPACT} sm:max-w-sm`}
                />
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleAcceptAll}
                    className={UI_BTN_PRIMARY}
                  >
                    <Check className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>
                      {plan.acceptedAll ? 'Sugestões aceitas' : 'Aceitar todas as sugestões'}
                    </span>
                  </button>
                </div>
              </div>

              {editingSceneId && (
                <div className="bg-white dark:bg-[#12161f] border border-teal-700/60 dark:border-amber-400/60 rounded-xl p-5 space-y-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-50">
                      Editar Direção da Cena (texto original intocado)
                    </h3>
                    <button
                      type="button"
                      onClick={() => setEditingSceneId(null)}
                      className="text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                    >
                      Fechar
                    </button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Emoção principal
                      </label>
                      <select
                        value={editEmotionId}
                        onChange={(e) => setEditEmotionId(e.target.value)}
                        className={UI_INPUT_COMPACT}
                      >
                        {emotions.map((em) => (
                          <option key={em.id} value={em.id}>
                            {em.label} ({em.category})
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Estágio de suspense
                      </label>
                      <select
                        value={editSuspenseStage}
                        onChange={(e) => setEditSuspenseStage(e.target.value as SuspenseStage)}
                        className={UI_INPUT_COMPACT}
                      >
                        {Object.entries(SUSPENSE_LABELS).map(([k, lbl]) => (
                          <option key={k} value={k}>
                            {lbl}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Locutor / Personagem
                      </label>
                      <input
                        type="text"
                        value={editSpeaker}
                        onChange={(e) => setEditSpeaker(e.target.value)}
                        className={UI_INPUT_COMPACT}
                      />
                    </div>

                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Cadência ({editSpeedMultiplier.toFixed(2)}x)
                      </label>
                      <input
                        type="range"
                        min={0.8}
                        max={1.2}
                        step={0.05}
                        value={editSpeedMultiplier}
                        onChange={(e) => setEditSpeedMultiplier(Number(e.target.value))}
                        className="w-full mt-2 accent-teal-700 dark:accent-amber-400"
                      />
                    </div>

                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Pausa antes (ms)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={1600}
                        step={50}
                        value={editPauseBeforeMs}
                        onChange={(e) => setEditPauseBeforeMs(Number(e.target.value))}
                        className={`${UI_INPUT_COMPACT} font-mono tabular-nums`}
                      />
                    </div>

                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Pausa depois (ms)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={1800}
                        step={50}
                        value={editPauseAfterMs}
                        onChange={(e) => setEditPauseAfterMs(Number(e.target.value))}
                        className={`${UI_INPUT_COMPACT} font-mono tabular-nums`}
                      />
                    </div>

                    <div className="sm:col-span-2">
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Orientação vocal de cena (não lida em voz alta)
                      </label>
                      <input
                        type="text"
                        value={editDirectorCue}
                        onChange={(e) => setEditDirectorCue(e.target.value)}
                        className={UI_INPUT_COMPACT}
                      />
                    </div>
                  </div>

                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditingSceneId(null)}
                      className={UI_BTN_SECONDARY}
                    >
                      Cancelar
                    </button>
                    <button
                      type="button"
                      onClick={handleSaveSceneEdit}
                      disabled={savingScene}
                      className={UI_BTN_PRIMARY}
                    >
                      {savingScene ? 'Salvando...' : 'Salvar ajustes da cena'}
                    </button>
                  </div>
                </div>
              )}

              <div className={`${UI_CARD} divide-y divide-slate-100 dark:divide-slate-800`}>
                {filteredScenes.slice(0, 80).map((sc) => (
                  <div
                    key={sc.id}
                    className="p-4 flex flex-col sm:flex-row sm:items-start justify-between gap-4"
                  >
                    <div className="space-y-1.5 min-w-0">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                        <span className="font-mono tabular-nums font-semibold text-slate-500 dark:text-slate-400">
                          Cena {sc.sceneIndex + 1}
                        </span>
                        {sc.chapterTitle && (
                          <span className="text-slate-600 dark:text-slate-300 font-medium truncate max-w-[200px]">
                            {sc.chapterTitle}
                          </span>
                        )}
                        <span className="font-semibold text-teal-700 dark:text-amber-400">
                          {sc.emotionLabel}
                        </span>
                        <span className="text-slate-500 dark:text-slate-400">
                          {SUSPENSE_LABELS[sc.suspenseStage]}
                        </span>
                        <span className="text-slate-600 dark:text-slate-300">
                          Locutor: {sc.dominantSpeaker}
                        </span>
                      </div>

                      <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                        “{sc.excerpt}”
                      </p>

                      <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        Pausas: {sc.pauseBeforeMs}ms antes · {sc.pauseAfterMs}ms depois · Cadência{' '}
                        {sc.speedMultiplier.toFixed(2)}x · {sc.transitionNote}
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => openSceneEditor(sc)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg whitespace-nowrap shrink-0 self-start"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                      <span>Ajustar cena</span>
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {/* SECTION 3: PRE-GENERATION CHARACTER REVIEW & MULTI-VOICE CASTING */}
      {section === 'characters' && (
        <div className={`${UI_CARD} p-5 sm:p-6 space-y-5`}>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Revisão Prévia de Personagens e Vozes
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                Revise o papel, atribua qualquer voz instalada do motor e ajuste a cadência antes de
                gerar. Falas ambíguas permanecem com o Narrador sem inventar identidades.
              </p>
            </div>
            {plan && (
              <button
                type="button"
                onClick={handleSaveCharactersCast}
                disabled={savingCharacters}
                className={UI_BTN_PRIMARY}
              >
                <Save className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{savingCharacters ? 'Salvando elenco...' : 'Salvar elenco revisado'}</span>
              </button>
            )}
          </div>

          {!plan ? (
            <p className="text-xs text-slate-500 py-4">
              Analise o livro na aba &ldquo;Direção &amp; Motor&rdquo; para mapear os personagens automaticamente.
            </p>
          ) : (
            <div className="space-y-4">
              <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg">
                {draftCharacters.map((ch, idx) => (
                  <div
                    key={`${ch.name}_${idx}`}
                    className="p-4 grid grid-cols-1 lg:grid-cols-12 gap-3 items-end"
                  >
                    <div className="lg:col-span-3 space-y-1">
                      <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {ch.name}
                      </div>
                      <div className="text-[11px] font-mono tabular-nums text-slate-500">
                        {ch.dialogueCount} fala(s) · {ch.dominantEmotions.join(', ') || 'calmaria'}
                      </div>
                    </div>

                    <div className="lg:col-span-2">
                      <label className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                        Papel
                      </label>
                      <select
                        value={ch.role}
                        onChange={(e) => {
                          const role = e.target.value as CharacterActingProfile['role'];
                          setDraftCharacters((prev) =>
                            prev.map((item, i) => (i === idx ? { ...item, role } : item))
                          );
                        }}
                        className={UI_INPUT_COMPACT}
                      >
                        <option value="narrador">Narrador</option>
                        <option value="protagonista">Protagonista</option>
                        <option value="secundario">Secundário</option>
                        <option value="antagonista">Antagonista</option>
                        <option value="figurante">Figurante</option>
                      </select>
                    </div>

                    <div className="lg:col-span-3">
                      <label className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                        Voz atribuída ({currentProvider?.name})
                      </label>
                      <select
                        value={ch.assignedVoiceId}
                        onChange={(e) => {
                          const nextId = e.target.value;
                          const voiceObj = currentProvider?.voices.find((v) => v.id === nextId);
                          setDraftCharacters((prev) =>
                            prev.map((item, i) =>
                              i === idx
                                ? {
                                    ...item,
                                    assignedVoiceId: nextId,
                                    assignedVoiceName: voiceObj?.name || nextId,
                                  }
                                : item
                            )
                          );
                        }}
                        className={UI_INPUT_COMPACT}
                      >
                        {(currentProvider?.voices ?? []).map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.name} {v.installed === false ? '(Instalar modelo)' : ''}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="lg:col-span-1">
                      <label className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                        Cadência
                      </label>
                      <select
                        value={String(ch.baseSpeed || 1)}
                        onChange={(e) => {
                          const baseSpeed = Number(e.target.value);
                          setDraftCharacters((prev) =>
                            prev.map((item, i) => (i === idx ? { ...item, baseSpeed } : item))
                          );
                        }}
                        className={`${UI_INPUT_COMPACT} font-mono tabular-nums px-2`}
                      >
                        <option value="0.9">0.90x</option>
                        <option value="0.95">0.95x</option>
                        <option value="1">1.00x</option>
                        <option value="1.05">1.05x</option>
                        <option value="1.1">1.10x</option>
                      </select>
                    </div>

                    <div className="lg:col-span-3">
                      <label className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                        Notas de interpretação
                      </label>
                      <input
                        type="text"
                        value={ch.vocalNotes}
                        onChange={(e) => {
                          const vocalNotes = e.target.value;
                          setDraftCharacters((prev) =>
                            prev.map((item, i) => (i === idx ? { ...item, vocalNotes } : item))
                          );
                        }}
                        className={UI_INPUT_COMPACT}
                      />
                    </div>
                  </div>
                ))}
              </div>

              {/* Quick add missing character before generation */}
              <div className="flex flex-wrap items-center gap-2 pt-2">
                <input
                  type="text"
                  value={newCustomCharName}
                  onChange={(e) => setNewCustomCharName(e.target.value)}
                  placeholder="Adicionar personagem ausente (ex: Dra. Helena)"
                  className={`${UI_INPUT_COMPACT} flex-1 min-w-[220px]`}
                />
                <button
                  type="button"
                  disabled={!newCustomCharName.trim()}
                  onClick={() => {
                    const clean = newCustomCharName.trim();
                    if (!clean || draftCharacters.some((c) => c.name.toLowerCase() === clean.toLowerCase())) {
                      return;
                    }
                    const defaultVoice = currentProvider?.voices[0];
                    setDraftCharacters((prev) => [
                      ...prev,
                      {
                        name: clean,
                        role: 'secundario',
                        assignedVoiceId: defaultVoice?.id || voiceId,
                        assignedVoiceName: defaultVoice?.name || voiceId,
                        baseSpeed: 1.0,
                        intensityRange: [0.35, 0.9],
                        dialogueCount: 0,
                        dominantEmotions: ['calmaria'],
                        vocalNotes: 'Adicionado manualmente na revisão pré-geração.',
                      },
                    ]);
                    setNewCustomCharName('');
                  }}
                  className={UI_BTN_SECONDARY}
                >
                  <UserPlus className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Adicionar ao elenco</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* SECTION 4: PRONUNCIATION DICTIONARY */}
      {section === 'dictionary' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className={`lg:col-span-5 ${UI_CARD} p-5 space-y-4 h-fit`}>
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-50">
                Nova Regra de Pronúncia
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                A grafia original do livro permanece intocada; o ajuste fonético é aplicado apenas
                no instante de envio ao motor de fala.
              </p>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Termo original no livro
                </label>
                <input
                  type="text"
                  value={newTerm}
                  onChange={(e) => setNewTerm(e.target.value)}
                  placeholder="Ex: Cthulhu, R'lyeh, Kael'Thar"
                  className={UI_INPUT_COMPACT}
                />
              </div>

              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Pronúncia fonética para o motor
                </label>
                <input
                  type="text"
                  value={newPhonetic}
                  onChange={(e) => setNewPhonetic(e.target.value)}
                  placeholder="Ex: Ctu-lú, Rê-li-é, Caél-Tar"
                  className={UI_INPUT_COMPACT}
                />
              </div>

              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Categoria
                </label>
                <select
                  value={newCategory}
                  onChange={(e) =>
                    setNewCategory(e.target.value as PronunciationEntry['category'])
                  }
                  className={UI_INPUT_COMPACT}
                >
                  <option value="nome_proprio">Nome próprio</option>
                  <option value="lugar">Lugar / Topônimo</option>
                  <option value="mitologico">Mitológico / Fantástico</option>
                  <option value="estrangeiro">Termo estrangeiro</option>
                  <option value="tecnico">Termo técnico</option>
                  <option value="outro">Outro</option>
                </select>
              </div>

              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newCaseSensitive}
                  onChange={(e) => setNewCaseSensitive(e.target.checked)}
                />
                <span className="text-slate-700 dark:text-slate-300">
                  Diferenciar maiúsculas de minúsculas
                </span>
              </label>

              <button
                type="button"
                onClick={() => handleAddPronunciation()}
                disabled={savingDict || !newTerm.trim() || !newPhonetic.trim() || !selectedBookId}
                className={`${UI_BTN_PRIMARY} w-full`}
              >
                <Plus className="w-4 h-4" aria-hidden="true" />
                <span>Salvar pronúncia</span>
              </button>
            </div>
          </div>

          <div className="lg:col-span-7 space-y-5">
            {suggestedPronunciations.length > 0 && (
              <div className="bg-white dark:bg-[#12161f] border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3">
                <h3 className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                  Termos incomuns detectados na obra
                </h3>
                <div className="flex flex-wrap gap-2">
                  {suggestedPronunciations.map((sg) => (
                    <button
                      key={sg.term}
                      type="button"
                      onClick={() => {
                        setNewTerm(sg.term);
                        setNewCategory(sg.category);
                      }}
                      className="px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0e1219] hover:border-teal-700 dark:hover:border-amber-400 text-slate-800 dark:text-slate-200"
                    >
                      {sg.term} ({sg.occurrences}x)
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="bg-white dark:bg-[#12161f] border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-50">
                Dicionário Ativo do Livro ({pronunciations.length})
              </h3>
              {pronunciations.length === 0 ? (
                <p className="text-xs text-slate-500 py-4">
                  Nenhuma regra cadastrada para este livro ainda.
                </p>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg">
                  {pronunciations.map((entry) => (
                    <div
                      key={entry.id}
                      className="p-3 flex items-center justify-between gap-3 text-xs"
                    >
                      <div>
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          {entry.term}
                        </span>
                        <span className="mx-2 text-slate-400">→</span>
                        <span className="font-mono text-teal-700 dark:text-amber-400">
                          {entry.phoneticHint}
                        </span>
                        <span className="ml-2 text-[11px] text-slate-500">({entry.category})</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleDeletePronunciation(entry.id)}
                        className="p-1.5 text-slate-400 hover:text-red-600 rounded"
                        aria-label={`Remover regra ${entry.term}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* SECTION 5: ACTING SAMPLES COMPARATOR & NATURALNESS AUDIT */}
      {section === 'samples' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className={`lg:col-span-7 ${UI_CARD} p-5 sm:p-6 space-y-5`}>
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Comparador de Amostras de Atuação
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                Ouça o mesmo trecho em estilos diferentes usando exatamente o motor e a voz
                configurados ({currentProvider?.name} · {voiceId}).
              </p>
            </div>

            <textarea
              rows={4}
              value={sampleText}
              onChange={(e) => setSampleText(e.target.value)}
              className={UI_INPUT_COMPACT}
            />

            <div className="space-y-2">
              <span className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                Estilos para comparar lado a lado
              </span>
              <div className="flex flex-wrap gap-2">
                {SAMPLE_STYLE_LIST.map((st) => {
                  const checked = selectedSampleStyles.includes(st.id);
                  return (
                    <button
                      key={st.id}
                      type="button"
                      onClick={() =>
                        setSelectedSampleStyles((prev) =>
                          checked
                            ? prev.filter((x) => x !== st.id)
                            : [...prev, st.id].slice(0, 5)
                        )
                      }
                      className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                        checked
                          ? 'bg-teal-700 text-white border-teal-700 dark:bg-amber-500 dark:text-slate-950 dark:border-amber-500'
                          : 'bg-slate-50 dark:bg-[#0e1219] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      {st.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <button
              type="button"
              onClick={handleCompareSamples}
              disabled={comparingSamples || selectedSampleStyles.length === 0 || !sampleText.trim()}
              className={UI_BTN_PRIMARY}
            >
              {comparingSamples ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  <span>Sintetizando comparações reais...</span>
                </>
              ) : (
                <>
                  <Volume2 className="w-4 h-4" aria-hidden="true" />
                  <span>Gerar e comparar amostras</span>
                </>
              )}
            </button>

            {sampleResults.length > 0 && (
              <div className="space-y-3 pt-2">
                {sampleResults.map((item) => (
                  <div
                    key={item.styleId}
                    className={`${UI_WELL} p-4 space-y-2`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {item.label}
                      </span>
                      <span className="font-mono tabular-nums text-[11px] text-slate-500">
                        {item.durationSec.toFixed(2)}s · RMS {item.rmsLevel.toFixed(3)} ·{' '}
                        {Math.round(item.sampleRate / 1000)} kHz · {formatBytes(item.sizeBytes)}
                      </span>
                    </div>
                    <audio
                      controls
                      src={`data:${item.mimeType};base64,${item.audioBase64}`}
                      className="w-full h-9"
                    />
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      {item.appliedParamsSummary}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Right: Naturalness Audit Report */}
          <div className={`lg:col-span-5 ${UI_CARD} p-5 sm:p-6 space-y-4 h-fit`}>
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-50">
                Controle de Naturalidade
              </h3>
              {bookJobs.length > 0 && (
                <select
                  value={selectedJobId}
                  onChange={(e) => setSelectedJobId(e.target.value)}
                  className={`${UI_INPUT_COMPACT} w-auto`}
                >
                  {bookJobs.map((j) => (
                    <option key={j.id} value={j.id}>
                      Produção {j.id.slice(-6)} ({j.completedSegments}/{j.totalSegments})
                    </option>
                  ))}
                </select>
              )}
            </div>

            {naturalness ? (
              <div className="space-y-3 text-xs">
                <div className="grid grid-cols-2 gap-2.5 font-mono tabular-nums">
                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800">
                    <span className="block text-[10px] text-slate-500">Segmentos medidos</span>
                    <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {naturalness.segmentsAnalyzed}
                    </span>
                  </div>
                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800">
                    <span className="block text-[10px] text-slate-500">Variação de cadência</span>
                    <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {(naturalness.cadenceVarianceRatio * 100).toFixed(1)}%
                    </span>
                  </div>
                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800">
                    <span className="block text-[10px] text-slate-500">Salto máx. RMS</span>
                    <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {naturalness.maxRmsJumpRatio.toFixed(2)}x
                    </span>
                  </div>
                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800">
                    <span className="block text-[10px] text-slate-500">Pausas planejadas</span>
                    <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {naturalness.totalInsertedPauseSec.toFixed(1)}s
                    </span>
                  </div>
                </div>

                {(naturalness.fidelityCheck || plan?.fidelityCheck) && (
                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800 space-y-1 font-mono tabular-nums text-[11px]">
                    <div className="font-sans font-semibold text-slate-800 dark:text-slate-200">
                      Auditoria de Fidelidade Literária
                    </div>
                    {(() => {
                      const fc = naturalness.fidelityCheck ?? plan!.fidelityCheck!;
                      return (
                        <div className="text-slate-600 dark:text-slate-400">
                          {formatNumber(fc.originalWordCount)} palavras · Omissões:{' '}
                          <strong className="text-emerald-700 dark:text-emerald-400">
                            {fc.omissionsCount}
                          </strong>{' '}
                          · Repetições:{' '}
                          <strong className="text-emerald-700 dark:text-emerald-400">
                            {fc.repetitionsCount}
                          </strong>{' '}
                          · Correspondência {(fc.exactWordMatchRatio * 100).toFixed(1)}%
                        </div>
                      );
                    })()}
                  </div>
                )}

                {naturalness.issues.length === 0 ? (
                  <p className="text-emerald-700 dark:text-emerald-400 flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>Cadência, pausas e equilíbrio acústico dentro dos limites esperados.</span>
                  </p>
                ) : (
                  <div className="space-y-2">
                    {naturalness.issues.map((iss, idx) => (
                      <div
                        key={idx}
                        className={`p-3 rounded-lg border ${
                          iss.severity === 'warn'
                            ? 'bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-800/50 text-amber-900 dark:text-amber-200'
                            : 'bg-slate-50 dark:bg-[#0e1219] border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {iss.message}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <p className="text-xs text-slate-500">
                Analise um livro ou selecione uma produção para visualizar a auditoria de
                naturalidade.
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
