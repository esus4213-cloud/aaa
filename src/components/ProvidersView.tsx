import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  Loader2,
  Play,
  RefreshCw,
  ShieldCheck,
  Volume2,
} from 'lucide-react';
import { safeApiFetch } from '../lib/apiHelper';
import { formatBytes } from '../lib/format';
import type {
  PiperDiagnosticsSnapshot,
  ProviderManagerConfig,
  TtsProviderInfo,
} from '../types';
import { PiperStudioPanel } from './PiperStudioPanel';
import {
  PageHeader,
  StatusBanner,
  UI_BTN_PRIMARY,
  UI_BTN_SECONDARY,
  UI_CARD,
  UI_INPUT,
  UI_WELL,
} from './ui';

interface ProvidersViewProps {
  providers: TtsProviderInfo[];
  providerManager: ProviderManagerConfig | null;
  loading: boolean;
  onRefresh: () => void;
  onToggleFallbackAuth: (providerId: string, authorized: boolean) => Promise<void>;
  onProvidersUpdated: (
    providers: TtsProviderInfo[],
    manager?: ProviderManagerConfig
  ) => void;
}

export function ProvidersView({
  providers,
  providerManager,
  loading,
  onRefresh,
  onToggleFallbackAuth,
  onProvidersUpdated,
}: ProvidersViewProps) {
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [installingVoiceId, setInstallingVoiceId] = useState<string | null>(null);
  const [provisioningEngine, setProvisioningEngine] = useState(false);
  const [clearingCooldownId, setClearingCooldownId] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [piperDiag, setPiperDiag] = useState<PiperDiagnosticsSnapshot | null>(null);
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [voiceTestResult, setVoiceTestResult] = useState<{
    key: string;
    audioUrl: string;
    meta: string;
  } | null>(null);

  const [primaryDraft, setPrimaryDraft] = useState(
    providerManager?.primaryProviderId || 'piper-local-tts'
  );
  const [alternativeDraft, setAlternativeDraft] = useState(
    providerManager?.alternativeProviderId ?? ''
  );
  const [allowVoiceChangeEmptyDraft, setAllowVoiceChangeEmptyDraft] = useState(
    providerManager?.allowVoiceChangeWhenEmpty ?? true
  );
  const [savingManager, setSavingManager] = useState(false);
  const [managerNotice, setManagerNotice] = useState<string | null>(null);

  const loadPiperDiagnostics = useCallback(async () => {
    const res = await safeApiFetch<{ piper?: PiperDiagnosticsSnapshot }>(
      '/api/system/diagnostics'
    );
    if (res.ok && res.data?.piper) {
      setPiperDiag(res.data.piper);
    }
  }, []);

  useEffect(() => {
    void loadPiperDiagnostics();
  }, [loadPiperDiagnostics]);

  useEffect(() => {
    if (providerManager) {
      setPrimaryDraft(providerManager.primaryProviderId);
      setAlternativeDraft(providerManager.alternativeProviderId ?? '');
      setAllowVoiceChangeEmptyDraft(providerManager.allowVoiceChangeWhenEmpty);
    }
  }, [providerManager]);

  const handleToggle = async (provider: TtsProviderInfo) => {
    setAuthError(null);
    setUpdatingId(provider.id);
    try {
      await onToggleFallbackAuth(provider.id, !provider.authorizedForFallback);
    } catch (err) {
      setAuthError((err as Error).message);
    } finally {
      setUpdatingId(null);
    }
  };

  const handleInstallPiperVoice = async (voiceId: string) => {
    setAuthError(null);
    setInstallingVoiceId(voiceId);
    try {
      const res = await safeApiFetch<{
        providers?: TtsProviderInfo[];
        manager?: ProviderManagerConfig;
      }>(`/api/providers/piper-local-tts/voices/${voiceId}/install`, {
        method: 'POST',
      });
      if (!res.ok || !res.data) {
        throw new Error(res.errorText || 'Falha ao baixar modelo de voz Piper.');
      }
      if (res.data.providers) {
        onProvidersUpdated(res.data.providers, res.data.manager);
      }
      await loadPiperDiagnostics();
    } catch (err) {
      setAuthError((err as Error).message);
    } finally {
      setInstallingVoiceId(null);
    }
  };

  const handleProvisionPiperEngine = async () => {
    setAuthError(null);
    setManagerNotice(null);
    setProvisioningEngine(true);
    try {
      const res = await safeApiFetch<{
        ok: boolean;
        piper?: PiperDiagnosticsSnapshot;
        providers?: TtsProviderInfo[];
        manager?: ProviderManagerConfig;
      }>('/api/providers/piper-local-tts/install-engine', { method: 'POST' });
      if (!res.ok || !res.data?.ok) {
        throw new Error(res.errorText || 'Falha ao provisionar motor local Piper.');
      }
      if (res.data.piper) setPiperDiag(res.data.piper);
      if (res.data.providers) onProvidersUpdated(res.data.providers, res.data.manager);
      setManagerNotice('Motor Piper local e modelo PT-BR verificados e ativos no servidor.');
    } catch (err) {
      setAuthError((err as Error).message);
    } finally {
      setProvisioningEngine(false);
    }
  };

  const handleTestVoice = async (targetProviderId: string, voiceId: string) => {
    const key = `${targetProviderId}:${voiceId}`;
    setAuthError(null);
    setTestingKey(key);
    try {
      const res = await safeApiFetch<{
        ok: boolean;
        audioBase64?: string;
        mimeType?: string;
        durationSec?: number;
        sampleRate?: number;
        sizeBytes?: number;
        piper?: PiperDiagnosticsSnapshot;
      }>(`/api/providers/${targetProviderId}/test-synthesis`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          voiceId,
          text: 'Voz de Epona. Demonstração real do motor de síntese de audiolivros.',
        }),
      });
      if (res.data?.piper) setPiperDiag(res.data.piper);
      if (!res.ok || !res.data?.audioBase64) {
        throw new Error(res.errorText || 'Falha ao testar voz neste motor.');
      }
      setVoiceTestResult({
        key,
        audioUrl: `data:${res.data.mimeType || 'audio/wav'};base64,${res.data.audioBase64}`,
        meta: `${res.data.durationSec?.toFixed(2) ?? '—'}s · ${Math.round((res.data.sampleRate || 22050) / 1000)} kHz · ${formatBytes(res.data.sizeBytes)}`,
      });
    } catch (err) {
      setAuthError((err as Error).message);
    } finally {
      setTestingKey(null);
    }
  };

  const handleSaveManager = async () => {
    setAuthError(null);
    setManagerNotice(null);
    setSavingManager(true);
    try {
      const res = await safeApiFetch<{
        providers?: TtsProviderInfo[];
        manager?: ProviderManagerConfig;
      }>('/api/providers/manager', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          primaryProviderId: primaryDraft,
          alternativeProviderId: alternativeDraft || null,
          allowVoiceChangeWhenEmpty: allowVoiceChangeEmptyDraft,
        }),
      });
      if (!res.ok || !res.data) {
        throw new Error(res.errorText || 'Não foi possível salvar a configuração do gerenciador.');
      }
      onProvidersUpdated(res.data.providers || providers, res.data.manager);
      setManagerNotice('Política de provedor principal, alternativo e motor local atualizada.');
    } catch (err) {
      setAuthError((err as Error).message);
    } finally {
      setSavingManager(false);
    }
  };

  const handleClearCooldown = async (providerId: string) => {
    setAuthError(null);
    setClearingCooldownId(providerId);
    try {
      const res = await safeApiFetch<{
        providers?: TtsProviderInfo[];
        manager?: ProviderManagerConfig;
      }>(`/api/providers/${providerId}/clear-cooldown`, {
        method: 'POST',
      });
      if (!res.ok || !res.data) {
        throw new Error(res.errorText || 'Não foi possível limpar o estado de espera de cota.');
      }
      onProvidersUpdated(res.data.providers || providers, res.data.manager);
    } catch (err) {
      setAuthError((err as Error).message);
    } finally {
      setClearingCooldownId(null);
    }
  };

  const localEngine = providers.find((p) => p.id === 'piper-local-tts');
  const freeEligibleAlternatives = providers.filter(
    (p) =>
      p.id !== primaryDraft &&
      p.configured &&
      p.costTier === 'free_or_low_cost' &&
      p.isFreeFallbackEligible
  );

  return (
    <div className="space-y-6 sm:space-y-8">
      <PageHeader
        eyebrow="Motores & Vozes"
        title="Vozes e Motores de Síntese"
        description="Gerenciador multimotor combinando motor local independente de cotas (Piper TTS, licença MIT) e nuvem (Google Gemini TTS). Provedores pagos nunca entram em alternância automática e trocas de voz no meio de um audiolivro exigem autorização expressa."
        actions={
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className={UI_BTN_SECONDARY}
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>{loading ? 'Atualizando...' : 'Atualizar motores'}</span>
          </button>
        }
      />

      {authError && <StatusBanner variant="error" message={authError} />}

      {/* Gerenciador de Provedores (Principal · Alternativo · Motor Local) */}
      <section className={`${UI_CARD} p-5 sm:p-6 space-y-5`}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-4">
          <div className="flex items-center gap-2.5">
            <Cpu className="w-5 h-5 text-teal-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
            <div>
              <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-50">
                Gerenciador de Provedores
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Defina o provedor principal padrão, a alternativa gratuita automática e acompanhe o
                motor local.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleSaveManager}
            disabled={savingManager}
            className={UI_BTN_PRIMARY}
          >
            {savingManager ? 'Salvando...' : 'Salvar política do gerenciador'}
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
          <div className="space-y-1.5">
            <label
              htmlFor="manager-primary"
              className="block text-xs font-semibold text-slate-700 dark:text-slate-200"
            >
              Provedor principal (padrão em novas conversões)
            </label>
            <select
              id="manager-primary"
              value={primaryDraft}
              onChange={(e) => {
                const nextPrimary = e.target.value;
                setPrimaryDraft(nextPrimary);
                if (alternativeDraft === nextPrimary) {
                  setAlternativeDraft('');
                }
              }}
              className={UI_INPUT}
            >
              {providers.map((p) => (
                <option key={p.id} value={p.id} disabled={!p.configured}>
                  {p.name}
                  {!p.configured ? ' (Indisponível)' : p.quotaIndependent ? ' · Sem cota' : ''}
                </option>
              ))}
            </select>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Recomendado: Piper TTS Local para evitar qualquer bloqueio por cota diária/RPM.
            </p>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="manager-alternative"
              className="block text-xs font-semibold text-slate-700 dark:text-slate-200"
            >
              Provedor alternativo gratuito (fallback)
            </label>
            <select
              id="manager-alternative"
              value={alternativeDraft}
              onChange={(e) => setAlternativeDraft(e.target.value)}
              className={UI_INPUT}
            >
              <option value="">Somente aguardar renovação de cota</option>
              {freeEligibleAlternatives.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Controle de custos ativo: provedores pagos nunca aparecem como alternativa automática.
            </p>
          </div>

          <div className={`${UI_WELL} p-3.5 space-y-2`}>
            <p className="text-xs font-semibold text-slate-900 dark:text-slate-100 flex items-center justify-between gap-2">
              <span>Motor local (infraestrutura própria)</span>
              <span
                className={
                  localEngine?.capabilityOk
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-amber-700 dark:text-amber-400'
                }
              >
                {localEngine?.capabilityOk
                  ? `Ativo${piperDiag?.piperVersion ? ` · Piper ${piperDiag.piperVersion}` : ''}`
                  : 'Requer provisionamento'}
              </span>
            </p>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              {piperDiag?.statusMessage ||
                localEngine?.capabilityReason ||
                'Piper TTS (ONNX VITS · MIT) sintetiza no servidor sem consumir cotas externas.'}
            </p>
            {(!localEngine?.capabilityOk || !piperDiag?.ready) && (
              <button
                type="button"
                onClick={handleProvisionPiperEngine}
                disabled={provisioningEngine}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400 disabled:opacity-60 rounded-md transition-colors whitespace-nowrap shrink-0"
              >
                {provisioningEngine ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>
                  {provisioningEngine ? 'Provisionando Piper...' : 'Provisionar Piper local'}
                </span>
              </button>
            )}
          </div>
        </div>

        <label className="flex items-start gap-2.5 cursor-pointer select-none pt-1">
          <input
            type="checkbox"
            checked={allowVoiceChangeEmptyDraft}
            onChange={(e) => setAllowVoiceChangeEmptyDraft(e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-teal-700 dark:text-amber-500 focus:ring-teal-700 dark:focus:ring-amber-400"
          />
          <span className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            Quando o provedor principal em nuvem esgotar a cota antes de gerar o 1º segmento (0
            concluídos), alternar automaticamente para o motor local/alternativo mantendo uma única
            voz do início ao fim do audiolivro.
          </span>
        </label>

        {managerNotice && <StatusBanner variant="success" message={managerNotice} />}
      </section>

      <section className="space-y-4">
        <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
          Motores configurados, limites, licenças e compatibilidade
        </h2>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {providers.map((provider) => {
            const tierLabel =
              provider.quotaIndependent
                ? 'Sem cota externa · Infraestrutura própria'
                : provider.costTier === 'free_or_low_cost'
                  ? 'Nuvem · Baixo custo / Cota gratuita'
                  : provider.costTier === 'standard_paid'
                    ? 'Padrão pago (seleção manual)'
                    : 'Provedor externo personalizado';

            const canAuthorize =
              provider.configured &&
              provider.isFreeFallbackEligible &&
              provider.costTier === 'free_or_low_cost';

            return (
              <div
                key={provider.id}
                className="bg-white dark:bg-[#12161f] border border-slate-200 dark:border-slate-800 rounded-xl p-6 flex flex-col justify-between gap-5"
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                        {provider.name}
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono tabular-nums">
                        {provider.model} · {Math.round(provider.sampleRateHz / 1000)} kHz · {tierLabel}
                      </p>
                    </div>

                    <div className="flex items-center gap-1.5 text-xs font-medium shrink-0">
                      {!provider.configured ? (
                        <>
                          <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                          <span className="text-amber-700 dark:text-amber-300">Não configurado</span>
                        </>
                      ) : provider.exhaustedCooldownUntil ? (
                        <>
                          <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                          <span className="text-amber-800 dark:text-amber-300">Cota em espera</span>
                        </>
                      ) : (
                        <>
                          <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                          <span className="text-emerald-700 dark:text-emerald-400">Pronto para síntese</span>
                        </>
                      )}
                    </div>
                  </div>

                  <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                    {provider.costNote}
                  </p>

                  {provider.exhaustedCooldownUntil && (
                    <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/35 border border-amber-200 dark:border-amber-700/50 text-xs text-amber-900 dark:text-amber-200 flex items-center justify-between gap-3">
                      <span className="leading-relaxed">
                        {provider.exhaustedReason || 'Cota em período de espera para renovação.'}
                      </span>
                      <button
                        type="button"
                        disabled={clearingCooldownId === provider.id}
                        onClick={() => handleClearCooldown(provider.id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 font-semibold bg-amber-900 dark:bg-amber-500 text-white dark:text-slate-950 rounded-md hover:bg-amber-950 dark:hover:bg-amber-400 shrink-0"
                      >
                        <RefreshCw className="w-3 h-3" aria-hidden="true" />
                        <span>{clearingCooldownId === provider.id ? 'Limpando...' : 'Retestar'}</span>
                      </button>
                    </div>
                  )}

                  <div className="text-xs text-slate-500 dark:text-slate-400 space-y-1 bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800 rounded-lg p-3">
                    <p>
                      <strong className="text-slate-700 dark:text-slate-200">Licença:</strong>{' '}
                      {provider.license}
                    </p>
                    <p>
                      <strong className="text-slate-700 dark:text-slate-200">Idiomas ativos:</strong>{' '}
                      {provider.supportedLanguages.length > 0
                        ? provider.supportedLanguages.join(', ')
                        : 'Nenhum modelo instalado'}
                    </p>
                    <p>
                      <strong className="text-slate-700 dark:text-slate-200">
                        Ritmo e blocos:
                      </strong>{' '}
                      {provider.recommendedPacingMs === 0
                        ? 'Sem pausa entre blocos (execução local contínua)'
                        : `${((provider.recommendedPacingMs ?? 4200) / 1000).toFixed(1)}s entre blocos (~${provider.recommendedTargetSegmentChars ?? 2400} caracteres/bloco)`}
                    </p>
                    <p>
                      <strong className="text-slate-700 dark:text-slate-200">Requisitos:</strong>{' '}
                      {provider.requirementsNote}
                    </p>
                  </div>

                  {/* Explicit User Authorization Toggle for Free Fallback */}
                  <div className="pt-3 border-t border-slate-100 dark:border-slate-800">
                    {canAuthorize ? (
                      <label className="flex items-start gap-3 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={provider.authorizedForFallback}
                          disabled={updatingId === provider.id}
                          onChange={() => handleToggle(provider)}
                          className="mt-0.5 h-4 w-4 rounded border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-teal-700 dark:text-amber-500 focus:ring-teal-700 dark:focus:ring-amber-400"
                        />
                        <div className="text-xs space-y-0.5">
                          <span className="font-semibold text-slate-900 dark:text-slate-100 block">
                            Autorizar como alternativa gratuita em caso de cota esgotada
                          </span>
                          <span className="text-slate-500 dark:text-slate-400 block">
                            Troca automática ocorre mantendo a mesma voz (ou no início em 0
                            segmentos). Vozes diferentes no meio do livro sempre pedem confirmação.
                          </span>
                        </div>
                      </label>
                    ) : (
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        {provider.costTier !== 'free_or_low_cost'
                          ? 'Migração automática bloqueada: provedores pagos nunca são acionados sem escolha explícita.'
                          : 'Configure as credenciais ou modelo no servidor para poder autorizar este motor.'}
                      </p>
                    )}
                  </div>

                  <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2.5">
                    <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                      Vozes disponíveis ({provider.voices.length})
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {provider.voices.slice(0, 6).map((v) => {
                        const voiceKey = `${provider.id}:${v.id}`;
                        const canTestVoice =
                          provider.configured && (v.installed === undefined || v.installed);
                        return (
                          <div
                            key={v.id}
                            className="flex items-start justify-between gap-2 text-xs text-slate-700 dark:text-slate-300 py-1"
                          >
                            <div className="flex items-start gap-2 min-w-0">
                              <Volume2
                                className="w-3.5 h-3.5 text-teal-700 dark:text-amber-400 mt-0.5 shrink-0"
                                aria-hidden="true"
                              />
                              <div className="min-w-0">
                                <span className="font-semibold text-slate-900 dark:text-slate-100">
                                  {v.name}
                                </span>
                                {v.gender && (
                                  <span className="text-slate-500 dark:text-slate-400"> · {v.gender}</span>
                                )}
                                <p className="text-slate-500 dark:text-slate-400 truncate">
                                  {v.description}
                                </p>
                              </div>
                            </div>

                            {provider.id === 'piper-local-tts' && v.installed === false ? (
                              <button
                                type="button"
                                disabled={installingVoiceId === v.id}
                                onClick={() => handleInstallPiperVoice(v.id)}
                                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold text-teal-800 dark:text-amber-300 bg-teal-50 dark:bg-amber-500/15 hover:bg-teal-100 dark:hover:bg-amber-500/25 rounded border border-teal-200 dark:border-amber-500/30 whitespace-nowrap shrink-0"
                              >
                                <Download className="w-3 h-3" aria-hidden="true" />
                                <span>{installingVoiceId === v.id ? 'Baixando...' : 'Instalar'}</span>
                              </button>
                            ) : canTestVoice ? (
                              <button
                                type="button"
                                disabled={testingKey === voiceKey}
                                onClick={() => handleTestVoice(provider.id, v.id)}
                                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded border border-slate-200 dark:border-slate-700 whitespace-nowrap shrink-0"
                              >
                                {testingKey === voiceKey ? (
                                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                                ) : (
                                  <Play className="w-3 h-3" aria-hidden="true" />
                                )}
                                <span>{testingKey === voiceKey ? 'Testando...' : 'Testar'}</span>
                              </button>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>

                    {voiceTestResult && voiceTestResult.key.startsWith(`${provider.id}:`) && (
                      <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-[#0e1219] border border-slate-200 dark:border-slate-800 space-y-1.5">
                        <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400">
                          <span>Amostra validada ({voiceTestResult.key.split(':')[1]})</span>
                          <span>{voiceTestResult.meta}</span>
                        </div>
                        <audio controls src={voiceTestResult.audioUrl} className="w-full h-9" />
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <PiperStudioPanel
        piperVoices={providers.find((p) => p.id === 'piper-local-tts')?.voices ?? []}
        piperConfigured={Boolean(providers.find((p) => p.id === 'piper-local-tts')?.configured)}
      />

      <section className="bg-white dark:bg-[#12161f] border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4">
        <div className="flex items-center gap-2 text-slate-900 dark:text-slate-100">
          <ShieldCheck className="w-5 h-5 text-teal-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
          <h2 className="text-lg font-semibold">Regras de alternância inteligente e continuidade</h2>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-6 text-sm text-slate-600 dark:text-slate-300 pt-2">
          <div className="space-y-1.5">
            <h3 className="font-semibold text-slate-900 dark:text-slate-100">1. Independência de cotas</h3>
            <p className="leading-relaxed">
              O motor Piper TTS local executa modelos neurais ONNX diretamente no servidor (licença
              MIT), permitindo produzir audiolivros completos mesmo com todas as cotas de nuvem
              esgotadas.
            </p>
          </div>
          <div className="space-y-1.5">
            <h3 className="font-semibold text-slate-900 dark:text-slate-100">
              2. Proteção da continuidade vocal
            </h3>
            <p className="leading-relaxed">
              Trocas automáticas silenciosas só acontecem mantendo a mesma voz ou quando ainda há 0
              segmentos gravados. No meio do livro, vozes diferentes sempre pedem confirmação.
            </p>
          </div>
          <div className="space-y-1.5">
            <h3 className="font-semibold text-slate-900 dark:text-slate-100">
              3. Retomada progressiva preservada
            </h3>
            <p className="leading-relaxed">
              Segmentos concluídos jamais são perdidos ou repetidos. Se todos os mecanismos estiverem
              indisponíveis, a tarefa aguarda em pausa honesta com verificações progressivas automáticas.
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
