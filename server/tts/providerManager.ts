import { store } from '../db.ts';
import { hasGeminiApiKey } from '../gemini/client.ts';
import type {
  ProviderManagerConfig,
  QuotaLimitScope,
  TtsEngineType,
  TtsProviderInfo,
  TtsVoiceOption,
} from '../types.ts';
import {
  checkExternalCapability,
  getExternalSupportedLanguages,
  getExternalTtsConfigured,
} from './engines/externalEngine.ts';
import {
  checkGeminiCapability,
  discoverGeminiVoices,
} from './engines/geminiEngine.ts';
import {
  checkPiperCapability,
  findPiperVoiceForLanguage,
  isPiperReady,
  listPiperVoiceOptions,
} from './engines/piperEngine.ts';
import type { TtsProviderAdapter } from './engines/types.ts';

const inMemoryCooldownMap = new Map<
  string,
  { untilMs: number; reason: string | null; scope: QuotaLimitScope | null }
>();

export function getRecommendedPacingMs(engineType: TtsEngineType): number {
  switch (engineType) {
    case 'piper_local':
      return 0;
    case 'external_http':
      return 1200;
    case 'gemini_cloud':
    default:
      return 4200;
  }
}

export function getRecommendedSegmentationOptions(engineType: TtsEngineType): {
  targetChars: number;
  maxChars: number;
} {
  if (engineType === 'gemini_cloud') {
    return { targetChars: 2400, maxChars: 2900 };
  }
  return { targetChars: 1400, maxChars: 1950 };
}

export function markProviderExhausted(
  providerId: string,
  durationMs: number,
  reason?: string | null,
  scope?: QuotaLimitScope | null
): void {
  const untilMs = Date.now() + Math.max(1000, durationMs);
  const untilIso = new Date(untilMs).toISOString();
  inMemoryCooldownMap.set(providerId, {
    untilMs,
    reason: reason ?? null,
    scope: scope ?? null,
  });
  store.setProviderCooldown(providerId, untilIso, reason ?? null, scope ?? null);
}

export function clearProviderExhausted(providerId: string): void {
  inMemoryCooldownMap.delete(providerId);
  store.clearProviderCooldown(providerId);
}

export function getProviderCooldownSnapshot(providerId: string): {
  untilIso: string | null;
  reason: string | null;
  scope: QuotaLimitScope | null;
} {
  const now = Date.now();
  const mem = inMemoryCooldownMap.get(providerId);
  if (mem) {
    if (mem.untilMs > now) {
      return {
        untilIso: new Date(mem.untilMs).toISOString(),
        reason: mem.reason,
        scope: mem.scope,
      };
    }
    inMemoryCooldownMap.delete(providerId);
  }

  const dbStates = store.getProviderStates();
  const dbEntry = dbStates[providerId];
  if (dbEntry?.exhaustedUntil) {
    const dbMs = Date.parse(dbEntry.exhaustedUntil);
    if (Number.isFinite(dbMs) && dbMs > now) {
      inMemoryCooldownMap.set(providerId, {
        untilMs: dbMs,
        reason: dbEntry.exhaustedReason,
        scope: dbEntry.exhaustedScope,
      });
      return {
        untilIso: dbEntry.exhaustedUntil,
        reason: dbEntry.exhaustedReason,
        scope: dbEntry.exhaustedScope,
      };
    }
  }

  return { untilIso: null, reason: null, scope: null };
}

export function getProviderExhaustedUntil(providerId: string): string | null {
  return getProviderCooldownSnapshot(providerId).untilIso;
}

export function getExhaustedProviderIdsSnapshot(): Set<string> {
  const out = new Set<string>();
  const now = Date.now();
  for (const [id, entry] of inMemoryCooldownMap.entries()) {
    if (entry.untilMs > now) {
      out.add(id);
    } else {
      inMemoryCooldownMap.delete(id);
    }
  }
  const dbStates = store.getProviderStates();
  for (const [id, st] of Object.entries(dbStates)) {
    if (st.exhaustedUntil) {
      const dbMs = Date.parse(st.exhaustedUntil);
      if (Number.isFinite(dbMs) && dbMs > now) {
        out.add(id);
      }
    }
  }
  return out;
}

export function doesProviderSupportLanguage(
  provider: TtsProviderInfo,
  language?: string
): boolean {
  const norm = (language || 'pt-BR').toLowerCase().trim();
  const base = norm.split('-')[0];
  return provider.supportedLanguages.some((l) => {
    const lc = l.toLowerCase().trim();
    return lc === norm || lc.split('-')[0] === base;
  });
}

export function pickCompatibleVoiceForLanguage(
  provider: TtsProviderInfo,
  language?: string,
  preferredVoiceId?: string
): TtsVoiceOption | undefined {
  if (preferredVoiceId) {
    const exact = provider.voices.find((v) => v.id === preferredVoiceId);
    if (exact && (exact.installed === undefined || exact.installed)) return exact;
  }

  if (provider.id === 'piper-local-tts') {
    const piperMatch = findPiperVoiceForLanguage(language);
    if (piperMatch) {
      const opt = provider.voices.find((v) => v.id === piperMatch.id);
      if (opt && opt.installed !== false) return opt;
    }
  }

  const norm = (language || 'pt-BR').toLowerCase().trim();
  const base = norm.split('-')[0];
  return (
    provider.voices.find(
      (v) =>
        (v.installed === undefined || v.installed) &&
        v.language &&
        (v.language.toLowerCase() === norm || v.language.toLowerCase().includes(base))
    ) ?? provider.voices.find((v) => v.installed === undefined || v.installed)
  );
}

export async function buildProviderList(): Promise<TtsProviderInfo[]> {
  const geminiReady = hasGeminiApiKey();
  const piperReady = isPiperReady();
  const externalReady = getExternalTtsConfigured();
  const externalIsFree = process.env.CUSTOM_TTS_IS_FREE === 'true';

  const [geminiVoices, piperCap, geminiCap, externalCap] = await Promise.all([
    discoverGeminiVoices(),
    checkPiperCapability(),
    checkGeminiCapability(),
    externalReady
      ? checkExternalCapability()
      : Promise.resolve({
          ok: false,
          reason: 'Defina CUSTOM_TTS_ENDPOINT e CUSTOM_TTS_API_KEY para habilitar.',
        }),
  ]);

  const piperVoices = listPiperVoiceOptions();
  const dbStates = store.getProviderStates();

  const externalCustomCostTier: TtsProviderInfo['costTier'] = externalIsFree
    ? 'free_or_low_cost'
    : 'custom_external';

  const getCooldown = (id: string) => getProviderCooldownSnapshot(id);
  const isAuthorized = (id: string) => Boolean(dbStates[id]?.authorizedFallback);

  const geminiLiteCd = getCooldown('gemini-flash-lite-tts');
  const geminiLiveCd = getCooldown('gemini-live-tts');
  const geminiPaidCd = getCooldown('gemini-flash-tts');
  const externalCd = getCooldown('external-custom-tts');

  const piperSeg = getRecommendedSegmentationOptions('piper_local');
  const geminiSeg = getRecommendedSegmentationOptions('gemini_cloud');
  const extSeg = getRecommendedSegmentationOptions('external_http');

  return [
    {
      id: 'piper-local-tts',
      name: 'Piper TTS Local (Infraestrutura Própria · Sem Cota)',
      model: 'piper-onnx-vits',
      engineType: 'piper_local',
      license: 'MIT (rhasspy/piper + modelos VITS ONNX)',
      quotaIndependent: true,
      supportedLanguages: piperVoices
        .filter((v) => v.installed !== false && v.language)
        .map((v) => v.language as string),
      requirementsNote:
        'Execução local no servidor sem consumo de API externa ou cotas. Requer binário Piper e modelo ONNX do idioma.',
      costTier: 'free_or_low_cost',
      costNote: piperReady
        ? 'Execução 100% local e gratuita em infraestrutura própria (Licença MIT). Zero limite de cota externa.'
        : 'Binário Piper ou modelo ONNX ausente no servidor. Verifique data/engines/piper ou PIPER_SERVER_URL.',
      configured: piperReady,
      supportsStreamingProtocol: false,
      sampleRateHz: 16000,
      qualityTier: 'local_neural',
      isFreeFallbackEligible: piperReady,
      authorizedForFallback: piperReady && isAuthorized('piper-local-tts'),
      exhaustedCooldownUntil: null,
      exhaustedReason: null,
      exhaustedScope: null,
      capabilityOk: piperCap.ok,
      capabilityReason: piperCap.reason,
      recommendedPacingMs: getRecommendedPacingMs('piper_local'),
      recommendedTargetSegmentChars: piperSeg.targetChars,
      recommendedMaxSegmentChars: piperSeg.maxChars,
      voices: piperVoices,
    },
    {
      id: 'gemini-flash-lite-tts',
      name: 'Gemini Flash Lite TTS (Nuvem)',
      model: 'gemini-3.8-flash-lite-tts',
      engineType: 'gemini_cloud',
      license: 'Google Gemini API Terms',
      quotaIndependent: false,
      supportedLanguages: ['pt-BR', 'pt-PT', 'en', 'es', 'fr'],
      requirementsNote:
        'Requer GEMINI_API_KEY no servidor; sujeito aos limites de requisições (~14 RPM seguros) e cota diária do projeto.',
      costTier: 'free_or_low_cost',
      costNote:
        'Modelo em nuvem de baixo custo/cota gratuita conforme chave configurada em Settings > Secrets.',
      configured: geminiReady,
      supportsStreamingProtocol: true,
      sampleRateHz: 24000,
      qualityTier: 'standard_24khz',
      isFreeFallbackEligible: true,
      authorizedForFallback: isAuthorized('gemini-flash-lite-tts'),
      exhaustedCooldownUntil: geminiLiteCd.untilIso,
      exhaustedReason: geminiLiteCd.reason,
      exhaustedScope: geminiLiteCd.scope,
      capabilityOk: geminiCap.ok && !geminiLiteCd.untilIso,
      capabilityReason: geminiLiteCd.untilIso
        ? geminiLiteCd.reason || 'Cota em espera de renovação.'
        : geminiCap.reason,
      recommendedPacingMs: getRecommendedPacingMs('gemini_cloud'),
      recommendedTargetSegmentChars: geminiSeg.targetChars,
      recommendedMaxSegmentChars: geminiSeg.maxChars,
      voices: geminiVoices,
    },
    {
      id: 'gemini-live-tts',
      name: 'Gemini Live Stream (Verificação turn.end)',
      model: 'gemini-4-live',
      engineType: 'gemini_cloud',
      license: 'Google Gemini API Terms',
      quotaIndependent: false,
      supportedLanguages: ['pt-BR', 'pt-PT', 'en', 'es', 'fr'],
      requirementsNote:
        'Sessão WebSocket Live API (24 kHz) com verificação de turn.end; compartilha cota da GEMINI_API_KEY.',
      costTier: 'free_or_low_cost',
      costNote:
        'Sessão bidirecional Live API (24 kHz) com validação de encerramento de turno (turn.end / turnComplete).',
      configured: geminiReady,
      supportsStreamingProtocol: true,
      sampleRateHz: 24000,
      qualityTier: 'standard_24khz',
      isFreeFallbackEligible: true,
      authorizedForFallback: isAuthorized('gemini-live-tts'),
      exhaustedCooldownUntil: geminiLiveCd.untilIso,
      exhaustedReason: geminiLiveCd.reason,
      exhaustedScope: geminiLiveCd.scope,
      capabilityOk: geminiCap.ok && !geminiLiveCd.untilIso,
      capabilityReason: geminiLiveCd.untilIso
        ? geminiLiveCd.reason || 'Cota em espera de renovação.'
        : geminiCap.reason,
      recommendedPacingMs: getRecommendedPacingMs('gemini_cloud'),
      recommendedTargetSegmentChars: geminiSeg.targetChars,
      recommendedMaxSegmentChars: geminiSeg.maxChars,
      voices: geminiVoices,
    },
    {
      id: 'gemini-flash-tts',
      name: 'Gemini Flash TTS (Expressivo · Pago)',
      model: 'gemini-3.8-flash-tts',
      engineType: 'gemini_cloud',
      license: 'Google Gemini API Terms (Paid Tier)',
      quotaIndependent: false,
      supportedLanguages: ['pt-BR', 'pt-PT', 'en', 'es', 'fr'],
      requirementsNote:
        'Modelo expressivo pago. Selecionado apenas por escolha explícita do usuário — nunca utilizado em migração automática.',
      costTier: 'standard_paid',
      costNote:
        'Modelo expressivo pago. Selecionado apenas por escolha explícita do usuário — nunca utilizado em migração automática.',
      configured: geminiReady,
      supportsStreamingProtocol: true,
      sampleRateHz: 24000,
      qualityTier: 'expressive_24khz',
      isFreeFallbackEligible: false,
      authorizedForFallback: false,
      exhaustedCooldownUntil: geminiPaidCd.untilIso,
      exhaustedReason: geminiPaidCd.reason,
      exhaustedScope: geminiPaidCd.scope,
      capabilityOk: geminiCap.ok && !geminiPaidCd.untilIso,
      capabilityReason: geminiPaidCd.untilIso
        ? geminiPaidCd.reason || 'Cota em espera de renovação.'
        : geminiCap.reason,
      recommendedPacingMs: getRecommendedPacingMs('gemini_cloud'),
      recommendedTargetSegmentChars: geminiSeg.targetChars,
      recommendedMaxSegmentChars: geminiSeg.maxChars,
      voices: geminiVoices,
    },
    {
      id: 'external-custom-tts',
      name: 'Provedor Externo HTTP (Kokoro / Coqui / OpenAI TTS)',
      model: process.env.CUSTOM_TTS_MODEL?.trim() || 'tts-1',
      engineType: 'external_http',
      license: 'Configurado pelo usuário (OpenAI / Apache-2.0 Kokoro / MIT OpenedAI)',
      quotaIndependent: externalIsFree,
      supportedLanguages: getExternalSupportedLanguages(),
      requirementsNote:
        'Requer CUSTOM_TTS_ENDPOINT e CUSTOM_TTS_API_KEY; defina CUSTOM_TTS_IS_FREE=true se for infraestrutura própria gratuita.',
      costTier: externalCustomCostTier,
      costNote: externalIsFree
        ? 'Servidor HTTP externo marcado como gratuito via CUSTOM_TTS_IS_FREE=true. Elegível se autorizado e compatível.'
        : 'Requer CUSTOM_TTS_ENDPOINT e CUSTOM_TTS_API_KEY no servidor. Nunca ativado automaticamente como serviço pago.',
      configured: externalReady,
      supportsStreamingProtocol: false,
      sampleRateHz: 24000,
      qualityTier: 'custom',
      isFreeFallbackEligible: externalReady && externalIsFree,
      authorizedForFallback: externalReady && externalIsFree && isAuthorized('external-custom-tts'),
      exhaustedCooldownUntil: externalCd.untilIso,
      exhaustedReason: externalCd.reason,
      exhaustedScope: externalCd.scope,
      capabilityOk: externalCap.ok && !externalCd.untilIso,
      capabilityReason: externalCap.reason,
      recommendedPacingMs: getRecommendedPacingMs('external_http'),
      recommendedTargetSegmentChars: extSeg.targetChars,
      recommendedMaxSegmentChars: extSeg.maxChars,
      voices: [
        { id: 'alloy', name: 'Alloy', language: 'Multilíngue', description: 'Voz neutra externa.' },
        { id: 'onyx', name: 'Onyx', language: 'Multilíngue', description: 'Voz masculina grave externa.' },
        { id: 'nova', name: 'Nova', language: 'Multilíngue', description: 'Voz feminina clara externa.' },
      ],
    },
  ];
}

export async function getProviderManagerState(): Promise<{
  providers: TtsProviderInfo[];
  config: ProviderManagerConfig;
}> {
  const providers = await buildProviderList();
  const piper = providers.find((p) => p.id === 'piper-local-tts');
  const geminiLite = providers.find((p) => p.id === 'gemini-flash-lite-tts');

  const defaultPrimary =
    piper?.configured
      ? 'piper-local-tts'
      : geminiLite?.configured
        ? 'gemini-flash-lite-tts'
        : providers.find((p) => p.configured)?.id || 'piper-local-tts';

  const defaultAlt =
    defaultPrimary === 'piper-local-tts'
      ? geminiLite?.configured
        ? 'gemini-flash-lite-tts'
        : null
      : piper?.configured
        ? 'piper-local-tts'
        : null;

  const config = store.getProviderManagerConfig(defaultPrimary, defaultAlt);
  return { providers, config };
}

export async function updateProviderManagerConfig(patch: {
  primaryProviderId: string;
  alternativeProviderId: string | null;
  allowVoiceChangeWhenEmpty?: boolean;
}): Promise<{
  providers: TtsProviderInfo[];
  config: ProviderManagerConfig;
}> {
  const providers = await buildProviderList();
  const primary = providers.find((p) => p.id === patch.primaryProviderId);
  if (!primary) {
    throw new Error(`Provedor principal desconhecido: ${patch.primaryProviderId}`);
  }
  if (!primary.configured) {
    throw new Error(
      `O provedor ${primary.name} não está configurado no servidor no momento.`
    );
  }

  const altId = patch.alternativeProviderId?.trim() || null;
  if (altId) {
    if (altId === primary.id) {
      throw new Error('O provedor alternativo deve ser diferente do provedor principal.');
    }
    const alt = providers.find((p) => p.id === altId);
    if (!alt) {
      throw new Error(`Provedor alternativo desconhecido: ${altId}`);
    }
    if (!alt.configured) {
      throw new Error(`O provedor alternativo ${alt.name} não está configurado no servidor.`);
    }
    if (alt.costTier !== 'free_or_low_cost' || !alt.isFreeFallbackEligible) {
      throw new Error(
        `Controle de custos: ${alt.name} é pago/externo não gratuito e não pode ser definido como alternativa automática.`
      );
    }
  }

  store.saveProviderManagerConfig({
    primaryProviderId: primary.id,
    alternativeProviderId: altId,
    allowVoiceChangeWhenEmpty: patch.allowVoiceChangeWhenEmpty,
  });

  return getProviderManagerState();
}

export async function findZeroSegmentAutoFallback(params: {
  currentProviderId: string;
  language: string;
  providers: TtsProviderInfo[];
  exhaustedProviderIds: Set<string>;
  preferredAlternativeId?: string | null;
  providerRegistry: Record<string, TtsProviderAdapter>;
}): Promise<{ provider: TtsProviderInfo; voice: TtsVoiceOption } | null> {
  const ordered = [...params.providers].sort((a, b) => {
    if (params.preferredAlternativeId) {
      if (a.id === params.preferredAlternativeId && b.id !== params.preferredAlternativeId) return -1;
      if (b.id === params.preferredAlternativeId && a.id !== params.preferredAlternativeId) return 1;
    }
    if (a.quotaIndependent !== b.quotaIndependent) return a.quotaIndependent ? -1 : 1;
    return 0;
  });

  for (const candidate of ordered) {
    if (candidate.id === params.currentProviderId) continue;
    if (!candidate.configured) continue;
    if (params.exhaustedProviderIds.has(candidate.id)) continue;

    // STRICT COST CONTROL: NEVER auto-switch to paid providers
    if (candidate.costTier !== 'free_or_low_cost' || !candidate.isFreeFallbackEligible) {
      continue;
    }

    // Prefer quota-independent local/free engines or configured preferred alternative
    if (!candidate.quotaIndependent && candidate.id !== params.preferredAlternativeId) {
      continue;
    }

    if (!doesProviderSupportLanguage(candidate, params.language)) continue;

    const voice = pickCompatibleVoiceForLanguage(candidate, params.language);
    if (!voice) continue;

    const adapter = params.providerRegistry[candidate.id];
    if (!adapter) continue;

    if (adapter.checkCapability) {
      const cap = await adapter.checkCapability({
        language: params.language,
        voiceId: voice.id,
      });
      if (!cap.ok) continue;
    }

    return { provider: candidate, voice };
  }

  return null;
}
