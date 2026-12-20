import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateSegmentAudioFile } from '../audio/audioValidator.ts';
import { runFfmpeg } from '../media/ffmpegResolver.ts';
import type { PiperSynthesisParams, TtsProviderAdapter } from '../tts/engines/types.ts';
import type {
  BookRecord,
  EngineDirectionCapabilities,
  NarrativeBeat,
  NarrativeDirectionPlan,
  NarrativeDirectionSettings,
  NarrativeMemory,
  NaturalnessIssue,
  NaturalnessReport,
  PiperStudioConfig,
  PronunciationEntry,
  SegmentRecord,
  TtsProviderInfo,
} from '../types.ts';
import {
  DEFAULT_DIRECTION_SETTINGS,
  getEmotionPreset,
  getEngineDirectionCapabilities,
  getNarrationStyle,
  getNarratorProfile,
  NARRATION_STYLES,
} from './emotionLibrary.ts';
import { analyzeBookNarrativeDirection } from './literaryAnalyzer.ts';
import {
  polishSegmentWavBuffer,
  processDirectedPcm16Chunk,
} from './piperAudioPolish.ts';
import { analyzeWavMetrics, type WavQualityMetrics } from './piperCalibrator.ts';
import { planPiperMusicalUtterances } from './piperPerformanceEngine.ts';
import { normalizeTextForPiperTts } from './piperTextNormalizer.ts';
import { applyPronunciationDictionaryForEngine } from './pronunciationDict.ts';

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function readWavSampleRate(wavBuf: Buffer): number {
  if (wavBuf.length < 28 || wavBuf.subarray(0, 4).toString('ascii') !== 'RIFF') return 0;
  return wavBuf.readUInt32LE(24);
}

function computePcm16WavRms(wavBuf: Buffer): number {
  if (wavBuf.length < 46 || wavBuf.subarray(0, 4).toString('ascii') !== 'RIFF') return 0;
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
  if (dataOffset < 0 || dataSize < 2) return 0;
  const sampleCount = Math.floor(dataSize / 2);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const s = wavBuf.readInt16LE(dataOffset + i * 2) / 32768;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / Math.max(1, sampleCount));
}

function getTmpDirectionDir(): string {
  const dir = path.resolve(process.cwd(), 'data', 'direction_tmp');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function computeWavDurationSec(wavBuf: Buffer): number {
  if (wavBuf.length < 46 || wavBuf.subarray(0, 4).toString('ascii') !== 'RIFF') return 0;
  const sr = wavBuf.readUInt32LE(24) || 16000;
  let offset = 12;
  while (offset + 8 <= wavBuf.length) {
    const id = wavBuf.subarray(offset, offset + 4).toString('ascii');
    const size = wavBuf.readUInt32LE(offset + 4);
    if (id === 'data') {
      const bytes = Math.min(size, wavBuf.length - (offset + 8));
      return bytes / (sr * 2);
    }
    offset += 8 + size + (size % 2);
  }
  return 0;
}

function extractPcm16DataSlice(
  wavBuf: Buffer
): { sampleRate: number; channels: number; pcm: Buffer } | null {
  if (wavBuf.length < 44 || wavBuf.subarray(0, 4).toString('ascii') !== 'RIFF') {
    return null;
  }
  const channels = wavBuf.readUInt16LE(22) || 1;
  const sampleRate = wavBuf.readUInt32LE(24) || 16000;
  const bitsPerSample = wavBuf.readUInt16LE(34) || 16;
  if (channels !== 1 || bitsPerSample !== 16) return null;

  let offset = 12;
  while (offset + 8 <= wavBuf.length) {
    const id = wavBuf.subarray(offset, offset + 4).toString('ascii');
    const size = wavBuf.readUInt32LE(offset + 4);
    if (id === 'data') {
      const start = offset + 8;
      const byteLen = Math.min(size, wavBuf.length - start);
      const evenLen = byteLen - (byteLen % 2);
      return {
        sampleRate,
        channels,
        pcm: wavBuf.subarray(start, start + evenLen),
      };
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

function buildPcm16WavBuffer(pcmChunks: Buffer[], sampleRate: number): Buffer {
  const totalDataBytes = pcmChunks.reduce((s, c) => s + c.length, 0);
  const out = Buffer.allocUnsafe(44 + totalDataBytes);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + totalDataBytes, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // PCM
  out.writeUInt16LE(1, 22); // mono
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(totalDataBytes, 40);
  let cursor = 44;
  for (const chunk of pcmChunks) {
    chunk.copy(out, cursor);
    cursor += chunk.length;
  }
  return out;
}

function processBeatPcm16InMemory(params: {
  pcm: Buffer;
  sampleRate: number;
  pauseBeforeMs: number;
  pauseAfterMs: number;
  gainLinear: number;
}): Buffer {
  const { pcm, sampleRate, pauseBeforeMs, pauseAfterMs, gainLinear } = params;
  const sampleCount = Math.floor(pcm.length / 2);
  const beforeSec = Math.max(0, Math.min(1.5, pauseBeforeMs / 1000));
  const afterSec = Math.max(0, Math.min(1.8, pauseAfterMs / 1000));
  const beforeSamples = Math.round(beforeSec * sampleRate);
  const afterSamples = Math.round(afterSec * sampleRate);
  const totalSamples = beforeSamples + sampleCount + afterSamples;
  const outPcm = Buffer.alloc(totalSamples * 2);

  const fadeInSamples = Math.min(sampleCount, Math.round(0.005 * sampleRate));
  const fadeOutSamples = sampleCount > Math.round(0.08 * sampleRate)
    ? Math.min(sampleCount, Math.round(0.006 * sampleRate))
    : 0;

  const outOffsetBytes = beforeSamples * 2;
  for (let i = 0; i < sampleCount; i++) {
    let val = pcm.readInt16LE(i * 2) * gainLinear;
    if (fadeInSamples > 0 && i < fadeInSamples) {
      val *= i / fadeInSamples;
    } else if (fadeOutSamples > 0 && i >= sampleCount - fadeOutSamples) {
      val *= Math.max(0, (sampleCount - 1 - i) / fadeOutSamples);
    }
    const clamped = val > 32767 ? 32767 : val < -32768 ? -32768 : Math.round(val);
    outPcm.writeInt16LE(clamped, outOffsetBytes + i * 2);
  }
  return outPcm;
}

async function applySinglePassLimiterOrResample(params: {
  inputWavBuf: Buffer;
  sampleRate: number;
  enableLimiter: boolean;
}): Promise<Buffer> {
  if (!params.enableLimiter) {
    return params.inputWavBuf;
  }
  const tmpDir = getTmpDirectionDir();
  const id = crypto.randomUUID().slice(0, 10);
  const inPath = path.join(tmpDir, `lim_in_${id}.wav`);
  const outPath = path.join(tmpDir, `lim_out_${id}.wav`);
  try {
    fs.writeFileSync(inPath, params.inputWavBuf);
    await runFfmpeg([
      '-y',
      '-i',
      inPath,
      '-af',
      'alimiter=limit=0.92:attack=5:release=50:level=disabled',
      '-ar',
      String(params.sampleRate || 22050),
      '-ac',
      '1',
      '-c:a',
      'pcm_s16le',
      outPath,
    ]);
    return fs.readFileSync(outPath);
  } catch {
    return params.inputWavBuf;
  } finally {
    try {
      if (fs.existsSync(inPath)) fs.unlinkSync(inPath);
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    } catch {
      // ignore
    }
  }
}

async function applySilenceAndFadeToWav(params: {
  inputWavBuf: Buffer;
  pauseBeforeMs: number;
  pauseAfterMs: number;
  sampleRate: number;
  enableLimiter?: boolean;
}): Promise<Buffer> {
  const beforeSec = Math.max(0, Math.min(1.5, params.pauseBeforeMs / 1000));
  const afterSec = Math.max(0, Math.min(1.8, params.pauseAfterMs / 1000));
  const useLimiter = params.enableLimiter !== false;

  if (beforeSec < 0.06 && afterSec < 0.06 && !useLimiter) {
    return params.inputWavBuf;
  }

  const parsed = extractPcm16DataSlice(params.inputWavBuf);
  if (parsed && parsed.sampleRate === (params.sampleRate || parsed.sampleRate)) {
    const outPcm = processBeatPcm16InMemory({
      pcm: parsed.pcm,
      sampleRate: parsed.sampleRate,
      pauseBeforeMs: params.pauseBeforeMs,
      pauseAfterMs: params.pauseAfterMs,
      gainLinear: 1.0,
    });
    const combinedWav = buildPcm16WavBuffer([outPcm], parsed.sampleRate);
    return applySinglePassLimiterOrResample({
      inputWavBuf: combinedWav,
      sampleRate: parsed.sampleRate,
      enableLimiter: useLimiter,
    });
  }

  // Fallback to FFmpeg only for non-PCM16 or sample-rate mismatch inputs
  const tmpDir = getTmpDirectionDir();
  const id = crypto.randomUUID().slice(0, 10);
  const inPath = path.join(tmpDir, `in_${id}.wav`);
  const outPath = path.join(tmpDir, `out_${id}.wav`);

  try {
    fs.writeFileSync(inPath, params.inputWavBuf);
    const rawDur = computeWavDurationSec(params.inputWavBuf);
    const delayMs = Math.round(beforeSec * 1000);
    const filterParts: string[] = [];

    filterParts.push('afade=t=in:st=0:d=0.005');
    if (rawDur > 0.08) {
      filterParts.push(`afade=t=out:st=${Math.max(0.01, rawDur - 0.006).toFixed(3)}:d=0.006`);
    }
    if (useLimiter) {
      filterParts.push('alimiter=limit=0.92:attack=5:release=50:level=disabled');
    }
    if (delayMs > 0) {
      filterParts.push(`adelay=${delayMs}:all=1`);
    }
    if (afterSec > 0) {
      filterParts.push(`apad=pad_dur=${afterSec.toFixed(3)}`);
    }

    await runFfmpeg([
      '-y',
      '-i',
      inPath,
      '-af',
      filterParts.join(','),
      '-ar',
      String(params.sampleRate || 22050),
      '-ac',
      '1',
      '-c:a',
      'pcm_s16le',
      outPath,
    ]);

    return fs.readFileSync(outPath);
  } catch {
    return params.inputWavBuf;
  } finally {
    try {
      if (fs.existsSync(inPath)) fs.unlinkSync(inPath);
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    } catch {
      // ignore
    }
  }
}

async function stitchDirectedBeatWavs(params: {
  beatBuffers: Array<{
    wavBuf: Buffer;
    pauseBeforeMs: number;
    pauseAfterMs: number;
    intensity?: number;
    trimTechnicalSilence?: boolean;
  }>;
  sampleRate: number;
  targetRms?: number;
  emotionalTransitions?: boolean;
  enableLimiter?: boolean;
  enablePolish?: boolean;
  masteringPreset?: string | null;
}): Promise<Buffer> {
  // Fast path: process & stitch ALL uniform-rate PCM16 WAVs (1 or many) in pure Node memory
  // so uniform RMS normalization & technical silence trimming apply identically across every segment!
  const parsedBeats = params.beatBuffers.map((b) => extractPcm16DataSlice(b.wavBuf));
  const uniformRate = parsedBeats[0]?.sampleRate || params.sampleRate;
  const canFastStitch = parsedBeats.every(
    (p): p is { sampleRate: number; channels: number; pcm: Buffer } =>
      Boolean(p && p.sampleRate === uniformRate)
  );

  if (canFastStitch) {
    const pcmChunks: Buffer[] = [];
    for (let i = 0; i < params.beatBuffers.length; i++) {
      const item = params.beatBuffers[i];
      const parsed = parsedBeats[i];
      const rawRms = computePcm16WavRms(item.wavBuf);
      let gainDb = 0;
      if (rawRms > 0.008 && params.targetRms && params.targetRms > 0.01) {
        const ratio = params.targetRms / rawRms;
        gainDb = clamp(20 * Math.log10(ratio), -4.5, 4.5);
      }
      if (params.emotionalTransitions && typeof item.intensity === 'number') {
        const contourDb = clamp((item.intensity - 0.52) * 1.8, -0.85, 0.75);
        gainDb = clamp(gainDb + contourDb, -5.0, 5.0);
      }
      const gainLinear = Math.abs(gainDb) >= 0.3 ? Math.pow(10, gainDb / 20) : 1.0;

      pcmChunks.push(
        processDirectedPcm16Chunk({
          pcm: parsed.pcm,
          sampleRate: uniformRate,
          pauseBeforeMs: item.pauseBeforeMs,
          pauseAfterMs: item.pauseAfterMs,
          gainLinear,
          trimTechnicalSilence: Boolean(item.trimTechnicalSilence),
        })
      );
    }

    const stitchedWav = buildPcm16WavBuffer(pcmChunks, uniformRate);
    return polishSegmentWavBuffer({
      inputWavBuf: stitchedWav,
      sampleRate: uniformRate,
      enablePolish: params.enablePolish !== false,
      enableLimiter: params.enableLimiter !== false,
      masteringPreset: params.masteringPreset,
    });
  }

  if (params.beatBuffers.length === 1) {
    const padded = await applySilenceAndFadeToWav({
      inputWavBuf: params.beatBuffers[0].wavBuf,
      pauseBeforeMs: params.beatBuffers[0].pauseBeforeMs,
      pauseAfterMs: params.beatBuffers[0].pauseAfterMs,
      sampleRate: params.sampleRate,
      enableLimiter: params.enableLimiter,
    });
    if (params.masteringPreset && params.masteringPreset !== 'natural' && params.masteringPreset !== 'standard') {
      return polishSegmentWavBuffer({
        inputWavBuf: padded,
        sampleRate: params.sampleRate,
        enablePolish: params.enablePolish !== false,
        enableLimiter: params.enableLimiter !== false,
        masteringPreset: params.masteringPreset,
      });
    }
    return padded;
  }

  // Slow FFmpeg concat fallback ONLY when mixing distinct sample rates across speakers/models
  const tmpDir = getTmpDirectionDir();
  const batchId = crypto.randomUUID().slice(0, 10);
  const createdFiles: string[] = [];
  const concatLines: string[] = [];

  try {
    for (let i = 0; i < params.beatBuffers.length; i++) {
      const item = params.beatBuffers[i];
      const padded = await applySilenceAndFadeToWav({
        inputWavBuf: item.wavBuf,
        pauseBeforeMs: item.pauseBeforeMs,
        pauseAfterMs: item.pauseAfterMs,
        sampleRate: params.sampleRate,
        enableLimiter: false,
      });

      const partPath = path.join(tmpDir, `beat_${batchId}_${i}.wav`);
      const normPath = path.join(tmpDir, `norm_${batchId}_${i}.wav`);
      fs.writeFileSync(partPath, padded);
      createdFiles.push(partPath);

      const rawRms = computePcm16WavRms(padded);
      let gainDb = 0;
      if (rawRms > 0.008 && params.targetRms && params.targetRms > 0.01) {
        const ratio = params.targetRms / rawRms;
        gainDb = clamp(20 * Math.log10(ratio), -3.5, 3.5);
      }

      if (params.emotionalTransitions && typeof item.intensity === 'number') {
        const contourDb = clamp((item.intensity - 0.52) * 2.0, -0.9, 0.8);
        gainDb = clamp(gainDb + contourDb, -4.0, 4.0);
      }

      const partRate = readWavSampleRate(padded);
      const needsResample = partRate > 0 && partRate !== params.sampleRate;
      const afChain: string[] = [];
      if (Math.abs(gainDb) >= 0.35) {
        afChain.push(`volume=${gainDb.toFixed(2)}dB`);
      }

      if (afChain.length > 0 || needsResample) {
        const args = ['-y', '-i', partPath];
        if (afChain.length > 0) {
          args.push('-af', afChain.join(','));
        }
        args.push('-ar', String(params.sampleRate), '-ac', '1', '-c:a', 'pcm_s16le', normPath);
        await runFfmpeg(args);
        createdFiles.push(normPath);
        concatLines.push(`file '${normPath.replace(/'/g, "'\\''")}'`);
      } else {
        concatLines.push(`file '${partPath.replace(/'/g, "'\\''")}'`);
      }
    }

    const listPath = path.join(tmpDir, `list_${batchId}.txt`);
    const outPath = path.join(tmpDir, `stitched_${batchId}.wav`);
    fs.writeFileSync(listPath, concatLines.join('\n'), 'utf8');
    createdFiles.push(listPath, outPath);

    await runFfmpeg([
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      listPath,
      '-ar',
      String(params.sampleRate),
      '-ac',
      '1',
      '-c:a',
      'pcm_s16le',
      outPath,
    ]);

    const stitched = fs.readFileSync(outPath);
    const limited = await applySinglePassLimiterOrResample({
      inputWavBuf: stitched,
      sampleRate: params.sampleRate,
      enableLimiter: params.enableLimiter !== false,
    });
    if (params.masteringPreset && params.masteringPreset !== 'natural' && params.masteringPreset !== 'standard') {
      return polishSegmentWavBuffer({
        inputWavBuf: limited,
        sampleRate: params.sampleRate,
        enablePolish: params.enablePolish !== false,
        enableLimiter: params.enableLimiter !== false,
        masteringPreset: params.masteringPreset,
      });
    }
    return limited;
  } finally {
    for (const f of createdFiles) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {
        // ignore
      }
    }
  }
}

const flattenedPlanBeatsCache = new WeakMap<
  NarrativeDirectionPlan,
  Array<{ sceneEmotion: string; beat: NarrativeBeat }>
>();

function getFlattenedPlanBeats(plan: NarrativeDirectionPlan) {
  let cached = flattenedPlanBeatsCache.get(plan);
  if (!cached) {
    cached = plan.scenes.flatMap((sc) =>
      sc.beats.map((b) => ({
        sceneEmotion: sc.emotionLabel,
        beat: b,
      }))
    );
    flattenedPlanBeatsCache.set(plan, cached);
  }
  return cached;
}

function resolveSegmentBeats(params: {
  segmentText: string;
  plan: NarrativeDirectionPlan | null;
  settings: NarrativeDirectionSettings;
  narrationSpeed: number;
}): {
  beats: NarrativeBeat[];
  sceneLabel: string;
  emotionId: string;
} {
  const { segmentText, plan, settings, narrationSpeed } = params;
  const paragraphs = segmentText
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (!plan || plan.scenes.length === 0) {
    // Clean single-beat contextual fallback preserving 100% of text
    const emotion = getEmotionPreset('calmaria');
    const profile = getNarratorProfile(settings.narratorProfile);
    const lengthScale = clamp(
      profile.baseLengthScale / Math.max(0.75, narrationSpeed || 1),
      0.84,
      1.26
    );
    return {
      sceneLabel: emotion.label,
      emotionId: emotion.id,
      beats: [
        {
          beatIndex: 0,
          startChar: 0,
          endChar: segmentText.length,
          text: segmentText,
          isDialogue: /^[—–\-"“«]/.test(segmentText.trim()),
          speaker: 'Narrador',
          speakerConfidence: 'narrator_fallback',
          emotionId: emotion.id,
          intensity: emotion.intensityWeight,
          suspenseStage: 'normal',
          pauseBeforeMs: 0,
          pauseAfterMs: settings.resources.interpretativePauses ? 180 : 0,
          lengthScale,
          noiseScale: profile.baseNoiseScale,
          noiseW: profile.baseNoiseW,
          sentenceSilenceSec: profile.baseSentenceSilenceSec,
          useBreathCue: false,
          useWhisperCue: false,
          actingInstruction: `${profile.geminiPersonaCue}; ${emotion.geminiActingCue}`,
        },
      ],
    };
  }

  // Match each paragraph in segmentText to its closest planned beat using cached flattened list
  const allBeats = getFlattenedPlanBeats(plan);

  const matchedGroups: Array<{ beat: NarrativeBeat; text: string; sceneEmotion: string }> = [];
  let searchCursor = 0;

  for (const para of paragraphs.length > 0 ? paragraphs : [segmentText]) {
    const snippet = para.slice(0, Math.min(48, para.length)).trim();
    let foundIdx = -1;

    for (let i = searchCursor; i < allBeats.length; i++) {
      if (allBeats[i].beat.text.includes(snippet) || para.includes(allBeats[i].beat.text.slice(0, 32))) {
        foundIdx = i;
        break;
      }
    }
    if (foundIdx === -1) {
      for (let i = 0; i < searchCursor && i < allBeats.length; i++) {
        if (allBeats[i].beat.text.includes(snippet)) {
          foundIdx = i;
          break;
        }
      }
    }

    const chosen = foundIdx >= 0 ? allBeats[foundIdx] : allBeats[Math.min(searchCursor, allBeats.length - 1)];
    if (foundIdx >= 0) searchCursor = foundIdx + 1;

    const baseBeat = chosen.beat;
    const adjustedLengthScale = Number(
      clamp(baseBeat.lengthScale / Math.max(0.75, narrationSpeed || 1), 0.84, 1.26).toFixed(3)
    );

    const cloned: NarrativeBeat = {
      ...baseBeat,
      text: para,
      lengthScale: adjustedLengthScale,
    };

    // Merge consecutive paragraphs with identical speaker & very close prosody so TTS reads longer, natural phrases without micro-cuts
    const prev = matchedGroups[matchedGroups.length - 1];
    if (
      prev &&
      prev.beat.speaker === cloned.speaker &&
      prev.beat.emotionId === cloned.emotionId &&
      prev.beat.useWhisperCue === cloned.useWhisperCue &&
      Math.abs(prev.beat.lengthScale - cloned.lengthScale) <= 0.035 &&
      prev.text.length + cloned.text.length < 750
    ) {
      prev.text = `${prev.text}\n${cloned.text}`;
      prev.beat.pauseAfterMs = cloned.pauseAfterMs;
    } else {
      matchedGroups.push({
        beat: cloned,
        text: para,
        sceneEmotion: chosen.sceneEmotion,
      });
    }
  }

  return {
    sceneLabel: matchedGroups[0]?.sceneEmotion || 'Natural',
    emotionId: matchedGroups[0]?.beat.emotionId || 'calmaria',
    beats: matchedGroups.map((g, idx) => ({ ...g.beat, beatIndex: idx, text: g.text })),
  };
}

function buildSafePiperParams(
  beat: NarrativeBeat,
  capabilities: EngineDirectionCapabilities,
  speakerId?: number
): PiperSynthesisParams {
  const profile = capabilities.piperProfile;
  const [minLen, maxLen] = profile?.recommendedLengthScaleRange ?? [0.85, 1.26];
  const [minNoise, maxNoise] = profile?.recommendedNoiseScaleRange ?? [0.5, 0.85];
  const [minW, maxW] = profile?.recommendedNoiseWRange ?? [0.6, 0.92];
  const [minSil, maxSil] = profile?.recommendedSentenceSilenceRange ?? [0.15, 0.72];

  const params: PiperSynthesisParams = {
    lengthScale: Number(clamp(beat.lengthScale, minLen, maxLen).toFixed(3)),
    noiseScale: Number(clamp(beat.noiseScale, minNoise, maxNoise).toFixed(3)),
    noiseW: Number(clamp(beat.noiseW, minW, maxW).toFixed(3)),
    sentenceSilence: Number(clamp(beat.sentenceSilenceSec, minSil, maxSil).toFixed(2)),
  };

  if (capabilities.supportsMultiSpeaker && typeof speakerId === 'number' && speakerId >= 0) {
    params.speakerId = speakerId;
  }

  return params;
}

export async function synthesizeDirectedSegment(params: {
  segment: SegmentRecord;
  provider: TtsProviderAdapter;
  providerInfo: TtsProviderInfo;
  defaultVoiceId: string;
  baseNarrationStyle: string;
  narrationSpeed: number;
  language: string;
  directionSettings: NarrativeDirectionSettings;
  plan: NarrativeDirectionPlan | null;
  pronunciations: PronunciationEntry[];
  jobCharacters: Array<{ name: string; role: string; voiceId: string; voiceName: string }>;
  masteringPreset?: string | null;
  signal?: AbortSignal;
}): Promise<{
  audioBuffer: Buffer;
  extension: 'wav' | 'mp3';
  sampleRate: number;
  appliedSummary: string;
  insertedPauseMs: number;
  appliedPronunciationTerms: string[];
  updatedMemory?: NarrativeMemory;
}> {
  const {
    segment,
    provider,
    providerInfo,
    defaultVoiceId,
    baseNarrationStyle,
    narrationSpeed,
    language,
    directionSettings,
    plan,
    pronunciations,
    jobCharacters,
    masteringPreset,
    signal,
  } = params;

  const capabilities = getEngineDirectionCapabilities({
    providerId: providerInfo.id,
    providerName: providerInfo.name,
    engineType: providerInfo.engineType,
    voiceId: defaultVoiceId,
  });

  const resolved = resolveSegmentBeats({
    segmentText: segment.textContent,
    plan,
    settings: directionSettings,
    narrationSpeed,
  });

  const appliedTermsSet = new Set<string>();
  const beatBuffers: Array<{
    wavBuf: Buffer;
    pauseBeforeMs: number;
    pauseAfterMs: number;
    intensity?: number;
    trimTechnicalSilence?: boolean;
  }> = [];
  let totalInsertedPauseMs = 0;
  let lastSampleRate = providerInfo.sampleRateHz || 22050;

  // Map character voice assignments & per-character base speeds cleanly
  const charVoiceMap = new Map<string, string>();
  const charSpeedMap = new Map<string, number>();
  for (const jc of jobCharacters) {
    charVoiceMap.set(jc.name.toLowerCase(), jc.voiceId);
  }
  if (plan) {
    for (const cp of plan.characters) {
      if (!charVoiceMap.has(cp.name.toLowerCase())) {
        charVoiceMap.set(cp.name.toLowerCase(), cp.assignedVoiceId);
      }
      if (cp.baseSpeed && cp.baseSpeed > 0.7 && cp.baseSpeed < 1.35) {
        charSpeedMap.set(cp.name.toLowerCase(), cp.baseSpeed);
      }
    }
  }

  const useNumberNorm = directionSettings.piperAdvancedParams?.normalizeNumbersAndDates !== false;
  const isPiperDirected =
    providerInfo.engineType === 'piper_local' &&
    directionSettings.actingMode !== 'off' &&
    directionSettings.userMode !== 'simples';

  for (const beat of resolved.beats) {
    let voiceToUse = defaultVoiceId;
    let piperSpeakerId: number | undefined;

    if (directionSettings.fidelity.consistentCharacters && beat.isDialogue && beat.speaker !== 'Narrador') {
      const mapped = charVoiceMap.get(beat.speaker.toLowerCase());
      if (mapped) {
        if (providerInfo.engineType === 'gemini_cloud') {
          const validGeminiVoice = providerInfo.voices.some((v) => v.id === mapped);
          if (validGeminiVoice) voiceToUse = mapped;
        } else if (providerInfo.engineType === 'piper_local') {
          const validInstalledPiperVoice = providerInfo.voices.some(
            (v) => v.id === mapped && v.installed !== false
          );
          if (validInstalledPiperVoice && mapped !== defaultVoiceId) {
            voiceToUse = mapped;
          }
          if (capabilities.supportsMultiSpeaker && capabilities.piperProfile) {
            const spk = capabilities.piperProfile.speakerMap[beat.speaker];
            if (typeof spk === 'number') piperSpeakerId = spk;
          }
        }
      }
    }

    const charSpeed = charSpeedMap.get(beat.speaker.toLowerCase());
    const beatForSynth: NarrativeBeat =
      charSpeed && Math.abs(charSpeed - 1.0) >= 0.02
        ? {
            ...beat,
            lengthScale: Number(clamp(beat.lengthScale / charSpeed, 0.84, 1.26).toFixed(3)),
          }
        : beat;

    const effectiveCapabilities =
      providerInfo.engineType === 'piper_local' && voiceToUse !== defaultVoiceId
        ? getEngineDirectionCapabilities({
            providerId: providerInfo.id,
            providerName: providerInfo.name,
            engineType: providerInfo.engineType,
            voiceId: voiceToUse,
          })
        : capabilities;

    const styleParts = [baseNarrationStyle.trim(), beatForSynth.actingInstruction.trim()].filter(
      Boolean
    );
    const effectiveNarrationStyle = styleParts.join(' · ');

    if (providerInfo.engineType === 'piper_local') {
      const musicalUtterances = planPiperMusicalUtterances({
        beat: beatForSynth,
        settings: directionSettings,
        modelProfile: effectiveCapabilities.piperProfile ?? null,
        speakerId: effectiveCapabilities.supportsMultiSpeaker ? piperSpeakerId : undefined,
      });

      for (const utt of musicalUtterances) {
        const normRes = normalizeTextForPiperTts({
          text: utt.text,
          language,
          pronunciations,
          enableNumbersAndDates: useNumberNorm,
          isDialogue: beatForSynth.isDialogue && utt.role !== 'attribution',
          dialogueTurnType: utt.role === 'question' ? 'question' : beatForSynth.dialogueTurnType,
        });
        for (const term of normRes.appliedPronunciationTerms) appliedTermsSet.add(term);

        const synthResult = await provider.synthesize(
          {
            providerId: providerInfo.id,
            voiceId: voiceToUse,
            narrationStyle: effectiveNarrationStyle,
            text: normRes.textForTts,
            segmentIndex: segment.segmentIndex,
            chapterTitle: segment.chapterTitle,
            language,
            piperParams: utt.piperParams ?? buildSafePiperParams(beatForSynth, effectiveCapabilities, piperSpeakerId),
            actingCue: beatForSynth.actingInstruction,
          },
          signal
        );

        lastSampleRate = synthResult.sampleRate || lastSampleRate;
        const pauseBeforeMs = isPiperDirected ? utt.pauseBeforeMs : 0;
        const pauseAfterMs = isPiperDirected ? utt.pauseAfterMs : 0;
        totalInsertedPauseMs += pauseBeforeMs + pauseAfterMs;

        beatBuffers.push({
          wavBuf: synthResult.audioBuffer,
          pauseBeforeMs,
          pauseAfterMs,
          intensity: utt.intensity,
          trimTechnicalSilence: isPiperDirected,
        });
      }
      continue;
    }

    // Non-Piper engines (Gemini / External)
    const pronRes = applyPronunciationDictionaryForEngine(beatForSynth.text, pronunciations);
    for (const term of pronRes.appliedTerms) appliedTermsSet.add(term);
    let textForEngine = pronRes.textForTts;

    // Honest handling of <breath> ONLY when Gemini 3.8 Flash TTS supports it and user enabled it
    if (
      capabilities.supportsBreathMarkers &&
      directionSettings.resources.contextualBreathing &&
      beatForSynth.useBreathCue
    ) {
      textForEngine = `<breath> ${textForEngine}`;
    }

    const synthResult = await provider.synthesize(
      {
        providerId: providerInfo.id,
        voiceId: voiceToUse,
        narrationStyle: effectiveNarrationStyle,
        text: textForEngine,
        segmentIndex: segment.segmentIndex,
        chapterTitle: segment.chapterTitle,
        language,
        actingCue: beatForSynth.actingInstruction,
      },
      signal
    );

    lastSampleRate = synthResult.sampleRate || lastSampleRate;

    const pauseBeforeMs = directionSettings.resources.interpretativePauses
      ? beatForSynth.pauseBeforeMs
      : 0;
    const pauseAfterMs = directionSettings.resources.interpretativePauses
      ? beatForSynth.pauseAfterMs
      : 0;
    totalInsertedPauseMs += pauseBeforeMs + pauseAfterMs;

    beatBuffers.push({
      wavBuf: synthResult.audioBuffer,
      pauseBeforeMs,
      pauseAfterMs,
      intensity: beatForSynth.intensity,
      trimTechnicalSilence: false,
    });
  }

  const targetRms = clamp(directionSettings.piperAdvancedParams?.targetRms ?? 0.088, 0.04, 0.16);
  const enableLimiter = directionSettings.piperAdvancedParams?.enableLimiter !== false;
  const isRawOffBypass =
    directionSettings.actingMode === 'off' &&
    directionSettings.userMode === 'simples' &&
    !enableLimiter &&
    beatBuffers.length === 1;

  const finalWavBuffer = isRawOffBypass
    ? beatBuffers[0].wavBuf
    : await stitchDirectedBeatWavs({
        beatBuffers,
        sampleRate: lastSampleRate,
        targetRms,
        emotionalTransitions: directionSettings.resources.emotionalTransitions,
        enableLimiter,
        enablePolish: isPiperDirected,
        masteringPreset,
      });

  let updatedMemory: NarrativeMemory | undefined;
  if (plan) {
    const lastBeat = resolved.beats[resolved.beats.length - 1];
    updatedMemory = {
      ...plan.memory,
      lastChapterTitle: segment.chapterTitle ?? plan.memory.lastChapterTitle,
      lastEmotionId: lastBeat?.emotionId ?? plan.memory.lastEmotionId,
      lastSuspenseStage: lastBeat?.suspenseStage ?? plan.memory.lastSuspenseStage,
      updatedAt: new Date().toISOString(),
    };
  }

  const firstBeat = resolved.beats[0];
  const styleLabel = getNarrationStyle(directionSettings.narrationStyleId).name;
  const appliedSummary =
    providerInfo.engineType === 'piper_local'
      ? `DNA ${styleLabel} / ${directionSettings.actingMode} (${resolved.sceneLabel}) · Piper length_scale=${firstBeat?.lengthScale}, noise_scale=${firstBeat?.noiseScale}, silêncio=${firstBeat?.sentenceSilenceSec}s, pausas=${totalInsertedPauseMs}ms`
      : `DNA ${styleLabel} / ${directionSettings.actingMode} (${resolved.sceneLabel}) · Voz ${defaultVoiceId}, pausas=${totalInsertedPauseMs}ms`;

  return {
    audioBuffer: finalWavBuffer,
    extension: 'wav',
    sampleRate: lastSampleRate,
    appliedSummary,
    insertedPauseMs: totalInsertedPauseMs,
    appliedPronunciationTerms: Array.from(appliedTermsSet),
    updatedMemory,
  };
}

export function evaluateNaturalnessReport(params: {
  plan: NarrativeDirectionPlan | null;
  segments: SegmentRecord[];
  pronunciations: PronunciationEntry[];
  capabilities: EngineDirectionCapabilities;
}): NaturalnessReport {
  const { plan, segments, pronunciations, capabilities } = params;
  const issues: NaturalnessIssue[] = [];

  const completed = segments.filter((s) => s.status === 'completed' && s.verified && s.durationSec);
  const wpsList = completed
    .filter((s) => s.wordCount >= 4 && s.durationSec && s.durationSec > 0.2)
    .map((s) => s.wordCount / Number(s.durationSec));

  let cadenceVarianceRatio = 0;
  if (wpsList.length >= 2) {
    const minWps = Math.min(...wpsList);
    const maxWps = Math.max(...wpsList);
    const avgWps = wpsList.reduce((a, b) => a + b, 0) / wpsList.length;
    cadenceVarianceRatio = avgWps > 0 ? Number(((maxWps - minWps) / avgWps).toFixed(3)) : 0;

    if (
      plan?.settings.resources.pacingVariation &&
      plan.settings.actingMode !== 'off' &&
      cadenceVarianceRatio < 0.03
    ) {
      issues.push({
        severity: 'info',
        code: 'UNIFORM_CADENCE',
        message:
          'A cadência medida entre os segmentos está muito uniforme; verifique se as cenas possuem variação emocional suficiente ou ajuste a intensidade.',
      });
    }
  }

  const rmsValues = completed.map((s) => s.rmsLevel ?? 0).filter((v) => v > 0);
  const avgRmsLevel =
    rmsValues.length > 0
      ? Number((rmsValues.reduce((a, b) => a + b, 0) / rmsValues.length).toFixed(4))
      : 0;

  let maxRmsJumpRatio = 1;
  for (let i = 1; i < completed.length; i++) {
    const prevRms = completed[i - 1].rmsLevel ?? 0;
    const curRms = completed[i].rmsLevel ?? 0;
    if (prevRms > 0.005 && curRms > 0.005) {
      const ratio = Math.max(curRms / prevRms, prevRms / curRms);
      if (ratio > maxRmsJumpRatio) maxRmsJumpRatio = Number(ratio.toFixed(2));
      if (ratio > 2.2) {
        issues.push({
          severity: 'warn',
          code: 'ABRUPT_VOLUME_JUMP',
          segmentIndex: completed[i].segmentIndex,
          message: `Salto abrupto de volume (RMS ${ratio.toFixed(2)}x) entre os segmentos ${completed[i - 1].segmentIndex + 1} e ${completed[i].segmentIndex + 1}.`,
        });
      }
    }
  }

  let totalInsertedPauseMs = 0;
  if (plan) {
    for (const sc of plan.scenes) {
      totalInsertedPauseMs += (sc.pauseBeforeMs || 0) + (sc.pauseAfterMs || 0);
      if (sc.pauseBeforeMs > 1300 || sc.pauseAfterMs > 1500) {
        issues.push({
          severity: 'warn',
          code: 'EXCESSIVE_PAUSE',
          sceneId: sc.id,
          message: `Cena ${sc.sceneIndex + 1} possui pausa superior a 1.3s, o que pode soar arrastado.`,
        });
      }
      if (sc.pauseBeforeMs > 0 && sc.pauseBeforeMs < 80) {
        issues.push({
          severity: 'info',
          code: 'SHORT_PAUSE',
          sceneId: sc.id,
          message: `Cena ${sc.sceneIndex + 1} tem pausa imperceptível (< 80ms).`,
        });
      }
    }
  }

  if (
    plan?.settings.resources.contextualBreathing &&
    !capabilities.supportsBreathMarkers
  ) {
    issues.push({
      severity: 'info',
      code: 'ENGINE_BREATH_UNSUPPORTED',
      message: `${capabilities.providerName} não gera marcadores vocais orgânicos (<breath>); mantendo pausas limpas em vez de artefatos.`,
    });
  }

  if (plan?.settings.resources.whispers && !capabilities.supportsWhispers) {
    issues.push({
      severity: 'info',
      code: 'ENGINE_WHISPER_UNSUPPORTED',
      message: `${capabilities.providerName} não suporta modo sussurrado nativo; o tom normal limpo será preservado sem distorção.`,
    });
  }

  return {
    checkedAt: new Date().toISOString(),
    overallOk: issues.filter((i) => i.severity === 'warn').length === 0,
    segmentsAnalyzed: completed.length,
    cadenceVarianceRatio,
    avgRmsLevel,
    maxRmsJumpRatio,
    totalInsertedPauseSec: Number((totalInsertedPauseMs / 1000).toFixed(2)),
    pronunciationRulesActive: pronunciations.length,
    fidelityCheck: plan?.fidelityCheck,
    engineLimitations: capabilities.limitations,
    issues,
  };
}

export interface ActingSampleComparisonItem {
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

const STYLE_OVERRIDE_MAP: Record<
  string,
  {
    label: string;
    settingsPatch: Partial<NarrativeDirectionSettings>;
    emotionId: string;
  }
> = {
  natural: {
    label: 'Natural',
    settingsPatch: { actingMode: 'natural', intensity: 'suave', pacing: 'natural', narratorProfile: 'natural' },
    emotionId: 'calmaria',
  },
  literario: {
    label: 'Literário',
    settingsPatch: { actingMode: 'interpretativo', intensity: 'moderada', pacing: 'natural', narratorProfile: 'literario' },
    emotionId: 'curiosidade',
  },
  cinematografico: {
    label: 'Cinematográfico',
    settingsPatch: { actingMode: 'cinematografico', intensity: 'expressiva', pacing: 'dinamico', narratorProfile: 'cinematografico' },
    emotionId: 'revelacao',
  },
  dramatico: {
    label: 'Dramático',
    settingsPatch: { actingMode: 'dramatico', intensity: 'expressiva', pacing: 'dinamico', narratorProfile: 'dramatico' },
    emotionId: 'climax_dramatico',
  },
  contemplativo: {
    label: 'Contemplativo',
    settingsPatch: { actingMode: 'interpretativo', intensity: 'suave', pacing: 'contemplativo', narratorProfile: 'contemplativo' },
    emotionId: 'contemplacao',
  },
  suspense: {
    label: 'Suspense',
    settingsPatch: { actingMode: 'cinematografico', intensity: 'expressiva', pacing: 'suspense', narratorProfile: 'suspense' },
    emotionId: 'suspense',
  },
  terror: {
    label: 'Terror',
    settingsPatch: { actingMode: 'cinematografico', intensity: 'expressiva', pacing: 'suspense', narratorProfile: 'terror' },
    emotionId: 'horror',
  },
  epico: {
    label: 'Épico',
    settingsPatch: { actingMode: 'cinematografico', intensity: 'expressiva', pacing: 'natural', narratorProfile: 'epico' },
    emotionId: 'admiracao',
  },
  romance: {
    label: 'Romance',
    settingsPatch: { actingMode: 'interpretativo', intensity: 'moderada', pacing: 'contemplativo', narratorProfile: 'intimo' },
    emotionId: 'ternura',
  },
  dialogo: {
    label: 'Diálogo',
    settingsPatch: { actingMode: 'interpretativo', intensity: 'moderada', pacing: 'dinamico', narratorProfile: 'literario' },
    emotionId: 'ironia',
  },
  intimo: {
    label: 'Íntimo',
    settingsPatch: { actingMode: 'interpretativo', intensity: 'suave', pacing: 'contemplativo', narratorProfile: 'intimo' },
    emotionId: 'vulnerabilidade',
  },
};

const STYLE_EMOTION_FALLBACK: Record<string, string> = {
  natural: 'calmaria',
  conversacional: 'humor',
  literario: 'contemplacao',
  cinematografico: 'climax_dramatico',
  documental: 'calmaria',
  dramatico: 'climax_dramatico',
  epico: 'admiracao',
  fantasia: 'curiosidade',
  romance: 'ternura',
  aventura: 'acao',
  suspense: 'suspense',
  terror: 'horror',
  terror_psicologico: 'medo',
  horror_cosmico: 'horror',
  lovecraftiano: 'horror',
  contemplativo: 'contemplacao',
  entidade_ancestral: 'introducao_solene',
  relato_proibido: 'misterio',
  investigacao_macabra: 'suspense',
  desespero: 'desespero',
  misterio_contemplativo: 'misterio',
  revelacao_aterrorizante: 'revelacao',
  dialogo: 'ironia',
  intimo: 'vulnerabilidade',
};

function resolveSampleStyleSpec(styleKey: string): {
  label: string;
  settingsPatch: Partial<NarrativeDirectionSettings>;
  emotionId: string;
} | null {
  const fixed = STYLE_OVERRIDE_MAP[styleKey];
  if (fixed) {
    return {
      ...fixed,
      settingsPatch: {
        ...fixed.settingsPatch,
        narrationStyleId:
          NARRATION_STYLES.find((s) => s.id === styleKey)?.id ?? 'literario',
      },
    };
  }
  const styleSpec = NARRATION_STYLES.find((s) => s.id === styleKey);
  if (!styleSpec) return null;
  return {
    label: styleSpec.name,
    settingsPatch: {
      actingMode:
        styleSpec.intensity === 'expressiva'
          ? 'cinematografico'
          : styleSpec.intensity === 'suave'
            ? 'natural'
            : 'interpretativo',
      userMode: 'personalizado',
      narrationStyleId: styleSpec.id,
      intensity: styleSpec.intensity,
      pacing: styleSpec.pacing,
      narratorProfile: styleSpec.narratorProfile,
    },
    emotionId: STYLE_EMOTION_FALLBACK[styleSpec.id] ?? 'calmaria',
  };
}

export async function compareActingStyles(params: {
  text: string;
  styles: string[];
  provider: TtsProviderAdapter;
  providerInfo: TtsProviderInfo;
  voiceId: string;
  language: string;
  baseSettings?: Partial<NarrativeDirectionSettings>;
  pronunciations?: PronunciationEntry[];
}): Promise<ActingSampleComparisonItem[]> {
  const cleanText = params.text.trim().slice(0, 600);
  if (!cleanText) {
    throw new Error('Informe um trecho de texto para gerar a comparação de atuação.');
  }

  const requestedStyles = (params.styles.length > 0 ? params.styles : ['natural', 'dramatico', 'suspense'])
    .map((s) => s.toLowerCase())
    .filter((s) => Boolean(resolveSampleStyleSpec(s)))
    .slice(0, 8);

  const syntheticBook: BookRecord = {
    id: 'sample_preview',
    title: 'Amostra de Atuação',
    author: 'Prévia',
    language: params.language || 'pt-BR',
    sourceFormat: 'text',
    originalFilename: 'sample.txt',
    fileSizeBytes: cleanText.length,
    extractionMethod: 'pasted',
    ocrUsed: false,
    wordCount: cleanText.split(/\s+/).filter(Boolean).length,
    charCount: cleanText.length,
    estimatedPages: 1,
    validationStatus: 'valid',
    validationWarnings: [],
    textHash: crypto.createHash('sha256').update(cleanText).digest('hex'),
    fullTextPath: '',
    chapters: [],
    previewStart: cleanText,
    previewEnd: '',
    createdAt: new Date().toISOString(),
  };

  const capabilities = getEngineDirectionCapabilities({
    providerId: params.providerInfo.id,
    providerName: params.providerInfo.name,
    engineType: params.providerInfo.engineType,
    voiceId: params.voiceId,
  });

  const results: ActingSampleComparisonItem[] = [];
  const tmpDir = getTmpDirectionDir();

  for (const styleKey of requestedStyles) {
    const spec = resolveSampleStyleSpec(styleKey)!;
    const styleOffsets = getNarrationStyle(spec.settingsPatch.narrationStyleId);
    const effectiveSettings: NarrativeDirectionSettings = {
      ...DEFAULT_DIRECTION_SETTINGS,
      ...params.baseSettings,
      ...spec.settingsPatch,
      resources: {
        ...DEFAULT_DIRECTION_SETTINGS.resources,
        ...(params.baseSettings?.resources ?? {}),
      },
      fidelity: {
        ...DEFAULT_DIRECTION_SETTINGS.fidelity,
        ...(params.baseSettings?.fidelity ?? {}),
      },
      useGeminiAnalysis: false,
    };

    const plan = await analyzeBookNarrativeDirection({
      book: syntheticBook,
      fullText: cleanText,
      settings: effectiveSettings,
      defaultVoiceId: params.voiceId,
    });

    // Align scene emotion with the chosen comparative style cleanly
    const emotion = getEmotionPreset(spec.emotionId);
    const prof = getNarratorProfile(effectiveSettings.narratorProfile);
    for (const sc of plan.scenes) {
      sc.emotionId = emotion.id;
      sc.emotionLabel = emotion.label;
      for (const b of sc.beats) {
        b.emotionId = emotion.id;
        b.lengthScale = Number(
          clamp(
            prof.baseLengthScale + emotion.lengthScaleOffset + styleOffsets.lengthScaleOffset,
            0.84,
            1.26
          ).toFixed(3)
        );
        b.noiseScale = Number(
          clamp(
            prof.baseNoiseScale + emotion.noiseScaleOffset + styleOffsets.noiseScaleOffset,
            0.48,
            0.86
          ).toFixed(3)
        );
        b.noiseW = Number(
          clamp(
            prof.baseNoiseW + emotion.noiseWOffset + styleOffsets.noiseWOffset,
            0.58,
            0.94
          ).toFixed(3)
        );
        b.sentenceSilenceSec = Number(
          clamp((emotion.sentenceSilenceSec + styleOffsets.sentenceSilenceSec) / 2, 0.16, 0.7).toFixed(2)
        );
        b.pauseBeforeMs = effectiveSettings.resources.interpretativePauses
          ? Math.round(emotion.pauseBeforeMs * styleOffsets.pauseScale)
          : 0;
        b.pauseAfterMs = effectiveSettings.resources.interpretativePauses
          ? Math.round(emotion.pauseAfterMs * styleOffsets.pauseScale)
          : 0;
        b.actingInstruction = `${prof.geminiPersonaCue}; ${styleOffsets.geminiCue}; ${emotion.geminiActingCue}`;
      }
    }

    const seg: SegmentRecord = {
      id: `preview_${styleKey}`,
      jobId: 'preview',
      segmentIndex: 0,
      chapterTitle: null,
      textContent: cleanText,
      textHash: syntheticBook.textHash,
      charCount: cleanText.length,
      wordCount: syntheticBook.wordCount,
      status: 'pending',
      attempts: 0,
      lastError: null,
      lastErrorCode: null,
      audioPath: null,
      durationSec: null,
      sizeBytes: null,
      rmsLevel: null,
      verified: false,
      updatedAt: new Date().toISOString(),
    };

    const synth = await synthesizeDirectedSegment({
      segment: seg,
      provider: params.provider,
      providerInfo: params.providerInfo,
      defaultVoiceId: params.voiceId,
      baseNarrationStyle: emotion.geminiActingCue,
      narrationSpeed: 1.0,
      language: params.language || 'pt-BR',
      directionSettings: effectiveSettings,
      plan,
      pronunciations: params.pronunciations ?? [],
      jobCharacters: [],
    });

    const tmpCheck = path.join(tmpDir, `sample_${styleKey}_${Date.now()}.wav`);
    fs.writeFileSync(tmpCheck, synth.audioBuffer);
    let durationSec = 0;
    let rmsLevel = 0;
    try {
      const check = await validateSegmentAudioFile(tmpCheck, Math.max(1, seg.wordCount));
      durationSec = check.durationSec;
      rmsLevel = check.rmsLevel;
    } finally {
      try {
        if (fs.existsSync(tmpCheck)) fs.unlinkSync(tmpCheck);
      } catch {
        // ignore
      }
    }

    results.push({
      styleId: styleKey,
      label: spec.label,
      audioBase64: synth.audioBuffer.toString('base64'),
      mimeType: synth.extension === 'mp3' ? 'audio/mpeg' : 'audio/wav',
      durationSec,
      sampleRate: synth.sampleRate,
      sizeBytes: synth.audioBuffer.length,
      rmsLevel,
      appliedParamsSummary: synth.appliedSummary,
      limitations: capabilities.limitations,
    });
  }

  return results;
}

export function resolvePiperStudioToDirectionSettings(
  studio: PiperStudioConfig
): NarrativeDirectionSettings {
  const styleSpec = getNarrationStyle(studio.specialProfileId);
  return {
    actingMode:
      studio.autoEmotionalDirection || studio.autoNarrativeMovement
        ? 'auto_inteligente'
        : 'natural',
    userMode: studio.advancedMode ? 'personalizado' : 'automatico',
    narrationStyleId: studio.specialProfileId || styleSpec.id,
    emotionalProfileId: studio.emotionalProfileId ?? 'auto',
    directionPresetId: null,
    intensity:
      studio.naturalness >= 0.72
        ? 'expressiva'
        : studio.naturalness >= 0.38
          ? 'moderada'
          : 'suave',
    pacing: styleSpec.pacing,
    narratorProfile: studio.narratorProfile || styleSpec.narratorProfile,
    resources: {
      interpretativePauses: studio.pauseIntensity > 0.45,
      contextualBreathing: false,
      whispers: false,
      pacingVariation: studio.autoNarrativeMovement,
      emotionalTransitions: studio.autoEmotionalDirection,
    },
    fidelity: {
      preserveFullText: true,
      noAddedDialogue: true,
      noInventedEffects: true,
      consistentCharacters: true,
    },
    useGeminiAnalysis: false,
    autoAcceptPlan: true,
    pauseIntensity: studio.pauseIntensity,
    naturalness: studio.naturalness,
    autoEmotionalDirection: studio.autoEmotionalDirection,
    autoNarrativeMovement: studio.autoNarrativeMovement,
    piperAdvancedParams: studio.advancedParams,
  };
}

export async function synthesizePiperStudioPreview(params: {
  studio: PiperStudioConfig;
  provider: TtsProviderAdapter;
  providerInfo: TtsProviderInfo;
  sampleText: string;
  voiceId?: string;
  styleOverride?: string;
}): Promise<{
  audioBase64: string;
  mimeType: string;
  metrics: WavQualityMetrics;
  appliedSummary: string;
  capabilities: EngineDirectionCapabilities;
}> {
  const voiceId = params.voiceId || params.studio.defaultVoiceId || 'pt_BR-edresson-low';
  const effectiveStudio: PiperStudioConfig = params.styleOverride
    ? {
        ...params.studio,
        specialProfileId:
          NARRATION_STYLES.find((s) => s.id === params.styleOverride)?.id ??
          params.studio.specialProfileId,
      }
    : params.studio;

  const settings = resolvePiperStudioToDirectionSettings(effectiveStudio);
  const cleanText = params.sampleText.trim().slice(0, 650);
  const syntheticBook: BookRecord = {
    id: 'piper_studio_preview',
    title: 'Estúdio Piper 2.0',
    author: 'Prévia',
    language: 'pt-BR',
    sourceFormat: 'text',
    originalFilename: 'studio.txt',
    fileSizeBytes: cleanText.length,
    extractionMethod: 'pasted',
    ocrUsed: false,
    wordCount: cleanText.split(/\s+/).filter(Boolean).length,
    charCount: cleanText.length,
    estimatedPages: 1,
    validationStatus: 'valid',
    validationWarnings: [],
    textHash: crypto.createHash('sha256').update(cleanText).digest('hex'),
    fullTextPath: '',
    chapters: [],
    previewStart: cleanText,
    previewEnd: '',
    createdAt: new Date().toISOString(),
  };

  const plan = await analyzeBookNarrativeDirection({
    book: syntheticBook,
    fullText: cleanText,
    settings,
    availableVoiceIds: params.providerInfo.voices.map((v) => v.id),
    defaultVoiceId: voiceId,
  });

  const seg: SegmentRecord = {
    id: `studio_seg_${Date.now()}`,
    jobId: 'studio_preview',
    segmentIndex: 0,
    chapterTitle: null,
    textContent: cleanText,
    textHash: syntheticBook.textHash,
    charCount: cleanText.length,
    wordCount: syntheticBook.wordCount,
    status: 'pending',
    attempts: 0,
    lastError: null,
    lastErrorCode: null,
    audioPath: null,
    durationSec: null,
    sizeBytes: null,
    rmsLevel: null,
    verified: false,
    updatedAt: new Date().toISOString(),
  };

  const synth = await synthesizeDirectedSegment({
    segment: seg,
    provider: params.provider,
    providerInfo: params.providerInfo,
    defaultVoiceId: voiceId,
    baseNarrationStyle: '',
    narrationSpeed: effectiveStudio.speed || 1.0,
    language: 'pt-BR',
    directionSettings: settings,
    plan,
    pronunciations: [],
    jobCharacters: [],
  });

  const metrics = analyzeWavMetrics(synth.audioBuffer, cleanText);
  const capabilities = getEngineDirectionCapabilities({
    providerId: params.providerInfo.id,
    providerName: params.providerInfo.name,
    engineType: params.providerInfo.engineType,
    voiceId,
  });

  return {
    audioBase64: synth.audioBuffer.toString('base64'),
    mimeType: 'audio/wav',
    metrics,
    appliedSummary: synth.appliedSummary,
    capabilities,
  };
}

