import { Modality, type LiveServerMessage } from '@google/genai';
import { buildWavFromPcm16 } from '../../audio/audioValidator.ts';
import { getLiveAiClient, getTtsAiClient, hasGeminiApiKey } from '../../gemini/client.ts';
import type { TtsVoiceOption } from '../../types.ts';
import { classifyTtsError, TtsPipelineError } from '../errorClassifier.ts';
import type { EngineCapabilityResult, TtsSynthesisRequest, TtsSynthesisResult } from './types.ts';

export const GEMINI_DEFAULT_VOICES: TtsVoiceOption[] = [
  {
    id: 'Kore',
    name: 'Kore',
    gender: 'Feminina',
    language: 'Multilíngue (PT-BR, EN, ES, FR)',
    description: 'Dicção clara, equilibrada e calorosa para narração literária longa.',
  },
  {
    id: 'Charon',
    name: 'Charon',
    gender: 'Masculina',
    language: 'Multilíngue (PT-BR, EN, ES, FR)',
    description: 'Timbre grave, sereno e pausado, ideal para ficção e ensaios.',
  },
  {
    id: 'Puck',
    name: 'Puck',
    gender: 'Masculina',
    language: 'Multilíngue (PT-BR, EN, ES, FR)',
    description: 'Voz expressiva e ágil, indicada para diálogos e crônicas.',
  },
  {
    id: 'Fenrir',
    name: 'Fenrir',
    gender: 'Masculina',
    language: 'Multilíngue (PT-BR, EN, ES, FR)',
    description: 'Presença firme e profunda para épicos, história e suspense.',
  },
  {
    id: 'Zephyr',
    name: 'Zephyr',
    gender: 'Feminina',
    language: 'Multilíngue (PT-BR, EN, ES, FR)',
    description: 'Leitura fluida, leve e natural com ritmo constante.',
  },
];

let cachedDiscoveredVoices: { fetchedAt: number; voices: TtsVoiceOption[] } | null = null;

export async function discoverGeminiVoices(): Promise<TtsVoiceOption[]> {
  if (!hasGeminiApiKey()) return GEMINI_DEFAULT_VOICES;
  if (cachedDiscoveredVoices && Date.now() - cachedDiscoveredVoices.fetchedAt < 10 * 60 * 1000) {
    return cachedDiscoveredVoices.voices;
  }

  try {
    const liveAi = getLiveAiClient();
    const res = await liveAi.voices.list({
      type: ['prebuilt'],
      page_size: 40,
    });
    const list = (res.voices ?? []) as Array<{
      id?: string;
      display_name?: string;
      gender?: string;
      language_code?: string;
      description?: string;
    }>;

    if (list.length > 0) {
      const mergedMap = new Map<string, TtsVoiceOption>();
      for (const dv of GEMINI_DEFAULT_VOICES) mergedMap.set(dv.id, dv);
      for (const v of list) {
        if (!v.id) continue;
        if (!mergedMap.has(v.id)) {
          mergedMap.set(v.id, {
            id: v.id,
            name: v.display_name || v.id,
            gender: v.gender || undefined,
            language: v.language_code || 'Multilíngue',
            description: v.description || 'Voz pré-configurada Gemini TTS.',
          });
        }
      }
      const voices = Array.from(mergedMap.values()).slice(0, 24);
      cachedDiscoveredVoices = { fetchedAt: Date.now(), voices };
      return voices;
    }
  } catch {
    // Fallback quietly to curated defaults if voice listing is unavailable
  }

  return GEMINI_DEFAULT_VOICES;
}

export async function checkGeminiCapability(): Promise<EngineCapabilityResult> {
  if (!hasGeminiApiKey()) {
    return {
      ok: false,
      reason: 'Chave GEMINI_API_KEY não configurada no servidor (Settings > Secrets).',
    };
  }
  return {
    ok: true,
    reason: 'Chave GEMINI_API_KEY configurada; disponibilidade sujeita à cota do projeto.',
  };
}

export async function synthesizeWithGeminiTtsModel(
  model: 'gemini-3.8-flash-lite-tts' | 'gemini-3.8-flash-tts',
  req: TtsSynthesisRequest,
  signal?: AbortSignal
): Promise<TtsSynthesisResult> {
  if (signal?.aborted) {
    throw new TtsPipelineError({
      category: 'NETWORK_INTERRUPTED',
      message: 'Síntese cancelada antes do envio.',
      retryable: true,
    });
  }

  const ttsAi = getTtsAiClient();
  const styleDesc =
    req.narrationStyle.trim() ||
    'Narração de audiolivro clara, natural, cadenciada e fiel ao texto escrito em português';

  try {
    const response = await ttsAi.models.generateContent({
      model,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: req.text,
              speechMetadata: {
                style: styleDesc,
              },
            },
          ],
        },
      ],
      config: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: req.voiceId || 'Kore',
            },
          },
        },
      },
    });

    const candidate = response.candidates?.[0];
    const finishReason = candidate?.finishReason;

    if (
      finishReason &&
      finishReason !== 'STOP' &&
      finishReason !== 'FINISH_REASON_UNSPECIFIED'
    ) {
      throw new TtsPipelineError({
        category: 'AUDIO_TRUNCATED',
        message: `Síntese interrompida com finishReason=${finishReason} no segmento ${req.segmentIndex + 1}.`,
        retryable: true,
      });
    }

    const part = candidate?.content?.parts?.find((p) => p.inlineData?.data);
    const base64Audio = part?.inlineData?.data;

    if (!base64Audio) {
      throw new TtsPipelineError({
        category: 'AUDIO_TRUNCATED',
        message: `O provedor TTS não retornou dados de áudio no segmento ${req.segmentIndex + 1}.`,
        retryable: true,
      });
    }

    const rawBuf = Buffer.from(base64Audio, 'base64');
    const mime = part?.inlineData?.mimeType || 'audio/wav';

    const wavBuffer =
      rawBuf.subarray(0, 4).toString('ascii') === 'RIFF'
        ? rawBuf
        : mime.includes('pcm') || mime.includes('l16')
          ? buildWavFromPcm16(rawBuf, 24000, 1, 16)
          : rawBuf;

    return {
      audioBuffer: wavBuffer,
      extension: 'wav',
      sampleRate: 24000,
    };
  } catch (err) {
    throw classifyTtsError(err);
  }
}

export async function synthesizeWithGeminiLive(
  req: TtsSynthesisRequest,
  signal?: AbortSignal
): Promise<TtsSynthesisResult> {
  const liveAi = getLiveAiClient();

  return new Promise<TtsSynthesisResult>((resolve, reject) => {
    const pcmChunks: Buffer[] = [];
    let turnCompleted = false;
    let settled = false;
    let sessionRef: { close: () => void } | null = null;

    const cleanup = () => {
      clearTimeout(timeoutId);
      if (signal) signal.removeEventListener('abort', onAbort);
      try {
        sessionRef?.close();
      } catch {
        // ignore close errors
      }
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(classifyTtsError(err));
    };

    const onAbort = () => {
      fail(
        new TtsPipelineError({
          category: 'NETWORK_INTERRUPTED',
          message: 'Sessão Live abortada.',
          retryable: true,
        })
      );
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort);
    }

    const timeoutId = setTimeout(() => {
      fail(
        new TtsPipelineError({
          category: 'STREAM_NO_TURN_END',
          message: 'Tempo limite atingido aguardando turn.end no stream Live.',
          retryable: true,
        })
      );
    }, 90_000);

    liveAi.live
      .connect({
        model: 'gemini-4-live',
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: req.voiceId || 'Kore' },
            },
          },
          systemInstruction: req.narrationStyle?.trim()
            ? `Você é um narrador profissional de audiolivros. Adote a interpretação vocal solicitada (${req.narrationStyle.trim()}), porém leia em voz alta EXATAMENTE o texto enviado pelo usuário, palavra por palavra, sem cumprimentos, sem comentários, sem resumos e sem alterações.`
            : 'Você é um narrador profissional de audiolivros. Leia em voz alta EXATAMENTE o texto enviado pelo usuário, palavra por palavra, sem cumprimentos, sem comentários, sem resumos e sem alterações.',
        },
        callbacks: {
          onmessage: (message: LiveServerMessage) => {
            if (settled) return;
            for (const part of message.serverContent?.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                pcmChunks.push(Buffer.from(part.inlineData.data, 'base64'));
              }
            }
            if (message.serverContent?.turnComplete) {
              turnCompleted = true;
              const pcm = Buffer.concat(pcmChunks);
              if (pcm.length === 0) {
                fail(
                  new TtsPipelineError({
                    category: 'AUDIO_TRUNCATED',
                    message: 'Stream Live finalizou com turn.end sem bytes de áudio.',
                    retryable: true,
                  })
                );
                return;
              }
              settled = true;
              cleanup();
              resolve({
                audioBuffer: buildWavFromPcm16(pcm, 24000, 1, 16),
                extension: 'wav',
                sampleRate: 24000,
              });
            }
          },
          onerror: (err: unknown) => {
            fail(err);
          },
          onclose: () => {
            if (!settled && !turnCompleted) {
              fail(
                new TtsPipelineError({
                  category: 'STREAM_NO_TURN_END',
                  message:
                    'Stream encerrado sem turn.end (conexão fechada antes de turnComplete).',
                  retryable: true,
                })
              );
            }
          },
        },
      })
      .then((session) => {
        sessionRef = session;
        if (settled) {
          try {
            session.close();
          } catch {
            // ignore
          }
          return;
        }
        session.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: req.text }] }],
          turnComplete: true,
        });
      })
      .catch(fail);
  });
}
