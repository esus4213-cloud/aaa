import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  GitCompare,
  Loader2,
  Play,
  RotateCcw,
  Save,
  Sliders,
  Sparkles,
} from 'lucide-react';
import { safeApiFetch } from '../lib/apiHelper';
import {
  PanelSkeleton,
  StatusBanner,
  UI_BTN_PRIMARY,
  UI_BTN_SECONDARY,
  UI_CARD,
  UI_INPUT,
  UI_WELL,
} from './ui';
import type {
  EmotionPreset,
  NarrationStyleSpec,
  NarratorProfileId,
  NarratorProfileSpec,
  PiperCapabilitiesAudit,
  PiperStudioConfig,
  PiperVoiceCalibrationResult,
  TtsVoiceOption,
} from '../types';

interface StudioSampleMetric {
  durationSec: number;
  wordsPerMinute: number;
  rmsLevel: number;
  peakDb: number;
  clipCount: number;
  stabilityScore: number;
}

interface StudioCompareItem {
  styleId: string;
  audioUrl: string;
  appliedSummary: string;
  metrics: StudioSampleMetric;
}

interface PiperStudioPanelProps {
  piperVoices: TtsVoiceOption[];
  piperConfigured: boolean;
}

export function PiperStudioPanel({ piperVoices, piperConfigured }: PiperStudioPanelProps) {
  const [loading, setLoading] = useState(true);
  const [config, setConfig] = useState<PiperStudioConfig | null>(null);
  const [capabilities, setCapabilities] = useState<PiperCapabilitiesAudit | null>(null);
  const [styles, setStyles] = useState<NarrationStyleSpec[]>([]);
  const [profiles, setProfiles] = useState<NarratorProfileSpec[]>([]);
  const [emotions, setEmotions] = useState<EmotionPreset[]>([]);
  const [calibrations, setCalibrations] = useState<PiperVoiceCalibrationResult[]>([]);
  const [activeCalibration, setActiveCalibration] = useState<PiperVoiceCalibrationResult | null>(null);

  const [sampleText, setSampleText] = useState(
    'Às 22h15 de 14/05/1928, o farol apagou. — Quem está aí? — perguntou Clara, hesitando diante da porta.'
  );
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [calibrating, setCalibrating] = useState(false);
  const [selectingCandidateId, setSelectingCandidateId] = useState<string | null>(null);
  const [savingPreset, setSavingPreset] = useState(false);
  const [presetName, setPresetName] = useState('');
  const [showPresetForm, setShowPresetForm] = useState(false);

  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [singleTestAudio, setSingleTestAudio] = useState<{
    audioUrl: string;
    appliedSummary: string;
    metrics: StudioSampleMetric;
  } | null>(null);
  const [compareSamples, setCompareSamples] = useState<StudioCompareItem[]>([]);

  const blobUrlsRef = useRef<string[]>([]);

  const registerBlobFromBase64 = useCallback((b64: string, mime = 'audio/wav') => {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    blobUrlsRef.current.push(url);
    return url;
  }, []);

  const revokeUrls = useCallback((urls: string[]) => {
    if (urls.length === 0) return;
    const set = new Set(urls);
    for (const u of urls) {
      URL.revokeObjectURL(u);
    }
    blobUrlsRef.current = blobUrlsRef.current.filter((u) => !set.has(u));
  }, []);

  useEffect(() => {
    return () => {
      for (const u of blobUrlsRef.current) URL.revokeObjectURL(u);
      blobUrlsRef.current = [];
    };
  }, []);

  const loadStudio = useCallback(async () => {
    setLoading(true);
    const res = await safeApiFetch<{
      config: PiperStudioConfig;
      capabilities: PiperCapabilitiesAudit;
      calibrations: PiperVoiceCalibrationResult[];
      styles: NarrationStyleSpec[];
      narratorProfiles: NarratorProfileSpec[];
      emotions?: EmotionPreset[];
    }>('/api/providers/piper-local-tts/studio');
    if (res.ok && res.data) {
      setConfig(res.data.config);
      setCapabilities(res.data.capabilities);
      setStyles(res.data.styles || []);
      setProfiles(res.data.narratorProfiles || []);
      setEmotions(res.data.emotions || []);
      setCalibrations(res.data.calibrations || []);
      setShowAdvanced(Boolean(res.data.config.advancedMode));
      const matchingCal = (res.data.calibrations || []).find(
        (c) => c.voiceId === res.data?.config.defaultVoiceId
      );
      if (matchingCal) setActiveCalibration(matchingCal);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadStudio();
  }, [loadStudio]);

  const handleSaveStudio = async (nextConfig?: PiperStudioConfig) => {
    const target = nextConfig ?? config;
    if (!target) return;
    setSaving(true);
    setErrorMsg(null);
    setNotice(null);
    const res = await safeApiFetch<{ ok: boolean; config: PiperStudioConfig }>(
      '/api/providers/piper-local-tts/studio',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(target),
      }
    );
    setSaving(false);
    if (!res.ok || !res.data?.config) {
      setErrorMsg(res.errorText || 'Não foi possível salvar os ajustes do Estúdio Piper.');
      return;
    }
    setConfig(res.data.config);
    setNotice('Ajustes padrão do Estúdio Piper salvos e aplicados às próximas narrações.');
  };

  const handleResetDefaults = async () => {
    setSaving(true);
    setErrorMsg(null);
    setNotice(null);
    const res = await safeApiFetch<{ ok: boolean; config: PiperStudioConfig }>(
      '/api/providers/piper-local-tts/studio/reset',
      { method: 'POST' }
    );
    setSaving(false);
    if (!res.ok || !res.data?.config) {
      setErrorMsg(res.errorText || 'Falha ao restaurar padrões do Estúdio.');
      return;
    }
    setConfig(res.data.config);
    setShowAdvanced(false);
    setNotice('Configurações padrão recomendadas do Piper restauradas.');
  };

  const handleTestVoice = async () => {
    if (!config) return;
    setTesting(true);
    setErrorMsg(null);
    const res = await safeApiFetch<{
      ok: boolean;
      audioBase64: string;
      mimeType: string;
      metrics: StudioSampleMetric;
      appliedSummary: string;
    }>('/api/providers/piper-local-tts/studio/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        voiceId: config.defaultVoiceId,
        sampleText,
        configOverride: config,
      }),
    });
    setTesting(false);
    if (!res.ok || !res.data?.audioBase64) {
      setErrorMsg(res.errorText || 'Falha ao sintetizar amostra de teste do Estúdio.');
      return;
    }
    const nextUrl = registerBlobFromBase64(res.data.audioBase64, res.data.mimeType || 'audio/wav');
    setSingleTestAudio((prev) => {
      if (prev?.audioUrl) revokeUrls([prev.audioUrl]);
      return {
        audioUrl: nextUrl,
        appliedSummary: res.data!.appliedSummary,
        metrics: res.data!.metrics,
      };
    });
  };

  const handleCompareSamples = async () => {
    if (!config) return;
    setComparing(true);
    setErrorMsg(null);
    const res = await safeApiFetch<{
      ok: boolean;
      samples: Array<{
        styleId: string;
        audioBase64: string;
        mimeType: string;
        appliedSummary: string;
        metrics: StudioSampleMetric;
      }>;
    }>('/api/providers/piper-local-tts/studio/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        voiceId: config.defaultVoiceId,
        sampleText,
        configOverride: config,
        compareStyles: ['natural', 'literario', 'cinematografico', 'dramatico', 'suspense'],
      }),
    });
    setComparing(false);
    if (!res.ok || !res.data?.samples) {
      setErrorMsg(res.errorText || 'Falha ao gerar amostras comparativas.');
      return;
    }
    const nextSamples = res.data.samples.map((s) => ({
      styleId: s.styleId,
      audioUrl: registerBlobFromBase64(s.audioBase64, s.mimeType || 'audio/wav'),
      appliedSummary: s.appliedSummary,
      metrics: s.metrics,
    }));
    setCompareSamples((prev) => {
      revokeUrls(prev.map((item) => item.audioUrl));
      return nextSamples;
    });
  };

  const handleRunCalibration = async () => {
    if (!config) return;
    setCalibrating(true);
    setErrorMsg(null);
    setNotice(null);
    const res = await safeApiFetch<{
      ok: boolean;
      calibration: PiperVoiceCalibrationResult;
    }>('/api/providers/piper-local-tts/calibrate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        voiceId: config.defaultVoiceId,
        sampleText,
      }),
    });
    setCalibrating(false);
    if (!res.ok || !res.data?.calibration) {
      setErrorMsg(res.errorText || 'Falha ao executar calibração automática da voz.');
      return;
    }
    setActiveCalibration(res.data.calibration);
    setCalibrations((prev) => [
      res.data!.calibration,
      ...prev.filter((c) => c.voiceId !== res.data!.calibration.voiceId),
    ]);
    setNotice(res.data.calibration.recommendationNote);
  };

  const handleSelectCalibratedCandidate = async (candidateId: string) => {
    if (!config || !activeCalibration) return;
    setSelectingCandidateId(candidateId);
    const res = await safeApiFetch<{
      ok: boolean;
      calibration: PiperVoiceCalibrationResult;
      studioConfig: PiperStudioConfig;
    }>(`/api/providers/piper-local-tts/calibrations/${activeCalibration.voiceId}/select`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidateId }),
    });
    setSelectingCandidateId(null);
    if (res.ok && res.data) {
      setActiveCalibration(res.data.calibration);
      setConfig(res.data.studioConfig);
      setNotice(res.data.calibration.recommendationNote);
    }
  };

  const handleSaveAsPreset = async () => {
    if (!config || !presetName.trim()) return;
    setSavingPreset(true);
    const styleSpec = styles.find((s) => s.id === config.specialProfileId);
    const res = await safeApiFetch('/api/direction/presets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: presetName.trim(),
        description: `Preset Piper 2.0 (${config.narratorProfile}, ${config.speed.toFixed(2)}x, pausas ${Math.round(config.pauseIntensity * 100)}%)`,
        settings: {
          actingMode: config.autoEmotionalDirection ? 'auto_inteligente' : 'natural',
          userMode: config.advancedMode ? 'personalizado' : 'automatico',
          narrationStyleId: config.specialProfileId,
          emotionalProfileId: config.emotionalProfileId ?? 'auto',
          intensity:
            config.naturalness >= 0.72
              ? 'expressiva'
              : config.naturalness >= 0.38
                ? 'moderada'
                : 'suave',
          pacing: styleSpec?.pacing || 'natural',
          narratorProfile: config.narratorProfile,
          resources: {
            interpretativePauses: config.pauseIntensity > 0.45,
            contextualBreathing: false,
            whispers: false,
            pacingVariation: config.autoNarrativeMovement,
            emotionalTransitions: config.autoEmotionalDirection,
          },
          fidelity: {
            preserveFullText: true,
            noAddedDialogue: true,
            noInventedEffects: true,
            consistentCharacters: true,
          },
          pauseIntensity: config.pauseIntensity,
          naturalness: config.naturalness,
          autoEmotionalDirection: config.autoEmotionalDirection,
          autoNarrativeMovement: config.autoNarrativeMovement,
          piperAdvancedParams: config.advancedParams,
        },
      }),
    });
    setSavingPreset(false);
    if (res.ok) {
      setNotice(`Preset "${presetName.trim()}" salvo na biblioteca de direção.`);
      setPresetName('');
      setShowPresetForm(false);
    } else {
      setErrorMsg(res.errorText || 'Não foi possível salvar o preset.');
    }
  };

  if (loading || !config) {
    return <PanelSkeleton lines={4} />;
  }

  const installedPiperVoices = piperVoices.filter((v) => v.installed !== false);
  const voiceChoices = installedPiperVoices.length > 0 ? installedPiperVoices : piperVoices;

  return (
    <section className={`${UI_CARD} p-5 sm:p-6 space-y-6`}>
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-slate-900 dark:text-slate-100">
            <Sliders className="w-5 h-5 text-teal-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
            <h2 className="text-lg font-semibold">Estúdio de Controle do Piper (TTS 2.0)</h2>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Piper Literary Performance Engine local e 100% offline: 14 estados narrativos, 18 emoções
            contextuais, normalização reversível e nivelamento acústico.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleResetDefaults()}
            className={UI_BTN_SECONDARY}
          >
            <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Restaurar padrão</span>
          </button>

          <button
            type="button"
            onClick={() => setShowPresetForm((v) => !v)}
            className={UI_BTN_SECONDARY}
          >
            <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Salvar como preset</span>
          </button>

          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSaveStudio()}
            className={UI_BTN_PRIMARY}
          >
            <Save className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{saving ? 'Salvando...' : 'Salvar ajustes'}</span>
          </button>
        </div>
      </div>

      {showPresetForm && (
        <div className={`${UI_WELL} flex flex-col sm:flex-row items-stretch sm:items-center gap-2 p-3`}>
          <input
            type="text"
            value={presetName}
            onChange={(e) => setPresetName(e.target.value)}
            placeholder="Nome do preset (ex.: Suspense Noturno Calibrado)"
            className={`${UI_INPUT} flex-1`}
          />
          <button
            type="button"
            disabled={savingPreset || !presetName.trim()}
            onClick={() => void handleSaveAsPreset()}
            className={UI_BTN_PRIMARY}
          >
            {savingPreset ? 'Salvando...' : 'Confirmar preset'}
          </button>
        </div>
      )}

      {errorMsg && (
        <StatusBanner
          variant="error"
          message={errorMsg}
          onDismiss={() => setErrorMsg(null)}
        />
      )}

      {notice && (
        <StatusBanner
          variant="success"
          message={notice}
          onDismiss={() => setNotice(null)}
        />
      )}

      {/* Simple Mode Controls */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="space-y-1.5">
          <label
            htmlFor="studio-piper-voice"
            className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
          >
            Voz principal do Piper
          </label>
          <select
            id="studio-piper-voice"
            value={config.defaultVoiceId}
            onChange={(e) => {
              const nextVoice = e.target.value;
              setConfig({ ...config, defaultVoiceId: nextVoice });
              const found = calibrations.find((c) => c.voiceId === nextVoice) ?? null;
              setActiveCalibration(found);
            }}
            className={UI_INPUT}
          >
            {voiceChoices.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name} {v.installed === false ? '(instalar antes)' : ''}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="studio-piper-personality"
            className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
          >
            Personalidade do narrador
          </label>
          <select
            id="studio-piper-personality"
            value={config.narratorProfile}
            onChange={(e) =>
              setConfig({ ...config, narratorProfile: e.target.value as NarratorProfileId })
            }
            className={UI_INPUT}
          >
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="studio-piper-style"
            className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
          >
            Estilo de narração
          </label>
          <select
            id="studio-piper-style"
            value={config.specialProfileId}
            onChange={(e) =>
              setConfig({
                ...config,
                specialProfileId: e.target.value as PiperStudioConfig['specialProfileId'],
              })
            }
            className={UI_INPUT}
          >
            {styles.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="studio-piper-emotion"
            className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
          >
            Perfil emocional
          </label>
          <select
            id="studio-piper-emotion"
            value={config.emotionalProfileId ?? 'auto'}
            onChange={(e) =>
              setConfig({
                ...config,
                emotionalProfileId: e.target.value,
              })
            }
            className={UI_INPUT}
          >
            <option value="auto">Automático pelo contexto (recomendado)</option>
            {emotions.map((emo) => (
              <option key={emo.id} value={emo.id}>
                {emo.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Toggles + Intuitive Sliders */}
      <div className={`${UI_WELL} grid grid-cols-1 md:grid-cols-2 gap-4 p-4`}>
        <label className="flex items-start gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={config.autoEmotionalDirection}
            onChange={(e) => setConfig({ ...config, autoEmotionalDirection: e.target.checked })}
            className="mt-0.5 h-4 w-4 rounded border-slate-300 dark:border-slate-600 text-teal-700 dark:text-amber-500"
          />
          <div className="text-xs space-y-0.5">
            <span className="font-semibold text-slate-900 dark:text-slate-100 block">
              Direção emocional automática (18 emoções)
            </span>
            <span className="text-slate-500 dark:text-slate-400 block">
              Detecta alegria, tristeza, medo, raiva, curiosidade, ironia, desespero, esperança e
              outras emoções pelo contexto das frases.
            </span>
          </div>
        </label>

        <label className="flex items-start gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={config.autoNarrativeMovement}
            onChange={(e) => setConfig({ ...config, autoNarrativeMovement: e.target.checked })}
            className="mt-0.5 h-4 w-4 rounded border-slate-300 dark:border-slate-600 text-teal-700 dark:text-amber-500"
          />
          <div className="text-xs space-y-0.5">
            <span className="font-semibold text-slate-900 dark:text-slate-100 block">
              Movimento narrativo automático (14 estados de cena)
            </span>
            <span className="text-slate-500 dark:text-slate-400 block">
              Constrói curvas graduais entre introdução, diálogos, descoberta, suspense, ação,
              revelação, clímax e desfecho.
            </span>
          </div>
        </label>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        <div className="space-y-1.5">
          <div className="flex justify-between text-xs">
            <span className="font-semibold text-slate-700 dark:text-slate-300">Velocidade</span>
            <span className="font-mono tabular-nums text-slate-600 dark:text-slate-400">
              {config.speed.toFixed(2)}x
            </span>
          </div>
          <input
            type="range"
            min={0.75}
            max={1.25}
            step={0.01}
            value={config.speed}
            onChange={(e) => setConfig({ ...config, speed: Number(e.target.value) })}
            className="w-full accent-teal-700 dark:accent-amber-400"
          />
        </div>

        <div className="space-y-1.5">
          <div className="flex justify-between text-xs">
            <span className="font-semibold text-slate-700 dark:text-slate-300">
              Intensidade de pausas
            </span>
            <span className="font-mono tabular-nums text-slate-600 dark:text-slate-400">
              {Math.round(config.pauseIntensity * 100)}%
            </span>
          </div>
          <input
            type="range"
            min={0.5}
            max={1.8}
            step={0.05}
            value={config.pauseIntensity}
            onChange={(e) => setConfig({ ...config, pauseIntensity: Number(e.target.value) })}
            className="w-full accent-teal-700 dark:accent-amber-400"
          />
        </div>

        <div className="space-y-1.5">
          <div className="flex justify-between text-xs">
            <span className="font-semibold text-slate-700 dark:text-slate-300">Naturalidade</span>
            <span className="font-mono tabular-nums text-slate-600 dark:text-slate-400">
              {Math.round(config.naturalness * 100)}%
            </span>
          </div>
          <input
            type="range"
            min={0.0}
            max={1.0}
            step={0.02}
            value={config.naturalness}
            onChange={(e) => setConfig({ ...config, naturalness: Number(e.target.value) })}
            className="w-full accent-teal-700 dark:accent-amber-400"
          />
        </div>
      </div>

      {/* Expandable Advanced Mode */}
      <div className="border border-slate-200 dark:border-slate-800 rounded-lg">
        <button
          type="button"
          onClick={() => {
            const next = !showAdvanced;
            setShowAdvanced(next);
            setConfig({ ...config, advancedMode: next });
          }}
          className="w-full flex items-center justify-between px-4 py-3 text-xs font-semibold text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#0e1219] rounded-lg"
        >
          <span>Modo Avançado (parâmetros acústicos reais do Piper & FFmpeg)</span>
          {showAdvanced ? (
            <ChevronDown className="w-4 h-4 text-slate-500" aria-hidden="true" />
          ) : (
            <ChevronRight className="w-4 h-4 text-slate-500" aria-hidden="true" />
          )}
        </button>

        {showAdvanced && (
          <div className="px-4 pb-4 pt-2 border-t border-slate-200 dark:border-slate-800 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
              <div className="space-y-1">
                <label className="block font-medium text-slate-600 dark:text-slate-400">
                  Deslocamento --length_scale ({config.advancedParams.lengthScaleOffset.toFixed(2)})
                </label>
                <input
                  type="range"
                  min={-0.12}
                  max={0.14}
                  step={0.01}
                  value={config.advancedParams.lengthScaleOffset}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      advancedParams: {
                        ...config.advancedParams,
                        lengthScaleOffset: Number(e.target.value),
                      },
                    })
                  }
                  className="w-full accent-teal-700 dark:accent-amber-400"
                />
              </div>

              <div className="space-y-1">
                <label className="block font-medium text-slate-600 dark:text-slate-400">
                  Base --noise_scale ({config.advancedParams.noiseScale.toFixed(2)})
                </label>
                <input
                  type="range"
                  min={0.45}
                  max={0.85}
                  step={0.01}
                  value={config.advancedParams.noiseScale}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      advancedParams: {
                        ...config.advancedParams,
                        noiseScale: Number(e.target.value),
                      },
                    })
                  }
                  className="w-full accent-teal-700 dark:accent-amber-400"
                />
              </div>

              <div className="space-y-1">
                <label className="block font-medium text-slate-600 dark:text-slate-400">
                  Base --noise_w ({config.advancedParams.noiseW.toFixed(2)})
                </label>
                <input
                  type="range"
                  min={0.55}
                  max={0.95}
                  step={0.01}
                  value={config.advancedParams.noiseW}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      advancedParams: {
                        ...config.advancedParams,
                        noiseW: Number(e.target.value),
                      },
                    })
                  }
                  className="w-full accent-teal-700 dark:accent-amber-400"
                />
              </div>

              <div className="space-y-1">
                <label className="block font-medium text-slate-600 dark:text-slate-400">
                  --sentence_silence ({config.advancedParams.sentenceSilenceSec.toFixed(2)}s)
                </label>
                <input
                  type="range"
                  min={0.15}
                  max={0.65}
                  step={0.01}
                  value={config.advancedParams.sentenceSilenceSec}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      advancedParams: {
                        ...config.advancedParams,
                        sentenceSilenceSec: Number(e.target.value),
                      },
                    })
                  }
                  className="w-full accent-teal-700 dark:accent-amber-400"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs pt-1">
              <label className="flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={config.advancedParams.enableLimiter}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      advancedParams: {
                        ...config.advancedParams,
                        enableLimiter: e.target.checked,
                      },
                    })
                  }
                  className="h-4 w-4 rounded border-slate-300 dark:border-slate-600 text-teal-700 dark:text-amber-500"
                />
                <span>Ativar proteção contra picos/clipping (alimiter FFmpeg) + fade suave</span>
              </label>

              <label className="flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={config.advancedParams.normalizeNumbersAndDates}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      advancedParams: {
                        ...config.advancedParams,
                        normalizeNumbersAndDates: e.target.checked,
                      },
                    })
                  }
                  className="h-4 w-4 rounded border-slate-300 dark:border-slate-600 text-teal-700 dark:text-amber-500"
                />
                <span>Normalizar números, datas e abreviações apenas na fala (texto original preservado)</span>
              </label>
            </div>
          </div>
        )}
      </div>

      {/* Testing, Comparison & Calibration */}
      <div className="space-y-4 pt-1 border-t border-slate-200 dark:border-slate-800">
        <div className="space-y-1.5">
          <label
            htmlFor="studio-sample-text"
            className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
          >
            Trecho de audição e calibração real
          </label>
          <textarea
            id="studio-sample-text"
            rows={2}
            value={sampleText}
            onChange={(e) => setSampleText(e.target.value)}
            className={UI_INPUT}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            disabled={!piperConfigured || testing}
            onClick={() => void handleTestVoice()}
            className={UI_BTN_SECONDARY}
          >
            {testing ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Play className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{testing ? 'Gerando teste...' : 'Testar voz com estes ajustes'}</span>
          </button>

          <button
            type="button"
            disabled={!piperConfigured || comparing}
            onClick={() => void handleCompareSamples()}
            className={UI_BTN_SECONDARY}
          >
            {comparing ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <GitCompare className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{comparing ? 'Comparando...' : 'Comparar amostras (5 estilos)'}</span>
          </button>

          <button
            type="button"
            disabled={!piperConfigured || calibrating}
            onClick={() => void handleRunCalibration()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs sm:text-sm font-semibold text-teal-800 dark:text-amber-300 bg-teal-50 dark:bg-amber-500/15 hover:bg-teal-100 dark:hover:bg-amber-500/25 rounded-lg border border-teal-200 dark:border-amber-500/30 whitespace-nowrap shrink-0 disabled:opacity-50 min-h-[40px] transition-colors"
          >
            {calibrating ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Sliders className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{calibrating ? 'Calibrando voz...' : 'Executar calibração automática'}</span>
          </button>
        </div>

        {singleTestAudio && (
          <div className={`${UI_WELL} p-3.5 space-y-2`}>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300">
              <span>{singleTestAudio.appliedSummary}</span>
              <span>
                {singleTestAudio.metrics.durationSec.toFixed(2)}s ·{' '}
                {singleTestAudio.metrics.wordsPerMinute} ppm · Pico{' '}
                {singleTestAudio.metrics.peakDb.toFixed(1)} dBFS · Cortes:{' '}
                {singleTestAudio.metrics.clipCount}
              </span>
            </div>
            <audio controls src={singleTestAudio.audioUrl} className="w-full h-9" />
          </div>
        )}

        {compareSamples.length > 0 && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {compareSamples.map((item) => (
              <div
                key={item.styleId}
                className={`${UI_WELL} p-3.5 space-y-2`}
              >
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-900 dark:text-slate-100 capitalize">
                    {item.styleId.replace('_', ' ')}
                  </span>
                  <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    {item.metrics.durationSec.toFixed(2)}s · {item.metrics.wordsPerMinute} ppm
                  </span>
                </div>
                <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">
                  {item.appliedSummary}
                </p>
                <audio controls src={item.audioUrl} className="w-full h-9" />
              </div>
            ))}
          </div>
        )}

        {activeCalibration && (
          <div className={`${UI_WELL} space-y-2.5 p-4`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                Resultados da calibração automática ({activeCalibration.voiceId})
              </h3>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                {activeCalibration.recommendationNote}
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs font-mono tabular-nums">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                    <th className="py-1.5 pr-3 font-sans">Perfil</th>
                    <th className="py-1.5 pr-3">Escala</th>
                    <th className="py-1.5 pr-3">PPM</th>
                    <th className="py-1.5 pr-3">Pico dBFS</th>
                    <th className="py-1.5 pr-3">Cortes</th>
                    <th className="py-1.5 pr-3">Score</th>
                    <th className="py-1.5 text-right font-sans">Ação</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {activeCalibration.candidates.map((cand) => {
                    const isSelected = cand.candidateId === activeCalibration.selectedCandidateId;
                    return (
                      <tr key={cand.candidateId} className="text-slate-700 dark:text-slate-300">
                        <td className="py-2 pr-3 font-sans font-medium text-slate-900 dark:text-slate-100">
                          {cand.label}
                        </td>
                        <td className="py-2 pr-3">{cand.lengthScale.toFixed(2)}</td>
                        <td className="py-2 pr-3">{cand.wordsPerMinute}</td>
                        <td className="py-2 pr-3">{cand.peakDb.toFixed(1)}</td>
                        <td className="py-2 pr-3">{cand.clipCount}</td>
                        <td className="py-2 pr-3 font-semibold">{cand.stabilityScore}/100</td>
                        <td className="py-2 text-right font-sans">
                          <button
                            type="button"
                            disabled={selectingCandidateId === cand.candidateId}
                            onClick={() => void handleSelectCalibratedCandidate(cand.candidateId)}
                            className={`px-2.5 py-1 rounded text-[11px] font-semibold whitespace-nowrap shrink-0 ${
                              isSelected
                                ? 'bg-teal-700 dark:bg-amber-500 text-white dark:text-slate-950'
                                : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700'
                            }`}
                          >
                            {isSelected ? 'Ativo' : 'Aplicar'}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Honest Piper Binary & Technical Limits Audit */}
      {capabilities && (
        <div className="pt-3 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 space-y-1.5">
          <p>
            <strong className="text-slate-700 dark:text-slate-200">
              Capacidades reais auditadas (Piper {capabilities.engineVersion || 'local'}):
            </strong>{' '}
            <span className="font-mono">{capabilities.supportedCliFlags.join(' ')}</span>
          </p>
          <p>
            <strong className="text-slate-700 dark:text-slate-200">Limites técnicos honestos:</strong>{' '}
            {capabilities.unsupportedFeatures.join(' · ')}
          </p>
        </div>
      )}
    </section>
  );
}
