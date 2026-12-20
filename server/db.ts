import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  BookChapter,
  BookFormat,
  BookRecord,
  DirectionPresetRecord,
  ExtractionMethod,
  JobEventRecord,
  JobRecord,
  JobStatus,
  JobVideoConfig,
  LovecraftConfig,
  NarrativeDirectionPlan,
  NarrativeDirectionSettings,
  NarrativeMemory,
  NaturalnessReport,
  PendingFallbackCandidate,
  PiperStudioConfig,
  PiperVoiceCalibrationResult,
  ProductionStageStates,
  PronunciationEntry,
  ProviderManagerConfig,
  FfmpegDiagnosticSnapshot,
  QuotaLimitScope,
  SegmentRecord,
  SegmentStatus,
  SoundtrackJobConfig,
  SoundtrackMixReport,
  SoundtrackStudioConfig,
  StorageSettingsConfig,
  ProgressiveExportMode,
  SegmentIntegrityState,
  ValidationStatus,
  VideoAspectRatio,
  VideoCoverRecord,
  VideoFramingMode,
  VideoJobRecord,
  VideoJobStatus,
  VideoOverlayOptions,
  VideoResolution,
  VideoVisualStyle,
} from './types.ts';

export const DEFAULT_STORAGE_SETTINGS: StorageSettingsConfig = {
  id: 'default',
  externalStoragePath: null,
  autoPruneCommittedSegments: true,
  exportMode: 'progressive_mp3',
  safetyMarginBytes: 256 * 1024 * 1024,
  updatedAt: new Date(0).toISOString(),
};

export const DEFAULT_SOUNDTRACK_STUDIO_CONFIG: SoundtrackStudioConfig = {
  id: 'default',
  enabled: true,
  mode: 'suave',
  intensityPreset: 'equilibrada',
  categoryId: 'universal',
  selectedTrackId: 'universal_horizonte_sereno',
  continuityMode: 'adaptativa_cenas',
  transitionStyle: 'cruzamento_suave',
  transitionSec: 3.5,
  voiceVolumeDb: 0,
  musicVolumeDb: -6,
  duckingIntensity: 0.5,
  vocalPresenceCarve: true,
  introFadeSec: 1.8,
  outroFadeSec: 2.6,
  minCueSpanSec: 45,
  updatedAt: new Date(0).toISOString(),
};

export const DEFAULT_PIPER_STUDIO_CONFIG: PiperStudioConfig = {
  id: 'default',
  defaultVoiceId: 'pt_BR-edresson-low',
  narratorProfile: 'literario',
  specialProfileId: 'literario',
  emotionalProfileId: 'auto',
  autoEmotionalDirection: true,
  autoNarrativeMovement: true,
  speed: 1.0,
  pauseIntensity: 1.0,
  naturalness: 0.78,
  advancedMode: false,
  advancedParams: {
    lengthScaleOffset: 0.0,
    noiseScale: 0.65,
    noiseW: 0.78,
    sentenceSilenceSec: 0.28,
    targetRms: 0.088,
    enableLimiter: true,
    normalizeNumbersAndDates: true,
  },
  updatedAt: new Date(0).toISOString(),
};

const DATA_ROOT = path.resolve(process.cwd(), 'data');
const DB_PATH = path.join(DATA_ROOT, 'voz_de_epona.db');
const BOOKS_DIR = path.join(DATA_ROOT, 'books');
const JOBS_DIR = path.join(DATA_ROOT, 'jobs');
const VIDEO_COVERS_DIR = path.join(DATA_ROOT, 'video_covers');
const VIDEOS_DIR = path.join(DATA_ROOT, 'videos');

fs.mkdirSync(BOOKS_DIR, { recursive: true });
fs.mkdirSync(JOBS_DIR, { recursive: true });
fs.mkdirSync(VIDEO_COVERS_DIR, { recursive: true });
fs.mkdirSync(VIDEOS_DIR, { recursive: true });

export function getBookDir(bookId: string): string {
  const dir = path.join(BOOKS_DIR, bookId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getJobDir(jobId: string): string {
  const dir = path.join(JOBS_DIR, jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'segments'), { recursive: true });
  return dir;
}

export function getVideoCoversDir(): string {
  fs.mkdirSync(VIDEO_COVERS_DIR, { recursive: true });
  return VIDEO_COVERS_DIR;
}

export function getVideosRootDir(): string {
  fs.mkdirSync(VIDEOS_DIR, { recursive: true });
  return VIDEOS_DIR;
}

export function getVideoDir(videoId: string): string {
  const dir = path.join(VIDEOS_DIR, videoId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeFileAtomic(targetPath: string, data: Buffer | string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const fd = fs.openSync(tmpPath, 'w', 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA busy_timeout = 10000;');
db.exec('PRAGMA synchronous = NORMAL;');
db.exec('PRAGMA temp_store = MEMORY;');
db.exec('PRAGMA cache_size = -16384;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
  CREATE TABLE IF NOT EXISTS books (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    language TEXT NOT NULL DEFAULT 'pt-BR',
    source_format TEXT NOT NULL,
    original_filename TEXT NOT NULL,
    file_size_bytes INTEGER NOT NULL,
    extraction_method TEXT NOT NULL,
    ocr_used INTEGER NOT NULL DEFAULT 0,
    word_count INTEGER NOT NULL,
    char_count INTEGER NOT NULL,
    estimated_pages INTEGER NOT NULL,
    validation_status TEXT NOT NULL,
    validation_warnings_json TEXT NOT NULL DEFAULT '[]',
    text_hash TEXT NOT NULL,
    full_text_path TEXT NOT NULL,
    chapters_json TEXT NOT NULL DEFAULT '[]',
    preview_start TEXT NOT NULL DEFAULT '',
    preview_end TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    provider_id TEXT NOT NULL,
    original_provider_id TEXT NOT NULL DEFAULT '',
    allow_free_fallback INTEGER NOT NULL DEFAULT 1,
    voice_id TEXT NOT NULL,
    voice_name TEXT NOT NULL,
    narration_style TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    total_segments INTEGER NOT NULL,
    completed_segments INTEGER NOT NULL DEFAULT 0,
    failed_segments INTEGER NOT NULL DEFAULT 0,
    error_code TEXT,
    error_message TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    quota_paused_since TEXT,
    last_quota_check_at TEXT,
    next_quota_check_at TEXT,
    quota_wait_attempts INTEGER NOT NULL DEFAULT 0,
    pending_fallback_json TEXT,
    final_mp3_path TEXT,
    final_duration_sec REAL,
    final_size_bytes INTEGER,
    final_bitrate INTEGER,
    final_sample_rate INTEGER,
    final_verified INTEGER NOT NULL DEFAULT 0,
    playback_position_sec REAL NOT NULL DEFAULT 0,
    playback_speed REAL NOT NULL DEFAULT 1.0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS segments (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    segment_index INTEGER NOT NULL,
    chapter_title TEXT,
    text_content TEXT NOT NULL,
    text_hash TEXT NOT NULL,
    char_count INTEGER NOT NULL,
    word_count INTEGER NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    last_error_code TEXT,
    audio_path TEXT,
    duration_sec REAL,
    size_bytes INTEGER,
    rms_level REAL,
    verified INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    UNIQUE(job_id, segment_index)
  );

  CREATE TABLE IF NOT EXISTS job_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    level TEXT NOT NULL,
    event_type TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS provider_preferences (
    provider_id TEXT PRIMARY KEY,
    authorized_fallback INTEGER NOT NULL DEFAULT 0,
    exhausted_until TEXT,
    exhausted_reason TEXT,
    exhausted_scope TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS provider_manager_config (
    id TEXT PRIMARY KEY,
    primary_provider_id TEXT NOT NULL,
    alternative_provider_id TEXT,
    allow_voice_change_when_empty INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS job_characters (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    voice_id TEXT NOT NULL,
    voice_name TEXT NOT NULL,
    description TEXT
  );

  CREATE TABLE IF NOT EXISTS job_bookmarks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    position_sec REAL NOT NULL,
    note TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS book_series (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT
  );

  CREATE TABLE IF NOT EXISTS storage_settings (
    id TEXT PRIMARY KEY,
    config_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS video_covers (
    id TEXT PRIMARY KEY,
    original_filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    file_path TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS video_jobs (
    id TEXT PRIMARY KEY,
    job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
    book_id TEXT,
    title TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    narrator TEXT NOT NULL DEFAULT '',
    collection_name TEXT NOT NULL DEFAULT '',
    source_mp3_path TEXT NOT NULL,
    source_duration_sec REAL NOT NULL,
    cover_id TEXT REFERENCES video_covers(id) ON DELETE SET NULL,
    cover_path TEXT NOT NULL,
    aspect_ratio TEXT NOT NULL,
    resolution TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    framing_mode TEXT NOT NULL,
    overlay_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL,
    progress_percent REAL NOT NULL DEFAULT 0,
    encoded_time_sec REAL NOT NULL DEFAULT 0,
    error_code TEXT,
    error_message TEXT,
    output_mp4_path TEXT,
    output_size_bytes INTEGER,
    output_duration_sec REAL,
    output_verified INTEGER NOT NULL DEFAULT 0,
    video_codec TEXT,
    audio_codec TEXT,
    pixel_format TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS narrative_plans (
    id TEXT PRIMARY KEY,
    book_id TEXT NOT NULL UNIQUE REFERENCES books(id) ON DELETE CASCADE,
    text_hash TEXT NOT NULL,
    source_mode TEXT NOT NULL,
    accepted_all INTEGER NOT NULL DEFAULT 1,
    settings_json TEXT NOT NULL,
    plan_json TEXT NOT NULL,
    memory_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS book_pronunciations (
    id TEXT PRIMARY KEY,
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    term TEXT NOT NULL,
    phonetic_hint TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'nome_proprio',
    notes TEXT NOT NULL DEFAULT '',
    case_sensitive INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(book_id, term)
  );

  CREATE TABLE IF NOT EXISTS job_naturalness_reports (
    job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
    report_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS direction_presets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    settings_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS piper_studio_config (
    id TEXT PRIMARY KEY,
    config_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS piper_voice_calibrations (
    voice_id TEXT PRIMARY KEY,
    result_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS soundtrack_studio_config (
    id TEXT PRIMARY KEY,
    config_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ffmpeg_settings (
    id TEXT PRIMARY KEY,
    configured_path TEXT,
    configured_ffprobe_path TEXT,
    last_snapshot_json TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_segments_job_idx ON segments(job_id, segment_index);
  CREATE INDEX IF NOT EXISTS idx_segments_job_status_idx ON segments(job_id, status, segment_index);
  CREATE INDEX IF NOT EXISTS idx_segments_job_timeline ON segments(job_id, segment_index, status, verified, duration_sec, size_bytes, chapter_title);
  CREATE INDEX IF NOT EXISTS idx_jobs_book ON jobs(book_id);
  CREATE INDEX IF NOT EXISTS idx_events_job ON job_events(job_id, id DESC);
  CREATE INDEX IF NOT EXISTS idx_characters_job ON job_characters(job_id);
  CREATE INDEX IF NOT EXISTS idx_bookmarks_job ON job_bookmarks(job_id);
  CREATE INDEX IF NOT EXISTS idx_video_jobs_job ON video_jobs(job_id);
  CREATE INDEX IF NOT EXISTS idx_video_jobs_status ON video_jobs(status, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_pronunciations_book ON book_pronunciations(book_id);
`);

// Safe additive migration for existing SQLite databases
const jobColumns = (
  db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name: string }>
).map((c) => c.name);

const ensureJobColumn = (name: string, ddl: string) => {
  if (!jobColumns.includes(name)) {
    db.exec(`ALTER TABLE jobs ADD COLUMN ${ddl}`);
  }
};

ensureJobColumn('original_provider_id', "original_provider_id TEXT NOT NULL DEFAULT ''");
ensureJobColumn('allow_free_fallback', 'allow_free_fallback INTEGER NOT NULL DEFAULT 1');
ensureJobColumn('quota_paused_since', 'quota_paused_since TEXT');
ensureJobColumn('last_quota_check_at', 'last_quota_check_at TEXT');
ensureJobColumn('next_quota_check_at', 'next_quota_check_at TEXT');
ensureJobColumn('quota_wait_attempts', 'quota_wait_attempts INTEGER NOT NULL DEFAULT 0');
ensureJobColumn('pending_fallback_json', 'pending_fallback_json TEXT');
ensureJobColumn('narration_speed', 'narration_speed REAL NOT NULL DEFAULT 1.0');
ensureJobColumn('mastering_preset', "mastering_preset TEXT NOT NULL DEFAULT 'standard'");
ensureJobColumn('lovecraft_config_json', 'lovecraft_config_json TEXT');
ensureJobColumn('direction_config_json', 'direction_config_json TEXT');
ensureJobColumn('soundtrack_config_json', 'soundtrack_config_json TEXT');
ensureJobColumn('soundtrack_report_json', 'soundtrack_report_json TEXT');
ensureJobColumn('production_mode', "production_mode TEXT NOT NULL DEFAULT 'audiobook_only'");
ensureJobColumn('video_config_json', 'video_config_json TEXT');
ensureJobColumn('linked_video_job_id', 'linked_video_job_id TEXT');
ensureJobColumn('lock_owner', 'lock_owner TEXT');
ensureJobColumn('lock_expires_at', 'lock_expires_at TEXT');
ensureJobColumn('last_heartbeat_at', 'last_heartbeat_at TEXT');
ensureJobColumn('last_checkpoint_at', 'last_checkpoint_at TEXT');
ensureJobColumn('last_saved_segment_index', 'last_saved_segment_index INTEGER');
ensureJobColumn('device_id', 'device_id TEXT');
ensureJobColumn('stage_states_json', 'stage_states_json TEXT');

const segmentColumns = (
  db.prepare('PRAGMA table_info(segments)').all() as Array<{ name: string }>
).map((c) => c.name);

const ensureSegmentColumn = (name: string, ddl: string) => {
  if (!segmentColumns.includes(name)) {
    db.exec(`ALTER TABLE segments ADD COLUMN ${ddl}`);
  }
};

ensureSegmentColumn('audio_sha256', 'audio_sha256 TEXT');
ensureSegmentColumn('integrity_state', "integrity_state TEXT NOT NULL DEFAULT 'pending'");
ensureSegmentColumn('saved_at', 'saved_at TEXT');
ensureSegmentColumn('offloaded_to_device', 'offloaded_to_device INTEGER NOT NULL DEFAULT 0');

const videoJobColumns = (
  db.prepare('PRAGMA table_info(video_jobs)').all() as Array<{ name: string }>
).map((c) => c.name);

const ensureVideoJobColumn = (name: string, ddl: string) => {
  if (!videoJobColumns.includes(name)) {
    db.exec(`ALTER TABLE video_jobs ADD COLUMN ${ddl}`);
  }
};

ensureVideoJobColumn('visual_style', "visual_style TEXT NOT NULL DEFAULT 'static_cover'");
ensureVideoJobColumn('subtitles_enabled', 'subtitles_enabled INTEGER NOT NULL DEFAULT 0');
ensureVideoJobColumn('subtitle_path', 'subtitle_path TEXT');
ensureVideoJobColumn('genre', 'genre TEXT');
ensureVideoJobColumn('chunks_completed', 'chunks_completed INTEGER NOT NULL DEFAULT 0');
ensureVideoJobColumn('chunks_total', 'chunks_total INTEGER NOT NULL DEFAULT 0');

const bookColumns = (
  db.prepare('PRAGMA table_info(books)').all() as Array<{ name: string }>
).map((c) => c.name);

const ensureBookColumn = (name: string, ddl: string) => {
  if (!bookColumns.includes(name)) {
    db.exec(`ALTER TABLE books ADD COLUMN ${ddl}`);
  }
};

ensureBookColumn('series_id', 'series_id TEXT');
ensureBookColumn('is_favorite', 'is_favorite INTEGER NOT NULL DEFAULT 0');
ensureBookColumn('device_id', 'device_id TEXT');

db.exec('CREATE INDEX IF NOT EXISTS idx_books_device ON books(device_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_jobs_device ON jobs(device_id)');

const prefColumns = (
  db.prepare('PRAGMA table_info(provider_preferences)').all() as Array<{ name: string }>
).map((c) => c.name);

const ensurePrefColumn = (name: string, ddl: string) => {
  if (!prefColumns.includes(name)) {
    db.exec(`ALTER TABLE provider_preferences ADD COLUMN ${ddl}`);
  }
};

ensurePrefColumn('exhausted_until', 'exhausted_until TEXT');
ensurePrefColumn('exhausted_reason', 'exhausted_reason TEXT');
ensurePrefColumn('exhausted_scope', 'exhausted_scope TEXT');

function mapBookRow(row: Record<string, unknown>): BookRecord {
  return {
    id: String(row.id),
    title: String(row.title),
    author: String(row.author),
    language: String(row.language),
    sourceFormat: row.source_format as BookFormat,
    originalFilename: String(row.original_filename),
    fileSizeBytes: Number(row.file_size_bytes),
    extractionMethod: row.extraction_method as ExtractionMethod,
    ocrUsed: Boolean(row.ocr_used),
    wordCount: Number(row.word_count),
    charCount: Number(row.char_count),
    estimatedPages: Number(row.estimated_pages),
    validationStatus: row.validation_status as ValidationStatus,
    validationWarnings: JSON.parse(String(row.validation_warnings_json || '[]')) as string[],
    textHash: String(row.text_hash),
    fullTextPath: String(row.full_text_path),
    chapters: JSON.parse(String(row.chapters_json || '[]')) as BookChapter[],
    previewStart: String(row.preview_start || ''),
    previewEnd: String(row.preview_end || ''),
    seriesId: row.series_id ? String(row.series_id) : null,
    isFavorite: Boolean(row.is_favorite),
    deviceId: row.device_id ? String(row.device_id) : null,
    createdAt: String(row.created_at),
  };
}

function mapJobRow(row: Record<string, unknown>): JobRecord {
  const providerId = String(row.provider_id);
  const orig = row.original_provider_id ? String(row.original_provider_id) : '';
  return {
    id: String(row.id),
    bookId: String(row.book_id),
    bookTitle: row.book_title !== undefined ? String(row.book_title) : undefined,
    bookAuthor: row.book_author !== undefined ? String(row.book_author) : undefined,
    bookLanguage: row.book_language !== undefined ? String(row.book_language) : undefined,
    bookWordCount: row.book_word_count !== undefined ? Number(row.book_word_count) : undefined,
    providerId,
    originalProviderId: orig || providerId,
    allowFreeFallback: row.allow_free_fallback !== undefined ? Boolean(row.allow_free_fallback) : true,
    pendingFallback: row.pending_fallback_json
      ? (JSON.parse(String(row.pending_fallback_json)) as PendingFallbackCandidate)
      : null,
    voiceId: String(row.voice_id),
    voiceName: String(row.voice_name),
    narrationStyle: String(row.narration_style || ''),
    status: row.status as JobStatus,
    totalSegments: Number(row.total_segments),
    completedSegments: Number(row.completed_segments),
    failedSegments: Number(row.failed_segments),
    errorCode: row.error_code ? String(row.error_code) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    retryCount: Number(row.retry_count),
    quotaPausedSince: row.quota_paused_since ? String(row.quota_paused_since) : null,
    lastQuotaCheckAt: row.last_quota_check_at ? String(row.last_quota_check_at) : null,
    nextQuotaCheckAt: row.next_quota_check_at ? String(row.next_quota_check_at) : null,
    quotaWaitAttempts: Number(row.quota_wait_attempts ?? 0),
    finalMp3Path: row.final_mp3_path ? String(row.final_mp3_path) : null,
    finalDurationSec:
      row.final_duration_sec !== null && row.final_duration_sec !== undefined
        ? Number(row.final_duration_sec)
        : null,
    finalSizeBytes:
      row.final_size_bytes !== null && row.final_size_bytes !== undefined
        ? Number(row.final_size_bytes)
        : null,
    finalBitrate:
      row.final_bitrate !== null && row.final_bitrate !== undefined
        ? Number(row.final_bitrate)
        : null,
    finalSampleRate:
      row.final_sample_rate !== null && row.final_sample_rate !== undefined
        ? Number(row.final_sample_rate)
        : null,
    finalVerified: Boolean(row.final_verified),
    playbackPositionSec: Number(row.playback_position_sec ?? 0),
    playbackSpeed: Number(row.playback_speed ?? 1.0),
    narrationSpeed: Number(row.narration_speed ?? 1.0),
    masteringPreset: row.mastering_preset ? String(row.mastering_preset) : 'standard',
    lovecraftConfig: row.lovecraft_config_json
      ? (JSON.parse(String(row.lovecraft_config_json)) as LovecraftConfig)
      : null,
    directionConfig: row.direction_config_json
      ? (JSON.parse(String(row.direction_config_json)) as NarrativeDirectionSettings)
      : null,
    soundtrackConfig: row.soundtrack_config_json
      ? (JSON.parse(String(row.soundtrack_config_json)) as SoundtrackJobConfig)
      : null,
    soundtrackReport: row.soundtrack_report_json
      ? (JSON.parse(String(row.soundtrack_report_json)) as SoundtrackMixReport)
      : null,
    productionMode:
      row.production_mode === 'audiobook_and_video' ? 'audiobook_and_video' : 'audiobook_only',
    videoConfig: row.video_config_json
      ? (JSON.parse(String(row.video_config_json)) as JobVideoConfig)
      : null,
    linkedVideoJobId: row.linked_video_job_id ? String(row.linked_video_job_id) : null,
    lockOwner: row.lock_owner ? String(row.lock_owner) : null,
    lockExpiresAt: row.lock_expires_at ? String(row.lock_expires_at) : null,
    lastHeartbeatAt: row.last_heartbeat_at ? String(row.last_heartbeat_at) : null,
    lastCheckpointAt: row.last_checkpoint_at ? String(row.last_checkpoint_at) : null,
    lastSavedSegmentIndex:
      row.last_saved_segment_index !== null && row.last_saved_segment_index !== undefined
        ? Number(row.last_saved_segment_index)
        : null,
    stageStates: row.stage_states_json
      ? (JSON.parse(String(row.stage_states_json)) as ProductionStageStates)
      : null,
    deviceId: row.device_id ? String(row.device_id) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: row.completed_at ? String(row.completed_at) : null,
  };
}

function mapSegmentRow(row: Record<string, unknown>): SegmentRecord {
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    segmentIndex: Number(row.segment_index),
    chapterTitle: row.chapter_title ? String(row.chapter_title) : null,
    textContent: String(row.text_content),
    textHash: String(row.text_hash),
    charCount: Number(row.char_count),
    wordCount: Number(row.word_count),
    status: row.status as SegmentStatus,
    attempts: Number(row.attempts),
    lastError: row.last_error ? String(row.last_error) : null,
    lastErrorCode: row.last_error_code ? String(row.last_error_code) : null,
    audioPath: row.audio_path ? String(row.audio_path) : null,
    durationSec:
      row.duration_sec !== null && row.duration_sec !== undefined
        ? Number(row.duration_sec)
        : null,
    sizeBytes:
      row.size_bytes !== null && row.size_bytes !== undefined
        ? Number(row.size_bytes)
        : null,
    rmsLevel:
      row.rms_level !== null && row.rms_level !== undefined ? Number(row.rms_level) : null,
    verified: Boolean(row.verified),
    audioSha256: row.audio_sha256 ? String(row.audio_sha256) : null,
    integrityState: row.integrity_state
      ? (String(row.integrity_state) as SegmentIntegrityState)
      : 'pending',
    savedAt: row.saved_at ? String(row.saved_at) : null,
    offloadedToDevice: Boolean(row.offloaded_to_device),
    updatedAt: String(row.updated_at),
  };
}

function mapVideoCoverRow(row: Record<string, unknown>): VideoCoverRecord {
  return {
    id: String(row.id),
    originalFilename: String(row.original_filename),
    mimeType: String(row.mime_type),
    filePath: String(row.file_path),
    sizeBytes: Number(row.size_bytes),
    width: Number(row.width),
    height: Number(row.height),
    sha256: String(row.sha256),
    createdAt: String(row.created_at),
  };
}

function parseOverlayOptions(raw: unknown): VideoOverlayOptions {
  try {
    const parsed = JSON.parse(String(raw || '{}')) as Partial<VideoOverlayOptions>;
    return {
      showTitle: Boolean(parsed.showTitle),
      showAuthor: Boolean(parsed.showAuthor),
      showNarrator: Boolean(parsed.showNarrator),
      showCollection: Boolean(parsed.showCollection),
      showBrandMark: Boolean(parsed.showBrandMark),
    };
  } catch {
    return {
      showTitle: false,
      showAuthor: false,
      showNarrator: false,
      showCollection: false,
      showBrandMark: false,
    };
  }
}

function mapVideoJobRow(row: Record<string, unknown>): VideoJobRecord {
  return {
    id: String(row.id),
    jobId: row.job_id ? String(row.job_id) : null,
    bookId: row.book_id ? String(row.book_id) : null,
    title: String(row.title),
    author: String(row.author || ''),
    narrator: String(row.narrator || ''),
    collectionName: String(row.collection_name || ''),
    sourceMp3Path: String(row.source_mp3_path),
    sourceDurationSec: Number(row.source_duration_sec ?? 0),
    coverId: row.cover_id ? String(row.cover_id) : null,
    coverPath: String(row.cover_path),
    aspectRatio: row.aspect_ratio as VideoAspectRatio,
    resolution: row.resolution as VideoResolution,
    width: Number(row.width),
    height: Number(row.height),
    framingMode: row.framing_mode as VideoFramingMode,
    visualStyle: (row.visual_style ? String(row.visual_style) : 'static_cover') as VideoVisualStyle,
    subtitlesEnabled: Boolean(row.subtitles_enabled),
    subtitlePath: row.subtitle_path ? String(row.subtitle_path) : null,
    genre: row.genre ? String(row.genre) : null,
    chunksCompleted: Number(row.chunks_completed ?? 0),
    chunksTotal: Number(row.chunks_total ?? 0),
    overlayOptions: parseOverlayOptions(row.overlay_json),
    status: row.status as VideoJobStatus,
    progressPercent: Number(row.progress_percent ?? 0),
    encodedTimeSec: Number(row.encoded_time_sec ?? 0),
    errorCode: row.error_code ? String(row.error_code) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    outputMp4Path: row.output_mp4_path ? String(row.output_mp4_path) : null,
    outputSizeBytes:
      row.output_size_bytes !== null && row.output_size_bytes !== undefined
        ? Number(row.output_size_bytes)
        : null,
    outputDurationSec:
      row.output_duration_sec !== null && row.output_duration_sec !== undefined
        ? Number(row.output_duration_sec)
        : null,
    outputVerified: Boolean(row.output_verified),
    videoCodec: row.video_codec ? String(row.video_codec) : null,
    audioCodec: row.audio_codec ? String(row.audio_codec) : null,
    pixelFormat: row.pixel_format ? String(row.pixel_format) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: row.completed_at ? String(row.completed_at) : null,
  };
}

const directionPlanCache = new Map<string, { updatedAt: string; plan: NarrativeDirectionPlan }>();

export const store = {
  insertBook(book: BookRecord): void {
    const stmt = db.prepare(`
      INSERT INTO books (
        id, title, author, language, source_format, original_filename,
        file_size_bytes, extraction_method, ocr_used, word_count, char_count,
        estimated_pages, validation_status, validation_warnings_json, text_hash,
        full_text_path, chapters_json, preview_start, preview_end, device_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      book.id,
      book.title,
      book.author,
      book.language,
      book.sourceFormat,
      book.originalFilename,
      book.fileSizeBytes,
      book.extractionMethod,
      book.ocrUsed ? 1 : 0,
      book.wordCount,
      book.charCount,
      book.estimatedPages,
      book.validationStatus,
      JSON.stringify(book.validationWarnings),
      book.textHash,
      book.fullTextPath,
      JSON.stringify(book.chapters),
      book.previewStart,
      book.previewEnd,
      book.deviceId ?? null,
      book.createdAt
    );
  },

  listBooks(deviceId?: string | null): BookRecord[] {
    const rows = deviceId
      ? (db
          .prepare(
            'SELECT * FROM books WHERE device_id = ? OR device_id IS NULL ORDER BY created_at DESC'
          )
          .all(deviceId) as Record<string, unknown>[])
      : (db.prepare('SELECT * FROM books ORDER BY created_at DESC').all() as Record<
          string,
          unknown
        >[]);
    return rows.map(mapBookRow);
  },

  getBook(id: string): BookRecord | null {
    const row = db.prepare('SELECT * FROM books WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapBookRow(row) : null;
  },

  deleteBook(id: string): void {
    const jobRows = db
      .prepare('SELECT id FROM jobs WHERE book_id = ?')
      .all(id) as Array<{ id: string }>;
    const jobIds = jobRows.map((r) => String(r.id));

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE video_jobs SET book_id = NULL WHERE book_id = ?').run(id);
      for (const jid of jobIds) {
        db.prepare('UPDATE video_jobs SET job_id = NULL WHERE job_id = ?').run(jid);
        db.prepare('DELETE FROM job_naturalness_reports WHERE job_id = ?').run(jid);
        db.prepare('DELETE FROM job_bookmarks WHERE job_id = ?').run(jid);
        db.prepare('DELETE FROM job_characters WHERE job_id = ?').run(jid);
        db.prepare('DELETE FROM job_events WHERE job_id = ?').run(jid);
        db.prepare('DELETE FROM segments WHERE job_id = ?').run(jid);
        db.prepare('DELETE FROM jobs WHERE id = ?').run(jid);
      }
      db.prepare('DELETE FROM book_pronunciations WHERE book_id = ?').run(id);
      db.prepare('DELETE FROM narrative_plans WHERE book_id = ?').run(id);
      db.prepare('DELETE FROM books WHERE id = ?').run(id);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    for (const jid of jobIds) {
      const jobDir = path.join(JOBS_DIR, jid);
      if (fs.existsSync(jobDir)) {
        fs.rmSync(jobDir, { recursive: true, force: true });
      }
    }
    directionPlanCache.delete(id);
    const dir = path.join(BOOKS_DIR, id);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },

  createJobWithSegments(job: JobRecord, segments: SegmentRecord[]): void {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`
        INSERT INTO jobs (
          id, book_id, provider_id, original_provider_id, allow_free_fallback, pending_fallback_json,
          voice_id, voice_name, narration_style,
          status, total_segments, completed_segments, failed_segments,
          error_code, error_message, retry_count,
          quota_paused_since, last_quota_check_at, next_quota_check_at, quota_wait_attempts,
          final_verified, playback_position_sec, playback_speed,
          narration_speed, mastering_preset, lovecraft_config_json, direction_config_json,
          soundtrack_config_json, soundtrack_report_json,
          production_mode, video_config_json, linked_video_job_id, device_id, stage_states_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        job.id,
        job.bookId,
        job.providerId,
        job.originalProviderId || job.providerId,
        job.allowFreeFallback ? 1 : 0,
        job.pendingFallback ? JSON.stringify(job.pendingFallback) : null,
        job.voiceId,
        job.voiceName,
        job.narrationStyle,
        job.status,
        job.totalSegments,
        job.completedSegments,
        job.failedSegments,
        job.errorCode,
        job.errorMessage,
        job.retryCount,
        job.quotaPausedSince,
        job.lastQuotaCheckAt,
        job.nextQuotaCheckAt,
        job.quotaWaitAttempts,
        job.finalVerified ? 1 : 0,
        job.playbackPositionSec,
        job.playbackSpeed,
        job.narrationSpeed ?? 1.0,
        job.masteringPreset ?? 'standard',
        job.lovecraftConfig ? JSON.stringify(job.lovecraftConfig) : null,
        job.directionConfig ? JSON.stringify(job.directionConfig) : null,
        job.soundtrackConfig ? JSON.stringify(job.soundtrackConfig) : null,
        job.soundtrackReport ? JSON.stringify(job.soundtrackReport) : null,
        job.productionMode ?? 'audiobook_only',
        job.videoConfig ? JSON.stringify(job.videoConfig) : null,
        job.linkedVideoJobId ?? null,
        job.deviceId ?? null,
        job.stageStates ? JSON.stringify(job.stageStates) : null,
        job.createdAt,
        job.updatedAt
      );

      const segStmt = db.prepare(`
        INSERT INTO segments (
          id, job_id, segment_index, chapter_title, text_content, text_hash,
          char_count, word_count, status, attempts, verified, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const seg of segments) {
        segStmt.run(
          seg.id,
          seg.jobId,
          seg.segmentIndex,
          seg.chapterTitle,
          seg.textContent,
          seg.textHash,
          seg.charCount,
          seg.wordCount,
          seg.status,
          seg.attempts,
          seg.verified ? 1 : 0,
          seg.updatedAt
        );
      }

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  },

  listJobs(deviceId?: string | null): JobRecord[] {
    const rows = deviceId
      ? (db
          .prepare(
            `SELECT j.*, b.title AS book_title, b.author AS book_author, b.language AS book_language, b.word_count AS book_word_count
             FROM jobs j
             JOIN books b ON b.id = j.book_id
             WHERE j.device_id = ? OR j.device_id IS NULL
             ORDER BY j.created_at DESC`
          )
          .all(deviceId) as Record<string, unknown>[])
      : (db
          .prepare(
            `SELECT j.*, b.title AS book_title, b.author AS book_author, b.language AS book_language, b.word_count AS book_word_count
             FROM jobs j
             JOIN books b ON b.id = j.book_id
             ORDER BY j.created_at DESC`
          )
          .all() as Record<string, unknown>[]);
    return rows.map(mapJobRow);
  },

  getJob(id: string): JobRecord | null {
    const row = db
      .prepare(
        `SELECT j.*, b.title AS book_title, b.author AS book_author, b.language AS book_language, b.word_count AS book_word_count
         FROM jobs j
         JOIN books b ON b.id = j.book_id
         WHERE j.id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapJobRow(row) : null;
  },

  updateJobStatus(
    jobId: string,
    patch: Partial<{
      providerId: string;
      voiceId: string;
      voiceName: string;
      pendingFallback: PendingFallbackCandidate | null;
      status: JobStatus;
      errorCode: string | null;
      errorMessage: string | null;
      retryCount: number;
      quotaPausedSince: string | null;
      lastQuotaCheckAt: string | null;
      nextQuotaCheckAt: string | null;
      quotaWaitAttempts: number;
      finalMp3Path: string | null;
      finalDurationSec: number | null;
      finalSizeBytes: number | null;
      finalBitrate: number | null;
      finalSampleRate: number | null;
      finalVerified: boolean;
      soundtrackConfig: SoundtrackJobConfig | null;
      soundtrackReport: SoundtrackMixReport | null;
      productionMode: 'audiobook_only' | 'audiobook_and_video';
      videoConfig: JobVideoConfig | null;
      linkedVideoJobId: string | null;
      stageStates: ProductionStageStates | null;
      completedAt: string | null;
    }>
  ): void {
    const now = new Date().toISOString();
    const existing = this.getJob(jobId);
    if (!existing) return;

    const counts = db
      .prepare(
        `SELECT
          SUM(CASE WHEN status = 'completed' AND verified = 1 THEN 1 ELSE 0 END) AS completed_count,
          SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_count
         FROM segments WHERE job_id = ?`
      )
      .get(jobId) as { completed_count: number | null; failed_count: number | null };

    const completedSegments = Number(counts?.completed_count ?? 0);
    const failedSegments = Number(counts?.failed_count ?? 0);

    db.prepare(`
      UPDATE jobs SET
        provider_id = ?,
        voice_id = ?,
        voice_name = ?,
        pending_fallback_json = ?,
        status = ?,
        completed_segments = ?,
        failed_segments = ?,
        error_code = ?,
        error_message = ?,
        retry_count = ?,
        quota_paused_since = ?,
        last_quota_check_at = ?,
        next_quota_check_at = ?,
        quota_wait_attempts = ?,
        final_mp3_path = ?,
        final_duration_sec = ?,
        final_size_bytes = ?,
        final_bitrate = ?,
        final_sample_rate = ?,
        final_verified = ?,
        soundtrack_config_json = ?,
        soundtrack_report_json = ?,
        production_mode = ?,
        video_config_json = ?,
        linked_video_job_id = ?,
        stage_states_json = ?,
        completed_at = ?,
        updated_at = ?
      WHERE id = ?
    `).run(
      patch.providerId ?? existing.providerId,
      patch.voiceId ?? existing.voiceId,
      patch.voiceName ?? existing.voiceName,
      patch.pendingFallback !== undefined
        ? patch.pendingFallback
          ? JSON.stringify(patch.pendingFallback)
          : null
        : existing.pendingFallback
          ? JSON.stringify(existing.pendingFallback)
          : null,
      patch.status ?? existing.status,
      completedSegments,
      failedSegments,
      patch.errorCode !== undefined ? patch.errorCode : existing.errorCode,
      patch.errorMessage !== undefined ? patch.errorMessage : existing.errorMessage,
      patch.retryCount !== undefined ? patch.retryCount : existing.retryCount,
      patch.quotaPausedSince !== undefined ? patch.quotaPausedSince : existing.quotaPausedSince,
      patch.lastQuotaCheckAt !== undefined ? patch.lastQuotaCheckAt : existing.lastQuotaCheckAt,
      patch.nextQuotaCheckAt !== undefined ? patch.nextQuotaCheckAt : existing.nextQuotaCheckAt,
      patch.quotaWaitAttempts !== undefined ? patch.quotaWaitAttempts : existing.quotaWaitAttempts,
      patch.finalMp3Path !== undefined ? patch.finalMp3Path : existing.finalMp3Path,
      patch.finalDurationSec !== undefined ? patch.finalDurationSec : existing.finalDurationSec,
      patch.finalSizeBytes !== undefined ? patch.finalSizeBytes : existing.finalSizeBytes,
      patch.finalBitrate !== undefined ? patch.finalBitrate : existing.finalBitrate,
      patch.finalSampleRate !== undefined ? patch.finalSampleRate : existing.finalSampleRate,
      patch.finalVerified !== undefined ? (patch.finalVerified ? 1 : 0) : existing.finalVerified ? 1 : 0,
      patch.soundtrackConfig !== undefined
        ? patch.soundtrackConfig
          ? JSON.stringify(patch.soundtrackConfig)
          : null
        : existing.soundtrackConfig
          ? JSON.stringify(existing.soundtrackConfig)
          : null,
      patch.soundtrackReport !== undefined
        ? patch.soundtrackReport
          ? JSON.stringify(patch.soundtrackReport)
          : null
        : existing.soundtrackReport
          ? JSON.stringify(existing.soundtrackReport)
          : null,
      patch.productionMode ?? existing.productionMode ?? 'audiobook_only',
      patch.videoConfig !== undefined
        ? patch.videoConfig
          ? JSON.stringify(patch.videoConfig)
          : null
        : existing.videoConfig
          ? JSON.stringify(existing.videoConfig)
          : null,
      patch.linkedVideoJobId !== undefined
        ? patch.linkedVideoJobId
        : existing.linkedVideoJobId ?? null,
      patch.stageStates !== undefined
        ? patch.stageStates
          ? JSON.stringify(patch.stageStates)
          : null
        : existing.stageStates
          ? JSON.stringify(existing.stageStates)
          : null,
      patch.completedAt !== undefined ? patch.completedAt : existing.completedAt,
      now,
      jobId
    );
  },

  resetAllSegmentsForNewVoice(jobId: string): void {
    const segments = this.listSegments(jobId);
    for (const seg of segments) {
      if (seg.audioPath && fs.existsSync(seg.audioPath)) {
        try {
          fs.unlinkSync(seg.audioPath);
        } catch {
          // ignore
        }
      }
    }
    const job = this.getJob(jobId);
    if (job?.finalMp3Path && fs.existsSync(job.finalMp3Path)) {
      try {
        fs.unlinkSync(job.finalMp3Path);
      } catch {
        // ignore
      }
    }
    db.prepare(`
      UPDATE segments SET
        status = 'pending',
        attempts = 0,
        last_error = NULL,
        last_error_code = NULL,
        audio_path = NULL,
        duration_sec = NULL,
        size_bytes = NULL,
        rms_level = NULL,
        verified = 0,
        updated_at = ?
      WHERE job_id = ?
    `).run(new Date().toISOString(), jobId);
    this.refreshJobCounts(jobId);
  },

  refreshJobCounts(jobId: string): void {
    const counts = db
      .prepare(
        `SELECT
          SUM(CASE WHEN status = 'completed' AND verified = 1 THEN 1 ELSE 0 END) AS completed_count,
          SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_count
         FROM segments WHERE job_id = ?`
      )
      .get(jobId) as { completed_count: number | null; failed_count: number | null };

    db.prepare(
      'UPDATE jobs SET completed_segments = ?, failed_segments = ?, updated_at = ? WHERE id = ?'
    ).run(
      Number(counts?.completed_count ?? 0),
      Number(counts?.failed_count ?? 0),
      new Date().toISOString(),
      jobId
    );
  },

  updatePlaybackState(jobId: string, positionSec: number, speed: number): void {
    db.prepare(
      'UPDATE jobs SET playback_position_sec = ?, playback_speed = ?, updated_at = ? WHERE id = ?'
    ).run(
      Math.max(0, positionSec),
      Math.min(3, Math.max(0.5, speed)),
      new Date().toISOString(),
      jobId
    );
  },

  deleteJob(jobId: string): void {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE video_jobs SET job_id = NULL WHERE job_id = ?').run(jobId);
      db.prepare('DELETE FROM job_naturalness_reports WHERE job_id = ?').run(jobId);
      db.prepare('DELETE FROM job_bookmarks WHERE job_id = ?').run(jobId);
      db.prepare('DELETE FROM job_characters WHERE job_id = ?').run(jobId);
      db.prepare('DELETE FROM job_events WHERE job_id = ?').run(jobId);
      db.prepare('DELETE FROM segments WHERE job_id = ?').run(jobId);
      db.prepare('DELETE FROM jobs WHERE id = ?').run(jobId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    const dir = path.join(JOBS_DIR, jobId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },

  listSegments(jobId: string): SegmentRecord[] {
    const rows = db
      .prepare('SELECT * FROM segments WHERE job_id = ? ORDER BY segment_index ASC')
      .all(jobId) as Record<string, unknown>[];
    return rows.map(mapSegmentRow);
  },

  listSegmentsPaginated(
    jobId: string,
    offset = 0,
    limit = 200,
    statusFilter?: SegmentStatus
  ): { segments: SegmentRecord[]; total: number } {
    const safeOffset = Math.max(0, Math.floor(offset));
    const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
    if (statusFilter) {
      const countRow = db
        .prepare('SELECT COUNT(*) AS cnt FROM segments WHERE job_id = ? AND status = ?')
        .get(jobId, statusFilter) as { cnt: number };
      const rows = db
        .prepare(
          'SELECT * FROM segments WHERE job_id = ? AND status = ? ORDER BY segment_index ASC LIMIT ? OFFSET ?'
        )
        .all(jobId, statusFilter, safeLimit, safeOffset) as Record<string, unknown>[];
      return { segments: rows.map(mapSegmentRow), total: Number(countRow?.cnt ?? 0) };
    }
    const countRow = db
      .prepare('SELECT COUNT(*) AS cnt FROM segments WHERE job_id = ?')
      .get(jobId) as { cnt: number };
    const rows = db
      .prepare(
        'SELECT * FROM segments WHERE job_id = ? ORDER BY segment_index ASC LIMIT ? OFFSET ?'
      )
      .all(jobId, safeLimit, safeOffset) as Record<string, unknown>[];
    return { segments: rows.map(mapSegmentRow), total: Number(countRow?.cnt ?? 0) };
  },

  getNextPendingSegment(jobId: string): SegmentRecord | null {
    const row = db
      .prepare(
        `SELECT * FROM segments
         WHERE job_id = ? AND status IN ('pending', 'failed')
         ORDER BY segment_index ASC LIMIT 1`
      )
      .get(jobId) as Record<string, unknown> | undefined;
    return row ? mapSegmentRow(row) : null;
  },

  getNextPendingSegmentExcluding(jobId: string, excludedIds: Set<string>): SegmentRecord | null {
    if (excludedIds.size === 0) {
      return store.getNextPendingSegment(jobId);
    }
    const placeholders = Array.from(excludedIds)
      .map(() => '?')
      .join(', ');
    const row = db
      .prepare(
        `SELECT * FROM segments
         WHERE job_id = ? AND status IN ('pending', 'failed') AND id NOT IN (${placeholders})
         ORDER BY segment_index ASC LIMIT 1`
      )
      .get(jobId, ...Array.from(excludedIds)) as Record<string, unknown> | undefined;
    return row ? mapSegmentRow(row) : null;
  },

  getJobTelemetryStats(jobId: string): {
    totalSegments: number;
    completedSegments: number;
    failedSegments: number;
    pendingSegments: number;
    producedDurationSec: number;
    completedWords: number;
    totalWords: number;
    totalSegmentBytes: number;
  } {
    const row = db
      .prepare(
        `SELECT
          COUNT(*) AS total_segments,
          SUM(CASE WHEN status = 'completed' AND verified = 1 THEN 1 ELSE 0 END) AS completed_segments,
          SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_segments,
          SUM(CASE WHEN status IN ('pending', 'processing') THEN 1 ELSE 0 END) AS pending_segments,
          COALESCE(SUM(CASE WHEN status = 'completed' AND verified = 1 THEN COALESCE(duration_sec, 0) ELSE 0 END), 0) AS produced_duration_sec,
          COALESCE(SUM(CASE WHEN status = 'completed' AND verified = 1 THEN word_count ELSE 0 END), 0) AS completed_words,
          COALESCE(SUM(word_count), 0) AS total_words,
          COALESCE(SUM(CASE WHEN status = 'completed' AND verified = 1 THEN COALESCE(size_bytes, 0) ELSE 0 END), 0) AS total_segment_bytes
         FROM segments WHERE job_id = ?`
      )
      .get(jobId) as Record<string, unknown> | undefined;
    return {
      totalSegments: Number(row?.total_segments ?? 0),
      completedSegments: Number(row?.completed_segments ?? 0),
      failedSegments: Number(row?.failed_segments ?? 0),
      pendingSegments: Number(row?.pending_segments ?? 0),
      producedDurationSec: Number(row?.produced_duration_sec ?? 0),
      completedWords: Number(row?.completed_words ?? 0),
      totalWords: Number(row?.total_words ?? 0),
      totalSegmentBytes: Number(row?.total_segment_bytes ?? 0),
    };
  },

  getPreviousSegmentContext(
    jobId: string,
    segmentIndex: number
  ): { chapterTitle: string | null; tailText: string; rmsLevel: number | null; textHash: string } | null {
    if (segmentIndex <= 0) return null;
    const row = db
      .prepare(
        `SELECT chapter_title, text_content, rms_level, text_hash
         FROM segments
         WHERE job_id = ? AND segment_index = ?`
      )
      .get(jobId, segmentIndex - 1) as
      | { chapter_title: string | null; text_content: string; rms_level: number | null; text_hash: string }
      | undefined;
    if (!row) return null;
    const text = String(row.text_content || '').trim();
    return {
      chapterTitle: row.chapter_title ? String(row.chapter_title) : null,
      tailText: text.length > 220 ? text.slice(-220) : text,
      rmsLevel: row.rms_level !== null && row.rms_level !== undefined ? Number(row.rms_level) : null,
      textHash: String(row.text_hash || ''),
    };
  },

  listSegmentAudioRefs(
    jobId: string
  ): Array<{
    segmentIndex: number;
    audioPath: string;
    durationSec: number | null;
    textHash: string;
    status: SegmentStatus;
    verified: boolean;
  }> {
    const rows = db
      .prepare(
        `SELECT segment_index, audio_path, duration_sec, text_hash, status, verified
         FROM segments
         WHERE job_id = ?
         ORDER BY segment_index ASC`
      )
      .all(jobId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      segmentIndex: Number(r.segment_index),
      audioPath: r.audio_path ? String(r.audio_path) : '',
      durationSec:
        r.duration_sec !== null && r.duration_sec !== undefined ? Number(r.duration_sec) : null,
      textHash: String(r.text_hash || ''),
      status: r.status as SegmentStatus,
      verified: Boolean(r.verified),
    }));
  },

  listSegmentTimelineRows(
    jobId: string
  ): Array<{
    segmentIndex: number;
    chapterTitle: string | null;
    status: SegmentStatus;
    verified: boolean;
    durationSec: number | null;
    sizeBytes: number | null;
    audioPath: string | null;
  }> {
    const rows = db
      .prepare(
        `SELECT segment_index, chapter_title, status, verified, duration_sec, size_bytes, audio_path
         FROM segments
         WHERE job_id = ?
         ORDER BY segment_index ASC`
      )
      .all(jobId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      segmentIndex: Number(r.segment_index),
      chapterTitle: r.chapter_title ? String(r.chapter_title) : null,
      status: r.status as SegmentStatus,
      verified: Boolean(r.verified),
      durationSec:
        r.duration_sec !== null && r.duration_sec !== undefined ? Number(r.duration_sec) : null,
      sizeBytes:
        r.size_bytes !== null && r.size_bytes !== undefined ? Number(r.size_bytes) : null,
      audioPath: r.audio_path ? String(r.audio_path) : null,
    }));
  },

  getSegmentTimelineRow(
    jobId: string,
    segmentIndex: number
  ): {
    segmentIndex: number;
    chapterTitle: string | null;
    status: SegmentStatus;
    verified: boolean;
    durationSec: number | null;
    sizeBytes: number | null;
    audioPath: string | null;
  } | null {
    const r = db
      .prepare(
        `SELECT segment_index, chapter_title, status, verified, duration_sec, size_bytes, audio_path
         FROM segments
         WHERE job_id = ? AND segment_index = ?
         LIMIT 1`
      )
      .get(jobId, segmentIndex) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      segmentIndex: Number(r.segment_index),
      chapterTitle: r.chapter_title ? String(r.chapter_title) : null,
      status: r.status as SegmentStatus,
      verified: Boolean(r.verified),
      durationSec:
        r.duration_sec !== null && r.duration_sec !== undefined ? Number(r.duration_sec) : null,
      sizeBytes:
        r.size_bytes !== null && r.size_bytes !== undefined ? Number(r.size_bytes) : null,
      audioPath: r.audio_path ? String(r.audio_path) : null,
    };
  },

  updateSegment(
    segmentId: string,
    patch: Partial<{
      status: SegmentStatus;
      attempts: number;
      lastError: string | null;
      lastErrorCode: string | null;
      audioPath: string | null;
      durationSec: number | null;
      sizeBytes: number | null;
      rmsLevel: number | null;
      verified: boolean;
      audioSha256: string | null;
      integrityState: SegmentIntegrityState;
      savedAt: string | null;
    }>
  ): void {
    const existingRow = db.prepare('SELECT * FROM segments WHERE id = ?').get(segmentId) as
      | Record<string, unknown>
      | undefined;
    if (!existingRow) return;
    const existing = mapSegmentRow(existingRow);
    const now = new Date().toISOString();

    db.prepare(`
      UPDATE segments SET
        status = ?,
        attempts = ?,
        last_error = ?,
        last_error_code = ?,
        audio_path = ?,
        duration_sec = ?,
        size_bytes = ?,
        rms_level = ?,
        verified = ?,
        audio_sha256 = ?,
        integrity_state = ?,
        saved_at = ?,
        updated_at = ?
      WHERE id = ?
    `).run(
      patch.status ?? existing.status,
      patch.attempts !== undefined ? patch.attempts : existing.attempts,
      patch.lastError !== undefined ? patch.lastError : existing.lastError,
      patch.lastErrorCode !== undefined ? patch.lastErrorCode : existing.lastErrorCode,
      patch.audioPath !== undefined ? patch.audioPath : existing.audioPath,
      patch.durationSec !== undefined ? patch.durationSec : existing.durationSec,
      patch.sizeBytes !== undefined ? patch.sizeBytes : existing.sizeBytes,
      patch.rmsLevel !== undefined ? patch.rmsLevel : existing.rmsLevel,
      patch.verified !== undefined ? (patch.verified ? 1 : 0) : existing.verified ? 1 : 0,
      patch.audioSha256 !== undefined ? patch.audioSha256 : (existing.audioSha256 ?? null),
      patch.integrityState ?? (existing.integrityState ?? 'pending'),
      patch.savedAt !== undefined ? patch.savedAt : (existing.savedAt ?? null),
      now,
      segmentId
    );
  },

  /**
   * Atomically commits a verified audio fragment and updates the parent job counts & last saved pointer.
   * Ensures SQLite never marks a fragment completed without its checksum, size, duration, and saved timestamp.
   */
  saveSegmentConfirmed(
    jobId: string,
    segmentId: string,
    segmentIndex: number,
    data: {
      attempts: number;
      audioPath: string;
      durationSec: number;
      sizeBytes: number;
      rmsLevel: number;
      audioSha256: string;
      savedAt?: string;
    }
  ): void {
    const now = data.savedAt || new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`
        UPDATE segments SET
          status = 'completed',
          attempts = ?,
          last_error = NULL,
          last_error_code = NULL,
          audio_path = ?,
          duration_sec = ?,
          size_bytes = ?,
          rms_level = ?,
          verified = 1,
          audio_sha256 = ?,
          integrity_state = 'verified',
          saved_at = ?,
          updated_at = ?
        WHERE id = ? AND job_id = ?
      `).run(
        data.attempts,
        data.audioPath,
        data.durationSec,
        data.sizeBytes,
        data.rmsLevel,
        data.audioSha256,
        now,
        now,
        segmentId,
        jobId
      );

      const counts = db
        .prepare(
          `SELECT
            SUM(CASE WHEN status = 'completed' AND verified = 1 THEN 1 ELSE 0 END) AS completed_count,
            SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_count
           FROM segments WHERE job_id = ?`
        )
        .get(jobId) as { completed_count: number | null; failed_count: number | null };

      db.prepare(`
        UPDATE jobs SET
          completed_segments = ?,
          failed_segments = ?,
          last_saved_segment_index = ?,
          last_checkpoint_at = ?,
          updated_at = ?
        WHERE id = ?
      `).run(
        Number(counts?.completed_count ?? 0),
        Number(counts?.failed_count ?? 0),
        segmentIndex,
        now,
        now,
        jobId
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  },

  acquireJobLease(jobId: string, ownerId: string, leaseDurationMs = 45_000): boolean {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const expiresIso = new Date(now + Math.max(5_000, leaseDurationMs)).toISOString();
    const res = db
      .prepare(`
        UPDATE jobs SET
          lock_owner = ?,
          lock_expires_at = ?,
          last_heartbeat_at = ?,
          updated_at = ?
        WHERE id = ?
          AND (lock_owner IS NULL OR lock_owner = ? OR lock_expires_at IS NULL OR lock_expires_at < ?)
      `)
      .run(ownerId, expiresIso, nowIso, nowIso, jobId, ownerId, nowIso);
    return Number(res.changes ?? 0) > 0;
  },

  renewJobLease(jobId: string, ownerId: string, leaseDurationMs = 45_000): boolean {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const expiresIso = new Date(now + Math.max(5_000, leaseDurationMs)).toISOString();
    const res = db
      .prepare(`
        UPDATE jobs SET
          lock_expires_at = ?,
          last_heartbeat_at = ?
        WHERE id = ? AND lock_owner = ?
      `)
      .run(expiresIso, nowIso, jobId, ownerId);
    return Number(res.changes ?? 0) > 0;
  },

  releaseJobLease(jobId: string, ownerId: string): void {
    const nowIso = new Date().toISOString();
    db.prepare(`
      UPDATE jobs SET
        lock_owner = NULL,
        lock_expires_at = NULL,
        updated_at = ?
      WHERE id = ? AND lock_owner = ?
    `).run(nowIso, jobId, ownerId);
  },

  updateJobCheckpointMeta(
    jobId: string,
    checkpointAt: string,
    lastSavedSegmentIndex: number | null
  ): void {
    db.prepare(`
      UPDATE jobs SET
        last_checkpoint_at = ?,
        last_saved_segment_index = COALESCE(?, last_saved_segment_index),
        updated_at = ?
      WHERE id = ?
    `).run(checkpointAt, lastSavedSegmentIndex, checkpointAt, jobId);
  },

  markSegmentOffloaded(jobId: string, segmentIndex: number): boolean {
    const res = db
      .prepare(
        `UPDATE segments SET offloaded_to_device = 1, updated_at = ?
         WHERE job_id = ? AND segment_index = ?`
      )
      .run(new Date().toISOString(), jobId, segmentIndex);
    return Number(res.changes ?? 0) > 0;
  },

  resetStuckSegments(jobId: string): number {
    const res = db
      .prepare(
        `UPDATE segments SET status = 'pending', updated_at = ?
         WHERE job_id = ? AND status = 'processing'`
      )
      .run(new Date().toISOString(), jobId);
    return Number(res.changes ?? 0);
  },

  resetFailedSegmentsToPending(jobId: string): number {
    const res = db
      .prepare(
        `UPDATE segments SET status = 'pending', last_error = NULL, last_error_code = NULL, updated_at = ?
         WHERE job_id = ? AND status = 'failed'`
      )
      .run(new Date().toISOString(), jobId);
    return Number(res.changes ?? 0);
  },

  addJobEvent(
    jobId: string,
    level: 'info' | 'warn' | 'error' | 'success',
    eventType: string,
    message: string
  ): JobEventRecord {
    const now = new Date().toISOString();
    const jobExists = db.prepare('SELECT 1 FROM jobs WHERE id = ?').get(jobId);
    if (!jobExists) {
      return {
        id: -1,
        jobId,
        level,
        eventType,
        message,
        createdAt: now,
      };
    }
    const res = db
      .prepare(
        'INSERT INTO job_events (job_id, level, event_type, message, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(jobId, level, eventType, message, now);
    return {
      id: Number(res.lastInsertRowid),
      jobId,
      level,
      eventType,
      message,
      createdAt: now,
    };
  },

  listJobEvents(jobId: string, limit = 80): JobEventRecord[] {
    const rows = db
      .prepare('SELECT * FROM job_events WHERE job_id = ? ORDER BY id DESC LIMIT ?')
      .all(jobId, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      jobId: String(r.job_id),
      level: r.level as JobEventRecord['level'],
      eventType: String(r.event_type),
      message: String(r.message),
      createdAt: String(r.created_at),
    }));
  },

  setProviderFallbackAuthorization(providerId: string, authorized: boolean): void {
    db.prepare(`
      INSERT INTO provider_preferences (provider_id, authorized_fallback, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(provider_id) DO UPDATE SET
        authorized_fallback = excluded.authorized_fallback,
        updated_at = excluded.updated_at
    `).run(providerId, authorized ? 1 : 0, new Date().toISOString());
  },

  listAuthorizedFallbackProviders(): string[] {
    const rows = db
      .prepare(
        'SELECT provider_id FROM provider_preferences WHERE authorized_fallback = 1'
      )
      .all() as Array<{ provider_id: string }>;
    return rows.map((r) => String(r.provider_id));
  },

  setProviderCooldown(
    providerId: string,
    exhaustedUntilIso: string | null,
    reason?: string | null,
    scope?: QuotaLimitScope | null
  ): void {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO provider_preferences (
        provider_id, authorized_fallback, exhausted_until, exhausted_reason, exhausted_scope, updated_at
      ) VALUES (?, 0, ?, ?, ?, ?)
      ON CONFLICT(provider_id) DO UPDATE SET
        exhausted_until = excluded.exhausted_until,
        exhausted_reason = excluded.exhausted_reason,
        exhausted_scope = excluded.exhausted_scope,
        updated_at = excluded.updated_at
    `).run(providerId, exhaustedUntilIso, reason ?? null, scope ?? null, now);
  },

  clearProviderCooldown(providerId: string): void {
    const now = new Date().toISOString();
    db.prepare(`
      UPDATE provider_preferences
      SET exhausted_until = NULL, exhausted_reason = NULL, exhausted_scope = NULL, updated_at = ?
      WHERE provider_id = ?
    `).run(now, providerId);
  },

  getProviderStates(): Record<
    string,
    {
      authorizedFallback: boolean;
      exhaustedUntil: string | null;
      exhaustedReason: string | null;
      exhaustedScope: QuotaLimitScope | null;
    }
  > {
    const rows = db.prepare('SELECT * FROM provider_preferences').all() as Array<
      Record<string, unknown>
    >;
    const now = Date.now();
    const out: Record<
      string,
      {
        authorizedFallback: boolean;
        exhaustedUntil: string | null;
        exhaustedReason: string | null;
        exhaustedScope: QuotaLimitScope | null;
      }
    > = {};

    for (const row of rows) {
      const id = String(row.provider_id);
      const rawUntil = row.exhausted_until ? String(row.exhausted_until) : null;
      const untilMs = rawUntil ? Date.parse(rawUntil) : 0;
      const activeCooldown = rawUntil && Number.isFinite(untilMs) && untilMs > now;
      if (rawUntil && !activeCooldown) {
        this.clearProviderCooldown(id);
      }
      out[id] = {
        authorizedFallback: Boolean(row.authorized_fallback),
        exhaustedUntil: activeCooldown ? rawUntil : null,
        exhaustedReason: activeCooldown && row.exhausted_reason ? String(row.exhausted_reason) : null,
        exhaustedScope:
          activeCooldown && row.exhausted_scope
            ? (String(row.exhausted_scope) as QuotaLimitScope)
            : null,
      };
    }

    return out;
  },

  getProviderManagerConfig(
    defaultPrimary = 'piper-local-tts',
    defaultAlternative: string | null = 'gemini-flash-lite-tts'
  ): ProviderManagerConfig {
    const row = db
      .prepare('SELECT * FROM provider_manager_config WHERE id = ?')
      .get('default') as Record<string, unknown> | undefined;

    if (!row) {
      return {
        primaryProviderId: defaultPrimary,
        alternativeProviderId: defaultAlternative,
        localEngineId: 'piper-local-tts',
        allowVoiceChangeWhenEmpty: true,
        updatedAt: new Date().toISOString(),
      };
    }

    return {
      primaryProviderId: String(row.primary_provider_id),
      alternativeProviderId: row.alternative_provider_id
        ? String(row.alternative_provider_id)
        : null,
      localEngineId: 'piper-local-tts',
      allowVoiceChangeWhenEmpty: Boolean(row.allow_voice_change_when_empty),
      updatedAt: String(row.updated_at),
    };
  },

  saveProviderManagerConfig(patch: {
    primaryProviderId: string;
    alternativeProviderId: string | null;
    allowVoiceChangeWhenEmpty?: boolean;
  }): ProviderManagerConfig {
    const now = new Date().toISOString();
    const allowEmpty =
      patch.allowVoiceChangeWhenEmpty !== undefined ? (patch.allowVoiceChangeWhenEmpty ? 1 : 0) : 1;

    db.prepare(`
      INSERT INTO provider_manager_config (
        id, primary_provider_id, alternative_provider_id, allow_voice_change_when_empty, updated_at
      ) VALUES ('default', ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        primary_provider_id = excluded.primary_provider_id,
        alternative_provider_id = excluded.alternative_provider_id,
        allow_voice_change_when_empty = excluded.allow_voice_change_when_empty,
        updated_at = excluded.updated_at
    `).run(patch.primaryProviderId, patch.alternativeProviderId, allowEmpty, now);

    return this.getProviderManagerConfig();
  },

  listJobCharacters(jobId: string): Array<{
    id: string;
    jobId: string;
    name: string;
    role: string;
    voiceId: string;
    voiceName: string;
    description: string;
  }> {
    const rows = db
      .prepare('SELECT * FROM job_characters WHERE job_id = ? ORDER BY name ASC')
      .all(jobId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      jobId: String(r.job_id),
      name: String(r.name),
      role: String(r.role),
      voiceId: String(r.voice_id),
      voiceName: String(r.voice_name),
      description: r.description ? String(r.description) : '',
    }));
  },

  saveJobCharacter(char: {
    id?: string;
    jobId: string;
    name: string;
    role: string;
    voiceId: string;
    voiceName: string;
    description?: string;
  }): boolean {
    const jobExists = db.prepare('SELECT 1 FROM jobs WHERE id = ?').get(char.jobId);
    if (!jobExists) return false;
    const id = char.id || `char_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    db.prepare(`
      INSERT INTO job_characters (id, job_id, name, role, voice_id, voice_name, description)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        role = excluded.role,
        voice_id = excluded.voice_id,
        voice_name = excluded.voice_name,
        description = excluded.description
    `).run(
      id,
      char.jobId,
      char.name,
      char.role,
      char.voiceId,
      char.voiceName,
      char.description || ''
    );
    return true;
  },

  deleteJobCharacter(charId: string): void {
    db.prepare('DELETE FROM job_characters WHERE id = ?').run(charId);
  },

  listJobBookmarks(jobId: string): Array<{
    id: number;
    jobId: string;
    positionSec: number;
    note: string;
    createdAt: string;
  }> {
    const rows = db
      .prepare('SELECT * FROM job_bookmarks WHERE job_id = ? ORDER BY position_sec ASC')
      .all(jobId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      jobId: String(r.job_id),
      positionSec: Number(r.position_sec),
      note: r.note ? String(r.note) : '',
      createdAt: String(r.created_at),
    }));
  },

  addJobBookmark(jobId: string, positionSec: number, note?: string): boolean {
    const jobExists = db.prepare('SELECT 1 FROM jobs WHERE id = ?').get(jobId);
    if (!jobExists) return false;
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO job_bookmarks (job_id, position_sec, note, created_at) VALUES (?, ?, ?, ?)'
    ).run(jobId, positionSec, note || '', now);
    return true;
  },

  deleteJobBookmark(bookmarkId: number): void {
    db.prepare('DELETE FROM job_bookmarks WHERE id = ?').run(bookmarkId);
  },

  listSeries(): Array<{ id: string; name: string; description: string }> {
    const rows = db.prepare('SELECT * FROM book_series ORDER BY name ASC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: r.description ? String(r.description) : '',
    }));
  },

  saveSeries(series: { id: string; name: string; description?: string }): void {
    db.prepare(`
      INSERT INTO book_series (id, name, description)
      VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description
    `).run(series.id, series.name, series.description || '');
  },

  updateBookMetadata(
    bookId: string,
    patch: { seriesId?: string | null; isFavorite?: boolean }
  ): BookRecord | null {
    const existing = this.getBook(bookId);
    if (!existing) return null;
    const nextSeriesId = patch.seriesId !== undefined ? patch.seriesId : existing.seriesId ?? null;
    const nextFav = patch.isFavorite !== undefined ? patch.isFavorite : Boolean(existing.isFavorite);
    db.prepare('UPDATE books SET series_id = ?, is_favorite = ? WHERE id = ?').run(
      nextSeriesId,
      nextFav ? 1 : 0,
      bookId
    );
    return this.getBook(bookId);
  },

  updateJobLovecraftConfig(
    jobId: string,
    config: LovecraftConfig,
    narrationStyle?: string
  ): JobRecord | null {
    const existing = this.getJob(jobId);
    if (!existing) return null;
    const now = new Date().toISOString();
    const payload: LovecraftConfig = {
      ...config,
      updatedAt: now,
    };
    db.prepare(
      'UPDATE jobs SET lovecraft_config_json = ?, narration_style = ?, updated_at = ? WHERE id = ?'
    ).run(
      JSON.stringify(payload),
      narrationStyle !== undefined ? narrationStyle : existing.narrationStyle,
      now,
      jobId
    );
    return this.getJob(jobId);
  },

  getDatabasePath(): string {
    return DB_PATH;
  },

  getSqliteIntegrityStatus(): string {
    try {
      const row = db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
      return row?.quick_check === 'ok' ? 'OK (PRAGMA quick_check)' : String(row?.quick_check || 'unknown');
    } catch (err) {
      return `Erro: ${(err as Error).message}`;
    }
  },

  getSystemStorageStats(): { path: string; freeBytes: number; totalBytes: number } {
    try {
      const stats = fs.statfsSync(DATA_ROOT);
      const bsize = Number(stats.bsize || 4096);
      const bavail = Number(stats.bavail || 0);
      const blocks = Number(stats.blocks || 0);
      return {
        path: DATA_ROOT,
        freeBytes: bavail * bsize,
        totalBytes: blocks * bsize,
      };
    } catch {
      return {
        path: DATA_ROOT,
        freeBytes: 0,
        totalBytes: 0,
      };
    }
  },

  getRecentErrorEvents(limit = 15): JobEventRecord[] {
    const rows = db
      .prepare(
        "SELECT * FROM job_events WHERE level IN ('error', 'warn') ORDER BY id DESC LIMIT ?"
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      jobId: String(r.job_id),
      level: r.level as JobEventRecord['level'],
      eventType: String(r.event_type),
      message: String(r.message),
      createdAt: String(r.created_at),
    }));
  },

  insertVideoCover(cover: VideoCoverRecord): VideoCoverRecord {
    db.prepare(`
      INSERT INTO video_covers (
        id, original_filename, mime_type, file_path, size_bytes, width, height, sha256, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      cover.id,
      cover.originalFilename,
      cover.mimeType,
      cover.filePath,
      cover.sizeBytes,
      cover.width,
      cover.height,
      cover.sha256,
      cover.createdAt
    );
    return cover;
  },

  listVideoCovers(): VideoCoverRecord[] {
    const rows = db
      .prepare('SELECT * FROM video_covers ORDER BY created_at DESC')
      .all() as Record<string, unknown>[];
    return rows.map(mapVideoCoverRow);
  },

  getVideoCover(id: string): VideoCoverRecord | null {
    const row = db
      .prepare('SELECT * FROM video_covers WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapVideoCoverRow(row) : null;
  },

  deleteVideoCover(id: string): void {
    const existing = this.getVideoCover(id);
    db.prepare('DELETE FROM video_covers WHERE id = ?').run(id);
    if (existing?.filePath && fs.existsSync(existing.filePath)) {
      try {
        fs.unlinkSync(existing.filePath);
      } catch {
        // ignore cleanup error
      }
    }
  },

  insertVideoJob(video: VideoJobRecord): VideoJobRecord {
    const safeJobId =
      video.jobId && db.prepare('SELECT 1 FROM jobs WHERE id = ?').get(video.jobId)
        ? video.jobId
        : null;
    const safeCoverId =
      video.coverId && db.prepare('SELECT 1 FROM video_covers WHERE id = ?').get(video.coverId)
        ? video.coverId
        : null;

    db.prepare(`
      INSERT INTO video_jobs (
        id, job_id, book_id, title, author, narrator, collection_name,
        source_mp3_path, source_duration_sec, cover_id, cover_path,
        aspect_ratio, resolution, width, height, framing_mode,
        visual_style, subtitles_enabled, subtitle_path, genre, chunks_completed, chunks_total,
        overlay_json,
        status, progress_percent, encoded_time_sec, error_code, error_message,
        output_mp4_path, output_size_bytes, output_duration_sec, output_verified,
        video_codec, audio_codec, pixel_format, created_at, updated_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      video.id,
      safeJobId,
      video.bookId,
      video.title,
      video.author,
      video.narrator,
      video.collectionName,
      video.sourceMp3Path,
      video.sourceDurationSec,
      safeCoverId,
      video.coverPath,
      video.aspectRatio,
      video.resolution,
      video.width,
      video.height,
      video.framingMode,
      video.visualStyle ?? 'static_cover',
      video.subtitlesEnabled ? 1 : 0,
      video.subtitlePath ?? null,
      video.genre ?? null,
      video.chunksCompleted ?? 0,
      video.chunksTotal ?? 0,
      JSON.stringify(video.overlayOptions),
      video.status,
      video.progressPercent,
      video.encodedTimeSec,
      video.errorCode,
      video.errorMessage,
      video.outputMp4Path,
      video.outputSizeBytes,
      video.outputDurationSec,
      video.outputVerified ? 1 : 0,
      video.videoCodec,
      video.audioCodec,
      video.pixelFormat,
      video.createdAt,
      video.updatedAt,
      video.completedAt
    );
    return {
      ...video,
      jobId: safeJobId,
      coverId: safeCoverId,
    };
  },

  listVideoJobs(): VideoJobRecord[] {
    const rows = db
      .prepare('SELECT * FROM video_jobs ORDER BY created_at DESC')
      .all() as Record<string, unknown>[];
    return rows.map(mapVideoJobRow);
  },

  getVideoJob(id: string): VideoJobRecord | null {
    const row = db
      .prepare('SELECT * FROM video_jobs WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapVideoJobRow(row) : null;
  },

  updateVideoJob(
    id: string,
    patch: Partial<
      Pick<
        VideoJobRecord,
        | 'sourceDurationSec'
        | 'status'
        | 'progressPercent'
        | 'encodedTimeSec'
        | 'errorCode'
        | 'errorMessage'
        | 'outputMp4Path'
        | 'outputSizeBytes'
        | 'outputDurationSec'
        | 'outputVerified'
        | 'videoCodec'
        | 'audioCodec'
        | 'pixelFormat'
        | 'subtitlePath'
        | 'chunksCompleted'
        | 'chunksTotal'
        | 'completedAt'
      >
    >
  ): VideoJobRecord | null {
    const existing = this.getVideoJob(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    db.prepare(`
      UPDATE video_jobs SET
        source_duration_sec = ?,
        status = ?,
        progress_percent = ?,
        encoded_time_sec = ?,
        error_code = ?,
        error_message = ?,
        output_mp4_path = ?,
        output_size_bytes = ?,
        output_duration_sec = ?,
        output_verified = ?,
        video_codec = ?,
        audio_codec = ?,
        pixel_format = ?,
        subtitle_path = ?,
        chunks_completed = ?,
        chunks_total = ?,
        updated_at = ?,
        completed_at = ?
      WHERE id = ?
    `).run(
      patch.sourceDurationSec !== undefined ? patch.sourceDurationSec : existing.sourceDurationSec,
      patch.status ?? existing.status,
      patch.progressPercent !== undefined ? patch.progressPercent : existing.progressPercent,
      patch.encodedTimeSec !== undefined ? patch.encodedTimeSec : existing.encodedTimeSec,
      patch.errorCode !== undefined ? patch.errorCode : existing.errorCode,
      patch.errorMessage !== undefined ? patch.errorMessage : existing.errorMessage,
      patch.outputMp4Path !== undefined ? patch.outputMp4Path : existing.outputMp4Path,
      patch.outputSizeBytes !== undefined ? patch.outputSizeBytes : existing.outputSizeBytes,
      patch.outputDurationSec !== undefined ? patch.outputDurationSec : existing.outputDurationSec,
      patch.outputVerified !== undefined
        ? patch.outputVerified
          ? 1
          : 0
        : existing.outputVerified
          ? 1
          : 0,
      patch.videoCodec !== undefined ? patch.videoCodec : existing.videoCodec,
      patch.audioCodec !== undefined ? patch.audioCodec : existing.audioCodec,
      patch.pixelFormat !== undefined ? patch.pixelFormat : existing.pixelFormat,
      patch.subtitlePath !== undefined ? patch.subtitlePath : existing.subtitlePath,
      patch.chunksCompleted !== undefined ? patch.chunksCompleted : existing.chunksCompleted,
      patch.chunksTotal !== undefined ? patch.chunksTotal : existing.chunksTotal,
      now,
      patch.completedAt !== undefined ? patch.completedAt : existing.completedAt,
      id
    );
    return this.getVideoJob(id);
  },

  deleteVideoJob(id: string): void {
    db.prepare('DELETE FROM video_jobs WHERE id = ?').run(id);
    const dir = path.join(VIDEOS_DIR, id);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },

  getBookDirectionPlan(bookId: string): NarrativeDirectionPlan | null {
    const meta = db
      .prepare('SELECT updated_at FROM narrative_plans WHERE book_id = ?')
      .get(bookId) as { updated_at?: string } | undefined;
    if (!meta) {
      directionPlanCache.delete(bookId);
      return null;
    }
    const dbUpdatedAt = String(meta.updated_at || '');
    const cached = directionPlanCache.get(bookId);
    if (cached && cached.updatedAt === dbUpdatedAt) {
      return cached.plan;
    }

    const row = db
      .prepare('SELECT * FROM narrative_plans WHERE book_id = ?')
      .get(bookId) as Record<string, unknown> | undefined;
    if (!row) return null;
    try {
      const plan = JSON.parse(String(row.plan_json)) as NarrativeDirectionPlan;
      if (row.memory_json) {
        plan.memory = JSON.parse(String(row.memory_json)) as NarrativeMemory;
      }
      if (row.settings_json) {
        plan.settings = JSON.parse(String(row.settings_json)) as NarrativeDirectionSettings;
      }
      plan.acceptedAll = Boolean(row.accepted_all);
      plan.updatedAt = String(row.updated_at);

      if (directionPlanCache.size >= 8) {
        const oldestKey = directionPlanCache.keys().next().value;
        if (oldestKey) directionPlanCache.delete(oldestKey);
      }
      directionPlanCache.set(bookId, { updatedAt: plan.updatedAt, plan });
      return plan;
    } catch {
      return null;
    }
  },

  saveBookDirectionPlan(plan: NarrativeDirectionPlan): NarrativeDirectionPlan {
    const now = new Date().toISOString();
    const updated: NarrativeDirectionPlan = {
      ...plan,
      updatedAt: now,
    };
    const bookExists = db.prepare('SELECT 1 FROM books WHERE id = ?').get(updated.bookId);
    if (!bookExists) {
      return updated;
    }
    db.prepare(`
      INSERT INTO narrative_plans (
        id, book_id, text_hash, source_mode, accepted_all,
        settings_json, plan_json, memory_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(book_id) DO UPDATE SET
        text_hash = excluded.text_hash,
        source_mode = excluded.source_mode,
        accepted_all = excluded.accepted_all,
        settings_json = excluded.settings_json,
        plan_json = excluded.plan_json,
        memory_json = excluded.memory_json,
        updated_at = excluded.updated_at
    `).run(
      updated.id,
      updated.bookId,
      updated.textHash,
      updated.sourceMode,
      updated.acceptedAll ? 1 : 0,
      JSON.stringify(updated.settings),
      JSON.stringify(updated),
      JSON.stringify(updated.memory),
      updated.createdAt || now,
      now
    );

    if (directionPlanCache.size >= 8) {
      const oldestKey = directionPlanCache.keys().next().value;
      if (oldestKey) directionPlanCache.delete(oldestKey);
    }
    directionPlanCache.set(updated.bookId, { updatedAt: now, plan: updated });
    return updated;
  },

  updateBookDirectionMemory(bookId: string, memory: NarrativeMemory): void {
    const now = new Date().toISOString();
    const nextMemory: NarrativeMemory = { ...memory, updatedAt: now };
    const result = db
      .prepare('UPDATE narrative_plans SET memory_json = ?, updated_at = ? WHERE book_id = ?')
      .run(JSON.stringify(nextMemory), now, bookId);
    if ((result.changes ?? 0) > 0) {
      const cached = directionPlanCache.get(bookId);
      if (cached) {
        cached.plan.memory = nextMemory;
        cached.plan.updatedAt = now;
        cached.updatedAt = now;
      }
    }
  },

  listBookPronunciations(bookId: string): PronunciationEntry[] {
    const rows = db
      .prepare('SELECT * FROM book_pronunciations WHERE book_id = ? ORDER BY term ASC')
      .all(bookId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      bookId: String(r.book_id),
      term: String(r.term),
      phoneticHint: String(r.phonetic_hint),
      category: String(r.category || 'nome_proprio') as PronunciationEntry['category'],
      notes: String(r.notes || ''),
      caseSensitive: Boolean(r.case_sensitive),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  },

  upsertBookPronunciation(entry: Omit<PronunciationEntry, 'createdAt' | 'updatedAt'>): PronunciationEntry {
    const now = new Date().toISOString();
    const bookExists = db.prepare('SELECT 1 FROM books WHERE id = ?').get(entry.bookId);
    if (!bookExists) {
      return {
        ...entry,
        createdAt: now,
        updatedAt: now,
      };
    }
    db.prepare(`
      INSERT INTO book_pronunciations (
        id, book_id, term, phonetic_hint, category, notes, case_sensitive, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(book_id, term) DO UPDATE SET
        phonetic_hint = excluded.phonetic_hint,
        category = excluded.category,
        notes = excluded.notes,
        case_sensitive = excluded.case_sensitive,
        updated_at = excluded.updated_at
    `).run(
      entry.id,
      entry.bookId,
      entry.term,
      entry.phoneticHint,
      entry.category,
      entry.notes,
      entry.caseSensitive ? 1 : 0,
      now,
      now
    );
    const saved = this.listBookPronunciations(entry.bookId).find((p) => p.term === entry.term);
    return (
      saved ?? {
        ...entry,
        createdAt: now,
        updatedAt: now,
      }
    );
  },

  deleteBookPronunciation(bookId: string, entryId: string): void {
    db.prepare('DELETE FROM book_pronunciations WHERE book_id = ? AND id = ?').run(bookId, entryId);
  },

  saveJobNaturalnessReport(jobId: string, report: NaturalnessReport): void {
    const jobExists = db.prepare('SELECT 1 FROM jobs WHERE id = ?').get(jobId);
    if (!jobExists) return;
    db.prepare(`
      INSERT INTO job_naturalness_reports (job_id, report_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET
        report_json = excluded.report_json,
        updated_at = excluded.updated_at
    `).run(jobId, JSON.stringify(report), new Date().toISOString());
  },

  getJobNaturalnessReport(jobId: string): NaturalnessReport | null {
    const row = db
      .prepare('SELECT report_json FROM job_naturalness_reports WHERE job_id = ?')
      .get(jobId) as { report_json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.report_json) as NaturalnessReport;
    } catch {
      return null;
    }
  },

  listDirectionPresets(): DirectionPresetRecord[] {
    const rows = db
      .prepare('SELECT * FROM direction_presets ORDER BY updated_at DESC')
      .all() as Record<string, unknown>[];
    const out: DirectionPresetRecord[] = [];
    for (const r of rows) {
      try {
        out.push({
          id: String(r.id),
          name: String(r.name),
          description: String(r.description || ''),
          settings: JSON.parse(String(r.settings_json)) as NarrativeDirectionSettings,
          createdAt: String(r.created_at),
          updatedAt: String(r.updated_at),
        });
      } catch {
        // skip corrupted row
      }
    }
    return out;
  },

  saveDirectionPreset(
    preset: Omit<DirectionPresetRecord, 'createdAt' | 'updatedAt'>
  ): DirectionPresetRecord {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO direction_presets (id, name, description, settings_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        description = excluded.description,
        settings_json = excluded.settings_json,
        updated_at = excluded.updated_at
    `).run(
      preset.id,
      preset.name,
      preset.description,
      JSON.stringify(preset.settings),
      now,
      now
    );
    const saved = this.listDirectionPresets().find((p) => p.name === preset.name);
    return (
      saved ?? {
        ...preset,
        createdAt: now,
        updatedAt: now,
      }
    );
  },

  deleteDirectionPreset(presetId: string): void {
    db.prepare('DELETE FROM direction_presets WHERE id = ?').run(presetId);
  },

  getPiperStudioConfig(): PiperStudioConfig {
    const row = db
      .prepare('SELECT config_json, updated_at FROM piper_studio_config WHERE id = ?')
      .get('default') as { config_json: string; updated_at: string } | undefined;
    if (!row) {
      return {
        ...DEFAULT_PIPER_STUDIO_CONFIG,
        advancedParams: { ...DEFAULT_PIPER_STUDIO_CONFIG.advancedParams },
        updatedAt: new Date().toISOString(),
      };
    }
    try {
      const parsed = JSON.parse(row.config_json) as Partial<PiperStudioConfig>;
      return {
        ...DEFAULT_PIPER_STUDIO_CONFIG,
        ...parsed,
        id: 'default',
        advancedParams: {
          ...DEFAULT_PIPER_STUDIO_CONFIG.advancedParams,
          ...(parsed.advancedParams ?? {}),
        },
        updatedAt: parsed.updatedAt || row.updated_at,
      };
    } catch {
      return {
        ...DEFAULT_PIPER_STUDIO_CONFIG,
        advancedParams: { ...DEFAULT_PIPER_STUDIO_CONFIG.advancedParams },
        updatedAt: new Date().toISOString(),
      };
    }
  },

  savePiperStudioConfig(patch: Partial<PiperStudioConfig>): PiperStudioConfig {
    const current = this.getPiperStudioConfig();
    const now = new Date().toISOString();
    const merged: PiperStudioConfig = {
      ...current,
      ...patch,
      id: 'default',
      emotionalProfileId:
        typeof patch.emotionalProfileId === 'string' && patch.emotionalProfileId.trim()
          ? patch.emotionalProfileId.trim()
          : current.emotionalProfileId || 'auto',
      speed:
        typeof patch.speed === 'number'
          ? Math.max(0.75, Math.min(1.25, patch.speed))
          : current.speed,
      pauseIntensity:
        typeof patch.pauseIntensity === 'number'
          ? Math.max(0.45, Math.min(1.8, patch.pauseIntensity))
          : current.pauseIntensity,
      naturalness:
        typeof patch.naturalness === 'number'
          ? Math.max(0.0, Math.min(1.0, patch.naturalness))
          : current.naturalness,
      advancedParams: {
        ...current.advancedParams,
        ...(patch.advancedParams ?? {}),
      },
      updatedAt: now,
    };

    db.prepare(`
      INSERT INTO piper_studio_config (id, config_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        config_json = excluded.config_json,
        updated_at = excluded.updated_at
    `).run('default', JSON.stringify(merged), now);

    return merged;
  },

  resetPiperStudioConfig(): PiperStudioConfig {
    const now = new Date().toISOString();
    const fresh: PiperStudioConfig = {
      ...DEFAULT_PIPER_STUDIO_CONFIG,
      advancedParams: { ...DEFAULT_PIPER_STUDIO_CONFIG.advancedParams },
      updatedAt: now,
    };
    db.prepare(`
      INSERT INTO piper_studio_config (id, config_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        config_json = excluded.config_json,
        updated_at = excluded.updated_at
    `).run('default', JSON.stringify(fresh), now);
    return fresh;
  },

  savePiperVoiceCalibration(result: PiperVoiceCalibrationResult): PiperVoiceCalibrationResult {
    const now = new Date().toISOString();
    // Store without heavy base64 inside SQLite list view unless previewed; strip audioBase64 to keep DB lean
    const slim: PiperVoiceCalibrationResult = {
      ...result,
      candidates: result.candidates.map(({ audioBase64: _drop, ...rest }) => rest),
    };
    db.prepare(`
      INSERT INTO piper_voice_calibrations (voice_id, result_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(voice_id) DO UPDATE SET
        result_json = excluded.result_json,
        updated_at = excluded.updated_at
    `).run(result.voiceId, JSON.stringify(slim), now);
    return result;
  },

  getPiperVoiceCalibration(voiceId: string): PiperVoiceCalibrationResult | null {
    const row = db
      .prepare('SELECT result_json FROM piper_voice_calibrations WHERE voice_id = ?')
      .get(voiceId) as { result_json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.result_json) as PiperVoiceCalibrationResult;
    } catch {
      return null;
    }
  },

  listPiperVoiceCalibrations(): PiperVoiceCalibrationResult[] {
    const rows = db
      .prepare('SELECT result_json FROM piper_voice_calibrations ORDER BY updated_at DESC')
      .all() as Array<{ result_json: string }>;
    const out: PiperVoiceCalibrationResult[] = [];
    for (const r of rows) {
      try {
        out.push(JSON.parse(r.result_json) as PiperVoiceCalibrationResult);
      } catch {
        // skip
      }
    }
    return out;
  },

  selectPiperCalibrationCandidate(
    voiceId: string,
    candidateId: string
  ): PiperVoiceCalibrationResult | null {
    const cal = this.getPiperVoiceCalibration(voiceId);
    if (!cal) return null;
    const chosen = cal.candidates.find((c) => c.candidateId === candidateId);
    if (!chosen) return null;

    const updated: PiperVoiceCalibrationResult = {
      ...cal,
      selectedCandidateId: chosen.candidateId,
      selectedParams: {
        lengthScale: chosen.lengthScale,
        noiseScale: chosen.noiseScale,
        noiseW: chosen.noiseW,
        sentenceSilence: chosen.sentenceSilence,
      },
      recommendationNote: `Selecionado pelo usuário: ${chosen.label} (${chosen.stabilityScore}/100, ${chosen.wordsPerMinute} ppm).`,
    };
    this.savePiperVoiceCalibration(updated);

    const studio = this.getPiperStudioConfig();
    if (studio.defaultVoiceId === voiceId) {
      this.savePiperStudioConfig({
        advancedParams: {
          ...studio.advancedParams,
          lengthScaleOffset: Number((chosen.lengthScale - 1.0).toFixed(3)),
          noiseScale: chosen.noiseScale,
          noiseW: chosen.noiseW,
          sentenceSilenceSec: chosen.sentenceSilence,
        },
      });
    }
    return updated;
  },

  getSoundtrackStudioConfig(): SoundtrackStudioConfig {
    const row = db
      .prepare('SELECT config_json, updated_at FROM soundtrack_studio_config WHERE id = ?')
      .get('default') as { config_json: string; updated_at: string } | undefined;
    if (!row) {
      return {
        ...DEFAULT_SOUNDTRACK_STUDIO_CONFIG,
        updatedAt: new Date().toISOString(),
      };
    }
    try {
      const parsed = JSON.parse(row.config_json) as Partial<SoundtrackStudioConfig>;
      const isLegacyQuietDefault =
        !parsed.intensityPreset &&
        parsed.musicVolumeDb === -11 &&
        parsed.duckingIntensity === 0.78;
      return {
        ...DEFAULT_SOUNDTRACK_STUDIO_CONFIG,
        ...parsed,
        intensityPreset: parsed.intensityPreset ?? 'equilibrada',
        musicVolumeDb: isLegacyQuietDefault
          ? DEFAULT_SOUNDTRACK_STUDIO_CONFIG.musicVolumeDb
          : (parsed.musicVolumeDb ?? DEFAULT_SOUNDTRACK_STUDIO_CONFIG.musicVolumeDb),
        duckingIntensity: isLegacyQuietDefault
          ? DEFAULT_SOUNDTRACK_STUDIO_CONFIG.duckingIntensity
          : (parsed.duckingIntensity ?? DEFAULT_SOUNDTRACK_STUDIO_CONFIG.duckingIntensity),
        id: 'default',
        updatedAt: parsed.updatedAt || row.updated_at,
      };
    } catch {
      return {
        ...DEFAULT_SOUNDTRACK_STUDIO_CONFIG,
        updatedAt: new Date().toISOString(),
      };
    }
  },

  saveSoundtrackStudioConfig(
    patch: Partial<SoundtrackStudioConfig>
  ): SoundtrackStudioConfig {
    const current = this.getSoundtrackStudioConfig();
    const now = new Date().toISOString();
    const clampNum = (v: number | undefined, fallback: number, min: number, max: number) =>
      typeof v === 'number' && Number.isFinite(v)
        ? Math.max(min, Math.min(max, v))
        : fallback;

    const merged: SoundtrackStudioConfig = {
      ...current,
      ...patch,
      id: 'default',
      intensityPreset: patch.intensityPreset ?? current.intensityPreset ?? 'equilibrada',
      voiceVolumeDb: clampNum(patch.voiceVolumeDb, current.voiceVolumeDb, -6, 6),
      musicVolumeDb: clampNum(patch.musicVolumeDb, current.musicVolumeDb, -18, 2),
      duckingIntensity: clampNum(patch.duckingIntensity, current.duckingIntensity, 0.1, 1.0),
      transitionSec: clampNum(patch.transitionSec, current.transitionSec, 0.5, 6.0),
      introFadeSec: clampNum(patch.introFadeSec, current.introFadeSec, 0.2, 6.0),
      outroFadeSec: clampNum(patch.outroFadeSec, current.outroFadeSec, 0.2, 8.0),
      minCueSpanSec: clampNum(patch.minCueSpanSec, current.minCueSpanSec, 5, 300),
      updatedAt: now,
    };

    db.prepare(`
      INSERT INTO soundtrack_studio_config (id, config_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        config_json = excluded.config_json,
        updated_at = excluded.updated_at
    `).run('default', JSON.stringify(merged), now);

    return merged;
  },

  resetSoundtrackStudioConfig(): SoundtrackStudioConfig {
    const now = new Date().toISOString();
    const fresh: SoundtrackStudioConfig = {
      ...DEFAULT_SOUNDTRACK_STUDIO_CONFIG,
      updatedAt: now,
    };
    db.prepare(`
      INSERT INTO soundtrack_studio_config (id, config_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        config_json = excluded.config_json,
        updated_at = excluded.updated_at
    `).run('default', JSON.stringify(fresh), now);
    return fresh;
  },

  getStorageSettings(): StorageSettingsConfig {
    const row = db
      .prepare('SELECT config_json FROM storage_settings WHERE id = ?')
      .get('default') as { config_json: string } | undefined;
    if (!row) {
      return { ...DEFAULT_STORAGE_SETTINGS };
    }
    try {
      const parsed = JSON.parse(row.config_json) as Partial<StorageSettingsConfig>;
      const validExportModes: ProgressiveExportMode[] = [
        'progressive_mp3',
        'progressive_wav_rf64',
        'keep_segments',
      ];
      return {
        id: 'default',
        externalStoragePath:
          typeof parsed.externalStoragePath === 'string' && parsed.externalStoragePath.trim()
            ? parsed.externalStoragePath.trim()
            : null,
        autoPruneCommittedSegments:
          typeof parsed.autoPruneCommittedSegments === 'boolean'
            ? parsed.autoPruneCommittedSegments
            : DEFAULT_STORAGE_SETTINGS.autoPruneCommittedSegments,
        exportMode:
          parsed.exportMode && validExportModes.includes(parsed.exportMode)
            ? parsed.exportMode
            : DEFAULT_STORAGE_SETTINGS.exportMode,
        safetyMarginBytes:
          typeof parsed.safetyMarginBytes === 'number' &&
          Number.isFinite(parsed.safetyMarginBytes) &&
          parsed.safetyMarginBytes >= 64 * 1024 * 1024
            ? Math.round(parsed.safetyMarginBytes)
            : DEFAULT_STORAGE_SETTINGS.safetyMarginBytes,
        updatedAt: parsed.updatedAt || DEFAULT_STORAGE_SETTINGS.updatedAt,
      };
    } catch {
      return { ...DEFAULT_STORAGE_SETTINGS };
    }
  },

  saveStorageSettings(patch: Partial<StorageSettingsConfig>): StorageSettingsConfig {
    const current = this.getStorageSettings();
    const now = new Date().toISOString();
    const validExportModes: ProgressiveExportMode[] = [
      'progressive_mp3',
      'progressive_wav_rf64',
      'keep_segments',
    ];
    const nextPath =
      patch.externalStoragePath === undefined
        ? current.externalStoragePath
        : patch.externalStoragePath && patch.externalStoragePath.trim()
          ? path.resolve(patch.externalStoragePath.trim())
          : null;
    const merged: StorageSettingsConfig = {
      id: 'default',
      externalStoragePath: nextPath,
      autoPruneCommittedSegments:
        typeof patch.autoPruneCommittedSegments === 'boolean'
          ? patch.autoPruneCommittedSegments
          : current.autoPruneCommittedSegments,
      exportMode:
        patch.exportMode && validExportModes.includes(patch.exportMode)
          ? patch.exportMode
          : current.exportMode,
      safetyMarginBytes:
        typeof patch.safetyMarginBytes === 'number' &&
        Number.isFinite(patch.safetyMarginBytes)
          ? Math.max(64 * 1024 * 1024, Math.min(8 * 1024 ** 3, Math.round(patch.safetyMarginBytes)))
          : current.safetyMarginBytes,
      updatedAt: now,
    };
    db.prepare(`
      INSERT INTO storage_settings (id, config_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        config_json = excluded.config_json,
        updated_at = excluded.updated_at
    `).run('default', JSON.stringify(merged), now);
    return merged;
  },

  getFfmpegSettings(): {
    configuredPath: string | null;
    configuredFfprobePath: string | null;
    lastVerifiedSnapshot: FfmpegDiagnosticSnapshot | null;
    updatedAt: string;
  } {
    const row = db
      .prepare('SELECT * FROM ffmpeg_settings WHERE id = ?')
      .get('default') as
      | {
          configured_path: string | null;
          configured_ffprobe_path: string | null;
          last_snapshot_json: string | null;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      return {
        configuredPath: null,
        configuredFfprobePath: null,
        lastVerifiedSnapshot: null,
        updatedAt: new Date(0).toISOString(),
      };
    }

    let snapshot: FfmpegDiagnosticSnapshot | null = null;
    if (row.last_snapshot_json) {
      try {
        snapshot = JSON.parse(row.last_snapshot_json) as FfmpegDiagnosticSnapshot;
      } catch {
        snapshot = null;
      }
    }

    return {
      configuredPath: row.configured_path ? String(row.configured_path) : null,
      configuredFfprobePath: row.configured_ffprobe_path
        ? String(row.configured_ffprobe_path)
        : null,
      lastVerifiedSnapshot: snapshot,
      updatedAt: String(row.updated_at),
    };
  },

  saveFfmpegSettings(patch: {
    configuredPath?: string | null;
    configuredFfprobePath?: string | null;
    lastVerifiedSnapshot?: FfmpegDiagnosticSnapshot | null;
  }): {
    configuredPath: string | null;
    configuredFfprobePath: string | null;
    lastVerifiedSnapshot: FfmpegDiagnosticSnapshot | null;
    updatedAt: string;
  } {
    const current = this.getFfmpegSettings();
    const now = new Date().toISOString();
    const configuredPath =
      patch.configuredPath !== undefined
        ? patch.configuredPath && patch.configuredPath.trim()
          ? patch.configuredPath.trim()
          : null
        : current.configuredPath;
    const configuredFfprobePath =
      patch.configuredFfprobePath !== undefined
        ? patch.configuredFfprobePath && patch.configuredFfprobePath.trim()
          ? patch.configuredFfprobePath.trim()
          : null
        : current.configuredFfprobePath;
    const lastVerifiedSnapshot =
      patch.lastVerifiedSnapshot !== undefined
        ? patch.lastVerifiedSnapshot
        : current.lastVerifiedSnapshot;

    db.prepare(`
      INSERT INTO ffmpeg_settings (
        id, configured_path, configured_ffprobe_path, last_snapshot_json, updated_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        configured_path = excluded.configured_path,
        configured_ffprobe_path = excluded.configured_ffprobe_path,
        last_snapshot_json = excluded.last_snapshot_json,
        updated_at = excluded.updated_at
    `).run(
      'default',
      configuredPath,
      configuredFfprobePath,
      lastVerifiedSnapshot ? JSON.stringify(lastVerifiedSnapshot) : null,
      now
    );

    return {
      configuredPath,
      configuredFfprobePath,
      lastVerifiedSnapshot,
      updatedAt: now,
    };
  },
};



