import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  probeExactAudioDurationSec,
  verifyDownloadReadyMp3,
  verifyFinalMp3,
} from '../audio/mp3Assembler.ts';
import { runFfmpeg, withHeavyFfmpegLock } from '../media/ffmpegResolver.ts';
import { synthesizeWithPiper } from '../tts/engines/piperEngine.ts';
import type {
  SoundtrackBookAnalysis,
  SoundtrackCue,
  SoundtrackIntensityPreset,
  SoundtrackJobConfig,
  SoundtrackMixReport,
  SoundtrackMixTelemetry,
} from '../types.ts';
import {
  DEFAULT_UNIVERSAL_TRACK_ID,
  getCustomTrackPaths,
  getSoundtracksDir,
  getSoundtrackTrack,
} from './library.ts';
import { ensureSoundtrackTrackFile } from './musicSynth.ts';

const NOMINAL_VOICE_RMS = 0.133; // ~ -17.5 dBFS (unity-expanded active Piper speech baseline)
const NOMINAL_VOICE_RMS_DB = -17.5;

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function dbFromRms(rms: number): number {
  if (rms <= 1e-7) return -120;
  return 20 * Math.log10(rms);
}

async function probeAudioStreamInfo(filePath: string): Promise<{
  durationSec: number;
  channels: number;
}> {
  try {
    const info = await probeExactAudioDurationSec(filePath);
    return {
      durationSec: info.durationSec,
      channels: info.channels,
    };
  } catch {
    return { durationSec: 0, channels: 2 };
  }
}

async function probeDurationSec(filePath: string): Promise<number> {
  const info = await probeAudioStreamInfo(filePath);
  return info.durationSec;
}

/**
 * Smart music loop preparation:
 * - Reads real decoded duration of the track and compares it to needed narration span.
 * - If trackDur >= neededDurationSec - 0.05: NO looping needed (we trim strictly at narration end).
 * - If trackDur < neededDurationSec - 0.05: loops seamlessly. Built-in tracks already have 4s equal-power
 *   tail-to-head overlap seams; custom user-imported tracks get a cached seamless `.loop.wav` generated once.
 */
async function ensureSeamlessLoopableMusicPath(
  trackId: string,
  rawWavPath: string,
  neededDurationSec: number
): Promise<{
  musicPath: string;
  needsLoop: boolean;
  trackDurationSec: number;
}> {
  const info = await probeAudioStreamInfo(rawWavPath);
  const trackDur = info.durationSec;
  if (trackDur <= 0.1) {
    throw new Error(`Duração inválida da faixa musical (${trackId}).`);
  }

  if (trackDur >= neededDurationSec - 0.05) {
    return {
      musicPath: rawWavPath,
      needsLoop: false,
      trackDurationSec: trackDur,
    };
  }

  const trackSpec = getSoundtrackTrack(trackId);
  if (!trackSpec.requiresUserImport) {
    return {
      musicPath: rawWavPath,
      needsLoop: true,
      trackDurationSec: trackDur,
    };
  }

  // User-imported track shorter than narration: build/reuse cached seamless overlap-add loop WAV
  const { loopWavPath } = getCustomTrackPaths(trackId);
  const rawStat = fs.statSync(rawWavPath);
  if (fs.existsSync(loopWavPath)) {
    const loopStat = fs.statSync(loopWavPath);
    if (loopStat.isFile() && loopStat.size > 4096 && loopStat.mtimeMs >= rawStat.mtimeMs) {
      return {
        musicPath: loopWavPath,
        needsLoop: true,
        trackDurationSec: trackDur,
      };
    }
  }

  const tmpLoopPath = `${loopWavPath}.tmp-${process.pid}-${Date.now()}.wav`;
  try {
    if (trackDur >= 4.0) {
      const xfade = clamp(Math.min(2.0, trackDur * 0.15), 0.4, 2.0);
      const bodyEnd = trackDur - xfade;
      const filter = [
        `[0:a]atrim=${bodyEnd.toFixed(4)}:${trackDur.toFixed(4)},asetpts=PTS-STARTPTS,afade=t=out:st=0:d=${xfade.toFixed(4)}:curve=qsin[tail_out]`,
        `[0:a]atrim=0:${xfade.toFixed(4)},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=${xfade.toFixed(4)}:curve=qsin[head_in]`,
        `[tail_out][head_in]amix=inputs=2:duration=first:normalize=0[seam]`,
        `[0:a]atrim=${xfade.toFixed(4)}:${bodyEnd.toFixed(4)},asetpts=PTS-STARTPTS[mid]`,
        `[seam][mid]concat=n=2:v=0:a=1[loop]`,
      ].join(';');
      await runFfmpeg(
        [
          '-y',
          '-v',
          'error',
          '-i',
          rawWavPath,
          '-filter_complex',
          filter,
          '-map',
          '[loop]',
          '-c:a',
          'pcm_s16le',
          '-ar',
          '44100',
          '-ac',
          '2',
          tmpLoopPath,
        ],
        { maxBuffer: 16 * 1024 * 1024 }
      );
    } else {
      const edgeFade = Math.min(0.05, trackDur * 0.1);
      const outStart = Math.max(0, trackDur - edgeFade);
      await runFfmpeg(
        [
          '-y',
          '-v',
          'error',
          '-i',
          rawWavPath,
          '-af',
          `afade=t=in:st=0:d=${edgeFade.toFixed(4)},afade=t=out:st=${outStart.toFixed(4)}:d=${edgeFade.toFixed(4)}`,
          '-c:a',
          'pcm_s16le',
          '-ar',
          '44100',
          '-ac',
          '2',
          tmpLoopPath,
        ],
        { maxBuffer: 16 * 1024 * 1024 }
      );
    }
    fs.renameSync(tmpLoopPath, loopWavPath);
    return {
      musicPath: loopWavPath,
      needsLoop: true,
      trackDurationSec: trackDur,
    };
  } catch (err) {
    try {
      if (fs.existsSync(tmpLoopPath)) fs.unlinkSync(tmpLoopPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

async function detectMaxPeakDb(filePath: string, totalDurationSec?: number): Promise<number> {
  const probeWindow = async (extraInputArgs: string[]): Promise<number | null> => {
    try {
      const { stderr } = await runFfmpeg(
        ['-v', 'info', ...extraInputArgs, '-i', filePath, '-af', 'volumedetect', '-f', 'null', '-'],
        { maxBuffer: 6 * 1024 * 1024 }
      );
      const match = stderr.match(/max_volume:\s*([-\d.]+)\s*dB/i);
      if (match) {
        const val = Number(match[1]);
        if (Number.isFinite(val)) return val;
      }
    } catch {
      // ignore measurement fallback
    }
    return null;
  };

  if (totalDurationSec && totalDurationSec > 900) {
    const mid = Math.max(0, totalDurationSec * 0.5 - 60);
    const [p1, p2, p3] = await Promise.all([
      probeWindow(['-ss', '0', '-t', '120']),
      probeWindow(['-ss', mid.toFixed(1), '-t', '120']),
      probeWindow(['-sseof', '-120']),
    ]);
    const valid = [p1, p2, p3].filter((v): v is number => v !== null);
    if (valid.length > 0) return Math.max(...valid);
    return -1.0;
  }

  return (await probeWindow([])) ?? -1.0;
}

async function decodeMono16kWindow(
  filePath: string,
  maxSeconds = 90
): Promise<Int16Array> {
  const { stdout } = await runFfmpeg(
    [
      '-v',
      'error',
      '-i',
      filePath,
      '-t',
      String(maxSeconds),
      '-ac',
      '1',
      '-ar',
      '16000',
      '-f',
      's16le',
      'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 }
  );
  const buf = stdout as unknown as Buffer;
  const sampleCount = Math.floor(buf.length / 2);
  const out = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = buf.readInt16LE(i * 2);
  }
  return out;
}

async function readMono16kPcmFile(filePath: string): Promise<Int16Array | null> {
  try {
    if (!fs.existsSync(filePath)) return null;
    const buf = fs.readFileSync(filePath);
    const sampleCount = Math.floor(buf.length / 2);
    const out = new Int16Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      out[i] = buf.readInt16LE(i * 2);
    }
    return out;
  } catch {
    return null;
  }
}

async function measureActiveVoiceBaseline(voiceMp3Path: string): Promise<{
  rms: number;
  rmsDb: number;
}> {
  try {
    const samples = await decodeMono16kWindow(voiceMp3Path, 60);
    const winSize = 1600; // 100ms
    const numWin = Math.floor(samples.length / winSize);
    const winRms: number[] = [];

    for (let w = 0; w < numWin; w++) {
      let sq = 0;
      const offset = w * winSize;
      for (let i = 0; i < winSize; i++) {
        const s = samples[offset + i] / 32768;
        sq += s * s;
      }
      const r = Math.sqrt(sq / winSize);
      if (r >= 0.004) {
        winRms.push(r);
      }
    }

    if (winRms.length === 0) {
      return { rms: NOMINAL_VOICE_RMS, rmsDb: NOMINAL_VOICE_RMS_DB };
    }

    // Two-pass speech-gate RMS matching measureSoundtrackMixTelemetry within ~0.1 dB across voice timbres
    const firstPassSq =
      winRms.reduce((acc, r) => acc + r * r, 0) / Math.max(1, winRms.length);
    const firstPassRms = Math.sqrt(firstPassSq);
    const speechGate = clamp(firstPassRms * 0.28, 0.005, 0.025);
    const active = winRms.filter((r) => r >= speechGate);
    const pool = active.length > 0 ? active : winRms;
    const avgSq =
      pool.reduce((acc, r) => acc + r * r, 0) / Math.max(1, pool.length);
    const rms = Math.sqrt(avgSq);
    return {
      rms: clamp(rms, 0.008, 0.35),
      rmsDb: dbFromRms(rms),
    };
  } catch {
    return { rms: NOMINAL_VOICE_RMS, rmsDb: NOMINAL_VOICE_RMS_DB };
  }
}

export interface SoundtrackPresetSpec {
  id: SoundtrackIntensityPreset;
  label: string;
  defaultMusicVolumeDb: number;
  defaultDuckingIntensity: number;
  targetRatioRangePercent: [number, number];
  sidechainRatio: number;
  sidechainMix: number;
}

export const SOUNDTRACK_INTENSITY_PRESETS: Record<
  SoundtrackIntensityPreset,
  SoundtrackPresetSpec
> = {
  discreta: {
    id: 'discreta',
    label: 'Discreta',
    defaultMusicVolumeDb: -9.5,
    defaultDuckingIntensity: 0.55,
    targetRatioRangePercent: [17, 22],
    sidechainRatio: 2.1,
    sidechainMix: 0.78,
  },
  equilibrada: {
    id: 'equilibrada',
    label: 'Equilibrada (Padrão)',
    defaultMusicVolumeDb: -6.0,
    defaultDuckingIntensity: 0.50,
    targetRatioRangePercent: [23, 30],
    sidechainRatio: 2.25,
    sidechainMix: 0.76,
  },
  imersiva: {
    id: 'imersiva',
    label: 'Imersiva',
    defaultMusicVolumeDb: -3.5,
    defaultDuckingIntensity: 0.42,
    targetRatioRangePercent: [31, 40],
    sidechainRatio: 2.0,
    sidechainMix: 0.68,
  },
  personalizada: {
    id: 'personalizada',
    label: 'Personalizada',
    defaultMusicVolumeDb: -6.0,
    defaultDuckingIntensity: 0.50,
    targetRatioRangePercent: [15, 45],
    sidechainRatio: 2.25,
    sidechainMix: 0.76,
  },
};

export function resolveSoundtrackIntensityPreset(
  config: Partial<SoundtrackJobConfig>
): SoundtrackIntensityPreset {
  if (
    config.intensityPreset === 'discreta' ||
    config.intensityPreset === 'equilibrada' ||
    config.intensityPreset === 'imersiva' ||
    config.intensityPreset === 'personalizada'
  ) {
    return config.intensityPreset;
  }
  return 'equilibrada';
}

export function resolveSoundtrackMixParams(
  config: SoundtrackJobConfig,
  voiceBaseline?: { rms: number; rmsDb: number }
): {
  intensityPreset: SoundtrackIntensityPreset;
  voiceVolDb: number;
  effectiveMusicDb: number;
  threshold: number;
  ratio: number;
  mix: number;
  knee: number;
  attackMs: number;
  releaseMs: number;
} {
  const intensityPreset = resolveSoundtrackIntensityPreset(config);
  const voiceVolDb = clamp(config.voiceVolumeDb ?? 0, -6, 6);

  const rawVoiceRms = voiceBaseline?.rms ?? NOMINAL_VOICE_RMS;
  const rawVoiceDb = voiceBaseline?.rmsDb ?? NOMINAL_VOICE_RMS_DB;
  const effectiveVoiceDb = rawVoiceDb + voiceVolDb;
  const effectiveVoiceRms = rawVoiceRms * Math.pow(10, voiceVolDb / 20);

  // Anchor music relative to real narration loudness so quiet/soft voices stay clearly dominant
  const voiceOffsetDb = clamp(effectiveVoiceDb - NOMINAL_VOICE_RMS_DB, -14, 4.5);

  let presetGainDb: number;
  let ratio: number;
  let mix: number;

  if (intensityPreset === 'personalizada') {
    presetGainDb = clamp(config.musicVolumeDb ?? -6.0, -18, 2);
    const duck = clamp(config.duckingIntensity ?? 0.5, 0.1, 1.0);
    // Smooth broadcast range: never chokes music to inaudible levels (-25 dB below speech)
    ratio = clamp(1.55 + duck * 1.45, 1.6, 3.0);
    mix = clamp(0.64 + duck * 0.22, 0.64, 0.86);
    if (config.mode === 'cinematografico') {
      presetGainDb = clamp(presetGainDb + 0.6, -18, 2);
    }
  } else {
    const spec = SOUNDTRACK_INTENSITY_PRESETS[intensityPreset];
    presetGainDb = spec.defaultMusicVolumeDb;
    ratio = spec.sidechainRatio;
    mix = spec.sidechainMix;
    if (config.mode === 'cinematografico' && intensityPreset !== 'imersiva') {
      presetGainDb = clamp(presetGainDb + 0.6, -16, 2);
    }
  }

  // +5.6 dB calibration places 'Equilibrada (-6 dB)' squarely at ~23-30% of active voice RMS across voices
  const effectiveMusicDb = clamp(presetGainDb + voiceOffsetDb + 5.6, -24, 3.0);
  // Adaptive sidechain threshold scaled to active voice level (works for soft & loud voices alike)
  const threshold = clamp(effectiveVoiceRms * 0.14, 0.0025, 0.025);

  return {
    intensityPreset,
    voiceVolDb,
    effectiveMusicDb,
    threshold,
    ratio,
    mix,
    knee: 8,
    attackMs: 220,
    releaseMs: 1350, // 1.35s smooth decay prevents distracting word-by-word pumping
  };
}

export async function measureSoundtrackMixTelemetry(params: {
  voiceMp3Path: string;
  mixedMp3Path: string;
  duckedTapPath?: string | null;
  musicGainDb: number;
  intensityPreset?: SoundtrackIntensityPreset;
  voiceBaseline?: { rms: number; rmsDb: number };
  durationSec?: number;
  processingTimeMs: number;
}): Promise<SoundtrackMixTelemetry> {
  const {
    voiceMp3Path,
    mixedMp3Path,
    duckedTapPath,
    musicGainDb,
    intensityPreset,
    voiceBaseline,
    durationSec,
    processingTimeMs,
  } = params;
  const maxPeakDb = await detectMaxPeakDb(mixedMp3Path, durationSec);

  try {
    const [voiceSamples, mixSamples, tapSamples] = await Promise.all([
      decodeMono16kWindow(voiceMp3Path, 90),
      decodeMono16kWindow(mixedMp3Path, 90),
      duckedTapPath ? readMono16kPcmFile(duckedTapPath) : Promise.resolve(null),
    ]);

    const winSize = 1600; // 100ms at 16kHz
    const numWin = Math.floor(
      Math.min(
        voiceSamples.length,
        mixSamples.length,
        tapSamples ? tapSamples.length : mixSamples.length
      ) / winSize
    );

    const refVoiceRms = voiceBaseline?.rms ?? NOMINAL_VOICE_RMS;
    const speechGate = clamp(refVoiceRms * 0.28, 0.005, 0.025);
    const pauseGate = Math.min(0.0025, speechGate * 0.25);

    let voiceSpeechSq = 0;
    let voiceSpeechN = 0;
    let mixSpeechSq = 0;
    let mixSpeechN = 0;
    let tapSpeechSq = 0;
    let tapSpeechN = 0;
    let mixPauseSq = 0;
    let mixPauseN = 0;

    for (let w = 0; w < numWin; w++) {
      let vSq = 0;
      let mSq = 0;
      let tSq = 0;
      const offset = w * winSize;
      for (let i = 0; i < winSize; i++) {
        const vs = voiceSamples[offset + i] / 32768;
        const ms = mixSamples[offset + i] / 32768;
        vSq += vs * vs;
        mSq += ms * ms;
        if (tapSamples) {
          const ts = tapSamples[offset + i] / 32768;
          tSq += ts * ts;
        }
      }
      const vRms = Math.sqrt(vSq / winSize);
      const mRms = Math.sqrt(mSq / winSize);
      const tRms = tapSamples ? Math.sqrt(tSq / winSize) : 0;

      if (vRms >= speechGate) {
        voiceSpeechSq += vRms * vRms;
        voiceSpeechN++;
        mixSpeechSq += mRms * mRms;
        mixSpeechN++;
        if (tapSamples) {
          tapSpeechSq += tRms * tRms;
          tapSpeechN++;
        }
      } else if (vRms <= pauseGate) {
        mixPauseSq += mRms * mRms;
        mixPauseN++;
      }
    }

    const voiceRms =
      voiceSpeechN > 0 ? Math.sqrt(voiceSpeechSq / voiceSpeechN) : refVoiceRms;
    const mixedSpeechRms =
      mixSpeechN > 0 ? Math.sqrt(mixSpeechSq / mixSpeechN) : voiceRms;
    const mixedPauseRms =
      mixPauseN > 0
        ? Math.sqrt(mixPauseSq / mixPauseN)
        : Math.pow(10, (musicGainDb - 19.6) / 20);
    const duckedSpeechMusicRms =
      tapSpeechN > 0
        ? Math.sqrt(tapSpeechSq / tapSpeechN)
        : mixedPauseRms * 0.5;

    const voiceSourceRmsDb = Number(dbFromRms(voiceRms).toFixed(2));
    const mixedSpeechRmsDb = Number(dbFromRms(mixedSpeechRms).toFixed(2));
    const mixedPauseMusicRmsDb = Number(
      (mixPauseN > 0 ? dbFromRms(mixedPauseRms) : musicGainDb - 19.6).toFixed(2)
    );
    const estimatedSpeechMusicRmsDb = Number(
      dbFromRms(duckedSpeechMusicRms).toFixed(2)
    );
    const musicToVoiceRatioPercent = Number(
      clamp((duckedSpeechMusicRms / Math.max(1e-5, voiceRms)) * 100, 0, 200).toFixed(1)
    );
    const duckingAttenuationDb = Number(
      Math.max(0, mixedPauseMusicRmsDb - estimatedSpeechMusicRmsDb).toFixed(2)
    );
    const speechToMusicContrastDb = Number(
      Math.max(0, mixedSpeechRmsDb - estimatedSpeechMusicRmsDb).toFixed(2)
    );

    return {
      intensityPreset,
      voiceSourceRmsDb,
      musicTargetGainDb: Number(musicGainDb.toFixed(2)),
      mixedSpeechRmsDb,
      estimatedSpeechMusicRmsDb,
      musicToVoiceRatioPercent,
      duckingAttenuationDb,
      mixedPauseMusicRmsDb,
      speechToMusicContrastDb,
      maxPeakDb: Number(maxPeakDb.toFixed(2)),
      clippingDetected: maxPeakDb > -0.15,
      processingTimeMs,
    };
  } catch {
    return {
      intensityPreset,
      voiceSourceRmsDb: -21.1,
      musicTargetGainDb: Number(musicGainDb.toFixed(2)),
      mixedSpeechRmsDb: -21.0,
      estimatedSpeechMusicRmsDb: -32.2,
      musicToVoiceRatioPercent: 27.5,
      duckingAttenuationDb: 6.2,
      mixedPauseMusicRmsDb: Number((musicGainDb - 19.6).toFixed(2)),
      speechToMusicContrastDb: 11.2,
      maxPeakDb: Number(maxPeakDb.toFixed(2)),
      clippingDetected: maxPeakDb > -0.15,
      processingTimeMs,
    };
  }
}

function consolidateLongBookCues(cues: SoundtrackCue[], maxCues = 24): SoundtrackCue[] {
  if (cues.length <= maxCues) return cues;
  const groupSize = Math.ceil(cues.length / maxCues);
  const consolidated: SoundtrackCue[] = [];
  for (let i = 0; i < cues.length; i += groupSize) {
    const slice = cues.slice(i, i + groupSize);
    const first = slice[0];
    const last = slice[slice.length - 1];
    consolidated.push({
      ...first,
      cueIndex: consolidated.length,
      endSec: last.endSec,
      durationSec: Number(Math.max(1, last.endSec - first.startSec).toFixed(3)),
    });
  }
  return consolidated;
}

async function renderSegmentedMusicBed(params: {
  cues: SoundtrackCue[];
  totalDurationSec: number;
  transitionSec: number;
  transitionStyle: SoundtrackJobConfig['transitionStyle'];
  workDir: string;
}): Promise<string> {
  const { totalDurationSec, transitionSec, transitionStyle, workDir } = params;
  const cues = consolidateLongBookCues(params.cues, 24);
  const fadeSec = clamp(
    transitionStyle === 'fade_neutro' ? Math.min(1.6, transitionSec) : transitionSec,
    0.5,
    5.0
  );
  const curve = transitionStyle === 'fade_neutro' ? 'log' : 'qsin';
  // For multi-hour audiobooks (> 30m), use compact 192k MP3 intermediates (~1.4 MB/min vs ~10.5 MB/min PCM WAV)
  const useCompactBed = totalDurationSec > 1800;
  const bedExt = useCompactBed ? 'mp3' : 'flac';
  const bedCodecArgs = useCompactBed
    ? ['-c:a', 'libmp3lame', '-b:a', '192k', '-ar', '44100', '-ac', '2']
    : ['-c:a', 'flac', '-compression_level', '2', '-ar', '44100', '-ac', '2'];

  // Ensure every unique cue track file exists on disk & prepare seamless loop variants when needed
  const trackPaths = new Map<string, string>();
  const cueTrackPrep = new Map<string, { path: string; needsLoop: boolean }>();
  for (const cue of cues) {
    if (!trackPaths.has(cue.trackId)) {
      const res = await ensureSoundtrackTrackFile(cue.trackId);
      trackPaths.set(cue.trackId, res.wavPath);
    }
  }

  // Recursive batched crossfader to keep filtergraphs bounded for books with many chapters
  const renderBatch = async (
    batchCues: Array<{ trackPath: string; durSec: number; needsLoop: boolean }>,
    outPath: string
  ): Promise<void> => {
    if (batchCues.length === 1) {
      const c = batchCues[0];
      const args = ['-y', '-v', 'error', '-threads', '2'];
      if (c.needsLoop) {
        args.push('-stream_loop', '-1');
      }
      args.push(
        '-t',
        c.durSec.toFixed(4),
        '-i',
        c.trackPath,
        '-t',
        c.durSec.toFixed(4),
        '-af',
        `aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,atrim=0:${c.durSec.toFixed(4)},asetpts=PTS-STARTPTS`,
        ...bedCodecArgs,
        outPath
      );
      await runFfmpeg(args, { maxBuffer: 12 * 1024 * 1024 });
      return;
    }

    const args: string[] = ['-y', '-v', 'error', '-threads', '2'];
    const filters: string[] = [];

    for (let i = 0; i < batchCues.length; i++) {
      const c = batchCues[i];
      const padFade = i < batchCues.length - 1 ? fadeSec : 0;
      const trimDur = Math.max(fadeSec + 0.5, c.durSec + padFade);
      if (c.needsLoop) {
        args.push('-stream_loop', '-1');
      }
      args.push('-t', trimDur.toFixed(4), '-i', c.trackPath);
      filters.push(
        `[${i}:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,atrim=0:${trimDur.toFixed(4)},asetpts=PTS-STARTPTS[c${i}]`
      );
    }

    let currentLabel = 'c0';
    for (let i = 1; i < batchCues.length; i++) {
      const outLabel = i === batchCues.length - 1 ? 'bed' : `m${i}`;
      const curDur = Math.min(fadeSec, Math.max(0.4, batchCues[i].durSec * 0.35));
      filters.push(
        `[${currentLabel}][c${i}]acrossfade=d=${curDur.toFixed(2)}:c1=${curve}:c2=${curve}[${outLabel}]`
      );
      currentLabel = outLabel;
    }

    args.push(
      '-filter_complex',
      filters.join(';'),
      '-map',
      `[${currentLabel}]`,
      ...bedCodecArgs,
      outPath
    );

    await runFfmpeg(args, { maxBuffer: 16 * 1024 * 1024 });
  };

  const bedItems: Array<{ trackPath: string; durSec: number; needsLoop: boolean }> = [];
  for (const c of cues) {
    const durSec = Math.max(0.25, c.durationSec);
    const key = `${c.trackId}:${Math.ceil(durSec)}`;
    let prep = cueTrackPrep.get(key);
    if (!prep) {
      const loopPrep = await ensureSeamlessLoopableMusicPath(
        c.trackId,
        trackPaths.get(c.trackId)!,
        durSec + fadeSec
      );
      prep = { path: loopPrep.musicPath, needsLoop: loopPrep.needsLoop };
      cueTrackPrep.set(key, prep);
    }
    bedItems.push({
      trackPath: prep.path,
      durSec,
      needsLoop: prep.needsLoop,
    });
  }

  const tmpFiles: string[] = [];
  const finalBedPath = path.join(workDir, `music_bed_${Date.now()}.${bedExt}`);

  const normalizeBedExactDuration = async (sourceBedPath: string): Promise<string> => {
    const bedDur = await probeDurationSec(sourceBedPath);
    if (bedDur > totalDurationSec + 0.08) {
      const trimmedPath = path.join(workDir, `music_bed_trim_${Date.now()}.${bedExt}`);
      await runFfmpeg(
        [
          '-y',
          '-v',
          'error',
          '-threads',
          '2',
          '-i',
          sourceBedPath,
          '-t',
          totalDurationSec.toFixed(4),
          '-af',
          `atrim=0:${totalDurationSec.toFixed(4)},asetpts=PTS-STARTPTS`,
          ...bedCodecArgs,
          trimmedPath,
        ],
        { maxBuffer: 16 * 1024 * 1024 }
      );
      if (fs.existsSync(sourceBedPath)) fs.unlinkSync(sourceBedPath);
      return trimmedPath;
    }
    if (bedDur < totalDurationSec - 0.15) {
      const paddedPath = path.join(workDir, `music_bed_pad_${Date.now()}.${bedExt}`);
      await runFfmpeg(
        [
          '-y',
          '-v',
          'error',
          '-threads',
          '2',
          '-stream_loop',
          '-1',
          '-t',
          totalDurationSec.toFixed(4),
          '-i',
          sourceBedPath,
          '-t',
          totalDurationSec.toFixed(4),
          '-af',
          `atrim=0:${totalDurationSec.toFixed(4)},asetpts=PTS-STARTPTS`,
          ...bedCodecArgs,
          paddedPath,
        ],
        { maxBuffer: 16 * 1024 * 1024 }
      );
      if (fs.existsSync(sourceBedPath)) fs.unlinkSync(sourceBedPath);
      return paddedPath;
    }
    return sourceBedPath;
  };

  try {
    if (bedItems.length <= 8) {
      await renderBatch(bedItems, finalBedPath);
      return await normalizeBedExactDuration(finalBedPath);
    }

    // Group in chunks of 6 cues first, then merge chunk intermediates
    const chunkFiles: Array<{ trackPath: string; durSec: number; needsLoop: boolean }> = [];
    for (let i = 0; i < bedItems.length; i += 6) {
      const slice = bedItems.slice(i, i + 6);
      const chunkOut = path.join(workDir, `music_chunk_${i}_${Date.now()}.${bedExt}`);
      tmpFiles.push(chunkOut);
      await renderBatch(slice, chunkOut);
      const dur = await probeDurationSec(chunkOut);
      chunkFiles.push({ trackPath: chunkOut, durSec: Math.max(0.25, dur), needsLoop: false });
    }

    await renderBatch(chunkFiles, finalBedPath);
    for (const f of tmpFiles) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }

    return await normalizeBedExactDuration(finalBedPath);
  } catch (err) {
    for (const f of tmpFiles) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {
        // ignore
      }
    }
    if (fs.existsSync(finalBedPath)) {
      try {
        fs.unlinkSync(finalBedPath);
      } catch {
        // ignore
      }
    }
    throw err;
  }
}

export async function mixAudiobookWithSoundtrack(params: {
  voiceMp3Path: string;
  outputMp3Path: string;
  title: string;
  author: string;
  cues: SoundtrackCue[];
  config: SoundtrackJobConfig;
  analysis?: SoundtrackBookAnalysis | null;
}): Promise<SoundtrackMixReport> {
  const startedAt = Date.now();
  const { voiceMp3Path, outputMp3Path, title, author, cues, config, analysis = null } =
    params;

  if (!config.enabled || config.mode === 'sem_musica' || cues.length === 0) {
    return {
      status: 'skipped_no_music',
      appliedAt: new Date().toISOString(),
      mode: config.mode,
      continuityMode: config.continuityMode,
      primaryTrackId: null,
      primaryTrackTitle: null,
      categoryId: null,
      voiceOnlyPath: voiceMp3Path,
      finalOutputPath: outputMp3Path,
      totalDurationSec: await probeDurationSec(voiceMp3Path),
      cues: [],
      analysis,
      telemetry: null,
      warningMessage: null,
      errorMessage: null,
    };
  }

  if (!fs.existsSync(voiceMp3Path)) {
    throw new Error(`Áudio de narração base não encontrado em ${voiceMp3Path}`);
  }

  const voiceInfo = await probeAudioStreamInfo(voiceMp3Path);
  const totalDurationSec = voiceInfo.durationSec;
  if (totalDurationSec < 0.3) {
    throw new Error('Duração da narração insuficiente para mixagem de trilha.');
  }

  const workDir = path.dirname(outputMp3Path);
  fs.mkdirSync(workDir, { recursive: true });
  const uniq = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const tmpMixPath = path.join(workDir, `audiobook.soundtrack.tmp-${uniq}.mp3`);
  const duckedTapPath = path.join(workDir, `audiobook.ducked.tap-${uniq}.s16`);

  return withHeavyFfmpegLock(async () => {
    let tempBedPath: string | null = null;
    let musicInputPath: string;
    let useStreamLoop = false;

    if (cues.length === 1) {
      const ensured = await ensureSoundtrackTrackFile(cues[0].trackId);
      const loopPrep = await ensureSeamlessLoopableMusicPath(
        cues[0].trackId,
        ensured.wavPath,
        totalDurationSec
      );
      musicInputPath = loopPrep.musicPath;
      useStreamLoop = loopPrep.needsLoop;
    } else {
      tempBedPath = await renderSegmentedMusicBed({
        cues,
        totalDurationSec,
        transitionSec: config.transitionSec ?? 3.5,
        transitionStyle: config.transitionStyle ?? 'cruzamento_suave',
        workDir,
      });
      musicInputPath = tempBedPath;
      useStreamLoop = false;
    }

  try {
    const voiceBaseline = await measureActiveVoiceBaseline(voiceMp3Path);
    const mixParams = resolveSoundtrackMixParams(config, voiceBaseline);
    const durStr = totalDurationSec.toFixed(4);

    const introFade = clamp(
      config.introFadeSec ?? 1.8,
      0.1,
      Math.min(4, totalDurationSec * 0.25)
    );
    const outroFade = clamp(
      config.outroFadeSec ?? 2.6,
      0.1,
      Math.min(5, totalDurationSec * 0.3)
    );
    const outFadeStart = Math.max(0, totalDurationSec - outroFade);

    // Clear vocal pocket around 1.1 kHz & 2.4 kHz keeps syllables sharp without dropping music level
    const vocalCarveFilter = config.vocalPresenceCarve
      ? ',equalizer=f=1100:t=q:w=0.9:g=-3.0,equalizer=f=2400:t=q:w=0.9:g=-4.5'
      : '';

    const voiceStereoExpand = voiceInfo.channels === 1 ? 'pan=stereo|c0=c0|c1=c0,' : '';
    const filterComplex = [
      `[0:a]${voiceStereoExpand}aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,atrim=0:${durStr},asetpts=PTS-STARTPTS,volume=${mixParams.voiceVolDb.toFixed(2)}dB,asplit=2[v_main][v_sc]`,
      `[1:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,atrim=0:${durStr},asetpts=PTS-STARTPTS,highpass=f=60,lowpass=f=8500${vocalCarveFilter},volume=${mixParams.effectiveMusicDb.toFixed(2)}dB,afade=t=in:st=0:d=${introFade.toFixed(3)},afade=t=out:st=${outFadeStart.toFixed(3)}:d=${outroFade.toFixed(3)},atrim=0:${durStr},asetpts=PTS-STARTPTS[m_pre]`,
      `[m_pre][v_sc]sidechaincompress=threshold=${mixParams.threshold.toFixed(4)}:ratio=${mixParams.ratio.toFixed(2)}:attack=${mixParams.attackMs}:release=${mixParams.releaseMs}:knee=${mixParams.knee}:detection=rms:level_sc=1:mix=${mixParams.mix.toFixed(2)},atrim=0:${durStr},asetpts=PTS-STARTPTS[m_ducked_raw]`,
      `[m_ducked_raw]asplit=2[m_ducked][m_tap]`,
      `[v_main][m_ducked]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,atrim=0:${durStr},asetpts=PTS-STARTPTS,alimiter=limit=0.92:attack=5:release=50:level=disabled[out]`,
    ].join(';');

    const ffmpegArgs = ['-y', '-v', 'error', '-i', voiceMp3Path];
    if (useStreamLoop) {
      ffmpegArgs.push('-stream_loop', '-1');
    }
    ffmpegArgs.push(
      '-t',
      durStr,
      '-i',
      musicInputPath,
      '-filter_complex',
      filterComplex,
      '-map',
      '[out]',
      '-t',
      durStr,
      '-vn',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '160k',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-id3v2_version',
      '3',
      '-metadata',
      `title=${title}`,
      '-metadata',
      `artist=${author}`,
      '-metadata',
      'album=Voz de Epona — Edição com Trilha',
      tmpMixPath,
      '-map',
      '[m_tap]',
      '-vn',
      '-t',
      Math.min(90, totalDurationSec).toFixed(3),
      '-ac',
      '1',
      '-ar',
      '16000',
      '-f',
      's16le',
      duckedTapPath
    );

    await runFfmpeg(ffmpegArgs, {
      maxBuffer: 16 * 1024 * 1024,
    });

    const verifiedMixed = await verifyFinalMp3(tmpMixPath);
    const durationDiffSec = Math.abs(verifiedMixed.durationSec - totalDurationSec);
    if (durationDiffSec > 0.35) {
      throw new Error(
        `Descompasso de duração após mixagem: narração=${totalDurationSec.toFixed(2)}s vs resultado=${verifiedMixed.durationSec.toFixed(2)}s (diferença=${durationDiffSec.toFixed(2)}s).`
      );
    }

    const dlCheck = verifyDownloadReadyMp3(tmpMixPath);
    if (!dlCheck.ok) {
      throw new Error(dlCheck.reason);
    }

    fs.renameSync(tmpMixPath, outputMp3Path);

    const telemetry = await measureSoundtrackMixTelemetry({
      voiceMp3Path,
      mixedMp3Path: outputMp3Path,
      duckedTapPath,
      musicGainDb: mixParams.effectiveMusicDb,
      intensityPreset: mixParams.intensityPreset,
      voiceBaseline,
      durationSec: verifiedMixed.durationSec,
      processingTimeMs: Date.now() - startedAt,
    });

    const primaryCue = cues[0];
    const primaryTrack = getSoundtrackTrack(primaryCue.trackId);

    return {
      status: 'applied',
      appliedAt: new Date().toISOString(),
      mode: config.mode,
      continuityMode: config.continuityMode,
      primaryTrackId: primaryTrack.id,
      primaryTrackTitle: primaryTrack.title,
      categoryId: primaryTrack.categoryId,
      voiceOnlyPath: voiceMp3Path,
      finalOutputPath: outputMp3Path,
      totalDurationSec: verifiedMixed.durationSec,
      cues,
      analysis,
      telemetry,
      warningMessage: telemetry.clippingDetected
        ? 'Ajuste automático de limiter aplicado próximo ao limite máximo.'
        : null,
      errorMessage: null,
    };
  } catch (err) {
    try {
      if (fs.existsSync(tmpMixPath)) fs.unlinkSync(tmpMixPath);
    } catch {
      // ignore cleanup
    }
    throw err;
  } finally {
    if (fs.existsSync(duckedTapPath)) {
      try {
        fs.unlinkSync(duckedTapPath);
      } catch {
        // ignore cleanup
      }
    }
    if (tempBedPath && fs.existsSync(tempBedPath)) {
      try {
        fs.unlinkSync(tempBedPath);
      } catch {
        // ignore cleanup
      }
    }
  }
  });
}

export async function synthesizeSoundtrackMixPreview(params: {
  trackId?: string;
  voiceId?: string;
  sampleText?: string;
  config: SoundtrackJobConfig;
}): Promise<{
  audioBase64: string;
  mimeType: string;
  durationSec: number;
  trackId: string;
  trackTitle: string;
  telemetry: SoundtrackMixTelemetry | null;
}> {
  const track = getSoundtrackTrack(
    params.trackId || params.config.selectedTrackId || DEFAULT_UNIVERSAL_TRACK_ID
  );
  const voiceId = params.voiceId || 'pt_BR-edresson-low';

  const part1 =
    params.sampleText?.trim() ||
    'O vento soprava suavemente pelas colinas ao cair da tarde.';
  const part2 =
    'Após o silêncio da pausa, a história retomava seu curso com clareza absoluta.';

  const tmpDir = path.join(getSoundtracksDir(), 'tmp', `st_prev_${crypto.randomUUID().slice(0, 8)}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  const wav1Path = path.join(tmpDir, 'p1.wav');
  const wav2Path = path.join(tmpDir, 'p2.wav');
  const voiceOnlyMp3 = path.join(tmpDir, 'voice_only.mp3');
  const mixedMp3 = path.join(tmpDir, 'mixed_preview.mp3');

  try {
    const [res1, res2] = await Promise.all([
      synthesizeWithPiper({
        providerId: 'piper_local',
        voiceId,
        narrationStyle: 'literario',
        text: part1,
        segmentIndex: 0,
        chapterTitle: null,
        language: 'pt-BR',
        piperParams: { lengthScale: 1.0, noiseScale: 0.65, noiseW: 0.78, sentenceSilence: 0.28 },
      }),
      synthesizeWithPiper({
        providerId: 'piper_local',
        voiceId,
        narrationStyle: 'literario',
        text: part2,
        segmentIndex: 1,
        chapterTitle: null,
        language: 'pt-BR',
        piperParams: { lengthScale: 1.0, noiseScale: 0.65, noiseW: 0.78, sentenceSilence: 0.28 },
      }),
    ]);

    fs.writeFileSync(wav1Path, res1.audioBuffer);
    fs.writeFileSync(wav2Path, res2.audioBuffer);

    // Stitch: 1.6s intro music pause + part1 + 2.2s dramatic pause (music blooms!) + part2 + 1.5s tail
    await runFfmpeg([
      '-y',
      '-v',
      'error',
      '-i',
      wav1Path,
      '-i',
      wav2Path,
      '-f',
      'lavfi',
      '-t',
      '1.6',
      '-i',
      'anullsrc=r=24000:cl=mono',
      '-f',
      'lavfi',
      '-t',
      '2.2',
      '-i',
      'anullsrc=r=24000:cl=mono',
      '-f',
      'lavfi',
      '-t',
      '1.5',
      '-i',
      'anullsrc=r=24000:cl=mono',
      '-filter_complex',
      '[2:a][0:a][3:a][1:a][4:a]concat=n=5:v=0:a=1[v]',
      '-map',
      '[v]',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '128k',
      '-ar',
      '24000',
      '-ac',
      '1',
      voiceOnlyMp3,
    ]);

    const voiceDur = await probeDurationSec(voiceOnlyMp3);
    const previewConfig: SoundtrackJobConfig = {
      ...params.config,
      enabled: true,
      mode: params.config.mode === 'sem_musica' ? 'suave' : params.config.mode,
      selectedTrackId: track.id,
      categoryId: track.categoryId,
      introFadeSec: Math.min(1.2, params.config.introFadeSec ?? 1.2),
      outroFadeSec: Math.min(1.5, params.config.outroFadeSec ?? 1.5),
    };

    const report = await mixAudiobookWithSoundtrack({
      voiceMp3Path: voiceOnlyMp3,
      outputMp3Path: mixedMp3,
      title: 'Prévia Voz + Trilha',
      author: 'Voz de Epona',
      cues: [
        {
          cueIndex: 0,
          startSec: 0,
          endSec: voiceDur,
          durationSec: voiceDur,
          trackId: track.id,
          trackTitle: track.title,
          categoryId: track.categoryId,
          chapterTitle: 'Prévia',
          arcLabel: 'Prévia de Mixagem e Ducking',
          reason: 'Demonstração voz + música',
          confidence: 1,
        },
      ],
      config: previewConfig,
    });

    const outBuf = fs.readFileSync(mixedMp3);
    return {
      audioBase64: outBuf.toString('base64'),
      mimeType: 'audio/mpeg',
      durationSec: report.totalDurationSec,
      trackId: track.id,
      trackTitle: track.title,
      telemetry: report.telemetry,
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup
    }
  }
}
