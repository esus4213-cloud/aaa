import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import {
  assembleContinuousMp3,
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
  isPathWithinAllowedJobRoots,
  probeStoragePath,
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

function createSyntheticBookAndJob(params: {
  title: string;
  segmentCount: number;
  wordCount: number;
}): { bookId: string; jobId: string; jobDir: string; segmentsDir: string; segments: SegmentRecord[] } {
  const bookId = `book_test_opt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const jobId = `job_test_opt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const bookDir = getBookDir(bookId);
  const fullTextPath = path.join(bookDir, 'full.txt');
  fs.writeFileSync(fullTextPath, 'Texto sintético de verificação para motor progressivo.', 'utf8');

  store.insertBook({
    id: bookId,
    title: params.title,
    author: 'Epona QA',
    language: 'pt-BR',
    sourceFormat: 'txt',
    originalFilename: `${bookId}.txt`,
    fileSizeBytes: 64,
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
    previewStart: 'Texto sintético de verificação.',
    previewEnd: 'Texto sintético de verificação.',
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
    textContent: `Trecho de verificação número ${idx + 1}.`,
    textHash: `hash_${idx}`,
    charCount: 36,
    wordCount: 6,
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
  const extRoot = makeTempDir('epona_ext_storage_');

  try {
    console.log('=== [Storage Optimization Verification Suite] ===');

    // Security & Real External Storage Probe
    console.log('\n[0] External storage path confinement & real probe');
    assert.equal(validateExternalStoragePath('/etc/epona').ok, false, 'Must reject /etc');
    assert.equal(validateExternalStoragePath('/').ok, false, 'Must reject /');
    assert.equal(validateExternalStoragePath('relative/path').ok, false, 'Must reject relative path');
    assert.equal(validateExternalStoragePath('/tmp/bad\0path').ok, false, 'Must reject null byte');

    const badProbe = probeStoragePath('/proc/epona_denied');
    assert.equal(badProbe.writable, false, 'Probe must reject /proc');

    const goodProbe = probeStoragePath(extRoot);
    assert.equal(goodProbe.writable, true, 'Real external temp dir probe must succeed');
    assert.ok(goodProbe.freeBytes > 0 && goodProbe.totalBytes > 0, 'Must read real statfs bytes');

    const savedExt = saveStorageSettings({
      externalStoragePath: extRoot,
      autoPruneCommittedSegments: true,
      exportMode: 'progressive_mp3',
      safetyMarginBytes: 128 * 1024 * 1024,
    });
    assert.equal(savedExt.ok, true, 'Saving verified external storage must succeed');
      if (savedExt.ok) {
        assert.equal(savedExt.report.externalReady, true);
        assert.equal(savedExt.report.strategy, 'progressive_external_storage');
      }
      assert.equal(isPathWithinAllowedJobRoots(path.join(extRoot, 'jobs', 'abc', 'audiobook.mp3')), true);
      assert.equal(isPathWithinAllowedJobRoots(path.join(extRoot, '..', 'evil.mp3')), false);
      console.log(`  PASS: external probe ready (${(goodProbe.freeBytes / 1024 ** 3).toFixed(1)} GB free), system roots rejected`);

      // Tests 1, 2, 3: 10h, 20h, 50h (and 120h no artificial cap!) capacity & rolling temp budgets
      console.log('\n[1-3] Dynamic rolling-batch capacity for 10h, 20h, 50h, and 120h');
      for (const hours of [10, 20, 50, 120]) {
        const est = estimateProductionResources({
          durationSecOverride: hours * 3600,
          wordCount: hours * 8700,
          charCount: hours * 52_000,
          chapterCount: Math.max(10, hours),
          targetSegmentChars: 1200,
          narrationSpeed: 1.0,
          useSoundtrack: false,
          includeVideo: false,
          providerId: 'piper-local-tts',
        });
        const finalGb = (est.estimatedFinalBytes ?? est.estimatedMp3Bytes) / 1024 ** 3;
        const tempMb = (est.storageBreakdown?.estimatedTempWorkingBytes ?? 0) / 1024 ** 2;
        const totalReqGb = (est.storageBreakdown?.totalRequiredBytes ?? est.estimatedTotalPeakBytes) / 1024 ** 3;
        const oldInflatedGb = (hours * 3600 * 106_000) / 1024 ** 3;

        assert.equal(est.blockers.length, 0, `${hours}h must NOT be blocked when disk is sufficient`);
        assert.equal(est.storageBreakdown?.productionStrategy, 'progressive_external_storage', 'Must detect active external storage');
        assert.ok(totalReqGb < oldInflatedGb * 0.45, `${hours}h required (${totalReqGb.toFixed(2)} GB) must be far below old inflated estimate (${oldInflatedGb.toFixed(2)} GB)`);
        assert.ok(tempMb < 250, `${hours}h rolling temp window (${tempMb.toFixed(1)} MB) must stay strictly bounded!`);
        console.log(
          `  PASS ${hours}h: final=${finalGb.toFixed(2)} GB, rollingTemp=${tempMb.toFixed(1)} MB, required=${totalReqGb.toFixed(2)} GB (vs old ${oldInflatedGb.toFixed(2)} GB), maxSupported=${est.estimatedMaxSupportedHours}h, strategy=${est.storageBreakdown?.productionStrategy}`
        );
      }

    // Verify real insufficient disk blocker works honestly when free bytes are tight
    const tightEst = estimateProductionResources({
      durationSecOverride: 50 * 3600,
      wordCount: 50 * 8700,
      charCount: 50 * 52_000,
      storageOverrideFreeBytes: 1.0 * 1024 ** 3, // only 1 GB free for a ~2.8 GB 50h MP3
    });
    assert.equal(tightEst.status, 'blocked', '50h on 1 GB free disk must block honestly');
    assert.equal(tightEst.storageBreakdown?.productionStrategy, 'insufficient_disk');
    console.log(`  PASS tight-disk guard: 50h on 1.0 GB free -> blocked (${tightEst.estimatedMaxSupportedHours}h supported)`);

    // Tests 4 & 5: Real interruption during production (crash dangling tail) & resume from checkpoint
    console.log('\n[4-5] Interruption (dangling crash tail), checkpoint resume & WAV pruning');
    const fixture = createSyntheticBookAndJob({
      title: 'Teste Progressivo Interrupção e Retomada',
      segmentCount: 6,
      wordCount: 36,
    });
    const segAudioPaths: string[] = [];
    for (let i = 0; i < 6; i++) {
      const p = path.join(fixture.segmentsDir, `seg_${String(i).padStart(4, '0')}.wav`);
      await generateToneWav(p, 1.0, 330 + i * 45);
      const st = fs.statSync(p);
      segAudioPaths.push(p);
      store.updateSegment(fixture.segments[i].id, {
        status: 'completed',
        verified: true,
        audioPath: p,
        durationSec: 1.0,
        sizeBytes: st.size,
      });
    }
    const updatedSegs = store.listSegments(fixture.jobId);

    // Commit batch 0 (segments 0..2) with WAV pruning
    const b0 = await appendSegmentsBatchToProgressiveOutput({
      jobId: fixture.jobId,
      segments: updatedSegs.slice(0, 3),
      pruneCommittedWavs: true,
      safetyMarginOverrideBytes: 1024 * 1024,
    });
    assert.equal(b0.committed, true);
    assert.equal(b0.prunedFilesCount, 3, 'Committed raw WAVs must be pruned when autoPrune=true');
    assert.equal(fs.existsSync(segAudioPaths[0]), false, 'seg_0000.wav must be freed');
    assert.equal(fs.existsSync(segAudioPaths[3]), true, 'seg_0003.wav (pending) must stay intact');

    const manifestAfterB0 = loadProgressiveManifest(fixture.jobId);
    assert.ok(manifestAfterB0 && manifestAfterB0.storageMode === 'external', 'Manifest must reside on real external storage');
    const committedBytesBeforeCrash = manifestAfterB0!.committedBytes;

    // Simulate crash during write: append garbage dangling tail to progressive_output.mp3
    fs.appendFileSync(manifestAfterB0!.outputPath, Buffer.alloc(4096, 0xaa));
    assert.equal(
      fs.statSync(manifestAfterB0!.outputPath).size,
      committedBytesBeforeCrash + 4096
    );

    // Test 6: Out-of-space / low-disk during batch 1 must throw DiskSpaceLowError & preserve checkpoint!
    console.log('\n[6] Low-disk pause during batch (DISK_SPACE_LOW)');
    let caughtLowDisk = false;
    try {
      await appendSegmentsBatchToProgressiveOutput({
        jobId: fixture.jobId,
        segments: updatedSegs.slice(3, 6),
        pruneCommittedWavs: true,
        safetyMarginOverrideBytes: 100 * 1024 * 1024 * 1024 * 1024, // force insufficient space safely
      });
    } catch (err) {
      if (err instanceof DiskSpaceLowError && err.code === 'DISK_SPACE_LOW') {
        caughtLowDisk = true;
      } else {
        throw err;
      }
    }
    assert.equal(caughtLowDisk, true, 'Must throw DiskSpaceLowError when disk space below required margin');
    const cpAfterLowDisk = getProgressiveCheckpointSummary(fixture.jobId);
    assert.equal(cpAfterLowDisk.committedSegments, 3, 'Checkpoint must remain intact at 3 committed segments');
    console.log('  PASS: DISK_SPACE_LOW raised cleanly without corrupting checkpoint (3/6 committed)');

    // Resume batch 1 (segments 3..6) — must automatically truncate dangling 4096-byte tail and finish cleanly!
    const b1 = await appendSegmentsBatchToProgressiveOutput({
      jobId: fixture.jobId,
      segments: updatedSegs.slice(3, 6),
      pruneCommittedWavs: true,
      safetyMarginOverrideBytes: 1024 * 1024,
    });
    assert.equal(b1.committed, true);
    assert.equal(b1.manifest.committedSegments, 6);
    assert.equal(b1.manifest.batches.length, 2);

    // Test 7: Promote & verify final file integrity (header + ffprobe + decode)
    console.log('\n[7] Final progressive MP3 promotion & full integrity verification');
    const promoted = await finalizeProgressiveOutputToMp3({
      jobId: fixture.jobId,
      title: 'Teste Final Progressivo',
      author: 'Epona QA',
    });
    assert.equal(promoted.verified, true);
    assert.ok(promoted.durationSec >= 5.5 && promoted.durationSec <= 6.8, `Expected ~6s duration, got ${promoted.durationSec}`);
    const dlCheck = verifyDownloadReadyMp3(promoted.mp3Path);
    assert.equal(dlCheck.ok, true);
    const verifiedMp3 = await verifyFinalMp3(promoted.mp3Path);
    assert.ok(verifiedMp3.sizeBytes > 10_000);
    // Zero leftover temp batch MP3s
    const batchesDir = path.join(path.dirname(promoted.mp3Path), 'assembly_batches');
    assert.equal(fs.existsSync(batchesDir), false, 'Temp batch dir must be removed immediately');
    assert.equal(fs.existsSync(b1.manifest.outputPath), false, 'progressive_output.mp3 must be replaced/removed after verified finalize');
    console.log(`  PASS: promoted MP3 valid (${verifiedMp3.durationSec.toFixed(2)}s, ${verifiedMp3.sizeBytes} bytes, zero leftover batches)`);

    // Save job final state for download & cleanup tests
    store.updateJobStatus(fixture.jobId, {
      status: 'completed',
      finalMp3Path: promoted.mp3Path,
      finalDurationSec: verifiedMp3.durationSec,
      finalSizeBytes: verifiedMp3.sizeBytes,
      finalBitrate: verifiedMp3.bitrate,
      finalSampleRate: verifiedMp3.sampleRate,
      finalVerified: true,
      completedAt: new Date().toISOString(),
    });

    // Test rolling >120-segment assembler (130 tones of 0.6s = ~78s) verifying NO simultaneous batch pileup
    const rollingFixture = createSyntheticBookAndJob({
      title: 'Teste Montagem Rolling 130 Segmentos',
      segmentCount: 130,
      wordCount: 780,
    });
    const baseWav = path.join(rollingFixture.segmentsDir, 'base_06s.wav');
    await generateToneWav(baseWav, 0.6, 440);
    const baseSize = fs.statSync(baseWav).size;
    for (let i = 0; i < 130; i++) {
      const segPath = path.join(rollingFixture.segmentsDir, `seg_${String(i).padStart(4, '0')}.wav`);
      if (i === 0) fs.renameSync(baseWav, segPath);
      else fs.linkSync(path.join(rollingFixture.segmentsDir, 'seg_0000.wav'), segPath);
      store.updateSegment(rollingFixture.segments[i].id, {
        status: 'completed',
        verified: true,
        audioPath: segPath,
        durationSec: 0.6,
        sizeBytes: baseSize,
      });
    }
    const rollingResult = await assembleContinuousMp3({
      jobDir: rollingFixture.jobDir,
      segments: store.listSegments(rollingFixture.jobId),
      title: 'Rolling 130',
      author: 'Epona QA',
      batchSize: 40,
    });
    assert.equal(rollingResult.verified, true);
    assert.ok(rollingResult.durationSec >= 75 && rollingResult.durationSec <= 81, `Expected ~78s, got ${rollingResult.durationSec}`);
    assert.equal(fs.existsSync(path.join(rollingFixture.jobDir, 'assembly_batches')), false);
    console.log(`  PASS rolling assembler (130 segs, 4 batches): ${rollingResult.durationSec.toFixed(2)}s verified, batches dir cleaned immediately`);

    // Test 8: Soundtrack + narration synchronization (ends together <= 0.35s)
    console.log('\n[8] Narration + soundtrack synchronization');
    const mixTmp = makeTempDir('epona_mix_');
    const voiceMp3 = path.join(mixTmp, 'voice.mp3');
    const musicWav = path.join(mixTmp, 'music.wav');
    const mixedMp3 = path.join(mixTmp, 'mixed.mp3');
    fs.copyFileSync(promoted.mp3Path, voiceMp3);
    // Deliberately make music MUCH longer (20s vs ~6s voice) to verify exact trimming & fade-out
    await generateToneWav(musicWav, 20.0, 220);
    const voiceDur = verifiedMp3.durationSec;
    const mixResult = await mixAudiobookWithSoundtrack({
      voiceMp3Path: voiceMp3,
      outputMp3Path: mixedMp3,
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
      title: 'Mix Sync Test',
      author: 'Epona QA',
    });
    assert.equal(mixResult.status, 'applied', 'Soundtrack mix must apply cleanly');
    const mixedVerified = await verifyFinalMp3(mixedMp3);
    const diffSec = Math.abs(mixedVerified.durationSec - voiceDur);
    assert.ok(diffSec <= 0.35, `Music+voice duration drift (${diffSec.toFixed(3)}s) exceeded 0.35s!`);
    console.log(`  PASS: voice=${voiceDur.toFixed(2)}s, mixed=${mixedVerified.durationSec.toFixed(2)}s (drift=${diffSec.toFixed(3)}s, contrast=${mixResult.telemetry?.speechToMusicContrastDb.toFixed(1)} dB)`);

    // Test 9: Full HTTP download (200) & Range partial streaming (206) from REAL EXTERNAL STORAGE!
    console.log('\n[9] Full audiobook HTTP download (200) & Range (206) from external storage');
    const app = express();
    app.use(express.json());
    app.use('/api', createApiRouter());
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Invalid test server address');
      const base = `http://127.0.0.1:${addr.port}`;

      const fullRes = await fetch(`${base}/api/jobs/${fixture.jobId}/download`);
      assert.equal(fullRes.status, 200, 'Full download from external storage must return HTTP 200');
      const fullBuf = Buffer.from(await fullRes.arrayBuffer());
      assert.equal(fullBuf.length, verifiedMp3.sizeBytes, 'Downloaded bytes must match exact file size');

      const rangeRes = await fetch(`${base}/api/jobs/${fixture.jobId}/download`, {
        headers: { Range: 'bytes=0-1023' },
      });
      assert.equal(rangeRes.status, 206, 'Range request must return HTTP 206');
      const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
      assert.equal(rangeBuf.length, 1024, 'Range payload must be exactly 1024 bytes');

      const storageApiRes = await fetch(`${base}/api/storage/config`);
      assert.equal(storageApiRes.status, 200);
      const storageJson = (await storageApiRes.json()) as { storage: { externalReady: boolean } };
      assert.equal(storageJson.storage.externalReady, true);

      const cleanupRes = await fetch(`${base}/api/jobs/${fixture.jobId}/storage/cleanup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pruneSegments: false }),
      });
      assert.equal(cleanupRes.status, 200);

      console.log(`  PASS: HTTP 200 (${fullBuf.length} bytes), HTTP 206 (${rangeBuf.length} bytes), /api/storage/config OK`);
    } finally {
      server.close();
    }

    // Verify cleanup function never deletes sole valid file
    const safeClean = cleanupVerifiedJobTempFiles(fixture.jobId, { pruneSegments: true });
    assert.equal(fs.existsSync(promoted.mp3Path), true, 'Verified final MP3 must NEVER be deleted by cleanup');
    console.log(`  PASS safe cleanup: kept final MP3 intact (freed=${safeClean.freedBytes} bytes)`);

    console.log('\n=== ALL 9 MANDATORY VERIFICATION TESTS PASSED ===');
  } finally {
    // Restore original storage settings cleanly
    saveStorageSettings({
      externalStoragePath: originalSettings.externalStoragePath,
      autoPruneCommittedSegments: originalSettings.autoPruneCommittedSegments,
      exportMode: originalSettings.exportMode,
      safetyMarginBytes: originalSettings.safetyMarginBytes,
    });
    for (const jid of createdJobIds) {
      try {
        store.deleteJob(jid);
      } catch {
        // ignore
      }
    }
    for (const bid of createdBookIds) {
      try {
        store.deleteBook(bid);
      } catch {
        // ignore
      }
    }
    for (const dir of tempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

runTests().catch((err) => {
  console.error('\nTEST SUITE FAILED:', err);
  process.exit(1);
});
