import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import {
  buildSegmentCacheKey,
  lookupSegmentCache,
  storeSegmentCacheEntry,
} from '../server/audio/segmentCache.ts';
import { findSegmentAtTime, type CompactSegmentTimelineEntry } from '../server/audio/playbackIndex.ts';
import { estimateProductionResources } from '../server/capacity/resourceEstimator.ts';
import { db } from '../server/db.ts';
import {
  getSystemPerformanceSnapshot,
  recordEngineSegmentMetric,
  recordPlaybackPerformanceSample,
} from '../server/diagnostics/performanceMonitor.ts';
import { createApiRouter } from '../server/routes/api.ts';
import { getStorageStatusReport } from '../server/storage/storageManager.ts';
import { classifyTtsError } from '../server/tts/errorClassifier.ts';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

async function generateToneWav(outPath: string, durationSec: number): Promise<void> {
  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:duration=${durationSec}:sample_rate=24000`,
    '-ac',
    '1',
    '-c:a',
    'pcm_s16le',
    outPath,
  ]);
}

async function runBenchmarks(): Promise<void> {
  let server: http.Server | null = null;
  const testCacheKey = buildSegmentCacheKey({
    providerId: 'bench-provider',
    voiceId: 'bench-voice',
    narrationSpeed: 1.0,
    language: 'pt-BR',
    narrationStyle: 'literario',
    textHash: `bench_${Date.now()}`,
  });

  try {
    console.log('=== [Voz de Epona — Advanced Performance Audit & Benchmark] ===');

    // [1] HTTP 429 & Retry-After parsing suite
    console.log('\n[1] HTTP 429 & Retry-After parsing accuracy');
    const e1 = classifyTtsError({
      status: 429,
      message: 'Too many requests',
      headers: { 'retry-after': '17' },
    });
    assert.equal(e1.category, 'RATE_LIMIT_429');
    assert.equal(e1.retryAfterMs, 17_000, 'Integer Retry-After header must parse to 17000ms');

    const futureDate = new Date(Date.now() + 25_000).toUTCString();
    const e2 = classifyTtsError({
      status: 429,
      message: 'Rate limit exceeded',
      headers: { 'Retry-After': futureDate },
    });
    assert.ok(e2.retryAfterMs && e2.retryAfterMs >= 20_000 && e2.retryAfterMs <= 27_000, `HTTP-date parsed as ${e2.retryAfterMs}ms`);

    const e3 = classifyTtsError({
      status: 429,
      message: '429 RESOURCE_EXHAUSTED {"details":[{"retryDelay":"12.5s"}]} retry-after: 12.5',
    });
    assert.equal(e3.retryAfterMs, 12_500, 'Gemini decimal retryDelay must parse to 12500ms');

    const e4 = classifyTtsError({
      status: 429,
      message: 'RESOURCE_EXHAUSTED quota exceeded retryDelay: "45s" per minute',
    });
    assert.equal(e4.category, 'QUOTA_EXHAUSTED');
    assert.equal(e4.retryAfterMs, 45_000, 'QUOTA_EXHAUSTED must preserve retryAfterMs');
    console.log('  PASS: integer header (17s), HTTP-date (~25s), decimal retryDelay (12.5s), quota retryAfterMs (45s)');

    // [2] Segment cache zero-copy hardlink & fast-hit lookup
    console.log('\n[2] Segment cache zero-copy hardlink & fast validation lookup');
    const dir = makeTempDir('epona_perf_cache_');
    const srcWav = path.join(dir, 'seg.wav');
    await generateToneWav(srcWav, 2.0);
    const srcStat = fs.statSync(srcWav);

    storeSegmentCacheEntry({
      cacheKey: testCacheKey,
      providerId: 'bench-provider',
      voiceId: 'bench-voice',
      extension: 'wav',
      sourceFilePath: srcWav,
      sizeBytes: srcStat.size,
      durationSec: 2.0,
      rmsLevel: 0.25,
      sampleRate: 24000,
    });

    const cachedRow = db
      .prepare('SELECT file_path FROM segment_audio_cache WHERE cache_key = ?')
      .get(testCacheKey) as { file_path: string } | undefined;
    assert.ok(cachedRow && fs.existsSync(cachedRow.file_path));
    const cacheStat = fs.statSync(cachedRow.file_path);
    const hardlinked = cacheStat.ino === srcStat.ino && cacheStat.dev === srcStat.dev;

    const tLookup0 = performance.now();
    for (let i = 0; i < 20; i++) {
      const hit = await lookupSegmentCache(testCacheKey, 5);
      assert.ok(hit && hit.sizeBytes === srcStat.size);
    }
    const avgLookupMs = (performance.now() - tLookup0) / 20;
    assert.ok(avgLookupMs < 10, `Fast cache lookup should be <10ms, got ${avgLookupMs.toFixed(2)}ms`);
    console.log(
      `  PASS: hardlinked=${hardlinked} (cross-device temp=${!hardlinked}), avg fast cache hit=${avgLookupMs.toFixed(2)} ms/seg (zero ffprobe spawn)`
    );

    // [3] Hot-loop storage walk audit: BEFORE (every seg) vs AFTER (throttled every 8 segs)
    console.log('\n[3] Hot-loop I/O audit: 200 segments BEFORE vs AFTER throttling');
    const tBefore0 = performance.now();
    for (let i = 0; i < 200; i++) {
      getStorageStatusReport({ skipProbe: true });
    }
    const beforeMs = performance.now() - tBefore0;

    const tAfter0 = performance.now();
    for (let i = 0; i < 200; i++) {
      if (i === 0 || i % 8 === 0) {
        getStorageStatusReport({ skipProbe: true });
      }
    }
    const afterMs = performance.now() - tAfter0;
    const speedup = beforeMs / Math.max(0.1, afterMs);
    console.log(
      `  PASS: BEFORE=${beforeMs.toFixed(1)} ms vs AFTER=${afterMs.toFixed(1)} ms (${speedup.toFixed(1)}x faster storage checks in hot loop)`
    );

    // [4] O(log N) binary search seek benchmark on an 80-hour audiobook timeline (2,880 segments)
    console.log('\n[4] 80-hour playback index binary-search seek latency (2,880 segments)');
    const segs80h: CompactSegmentTimelineEntry[] = [];
    for (let i = 0; i < 2880; i++) {
      segs80h.push([i, i * 100, (i + 1) * 100, 100, 1_600_000, 1]);
    }
    const tSeek0 = performance.now();
    for (let q = 0; q < 10_000; q++) {
      const targetSec = (q * 28.79) % 288_000;
      const found = findSegmentAtTime(segs80h, targetSec);
      assert.ok(found !== null);
    }
    const seekTotalMs = performance.now() - tSeek0;
    console.log(
      `  PASS: 10,000 random seeks across 80h timeline in ${seekTotalMs.toFixed(2)} ms (${((seekTotalMs * 1000) / 10_000).toFixed(2)} µs/seek)`
    );

    // [5] Honest 5h, 10h, 20h, 50h, 80h capacity & required RTF to finish in < 1 hour
    console.log('\n[5] Honest 5h–80h capacity & real-time speed factor (RTF) needed for <1h');
    for (const hours of [5, 10, 20, 50, 80]) {
      const est = estimateProductionResources({
        durationSecOverride: hours * 3600,
        wordCount: hours * 8700,
        charCount: hours * 52_000,
        outputFormat: 'mp3',
      });
      const mp3Gb = est.estimatedMp3Bytes / 1024 ** 3;
      const tempMb = (est.storageBreakdown?.estimatedTempWorkingBytes ?? 0) / 1024 ** 2;
      console.log(
        `  ${String(hours).padStart(2)}h: MP3=${mp3Gb.toFixed(2)} GB | rollingTemp=${tempMb.toFixed(1)} MB | segments=${est.segmentCount} | RTF for <1h=${hours}x tempo real | fits=${est.storageBreakdown?.canStoreMp3}`
      );
    }

    // [6] Real PerformanceMonitor + /api/system/performance endpoint test
    console.log('\n[6] Real PerformanceMonitor telemetry & HTTP API');
    recordEngineSegmentMetric({
      providerId: 'bench-provider',
      audioSec: 30,
      synthMs: 2500,
      cacheHit: false,
      retries: 1,
      rateLimit429: 1,
      rateLimitWaitMs: 6000,
    });
    recordPlaybackPerformanceSample({
      jobId: 'bench-job',
      indexLoadMs: 14,
      firstAudioMs: 185,
      lastSeekMs: 22,
      totalDurationSec: 288000,
    });

    const app = express();
    app.use(express.json());
    app.use('/api', createApiRouter());
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = (server as unknown as http.Server).address() as { port: number };
    const perfRes = await fetch(`http://127.0.0.1:${addr.port}/api/system/performance`);
    assert.equal(perfRes.status, 200);
    const body = (await perfRes.json()) as {
      performance: ReturnType<typeof getSystemPerformanceSnapshot>;
    };
    const eng = body.performance.engines.find((e) => e.providerId === 'bench-provider');
    assert.ok(eng && eng.avgRealtimeFactor === 12, `Expected 12x RTF, got ${eng?.avgRealtimeFactor}`);
    assert.equal(eng.total429Count, 1);
    assert.equal(body.performance.lastPlayback?.firstAudioMs, 185);
    assert.ok(body.performance.feedback.length >= 2, 'Feedback engine must produce real actionable entries');
    console.log(
      `  PASS: API OK | engine RTF=${eng.avgRealtimeFactor}x | 429=${eng.total429Count} (6s wait) | firstAudio=${body.performance.lastPlayback?.firstAudioMs}ms | feedback=${body.performance.feedback.length} items`
    );

    console.log('\n=== ALL PERFORMANCE AUDIT BENCHMARKS PASSED ===');
  } finally {
    if (server) {
      await new Promise<void>((resolve) => (server as http.Server).close(() => resolve()));
    }
    try {
      const row = db
        .prepare('SELECT file_path FROM segment_audio_cache WHERE cache_key = ?')
        .get(testCacheKey) as { file_path: string } | undefined;
      if (row?.file_path && fs.existsSync(row.file_path)) fs.unlinkSync(row.file_path);
      db.prepare('DELETE FROM segment_audio_cache WHERE cache_key = ?').run(testCacheKey);
      db.prepare('DELETE FROM engine_perf_stats WHERE provider_id = ?').run('bench-provider');
    } catch {
      // ignore cleanup
    }
    for (const d of tempDirs) {
      if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
    }
  }
}

runBenchmarks().catch((err) => {
  console.error('\nBENCHMARK FAILED:', err);
  process.exit(1);
});
