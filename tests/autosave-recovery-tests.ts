import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import { getJobDir, store, writeFileAtomic } from '../server/db.ts';
import { createApiRouter } from '../server/routes/api.ts';
import {
  computeFileSha256,
  loadValidProductionCheckpoint,
  saveProductionCheckpoint,
  verifyJobRecoveryIntegrity,
} from '../server/storage/checkpointManager.ts';
import { classifyTtsError } from '../server/tts/errorClassifier.ts';
import { JobRunner } from '../server/worker/jobRunner.ts';
import type { TtsProviderAdapter } from '../server/tts/providers.ts';

const execFileAsync = promisify(execFile);

const createdBookIds: string[] = [];
const createdJobIds: string[] = [];
const tempDirs: string[] = [];

async function makeValidToneWavBuffer(freqHz: number, durationSec: number): Promise<Buffer> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epona_autosave_wav_'));
  tempDirs.push(tmpDir);
  const outPath = path.join(tmpDir, `tone_${freqHz}.wav`);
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
  return fs.readFileSync(outPath);
}

function makeRunner(adapter: TtsProviderAdapter): JobRunner {
  return new JobRunner({
    providerRegistry: { 'test-autosave-tts': adapter },
    pacingMs: 5,
  });
}

function createFixtureBookAndJob(title: string, segmentCount: number, providerId = 'test-autosave-tts') {
  const bookId = `book_as_${crypto.randomUUID().slice(0, 8)}`;
  const jobId = `job_as_${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  createdBookIds.push(bookId);
  createdJobIds.push(jobId);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epona_autosave_book_'));
  tempDirs.push(tmpDir);
  const textPath = path.join(tmpDir, 'book.txt');
  const fullText = Array.from({ length: segmentCount }, (_, i) => `Capítulo 1 parágrafo ${i + 1} de teste durável.`).join('\n\n');
  writeFileAtomic(textPath, fullText);

  store.insertBook({
    id: bookId,
    title,
    author: 'Autor Teste',
    language: 'pt-BR',
    sourceFormat: 'txt',
    originalFilename: 'teste.txt',
    fileSizeBytes: Buffer.byteLength(fullText),
    extractionMethod: 'native',
    ocrUsed: false,
    wordCount: segmentCount * 7,
    charCount: fullText.length,
    estimatedPages: 1,
    validationStatus: 'valid',
    validationWarnings: [],
    textHash: crypto.createHash('sha256').update(fullText).digest('hex'),
    fullTextPath: textPath,
    chapters: [{ index: 0, title: 'Capítulo 1', charOffset: 0, wordCount: segmentCount * 7 }],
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
      voiceId: 'voz-teste',
      voiceName: 'Voz Teste',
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
      const t = `Fragmento ${idx + 1}: texto narrado com segurança e persistência.`;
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

async function waitForJob(runner: JobRunner, jobId: string, predicate: (status: string) => boolean, timeoutMs = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const j = store.getJob(jobId);
    if (j && predicate(j.status)) return j;
    await new Promise((r) => setTimeout(r, 80));
  }
  const last = store.getJob(jobId);
  throw new Error(`Timeout waiting for job ${jobId} (last status=${last?.status}, completed=${last?.completedSegments}/${last?.totalSegments})`);
}

async function runTests(): Promise<void> {
  const wavBuf = await makeValidToneWavBuffer(440, 1.5);
  let server: http.Server | null = null;

  try {
    console.log('=== [Voz de Epona — Mandatory Auto-Save & Total Recovery Tests] ===');

    // [1] Interrupção depois de 1 fragmento
    console.log('\n[1] Interrupção depois de 1 fragmento');
    {
      const { jobId } = createFixtureBookAndJob('Teste Interrupção 1 Frag', 3);
      const calls: number[] = [];
      let failAfterFirst = true;

      const adapter: TtsProviderAdapter = {
        id: 'test-autosave-tts',
        async synthesize(req) {
          calls.push(req.segmentIndex);
          if (failAfterFirst && req.segmentIndex === 1) {
            throw new Error('Queda simulada após fragmento 1');
          }
          return { audioBuffer: wavBuf, extension: 'wav', sampleRate: 24000 };
        },
      };

      const runner = makeRunner(adapter);
      await runner.processJob(jobId);
      let j = store.getJob(jobId)!;
      assert.equal(j.completedSegments, 1, 'Exatamente 1 fragmento salvo deve permanecer confirmado');
      assert.equal(j.lastSavedSegmentIndex, 0);

      const cp1 = loadValidProductionCheckpoint(jobId);
      assert.equal(cp1.source, 'primary');
      assert.equal(cp1.checkpoint?.savedSegmentsCount, 1);
      assert.ok(cp1.checkpoint?.savedSegments[0].sha256, 'Fragmento salvo deve ter SHA-256');

      failAfterFirst = false;
      calls.length = 0;
      await runner.resumeJob(jobId);
      j = await waitForJob(runner, jobId, (s) => s === 'completed');
      assert.equal(j.completedSegments, 3);
      assert.ok(!calls.includes(0), 'Fragmento 0 já salvo NÃO pode ser produzido novamente');
      assert.deepEqual(calls, [1, 2], 'Deve retomar exatamente do fragmento 2 (índice 1)');
      console.log('  PASS: fragmento 1 salvo com SHA-256; retomou exatamente em [1, 2]');
    }

    // [2] Interrupção depois de vários fragmentos (3/5)
    console.log('\n[2] Interrupção depois de vários fragmentos (3/5)');
    {
      const { jobId } = createFixtureBookAndJob('Teste Interrupção 3/5', 5);
      const calls: number[] = [];
      let stopAtThree = true;

      const adapter: TtsProviderAdapter = {
        id: 'test-autosave-tts',
        async synthesize(req) {
          calls.push(req.segmentIndex);
          if (stopAtThree && req.segmentIndex === 3) {
            throw new Error('Interrupção simulada no fragmento 4');
          }
          return { audioBuffer: wavBuf, extension: 'wav', sampleRate: 24000 };
        },
      };

      const runner = makeRunner(adapter);
      await runner.processJob(jobId);
      const mid = store.getJob(jobId)!;
      assert.equal(mid.completedSegments, 3);
      assert.equal(mid.lastSavedSegmentIndex, 2);

      stopAtThree = false;
      calls.length = 0;
      await runner.resumeJob(jobId);
      const done = await waitForJob(runner, jobId, (s) => s === 'completed');
      assert.equal(done.completedSegments, 5);
      assert.deepEqual(calls, [3, 4], 'Deve preservar 0,1,2 e retomar exatamente em 3,4');
      console.log('  PASS: 3/5 preservados e retomou exatamente em [3, 4]');
    }

    // [3] Atualização da página & [4] Fechamento/reabertura do navegador (API + IndexedDB mirror contract)
    console.log('\n[3-4] Atualização da página e reabertura do navegador (API + checkpoint durável)');
    {
      const { jobId } = createFixtureBookAndJob('Livro Persistente API', 4);
      const segs = store.listSegments(jobId);
      const segDir = path.join(getJobDir(jobId), 'segments');
      for (const i of [0, 1]) {
        const fp = path.join(segDir, `seg_${String(i).padStart(5, '0')}.wav`);
        writeFileAtomic(fp, wavBuf);
        store.saveSegmentConfirmed(jobId, segs[i].id, i, {
          attempts: 1,
          audioPath: fp,
          durationSec: 1.5,
          sizeBytes: wavBuf.length,
          rmsLevel: 0.25,
          audioSha256: computeFileSha256(fp),
        });
      }
      store.updateJobStatus(jobId, { status: 'paused_user' });
      saveProductionCheckpoint(jobId, { currentSegmentIndex: 2 });

      const app = express();
      app.use(express.json());
      app.use('/api', createApiRouter());
      await new Promise<void>((resolve) => {
        server = app.listen(0, '127.0.0.1', () => resolve());
      });
      const port = ((server as unknown as http.Server).address() as { port: number }).port;

      const listRes = await fetch(`http://127.0.0.1:${port}/api/recovery/productions`);
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as {
        productions: Array<{
          jobId: string;
          completedSegments: number;
          pendingSegments: number;
          nextPendingSegmentIndex: number;
          lastCheckpointChapter: string | null;
        }>;
      };
      const entry = listJson.productions.find((p) => p.jobId === jobId);
      assert.ok(entry, 'Produção pausada deve aparecer em Produções salvas e recuperáveis');
      assert.equal(entry.completedSegments, 2);
      assert.equal(entry.pendingSegments, 2);
      assert.equal(entry.nextPendingSegmentIndex, 2);
      assert.equal(entry.lastCheckpointChapter, 'Capítulo 2');

      const cpRes = await fetch(`http://127.0.0.1:${port}/api/jobs/${jobId}/checkpoint`);
      assert.equal(cpRes.status, 200);
      const cpJson = (await cpRes.json()) as { source: string; checkpoint: { savedSegmentsCount: number } };
      assert.equal(cpJson.source, 'primary');
      assert.equal(cpJson.checkpoint.savedSegmentsCount, 2);
      console.log('  PASS: estado durável idêntico após recarregar API (2 concluídos, 2 pendentes, próximo=fragmento 3)');
    }

    // [5] Perda temporária de conexão (transient error)
    console.log('\n[5] Perda temporária de conexão');
    {
      const { jobId } = createFixtureBookAndJob('Teste Queda Rede', 2);
      let attemptsSeg1 = 0;
      const adapter: TtsProviderAdapter = {
        id: 'test-autosave-tts',
        async synthesize(req) {
          if (req.segmentIndex === 1 && attemptsSeg1 === 0) {
            attemptsSeg1++;
            throw new Error('fetch failed ECONNRESET');
          }
          return { audioBuffer: wavBuf, extension: 'wav', sampleRate: 24000 };
        },
      };
      const runner = makeRunner(adapter);
      await runner.processJob(jobId);
      const j = store.getJob(jobId)!;
      assert.equal(j.status, 'completed');
      assert.equal(j.completedSegments, 2);
      assert.equal(attemptsSeg1, 1);
      console.log('  PASS: reconexão automática concluiu sem perder fragmento 1');
    }

    // [6] Resposta HTTP 429
    console.log('\n[6] Resposta HTTP 429');
    {
      const { jobId } = createFixtureBookAndJob('Teste HTTP 429', 3);
      let hit429 = false;
      const adapter: TtsProviderAdapter = {
        id: 'test-autosave-tts',
        async synthesize(req) {
          if (req.segmentIndex === 1 && !hit429) {
            hit429 = true;
            throw classifyTtsError({
              status: 429,
              message: 'Too many requests',
              headers: { 'retry-after': '1' },
            });
          }
          return { audioBuffer: wavBuf, extension: 'wav', sampleRate: 24000 };
        },
      };
      const runner = makeRunner(adapter);
      await runner.processJob(jobId);
      const j = store.getJob(jobId)!;
      assert.ok(hit429);
      assert.equal(j.completedSegments, 3, 'HTTP 429 deve preservar fragmento 0 e continuar após backoff');
      assert.equal(j.status, 'completed');
      console.log('  PASS: HTTP 429 respeitou backoff sem perder progresso');
    }

    // [7] Reinicialização do servidor + lease expirado (abandonado)
    console.log('\n[7] Reinicialização do servidor com bloqueio expirado');
    {
      const { jobId } = createFixtureBookAndJob('Teste Restart Servidor', 3);
      const segs = store.listSegments(jobId);
      const fp0 = path.join(getJobDir(jobId), 'segments', 'seg_00000.wav');
      writeFileAtomic(fp0, wavBuf);
      store.saveSegmentConfirmed(jobId, segs[0].id, 0, {
        attempts: 1,
        audioPath: fp0,
        durationSec: 1.5,
        sizeBytes: wavBuf.length,
        rmsLevel: 0.25,
        audioSha256: computeFileSha256(fp0),
      });
      store.updateSegment(segs[1].id, { status: 'processing' });
      store.updateJobStatus(jobId, { status: 'processing' });
      // Simulate dead server lease expired 2 minutes ago
      assert.ok(store.acquireJobLease(jobId, 'dead_worker_999', 5_000));
      const expiredIso = new Date(Date.now() - 120_000).toISOString();
      const { db } = await import('../server/db.ts');
      db.prepare('UPDATE jobs SET lock_expires_at = ? WHERE id = ?').run(expiredIso, jobId);

      const calls: number[] = [];
      const adapter: TtsProviderAdapter = {
        id: 'test-autosave-tts',
        async synthesize(req) {
          calls.push(req.segmentIndex);
          return { audioBuffer: wavBuf, extension: 'wav', sampleRate: 24000 };
        },
      };
      const runner = makeRunner(adapter);
      await runner.recoverInterruptedJobs();
      const done = await waitForJob(runner, jobId, (s) => s === 'completed');
      assert.equal(done.completedSegments, 3);
      assert.deepEqual(calls, [1, 2], 'Reclama lease expirado e retoma do fragmento 1 sem repetir 0');
      console.log('  PASS: lease abandonado reclamado; fragmento 0 intacto; retomou em [1, 2]');
    }

    // [8] Falha durante o salvamento (não marca falso concluído)
    console.log('\n[8] Falha durante o salvamento');
    {
      const { jobId } = createFixtureBookAndJob('Teste Falha Salvamento', 2);
      const segs = store.listSegments(jobId);
      const segDir = path.join(getJobDir(jobId), 'segments');
      const fp0 = path.join(segDir, 'seg_00000.wav');
      writeFileAtomic(fp0, wavBuf);
      store.saveSegmentConfirmed(jobId, segs[0].id, 0, {
        attempts: 1,
        audioPath: fp0,
        durationSec: 1.5,
        sizeBytes: wavBuf.length,
        rmsLevel: 0.25,
        audioSha256: computeFileSha256(fp0),
      });

      // Make target path for segment 1 an un-renameable directory to force writeFileAtomic failure
      const fp1Dir = path.join(segDir, 'seg_00001.wav');
      fs.mkdirSync(fp1Dir, { recursive: true });

      const adapter: TtsProviderAdapter = {
        id: 'test-autosave-tts',
        async synthesize() {
          return { audioBuffer: wavBuf, extension: 'wav', sampleRate: 24000 };
        },
      };
      const runner = makeRunner(adapter);
      await runner.processJob(jobId);

      const afterSegs = store.listSegments(jobId);
      assert.equal(afterSegs[0].status, 'completed', 'Fragmento 0 anterior deve permanecer intacto');
      assert.notEqual(afterSegs[1].status, 'completed', 'Fragmento com erro de gravação NUNCA pode ser marcado concluído');
      assert.equal(afterSegs[1].integrityState, 'save_failed');
      fs.rmdirSync(fp1Dir);
      console.log('  PASS: erro de salvamento manteve fragmento 1 como pendente (save_failed) e preservou fragmento 0');
    }

    // [9] Fragmento corrompido detectado por SHA-256 / validação
    console.log('\n[9] Fragmento corrompido detectado');
    {
      const { jobId } = createFixtureBookAndJob('Teste Fragmento Corrompido', 3);
      const segs = store.listSegments(jobId);
      const segDir = path.join(getJobDir(jobId), 'segments');
      for (const i of [0, 1]) {
        const fp = path.join(segDir, `seg_${String(i).padStart(5, '0')}.wav`);
        writeFileAtomic(fp, wavBuf);
        store.saveSegmentConfirmed(jobId, segs[i].id, i, {
          attempts: 1,
          audioPath: fp,
          durationSec: 1.5,
          sizeBytes: wavBuf.length,
          rmsLevel: 0.25,
          audioSha256: computeFileSha256(fp),
        });
      }
      saveProductionCheckpoint(jobId, { currentSegmentIndex: 2 });

      // Corrupt 1 byte inside segment 1's audio file (same exact byte length!)
      const fp1 = path.join(segDir, 'seg_00001.wav');
      const corrupted = Buffer.from(wavBuf);
      corrupted[100] = corrupted[100] ^ 0xff;
      writeFileAtomic(fp1, corrupted);

      const report = await verifyJobRecoveryIntegrity(jobId);
      assert.equal(report.corruptCount, 1);
      assert.equal(report.firstPendingSegmentIndex, 1, 'Deve apontar exatamente o fragmento corrompido');
      const reloadedSegs = store.listSegments(jobId);
      assert.equal(reloadedSegs[0].status, 'completed', 'Fragmento 0 íntegro deve continuar concluído');
      assert.equal(reloadedSegs[1].status, 'pending');
      assert.equal(reloadedSegs[1].integrityState, 'corrupt');
      console.log('  PASS: corrupção de 1 byte detectada por SHA-256; apenas fragmento 1 marcado pendente');
    }

    // [10] Recuperação automática do checkpoint anterior (.bak.json)
    console.log('\n[10] Recuperação de checkpoint anterior (.bak.json)');
    {
      const { jobId } = createFixtureBookAndJob('Teste Backup Checkpoint', 3);
      const segs = store.listSegments(jobId);
      const segDir = path.join(getJobDir(jobId), 'segments');
      const fp0 = path.join(segDir, 'seg_00000.wav');
      writeFileAtomic(fp0, wavBuf);
      store.saveSegmentConfirmed(jobId, segs[0].id, 0, {
        attempts: 1,
        audioPath: fp0,
        durationSec: 1.5,
        sizeBytes: wavBuf.length,
        rmsLevel: 0.25,
        audioSha256: computeFileSha256(fp0),
      });
      saveProductionCheckpoint(jobId, { currentSegmentIndex: 1 });

      // Second save rotates first valid checkpoint into .bak.json
      const fp1 = path.join(segDir, 'seg_00001.wav');
      writeFileAtomic(fp1, wavBuf);
      store.saveSegmentConfirmed(jobId, segs[1].id, 1, {
        attempts: 1,
        audioPath: fp1,
        durationSec: 1.5,
        sizeBytes: wavBuf.length,
        rmsLevel: 0.25,
        audioSha256: computeFileSha256(fp1),
      });
      saveProductionCheckpoint(jobId, { currentSegmentIndex: 2 });

      // Corrupt primary checkpoint JSON
      const primaryPath = path.join(getJobDir(jobId), 'production_checkpoint.json');
      fs.writeFileSync(primaryPath, '{corrupted_json_truncated', 'utf8');

      const loaded = loadValidProductionCheckpoint(jobId);
      assert.equal(loaded.source, 'backup');
      assert.equal(loaded.recoveredFromBackup, true);
      assert.equal(loaded.checkpoint?.savedSegmentsCount, 1);

      // Primary should have been self-healed from backup!
      const reloadedPrimary = loadValidProductionCheckpoint(jobId);
      assert.equal(reloadedPrimary.source, 'primary');
      console.log('  PASS: checkpoint primário corrompido recuperado do .bak.json e auto-reparado');
    }

    // [11] Bonus: Proteção contra execução duplicada (lease lock)
    console.log('\n[11] Proteção contra execução duplicada (lease lock)');
    {
      const { jobId } = createFixtureBookAndJob('Teste Lease Concorrente', 2);
      assert.equal(store.acquireJobLease(jobId, 'worker_A', 30_000), true);
      assert.equal(store.acquireJobLease(jobId, 'worker_B', 30_000), false, 'Segundo worker NÃO pode obter lock ativo');
      assert.equal(store.renewJobLease(jobId, 'worker_A', 30_000), true);
      store.releaseJobLease(jobId, 'worker_B'); // wrong owner must NOT clear worker_A lock
      assert.equal(store.acquireJobLease(jobId, 'worker_B', 30_000), false);
      store.releaseJobLease(jobId, 'worker_A');
      assert.equal(store.acquireJobLease(jobId, 'worker_B', 30_000), true);
      store.releaseJobLease(jobId, 'worker_B');
      console.log('  PASS: lock exclusivo impediu duplicação e ignorou release de dono inválido');
    }

    console.log('\n=== ALL 11 AUTO-SAVE & RECOVERY TESTS PASSED ===');
  } finally {
    if (server) {
      await new Promise<void>((resolve) => (server as http.Server).close(() => resolve()));
    }
    for (const jid of createdJobIds) {
      try {
        store.deleteJob(jid);
      } catch {
        // ignore cleanup error
      }
    }
    for (const bid of createdBookIds) {
      try {
        store.deleteBook(bid);
      } catch {
        // ignore cleanup error
      }
    }
    for (const d of tempDirs) {
      if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
    }
  }
}

runTests().catch((err) => {
  console.error('\nAUTO-SAVE & RECOVERY TEST FAILED:', err);
  process.exit(1);
});
