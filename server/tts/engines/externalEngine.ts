import { classifyTtsError, TtsPipelineError } from '../errorClassifier.ts';
import type { EngineCapabilityResult, TtsSynthesisRequest, TtsSynthesisResult } from './types.ts';

export function getExternalTtsConfigured(): boolean {
  return Boolean(
    process.env.CUSTOM_TTS_ENDPOINT?.trim() && process.env.CUSTOM_TTS_API_KEY?.trim()
  );
}

export function getExternalSupportedLanguages(): string[] {
  const raw = process.env.CUSTOM_TTS_LANGUAGES?.trim();
  if (!raw) return ['pt-BR', 'pt-PT', 'en', 'es', 'fr'];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function checkExternalCapability(): Promise<EngineCapabilityResult> {
  if (!getExternalTtsConfigured()) {
    return {
      ok: false,
      reason: 'Defina CUSTOM_TTS_ENDPOINT e CUSTOM_TTS_API_KEY no ambiente do servidor.',
    };
  }
  return {
    ok: true,
    reason: `Endpoint externo configurado (${process.env.CUSTOM_TTS_ENDPOINT}).`,
  };
}

export async function synthesizeWithExternalCustom(
  req: TtsSynthesisRequest,
  signal?: AbortSignal
): Promise<TtsSynthesisResult> {
  const endpoint = process.env.CUSTOM_TTS_ENDPOINT?.trim();
  const apiKey = process.env.CUSTOM_TTS_API_KEY?.trim();
  const model = process.env.CUSTOM_TTS_MODEL?.trim() || 'tts-1';

  if (!endpoint || !apiKey) {
    throw new TtsPipelineError({
      category: 'AUTH_OR_CONFIG',
      message:
        'Provedor externo não configurado. Defina CUSTOM_TTS_ENDPOINT e CUSTOM_TTS_API_KEY nas variáveis de ambiente do servidor.',
      retryable: false,
    });
  }

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        input: req.text,
        voice: req.voiceId || 'alloy',
        response_format: 'wav',
      }),
      signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const retryAfter = res.headers.get('retry-after');
      throw classifyTtsError({
        status: res.status,
        message: `${res.status} ${errText}${retryAfter ? ` retry-after: ${retryAfter}` : ''}`,
      });
    }

    const arrayBuf = await res.arrayBuffer();
    return {
      audioBuffer: Buffer.from(arrayBuf),
      extension: 'wav',
      sampleRate: 24000,
    };
  } catch (err) {
    throw classifyTtsError(err);
  }
}
