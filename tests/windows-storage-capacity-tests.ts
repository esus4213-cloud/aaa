import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import {
  verifyDownloadReadyMp3,
  verifyFinalMp3,
} from '../server/audio/mp3Assembler.ts';
import {
  appendSegmentsBatchToProgressiveOutput,
  finalizeProgressiveOutputToMp3,
  getProgressiveCheckpointSummary,
  loadProgressiveManifest,
} from '../server/audio/progressiveExporter.ts';
import { estimateProductionResources } from '../server/capacity/resourceEstimator.ts';
import { getBookDir, getJobDir, store } from '../server/db.ts';
import { createApiRouter } from '../server/routes/api.ts';
import { mixAudiobookWithSoundtrack } from '../server/soundtrack/mixer.ts';
import {
  cleanupVerifiedJobTempFiles,
  DiskSpaceLowError,
  getStorageStatusReport,
  isForbiddenSystemPath,
  isPathWithinAllowedJobRoots,
  listAvailableStorageVolumes,
  migrateJobsToExternalStorage,
  probeStoragePath,
  safeEnsureNoOverwrite,
  saveStorageSettings,
  validateExternalStoragePath,
} from '../server/storage/storageManager.ts';
import type { SegmentRecord } from '../server/types.ts';

const execFileAsync = promisify(execFile);

const createdJobIds: string[] = [];
const createdBookIds: string[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function generateToneWav(outPath: string, durationSec: number, freqHz = 440): Promise<void> {
  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=${freqHz}:duration=${durationSec}:sample_rate=24000`,
    '-ac',
    '1',
    '-c:a',
    'pcm_s16le',
    outPath,
  ]);
}

function createFixture(params: {
  title: string;
  segmentCount: number;
  wordCount: number;
}): { bookId: string; jobId: string; jobDir: string; segmentsDir: string; segments: SegmentRecord[] } {
  const bookId = `book_wintest_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const jobId = `job_wintest_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const bookDir = getBookDir(bookId);
  const fullTextPath = path.join(bookDir, 'full.txt');
  fs.writeFileSync(fullTextPath, 'Texto sintético de validação para armazenamento local e longa duração.', 'utf8');

  store.insertBook({
    id: bookId,
    title: params.title,
    author: 'Voz de Epona QA',
    language: 'pt-BR',
    sourceFormat: 'txt',
    originalFilename: `${bookId}.txt`,
    fileSizeBytes: 80,
    extractionMethod: 'native',
    ocrUsed: false,
    wordCount: params.wordCount,
    charCount: params.wordCount * 6,
    estimatedPages: Math.max(1, Math.round(params.wordCount / 280)),
    validationStatus: 'valid',
    validationWarnings: [],
    textHash: `hash_${bookId}`,
    fullTextPath,
    chapters: [{ index: 0, title: 'Capítulo 1', charOffset: 0, wordCount: params.wordCount }],
    previewStart: 'Texto sintético de validação.',
    previewEnd: 'Texto sintético de validação.',
    seriesId: null,
    createdAt: new Date().toISOString(),
  });
  createdBookIds.push(bookId);

  const jobDir = getJobDir(jobId);
  const segmentsDir = path.join(jobDir, 'segments');
  fs.mkdirSync(segmentsDir, { recursive: true });

  const now = new Date().toISOString();
  const segments: SegmentRecord[] = Array.from({ length: params.segmentCount }, (_, idx) => ({
    id: `seg_${jobId}_${idx}`,
    jobId,
    segmentIndex: idx,
    chapterIndex: 0,
    chapterTitle: 'Capítulo 1',
    textContent: `Segmento de verificação ${idx + 1}.`,
    textHash: `hash_${idx}`,
    charCount: 32,
    wordCount: 5,
    status: 'pending',
    attempts: 0,
    lastError: null,
    lastErrorCode: null,
    audioPath: null,
    durationSec: null,
    sizeBytes: null,
    rmsLevel: null,
    verified: false,
    updatedAt: now,
  }));

  store.createJobWithSegments(
    {
      id: jobId,
      bookId,
      providerId: 'piper-local-tts',
      originalProviderId: 'piper-local-tts',
      voiceId: 'pt_BR-edresson-low',
      voiceName: 'Edresson (PT-BR)',
      narrationStyle: 'literario',
      narrationSpeed: 1.0,
      allowFreeFallback: false,
      pendingFallback: null,
      status: 'processing',
      totalSegments: params.segmentCount,
      completedSegments: 0,
      failedSegments: 0,
      errorCode: null,
      errorMessage: null,
      retryCount: 0,
      quotaPausedSince: null,
      lastQuotaCheckAt: null,
      nextQuotaCheckAt: null,
      quotaWaitAttempts: 0,
      finalMp3Path: null,
      finalDurationSec: null,
      finalSizeBytes: null,
      finalBitrate: null,
      finalSampleRate: null,
      finalVerified: false,
      playbackPositionSec: 0,
      playbackSpeed: 1.0,
      productionMode: 'audiobook_only',
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    },
    segments
  );
  createdJobIds.push(jobId);

  return { bookId, jobId, jobDir, segmentsDir, segments };
}

async function runTests(): Promise<void> {
  const originalSettings = store.getStorageSettings();
  const extRoot = makeTempDir('epona_win_ext_');
  const migrateTarget = makeTempDir('epona_win_migrate_');
  let server: http.Server | null = null;

  try {
    console.log('=== [Windows Storage & Long-Duration Capacity Suite] ===');

    // [1] Windows & POSIX path protection + real volume discovery
    console.log('\n[1] Path confinement (Windows + POSIX) & real volume discovery');
    assert.ok(isForbiddenSystemPath('C:\\'), 'Must block bare C:\\');
    assert.ok(isForbiddenSystemPath('D:/'), 'Must block bare D:/');
    assert.ok(isForbiddenSystemPath('C:\\Windows\\System32'), 'Must block Windows system folder');
    assert.ok(isForbiddenSystemPath('C:\\Program Files\\Epona'), 'Must block Program Files');
    assert.ok(isForbiddenSystemPath('c:\\$recycle.bin'), 'Must block $Recycle.Bin case-insensitively');
    assert.ok(isForbiddenSystemPath('/etc/epona'), 'Must block /etc');
    assert.equal(validateExternalStoragePath('/tmp/bad\0path').ok, false, 'Must block null byte');
    assert.equal(isForbiddenSystemPath('/tmp/epona_safe_test'), null, 'Safe folder must pass');

    const volumes = listAvailableStorageVolumes();
    assert.ok(volumes.length >= 1, 'Must detect at least one real mounted volume');
    assert.ok(volumes[0].totalBytes > 0 && volumes[0].freeBytes >= 0, 'Volume metrics must be real');
    console.log(
      `  PASS: blocked C:\\, Windows\\System32, Program Files, /etc; detected ${volumes.length} real volume(s) (${volumes[0].path}: ${(volumes[0].freeBytes / 1024 ** 3).toFixed(1)} GB free)`
    );

    // [2] Real external storage probe + save + overwrite guard
    console.log('\n[2] Real external probe & overwrite protection');
    const probe = probeStoragePath(extRoot);
    assert.equal(probe.writable, true, 'External temp dir probe must succeed');
    const saved = saveStorageSettings({
      externalStoragePath: extRoot,
      autoPruneCommittedSegments: true,
      exportMode: 'progressive_mp3',
      safetyMarginBytes: 128 * 1024 * 1024,
    });
    assert.equal(saved.ok, true);
    const report = getStorageStatusReport();
    assert.equal(report.externalReady, true);
    assert.ok(typeof report.appUsedBytes === 'number');
    assert.ok(typeof report.reservedBytes === 'number');
    assert.ok(Array.isArray(report.detectedVolumes) && report.detectedVolumes.length >= 1);
    assert.equal(isPathWithinAllowedJobRoots(path.join(extRoot, 'jobs', 'abc', 'audiobook.mp3')), true);
    assert.equal(isPathWithinAllowedJobRoots(path.join(extRoot, '..', 'escape.mp3')), false);

    const guardFile = path.join(extRoot, 'existing_book.mp3');
    fs.writeFileSync(guardFile, 'keep-me');
    assert.throws(() => safeEnsureNoOverwrite(guardFile, false), /já existe/i);
    console.log(`  PASS: probe OK, status enriched (scope=${report.storageScope}, reserved=${Math.round((report.reservedBytes ?? 0) / 1024 ** 2)} MB), overwrite blocked`);

    // [3] Capacity tiers 10h, 25h, 50h, 100h, 250h, 500h, 1000h + exact MB/hour specs
    console.log('\n[3] Honest capacity estimates: 10h, 25h, 50h, 100h, 250h, 500h, 1000h');
    const mp3MonoEst = estimateProductionResources({
      durationSecOverride: 10 * 3600,
      wordCount: 87_000,
      charCount: 522_000,
      outputFormat: 'mp3',
      useSoundtrack: false,
    });
    assert.equal(mp3MonoEst.mbPerHour, 57.6, 'MP3 128 kbps mono must equal 57.6 MB/h');
    assert.ok(mp3MonoEst.capacityTiers && mp3MonoEst.capacityTiers.length === 7, 'Must expose 7 capacity tiers');
    const tierHours = mp3MonoEst.capacityTiers.map((t) => t.hours);
    assert.deepEqual(tierHours, [10, 25, 50, 100, 250, 500, 1000]);

    for (const tier of mp3MonoEst.capacityTiers) {
      assert.equal(tier.fitsMp3, true, `${tier.hours}h MP3 should fit on ${Math.round(mp3MonoEst.hostResources.freeDiskBytes / 1024 ** 3)} GB free`);
      assert.ok(tier.tempWorkingBytes < 300 * 1024 * 1024, `${tier.hours}h rolling temp (${(tier.tempWorkingBytes / 1024 ** 2).toFixed(1)} MB) must remain bounded under 300 MB`);
      console.log(
        `  TIER ${String(tier.hours).padStart(4)}h: MP3=${(tier.mp3Bytes / 1024 ** 3).toFixed(2)} GB | WAV24k=${(tier.wavBytes / 1024 ** 3).toFixed(2)} GB | temp=${(tier.tempWorkingBytes / 1024 ** 2).toFixed(1)} MB | fitsMP3=${tier.fitsMp3} | fitsWAV=${tier.fitsWav}`
      );
    }

    const wavStereoEst = estimateProductionResources({
      durationSecOverride: 10 * 3600,
      wordCount: 87_000,
      outputFormat: 'wav',
      sampleRate: 44_100,
      bitDepth: 16,
      channels: 2,
    });
    assert.equal(wavStereoEst.mbPerHour, 635.0, 'WAV 44.1kHz 16-bit stereo must equal 635.0 MB/h');

    // Low-disk blocker check (1000h on 20 GB free must block honestly)
    const tightEst = estimateProductionResources({
      durationSecOverride: 1000 * 3600,
      wordCount: 1000 * 8700,
      outputFormat: 'mp3',
      storageOverrideFreeBytes: 20 * 1024 ** 3,
    });
    assert.equal(tightEst.status, 'blocked');
    assert.equal(tightEst.storageBreakdown?.productionStrategy, 'insufficient_disk');
    console.log(`  PASS: exact MB/h verified (57.6 MP3, 635.0 WAV 44.1k stereo); 1000h on 20 GB blocked honestly (~${tightEst.estimatedMaxSupportedHours}h supported)`);

    // [4-10] Short real audiobook production, interruption dangling tail, checkpoint resume,
    // low-disk pause, final export, HTTP 200 & Range 206 streaming, audio integrity, RSS memory & zero duplication
    console.log('\n[4-10] Real FFmpeg progressive production, crash tail recovery, resume, HTTP Range, integrity, RSS & cleanup');
    const rssBefore = process.memoryUsage().rss;
    const fx = createFixture({
      title: 'Teste Completo Armazenamento Windows',
      segmentCount: 6,
      wordCount: 30,
    });

    const segPaths: string[] = [];
    for (let i = 0; i < 6; i++) {
      const p = path.join(fx.segmentsDir, `seg_${String(i).padStart(4, '0')}.wav`);
      await generateToneWav(p, 1.0, 330 + i * 50);
      const st = fs.statSync(p);
      segPaths.push(p);
      store.updateSegment(fx.segments[i].id, {
        status: 'completed',
        verified: true,
        audioPath: p,
        durationSec: 1.0,
        sizeBytes: st.size,
      });
    }

    const allSegs = store.listSegments(fx.jobId);

    // Batch 1 (segments 0..2)
    const batch1 = await appendSegmentsBatchToProgressiveOutput({
      jobId: fx.jobId,
      segments: allSegs.slice(0, 3),
      pruneCommittedWavs: true,
    });
    assert.equal(batch1.prunedFilesCount, 3, 'Committed WAVs from batch 1 must be pruned after fsync');
    const manifest1 = loadProgressiveManifest(fx.jobId);
    assert.ok(manifest1 && fs.existsSync(manifest1.outputPath));
    const committedAfterBatch1 = manifest1.committedBytes;

    // Simulate interruption / crash leaving garbage dangling bytes
    fs.appendFileSync(manifest1.outputPath, Buffer.alloc(4096, 0xee));
    assert.equal(fs.statSync(manifest1.outputPath).size, committedAfterBatch1 + 4096);

    // Low-disk guard must throw DiskSpaceLowError while preserving checkpoint
    let caughtLowDisk = false;
    try {
      await appendSegmentsBatchToProgressiveOutput({
        jobId: fx.jobId,
        segments: allSegs.slice(3, 6),
        safetyMarginOverrideBytes: 10 * 1024 ** 4, // 10 TB impossible margin
      });
    } catch (err) {
      caughtLowDisk = err instanceof DiskSpaceLowError;
    }
    assert.equal(caughtLowDisk, true, 'Must pause with DiskSpaceLowError when disk space is insufficient');

    // Resume Batch 2 (segments 3..5) — must truncate dangling 4096 bytes & append cleanly
    const batch2 = await appendSegmentsBatchToProgressiveOutput({
      jobId: fx.jobId,
      segments: allSegs.slice(3, 6),
      pruneCommittedWavs: true,
    });
    assert.equal(batch2.prunedFilesCount, 3);

    const summary = getProgressiveCheckpointSummary(fx.jobId);
    assert.equal(summary.committedSegments, 6);
    assert.equal(summary.prunedSegmentFiles, 6);
    assert.equal(summary.storageMode, 'external');

    // Finalize with zero re-encoding
    const finalized = await finalizeProgressiveOutputToMp3({
      jobId: fx.jobId,
      title: 'Teste Completo Armazenamento Windows',
      author: 'Voz de Epona QA',
    });
    const finalDest = finalized.mp3Path;
    assert.ok(finalized.verified && fs.existsSync(finalDest));
    const mp3Check = await verifyFinalMp3(finalDest);
    assert.ok(mp3Check.sizeBytes >= 512, 'Final MP3 must have valid size');
    assert.ok(mp3Check.durationSec >= 5.5 && mp3Check.durationSec <= 6.8, `Expected ~6s, got ${mp3Check.durationSec}s`);
    const dlCheck = verifyDownloadReadyMp3(finalDest);
    assert.equal(dlCheck.ok, true);

    store.updateJobStatus(fx.jobId, {
      status: 'completed',
      finalMp3Path: finalDest,
      finalDurationSec: mp3Check.durationSec,
      finalSizeBytes: mp3Check.sizeBytes,
      finalBitrate: mp3Check.bitrate,
      finalSampleRate: mp3Check.sampleRate,
      finalVerified: true,
      completedAt: new Date().toISOString(),
    });

    const rssAfter = process.memoryUsage().rss;
    const rssDeltaMb = (rssAfter - rssBefore) / 1024 ** 2;
    assert.ok(rssDeltaMb < 120, `RSS delta (${rssDeltaMb.toFixed(1)} MB) must stay small`);

    // Cleanup verification (zero leftover assembly_batches / temp files, never deletes final MP3)
    const cleanup = cleanupVerifiedJobTempFiles(fx.jobId, { pruneSegments: true });
    assert.equal(fs.existsSync(finalDest), true, 'Verified final MP3 must never be deleted by cleanup');
    assert.equal(fs.existsSync(path.join(fx.jobDir, 'assembly_batches')), false);

    // Real HTTP 200 & Range 206 streaming + /api/storage/volumes endpoint test
    const app = express();
    app.use(express.json());
    app.use('/api', createApiRouter());
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = (server as unknown as http.Server).address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const volRes = await fetch(`${baseUrl}/api/storage/volumes`);
    assert.equal(volRes.status, 200);
    const volJson = (await volRes.json()) as { volumes: unknown[] };
    assert.ok(volJson.volumes.length >= 1);

    const fullRes = await fetch(`${baseUrl}/api/jobs/${fx.jobId}/download`);
    assert.equal(fullRes.status, 200);
    const fullBytes = (await fullRes.arrayBuffer()).byteLength;
    assert.equal(fullBytes, mp3Check.sizeBytes);

    const rangeRes = await fetch(`${baseUrl}/api/jobs/${fx.jobId}/download`, {
      headers: { Range: 'bytes=0-1023' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal((await rangeRes.arrayBuffer()).byteLength, 1024);

    // [11] Non-destructive migration preserving existing files & refusing silent overwrite
    console.log('\n[11] Non-destructive folder migration & overwrite safety');
    const migSourceFile = path.join(fx.jobDir, 'audiobook.mp3');
    fs.copyFileSync(finalDest, migSourceFile);
    const mig1 = migrateJobsToExternalStorage(migrateTarget, { allowOverwrite: false });
    assert.equal(mig1.ok, true, 'Migration must succeed');
    if (mig1.ok) {
      assert.ok(mig1.result.copiedFiles >= 1);
      assert.equal(mig1.result.errors.length, 0);
      assert.ok(fs.existsSync(migSourceFile), 'Original source file MUST remain untouched after migration');
      const migratedFile = path.join(migrateTarget, 'jobs', fx.jobId, 'audiobook.mp3');
      assert.ok(fs.existsSync(migratedFile));
      assert.equal(fs.statSync(migratedFile).size, fs.statSync(migSourceFile).size);

      // Re-run migration without overwrite — must skip existing file cleanly!
      const mig2 = migrateJobsToExternalStorage(migrateTarget, { allowOverwrite: false });
      assert.equal(mig2.ok, true);
      if (mig2.ok) {
        assert.ok(mig2.result.skippedFiles >= 1, 'Second migration must skip existing files without overwriting');
      }
      console.log(
        `  PASS: migrated ${mig1.result.copiedFiles} file(s) (${mig1.result.copiedBytes} B), originals kept intact, re-run skipped ${mig2.ok ? mig2.result.skippedFiles : 0} existing file(s)`
      );
    }

    // [12] Existing feature preservation: soundtrack sync end-alignment
    console.log('\n[12] Existing soundtrack sync preservation');
    const mixDir = makeTempDir('epona_win_mix_');
    const voiceMp3 = path.join(mixDir, 'voice.mp3');
    const mixedOut = path.join(mixDir, 'mixed.mp3');
    fs.copyFileSync(finalDest, voiceMp3);
    const voiceDur = mp3Check.durationSec;
    const mixRes = await mixAudiobookWithSoundtrack({
      voiceMp3Path: voiceMp3,
      outputMp3Path: mixedOut,
      title: 'Mix Sync Windows Test',
      author: 'Voz de Epona QA',
      cues: [
        {
          cueIndex: 0,
          trackId: 'universal_horizonte_sereno',
          trackTitle: 'Horizonte Sereno',
          categoryId: 'universal',
          startSec: 0,
          endSec: voiceDur,
          durationSec: voiceDur,
          chapterTitle: 'Capítulo 1',
          arcLabel: 'Abertura',
          reason: 'Teste de sincronia real',
          confidence: 0.95,
        },
      ],
      config: {
        enabled: true,
        mode: 'suave',
        intensityPreset: 'equilibrada',
        categoryId: 'universal',
        selectedTrackId: 'universal_horizonte_sereno',
        continuityMode: 'faixa_unica',
        transitionStyle: 'cruzamento_suave',
        transitionSec: 2.0,
        voiceVolumeDb: 0,
        musicVolumeDb: -8,
        duckingIntensity: 0.5,
        vocalPresenceCarve: true,
        introFadeSec: 0.8,
        outroFadeSec: 1.5,
        minCueSpanSec: 5,
      },
    });
    assert.equal(mixRes.status, 'applied', 'Soundtrack mix must apply cleanly');
    const mixedCheck = await verifyFinalMp3(mixedOut);
    const driftSec = Math.abs(mixedCheck.durationSec - voiceDur);
    assert.ok(mixedCheck.sizeBytes >= 512);
    assert.ok(driftSec <= 0.35, `Soundtrack drift (${driftSec.toFixed(3)}s) must be <= 0.35s`);
    console.log(
      `  PASS: mixed=${mixedCheck.durationSec.toFixed(3)}s vs voice=${voiceDur.toFixed(3)}s (drift=${driftSec.toFixed(3)}s, status=${mixRes.status})`
    );

    console.log(
      `\n  PASS [4-10]: dur=${mp3Check.durationSec.toFixed(2)}s, size=${mp3Check.sizeBytes} B, HTTP 200 & Range 206 OK, RSS delta=${rssDeltaMb.toFixed(1)} MB, cleanup freed=${cleanup.freedBytes} B`
    );
    console.log('\n=== ALL 12 CHECKS PASSED ===');
  } finally {
    if (server) {
      await new Promise<void>((resolve) => (server as http.Server).close(() => resolve()));
    }
    store.saveStorageSettings({
      externalStoragePath: originalSettings.externalStoragePath,
      autoPruneCommittedSegments: originalSettings.autoPruneCommittedSegments,
      exportMode: originalSettings.exportMode,
      safetyMarginBytes: originalSettings.safetyMarginBytes,
    });
    for (const jobId of createdJobIds) {
      try {
        store.deleteJob(jobId);
      } catch {
        // ignore
      }
      const d = path.join(process.cwd(), 'data', 'jobs', jobId);
      if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
    }
    for (const bookId of createdBookIds) {
      try {
        store.deleteBook(bookId);
      } catch {
        // ignore
      }
      const d = path.join(process.cwd(), 'data', 'books', bookId);
      if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
    }
    for (const dir of tempDirs) {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

runTests().catch((err) => {
  console.error('\nTEST FAILED:', err);
  process.exit(1);
});
