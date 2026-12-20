import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AudioFormatCapacitySpec,
  BookRecord,
  CapacityTierEstimate,
  ProductionResourceEstimate,
  ProductionStorageStrategy,
  VideoResolution,
  VideoVisualStyle,
} from '../types.ts';

import {
  getDirectorySizeBytes,
  getHardwareRuntimeProfile,
} from './hardwareProfile.ts';
import { getStorageStatusReport } from '../storage/storageManager.ts';

export const MAX_TARGET_AUDIOBOOK_HOURS = Number(
  process.env.EPONA_MAX_AUDIOBOOK_HOURS || 10_000
);

export function getHostSystemResources(targetDir?: string): {
  freeDiskBytes: number;
  totalDiskBytes: number;
  totalRamBytes: number;
  freeRamBytes: number;
  cpuCores: number;
  swapBytes: number;
} {
  const probeDir = targetDir || path.resolve(process.cwd(), 'data');
  let freeDiskBytes = 0;
  let totalDiskBytes = 0;
  try {
    fs.mkdirSync(probeDir, { recursive: true });
    const stats = fs.statfsSync(probeDir);
    freeDiskBytes = Number(stats.bavail) * Number(stats.bsize);
    totalDiskBytes = Number(stats.blocks) * Number(stats.bsize);
  } catch {
    freeDiskBytes = 0;
    totalDiskBytes = 0;
  }

  let swapBytes = 0;
  try {
    if (fs.existsSync('/proc/meminfo')) {
      const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
      const m = /SwapTotal:\s+(\d+)\s+kB/i.exec(meminfo);
      if (m) {
        swapBytes = Number(m[1]) * 1024;
      }
    }
  } catch {
    swapBytes = 0;
  }

  return {
    freeDiskBytes,
    totalDiskBytes,
    totalRamBytes: os.totalmem(),
    freeRamBytes: os.freemem(),
    cpuCores: Math.max(1, os.cpus()?.length || 1),
    swapBytes,
  };
}

function getStrategyLabel(strategy: ProductionStorageStrategy): string {
  switch (strategy) {
    case 'progressive_external_storage':
      return 'Exportação progressiva em armazenamento externo';
    case 'progressive_wav_rf64':
      return 'Gravação progressiva WAV/RF64 (64 bits)';
    case 'insufficient_disk':
      return 'Espaço insuficiente — configure armazenamento externo ou libere disco';
    case 'progressive_rolling_mp3':
    default:
      return 'Exportação progressiva em lotes (disco local)';
  }
}

export function estimateProductionResources(params: {
  book?: Pick<BookRecord, 'wordCount' | 'charCount' | 'chapters'> | null;
  wordCount?: number;
  charCount?: number;
  chapterCount?: number;
  targetSegmentChars?: number;
  narrationSpeed?: number;
  useDirection?: boolean;
  useSoundtrack?: boolean;
  soundtrackMode?: string;
  includeVideo?: boolean;
  videoResolution?: VideoResolution;
  videoVisualStyle?: VideoVisualStyle;
  subtitlesEnabled?: boolean;
  providerId?: string;
  durationSecOverride?: number;
  completedSegmentsCount?: number;
  committedBytes?: number;
  storageOverrideFreeBytes?: number;
  outputFormat?: 'mp3' | 'wav';
  sampleRate?: number;
  bitDepth?: number;
  channels?: number;
}): ProductionResourceEstimate {
  const wordCount = Math.max(0, params.wordCount ?? params.book?.wordCount ?? 0);
  const charCount = Math.max(
    wordCount * 5,
    params.charCount ?? params.book?.charCount ?? wordCount * 6
  );
  const chapterCount = Math.max(
    1,
    params.chapterCount ?? params.book?.chapters?.length ?? 1
  );
  const targetChars = Math.max(400, params.targetSegmentChars ?? 1400);
  const speed = Math.max(0.65, Math.min(1.6, params.narrationSpeed ?? 1.0));

  // Typical Portuguese audiobook narration ~145 words/min (~8,700 words/hour at 1.0x)
  const wordsPerSecond = (145 / 60) * speed;
  const estimatedDurationSec =
    typeof params.durationSecOverride === 'number' && params.durationSecOverride > 0
      ? params.durationSecOverride
      : Math.max(1, Math.round(wordCount / Math.max(0.5, wordsPerSecond)));
  const estimatedHours = Number((estimatedDurationSec / 3600).toFixed(2));
  const segmentCount = Math.max(1, Math.ceil(charCount / targetChars));
  const completedCount = Math.max(
    0,
    Math.min(segmentCount, Math.floor(params.completedSegmentsCount ?? 0))
  );
  const pendingSegmentCount = Math.max(0, segmentCount - completedCount);

  const storageStatus = getStorageStatusReport({ skipProbe: true });
  const hardwareProfile = getHardwareRuntimeProfile(storageStatus.activeRoot);
  const hostResources = getHostSystemResources(storageStatus.activeRoot);
  const effectiveFreeDiskBytes =
    typeof params.storageOverrideFreeBytes === 'number' && params.storageOverrideFreeBytes >= 0
      ? params.storageOverrideFreeBytes
      : storageStatus.activeFreeBytes > 0
        ? storageStatus.activeFreeBytes
        : hostResources.freeDiskBytes;

  const usedLibraryBytes = getDirectorySizeBytes(path.resolve(process.cwd(), 'data'), 15_000);

  // Dynamic format size:
  // - Final MP3: 128 kbps mono/voice (16,000 B/s = 57.6 MB/h) or 160 kbps stereo with soundtrack (20,000 B/s = 72.0 MB/h)
  // - WAV PCM: sampleRate * (bitDepth / 8) * channels (e.g. 24 kHz 16-bit mono = 48,000 B/s = 172.8 MB/h; 44.1 kHz 16-bit stereo = 176,400 B/s = 635.0 MB/h)
  const outputFormat: 'mp3' | 'wav' =
    params.outputFormat ?? (storageStatus.config.exportMode === 'progressive_wav_rf64' ? 'wav' : 'mp3');
  const bitrateBps = params.useSoundtrack ? 160_000 : 128_000;
  const wavSampleRate = Math.max(8_000, Math.min(96_000, Math.round(params.sampleRate ?? (params.useSoundtrack ? 44_100 : 24_000))));
  const wavBitDepth = params.bitDepth === 24 ? 24 : params.bitDepth === 32 ? 32 : 16;
  const wavChannels = params.channels === 2 || (params.channels === undefined && params.useSoundtrack) ? 2 : 1;
  const wavBytesPerSec = wavSampleRate * (wavBitDepth / 8) * wavChannels;
  const mp3BytesPerSec = bitrateBps / 8;

  const bytesPerSecFinal = outputFormat === 'wav' ? wavBytesPerSec : mp3BytesPerSec;
  const bytesPerHour = Math.round(bytesPerSecFinal * 3600);
  const mbPerHour = Number((bytesPerHour / (1000 * 1000)).toFixed(1));
  const audioFormatSpec: AudioFormatCapacitySpec = {
    format: outputFormat,
    bitrateKbps: Math.round(bitrateBps / 1000),
    sampleRate: wavSampleRate,
    bitDepth: wavBitDepth,
    channels: wavChannels,
    bytesPerHour,
    mbPerHour,
  };

  const estimatedMp3Bytes = Math.round(estimatedDurationSec * mp3BytesPerSec) + 256_000;
  const estimatedAudiobookWavBytes = Math.round(estimatedDurationSec * wavBytesPerSec) + 80;
  const requiresRf64Wav = estimatedAudiobookWavBytes >= 0xffffffff;

  // Rolling-batch temp model (NEVER assumes full-book WAV + ALL batches + duplicate voice MP3 simultaneously!)
  const avgSegDurationSec = estimatedDurationSec / Math.max(1, segmentCount);
  const activeBatchSegments = Math.min(
    Math.max(1, pendingSegmentCount || segmentCount),
    Math.max(8, hardwareProfile.mp3BatchSize)
  );
  const batchDurationSec = avgSegDurationSec * activeBatchSegments;

  // Pending WAV window held simultaneously (~1 rolling batch + 15% safety for segment retries)
  const rollingWavWindowBytes = Math.round(batchDurationSec * 46_000 * 1.15);
  // Single active encoded batch MP3 before immediate append+unlink
  const rollingBatchMp3Bytes = Math.round(batchDurationSec * mp3BytesPerSec * 1.25);
  // Checkpoint manifest + SQLite WAL headroom + playback index
  const estimatedCheckpointBytes = Math.min(
    32 * 1024 * 1024,
    Math.max(2 * 1024 * 1024, segmentCount * 1024 + 1024 * 1024)
  );

  // Pending segments total only matters when auto-pruning is disabled by user
  const autoPrune = storageStatus.config.autoPruneCommittedSegments;
  const estimatedPendingSegmentsBytes = autoPrune
    ? rollingWavWindowBytes
    : Math.round(avgSegDurationSec * pendingSegmentCount * 46_000);

  const estimatedVoiceTempBytes = estimatedPendingSegmentsBytes + rollingBatchMp3Bytes;

  // Soundtrack bed is generated in streaming/windowed cues; keep realistic temp budget
  const estimatedSoundtrackTempBytes = params.useSoundtrack
    ? Math.min(
        Math.round(estimatedDurationSec * 24_000),
        Math.max(32 * 1024 * 1024, Math.round(batchDurationSec * 32_000 * 2))
      )
    : 0;

  let estimatedVideoMp4Bytes = 0;
  let estimatedVideoTempBytes = 0;
  if (params.includeVideo) {
    const res = params.videoResolution ?? '720p';
    const style = params.videoVisualStyle ?? 'static_cover';
    const isAnimated = style !== 'static_cover' && style !== 'cover_info_card';
    const totalVideoKbps =
      res === '1080p'
        ? isAnimated
          ? 750
          : 260
        : isAnimated
          ? 480
          : 220;
    estimatedVideoMp4Bytes = Math.round((estimatedDurationSec * totalVideoKbps * 1000) / 8) + 512_000;
    // Chunked video rendering only keeps active chunk window + final MP4
    estimatedVideoTempBytes = Math.min(
      Math.round(estimatedVideoMp4Bytes * 0.25),
      512 * 1024 * 1024
    );
  }

  const safetyMarginBytes = Math.max(
    64 * 1024 * 1024,
    storageStatus.config.safetyMarginBytes || 256 * 1024 * 1024
  );
  const recoveryReserveBytes = safetyMarginBytes;
  const committedBytes = Math.max(0, Math.floor(params.committedBytes ?? 0));
  const remainingFinalBytes = Math.max(0, estimatedMp3Bytes - committedBytes);

  const estimatedFinalBytes = estimatedMp3Bytes + estimatedVideoMp4Bytes;
  const estimatedTempWorkingBytes =
    estimatedVoiceTempBytes + estimatedSoundtrackTempBytes + estimatedVideoTempBytes;

  // Dynamic total required space: remaining final file + rolling temp working window + checkpoints + safety margin
  const totalRequiredBytes =
    remainingFinalBytes +
    estimatedVideoMp4Bytes +
    estimatedTempWorkingBytes +
    estimatedCheckpointBytes +
    safetyMarginBytes;

  const usableFreeBytes = Math.max(0, effectiveFreeDiskBytes - safetyMarginBytes - estimatedTempWorkingBytes - estimatedCheckpointBytes);
  const estimatedMaxSupportedHours =
    effectiveFreeDiskBytes > 0
      ? Number(
          Math.max(
            0,
            usableFreeBytes / Math.max(1, bytesPerSecFinal * 3600)
          ).toFixed(1)
        )
      : 0;

  // Dynamic capacity tiers for long-duration planning (no artificial duration cap!)
  const TIER_HOURS = [10, 25, 50, 100, 250, 500, 1000];
  const tierBatchWavBytes = Math.round(
    Math.min(3600, Math.max(600, avgSegDurationSec * Math.max(8, hardwareProfile.mp3BatchSize))) * 46_000 * 1.15
  );
  const tierBatchMp3Bytes = Math.round(
    Math.min(3600, Math.max(600, avgSegDurationSec * Math.max(8, hardwareProfile.mp3BatchSize))) * mp3BytesPerSec * 1.25
  );
  const capacityTiers: CapacityTierEstimate[] = TIER_HOURS.map((hours) => {
    const durSec = hours * 3600;
    const tierMp3Bytes = Math.round(durSec * mp3BytesPerSec) + 256_000;
    const tierWavBytes = Math.round(durSec * wavBytesPerSec) + 80;
    const tierEstSegments = Math.ceil((hours * 8700 * 6) / targetChars);
    const tierCheckpointBytes = Math.min(
      64 * 1024 * 1024,
      Math.max(2 * 1024 * 1024, tierEstSegments * 1024 + 1024 * 1024)
    );
    const tierSoundtrackTemp = params.useSoundtrack ? 64 * 1024 * 1024 : 0;
    const tierTempWorkingBytes = autoPrune
      ? tierBatchWavBytes + tierBatchMp3Bytes + tierSoundtrackTemp
      : Math.round(durSec * 46_000) + tierBatchMp3Bytes + tierSoundtrackTemp;
    const requiredMp3Bytes = tierMp3Bytes + tierTempWorkingBytes + tierCheckpointBytes + safetyMarginBytes;
    const requiredWavBytes = tierWavBytes + tierTempWorkingBytes + tierCheckpointBytes + safetyMarginBytes;
    return {
      hours,
      mp3Bytes: tierMp3Bytes,
      wavBytes: tierWavBytes,
      tempWorkingBytes: tierTempWorkingBytes,
      requiredMp3Bytes,
      requiredWavBytes,
      fitsMp3: effectiveFreeDiskBytes === 0 || requiredMp3Bytes <= effectiveFreeDiskBytes,
      fitsWav: effectiveFreeDiskBytes === 0 || requiredWavBytes <= effectiveFreeDiskBytes,
    };
  });

  const estimatedExportBytes = estimatedMp3Bytes;
  const canStoreMp3 =
    effectiveFreeDiskBytes === 0 ||
    totalRequiredBytes <= effectiveFreeDiskBytes;
  const canStoreWav =
    effectiveFreeDiskBytes === 0 ||
    estimatedAudiobookWavBytes + estimatedTempWorkingBytes + estimatedCheckpointBytes + safetyMarginBytes <=
      effectiveFreeDiskBytes;

  let productionStrategy: ProductionStorageStrategy = storageStatus.externalReady
    ? 'progressive_external_storage'
    : 'progressive_rolling_mp3';
  if (storageStatus.config.exportMode === 'progressive_wav_rf64' && canStoreWav) {
    productionStrategy = 'progressive_wav_rf64';
  }
  if (!canStoreMp3) {
    productionStrategy = 'insufficient_disk';
  }

  const recommendedExportMode: 'single_mp3' | 'single_wav_riff' | 'single_wav_rf64' | 'manifest_segmented' =
    !canStoreMp3
      ? 'manifest_segmented'
      : requiresRf64Wav
        ? canStoreWav
          ? 'single_wav_rf64'
          : 'single_mp3'
        : estimatedHours > 24
          ? 'single_mp3'
          : 'single_wav_riff';

  // Processing time estimates
  const isLocalPiper = !params.providerId || params.providerId === 'piper-local-tts';
  const voiceRealTimeFactor = isLocalPiper ? 12 : 3.5;
  const remainingRatio = segmentCount > 0 ? pendingSegmentCount / segmentCount : 1;
  const voiceMin = Number(
    ((estimatedDurationSec * remainingRatio) / 60 / voiceRealTimeFactor).toFixed(1)
  );
  const assemblyMin = Number((estimatedDurationSec / 60 / 50).toFixed(1));
  const soundtrackMin = params.useSoundtrack
    ? Number((estimatedDurationSec / 60 / 28).toFixed(1))
    : 0;
  const videoRtf = !params.includeVideo
    ? 0
    : params.videoVisualStyle &&
        params.videoVisualStyle !== 'static_cover' &&
        params.videoVisualStyle !== 'cover_info_card'
      ? params.videoResolution === '1080p'
        ? 4.5
        : 8
      : params.videoResolution === '1080p'
        ? 18
        : 28;
  const videoMin = params.includeVideo
    ? Number((estimatedDurationSec / 60 / Math.max(1, videoRtf)).toFixed(1))
    : 0;

  const warnings: string[] = [];
  const blockers: string[] = [];
  const recommendations: string[] = [];

  if (estimatedHours > MAX_TARGET_AUDIOBOOK_HOURS) {
    const formattedLimit =
      MAX_TARGET_AUDIOBOOK_HOURS === 10_000
        ? '10.000'
        : String(MAX_TARGET_AUDIOBOOK_HOURS);
    blockers.push(
      `Duração estimada (~${estimatedHours}h) excede a arquitetura máxima suportada de ${formattedLimit}h por produção única.`
    );
    recommendations.push(
      `Divida a obra em volumes de até ${formattedLimit}h para manter manifesto, checkpoints e reprodução instantânea.`
    );
  }

  if (!canStoreMp3) {
    const reqGb = (totalRequiredBytes / 1024 ** 3).toFixed(2);
    const freeGb = (effectiveFreeDiskBytes / 1024 ** 3).toFixed(2);
    const maxHoursLabel = estimatedMaxSupportedHours.toFixed(1);
    blockers.push(
      `Espaço livre insuficiente para concluir esta produção (${reqGb} GB necessários com lotes progressivos vs ${freeGb} GB livres — capacidade atual: ~${maxHoursLabel}h).`
    );
    recommendations.push(
      storageStatus.externalReady
        ? 'Libere espaço no armazenamento externo configurado ou reduza o tamanho do lote/trilha sonora.'
        : 'Configure um armazenamento externo em Configurações ou libere espaço em disco no servidor.'
    );
  } else if (
    effectiveFreeDiskBytes > 0 &&
    totalRequiredBytes > effectiveFreeDiskBytes * 0.75
  ) {
    warnings.push(
      `Esta produção utilizará mais de 75% do espaço livre atual (${(totalRequiredBytes / 1024 ** 3).toFixed(2)} GB de ${(effectiveFreeDiskBytes / 1024 ** 3).toFixed(2)} GB). A limpeza automática de lotes progressivos manterá o uso sob controle.`
    );
  }

  if (!storageStatus.externalReady && estimatedHours >= 20) {
    warnings.push(
      storageStatus.externalConfigured
        ? `Armazenamento externo configurado não está pronto (${storageStatus.externalError || 'verifique montagem'}). Usando disco local com lotes progressivos.`
        : 'Armazenamento externo não configurado. A obra será gravada progressivamente no disco local em lotes seguros.'
    );
  }

  if (!autoPrune && estimatedHours >= 10) {
    recommendations.push(
      'Ative a "Limpeza automática de segmentos já gravados" em Configurações para reduzir drasticamente o espaço temporário em audiolivros longos.'
    );
  }

  if (requiresRf64Wav) {
    recommendations.push(
      `Exportação WAV sem perdas deste porte (~${(estimatedAudiobookWavBytes / 1024 ** 3).toFixed(2)} GB) ultrapassa 4 GiB e utilizará automaticamente o padrão RF64 (64 bits) ou MP3 contínuo em streaming.`
    );
  }

  if (estimatedHours >= 10) {
    warnings.push(
      `Obra extensa (~${estimatedHours}h, ~${segmentCount} segmentos). Exportação progressiva em lotes de ${hardwareProfile.mp3BatchSize} segmentos com manifesto e retomada automática por checkpoint está ativa.`
    );
  }

  if (estimatedHours > 100) {
    recommendations.push(
      `Produção acima de 100h detectada (~${estimatedHours}h): não há trava artificial de duração — certifique-se apenas de manter espaço livre para o arquivo final (~${(estimatedFinalBytes / 1024 ** 3).toFixed(2)} GB) e de que o servidor permaneça ativo durante a síntese.`
    );
  }

  if (
    params.includeVideo &&
    estimatedHours >= 12 &&
    params.videoVisualStyle &&
    params.videoVisualStyle !== 'static_cover' &&
    params.videoVisualStyle !== 'cover_info_card'
  ) {
    warnings.push(
      `Vídeo com animação contínua ou visualizador em ~${estimatedHours}h demanda bastante CPU (${hostResources.cpuCores} núcleo(s)). Renderização será executada em blocos com retomada automática.`
    );
    recommendations.push(
      'Para vídeos acima de 20 horas neste servidor, considere 720p ou estilo "Capa com informações" / "Capa estática" para concluir várias vezes mais rápido.'
    );
  }

  if (
    hostResources.totalRamBytes > 0 &&
    hostResources.totalRamBytes <= 4.5 * 1024 ** 3 &&
    hostResources.swapBytes === 0
  ) {
    if (estimatedHours >= 8 || params.includeVideo) {
      recommendations.push(
        `Ambiente com ~4 GB de RAM e sem swap: lotes adaptativos (${hardwareProfile.mp3BatchSize} seg.), 1 trabalho simultâneo e buffers reutilizáveis serão aplicados automaticamente.`
      );
    }
  }

  if (!isLocalPiper && estimatedHours >= 6) {
    warnings.push(
      'Provedores em nuvem podem atingir cotas RPM/RPD em livros longos. O sistema pausará e retomará automaticamente no ponto exato se houver limite de cota.'
    );
  }

  if (params.useDirection && charCount > 5_000_000) {
    recommendations.push(
      'Análise de Direção Narrativa em obras extensas é processada de forma cooperativa em lotes para manter o servidor responsivo.'
    );
  }

  const status: ProductionResourceEstimate['status'] =
    blockers.length > 0 ? 'blocked' : warnings.length > 0 ? 'warning' : 'ok';

  return {
    maxTargetHours: MAX_TARGET_AUDIOBOOK_HOURS,
    estimatedMaxSupportedHours,
    estimatedDurationSec,
    estimatedHours,
    wordCount,
    chapterCount,
    segmentCount,
    pendingSegmentCount,
    estimatedMp3Bytes,
    estimatedFinalBytes,
    estimatedVoiceTempBytes,
    estimatedSoundtrackTempBytes,
    estimatedVideoMp4Bytes,
    estimatedVideoTempBytes,
    estimatedCheckpointBytes,
    safetyMarginBytes,
    bytesPerHour,
    mbPerHour,
    audioFormatSpec,
    capacityTiers,
    estimatedTotalPeakBytes: totalRequiredBytes,
    estimatedProcessingMinutes: {
      voiceMin,
      assemblyMin,
      soundtrackMin,
      videoMin,
      totalMin: Number((voiceMin + assemblyMin + soundtrackMin + videoMin).toFixed(1)),
    },
    hostResources: {
      ...hostResources,
      freeDiskBytes: effectiveFreeDiskBytes,
      totalDiskBytes: storageStatus.activeTotalBytes || hostResources.totalDiskBytes,
    },
    storageBreakdown: {
      usedLibraryBytes,
      estimatedAudiobookMp3Bytes: estimatedMp3Bytes,
      estimatedAudiobookWavBytes,
      estimatedTempBytes: estimatedTempWorkingBytes,
      estimatedTempWorkingBytes,
      estimatedPendingSegmentsBytes,
      estimatedCheckpointBytes,
      estimatedExportBytes,
      recoveryReserveBytes,
      safetyMarginBytes,
      totalRequiredBytes,
      freeDiskBytes: effectiveFreeDiskBytes,
      availableCapacityBytes: usableFreeBytes,
      externalStorageConfigured: storageStatus.externalConfigured,
      externalStorageReady: storageStatus.externalReady,
      externalStoragePath: storageStatus.config.externalStoragePath,
      externalFreeDiskBytes: storageStatus.externalFreeBytes,
      activeRoot: storageStatus.activeRoot,
      totalDiskBytes: storageStatus.activeTotalBytes || hostResources.totalDiskBytes,
      productionStrategy,
      strategyLabel: getStrategyLabel(productionStrategy),
      canStoreMp3,
      canStoreWav,
      requiresRf64Wav,
      recommendedExportMode,
    },
    hardwareProfile: {
      mode: hardwareProfile.mode,
      maxConcurrentJobs: hardwareProfile.maxConcurrentJobs,
      mp3BatchSize: hardwareProfile.mp3BatchSize,
      wavChunkBytes: hardwareProfile.wavChunkBytes,
      memoryPressure: hardwareProfile.memoryPressure,
      summary: hardwareProfile.summary,
    },
    status,
    warnings,
    blockers,
    recommendations,
  };
}

