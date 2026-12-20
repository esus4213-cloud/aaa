import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import express from 'express';
import { getJobDir, store, writeFileAtomic } from '../server/db.ts';
import { verifyDownloadReadyMp3, verifyFinalMp3 } from '../server/audio/mp3Assembler.ts';
import {
  FfmpegUnavailableError,
  configureFfmpegPath,
  getActiveFfmpegChildCount,
  getFfmpegDiagnostics,
  initializeFfmpegResolver,
  isFfmpegEnoentError,
  recoverFfmpegExecutable,
  runFfmpeg,
  setFfmpegTestOverrideForTest,
} from '../server/media/ffmpegResolver.ts';
import { createApiRouter } from '../server/routes/api.ts';
import {
  loadValidProductionCheckpoint,
  saveProductionCheckpoint,
} from '../server/storage/checkpointManager.ts';
import { cleanupVerifiedJobTempFiles } from '../server/storage/storageManager.ts';
import type { TtsProviderAdapter } from '../server/tts/providers.ts';
import {
  generateDefaultBookCoverPng,
  getVideoCapabilities,
  renderStaticCoverVideo,
  verifyDownloadReadyMp4,
  verifyFinalMp4,
} from '../server/video/ffmpegEngine.ts';
import { JobRunner } from '../server/worker/jobRunner.ts';

const createdBookIds: string[] = [];
const createdJobIds: string[] = [];
const tempDirs: string[] = [];
let originalConfiguredFfmpegPath: string | null = null;

async function makeValidToneWavBuffer(freqHz: number, durationSec: number): Promise<Buffer> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epona_ff_e2e_wav_'));
  tempDirs.push(tmpDir);
  const outPath = path.join(tmpDir, `tone_${freqHz}.wav`);
  await runFfmpeg([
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
  return fs.readFileSync(outPath);
}

function createFixtureBookAndJob(title: string, segmentCount: number, providerId = 'test-e2e-tts') {
  const bookId = `book_ff_${crypto.randomUUID().slice(0, 8)}`;
  const jobId = `job_ff_${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  createdBookIds.push(bookId);
  createdJobIds.push(jobId);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epona_ff_e2e_book_'));
  tempDirs.push(tmpDir);
  const textPath = path.join(tmpDir, 'book.txt');
  const fullText = Array.from(
    { length: segmentCount },
    (_, i) => `Capítulo ${i + 1}: trecho literário de verificação contínua e checkpoint durável.`
  ).join('\n\n');
  writeFileAtomic(textPath, fullText);

  store.insertBook({
    id: bookId,
    title,
    author: 'Epona Testes',
    language: 'pt-BR',
    sourceFormat: 'txt',
    originalFilename: 'e2e.txt',
    fileSizeBytes: Buffer.byteLength(fullText),
    extractionMethod: 'native',
    ocrUsed: false,
    wordCount: segmentCount * 10,
    charCount: fullText.length,
    estimatedPages: 1,
    validationStatus: 'valid',
    validationWarnings: [],
    textHash: crypto.createHash('sha256').update(fullText).digest('hex'),
    fullTextPath: textPath,
    chapters: [{ index: 0, title: 'Capítulo 1', charOffset: 0, wordCount: segmentCount * 10 }],
    previewStart: fullText.slice(0, 80),
    previewEnd: fullText.slice(-80),
    createdAt: now,
  });

  store.createJobWithSegments(
    {
      id: jobId,
      bookId,
      providerId,
      originalProviderId: providerId,
      allowFreeFallback: false,
      voiceId: 'voz-e2e',
      voiceName: 'Voz E2E',
      narrationStyle: 'literario',
      status: 'queued',
      totalSegments: segmentCount,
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
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    },
    Array.from({ length: segmentCount }, (_, idx) => {
      const t = `Fragmento ${idx + 1}: narrativa preservada para validação completa.`;
      return {
        id: `${jobId}_seg_${idx}`,
        jobId,
        segmentIndex: idx,
        chapterTitle: idx < 2 ? 'Capítulo 1' : 'Capítulo 2',
        textContent: t,
        textHash: crypto.createHash('sha256').update(t).digest('hex'),
        charCount: t.length,
        wordCount: t.split(/\s+/).length,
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
      };
    })
  );

  return { bookId, jobId };
}

async function waitForJob(
  jobId: string,
  predicate: (status: string) => boolean,
  timeoutMs = 20_000
) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const j = store.getJob(jobId);
    if (j && predicate(j.status)) return j;
    await new Promise((r) => setTimeout(r, 60));
  }
  const last = store.getJob(jobId);
  throw new Error(
    `Timeout waiting for job ${jobId} (status=${last?.status}, completed=${last?.completedSegments}/${last?.totalSegments}, error=${last?.errorMessage})`
  );
}

async function httpRequestBuffer(url: string, headers?: Record<string, string>) {
  return await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>(
    (resolve, reject) => {
      const req = http.get(url, { headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      });
      req.on('error', reject);
    }
  );
}

after(() => {
  setFfmpegTestOverrideForTest(null);
  store.saveFfmpegSettings({ configuredPath: originalConfiguredFfmpegPath });
  for (const jobId of createdJobIds) {
    try {
      store.deleteJob(jobId);
    } catch {
      // ignore
    }
    try {
      fs.rmSync(getJobDir(jobId), { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  for (const bookId of createdBookIds) {
    try {
      store.deleteBook(bookId);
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
});

test('17-point FFmpeg resolution, ENOENT checkpoint preservation, zero-re-narration resume, MP3/MP4 validation, HTTP Range 206 & cleanup', async () => {
  originalConfiguredFfmpegPath = store.getFfmpegSettings().configuredPath;

  // [1] [2] [3] Clean initialization + priority detection + real -version execution
  const initialDiag = await initializeFfmpegResolver();
  assert.equal(initialDiag.found, true, 'FFmpeg must be auto-detected on host');
  assert.equal(initialDiag.ffprobeFound, true, 'FFprobe must be auto-detected on host');
  assert.equal(initialDiag.verificationStatus, 'verified');
  assert.equal(initialDiag.integrityOk, true);
  assert.equal(initialDiag.executablePermissionOk, true);
  assert.equal(initialDiag.compatible, true);
  assert.equal(initialDiag.cwdValid, true);
  assert.ok(initialDiag.executablePath && path.isAbsolute(initialDiag.executablePath));
  assert.ok(initialDiag.version && /ffmpeg/i.test(initialDiag.version), 'Real -version response must be captured');
  assert.ok(initialDiag.checkedCandidates.length >= 1, 'Priority candidate audit list must be populated');

  const verOut = await runFfmpeg(['-version']);
  assert.ok(/ffmpeg version/i.test(verOut.stdout), 'runFfmpeg(-version) must execute real binary');

  // Generate real short WAV fixtures using FFmpeg
  const wavToneA = await makeValidToneWavBuffer(440, 1.4);
  const wavToneB = await makeValidToneWavBuffer(523.25, 1.4);

  // [4] [5] [6] Short single WAV + multi-segment WAVs + atomic checkpoint save
  const { jobId } = createFixtureBookAndJob('E2E FFmpeg Recovery & Assembly', 4);
  let synthCallCount = 0;

  const adapter: TtsProviderAdapter = {
    id: 'test-e2e-tts',
    async synthesize(req) {
      synthCallCount++;
      return {
        audioBuffer: req.segmentIndex % 2 === 0 ? wavToneA : wavToneB,
        extension: 'wav',
        sampleRate: 24000,
      };
    },
  };

  const runner = new JobRunner({
    providerRegistry: { 'test-e2e-tts': adapter },
    pacingMs: 5,
  });

  // [7] [8] Intentional interruption mid-narration & checkpoint verification
  {
    const partialAdapter: TtsProviderAdapter = {
      id: 'test-e2e-tts',
      async synthesize(req) {
        if (req.segmentIndex >= 2) {
          throw new Error('Interrupção intencional após 2 segmentos');
        }
        synthCallCount++;
        return { audioBuffer: wavToneA, extension: 'wav', sampleRate: 24000 };
      },
    };
    const partialRunner = new JobRunner({
      providerRegistry: { 'test-e2e-tts': partialAdapter },
      pacingMs: 5,
    });
    await partialRunner.processJob(jobId);

    const midJob = store.getJob(jobId)!;
    assert.equal(midJob.completedSegments, 2, 'First 2 WAV segments must be saved cleanly');
    const cpMid = loadValidProductionCheckpoint(jobId);
    assert.equal(cpMid.source, 'primary');
    assert.equal(cpMid.checkpoint?.savedSegmentsCount, 2);
    assert.ok(fs.existsSync(path.join(getJobDir(jobId), 'production_checkpoint.json')));
    assert.ok(fs.existsSync(path.join(getJobDir(jobId), 'production_checkpoint.bak.json')));
  }

  // [9] Inject controlled spawn ffmpeg ENOENT during conversion/assembly after all 4 WAV segments exist
  let detectedRealFfmpegPath = initialDiag.executablePath!;
  try {
    setFfmpegTestOverrideForTest({
      mode: 'force_missing',
      reason: 'spawn ffmpeg ENOENT (simulado em teste controlado)',
    });

    const missingDiag = await getFfmpegDiagnostics(true);
    assert.equal(missingDiag.found, false);
    assert.equal(missingDiag.verificationStatus, 'missing');
    assert.equal(missingDiag.lastErrorCode, 'FFMPEG_ENOENT');
    assert.equal(isFfmpegEnoentError(new FfmpegUnavailableError('ffmpeg', missingDiag)), true);

    await runner.resumeJob(jobId);
    const pausedJob = await waitForJob(
      jobId,
      (s) => s === 'paused_ffmpeg' || s === 'completed' || s === 'failed' || s === 'paused_error'
    );

    assert.equal(pausedJob.status, 'paused_ffmpeg', 'Job must transition cleanly to paused_ffmpeg on FFMPEG_ENOENT');
    assert.equal(pausedJob.errorCode, 'FFMPEG_ENOENT');
    assert.equal(pausedJob.completedSegments, 4, 'All 4 WAV segments must remain preserved');
    assert.equal(pausedJob.stageStates?.narration, 'done', 'Narration stage stays done');
    assert.equal(pausedJob.stageStates?.wavRecording, 'done', 'WAV recording stage stays done');
    assert.equal(pausedJob.stageStates?.conversion, 'waiting_ffmpeg', 'Conversion stage waits for FFmpeg');
    assert.equal(pausedJob.stageStates?.assembly, 'waiting_ffmpeg', 'Assembly stage waits for FFmpeg');

    // Verify all 4 WAV segment files exist physically on disk
    const segs = store.listSegments(jobId);
    assert.equal(segs.length, 4);
    for (const seg of segs) {
      assert.equal(seg.verified, true);
      assert.ok(seg.audioPath && fs.existsSync(seg.audioPath), `WAV segment ${seg.segmentIndex} must exist on disk`);
    }

    // Verify atomic checkpoint still intact and readable
    saveProductionCheckpoint(jobId);
    const cpPaused = loadValidProductionCheckpoint(jobId);
    assert.equal(cpPaused.source, 'primary');
    assert.equal(cpPaused.checkpoint?.savedSegmentsCount, 4);
    assert.equal(cpPaused.checkpoint?.stageStates?.conversion, 'waiting_ffmpeg');
  } finally {
    // [10] Clear forced failure & configure/recover real FFmpeg executable
    setFfmpegTestOverrideForTest(null);
  }

  const configuredDiag = await configureFfmpegPath(detectedRealFfmpegPath);
  assert.equal(configuredDiag.found, true);
  assert.equal(configuredDiag.sourcePriority, 'app_config');
  assert.equal(configuredDiag.executablePath, path.resolve(detectedRealFfmpegPath));

  const recoveredDiag = await recoverFfmpegExecutable();
  assert.equal(recoveredDiag.found, true);

  // [11] [12] [13] Resume paused_ffmpeg job WITHOUT re-narrating any segment & assemble verified MP3
  synthCallCount = 0;
  const resumedIds = await runner.resumePausedFfmpegJobs();
  assert.ok(resumedIds.includes(jobId), 'resumePausedFfmpegJobs must pick up paused_ffmpeg job');

  const completedJob = await waitForJob(
    jobId,
    (s) => s === 'completed' || s === 'failed' || s === 'paused_error' || s === 'paused_ffmpeg'
  );
  assert.equal(synthCallCount, 0, 'CRITICAL: Resuming assembly after FFmpeg recovery must NOT re-narrate any segments!');

  assert.equal(completedJob.status, 'completed');
  assert.equal(completedJob.finalVerified, true);
  assert.ok(completedJob.finalMp3Path && fs.existsSync(completedJob.finalMp3Path));
  assert.equal(completedJob.stageStates?.conversion, 'done');
  assert.equal(completedJob.stageStates?.assembly, 'done');
  assert.equal(completedJob.stageStates?.finalization, 'done');

  const verifiedMp3 = await verifyFinalMp3(completedJob.finalMp3Path!);
  assert.ok(verifiedMp3.durationSec >= 5.0, `Expected combined MP3 >= 5s, got ${verifiedMp3.durationSec}`);
  assert.ok(verifiedMp3.sizeBytes > 4096);
  const readyCheck = verifyDownloadReadyMp3(completedJob.finalMp3Path!);
  assert.equal(readyCheck.ok, true);

  // [14] [15] Generate editorial default cover PNG + real MP4 video & verify MP4 integrity
  const videoWorkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'epona_ff_video_'));
  tempDirs.push(videoWorkRoot);
  const videoCaps = await getVideoCapabilities(videoWorkRoot);
  assert.equal(videoCaps.ffmpegAvailable, true);
  assert.equal(videoCaps.ffprobeAvailable, true);

  const coversDir = path.join(videoWorkRoot, 'covers');
  const coverRec = await generateDefaultBookCoverPng({
    coversDir,
    title: completedJob.bookTitle || 'Epona E2E',
    author: 'Epona Testes',
    genre: 'fantasia',
    visualStyle: 'static_cover',
    capabilities: videoCaps,
  });
  const coverPngPath = path.join(coversDir, `${coverRec.id}.png`);
  assert.ok(fs.existsSync(coverPngPath) && fs.statSync(coverPngPath).size > 1024);

  const videoOutDir = path.join(videoWorkRoot, 'render');
  const mp4Res = await renderStaticCoverVideo({
    videoDir: videoOutDir,
    coverPath: coverPngPath,
    sourceMp3Path: completedJob.finalMp3Path!,
    width: 1280,
    height: 720,
    framingMode: 'fill',
    visualStyle: 'static_cover',
    subtitlesEnabled: false,
    overlayOptions: {
      showTitle: true,
      showAuthor: true,
      showNarrator: false,
      showCollection: false,
      showBrandMark: false,
    },
    title: completedJob.bookTitle || 'Epona E2E',
    author: 'Epona Testes',
    narrator: 'Voz E2E',
    collectionName: '',
    capabilities: videoCaps,
  });
  assert.ok(fs.existsSync(mp4Res.outputMp4Path));
  const verifiedMp4 = await verifyFinalMp4({
    mp4Path: mp4Res.outputMp4Path,
    expectedDurationSec: verifiedMp3.durationSec,
    expectedWidth: 1280,
    expectedHeight: 720,
  });
  assert.equal(verifiedMp4.width, 1280);
  assert.equal(verifiedMp4.height, 720);
  assert.equal(verifyDownloadReadyMp4(mp4Res.outputMp4Path).ok, true);

  // [16] HTTP API + 200 & Range 206 download checks
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter());
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const ffResp = await httpRequestBuffer(`${baseUrl}/api/system/ffmpeg`);
    assert.equal(ffResp.status, 200);
    const ffJson = JSON.parse(ffResp.body.toString('utf8'));
    assert.equal(ffJson.found, true);
    assert.equal(ffJson.verificationStatus, 'verified');

    const fullDl = await httpRequestBuffer(`${baseUrl}/api/jobs/${jobId}/download`);
    assert.equal(fullDl.status, 200);
    assert.equal(fullDl.body.length, fs.statSync(completedJob.finalMp3Path!).size);

    const rangeDl = await httpRequestBuffer(`${baseUrl}/api/jobs/${jobId}/download`, {
      Range: 'bytes=0-1023',
    });
    assert.equal(rangeDl.status, 206);
    assert.equal(rangeDl.body.length, 1024);
    assert.ok(String(rangeDl.headers['content-range'] || '').startsWith('bytes 0-1023/'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // [17] Safe temp cleanup + persistence verification + zero leaked FFmpeg child processes
  const staleTmp = path.join(getJobDir(jobId), 'stale_fragment.tmp');
  fs.writeFileSync(staleTmp, 'temporary artifact');
  const cleanup = cleanupVerifiedJobTempFiles(jobId, { pruneSegments: false });
  assert.ok(cleanup.removedFiles >= 1);
  assert.equal(fs.existsSync(staleTmp), false);
  assert.equal(fs.existsSync(completedJob.finalMp3Path!), true, 'Final MP3 must never be deleted during temp cleanup');
  assert.equal(getActiveFfmpegChildCount(), 0, 'No orphan FFmpeg child processes may remain running');

  // Re-initialize resolver (simulating restart) and verify persisted config survives cleanly
  const restartedDiag = await initializeFfmpegResolver();
  assert.equal(restartedDiag.found, true);
  assert.equal(restartedDiag.sourcePriority, 'app_config');
  assert.equal(store.getJob(jobId)?.status, 'completed');
});
