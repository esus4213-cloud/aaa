import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db, writeFileAtomic } from '../db.ts';
import { validateSegmentAudioFile } from './audioValidator.ts';

const CACHE_DIR = path.resolve(process.cwd(), 'data', 'cache', 'segments');
const DEFAULT_MAX_CACHE_BYTES = Number(
  process.env.EPONA_CACHE_MAX_BYTES || 2 * 1024 * 1024 * 1024 // 2 GB default cap
);

fs.mkdirSync(CACHE_DIR, { recursive: true });

db.exec(`
  CREATE TABLE IF NOT EXISTS segment_audio_cache (
    cache_key TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL,
    voice_id TEXT NOT NULL,
    extension TEXT NOT NULL,
    file_path TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    duration_sec REAL NOT NULL,
    rms_level REAL NOT NULL DEFAULT 0.05,
    sample_rate INTEGER NOT NULL DEFAULT 24000,
    hit_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_accessed_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_seg_cache_lru ON segment_audio_cache(last_accessed_at ASC);
`);

export interface SegmentCacheKeyParams {
  providerId: string;
  voiceId: string;
  narrationSpeed: number;
  language: string;
  narrationStyle: string;
  textHash: string;
  directionSettingsHash?: string | null;
  pronunciationHash?: string | null;
  masteringPreset?: string | null;
  modelVersion?: string | null;
  piperParamsHash?: string | null;
}

export function buildSegmentCacheKey(params: SegmentCacheKeyParams): string {
  const payload = JSON.stringify({
    v: 2,
    p: params.providerId,
    voice: params.voiceId,
    spd: Number((params.narrationSpeed || 1).toFixed(3)),
    lang: (params.language || 'pt-BR').toLowerCase(),
    style: params.narrationStyle || '',
    txt: params.textHash,
    dir: params.directionSettingsHash || '',
    pron: params.pronunciationHash || '',
    mst: params.masteringPreset || 'standard',
    mv: params.modelVersion || '',
    pp: params.piperParamsHash || '',
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

export function getSegmentCacheStats(): {
  enabled: boolean;
  entryCount: number;
  totalBytes: number;
  totalHits: number;
  maxBytes: number;
  cacheDir: string;
} {
  try {
    const row = db
      .prepare(
        `SELECT
          COUNT(*) AS entry_count,
          COALESCE(SUM(size_bytes), 0) AS total_bytes,
          COALESCE(SUM(hit_count), 0) AS total_hits
         FROM segment_audio_cache`
      )
      .get() as { entry_count: number; total_bytes: number; total_hits: number } | undefined;
    return {
      enabled: true,
      entryCount: Number(row?.entry_count ?? 0),
      totalBytes: Number(row?.total_bytes ?? 0),
      totalHits: Number(row?.total_hits ?? 0),
      maxBytes: DEFAULT_MAX_CACHE_BYTES,
      cacheDir: CACHE_DIR,
    };
  } catch {
    return {
      enabled: false,
      entryCount: 0,
      totalBytes: 0,
      totalHits: 0,
      maxBytes: DEFAULT_MAX_CACHE_BYTES,
      cacheDir: CACHE_DIR,
    };
  }
}

function getCacheFilePath(cacheKey: string, extension: 'wav' | 'mp3'): string {
  const prefix = cacheKey.slice(0, 2);
  return path.join(CACHE_DIR, prefix, `${cacheKey}.${extension}`);
}

export interface SegmentCacheFileHit {
  filePath: string;
  extension: 'wav' | 'mp3';
  sampleRate: number;
  durationSec: number;
  rmsLevel: number;
  sizeBytes: number;
}

/**
 * Zero-copy lookup returning the cached file path without reading the whole audio blob into RAM.
 * Updates LRU hit counters and evicts corrupt/missing entries immediately.
 */
export async function lookupSegmentCacheFile(
  cacheKey: string,
  wordCount: number
): Promise<SegmentCacheFileHit | null> {
  if (!cacheKey) return null;
  try {
    const row = db
      .prepare('SELECT * FROM segment_audio_cache WHERE cache_key = ?')
      .get(cacheKey) as Record<string, unknown> | undefined;
    if (!row) return null;

    const filePath = String(row.file_path);
    const expectedSize = Number(row.size_bytes ?? 0);
    if (!filePath || !fs.existsSync(filePath)) {
      db.prepare('DELETE FROM segment_audio_cache WHERE cache_key = ?').run(cacheKey);
      return null;
    }

    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size !== expectedSize || st.size < 64) {
      db.prepare('DELETE FROM segment_audio_cache WHERE cache_key = ?').run(cacheKey);
      try {
        fs.unlinkSync(filePath);
      } catch {
        // ignore
      }
      return null;
    }

    const cachedDur = Number(row.duration_sec ?? 0);
    const cachedRms = Number(row.rms_level ?? 0);
    const cachedSampleRate = Number(row.sample_rate ?? 24000);
    const fastOk = cachedDur >= 0.05 && cachedSampleRate >= 8000 && st.size >= 512;

    let sampleRate = cachedSampleRate;
    let durationSec = cachedDur;
    let rmsLevel = cachedRms > 0 ? cachedRms : 0.05;

    if (!fastOk) {
      const validation = await validateSegmentAudioFile(filePath, wordCount);
      if (!validation.valid) {
        db.prepare('DELETE FROM segment_audio_cache WHERE cache_key = ?').run(cacheKey);
        try {
          fs.unlinkSync(filePath);
        } catch {
          // ignore
        }
        return null;
      }
      sampleRate = validation.sampleRate || cachedSampleRate;
      durationSec = validation.durationSec;
      rmsLevel = validation.rmsLevel;
    }

    db.prepare(
      'UPDATE segment_audio_cache SET hit_count = hit_count + 1, last_accessed_at = ? WHERE cache_key = ?'
    ).run(new Date().toISOString(), cacheKey);

    const ext = row.extension === 'mp3' ? 'mp3' : 'wav';
    return {
      filePath,
      extension: ext,
      sampleRate,
      durationSec,
      rmsLevel,
      sizeBytes: st.size,
    };
  } catch {
    return null;
  }
}

/**
 * Materializes a cached segment into `destPath` via zero-copy hardlink when on the same volume,
 * falling back to direct file copy (never allocates full WAV in Node heap).
 */
export function materializeCachedSegmentToPath(cacheFilePath: string, destPath: string): void {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpDest = `${destPath}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 6)}`;
  try {
    try {
      fs.linkSync(cacheFilePath, tmpDest);
    } catch {
      fs.copyFileSync(cacheFilePath, tmpDest);
    }
    fs.renameSync(tmpDest, destPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpDest)) fs.unlinkSync(tmpDest);
    } catch {
      // ignore
    }
    throw err;
  }
}

export async function lookupSegmentCache(
  cacheKey: string,
  wordCount: number
): Promise<{
  audioBuffer: Buffer;
  extension: 'wav' | 'mp3';
  sampleRate: number;
  durationSec: number;
  rmsLevel: number;
  sizeBytes: number;
} | null> {
  const hit = await lookupSegmentCacheFile(cacheKey, wordCount);
  if (!hit) return null;
  return {
    audioBuffer: fs.readFileSync(hit.filePath),
    extension: hit.extension,
    sampleRate: hit.sampleRate,
    durationSec: hit.durationSec,
    rmsLevel: hit.rmsLevel,
    sizeBytes: hit.sizeBytes,
  };
}

export function storeSegmentCacheEntry(params: {
  cacheKey: string;
  providerId: string;
  voiceId: string;
  extension: 'wav' | 'mp3';
  sourceFilePath: string;
  sizeBytes: number;
  durationSec: number;
  rmsLevel: number;
  sampleRate: number;
}): void {
  if (!params.cacheKey || !fs.existsSync(params.sourceFilePath)) return;
  if (params.sizeBytes <= 0 || params.sizeBytes > 32 * 1024 * 1024) return; // Don't cache giant single blobs

  try {
    const targetPath = getCacheFilePath(params.cacheKey, params.extension);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    if (!fs.existsSync(targetPath)) {
      try {
        // Zero-copy hardlink avoids reading & duplicating the whole WAV on the same volume
        fs.linkSync(params.sourceFilePath, targetPath);
      } catch {
        const data = fs.readFileSync(params.sourceFilePath);
        writeFileAtomic(targetPath, data);
      }
    }
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO segment_audio_cache (
        cache_key, provider_id, voice_id, extension, file_path,
        size_bytes, duration_sec, rms_level, sample_rate, hit_count, created_at, last_accessed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET
        file_path = excluded.file_path,
        size_bytes = excluded.size_bytes,
        duration_sec = excluded.duration_sec,
        rms_level = excluded.rms_level,
        sample_rate = excluded.sample_rate,
        last_accessed_at = excluded.last_accessed_at
    `).run(
      params.cacheKey,
      params.providerId,
      params.voiceId,
      params.extension,
      targetPath,
      params.sizeBytes,
      params.durationSec,
      params.rmsLevel,
      params.sampleRate,
      now,
      now
    );

    pruneSegmentCacheIfNeeded();
  } catch {
    // Cache failure must never fail audiobook synthesis
  }
}

export function pruneSegmentCacheIfNeeded(maxBytes = DEFAULT_MAX_CACHE_BYTES): number {
  let evicted = 0;
  try {
    const totalRow = db
      .prepare('SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM segment_audio_cache')
      .get() as { total_bytes: number } | undefined;
    let totalBytes = Number(totalRow?.total_bytes ?? 0);
    if (totalBytes <= maxBytes) return 0;

    const targetBytes = Math.floor(maxBytes * 0.85);
    const candidates = db
      .prepare(
        'SELECT cache_key, file_path, size_bytes FROM segment_audio_cache ORDER BY last_accessed_at ASC LIMIT 250'
      )
      .all() as Array<{ cache_key: string; file_path: string; size_bytes: number }>;

    for (const c of candidates) {
      if (totalBytes <= targetBytes) break;
      try {
        if (fs.existsSync(c.file_path)) fs.unlinkSync(c.file_path);
      } catch {
        // ignore
      }
      db.prepare('DELETE FROM segment_audio_cache WHERE cache_key = ?').run(c.cache_key);
      totalBytes -= Number(c.size_bytes ?? 0);
      evicted++;
    }
  } catch {
    // ignore
  }
  return evicted;
}

export function indexRecoveredFragmentIntoCache(params: {
  cacheKey: string;
  providerId: string;
  voiceId: string;
  filePath: string;
  extension: 'wav' | 'mp3';
  sizeBytes: number;
  durationSec: number;
  sampleRate: number;
  rmsLevel?: number;
}): boolean {
  if (!params.cacheKey || !fs.existsSync(params.filePath)) return false;
  if (params.durationSec <= 0.05 || params.sizeBytes < 64) return false;
  storeSegmentCacheEntry({
    cacheKey: params.cacheKey,
    providerId: params.providerId,
    voiceId: params.voiceId,
    extension: params.extension,
    sourceFilePath: params.filePath,
    sizeBytes: params.sizeBytes,
    durationSec: params.durationSec,
    rmsLevel: params.rmsLevel ?? 0.05,
    sampleRate: params.sampleRate || 22050,
  });
  return true;
}

export function clearSegmentCache(): number {
  let count = 0;
  try {
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM segment_audio_cache').get() as
      | { cnt: number }
      | undefined;
    count = Number(row?.cnt ?? 0);
    db.prepare('DELETE FROM segment_audio_cache').run();
    if (fs.existsSync(CACHE_DIR)) {
      fs.rmSync(CACHE_DIR, { recursive: true, force: true });
    }
    fs.mkdirSync(CACHE_DIR, { recursive: true });
  } catch {
    // ignore
  }
  return count;
}
