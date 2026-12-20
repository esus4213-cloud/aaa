import type {
  PiperCalibrationCandidateMetrics,
  PiperVoiceCalibrationResult,
} from '../types.ts';
import {
  ensurePiperProvisioned,
  installPiperVoiceModel,
  isPiperVoiceInstalled,
  PIPER_VOICES,
  synthesizeWithPiper,
} from '../tts/engines/piperEngine.ts';
import { inspectPiperModelProfile } from './emotionLibrary.ts';
import { normalizeTextForPiperTts } from './piperTextNormalizer.ts';

export interface WavQualityMetrics {
  sampleRate: number;
  durationSec: number;
  sizeBytes: number;
  wordCount: number;
  wordsPerMinute: number;
  rmsLevel: number;
  peakDb: number;
  headroomDb: number;
  clipCount: number;
  silenceRatio: number;
  stabilityScore: number;
}

export function analyzeWavMetrics(wavBuf: Buffer, spokenText: string): WavQualityMetrics {
  const words = spokenText
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;

  if (wavBuf.length < 46 || wavBuf.subarray(0, 4).toString('ascii') !== 'RIFF') {
    return {
      sampleRate: 0,
      durationSec: 0,
      sizeBytes: wavBuf.length,
      wordCount: words,
      wordsPerMinute: 0,
      rmsLevel: 0,
      peakDb: -96,
      headroomDb: 96,
      clipCount: 0,
      silenceRatio: 1,
      stabilityScore: 0,
    };
  }

  const sampleRate = wavBuf.readUInt32LE(24) || 16000;
  let offset = 12;
  let dataOffset = -1;
  let dataSize = 0;
  while (offset + 8 <= wavBuf.length) {
    const id = wavBuf.subarray(offset, offset + 4).toString('ascii');
    const size = wavBuf.readUInt32LE(offset + 4);
    if (id === 'data') {
      dataOffset = offset + 8;
      dataSize = Math.min(size, wavBuf.length - dataOffset);
      break;
    }
    offset += 8 + size + (size % 2);
  }

  if (dataOffset < 0 || dataSize < 2) {
    return {
      sampleRate,
      durationSec: 0,
      sizeBytes: wavBuf.length,
      wordCount: words,
      wordsPerMinute: 0,
      rmsLevel: 0,
      peakDb: -96,
      headroomDb: 96,
      clipCount: 0,
      silenceRatio: 1,
      stabilityScore: 0,
    };
  }

  const sampleCount = Math.floor(dataSize / 2);
  let sumSq = 0;
  let maxAbs = 0;
  let clipCount = 0;
  let silentSamples = 0;

  for (let i = 0; i < sampleCount; i++) {
    const raw = wavBuf.readInt16LE(dataOffset + i * 2);
    const absRaw = Math.abs(raw);
    if (absRaw >= 32750) clipCount++;
    if (absRaw < 180) silentSamples++;
    const norm = raw / 32768;
    const absNorm = Math.abs(norm);
    if (absNorm > maxAbs) maxAbs = absNorm;
    sumSq += norm * norm;
  }

  const durationSec = Number((sampleCount / sampleRate).toFixed(2));
  const rmsLevel = Number(Math.sqrt(sumSq / Math.max(1, sampleCount)).toFixed(4));
  const peakDb = Number((maxAbs > 0 ? 20 * Math.log10(maxAbs) : -96).toFixed(2));
  const headroomDb = Number((0 - peakDb).toFixed(2));
  const silenceRatio = Number((silentSamples / Math.max(1, sampleCount)).toFixed(3));
  const wordsPerMinute =
    durationSec > 0.25 ? Math.round((words / durationSec) * 60) : 0;

  // Score combines clipping safety, balanced speech pace (125-175 WPM), clean RMS, and non-excessive silence
  let score = 100;
  if (clipCount > 0) score -= Math.min(35, clipCount * 4);
  if (peakDb > -0.4) score -= 12;
  if (rmsLevel < 0.02) score -= 25;
  if (rmsLevel > 0.22) score -= 10;
  if (wordsPerMinute > 0) {
    const paceDist = Math.abs(wordsPerMinute - 148);
    score -= Math.min(24, Math.round(paceDist * 0.3));
  }
  if (silenceRatio > 0.55) score -= 15;
  score = Math.max(0, Math.min(100, score));

  return {
    sampleRate,
    durationSec,
    sizeBytes: wavBuf.length,
    wordCount: words,
    wordsPerMinute,
    rmsLevel,
    peakDb,
    headroomDb,
    clipCount,
    silenceRatio,
    stabilityScore: score,
  };
}

export async function runPiperVoiceCalibration(params: {
  voiceId: string;
  sampleText?: string;
}): Promise<PiperVoiceCalibrationResult> {
  const spec = PIPER_VOICES.find((v) => v.id === params.voiceId) ?? PIPER_VOICES[0];

  const prov = await ensurePiperProvisioned(true);
  if (!prov.ok) {
    throw new Error(prov.message);
  }
  if (!isPiperVoiceInstalled(spec.id)) {
    await installPiperVoiceModel(spec.id);
  }

  const modelProfile = inspectPiperModelProfile(spec.id);
  const [minLen, maxLen] = modelProfile?.recommendedLengthScaleRange ?? [0.88, 1.24];
  const [minNoise, maxNoise] = modelProfile?.recommendedNoiseScaleRange ?? [0.55, 0.78];
  const [minW, maxW] = modelProfile?.recommendedNoiseWRange ?? [0.68, 0.9];

  const clamp = (v: number, min: number, max: number) =>
    Number(Math.max(min, Math.min(max, v)).toFixed(3));

  const rawText =
    params.sampleText?.trim() ||
    (spec.language.startsWith('en')
      ? 'At dusk, the harbor fell silent; forty-two lanterns flickered along the stone pier as Clara whispered a quiet question.'
      : 'Ao cair da tarde, o cais mergulhou em silêncio. Em 14/05/1928, quarenta e duas lanternas ainda brilhavam — mas quem ousaria abrir a porta?');

  const normalized = normalizeTextForPiperTts({
    text: rawText,
    language: spec.language,
    enableNumbersAndDates: true,
  });

  const candidatePresets = [
    {
      candidateId: 'equilibrado_natural',
      label: 'Equilibrado Natural',
      description: 'Leitura humana limpa e confortável para capítulos longos.',
      lengthScale: clamp(1.0, minLen, maxLen),
      noiseScale: clamp(0.64, minNoise, maxNoise),
      noiseW: clamp(0.77, minW, maxW),
      sentenceSilence: 0.28,
    },
    {
      candidateId: 'literario_articulado',
      label: 'Literário Articulado',
      description: 'Cadência levemente espaçada favorecendo clareza em descrições ricas.',
      lengthScale: clamp(1.05, minLen, maxLen),
      noiseScale: clamp(0.62, minNoise, maxNoise),
      noiseW: clamp(0.75, minW, maxW),
      sentenceSilence: 0.34,
    },
    {
      candidateId: 'expressivo_suave',
      label: 'Expressivo Controlado',
      description: 'Maior variação prosódica em diálogos mantendo estabilidade.',
      lengthScale: clamp(0.98, minLen, maxLen),
      noiseScale: clamp(0.71, minNoise, maxNoise),
      noiseW: clamp(0.83, minW, maxW),
      sentenceSilence: 0.27,
    },
    {
      candidateId: 'suspense_cadenciado',
      label: 'Suspense Cadenciado',
      description: 'Ritmo firme com pausas maiores entre orações e frases finais.',
      lengthScale: clamp(1.09, minLen, maxLen),
      noiseScale: clamp(0.67, minNoise, maxNoise),
      noiseW: clamp(0.8, minW, maxW),
      sentenceSilence: 0.42,
    },
  ];

  const candidates: PiperCalibrationCandidateMetrics[] = [];
  for (const preset of candidatePresets) {
    const res = await synthesizeWithPiper({
      providerId: 'piper-local-tts',
      voiceId: spec.id,
      narrationStyle: preset.label,
      text: normalized.textForTts,
      segmentIndex: 0,
      chapterTitle: 'Calibração',
      language: spec.language,
      piperParams: {
        lengthScale: preset.lengthScale,
        noiseScale: preset.noiseScale,
        noiseW: preset.noiseW,
        sentenceSilence: preset.sentenceSilence,
      },
    });

    const metrics = analyzeWavMetrics(res.audioBuffer, rawText);
    candidates.push({
      candidateId: preset.candidateId,
      label: preset.label,
      description: preset.description,
      lengthScale: preset.lengthScale,
      noiseScale: preset.noiseScale,
      noiseW: preset.noiseW,
      sentenceSilence: preset.sentenceSilence,
      durationSec: metrics.durationSec,
      wordsPerMinute: metrics.wordsPerMinute,
      rmsLevel: metrics.rmsLevel,
      peakDb: metrics.peakDb,
      headroomDb: metrics.headroomDb,
      clipCount: metrics.clipCount,
      silenceRatio: metrics.silenceRatio,
      stabilityScore: metrics.stabilityScore,
      sizeBytes: metrics.sizeBytes,
      audioBase64: res.audioBuffer.toString('base64'),
    });
  }

  const ranked = [...candidates].sort((a, b) => b.stabilityScore - a.stabilityScore);
  const winner = ranked[0] ?? candidates[0];

  return {
    voiceId: spec.id,
    testedAt: new Date().toISOString(),
    sampleText: rawText,
    selectedCandidateId: winner.candidateId,
    selectedParams: {
      lengthScale: winner.lengthScale,
      noiseScale: winner.noiseScale,
      noiseW: winner.noiseW,
      sentenceSilence: winner.sentenceSilence,
    },
    candidates,
    recommendationNote: `${winner.label} obteve pontuação ${winner.stabilityScore}/100 (${winner.wordsPerMinute} ppm, pico ${winner.peakDb} dBFS, ${winner.clipCount} cortes).`,
  };
}
