export type BookFormat = 'pdf' | 'epub' | 'docx' | 'txt' | 'md' | 'html' | 'text';

export interface BookChapter {
  index: number;
  title: string;
  charOffset: number;
  wordCount: number;
}

export interface BookValidationResult {
  valid: boolean;
  status: 'valid' | 'warnings' | 'invalid';
  errors: string[];
  warnings: string[];
  wordCount: number;
  charCount: number;
  estimatedPages: number;
  estimatedAudioMinutes: number;
  estimatedSegments: number;
  previewStart: string;
  previewEnd: string;
}

export interface BookRecord {
  id: string;
  title: string;
  author: string;
  language: string;
  sourceFormat: BookFormat;
  originalFilename: string;
  fileSizeBytes: number;
  extractionMethod: 'native' | 'ocr_gemini' | 'pasted';
  ocrUsed: boolean;
  wordCount: number;
  charCount: number;
  estimatedPages: number;
  validationStatus: 'valid' | 'warnings' | 'invalid';
  validationWarnings: string[];
  textHash: string;
  chapters: BookChapter[];
  previewStart: string;
  previewEnd: string;
  seriesId?: string | null;
  isFavorite?: boolean;
  status?: 'imported';
  createdAt: string;
}

export interface LovecraftConfig {
  preset: string;
  subMode?: string;
  ambientReverb: number;
  eldritchPitch: number;
  pacingStyle?: string;
  updatedAt?: string;
}

export interface BookmarkRecord {
  id: number;
  jobId: string;
  positionSec: number;
  note: string;
  createdAt: string;
}

export interface BookSeriesRecord {
  id: string;
  name: string;
  description: string;
}

export interface PiperDiagnosticsSnapshot {
  platform: string;
  arch: string;
  compatibleEnvironment: boolean;
  binaryPath: string;
  binaryExists: boolean;
  binaryExecutable: boolean;
  piperVersion: string | null;
  voicesDir: string;
  installedVoices: Array<{
    id: string;
    name: string;
    language: string;
    sampleRateHz: number;
    onnxSizeBytes: number;
  }>;
  lastTest: {
    ok: boolean;
    testedAt: string;
    voiceId: string;
    durationSec: number;
    sizeBytes: number;
    sampleRate: number;
    piperVersion: string | null;
    error?: string;
  } | null;
  ready: boolean;
  statusMessage: string;
}

export type JobStatus =
  | 'queued'
  | 'processing'
  | 'paused_quota'
  | 'paused_rate_limit'
  | 'paused_ffmpeg'
  | 'paused_error'
  | 'paused_user'
  | 'assembling'
  | 'completed'
  | 'cancelled'
  | 'failed';

export type StageStepState =
  | 'pending'
  | 'in_progress'
  | 'done'
  | 'paused'
  | 'waiting_ffmpeg'
  | 'skipped'
  | 'failed';

export interface ProductionStageStates {
  import: StageStepState;
  textPreparation: StageStepState;
  narration: StageStepState;
  wavRecording: StageStepState;
  conversion: StageStepState;
  assembly: StageStepState;
  soundtrack: StageStepState;
  video: StageStepState;
  finalization: StageStepState;
  download: StageStepState;
}

export type TtsEngineType = 'gemini_cloud' | 'piper_local' | 'external_http';

export type QuotaLimitScope = 'minute' | 'day' | 'project' | 'unknown';

export interface ProviderManagerConfig {
  primaryProviderId: string;
  alternativeProviderId: string | null;
  localEngineId: string;
  allowVoiceChangeWhenEmpty: boolean;
  updatedAt: string;
}

export interface PendingFallbackCandidate {
  providerId: string;
  providerName: string;
  voiceId: string;
  voiceName: string;
  language: string;
  sampleRateHz: number;
  quotaIndependent: boolean;
  voiceChanged: boolean;
  hasCompletedSegments: boolean;
  requiresConfirmation: boolean;
  reason: string;
}

export interface JobRecord {
  id: string;
  bookId: string;
  bookTitle?: string;
  bookAuthor?: string;
  bookLanguage?: string;
  bookWordCount?: number;
  providerId: string;
  originalProviderId: string;
  allowFreeFallback: boolean;
  pendingFallback?: PendingFallbackCandidate | null;
  voiceId: string;
  voiceName: string;
  narrationStyle: string;
  status: JobStatus;
  totalSegments: number;
  completedSegments: number;
  failedSegments: number;
  errorCode: string | null;
  errorMessage: string | null;
  retryCount: number;
  quotaPausedSince: string | null;
  lastQuotaCheckAt: string | null;
  nextQuotaCheckAt: string | null;
  quotaWaitAttempts: number;
  finalDurationSec: number | null;
  finalSizeBytes: number | null;
  finalBitrate: number | null;
  finalSampleRate: number | null;
  finalVerified: boolean;
  playbackPositionSec: number;
  playbackSpeed: number;
  narrationSpeed?: number;
  masteringPreset?: string;
  lovecraftConfig?: LovecraftConfig | null;
  directionConfig?: NarrativeDirectionSettings | null;
  soundtrackConfig?: SoundtrackJobConfig | null;
  soundtrackReport?: SoundtrackMixReport | null;
  productionMode?: 'audiobook_only' | 'audiobook_and_video';
  videoConfig?: JobVideoConfig | null;
  linkedVideoJobId?: string | null;
  stageStates?: ProductionStageStates | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface SegmentSummary {
  id: string;
  segmentIndex: number;
  chapterTitle: string | null;
  charCount: number;
  wordCount: number;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  attempts: number;
  lastError: string | null;
  lastErrorCode: string | null;
  durationSec: number | null;
  sizeBytes: number | null;
  verified: boolean;
  textPreview: string;
}

export interface JobEventRecord {
  id: number;
  jobId: string;
  level: 'info' | 'warn' | 'error' | 'success';
  eventType: string;
  message: string;
  createdAt: string;
}

export interface TtsVoiceOption {
  id: string;
  name: string;
  gender?: string;
  language?: string;
  description: string;
  installed?: boolean;
  sampleRateHz?: number;
}

export interface TtsProviderInfo {
  id: string;
  name: string;
  model: string;
  engineType: TtsEngineType;
  license: string;
  quotaIndependent: boolean;
  supportedLanguages: string[];
  requirementsNote: string;
  costTier: 'free_or_low_cost' | 'standard_paid' | 'custom_external';
  costNote: string;
  configured: boolean;
  supportsStreamingProtocol: boolean;
  sampleRateHz: number;
  qualityTier: 'standard_24khz' | 'expressive_24khz' | 'local_neural' | 'custom';
  isFreeFallbackEligible: boolean;
  authorizedForFallback: boolean;
  exhaustedCooldownUntil?: string | null;
  exhaustedReason?: string | null;
  exhaustedScope?: QuotaLimitScope | null;
  capabilityOk?: boolean;
  capabilityReason?: string;
  recommendedPacingMs?: number;
  recommendedTargetSegmentChars?: number;
  recommendedMaxSegmentChars?: number;
  voices: TtsVoiceOption[];
}

export type VideoAspectRatio = '16:9' | '9:16' | '1:1';
export type VideoResolution = '720p' | '1080p';
export type VideoFramingMode = 'fill' | 'fit' | 'blur';
export type VideoVisualStyle =
  | 'static_cover'
  | 'animated_cover'
  | 'audio_visualizer'
  | 'cover_info_card'
  | 'atmospheric'
  | 'fantasy_adventure'
  | 'terror_horror'
  | 'romance_drama'
  | 'documental'
  | 'cinematic';

export type VideoJobStatus =
  | 'queued'
  | 'rendering'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface VideoOverlayOptions {
  showTitle: boolean;
  showAuthor: boolean;
  showNarrator: boolean;
  showCollection: boolean;
  showBrandMark: boolean;
}

export interface JobVideoConfig {
  coverId?: string | null;
  aspectRatio: VideoAspectRatio;
  resolution: VideoResolution;
  framingMode: VideoFramingMode;
  visualStyle: VideoVisualStyle;
  subtitlesEnabled: boolean;
  overlayOptions?: VideoOverlayOptions;
  genre?: string;
  subgenre?: string;
  collectionName?: string;
}

export type ProductionStorageStrategy =
  | 'progressive_rolling_mp3'
  | 'progressive_external_storage'
  | 'progressive_wav_rf64'
  | 'insufficient_disk';

export type ProgressiveExportMode =
  | 'progressive_mp3'
  | 'progressive_wav_rf64'
  | 'keep_segments';

export interface StorageSettingsConfig {
  id: 'default';
  externalStoragePath: string | null;
  autoPruneCommittedSegments: boolean;
  exportMode: ProgressiveExportMode;
  safetyMarginBytes: number;
  updatedAt: string;
}

export interface StorageProbeResult {
  path: string;
  exists: boolean;
  writable: boolean;
  freeBytes: number;
  totalBytes: number;
  error: string | null;
}

export interface StorageVolumeInfo {
  path: string;
  label: string;
  kind: 'windows_drive' | 'local_mount';
  freeBytes: number;
  totalBytes: number;
  usedBytes: number;
  isCurrent: boolean;
}

export interface StorageMigrationResult {
  oldRoot: string;
  newRoot: string;
  migratedJobs: number;
  copiedFiles: number;
  copiedBytes: number;
  skippedFiles: number;
  errors: string[];
}

export interface AudioFormatCapacitySpec {
  format: 'mp3' | 'wav';
  bitrateKbps: number;
  sampleRate: number;
  bitDepth: number;
  channels: number;
  bytesPerHour: number;
  mbPerHour: number;
}

export interface CapacityTierEstimate {
  hours: number;
  mp3Bytes: number;
  wavBytes: number;
  tempWorkingBytes: number;
  requiredMp3Bytes: number;
  requiredWavBytes: number;
  fitsMp3: boolean;
  fitsWav: boolean;
}

export interface StorageStatusReport {
  config: StorageSettingsConfig;
  internalRoot: string;
  internalFreeBytes: number;
  internalTotalBytes: number;
  internalUsedBytes: number;
  externalConfigured: boolean;
  externalReady: boolean;
  externalFreeBytes: number;
  externalTotalBytes: number;
  externalError: string | null;
  activeRoot: string;
  activeFreeBytes: number;
  activeTotalBytes: number;
  platform?: string;
  storageScope?: 'local_node' | 'remote_server';
  runtimeEnvironment?: RuntimeEnvironmentProfile;
  appUsedBytes?: number;
  reservedBytes?: number;
  detectedVolumes?: StorageVolumeInfo[];
  strategy: ProductionStorageStrategy;
  message: string;
}

export interface ProgressiveCheckpointSummary {
  active: boolean;
  manifestExists: boolean;
  storageMode: 'internal' | 'external';
  outputPath: string | null;
  committedSegments: number;
  committedThroughIndex: number;
  committedBytes: number;
  committedDurationSec: number;
  batchesCommitted: number;
  prunedSegmentFiles: number;
  lastBatchAt: string | null;
  integrityHash: string | null;
}

export interface ProductionResourceEstimate {
  maxTargetHours: number;
  estimatedMaxSupportedHours?: number;
  estimatedDurationSec: number;
  estimatedHours: number;
  wordCount: number;
  chapterCount: number;
  segmentCount: number;
  pendingSegmentCount?: number;
  estimatedMp3Bytes: number;
  estimatedFinalBytes?: number;
  estimatedVoiceTempBytes: number;
  estimatedSoundtrackTempBytes: number;
  estimatedVideoMp4Bytes: number;
  estimatedVideoTempBytes: number;
  estimatedCheckpointBytes?: number;
  safetyMarginBytes?: number;
  bytesPerHour?: number;
  mbPerHour?: number;
  audioFormatSpec?: AudioFormatCapacitySpec;
  capacityTiers?: CapacityTierEstimate[];
  estimatedTotalPeakBytes: number;
  estimatedProcessingMinutes: {
    voiceMin: number;
    assemblyMin: number;
    soundtrackMin: number;
    videoMin: number;
    totalMin: number;
  };
  hostResources: {
    freeDiskBytes: number;
    totalDiskBytes: number;
    totalRamBytes: number;
    freeRamBytes: number;
    cpuCores: number;
    swapBytes: number;
  };
  storageBreakdown?: {
    usedLibraryBytes: number;
    estimatedAudiobookMp3Bytes: number;
    estimatedAudiobookWavBytes: number;
    estimatedTempBytes: number;
    estimatedTempWorkingBytes?: number;
    estimatedPendingSegmentsBytes?: number;
    estimatedCheckpointBytes?: number;
    estimatedExportBytes: number;
    recoveryReserveBytes: number;
    safetyMarginBytes?: number;
    totalRequiredBytes: number;
    freeDiskBytes: number;
    availableCapacityBytes?: number;
    externalStorageConfigured?: boolean;
    externalStorageReady?: boolean;
    externalStoragePath?: string | null;
    externalFreeDiskBytes?: number;
    activeRoot?: string;
    totalDiskBytes?: number;
    productionStrategy?: ProductionStorageStrategy;
    strategyLabel?: string;
    canStoreMp3: boolean;
    canStoreWav: boolean;
    requiresRf64Wav: boolean;
    recommendedExportMode:
      | 'single_mp3'
      | 'single_wav_riff'
      | 'single_wav_rf64'
      | 'manifest_segmented';
  };
  hardwareProfile?: {
    mode: 'modesto' | 'equilibrado' | 'alto_desempenho';
    maxConcurrentJobs: number;
    mp3BatchSize: number;
    wavChunkBytes: number;
    memoryPressure: 'normal' | 'elevated' | 'critical';
    summary: string;
  };
  status: 'ok' | 'warning' | 'blocked';
  warnings: string[];
  blockers: string[];
  recommendations: string[];
}

export interface JobTelemetrySnapshot {
  jobId: string;
  status: JobStatus;
  phaseLabel: string;
  progressPercent: number;
  totalSegments: number;
  completedSegments: number;
  pendingSegments: number;
  failedSegments: number;
  producedDurationSec: number;
  estimatedTotalDurationSec: number;
  remainingDurationSec: number;
  avgSegmentsPerMin: number;
  realtimeFactor: number;
  etaSeconds: number | null;
  cacheHits: number;
  cacheMisses: number;
  jobDiskBytes: number;
  tempDiskBytes?: number;
  estimatedFinalBytes?: number;
  freeDiskBytes: number;
  totalDiskBytes: number;
  processRssBytes: number;
  processHeapUsedBytes: number;
  freeRamBytes: number;
  totalRamBytes: number;
  memoryPressure: 'normal' | 'elevated' | 'critical';
  hardwareMode: 'modesto' | 'equilibrado' | 'alto_desempenho';
  maxConcurrentJobs: number;
  mp3BatchSize: number;
  wavExportAvailable: boolean;
  wavExportFormat: 'riff' | 'rf64' | null;
  wavExportSizeBytes: number | null;
  checkpoint?: ProgressiveCheckpointSummary;
  storageStrategy?: ProductionStorageStrategy;
  canCleanupTemp?: boolean;
  updatedAt: string;
}

export interface VideoCoverRecord {
  id: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  width: number;
  height: number;
  createdAt: string;
}

export interface VideoJobRecord {
  id: string;
  jobId: string | null;
  bookId: string | null;
  title: string;
  author: string;
  narrator: string;
  collectionName: string;
  sourceDurationSec: number;
  coverId: string | null;
  aspectRatio: VideoAspectRatio;
  resolution: VideoResolution;
  width: number;
  height: number;
  framingMode: VideoFramingMode;
  visualStyle: VideoVisualStyle;
  subtitlesEnabled: boolean;
  subtitlePath: string | null;
  genre: string | null;
  chunksCompleted: number;
  chunksTotal: number;
  overlayOptions: VideoOverlayOptions;
  status: VideoJobStatus;
  progressPercent: number;
  encodedTimeSec: number;
  errorCode: string | null;
  errorMessage: string | null;
  outputSizeBytes: number | null;
  outputDurationSec: number | null;
  outputVerified: boolean;
  videoCodec: string | null;
  audioCodec: string | null;
  pixelFormat: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface VideoCapabilitiesSnapshot {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  ffmpegPath: string | null;
  ffprobePath: string | null;
  ffmpegVersion: string | null;
  encoders: {
    libx264: boolean;
    aac: boolean;
  };
  decoders: {
    jpeg: boolean;
    png: boolean;
    webp: boolean;
  };
  filters: {
    drawtext: boolean;
    gblur: boolean;
    scale: boolean;
    pad: boolean;
    crop: boolean;
    overlay: boolean;
    ass?: boolean;
    subtitles?: boolean;
    zoompan?: boolean;
    showwaves?: boolean;
  };
  fontPath: string | null;
  supportedFormats: Array<'jpg' | 'jpeg' | 'png' | 'webp'>;
  supportedAspectRatios: VideoAspectRatio[];
  supportedResolutions: Array<{
    id: VideoResolution;
    label: string;
    available: boolean;
    reason?: string;
    dimensions: Record<VideoAspectRatio, { width: number; height: number }>;
  }>;
  storage: {
    videosRoot: string;
    freeBytes: number;
    totalBytes: number;
  };
  memory: {
    totalRamBytes: number;
    freeRamBytes: number;
    recommendedMaxHours1080p: number;
    recommendedMaxHours720p: number;
  };
  hostingLimitations: string[];
  ready: boolean;
  statusMessage: string;
}

export type ActingMode =
  | 'off'
  | 'auto_inteligente'
  | 'natural'
  | 'interpretativo'
  | 'cinematografico'
  | 'dramatico';

export type IntensityLevel = 'suave' | 'moderada' | 'expressiva';

export type PacingMode = 'natural' | 'contemplativo' | 'dinamico' | 'suspense';

export type NarratorProfileId =
  | 'natural'
  | 'literario'
  | 'documental'
  | 'cinematografico'
  | 'epico'
  | 'contemplativo'
  | 'misterioso'
  | 'sombrio'
  | 'acolhedor'
  | 'dramatico'
  | 'intimo'
  | 'fantasia'
  | 'suspense'
  | 'terror'
  | 'horror_cosmico';

export type EmotionCategory = 'suave' | 'intensa' | 'dialogo' | 'narrativa';

export type NarrativeMovementPhase =
  | 'introducao_tranquila'
  | 'apresentacao_personagem'
  | 'dialogo_cotidiano'
  | 'descoberta'
  | 'conflito'
  | 'discussao'
  | 'acao'
  | 'perseguicao'
  | 'suspense'
  | 'revelacao'
  | 'climax'
  | 'consequencia'
  | 'desfecho'
  | 'contemplativo';

export type DialogueTurnType =
  | 'none'
  | 'statement'
  | 'question'
  | 'answer'
  | 'interruption'
  | 'hesitation'
  | 'confrontation'
  | 'relaxed';

export type SceneType =
  | 'narracao_calma'
  | 'romance_afeto'
  | 'conflito_discussao'
  | 'suspense'
  | 'terror'
  | 'revelacao_dramatica'
  | 'dialogo_rapido'
  | 'descricao_contemplativa'
  | 'nomes_tecnicos'
  | 'transicao_emocional';

export type SuspenseStage =
  | 'normal'
  | 'estranhamento'
  | 'investigacao'
  | 'tensao_crescente'
  | 'pre_revelacao'
  | 'reacao_climax'
  | 'desaceleracao';

export interface ExpressiveResourcesSettings {
  interpretativePauses: boolean;
  contextualBreathing: boolean;
  whispers: boolean;
  pacingVariation: boolean;
  emotionalTransitions: boolean;
}

export interface LiteraryFidelityGuards {
  preserveFullText: boolean;
  noAddedDialogue: boolean;
  noInventedEffects: boolean;
  consistentCharacters: boolean;
}

export type UserDirectionMode = 'automatico' | 'personalizado' | 'simples';

export type NarrationStyleId =
  | 'natural'
  | 'conversacional'
  | 'literario'
  | 'cinematografico'
  | 'documental'
  | 'dramatico'
  | 'epico'
  | 'fantasia'
  | 'fantasia_epica'
  | 'romance'
  | 'aventura'
  | 'suspense'
  | 'terror'
  | 'terror_psicologico'
  | 'horror_cosmico'
  | 'lovecraftiano'
  | 'contemplativo'
  | 'entidade_ancestral'
  | 'relato_proibido'
  | 'investigacao_macabra'
  | 'desespero'
  | 'misterio_contemplativo'
  | 'revelacao_aterrorizante';

export interface NarrationStyleSpec {
  id: NarrationStyleId;
  name: string;
  category: 'literario' | 'terror_especial';
  summary: string;
  narratorProfile: NarratorProfileId;
  pacing: PacingMode;
  intensity: IntensityLevel;
  lengthScaleOffset: number;
  noiseScaleOffset: number;
  noiseWOffset: number;
  sentenceSilenceSec: number;
  pauseScale: number;
  geminiCue: string;
}

export interface PiperStudioAdvancedParams {
  lengthScaleOffset: number;
  noiseScale: number;
  noiseW: number;
  sentenceSilenceSec: number;
  targetRms: number;
  enableLimiter: boolean;
  normalizeNumbersAndDates: boolean;
}

export interface PiperStudioConfig {
  id: string;
  defaultVoiceId: string;
  narratorProfile: NarratorProfileId;
  specialProfileId: NarrationStyleId;
  emotionalProfileId?: string;
  autoEmotionalDirection: boolean;
  autoNarrativeMovement: boolean;
  speed: number;
  pauseIntensity: number;
  naturalness: number;
  advancedMode: boolean;
  advancedParams: PiperStudioAdvancedParams;
  updatedAt: string;
}

export interface NarrativeDirectionSettings {
  actingMode: ActingMode;
  userMode?: UserDirectionMode;
  narrationStyleId?: NarrationStyleId;
  emotionalProfileId?: string;
  directionPresetId?: string | null;
  intensity: IntensityLevel;
  pacing: PacingMode;
  narratorProfile: NarratorProfileId;
  resources: ExpressiveResourcesSettings;
  fidelity: LiteraryFidelityGuards;
  useGeminiAnalysis?: boolean;
  autoAcceptPlan?: boolean;
  pauseIntensity?: number;
  naturalness?: number;
  autoEmotionalDirection?: boolean;
  autoNarrativeMovement?: boolean;
  piperAdvancedParams?: Partial<PiperStudioAdvancedParams>;
}

export interface DirectionPresetRecord {
  id: string;
  name: string;
  description: string;
  settings: NarrativeDirectionSettings;
  createdAt: string;
  updatedAt: string;
}

export interface EmotionPreset {
  id: string;
  label: string;
  category: EmotionCategory;
  description: string;
  lengthScaleOffset: number;
  noiseScaleOffset: number;
  noiseWOffset: number;
  sentenceSilenceSec: number;
  pauseBeforeMs: number;
  pauseAfterMs: number;
  intensityWeight: number;
  geminiActingCue: string;
  supportsBreathCue: boolean;
  supportsWhisperCue: boolean;
}

export interface NarratorProfileSpec {
  id: NarratorProfileId;
  name: string;
  summary: string;
  recommendedPacing: PacingMode;
  baseLengthScale: number;
  baseNoiseScale: number;
  baseNoiseW: number;
  baseSentenceSilenceSec: number;
  geminiPersonaCue: string;
}

export interface NarrativeMovementSpec {
  id: NarrativeMovementPhase;
  label: string;
  summary: string;
  lengthScaleOffset: number;
  noiseScaleOffset: number;
  noiseWOffset: number;
  sentenceSilenceOffset: number;
  pauseBeforeMs: number;
  pauseAfterMs: number;
  intensityBase: number;
}

export interface PiperModelProfile {
  voiceId: string;
  modelName: string;
  language: string;
  sampleRateHz: number;
  quality: 'x_low' | 'low' | 'medium' | 'high' | 'unknown';
  numSpeakers: number;
  speakerMap: Record<string, number>;
  defaultNoiseScale: number;
  defaultLengthScale: number;
  defaultNoiseW: number;
  recommendedLengthScaleRange: [number, number];
  recommendedNoiseScaleRange: [number, number];
  recommendedNoiseWRange: [number, number];
  recommendedSentenceSilenceRange: [number, number];
  calibrationNote: string;
}

export interface PiperCapabilitiesAudit {
  engineVersion: string | null;
  binaryPath: string;
  binaryReady: boolean;
  supportedCliFlags: string[];
  unsupportedFeatures: string[];
  installedModels: PiperModelProfile[];
  ffmpegFiltersAvailable: string[];
  offlineReady: boolean;
}

export interface PiperCalibrationCandidateMetrics {
  candidateId: string;
  label: string;
  description: string;
  lengthScale: number;
  noiseScale: number;
  noiseW: number;
  sentenceSilence: number;
  durationSec: number;
  wordsPerMinute: number;
  rmsLevel: number;
  peakDb: number;
  headroomDb: number;
  clipCount: number;
  silenceRatio: number;
  stabilityScore: number;
  sizeBytes: number;
  audioBase64?: string;
}

export interface PiperVoiceCalibrationResult {
  voiceId: string;
  testedAt: string;
  sampleText: string;
  selectedCandidateId: string;
  selectedParams: {
    lengthScale: number;
    noiseScale: number;
    noiseW: number;
    sentenceSilence: number;
  };
  candidates: PiperCalibrationCandidateMetrics[];
  recommendationNote: string;
}

export interface EngineDirectionCapabilities {
  providerId: string;
  providerName: string;
  engineType: TtsEngineType;
  voiceId: string;
  supportsActingCues: boolean;
  supportsBreathMarkers: boolean;
  supportsWhispers: boolean;
  supportsMultiSpeaker: boolean;
  supportsDynamicTempo: boolean;
  supportsExpressiveVariance: boolean;
  supportsSentenceSilence: boolean;
  supportsPauses: boolean;
  supportsRmsBalancing: boolean;
  limitations: string[];
  honestSummary: string;
  piperProfile?: PiperModelProfile | null;
}

export interface NarrativeBeat {
  beatIndex: number;
  startChar: number;
  endChar: number;
  text: string;
  isDialogue: boolean;
  dialogueTurnType?: DialogueTurnType;
  speaker: string;
  speakerConfidence: 'explicit' | 'inferred' | 'narrator_fallback';
  emotionId: string;
  intensity: number;
  narrativePhase?: NarrativeMovementPhase;
  suspenseStage: SuspenseStage;
  pauseBeforeMs: number;
  pauseAfterMs: number;
  lengthScale: number;
  noiseScale: number;
  noiseW: number;
  sentenceSilenceSec: number;
  useBreathCue: boolean;
  useWhisperCue: boolean;
  actingInstruction: string;
}

export interface NarrativeScenePlan {
  id: string;
  sceneIndex: number;
  chapterTitle: string | null;
  startChar: number;
  endChar: number;
  excerpt: string;
  sceneType: SceneType;
  narrativePhase?: NarrativeMovementPhase;
  emotionId: string;
  emotionLabel: string;
  suspenseStage: SuspenseStage;
  intensity: number;
  pacing: PacingMode;
  dominantSpeaker: string;
  voiceId: string | null;
  pauseBeforeMs: number;
  pauseAfterMs: number;
  speedMultiplier: number;
  directorCue: string;
  transitionNote: string;
  userEdited?: boolean;
  beats: NarrativeBeat[];
}

export interface CharacterActingProfile {
  name: string;
  role: 'narrador' | 'protagonista' | 'secundario' | 'antagonista' | 'figurante';
  assignedVoiceId: string;
  assignedVoiceName: string;
  speakerId?: number;
  baseSpeed: number;
  intensityRange: [number, number];
  dialogueCount: number;
  dominantEmotions: string[];
  vocalNotes: string;
}

export interface NarrativeMemory {
  bookId: string;
  lastChapterTitle: string | null;
  lastSceneIndex: number;
  lastEmotionId: string;
  lastNarrativePhase?: NarrativeMovementPhase;
  lastSuspenseStage: SuspenseStage;
  lastLengthScale?: number;
  activeCharacters: Record<
    string,
    {
      assignedVoiceId: string;
      lastEmotionId: string;
      appearances: number;
    }
  >;
  recentContextSummary: string;
  updatedAt: string;
}

export interface ChapterDirectionSummary {
  index: number;
  title: string | null;
  dominantEmotionLabel: string;
  environmentCue: string;
  intensityAvg: number;
  characterCount: number;
}

export interface LiteraryFidelityCheckResult {
  verified: boolean;
  originalWordCount: number;
  analyzedWordCount: number;
  omissionsCount: number;
  repetitionsCount: number;
  alteredSegmentsCount: number;
  exactWordMatchRatio: number;
  mismatchesSample: string[];
}

export interface NarrativeDirectionPlan {
  id: string;
  bookId: string;
  textHash: string;
  settingsHash?: string;
  sourceMode: 'contextual_heuristic' | 'hybrid_gemini';
  acceptedAll: boolean;
  settings: NarrativeDirectionSettings;
  scenes: NarrativeScenePlan[];
  characters: CharacterActingProfile[];
  memory: NarrativeMemory;
  chapterSummaries?: ChapterDirectionSummary[];
  literaryStyleDetected?: string;
  environmentsDetected?: string[];
  fidelityCheck?: LiteraryFidelityCheckResult;
  fidelityVerified: boolean;
  fidelityMessage: string;
  createdAt: string;
  updatedAt: string;
}

export interface PronunciationEntry {
  id: string;
  bookId: string;
  term: string;
  phoneticHint: string;
  category: 'nome_proprio' | 'lugar' | 'mitologico' | 'estrangeiro' | 'tecnico' | 'outro';
  notes: string;
  caseSensitive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface NaturalnessIssue {
  severity: 'info' | 'warn';
  code: string;
  sceneId?: string;
  segmentIndex?: number;
  message: string;
}

export interface NaturalnessReport {
  checkedAt: string;
  overallOk: boolean;
  segmentsAnalyzed: number;
  cadenceVarianceRatio: number;
  avgRmsLevel: number;
  maxRmsJumpRatio: number;
  totalInsertedPauseSec: number;
  pronunciationRulesActive: number;
  fidelityCheck?: LiteraryFidelityCheckResult;
  engineLimitations: string[];
  issues: NaturalnessIssue[];
}

export type SoundtrackCategoryId =
  | 'universal'
  | 'fantasia'
  | 'fantasia_epica'
  | 'aventura'
  | 'romance'
  | 'drama'
  | 'terror_psicologico'
  | 'horror_cosmico'
  | 'suspense'
  | 'historico_documental'
  | 'contemplativo'
  | 'musica_druidica';

export type SoundtrackMode =
  | 'automatico'
  | 'suave'
  | 'cinematografico'
  | 'sem_musica';

export type SoundtrackContinuityMode =
  | 'faixa_unica'
  | 'por_capitulo'
  | 'adaptativa_cenas';

export type SoundtrackTransitionStyle = 'cruzamento_suave' | 'fade_neutro';

export type SoundtrackIntensityPreset =
  | 'discreta'
  | 'equilibrada'
  | 'imersiva'
  | 'personalizada';

export interface SoundtrackCategorySpec {
  id: SoundtrackCategoryId;
  code: string;
  name: string;
  description: string;
  recommendedGenres: string[];
  defaultTrackId: string;
  moodColor: string;
}

export interface SoundtrackTrackSpec {
  id: string;
  title: string;
  categoryId: SoundtrackCategoryId;
  categoryName: string;
  isUniversalDefault?: boolean;
  moodTags: string[];
  instruments: string[];
  description: string;
  durationSec: number;
  bpm: number;
  musicalKey: string;
  energyLevel: 'muito_suave' | 'suave' | 'moderada' | 'intensa';
  targetRms: number;
  origin: string;
  license: string;
  composerCredit: string;
  verificationNote: string;
  synthPreset: string;
  requiresUserImport?: boolean;
  isImported?: boolean;
  referenceUrl?: string;
  importedFilename?: string | null;
  importedDurationSec?: number | null;
  importedAt?: string | null;
  importedSizeBytes?: number | null;
}

export interface SoundtrackStudioConfig {
  id: string;
  enabled: boolean;
  mode: SoundtrackMode;
  intensityPreset: SoundtrackIntensityPreset;
  categoryId: SoundtrackCategoryId;
  selectedTrackId: string;
  genre?: string;
  subgenre?: string;
  continuityMode: SoundtrackContinuityMode;
  transitionStyle: SoundtrackTransitionStyle;
  transitionSec: number;
  voiceVolumeDb: number;
  musicVolumeDb: number;
  duckingIntensity: number;
  vocalPresenceCarve: boolean;
  introFadeSec: number;
  outroFadeSec: number;
  minCueSpanSec: number;
  updatedAt: string;
}

export interface SoundtrackJobConfig {
  enabled: boolean;
  mode: SoundtrackMode;
  intensityPreset?: SoundtrackIntensityPreset;
  categoryId: SoundtrackCategoryId;
  selectedTrackId: string;
  genre?: string;
  subgenre?: string;
  continuityMode: SoundtrackContinuityMode;
  transitionStyle: SoundtrackTransitionStyle;
  transitionSec: number;
  voiceVolumeDb: number;
  musicVolumeDb: number;
  duckingIntensity: number;
  vocalPresenceCarve: boolean;
  introFadeSec: number;
  outroFadeSec: number;
  minCueSpanSec: number;
}

export interface SoundtrackCue {
  cueIndex: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  trackId: string;
  trackTitle: string;
  categoryId: SoundtrackCategoryId;
  chapterTitle: string | null;
  arcLabel: string;
  reason: string;
  confidence: number;
}

export interface SoundtrackCategoryScore {
  categoryId: SoundtrackCategoryId;
  label: string;
  score: number;
  matchedSignals: string[];
}

export interface SoundtrackBookAnalysis {
  bookId: string;
  analyzedAt: string;
  recommendedCategoryId: SoundtrackCategoryId;
  recommendedTrackId: string;
  recommendedMode: SoundtrackMode;
  detectedGenreLabel: string;
  atmosphereSummary: string;
  confidence: number;
  categoryScores: SoundtrackCategoryScore[];
  chapterArcCount: number;
  antiFalseAlarmApplied: boolean;
  antiFalseAlarmNote: string;
}

export interface SoundtrackMixTelemetry {
  intensityPreset?: SoundtrackIntensityPreset;
  voiceSourceRmsDb: number;
  musicTargetGainDb: number;
  mixedSpeechRmsDb: number;
  estimatedSpeechMusicRmsDb: number;
  musicToVoiceRatioPercent: number;
  duckingAttenuationDb: number;
  mixedPauseMusicRmsDb: number;
  speechToMusicContrastDb: number;
  maxPeakDb: number;
  clippingDetected: boolean;
  processingTimeMs: number;
}

export interface SoundtrackMixReport {
  status: 'applied' | 'skipped_no_music' | 'failed_preserved_voice';
  appliedAt: string;
  mode: SoundtrackMode;
  continuityMode: SoundtrackContinuityMode;
  primaryTrackId: string | null;
  primaryTrackTitle: string | null;
  categoryId: SoundtrackCategoryId | null;
  voiceOnlyPath: string | null;
  finalOutputPath: string | null;
  totalDurationSec: number;
  cues: SoundtrackCue[];
  analysis: SoundtrackBookAnalysis | null;
  telemetry: SoundtrackMixTelemetry | null;
  warningMessage: string | null;
  errorMessage: string | null;
}

export type PlaybackRecommendedMode = 'mp3_range' | 'progressive_segments' | 'wav_stream';

export interface PlaybackAdaptiveBufferPlan {
  hardwareMode: 'modesto' | 'equilibrado' | 'alto_desempenho';
  memoryPressure: 'normal' | 'elevated' | 'critical';
  lookaheadSegments: number;
  lookbehindSegments: number;
  maxClientCachedSegments: number;
  maxClientBufferBytes: number;
  serverCacheMaxBytes: number;
  streamChunkBytes: number;
  prefetchConcurrency: number;
  speedMultiplier: number;
  description: string;
}

export interface PlaybackChapterMarker {
  index: number;
  title: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  startSegmentIndex: number;
  endSegmentIndex: number;
}

export interface PlaybackSourcesInfo {
  mp3Ready: boolean;
  mp3SizeBytes: number | null;
  mp3DurationSec: number | null;
  wavReady: boolean;
  wavFormat: 'riff' | 'rf64' | null;
  wavSizeBytes: number | null;
  segmentsReadyCount: number;
  totalSegments: number;
  recommendedMode: PlaybackRecommendedMode;
}

export type CompactSegmentTimelineEntry = [number, number, number, number, number, -1 | 0 | 1];

export interface PlaybackIndex {
  version: number;
  signature: string;
  jobId: string;
  bookId: string;
  title: string;
  author: string;
  language: string;
  voiceName: string;
  status: string;
  totalDurationSec: number;
  playbackPositionSec: number;
  playbackSpeed: number;
  sources: PlaybackSourcesInfo;
  adaptiveBuffer: PlaybackAdaptiveBufferPlan;
  chapters: PlaybackChapterMarker[];
  segments: CompactSegmentTimelineEntry[];
  generatedAt: string;
}

export interface StoragePersistenceInfo {
  serverDurableDisk: boolean;
  serverSqlitePersistent: boolean;
  externalStorageReady: boolean;
  externalStoragePath: string | null;
  browserIndexedDbSupportedNote: string;
  warning: string | null;
}

export interface RecoverableProductionSummary {
  jobId: string;
  bookId: string;
  title: string;
  author: string;
  language: string;
  status: JobStatus;
  providerId: string;
  voiceId: string;
  voiceName: string;
  totalSegments: number;
  completedSegments: number;
  pendingSegments: number;
  failedSegments: number;
  lastSavedAt: string | null;
  lastSavedSegmentIndex: number | null;
  lastCheckpointChapter: string | null;
  nextPendingSegmentIndex: number | null;
  checkpointSource: 'primary' | 'backup' | 'db_only';
  checkpointBackupAvailable: boolean;
  integrityState: 'ok' | 'needs_check' | 'degraded';
  lockActive: boolean;
  lockOwner: string | null;
  lockExpiresAt: string | null;
  isAbandoned: boolean;
  canResume: boolean;
  hasFinalAudio: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  storageLocation: 'external' | 'internal';
}

export type FfmpegSourcePriority =
  | 'app_config'
  | 'env'
  | 'bundled'
  | 'path'
  | 'system_fallback'
  | 'none';

export type RuntimeEnvironmentType =
  | 'electron_desktop'
  | 'windows_installed'
  | 'local_server'
  | 'cloud_server';

export interface RuntimeEnvironmentProfile {
  environmentType: RuntimeEnvironmentType;
  processingMode: 'local_native' | 'cloud_server';
  platform: string;
  arch: string;
  isElectron: boolean;
  isWindows: boolean;
  isCloud: boolean;
  resourcesPath: string | null;
  workingDirectory: string;
  workingDirectoryValid: boolean;
  supportsNativeFsSelection: boolean;
  supportsLocalBinaries: boolean;
  description: string;
}

export interface FfmpegCandidateCheck {
  priority: FfmpegSourcePriority;
  label: string;
  path: string;
  exists: boolean;
  isFile: boolean;
  executable: boolean;
  integrityOk: boolean;
  compatibleArch: boolean;
  version: string | null;
  ok: boolean;
  error: string | null;
}

export interface FfmpegDiagnosticSnapshot {
  found: boolean;
  ffprobeFound: boolean;
  executablePath: string | null;
  ffprobePath: string | null;
  configuredPath: string | null;
  version: string | null;
  ffprobeVersion: string | null;
  sourcePriority: FfmpegSourcePriority;
  sourceLabel: string;
  runtimeEnvironment: RuntimeEnvironmentProfile;
  compatible: boolean;
  integrityOk: boolean;
  executablePermissionOk: boolean;
  cwdValid: boolean;
  workingDirectory: string;
  verificationStatus: 'verified' | 'missing' | 'incompatible' | 'error';
  lastError: string | null;
  lastErrorCode: string | null;
  lastCheckedAt: string;
  checkedCandidates: FfmpegCandidateCheck[];
  installGuidance: string[];
}

export type AudioContainerFormat =
  | 'wav'
  | 'mp3'
  | 'm4a'
  | 'aac'
  | 'ogg'
  | 'flac'
  | 'unknown';

export type FragmentClassification =
  | 'completo'
  | 'incompleto'
  | 'ausente'
  | 'duplicado'
  | 'corrompido'
  | 'em_validacao'
  | 'recuperavel'
  | 'aguardando_processamento';

export type FragmentIntegrityState =
  | 'verified'
  | 'header_only'
  | 'truncated'
  | 'corrupt_header'
  | 'empty'
  | 'temp_file'
  | 'unexpected_duration'
  | 'unreadable'
  | 'format_mismatch'
  | 'pending';

export interface FragmentRecord {
  id: string;
  projectId: string;
  fragmentNumber: number | null;
  playOrder: number;
  filename: string;
  originalPath: string;
  storagePath: string;
  relativePath: string;
  projectGroupKey: string;
  format: AudioContainerFormat;
  extension: string;
  sizeBytes: number;
  durationSec: number | null;
  sampleRate: number | null;
  channels: number | null;
  codec: string | null;
  bitrateBps: number | null;
  createdAt: string;
  modifiedAt: string;
  segmentId: string | null;
  segmentIndex: number | null;
  status: FragmentClassification;
  integrityState: FragmentIntegrityState;
  integrityNotes: string[];
  sha256: string | null;
  duplicateOfFragmentId: string | null;
  duplicateGroupId: string | null;
  orderSource:
    | 'manifest'
    | 'numeric_filename'
    | 'segment_id'
    | 'embedded_metadata'
    | 'fallback_natural';
  repairedCopyPath: string | null;
}

export interface FragmentRangeSummary {
  startNumber: number;
  endNumber: number;
  count: number;
  status: FragmentClassification;
  label: string;
}

export interface DuplicateFragmentGroup {
  groupId: string;
  reason: 'sha256_exact' | 'same_number_and_size' | 'same_fragment_number';
  sha256: string | null;
  fragmentNumber: number | null;
  keepFragmentId: string;
  fragmentIds: string[];
  filenames: string[];
  totalWastedBytes: number;
}

export interface CorruptFragmentDetail {
  fragmentId: string;
  filename: string;
  originalPath: string;
  fragmentNumber: number | null;
  integrityState: FragmentIntegrityState;
  reason: string;
  repairable: boolean;
  repairedCopyPath: string | null;
}

export interface DetectedProjectGroup {
  groupKey: string;
  label: string;
  fragmentCount: number;
  minNumber: number | null;
  maxNumber: number | null;
  formats: AudioContainerFormat[];
  sampleFilenames: string[];
}

export interface RecoveryAuditReport {
  projectId: string;
  title: string;
  scannedRoot: string;
  scannedAt: string;
  manifestFound: boolean;
  manifestPath: string | null;
  ambiguousMultipleProjects: boolean;
  detectedGroups: DetectedProjectGroup[];
  selectedGroupKey: string | null;
  totalFilesScanned: number;
  ignoredNonAudioCount: number;
  ignoredTempCount: number;
  foundCount: number;
  validCount: number;
  duplicateCount: number;
  corruptCount: number;
  incompleteCount: number;
  missingCount: number;
  expectedTotalCount: number;
  missingNumbers: number[];
  ranges: FragmentRangeSummary[];
  duplicateGroups: DuplicateFragmentGroup[];
  corruptDetails: CorruptFragmentDetail[];
  formatsDetected: Record<string, number>;
  mixedFormats: boolean;
  mixedAudioParams: boolean;
  totalValidDurationSec: number;
  totalValidBytes: number;
  estimatedTempSpaceBytes: number;
  estimatedFinalOutputBytes: number;
  freeDiskBytes: number;
  diskSpaceSufficient: boolean;
  ffmpegAvailable: boolean;
  ffmpegVersion: string | null;
  piperAvailable: boolean;
  canAssembleAvailable: boolean;
  canContinueWithOriginalDoc: boolean;
  recommendedAction:
    | 'assemble_complete'
    | 'wait_ffmpeg'
    | 'continue_gaps'
    | 'assemble_partial_or_attach_doc'
    | 'review_ambiguity';
  recommendedActionMessage: string;
  warnings: string[];
  fragments: FragmentRecord[];
}

export interface RecoveryFolderOrganizationResult {
  projectId: string;
  mode: 'copied_standard' | 'in_place_reference';
  rootPath: string;
  manifestPath: string;
  checkpointPath: string;
  copiedCount: number;
  referencedCount: number;
  repairedCount: number;
  skippedCount: number;
  freeDiskBytes: number;
  requiredCopyBytes: number;
  directoriesCreated: string[];
  note: string;
}

export interface RecoveryAssemblyResult {
  projectId: string;
  status: 'assembled' | 'waiting_assembly' | 'failed';
  outputPath: string | null;
  outputFormat: 'mp3' | 'wav' | null;
  durationSec: number;
  fileSizeBytes: number;
  fragmentCountAssembled: number;
  usedStreamCopy: boolean;
  normalizedMixedFormats: boolean;
  verified: boolean;
  errorCode: string | null;
  message: string;
  assembledAt: string;
}

export interface RecoveredProjectRecord {
  id: string;
  deviceId: string | null;
  title: string;
  sourceRootPath: string;
  organizedRootPath: string | null;
  manifestPath: string | null;
  linkedBookId: string | null;
  linkedJobId: string | null;
  status:
    | 'analyzed'
    | 'organized'
    | 'waiting_assembly'
    | 'continuing'
    | 'assembled'
    | 'needs_review'
    | 'error';
  totalFound: number;
  validCount: number;
  missingCount: number;
  duplicateCount: number;
  corruptCount: number;
  totalDurationSec: number;
  totalBytes: number;
  assembledOutputPath: string | null;
  assembledDurationSec: number | null;
  assembledSizeBytes: number | null;
  assembledVerified: boolean;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  audit: RecoveryAuditReport;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryTelemetrySnapshot {
  capturedAt: string;
  platform: string;
  processRssBytes: number;
  processHeapUsedBytes: number;
  processHeapTotalBytes: number;
  processExternalBytes: number;
  processArrayBuffersBytes: number;
  totalRamBytes: number;
  freeRamBytes: number;
  usedRamBytes: number;
  usedRamPercent: number;
  swapTotalBytes: number;
  swapFreeBytes: number;
  pressure: 'normal' | 'elevated' | 'critical';
  hardwareMode: 'modesto' | 'equilibrado' | 'alto_desempenho';
  activeFfmpegChildren: number;
  recommendedBatchSize: number;
  recommendedConcurrency: number;
  recommendedChunkBytes: number;
  backpressureDelayMs: number;
  lowRamMode: boolean;
  notes: string[];
}

export type ProblemCategory =
  | 'ram_shortage'
  | 'disk_shortage'
  | 'ffmpeg_missing'
  | 'ffmpeg_incompatible'
  | 'piper_unavailable'
  | 'corrupt_fragment'
  | 'missing_fragment'
  | 'duplicate_file'
  | 'write_failure'
  | 'permission_loss'
  | 'conversion_error'
  | 'browser_interruption'
  | 'assembly_failure'
  | 'compatibility_issue';

export interface DiagnosticIssueRecord {
  id: string;
  category: ProblemCategory;
  severity: 'info' | 'warn' | 'critical';
  title: string;
  likelyCause: string;
  affectedFiles: string[];
  consequences: string;
  correctiveAction: string;
  recoverable: boolean;
  detectedAt: string;
}
