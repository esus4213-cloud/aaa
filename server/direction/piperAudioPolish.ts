import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runFfmpeg } from '../media/ffmpegResolver.ts';
import { applyStudioVocalChain, resolveStudioVocalPreset } from './studioVocalChain.ts';

function getTmpPolishDir(): string {
  const dir = path.resolve(process.cwd(), 'data', 'direction_tmp');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Trims Piper's excessive raw leading/trailing digital silence without chopping
 * soft initial or final consonants (s, f, t, p), keeping calibrated margins
 * so downstream literary pauses remain accurate and crisp.
 */
export function trimPiperTechnicalSilencePcm16(
  pcm: Buffer,
  sampleRate: number,
  options?: { keepLeadMs?: number; keepTrailMs?: number }
): { pcm: Buffer; trimmedLeadMs: number; trimmedTrailMs: number } {
  const sampleCount = Math.floor(pcm.length / 2);
  if (sampleCount < Math.round(0.08 * sampleRate)) {
    return { pcm, trimmedLeadMs: 0, trimmedTrailMs: 0 };
  }

  const keepLeadSamples = Math.round(((options?.keepLeadMs ?? 16) / 1000) * sampleRate);
  const keepTrailSamples = Math.round(((options?.keepTrailMs ?? 28) / 1000) * sampleRate);
  const windowSamples = Math.max(16, Math.round(0.006 * sampleRate));
  const ampThreshold = 135; // ~ -47.7 dBFS catches quiet fricatives reliably
  const rmsThreshold = 0.0028;

  let firstActive = -1;
  for (let i = 0; i < sampleCount; i++) {
    const absRaw = Math.abs(pcm.readInt16LE(i * 2));
    if (absRaw >= ampThreshold) {
      firstActive = i;
      break;
    }
    if (i % windowSamples === 0 && i + windowSamples <= sampleCount) {
      let sumSq = 0;
      for (let w = 0; w < windowSamples; w++) {
        const s = pcm.readInt16LE((i + w) * 2) / 32768;
        sumSq += s * s;
      }
      if (Math.sqrt(sumSq / windowSamples) >= rmsThreshold) {
        firstActive = i;
        break;
      }
    }
  }

  if (firstActive === -1) {
    return { pcm, trimmedLeadMs: 0, trimmedTrailMs: 0 };
  }

  let lastActive = sampleCount - 1;
  for (let i = sampleCount - 1; i >= firstActive; i--) {
    const absRaw = Math.abs(pcm.readInt16LE(i * 2));
    if (absRaw >= ampThreshold) {
      lastActive = i;
      break;
    }
  }

  const startSample = Math.max(0, firstActive - keepLeadSamples);
  const endSample = Math.min(sampleCount, lastActive + 1 + keepTrailSamples);

  if (endSample - startSample < Math.round(0.04 * sampleRate)) {
    return { pcm, trimmedLeadMs: 0, trimmedTrailMs: 0 };
  }

  const trimmedLeadMs = Math.round((startSample / sampleRate) * 1000);
  const trimmedTrailMs = Math.round(((sampleCount - endSample) / sampleRate) * 1000);

  return {
    pcm: pcm.subarray(startSample * 2, endSample * 2),
    trimmedLeadMs,
    trimmedTrailMs,
  };
}

/**
 * Processes a mono PCM16 chunk with optional technical silence trimming, gain
 * adjustment, smooth raised-cosine fades, and calibrated pre/post silence pads.
 */
export function processDirectedPcm16Chunk(params: {
  pcm: Buffer;
  sampleRate: number;
  pauseBeforeMs: number;
  pauseAfterMs: number;
  gainLinear: number;
  trimTechnicalSilence?: boolean;
}): Buffer {
  const { sampleRate, pauseBeforeMs, pauseAfterMs, gainLinear, trimTechnicalSilence } = params;
  const activePcm = trimTechnicalSilence
    ? trimPiperTechnicalSilencePcm16(params.pcm, sampleRate).pcm
    : params.pcm;

  const sampleCount = Math.floor(activePcm.length / 2);
  const beforeSec = Math.max(0, Math.min(1.5, pauseBeforeMs / 1000));
  const afterSec = Math.max(0, Math.min(1.8, pauseAfterMs / 1000));
  const beforeSamples = Math.round(beforeSec * sampleRate);
  const afterSamples = Math.round(afterSec * sampleRate);
  const totalSamples = beforeSamples + sampleCount + afterSamples;
  const outPcm = Buffer.alloc(totalSamples * 2);

  const fadeInSamples = Math.min(sampleCount, Math.round(0.006 * sampleRate));
  const fadeOutSamples =
    sampleCount > Math.round(0.08 * sampleRate)
      ? Math.min(sampleCount, Math.round(0.01 * sampleRate))
      : 0;

  const outOffsetBytes = beforeSamples * 2;
  for (let i = 0; i < sampleCount; i++) {
    let val = activePcm.readInt16LE(i * 2) * gainLinear;
    if (fadeInSamples > 0 && i < fadeInSamples) {
      // Smooth raised-cosine fade-in prevents micro-clicks
      const t = i / fadeInSamples;
      val *= 0.5 * (1 - Math.cos(Math.PI * t));
    } else if (fadeOutSamples > 0 && i >= sampleCount - fadeOutSamples) {
      const rem = (sampleCount - 1 - i) / fadeOutSamples;
      val *= 0.5 * (1 - Math.cos(Math.PI * Math.max(0, rem)));
    }
    const clamped = val > 32767 ? 32767 : val < -32768 ? -32768 : Math.round(val);
    outPcm.writeInt16LE(clamped, outOffsetBytes + i * 2);
  }

  return outPcm;
}

/**
 * Applies a transparent mastering-grade voice polish pass via FFmpeg:
 * - gentle highpass=f=65 to eliminate sub-bass rumble/DC without thinning speech
 * - brickwall peak limiter (alimiter=limit=0.90) to prevent any digital clipping
 * Zero reverb, zero artificial echo, zero metallic filtering.
 */
export async function polishSegmentWavBuffer(params: {
  inputWavBuf: Buffer;
  sampleRate: number;
  enablePolish?: boolean;
  enableLimiter?: boolean;
  masteringPreset?: string | null;
}): Promise<Buffer> {
  const usePolish = params.enablePolish !== false;
  const useLimiter = params.enableLimiter !== false;
  const presetSpec = params.masteringPreset ? resolveStudioVocalPreset(params.masteringPreset) : null;
  const useStudioChain = Boolean(
    presetSpec && presetSpec.id !== 'natural' && presetSpec.id !== 'standard'
  );

  if (useStudioChain && presetSpec) {
    const chainRes = await applyStudioVocalChain({
      inputWavBuf: params.inputWavBuf,
      presetId: presetSpec.id,
      sampleRate: params.sampleRate || 16000,
      enableLimiter: useLimiter,
    });
    return chainRes.wavBuffer;
  }

  if (!usePolish && !useLimiter) {
    return params.inputWavBuf;
  }

  const filters: string[] = [];
  if (usePolish) {
    filters.push('highpass=f=65');
  }
  if (useLimiter) {
    filters.push('alimiter=limit=0.90:attack=4:release=45:level=disabled');
  }

  const tmpDir = getTmpPolishDir();
  const id = crypto.randomUUID().slice(0, 10);
  const inPath = path.join(tmpDir, `polish_in_${id}.wav`);
  const outPath = path.join(tmpDir, `polish_out_${id}.wav`);

  try {
    fs.writeFileSync(inPath, params.inputWavBuf);
    await runFfmpeg([
      '-y',
      '-i',
      inPath,
      '-af',
      filters.join(','),
      '-ar',
      String(params.sampleRate || 16000),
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
