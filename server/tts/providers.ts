import type { PendingFallbackCandidate, TtsProviderInfo } from '../types.ts';
import {
  checkExternalCapability,
  synthesizeWithExternalCustom,
} from './engines/externalEngine.ts';
import {
  checkGeminiCapability,
  synthesizeWithGeminiLive,
  synthesizeWithGeminiTtsModel,
} from './engines/geminiEngine.ts';
import {
  checkPiperCapability,
  ensurePiperProvisioned,
  getPiperDiagnostics,
  installPiperBinary,
  synthesizeWithPiper,
  testPiperSynthesis,
} from './engines/piperEngine.ts';
import type { TtsProviderAdapter, TtsSynthesisRequest, TtsSynthesisResult } from './engines/types.ts';
import {
  buildProviderList,
  clearProviderExhausted,
  doesProviderSupportLanguage,
  findZeroSegmentAutoFallback,
  getExhaustedProviderIdsSnapshot,
  getProviderExhaustedUntil,
  getProviderManagerState,
  getRecommendedPacingMs,
  getRecommendedSegmentationOptions,
  markProviderExhausted,
  pickCompatibleVoiceForLanguage,
  updateProviderManagerConfig,
} from './providerManager.ts';

export type { TtsProviderAdapter, TtsSynthesisRequest, TtsSynthesisResult };
export {
  clearProviderExhausted,
  doesProviderSupportLanguage,
  ensurePiperProvisioned,
  findZeroSegmentAutoFallback,
  getExhaustedProviderIdsSnapshot,
  getPiperDiagnostics,
  getProviderExhaustedUntil,
  getProviderManagerState,
  getRecommendedPacingMs,
  getRecommendedSegmentationOptions,
  installPiperBinary,
  markProviderExhausted,
  pickCompatibleVoiceForLanguage,
  testPiperSynthesis,
  updateProviderManagerConfig,
};

export async function listProviders(): Promise<TtsProviderInfo[]> {
  return buildProviderList();
}

export function findCompatibleAuthorizedFreeFallbacks(params: {
  currentProviderId: string;
  originalProviderId: string;
  voiceId: string;
  language?: string;
  providers: TtsProviderInfo[];
  authorizedProviderIds: string[];
  exhaustedProviderIds: Set<string>;
}): TtsProviderInfo[] {
  const sourceProvider = params.providers.find(
    (p) => p.id === params.originalProviderId || p.id === params.currentProviderId
  );
  const minSampleRate = sourceProvider?.sampleRateHz ?? 24000;
  const sourceQuality = sourceProvider?.qualityTier ?? 'standard_24khz';

  return params.providers.filter((candidate) => {
    if (candidate.id === params.currentProviderId) return false;
    if (!candidate.configured) return false;
    if (params.exhaustedProviderIds.has(candidate.id)) return false;

    // STRICT RULE: Free/low-cost only — NEVER auto-migrate to a paid service!
    if (candidate.costTier !== 'free_or_low_cost' || !candidate.isFreeFallbackEligible) {
      return false;
    }

    // STRICT RULE: Must be previously authorized by the user
    if (!params.authorizedProviderIds.includes(candidate.id)) return false;

    // Language compatibility check
    if (!doesProviderSupportLanguage(candidate, params.language)) return false;

    // Continuity check: automatic silent fallback requires matching voice & compatible quality
    const supportsVoice = candidate.voices.some(
      (v) => v.id === params.voiceId && (v.installed === undefined || v.installed)
    );
    if (!supportsVoice) return false;

    const qualityCompatible =
      candidate.sampleRateHz >= minSampleRate &&
      (candidate.qualityTier === sourceQuality ||
        (sourceQuality === 'standard_24khz' && candidate.qualityTier === 'standard_24khz'));

    return qualityCompatible;
  });
}

export async function findDifferentVoiceFallbackCandidate(params: {
  currentProviderId: string;
  currentVoiceId: string;
  currentVoiceName: string;
  language?: string;
  completedSegments: number;
  providers: TtsProviderInfo[];
  exhaustedProviderIds: Set<string>;
  providerRegistry: Record<string, TtsProviderAdapter>;
}): Promise<PendingFallbackCandidate | null> {
  const lang = params.language || 'pt-BR';
  // Prefer quota-independent local/self-hosted engines first
  const sorted = [...params.providers].sort((a, b) => {
    if (a.quotaIndependent !== b.quotaIndependent) return a.quotaIndependent ? -1 : 1;
    return 0;
  });

  for (const candidate of sorted) {
    if (candidate.id === params.currentProviderId) continue;
    if (!candidate.configured) continue;
    if (params.exhaustedProviderIds.has(candidate.id)) continue;

    // NEVER propose paid providers as automatic fallback
    if (candidate.costTier !== 'free_or_low_cost' || !candidate.isFreeFallbackEligible) {
      continue;
    }

    if (!doesProviderSupportLanguage(candidate, lang)) continue;

    const matchingVoice = pickCompatibleVoiceForLanguage(candidate, lang);
    if (!matchingVoice) continue;

    // Verify real synthesis capability before proposing to the user
    const adapter = params.providerRegistry[candidate.id];
    if (!adapter) continue;
    if (adapter.checkCapability) {
      const cap = await adapter.checkCapability({ language: lang, voiceId: matchingVoice.id });
      if (!cap.ok) continue;
    }

    const voiceChanged = matchingVoice.id !== params.currentVoiceId;
    const hasCompletedSegments = params.completedSegments > 0;

    return {
      providerId: candidate.id,
      providerName: candidate.name,
      voiceId: matchingVoice.id,
      voiceName: matchingVoice.name,
      language: lang,
      sampleRateHz: matchingVoice.sampleRateHz ?? candidate.sampleRateHz,
      quotaIndependent: candidate.quotaIndependent,
      voiceChanged,
      hasCompletedSegments,
      requiresConfirmation: true,
      reason: hasCompletedSegments
        ? `Já existem ${params.completedSegments} segmento(s) gravados na voz "${params.currentVoiceName}". O motor ${candidate.name} está pronto e livre de cotas, mas utiliza a voz "${matchingVoice.name}".`
        : `O motor ${candidate.name} está disponível e livre de cotas para o idioma ${lang}, utilizando a voz "${matchingVoice.name}" (diferente de "${params.currentVoiceName}").`,
    };
  }

  return null;
}

export const defaultProviderRegistry: Record<string, TtsProviderAdapter> = {
  'piper-local-tts': {
    id: 'piper-local-tts',
    checkCapability: (req) => checkPiperCapability(req),
    synthesize: (req, signal) => synthesizeWithPiper(req, signal),
  },
  'gemini-flash-lite-tts': {
    id: 'gemini-flash-lite-tts',
    checkCapability: () => checkGeminiCapability(),
    synthesize: (req, signal) =>
      synthesizeWithGeminiTtsModel('gemini-3.8-flash-lite-tts', req, signal),
  },
  'gemini-flash-tts': {
    id: 'gemini-flash-tts',
    checkCapability: () => checkGeminiCapability(),
    synthesize: (req, signal) =>
      synthesizeWithGeminiTtsModel('gemini-3.8-flash-tts', req, signal),
  },
  'gemini-live-tts': {
    id: 'gemini-live-tts',
    checkCapability: () => checkGeminiCapability(),
    synthesize: (req, signal) => synthesizeWithGeminiLive(req, signal),
  },
  'external-custom-tts': {
    id: 'external-custom-tts',
    checkCapability: () => checkExternalCapability(),
    synthesize: (req, signal) => synthesizeWithExternalCustom(req, signal),
  },
};
