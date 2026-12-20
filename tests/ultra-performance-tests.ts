import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildAudiobookTargetEstimates,
  buildPipelineBottleneckReport,
  canStreamCopyConcatSegments,
  computeRecommendedFfmpegThreads,
  computeRecommendedWorkerCount,
  computeSpeedMetrics,
  recordPipelineStageTiming,
  resetPipelineStageTimings,
} from '../server/performance/ultraPerformanceEngine.ts';
import {
  buildSegmentCacheKey,
  lookupSegmentCacheFile,
  materializeCachedSegmentToPath,
  storeSegmentCacheEntry,
} from '../server/audio/segmentCache.ts';
import {
  assembleContinuousMp3,
  verifyFinalMp3,
} from '../server/audio/mp3Assembler.ts';
import { runFfmpeg } from '../server/media/ffmpegResolver.ts';
import {
  getPiperWorkerPoolSnapshot,
  isPiperBinaryReady,
  isPiperVoiceInstalled,
  shutdownPiperWorkerPool,
  synthesizeWithPiperToFile,
} from '../server/tts/engines/piperEngine.ts';
import { db, store } from '../server/db.ts';
import type { SegmentRecord } from '../server/types.ts';

test('computeRecommendedWorkerCount respects CPU cores, RAM, pressure and speed mode', () => {
  const ram4Gb = 2.6 * 1024 ** 3;
  const total4Gb = 4 * 1024 ** 3;

  // On 4-core AVX-512 hosts, 1 persistent worker beats 2-4 workers (measured!)
  assert.equal(
    computeRecommendedWorkerCount({
      speedMode: 'max_speed',
      cpuCores: 4,
      freeRamBytes: ram4Gb,
      totalRamBytes: total4Gb,
      pressure: 'normal',
      engineIsLocalPiper: true,
    }),
    1
  );

  // Larger 12-core host with plenty of RAM scales to 3 workers in max_speed
  assert.equal(
    computeRecommendedWorkerCount({
      speedMode: 'max_speed',
      cpuCores: 12,
      freeRamBytes: 8 * 1024 ** 3,
      totalRamBytes: 16 * 1024 ** 3,
      pressure: 'normal',
      engineIsLocalPiper: true,
    }),
    3
  );

  // Economic mode or critical pressure always caps at 1 worker
  assert.equal(
    computeRecommendedWorkerCount({
      speedMode: 'economic',
      cpuCores: 16,
      freeRamBytes: 16 * 1024 ** 3,
      totalRamBytes: 32 * 1024 ** 3,
      pressure: 'normal',
      engineIsLocalPiper: true,
    }),
    1
  );
  assert.equal(
    computeRecommendedWorkerCount({
      speedMode: 'max_speed',
      cpuCores: 16,
      freeRamBytes: 16 * 1024 ** 3,
      totalRamBytes: 32 * 1024 ** 3,
      pressure: 'critical',
      engineIsLocalPiper: true,
    }),
    1
  );

  // Cloud engines never exceed 1 concurrent worker
  assert.equal(
    computeRecommendedWorkerCount({
      speedMode: 'max_speed',
      cpuCores: 16,
      freeRamBytes: 16 * 1024 ** 3,
      totalRamBytes: 32 * 1024 ** 3,
      pressure: 'normal',
      engineIsLocalPiper: false,
    }),
    1
  );
});

test('computeRecommendedFfmpegThreads scales safely by mode and pressure', () => {
  assert.equal(computeRecommendedFfmpegThreads('max_speed', 4, 'normal'), 4);
  assert.equal(computeRecommendedFfmpegThreads('max_speed', 16, 'normal'), 8);
  assert.equal(computeRecommendedFfmpegThreads('balanced', 8, 'normal'), 2);
  assert.equal(computeRecommendedFfmpegThreads('economic', 8, 'normal'), 1);
  assert.equal(computeRecommendedFfmpegThreads('max_speed', 8, 'critical'), 1);
});

test('computeSpeedMetrics and buildAudiobookTargetEstimates calculate honest real-time rates', () => {
  const m = computeSpeedMetrics({
    audioProducedSec: 600,
    elapsedWallMs: 30_000,
    segmentsProcessed: 60,
    cacheHits: 12,
    cacheMisses: 48,
    estimatedTotalDurationSec: 3600,
  });
  assert.equal(m.multiplier, 20);
  assert.equal(m.segmentsPerMin, 120);
  assert.equal(m.avgMsPerSegment, 500);
  assert.equal(m.cacheHitRatePct, 20);
  assert.equal(m.etaSeconds, 150);

  const estimates = buildAudiobookTargetEstimates(20);
  const est10h = estimates.find((e) => e.hours === 10)!;
  const est20h = estimates.find((e) => e.hours === 20)!;
  assert.equal(est10h.estimatedMinutesAtMeasuredRate, 30);
  assert.equal(est10h.meets40mTarget, true);
  assert.equal(est10h.meets20mIdeal, false);
  assert.equal(est20h.estimatedMinutesAtMeasuredRate, 60);
  assert.equal(est20h.meets40mTarget, false);
});

test('buildPipelineBottleneckReport orders 12 stages and highlights primary bottleneck', () => {
  resetPipelineStageTimings();
  recordPipelineStageTiming('piper_synth', 4200);
  recordPipelineStageTiming('ffmpeg_convert', 300);
  recordPipelineStageTiming('fragment_write', 120);
  const rep = buildPipelineBottleneckReport();
  assert.equal(rep.stages.length, 12);
  assert.equal(rep.primaryBottleneck?.stage, 'piper_synth');
  assert.ok((rep.primaryBottleneck?.sharePct ?? 0) > 85);
});

test('canStreamCopyConcatSegments allows homogeneous MP3 and blocks mismatched sample rates', () => {
  assert.equal(
    canStreamCopyConcatSegments(
      [
        { codecName: 'mp3', sampleRate: 24000, channels: 1 },
        { codecName: 'mp3', sampleRate: 24000, channels: 1 },
      ],
      'mp3'
    ),
    true
  );
  assert.equal(
    canStreamCopyConcatSegments(
      [
        { codecName: 'mp3', sampleRate: 24000, channels: 1 },
        { codecName: 'mp3', sampleRate: 16000, channels: 1 },
      ],
      'mp3'
    ),
    false
  );
  assert.equal(
    canStreamCopyConcatSegments(
      [
        { codecName: 'aac', sampleRate: 24000, channels: 1 },
        { codecName: 'aac', sampleRate: 24000, channels: 1 },
      ],
      'mp3'
    ),
    false
  );
});

test('segment cache key invalidates on modelVersion/piperParamsHash and hits via zero-copy hardlink', async () => {
  const baseKey = buildSegmentCacheKey({
    providerId: 'piper-local-tts',
    voiceId: 'pt_BR-edresson-low',
    narrationSpeed: 1.0,
    language: 'pt-BR',
    narrationStyle: 'Natural',
    textHash: 'abc123',
    modelVersion: '1.2.0',
    piperParamsHash: 'ls1.000',
  });
  const sameKey = buildSegmentCacheKey({
    providerId: 'piper-local-tts',
    voiceId: 'pt_BR-edresson-low',
    narrationSpeed: 1.0,
    language: 'pt-BR',
    narrationStyle: 'Natural',
    textHash: 'abc123',
    modelVersion: '1.2.0',
    piperParamsHash: 'ls1.000',
  });
  const diffModelVer = buildSegmentCacheKey({
    providerId: 'piper-local-tts',
    voiceId: 'pt_BR-edresson-low',
    narrationSpeed: 1.0,
    language: 'pt-BR',
    narrationStyle: 'Natural',
    textHash: 'abc123',
    modelVersion: '1.3.0',
    piperParamsHash: 'ls1.000',
  });
  const diffParams = buildSegmentCacheKey({
    providerId: 'piper-local-tts',
    voiceId: 'pt_BR-edresson-low',
    narrationSpeed: 1.0,
    language: 'pt-BR',
    narrationStyle: 'Natural',
    textHash: 'abc123',
    modelVersion: '1.2.0',
    piperParamsHash: 'ls1.100',
  });
  assert.equal(baseKey, sameKey);
  assert.notEqual(baseKey, diffModelVer);
  assert.notEqual(baseKey, diffParams);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epona-cache-test-'));
  const srcWav = path.join(tmpDir, 'src.wav');
  const destWav = path.join(tmpDir, 'dest.wav');
  const testKey = `ultra_test_${Date.now()}`;
  try {
    // Write a tiny valid RIFF/WAV file (1 second silence @ 16kHz mono 16-bit)
    const sampleRate = 16000;
    const dataLen = sampleRate * 2;
    const buf = Buffer.alloc(44 + dataLen);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + dataLen, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * 2, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(dataLen, 40);
    fs.writeFileSync(srcWav, buf);

    storeSegmentCacheEntry({
      cacheKey: testKey,
      providerId: 'piper-local-tts',
      voiceId: 'pt_BR-edresson-low',
      extension: 'wav',
      sourceFilePath: srcWav,
      sizeBytes: buf.length,
      durationSec: 1.0,
      rmsLevel: 0.05,
      sampleRate,
    });

    const hit = await lookupSegmentCacheFile(testKey, 3);
    assert.ok(hit, 'Expected zero-copy cache hit');
    assert.equal(hit.extension, 'wav');
    materializeCachedSegmentToPath(hit.filePath, destWav);
    assert.equal(fs.statSync(destWav).size, buf.length);

    const miss = await lookupSegmentCacheFile(`${testKey}_diff`, 3);
    assert.equal(miss, null);
  } finally {
    db.prepare('DELETE FROM segment_audio_cache WHERE cache_key = ?').run(testKey);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getNextPendingSegmentExcluding prevents duplicate segment claiming', () => {
  const testBookId = `ultra_book_${Date.now()}`;
  const testJobId = `ultra_job_${Date.now()}`;
  const now = new Date().toISOString();
  try {
    db.prepare(
      `INSERT INTO books (id, title, author, language, source_format, original_filename, file_size_bytes, extraction_method, ocr_used, word_count, char_count, estimated_pages, validation_status, validation_warnings_json, text_hash, full_text_path, chapters_json, preview_start, preview_end, created_at)
       VALUES (?, 'Ultra Test', 'Tester', 'pt-BR', 'txt', 't.txt', 10, 'direct', 0, 10, 50, 1, 'ok', '[]', 'h1', '/tmp/none', '[]', '', '', ?)`
    ).run(testBookId, now);
    db.prepare(
      `INSERT INTO jobs (id, book_id, provider_id, original_provider_id, voice_id, voice_name, narration_style, status, total_segments, completed_segments, failed_segments, created_at, updated_at)
       VALUES (?, ?, 'piper-local-tts', 'piper-local-tts', 'pt_BR-edresson-low', 'Edresson', 'Natural', 'processing', 2, 0, 0, ?, ?)`
    ).run(testJobId, testBookId, now, now);
    const seg1 = `${testJobId}_s0`;
    const seg2 = `${testJobId}_s1`;
    db.prepare(
      `INSERT INTO segments (id, job_id, segment_index, text_content, text_hash, word_count, char_count, status, attempts, verified, updated_at)
       VALUES (?, ?, 0, 'Um', 't0', 1, 2, 'pending', 0, 0, ?), (?, ?, 1, 'Dois', 't1', 1, 4, 'pending', 0, 0, ?)`
    ).run(seg1, testJobId, now, seg2, testJobId, now);

    const first = store.getNextPendingSegmentExcluding(testJobId, new Set());
    assert.equal(first?.id, seg1);
    const second = store.getNextPendingSegmentExcluding(testJobId, new Set([seg1]));
    assert.equal(second?.id, seg2);
    const none = store.getNextPendingSegmentExcluding(testJobId, new Set([seg1, seg2]));
    assert.equal(none, null);
  } finally {
    db.prepare('DELETE FROM segments WHERE job_id = ?').run(testJobId);
    db.prepare('DELETE FROM jobs WHERE id = ?').run(testJobId);
    db.prepare('DELETE FROM books WHERE id = ?').run(testBookId);
  }
});

test('real FFmpeg stream-copy concat merges homogeneous MP3 segments cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epona-mp3-concat-'));
  try {
    const segPaths: string[] = [];
    for (let i = 0; i < 3; i++) {
      const p = path.join(tmpDir, `seg_${i}.mp3`);
      await runFfmpeg([
        '-y',
        '-f',
        'lavfi',
        '-i',
        `sine=frequency=${220 + i * 55}:duration=1.0`,
        '-ar',
        '24000',
        '-ac',
        '1',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '128k',
        p,
      ]);
      segPaths.push(p);
    }

    const segments: SegmentRecord[] = segPaths.map((p, i) => ({
      id: `s${i}`,
      jobId: 'j_concat',
      segmentIndex: i,
      chapterTitle: null,
      textContent: 'Teste de concatenação rápida em stream copy.',
      textHash: `h${i}`,
      wordCount: 6,
      charCount: 44,
      status: 'completed',
      attempts: 1,
      audioPath: p,
      durationSec: 1.0,
      sizeBytes: fs.statSync(p).size,
      rmsLevel: 0.1,
      verified: true,
      lastError: null,
      lastErrorCode: null,
      updatedAt: new Date().toISOString(),
    }));

    const out = await assembleContinuousMp3({
      jobDir: tmpDir,
      segments,
      title: 'Teste Ultra',
      author: 'Voz de Epona',
    });
    assert.equal(out.verified, true);
    assert.ok(out.durationSec >= 2.8 && out.durationSec <= 3.3, `Unexpected duration ${out.durationSec}`);
    const check = await verifyFinalMp3(out.mp3Path);
    assert.ok(check.durationSec >= 2.8);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('real persistent Piper worker reuses loaded ONNX model and exposes real VmRSS', async () => {
  if (!isPiperBinaryReady() || !isPiperVoiceInstalled('pt_BR-edresson-low')) {
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epona-piper-pool-'));
  try {
    const out1 = path.join(tmpDir, 'w1.wav');
    const out2 = path.join(tmpDir, 'w2.wav');
    const r1 = await synthesizeWithPiperToFile(
      {
        providerId: 'piper-local-tts',
        voiceId: 'pt_BR-edresson-low',
        narrationStyle: 'Natural',
        text: 'Primeiro segmento de aquecimento do trabalhador persistente.',
        segmentIndex: 0,
        chapterTitle: null,
        language: 'pt-BR',
      },
      out1
    );
    const r2 = await synthesizeWithPiperToFile(
      {
        providerId: 'piper-local-tts',
        voiceId: 'pt_BR-edresson-low',
        narrationStyle: 'Natural',
        text: 'Segundo segmento reutilizando o modelo neural carregado na memória.',
        segmentIndex: 1,
        chapterTitle: null,
        language: 'pt-BR',
      },
      out2
    );
    assert.equal(r1.reusedModel, false);
    assert.equal(r2.reusedModel, true);
    assert.equal(r1.workerId, r2.workerId);
    assert.ok(r1.durationSec > 1.0 && r2.durationSec > 1.0);

    const snap = getPiperWorkerPoolSnapshot();
    assert.ok(snap.activeWorkers >= 1);
    assert.ok(snap.totalPoolRssBytes > 10 * 1024 * 1024, `Expected real VmRSS > 10MB, got ${snap.totalPoolRssBytes}`);
    assert.ok(snap.totalRequestsServed >= 2);
  } finally {
    await shutdownPiperWorkerPool();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
