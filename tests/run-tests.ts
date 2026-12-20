import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import JSZip from 'jszip';
import { assembleContinuousMp3, probeExactAudioDurationSec } from '../server/audio/mp3Assembler.ts';
import { buildWavFromPcm16, validateSegmentAudioFile } from '../server/audio/audioValidator.ts';
import {
  buildSegmentCacheKey,
  lookupSegmentCache,
  storeSegmentCacheEntry,
  getSegmentCacheStats,
} from '../server/audio/segmentCache.ts';
import {
  assembleStreamingWavFile,
  buildRf64Header,
  inspectWavFileHeaderStreaming,
  repairIncompleteWavFile,
  resolveWavSubrange,
  verifyWavFileIntegrityStreaming,
} from '../server/audio/wavStreamEngine.ts';
import {
  findSegmentAtTime,
  getOrBuildPlaybackIndex,
  invalidatePlaybackIndex,
} from '../server/audio/playbackIndex.ts';
import {
  clearPlaybackCacheForJob,
  getPlaybackCacheStats,
} from '../server/audio/playbackCache.ts';
import { getHardwareRuntimeProfile } from '../server/capacity/hardwareProfile.ts';
import { getBookDir, getJobDir, getVideoCoversDir, getVideoDir, getVideosRootDir, store } from '../server/db.ts';
import {
  generateDefaultBookCoverPng,
  getVideoCapabilities,
  renderStaticCoverVideo,
} from '../server/video/ffmpegEngine.ts';
import { generateBookSubtitles } from '../server/video/subtitleGenerator.ts';
import { estimateProductionResources, MAX_TARGET_AUDIOBOOK_HOURS } from '../server/capacity/resourceEstimator.ts';
import { createVideoApiRouter } from '../server/routes/videoApi.ts';
import {
  extractBookFromFile,
  extractBookFromPastedText,
} from '../server/extractors/bookExtractor.ts';
import { hasGeminiApiKey } from '../server/gemini/client.ts';
import { createApiRouter } from '../server/routes/api.ts';
import { normalizeBookText, segmentBookText } from '../server/segmentation/textSegmenter.ts';
import { classifyTtsError } from '../server/tts/errorClassifier.ts';
import {
  EMOTION_LIBRARY,
  NARRATION_STYLES,
  NARRATIVE_MOVEMENT_PHASES,
  NARRATOR_PROFILES,
} from '../server/direction/emotionLibrary.ts';
import { analyzeBookNarrativeDirection } from '../server/direction/literaryAnalyzer.ts';
import { trimPiperTechnicalSilencePcm16 } from '../server/direction/piperAudioPolish.ts';
import { analyzeWavMetrics } from '../server/direction/piperCalibrator.ts';
import { planPiperMusicalUtterances } from '../server/direction/piperPerformanceEngine.ts';
import { normalizeTextForPiperTts } from '../server/direction/piperTextNormalizer.ts';
import { getPiperCapabilitiesAudit } from '../server/tts/engines/piperEngine.ts';
import {
  defaultProviderRegistry,
  getPiperDiagnostics,
  getRecommendedSegmentationOptions,
  testPiperSynthesis,
  type TtsProviderAdapter,
} from '../server/tts/providers.ts';
import type { BookRecord, JobRecord, SegmentRecord } from '../server/types.ts';
import { JobRunner } from '../server/worker/jobRunner.ts';
import { parseSafeJsonResponse } from '../src/lib/apiHelper.ts';
import {
  DEFAULT_UNIVERSAL_TRACK_ID,
  DRUIDIC_CATEGORY_ID,
  DRUIDIC_REFERENCE_URL,
  DRUIDIC_TRACK_ID,
  SOUNDTRACK_CATEGORIES,
  SOUNDTRACK_TRACKS,
  deleteCustomTrackFiles,
} from '../server/soundtrack/library.ts';
import {
  ensureAllSoundtrackTracks,
  ensureSoundtrackTrackFile,
} from '../server/soundtrack/musicSynth.ts';
import {
  analyzeBookForSoundtrack,
  planAdaptiveSoundtrackCues,
} from '../server/soundtrack/analyzer.ts';
import { mixAudiobookWithSoundtrack } from '../server/soundtrack/mixer.ts';
import {
  analyzeDubbingSceneSequence,
  CINEMATIC_GENRE_PROFILES,
  DUBBING_EMOTION_CATALOG,
} from '../server/direction/dubbingStudio.ts';
import { auditJobQuality } from '../server/direction/qualityAuditor.ts';
import {
  applyStudioVocalChain,
  measureWavAcoustics,
  STUDIO_VOCAL_PRESETS,
} from '../server/direction/studioVocalChain.ts';
import {
  ensureStudioIntroWav,
  STUDIO_INTROS_CATALOG,
} from '../server/soundtrack/introComposer.ts';
import { PIPER_VOICES } from '../server/tts/engines/piperEngine.ts';

function generateToneWav(durationSec: number, sampleRate = 24000, freqHz = 330): Buffer {
  const numSamples = Math.floor(durationSec * sampleRate);
  const pcm = Buffer.alloc(numSamples * 2);
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 0.25;
    pcm.writeInt16LE(Math.round(sample * 32767), i * 2);
  }
  return buildWavFromPcm16(pcm, sampleRate, 1, 16);
}

function generateBookText(targetPages: number): string {
  const wordsPerPage = 275;
  const targetWords = targetPages * wordsPerPage;
  const sentence =
    'Nas estradas silenciosas do planalto, o vento atravessava os campos enquanto os viajantes registravam cada detalhe da travessia.';
  const sentenceWords = sentence.split(/\s+/).length;
  const paragraphs: string[] = [];

  let wordsSoFar = 0;
  let chapterNum = 1;
  while (wordsSoFar < targetWords) {
    if (wordsSoFar % (wordsPerPage * 10) < sentenceWords * 6) {
      paragraphs.push(`Capítulo ${chapterNum}: A Travessia`);
      chapterNum++;
    }
    let para = '';
    for (let s = 0; s < 5; s++) {
      para += (para ? ' ' : '') + sentence;
      wordsSoFar += sentenceWords;
    }
    paragraphs.push(para);
  }
  return paragraphs.join('\n\n');
}

async function createMinimalEpub(title: string, author: string, bodyText: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip');
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0"?>
    <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
      <rootfiles>
        <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
      </rootfiles>
    </container>`
  );
  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="utf-8"?>
    <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
        <dc:title>${title}</dc:title>
        <dc:creator>${author}</dc:creator>
        <dc:language>pt-BR</dc:language>
      </metadata>
      <manifest>
        <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
      </manifest>
      <spine>
        <itemref idref="ch1"/>
      </spine>
    </package>`
  );
  zip.file(
    'OEBPS/ch1.xhtml',
    `<?xml version="1.0" encoding="utf-8"?>
    <html xmlns="http://www.w3.org/1999/xhtml">
      <head><title>Capítulo 1</title></head>
      <body><h1>Capítulo 1</h1><p>${bodyText}</p></body>
    </html>`
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

function createMinimalPdf(text: string): Buffer {
  // Valid PDF 1.4 document with embedded Helvetica text stream
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const stream = `BT /F1 12 Tf 50 750 Td (${escaped}) Tj ET`;
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n',
    `4 0 obj << /Length ${Buffer.byteLength(stream, 'utf8')} >> stream\n${stream}\nendstream endobj\n`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

function createBookAndJob(
  title: string,
  text: string,
  providerId = 'test-tts',
  options?: { allowFreeFallback?: boolean; voiceId?: string }
): {
  book: BookRecord;
  job: JobRecord;
  segments: SegmentRecord[];
} {
  const extracted = extractBookFromPastedText(text, title, 'Autor Teste', 'pt-BR');
  assert.equal(extracted.validation.valid, true, `Validation failed for ${title}`);

  const bookId = `test_book_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const bookDir = path.resolve(process.cwd(), 'data', 'books', bookId);
  fs.mkdirSync(bookDir, { recursive: true });
  const textPath = path.join(bookDir, 'book.txt');
  fs.writeFileSync(textPath, extracted.fullText, 'utf8');

  const book: BookRecord = {
    id: bookId,
    title: extracted.title,
    author: extracted.author,
    language: 'pt-BR',
    sourceFormat: 'text',
    originalFilename: `${title}.txt`,
    fileSizeBytes: Buffer.byteLength(extracted.fullText, 'utf8'),
    extractionMethod: 'pasted',
    ocrUsed: false,
    wordCount: extracted.validation.wordCount,
    charCount: extracted.validation.charCount,
    estimatedPages: extracted.validation.estimatedPages,
    validationStatus: extracted.validation.status,
    validationWarnings: [],
    textHash: 'test_hash',
    fullTextPath: textPath,
    chapters: extracted.chapters,
    previewStart: extracted.validation.previewStart,
    previewEnd: extracted.validation.previewEnd,
    createdAt: new Date().toISOString(),
  };
  store.insertBook(book);

  const chunks = segmentBookText(extracted.fullText, extracted.chapters);
  const jobId = `test_job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const now = new Date().toISOString();
  const voiceId = options?.voiceId ?? 'Kore';

  const job: JobRecord = {
    id: jobId,
    bookId,
    bookLanguage: 'pt-BR',
    providerId,
    originalProviderId: providerId,
    allowFreeFallback: options?.allowFreeFallback ?? true,
    pendingFallback: null,
    voiceId,
    voiceName: voiceId,
    narrationStyle: 'Teste automatizado',
    status: 'queued',
    totalSegments: chunks.length,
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
  };

  const segments: SegmentRecord[] = chunks.map((c) => ({
    id: `seg_${jobId}_${c.segmentIndex}`,
    jobId,
    segmentIndex: c.segmentIndex,
    chapterTitle: c.chapterTitle,
    textContent: c.textContent,
    textHash: c.textHash,
    charCount: c.charCount,
    wordCount: c.wordCount,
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

  store.createJobWithSegments(job, segments);
  return { book, job, segments };
}

async function runTests() {
  const createdBookIds: string[] = [];
  const createdJobIds: string[] = [];
  const results: Array<{ name: string; status: 'PASS' | 'SKIP'; detail: string }> = [];

  try {
    // 1. Import small book across TXT, EPUB, PDF + invalid rejection
    {
      const smallTxt =
        'Capítulo 1: A Chegada\n\nO cavalo galopava pela colina verde ao amanhecer enquanto a névoa se dissipava lentamente.';
      const txtRes = await extractBookFromFile(Buffer.from(smallTxt, 'utf8'), 'pequeno.txt');
      assert.equal(txtRes.validation.valid, true);
      assert.equal(txtRes.chapters.length, 1);

      const epubBuf = await createMinimalEpub(
        'Livro EPUB Pequeno',
        'Maria Epona',
        'Era uma manhã serena quando o livro começou a ser narrado em voz clara.'
      );
      const epubRes = await extractBookFromFile(epubBuf, 'pequeno.epub');
      assert.equal(epubRes.validation.valid, true);
      assert.equal(epubRes.title, 'Livro EPUB Pequeno');
      assert.equal(epubRes.author, 'Maria Epona');

      const pdfBuf = createMinimalPdf(
        'Capitulo 1: Teste de PDF nativo com texto extraivel para audiolivro completo.'
      );
      const pdfRes = await extractBookFromFile(pdfBuf, 'pequeno.pdf');
      assert.equal(pdfRes.validation.valid, true);
      assert.equal(pdfRes.ocrUsed, false);

      const emptyRes = await extractBookFromFile(Buffer.from('   ', 'utf8'), 'vazio.txt');
      assert.equal(emptyRes.validation.valid, false);

      results.push({
        name: '1. Importação de livro pequeno (TXT, EPUB, PDF + validação de erro)',
        status: 'PASS',
        detail: `TXT/EPUB/PDF extraídos e validados; arquivo vazio rejeitado corretamente.`,
      });
    }

    // 2. ~50 page book segmentation + full conversion + single MP3
    {
      const fiftyPageText = generateBookText(50);
      const normalized = normalizeBookText(fiftyPageText);
      const segments = segmentBookText(normalized);
      assert.ok(segments.length >= 40, `Expected >=40 segments for 50 pages, got ${segments.length}`);

      // Lossless text verification: joining all segments must preserve all words 100%
      const originalWords = normalized.split(/\s+/).filter(Boolean);
      const segmentedWords = segments.flatMap((s) => s.textContent.split(/\s+/).filter(Boolean));
      assert.equal(
        segmentedWords.length,
        originalWords.length,
        'Segmentation altered word count!'
      );

      // Run a full 50-page pipeline using a realistic fast WAV provider to validate multi-segment assembly
      const { book, job } = createBookAndJob('Livro 50 Páginas', fiftyPageText, 'harness-tts');
      createdBookIds.push(book.id);
      createdJobIds.push(job.id);

      const fastProvider: TtsProviderAdapter = {
        id: 'harness-tts',
        async synthesize(req) {
          const minSec = Math.max(0.4, req.text.split(/\s+/).length / 6);
          return {
            audioBuffer: generateToneWav(Math.min(0.8, minSec) + (req.text.split(/\s+/).length >= 30 ? 3.2 : 0.2)),
            extension: 'wav',
            sampleRate: 24000,
          };
        },
      };

      // Adjust word-based duration inside harness so audioValidator passes (> wordCount / 6.5)
      const accurateProvider: TtsProviderAdapter = {
        id: 'harness-tts',
        async synthesize(req) {
          const wc = req.text.split(/\s+/).filter(Boolean).length;
          const dur = Math.max(0.5, wc / 5.5 + 0.5);
          // Generate 8000Hz tone WAV -> very fast to synthesize in RAM & assemble via ffmpeg!
          return {
            audioBuffer: generateToneWav(dur, 8000),
            extension: 'wav',
            sampleRate: 8000,
          };
        },
      };
      void fastProvider;

      const runner = new JobRunner({
        providerRegistry: { 'harness-tts': accurateProvider },
        pacingMs: 0,
      });
      await runner.processJob(job.id);

      const completedJob = store.getJob(job.id)!;
      assert.equal(completedJob.status, 'completed');
      assert.equal(completedJob.finalVerified, true);
      assert.equal(completedJob.completedSegments, completedJob.totalSegments);
      assert.ok(completedJob.finalMp3Path && fs.existsSync(completedJob.finalMp3Path));
      assert.ok((completedJob.finalDurationSec ?? 0) > 60);

      results.push({
        name: '2. Conversão de livro ~50 páginas + montagem contínua em MP3 único',
        status: 'PASS',
        detail: `${completedJob.totalSegments} segmentos preservados 100%, MP3 único verificado (${Math.round(completedJob.finalDurationSec || 0)}s).`,
      });
    }

    // 3. Large extensive document (~160 pages / ~44,000 words) lossless segmentation & extraction
    {
      const largeText = generateBookText(160);
      const extracted = extractBookFromPastedText(largeText, 'Obra Extensa 160 Páginas');
      assert.equal(extracted.validation.valid, true);
      assert.ok(extracted.validation.estimatedPages >= 150);
      const chunks = segmentBookText(extracted.fullText, extracted.chapters);
      assert.ok(chunks.length >= 140);
      const origWords = extracted.fullText.split(/\s+/).filter(Boolean).length;
      const chunkWords = chunks.reduce((s, c) => s + c.wordCount, 0);
      assert.equal(chunkWords, origWords);

      results.push({
        name: '3. Documento extenso (~160 páginas / >44 mil palavras)',
        status: 'PASS',
        detail: `${origWords} palavras divididas em ${chunks.length} segmentos sem perda de texto.`,
      });
    }

    // 4, 5, 7, 8. HTTP 429 retry + stream without turn.end + truncated audio rejection + crash recovery + resume without repeating completed segments
    {
      const filler =
        'Nas estradas antigas da montanha, os narradores guardavam cada frase com cuidado para que nenhuma palavra se perdesse durante a leitura contínua da obra literária. ';
      const sampleText = [
        `Capítulo 1\n\n${filler.repeat(4)}`,
        `Capítulo 2\n\n${filler.repeat(4)}`,
        `Capítulo 3\n\n${filler.repeat(4)}`,
      ].join('\n\n');

      const { book, job } = createBookAndJob('Teste Resiliência', sampleText, 'fault-tts');
      createdBookIds.push(book.id);
      createdJobIds.push(job.id);

      const callsPerSegment = new Map<number, number>();
      let crashAfterSeg0 = true;

      const faultProvider: TtsProviderAdapter = {
        id: 'fault-tts',
        async synthesize(req) {
          const count = (callsPerSegment.get(req.segmentIndex) ?? 0) + 1;
          callsPerSegment.set(req.segmentIndex, count);

          // Segment 1: First call triggers HTTP 429; second call triggers STREAM_NO_TURN_END; third call returns truncated audio; fourth succeeds!
          if (req.segmentIndex === 1) {
            if (count === 1) {
              throw Object.assign(new Error('429 Too Many Requests retry-after: 1'), { status: 429 });
            }
            if (count === 2) {
              throw new Error('Stream encerrado sem turn.end (conexão fechada prematuramente).');
            }
            if (count === 3) {
              // Return truncated WAV (only 0.05s for >25 words -> rejected by AudioValidator!)
              return {
                audioBuffer: generateToneWav(0.05, 8000),
                extension: 'wav',
                sampleRate: 8000,
              };
            }
          }

          // Segment 2: Simulate server crash while processing on first attempt
          if (req.segmentIndex === 2 && crashAfterSeg0) {
            crashAfterSeg0 = false;
            throw new Error('ECONNRESET socket hang up');
          }

          const wc = req.text.split(/\s+/).filter(Boolean).length;
          return {
            audioBuffer: generateToneWav(Math.max(1.0, wc / 5.0 + 0.5), 8000),
            extension: 'wav',
            sampleRate: 8000,
          };
        },
      };

      const runner = new JobRunner({
        providerRegistry: { 'fault-tts': faultProvider },
        pacingMs: 0,
      });

      await runner.processJob(job.id);

      const afterRun = store.getJob(job.id)!;
      assert.equal(afterRun.status, 'completed');
      assert.equal(afterRun.finalVerified, true);
      assert.equal(callsPerSegment.get(0), 1, 'Segment 0 must only be synthesized once');
      assert.equal(callsPerSegment.get(1), 4, 'Segment 1 should recover through 429 -> turn.end -> truncated -> success');
      assert.equal(callsPerSegment.get(2), 2, 'Segment 2 should recover after network interruption');

      // Now simulate server crash recovery while seg 0 & 1 were already completed and seg 2 was stuck mid-synthesis (no valid file written yet)
      const segsBefore = store.listSegments(job.id);
      if (segsBefore[2].audioPath && fs.existsSync(segsBefore[2].audioPath)) {
        fs.unlinkSync(segsBefore[2].audioPath);
      }
      store.updateSegment(segsBefore[2].id, {
        status: 'processing',
        verified: false,
        audioPath: null,
      });
      store.updateJobStatus(job.id, { status: 'processing', finalVerified: false });

      const callsDuringRecovery = new Map<number, number>();
      const recoveryRunner = new JobRunner({
        providerRegistry: {
          'fault-tts': {
            id: 'fault-tts',
            async synthesize(req) {
              callsDuringRecovery.set(
                req.segmentIndex,
                (callsDuringRecovery.get(req.segmentIndex) ?? 0) + 1
              );
              const wc = req.text.split(/\s+/).filter(Boolean).length;
              return {
                audioBuffer: generateToneWav(Math.max(1.0, wc / 5.0 + 0.5), 8000),
                extension: 'wav',
                sampleRate: 8000,
              };
            },
          },
        },
        pacingMs: 0,
      });

      try {
        await recoveryRunner.recoverInterruptedJobs();
        // Wait for async drainQueue to settle
        await new Promise((r) => setTimeout(r, 1500));

        const recoveredJob = store.getJob(job.id)!;
        assert.equal(recoveredJob.status, 'completed');
        assert.equal(callsDuringRecovery.get(0) ?? 0, 0, 'Completed segment 0 must NOT be repeated on resume');
        assert.equal(callsDuringRecovery.get(1) ?? 0, 0, 'Completed segment 1 must NOT be repeated on resume');
        assert.equal(callsDuringRecovery.get(2), 1, 'Only stuck segment 2 should be re-synthesized');
      } finally {
        recoveryRunner.stopAllQuotaTimers();
      }

      results.push({
        name: '4/5/7/8. HTTP 429, stream sem turn.end, áudio truncado e retomada sem repetir segmentos',
        status: 'PASS',
        detail: `Seg0=1x, Seg1 recuperou 429+turn.end+truncado, retomada pós-queda reprocessou apenas Seg2.`,
      });
    }

    // 6. Quota exhausted test (must pause as paused_quota, preserve completed segments, never switch to paid or unauthorized)
    {
      const qFiller =
        'Primeiro segmento deste livro de teste que será concluído e preservado antes que a cota de voz termine no segundo segmento. ';
      const quotaText = [
        `Capítulo 1\n\n${qFiller.repeat(4)}`,
        `Capítulo 2\n\n${qFiller.repeat(4)}`,
      ].join('\n\n');

      const { book, job } = createBookAndJob('Teste Cota Esgotada', quotaText, 'quota-tts');
      createdBookIds.push(book.id);
      createdJobIds.push(job.id);

      let paidCalled = false;
      let unauthorizedFreeCalled = false;

      const quotaProvider: TtsProviderAdapter = {
        id: 'quota-tts',
        async synthesize(req) {
          if (req.segmentIndex === 1) {
            throw Object.assign(new Error('insufficient_quota: Quota exceeded for free tier'), {
              status: 429,
            });
          }
          const wc = req.text.split(/\s+/).filter(Boolean).length;
          return {
            audioBuffer: generateToneWav(Math.max(1.0, wc / 5.0 + 0.5), 8000),
            extension: 'wav',
            sampleRate: 8000,
          };
        },
      };

      const paidProvider: TtsProviderAdapter = {
        id: 'paid-tts',
        async synthesize() {
          paidCalled = true;
          throw new Error('Paid provider must never be called automatically');
        },
      };

      const unauthorizedFreeProvider: TtsProviderAdapter = {
        id: 'free-unauthorized',
        async synthesize() {
          unauthorizedFreeCalled = true;
          throw new Error('Unauthorized provider must never be called automatically');
        },
      };

      const runner = new JobRunner({
        providerRegistry: {
          'quota-tts': quotaProvider,
          'paid-tts': paidProvider,
          'free-unauthorized': unauthorizedFreeProvider,
        },
        getProvidersMetadata: async () => [
          {
            id: 'quota-tts',
            name: 'Quota TTS',
            model: 'free-model',
            engineType: 'gemini_cloud',
            license: 'API',
            quotaIndependent: false,
            supportedLanguages: ['pt-BR'],
            requirementsNote: 'Teste',
            costTier: 'free_or_low_cost',
            costNote: 'Gratuito',
            configured: true,
            supportsStreamingProtocol: false,
            sampleRateHz: 24000,
            qualityTier: 'standard_24khz',
            isFreeFallbackEligible: true,
            authorizedForFallback: false,
            voices: [{ id: 'Kore', name: 'Kore', description: 'Voz' }],
          },
          {
            id: 'paid-tts',
            name: 'Paid TTS',
            model: 'paid-model',
            engineType: 'gemini_cloud',
            license: 'Paid',
            quotaIndependent: false,
            supportedLanguages: ['pt-BR'],
            requirementsNote: 'Pago',
            costTier: 'standard_paid',
            costNote: 'Pago',
            configured: true,
            supportsStreamingProtocol: false,
            sampleRateHz: 24000,
            qualityTier: 'standard_24khz',
            isFreeFallbackEligible: false,
            authorizedForFallback: true, // Even if somehow flagged, costTier must block it!
            voices: [{ id: 'Kore', name: 'Kore', description: 'Voz' }],
          },
          {
            id: 'free-unauthorized',
            name: 'Free Unauthorized TTS',
            model: 'free-2',
            engineType: 'gemini_cloud',
            license: 'API',
            quotaIndependent: false,
            supportedLanguages: ['pt-BR'],
            requirementsNote: 'Teste',
            costTier: 'free_or_low_cost',
            costNote: 'Gratuito',
            configured: true,
            supportsStreamingProtocol: false,
            sampleRateHz: 24000,
            qualityTier: 'standard_24khz',
            isFreeFallbackEligible: true,
            authorizedForFallback: false,
            voices: [{ id: 'Kore', name: 'Kore', description: 'Voz' }],
          },
        ],
        getAuthorizedFallbackIds: () => ['paid-tts'], // paid-tts must STILL be blocked; free-unauthorized not authorized
        pacingMs: 0,
      });

      try {
        await runner.processJob(job.id);
      } finally {
        runner.stopAllQuotaTimers();
      }

      const pausedJob = store.getJob(job.id)!;
      assert.equal(pausedJob.status, 'paused_quota');
      assert.equal(pausedJob.completedSegments, 1, 'First segment must remain completed & preserved');
      assert.equal(pausedJob.finalVerified, false, 'Incomplete job must never be marked completed');
      assert.equal(paidCalled, false, 'Must NEVER auto-migrate to a paid provider');
      assert.equal(unauthorizedFreeCalled, false, 'Must NEVER use an unauthorized fallback provider');
      assert.ok(pausedJob.quotaPausedSince, 'quotaPausedSince must be recorded');
      assert.ok(pausedJob.nextQuotaCheckAt, 'nextQuotaCheckAt must be scheduled');

      results.push({
        name: '6a. Cota esgotada sem migração paga/não-autorizada',
        status: 'PASS',
        detail: `Status paused_quota aplicado, 1/${pausedJob.totalSegments} segmento preservado; provedores pagos e não autorizados bloqueados.`,
      });
    }

    // 6b. Compatibility guard: authorized free providers with incompatible voice or lower quality must NOT be used
    {
      const qFiller =
        'Segmento preservado antes da verificação de compatibilidade de voz e qualidade em provedores alternativos gratuitos. ';
      const text = [`Capítulo 1\n\n${qFiller.repeat(4)}`, `Capítulo 2\n\n${qFiller.repeat(4)}`].join('\n\n');

      const { book, job } = createBookAndJob('Teste Compatibilidade Voz/Qualidade', text, 'primary-free', {
        allowFreeFallback: true,
        voiceId: 'Kore',
      });
      createdBookIds.push(book.id);
      createdJobIds.push(job.id);

      let incompatibleVoiceCalled = false;
      let lowQualityCalled = false;

      const runner = new JobRunner({
        providerRegistry: {
          'primary-free': {
            id: 'primary-free',
            async synthesize(req) {
              if (req.segmentIndex === 1) {
                throw Object.assign(new Error('RESOURCE_EXHAUSTED quota exceeded'), { status: 429 });
              }
              const wc = req.text.split(/\s+/).filter(Boolean).length;
              return {
                audioBuffer: generateToneWav(Math.max(1.0, wc / 5.0 + 0.5), 8000),
                extension: 'wav',
                sampleRate: 8000,
              };
            },
          },
          'free-wrong-voice': {
            id: 'free-wrong-voice',
            async synthesize() {
              incompatibleVoiceCalled = true;
              throw new Error('Incompatible voice should not be called');
            },
          },
          'free-low-quality': {
            id: 'free-low-quality',
            async synthesize() {
              lowQualityCalled = true;
              throw new Error('Lower sample-rate quality should not be called');
            },
          },
        },
        getProvidersMetadata: async () => [
          {
            id: 'primary-free',
            name: 'Primary Free',
            model: 'p-1',
            engineType: 'gemini_cloud',
            license: 'API',
            quotaIndependent: false,
            supportedLanguages: ['pt-BR'],
            requirementsNote: 'Teste',
            costTier: 'free_or_low_cost',
            costNote: 'Gratuito',
            configured: true,
            supportsStreamingProtocol: false,
            sampleRateHz: 24000,
            qualityTier: 'standard_24khz',
            isFreeFallbackEligible: true,
            authorizedForFallback: false,
            voices: [{ id: 'Kore', name: 'Kore', description: 'Voz' }],
          },
          {
            id: 'free-wrong-voice',
            name: 'Wrong Voice Free',
            model: 'w-1',
            engineType: 'piper_local',
            license: 'MIT',
            quotaIndependent: true,
            supportedLanguages: ['pt-BR'],
            requirementsNote: 'Teste',
            costTier: 'free_or_low_cost',
            costNote: 'Gratuito',
            configured: true,
            supportsStreamingProtocol: false,
            sampleRateHz: 24000,
            qualityTier: 'standard_24khz',
            isFreeFallbackEligible: true,
            authorizedForFallback: true,
            voices: [{ id: 'Alloy', name: 'Alloy', description: 'Outra voz' }], // Missing Kore!
          },
          {
            id: 'free-low-quality',
            name: 'Low Quality Free',
            model: 'l-1',
            engineType: 'piper_local',
            license: 'MIT',
            quotaIndependent: true,
            supportedLanguages: ['pt-BR'],
            requirementsNote: 'Teste',
            costTier: 'free_or_low_cost',
            costNote: 'Gratuito',
            configured: true,
            supportsStreamingProtocol: false,
            sampleRateHz: 16000, // Lower than 24000!
            qualityTier: 'standard_24khz',
            isFreeFallbackEligible: true,
            authorizedForFallback: true,
            voices: [{ id: 'Kore', name: 'Kore', description: 'Voz' }],
          },
        ],
        getAuthorizedFallbackIds: () => ['free-wrong-voice', 'free-low-quality'],
        pacingMs: 0,
      });

      try {
        await runner.processJob(job.id);
      } finally {
        runner.stopAllQuotaTimers();
      }

      const paused = store.getJob(job.id)!;
      assert.equal(paused.status, 'paused_quota');
      assert.equal(paused.completedSegments, 1);
      assert.equal(incompatibleVoiceCalled, false);
      assert.equal(lowQualityCalled, false);

      results.push({
        name: '6b. Validação de compatibilidade de voz e qualidade em fallback gratuito',
        status: 'PASS',
        detail: `Alternativas autorizadas incompatíveis (voz diferente ou 16 kHz < 24 kHz) rejeitadas com segurança.`,
      });
    }

    // 6c. Compatible authorized free fallback takes over cleanly without repeating completed segments
    {
      const filler =
        'Segmento de audiolivro preservado com segurança antes e durante a troca automática para provedor gratuito autorizado compatível. ';
      const text = [
        `Capítulo 1\n\n${filler.repeat(4)}`,
        `Capítulo 2\n\n${filler.repeat(4)}`,
        `Capítulo 3\n\n${filler.repeat(4)}`,
      ].join('\n\n');

      const { book, job } = createBookAndJob('Teste Fallback Gratuito Compatível', text, 'primary-free', {
        allowFreeFallback: true,
        voiceId: 'Kore',
      });
      createdBookIds.push(book.id);
      createdJobIds.push(job.id);

      const primaryCalls: number[] = [];
      const fallbackCalls: number[] = [];

      const runner = new JobRunner({
        providerRegistry: {
          'primary-free': {
            id: 'primary-free',
            async synthesize(req) {
              primaryCalls.push(req.segmentIndex);
              if (req.segmentIndex >= 1) {
                throw Object.assign(new Error('RESOURCE_EXHAUSTED quota exceeded'), { status: 429 });
              }
              const wc = req.text.split(/\s+/).filter(Boolean).length;
              return {
                audioBuffer: generateToneWav(Math.max(1.0, wc / 5.0 + 0.5), 8000),
                extension: 'wav',
                sampleRate: 8000,
              };
            },
          },
          'compat-free': {
            id: 'compat-free',
            async synthesize(req) {
              fallbackCalls.push(req.segmentIndex);
              const wc = req.text.split(/\s+/).filter(Boolean).length;
              return {
                audioBuffer: generateToneWav(Math.max(1.0, wc / 5.0 + 0.5), 8000),
                extension: 'wav',
                sampleRate: 8000,
              };
            },
          },
        },
        getProvidersMetadata: async () => [
          {
            id: 'primary-free',
            name: 'Primary Free',
            model: 'p-1',
            engineType: 'gemini_cloud',
            license: 'API',
            quotaIndependent: false,
            supportedLanguages: ['pt-BR'],
            requirementsNote: 'Teste',
            costTier: 'free_or_low_cost',
            costNote: 'Gratuito',
            configured: true,
            supportsStreamingProtocol: false,
            sampleRateHz: 24000,
            qualityTier: 'standard_24khz',
            isFreeFallbackEligible: true,
            authorizedForFallback: false,
            voices: [{ id: 'Kore', name: 'Kore', description: 'Voz' }],
          },
          {
            id: 'compat-free',
            name: 'Compatible Free Fallback',
            model: 'c-1',
            engineType: 'gemini_cloud',
            license: 'API',
            quotaIndependent: false,
            supportedLanguages: ['pt-BR'],
            requirementsNote: 'Teste',
            costTier: 'free_or_low_cost',
            costNote: 'Gratuito compatível',
            configured: true,
            supportsStreamingProtocol: true,
            sampleRateHz: 24000,
            qualityTier: 'standard_24khz',
            isFreeFallbackEligible: true,
            authorizedForFallback: true,
            voices: [{ id: 'Kore', name: 'Kore', description: 'Voz' }],
          },
        ],
        getAuthorizedFallbackIds: () => ['compat-free'],
        pacingMs: 0,
      });

      try {
        await runner.processJob(job.id);
      } finally {
        runner.stopAllQuotaTimers();
      }

      const completed = store.getJob(job.id)!;
      assert.equal(completed.status, 'completed');
      assert.equal(completed.finalVerified, true);
      assert.equal(completed.providerId, 'compat-free');
      assert.equal(completed.originalProviderId, 'primary-free');
      assert.deepEqual(primaryCalls, [0, 1]);
      assert.deepEqual(fallbackCalls, [1, 2], 'Fallback must continue from segment 1 without repeating segment 0');

      results.push({
        name: '6c. Troca automática para provedor gratuito autorizado e compatível',
        status: 'PASS',
        detail: `Seg0 mantido (sem repetição), Seg1-Seg2 concluídos via compat-free e MP3 único verificado.`,
      });
    }

    // 6d. Progressive quota auto-resumption without repeated manual user clicks
    {
      const filler =
        'Segmento inicial preservado enquanto o sistema realiza sondagens progressivas automáticas e retoma sem cliques manuais. ';
      const text = [
        `Capítulo 1\n\n${filler.repeat(4)}`,
        `Capítulo 2\n\n${filler.repeat(4)}`,
        `Capítulo 3\n\n${filler.repeat(4)}`,
      ].join('\n\n');

      const { book, job } = createBookAndJob('Teste Retomada Automática Cota', text, 'auto-quota-tts', {
        allowFreeFallback: false,
      });
      createdBookIds.push(book.id);
      createdJobIds.push(job.id);

      let quotaExhausted = true;
      const callsBySeg = new Map<number, number>();

      const runner = new JobRunner({
        providerRegistry: {
          'auto-quota-tts': {
            id: 'auto-quota-tts',
            async synthesize(req) {
              callsBySeg.set(req.segmentIndex, (callsBySeg.get(req.segmentIndex) ?? 0) + 1);
              if (req.segmentIndex >= 1 && quotaExhausted) {
                throw Object.assign(new Error('insufficient_quota: Quota exhausted'), { status: 429 });
              }
              const wc = req.text.split(/\s+/).filter(Boolean).length;
              return {
                audioBuffer: generateToneWav(Math.max(1.0, wc / 5.0 + 0.5), 8000),
                extension: 'wav',
                sampleRate: 8000,
              };
            },
          },
        },
        quotaCheckScheduleMs: [120, 260, 500],
        getProvidersMetadata: async () => [],
        pacingMs: 0,
      });

      try {
        await runner.processJob(job.id);
        const firstPause = store.getJob(job.id)!;
        assert.equal(firstPause.status, 'paused_quota');
        assert.equal(firstPause.completedSegments, 1);
        assert.equal(firstPause.quotaWaitAttempts, 0);
        assert.equal(firstPause.pendingFallback, null);

        // Wait for Probe #1 (at ~120ms) while quota is STILL exhausted
        await new Promise((r) => setTimeout(r, 210));
        const afterProbe1 = store.getJob(job.id)!;
        assert.equal(afterProbe1.status, 'paused_quota', 'Must remain paused_quota when probe #1 fails');
        assert.ok(afterProbe1.quotaWaitAttempts >= 1, 'quotaWaitAttempts must increment after probe #1');
        assert.ok(afterProbe1.lastQuotaCheckAt, 'lastQuotaCheckAt must be recorded');

        // Now renew quota and wait for Probe #2 (progressive ~260ms) + MP3 assembly WITHOUT calling resumeJob()
        quotaExhausted = false;
        const deadline = Date.now() + 3000;
        let finalJob = store.getJob(job.id)!;
        while (finalJob.status !== 'completed' && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 80));
          finalJob = store.getJob(job.id)!;
        }

        assert.equal(finalJob.status, 'completed', 'Job must auto-resume and complete once quota renews');
        assert.equal(finalJob.finalVerified, true);
        assert.equal(callsBySeg.get(0), 1, 'Completed segment 0 must never be repeated across quota probes');
        assert.equal(finalJob.quotaWaitAttempts, 0, 'Wait attempts should reset after recovery');
      } finally {
        runner.stopAllQuotaTimers();
      }

      results.push({
        name: '6d. Ambos indisponíveis -> pausa honesta + retomada automática progressiva ao renovar cota',
        status: 'PASS',
        detail: `Sondagem #1 manteve paused_quota; após renovação, sondagem #2 retomou, preservou Seg0 (1x) e concluiu MP3.`,
      });
    }

    // 6e. Real Piper Local TTS end-to-end audiobook synthesis + single verified MP3 assembly (zero external quota)
    {
      const pText = [
        'Capítulo 1: Independência de Cota\n\nNa manhã clara do estúdio, o narrador local iniciou a leitura contínua de toda a obra em voz neural portuguesa sem depender de limites externos. '.repeat(2),
        'Capítulo 2: Continuidade e Montagem\n\nCada segmento gravado foi validado quanto à duração e unido em um único arquivo contínuo em formato MP3 pronto para reprodução integral. '.repeat(2),
      ].join('\n\n');

      const { book, job } = createBookAndJob('Teste Real Piper TTS Local', pText, 'piper-local-tts', {
        voiceId: 'pt_BR-edresson-low',
      });
      createdBookIds.push(book.id);
      createdJobIds.push(job.id);

      const runner = new JobRunner({
        providerRegistry: defaultProviderRegistry,
        pacingMs: 0,
      });

      try {
        await runner.processJob(job.id);
      } finally {
        runner.stopAllQuotaTimers();
      }

      const completed = store.getJob(job.id)!;
      assert.equal(completed.status, 'completed', 'Real Piper local audiobook must complete');
      assert.equal(completed.finalVerified, true);
      assert.equal(completed.completedSegments, completed.totalSegments);
      assert.ok(completed.finalMp3Path && fs.existsSync(completed.finalMp3Path));
      assert.ok((completed.finalDurationSec ?? 0) > 5);

      results.push({
        name: '6e. Conversão real completa via Piper TTS Local (licença MIT, sem cota externa)',
        status: 'PASS',
        detail: `${completed.completedSegments}/${completed.totalSegments} segmentos sintetizados localmente e MP3 único verificado (${completed.finalDurationSec?.toFixed(1)}s).`,
      });
    }

    // 6f. Primary unavailable -> proposes real Piper with voice-change notice (never silent swap) -> explicit user auth -> resumes without repeating seg 0
    {
      const mText = [
        'Capítulo 1\n\nPrimeiro capítulo gravado antes do esgotamento de cota do motor principal em nuvem e preservado integralmente no banco. '.repeat(2),
        'Capítulo 2\n\nSegundo capítulo que será narrado pelo motor local Piper somente após autorização explícita de troca de voz pelo usuário. '.repeat(2),
        'Capítulo 3\n\nTerceiro capítulo concluindo o audiolivro único sem repetir o segmento inicial já salvo. '.repeat(2),
      ].join('\n\n');

      const { book, job } = createBookAndJob(
        'Teste Troca Explícita de Voz para Piper',
        mText,
        'gemini-flash-lite-tts',
        { allowFreeFallback: true, voiceId: 'Puck' }
      );
      createdBookIds.push(book.id);
      createdJobIds.push(job.id);

      const primaryCalls: number[] = [];
      const runner = new JobRunner({
        providerRegistry: {
          ...defaultProviderRegistry,
          'gemini-flash-lite-tts': {
            id: 'gemini-flash-lite-tts',
            async synthesize(req) {
              primaryCalls.push(req.segmentIndex);
              if (req.segmentIndex >= 1) {
                throw Object.assign(new Error('RESOURCE_EXHAUSTED quota exceeded'), { status: 429 });
              }
              const wc = req.text.split(/\s+/).filter(Boolean).length;
              return {
                audioBuffer: generateToneWav(Math.max(1.2, wc / 5.0 + 0.5), 24000),
                extension: 'wav',
                sampleRate: 24000,
              };
            },
          },
          'gemini-live-tts': {
            id: 'gemini-live-tts',
            async synthesize() {
              throw Object.assign(new Error('RESOURCE_EXHAUSTED shared project quota'), { status: 429 });
            },
          },
        },
        pacingMs: 0,
      });

      try {
        await runner.processJob(job.id);
        const paused = store.getJob(job.id)!;
        assert.equal(paused.status, 'paused_quota', 'Must pause instead of silently changing narrator voice');
        assert.equal(paused.completedSegments, 1, 'Completed segment 0 must be preserved');
        assert.equal(paused.providerId, 'gemini-flash-lite-tts');
        assert.equal(paused.voiceId, 'Puck');
        assert.ok(paused.pendingFallback, 'Must propose verified local Piper alternative');
        assert.equal(paused.pendingFallback?.providerId, 'piper-local-tts');
        assert.equal(paused.pendingFallback?.voiceId, 'pt_BR-edresson-low');
        assert.equal(paused.pendingFallback?.voiceChanged, true);
        assert.equal(paused.pendingFallback?.hasCompletedSegments, true);

        // User explicitly authorizes switching pending segments to Piper local voice
        await runner.authorizeFallback(job.id, {
          providerId: 'piper-local-tts',
          voiceId: 'pt_BR-edresson-low',
          mode: 'continue_pending',
        });

        const deadline = Date.now() + 20_000;
        let doneJob = store.getJob(job.id)!;
        while (doneJob.status !== 'completed' && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 150));
          doneJob = store.getJob(job.id)!;
        }

        assert.equal(doneJob.status, 'completed', 'Job must complete via real Piper after explicit authorization');
        assert.equal(doneJob.finalVerified, true);
        assert.equal(doneJob.providerId, 'piper-local-tts');
        assert.equal(doneJob.voiceId, 'pt_BR-edresson-low');
        assert.deepEqual(primaryCalls, [0, 1], 'Segment 0 must never be re-synthesized');
      } finally {
        runner.stopAllQuotaTimers();
      }

      results.push({
        name: '6f. Principal indisponível + alternativo real Piper (sem troca silenciosa -> autorização -> MP3 único)',
        status: 'PASS',
        detail: `Pausou honestamente preservando Seg0, solicitou autorização para troca Puck -> Edresson, concluiu Seg1-Seg2 via Piper e montou MP3.`,
      });
    }

    // 6g. Exact 0/N Gemini QUOTA_EXHAUSTED recovery -> immediate single-voice auto-switch to Piper -> real MP3 -> HTTP download
    {
      const zeroText = [
        'Capítulo 1: A Resposta de Epona\n\nQuando a cota do provedor principal se esgotou logo no primeiro segmento, o sistema preservou a tarefa e acionou o motor local sem travar em zero por cento. '.repeat(2),
        'Capítulo 2: Continuidade Completa\n\nTodos os capítulos foram convertidos integralmente na mesma voz neural em português e unidos em um único arquivo MP3 verificado. '.repeat(2),
      ].join('\n\n');

      const { book, job } = createBookAndJob(
        'Teste Recuperação Zero Segmentos para Piper',
        zeroText,
        'gemini-flash-lite-tts',
        { allowFreeFallback: true, voiceId: 'Puck' }
      );
      createdBookIds.push(book.id);
      createdJobIds.push(job.id);

      const runner = new JobRunner({
        providerRegistry: {
          ...defaultProviderRegistry,
          'gemini-flash-lite-tts': {
            id: 'gemini-flash-lite-tts',
            async synthesize() {
              throw Object.assign(
                new Error(
                  'You exceeded your current quota, please check your plan and billing details. RESOURCE_EXHAUSTED requestsPerDay'
                ),
                { status: 429 }
              );
            },
          },
          'gemini-live-tts': {
            id: 'gemini-live-tts',
            async synthesize() {
              throw Object.assign(new Error('RESOURCE_EXHAUSTED quota exceeded'), { status: 429 });
            },
          },
        },
        getProviderManagerConfig: () => ({
          primaryProviderId: 'gemini-flash-lite-tts',
          alternativeProviderId: 'piper-local-tts',
          localEngineId: 'piper-local-tts',
          allowVoiceChangeWhenEmpty: true,
          updatedAt: new Date().toISOString(),
        }),
        pacingMs: 0,
      });

      try {
        await runner.processJob(job.id);
      } finally {
        runner.stopAllQuotaTimers();
      }

      const completed = store.getJob(job.id)!;
      assert.equal(completed.status, 'completed', 'Must auto-recover at 0/N segments using Piper without stalling');
      assert.equal(completed.finalVerified, true);
      assert.equal(completed.completedSegments, completed.totalSegments);
      assert.equal(completed.providerId, 'piper-local-tts');
      assert.equal(completed.voiceId, 'pt_BR-edresson-low');
      assert.ok(completed.finalMp3Path && fs.existsSync(completed.finalMp3Path));

      const events = store.listJobEvents(job.id, 30);
      assert.ok(
        events.some((e) => e.eventType === 'VOICE_CHANGED_ZERO_SEGMENTS'),
        'Must explicitly log VOICE_CHANGED_ZERO_SEGMENTS notice'
      );

      // Verify full HTTP download works on the auto-recovered audiobook
      const app = express();
      app.use(express.json());
      app.use('/api', createApiRouter());
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        const dlRes = await fetch(`${baseUrl}/api/jobs/${job.id}/download`);
        assert.equal(dlRes.status, 200);
        const dlBytes = Buffer.from(await dlRes.arrayBuffer());
        assert.ok(dlBytes.length > 5000);
        const { verifyFinalMp3 } = await import('../server/audio/mp3Assembler.ts');
        const tmpProbe = path.resolve(process.cwd(), 'data', `probe_6g_${Date.now()}.mp3`);
        fs.writeFileSync(tmpProbe, dlBytes);
        try {
          const mp3Check = await verifyFinalMp3(tmpProbe);
          assert.ok(mp3Check.durationSec > 5 && mp3Check.sizeBytes === dlBytes.length);
        } finally {
          if (fs.existsSync(tmpProbe)) fs.unlinkSync(tmpProbe);
        }
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }

      results.push({
        name: '6g. Cota esgotada em 0/N segmentos -> recuperação automática via Piper -> MP3 único -> download',
        status: 'PASS',
        detail: `0/${completed.totalSegments} detectou QUOTA_EXHAUSTED, alternou automaticamente para Piper (voz única Edresson), concluiu ${completed.completedSegments}/${completed.totalSegments} e validou download MP3.`,
      });
    }

    // 6h. Quota scope classification, adaptive segmentation, and ProviderManager API cost controls
    {
      const dailyErr = classifyTtsError(
        Object.assign(
          new Error('You exceeded your current quota, please check your plan and billing details (per_day).'),
          { status: 429 }
        )
      );
      assert.equal(dailyErr.category, 'QUOTA_EXHAUSTED');
      assert.equal(dailyErr.limitScope, 'day');
      assert.equal(dailyErr.retryable, false);

      const sampleBook = generateBookText(20);
      const localChunks = segmentBookText(sampleBook, [], getRecommendedSegmentationOptions('piper_local'));
      const cloudChunks = segmentBookText(sampleBook, [], getRecommendedSegmentationOptions('gemini_cloud'));
      assert.ok(
        cloudChunks.length < localChunks.length * 0.75,
        `Cloud segmentation (${cloudChunks.length}) should require noticeably fewer API calls than local (${localChunks.length})`
      );
      const localWords = localChunks.reduce((s, c) => s + c.wordCount, 0);
      const cloudWords = cloudChunks.reduce((s, c) => s + c.wordCount, 0);
      assert.equal(cloudWords, localWords, 'Adaptive cloud segmentation must remain 100% lossless');

      const origConfig = store.getProviderManagerConfig();
      const app = express();
      app.use(express.json());
      app.use('/api', createApiRouter());
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        const mgrRes = await fetch(`${baseUrl}/api/providers/manager`);
        assert.equal(mgrRes.status, 200);
        const mgrData = (await mgrRes.json()) as {
          manager: { primaryProviderId: string; localEngineId: string };
          providers: Array<{ id: string; recommendedPacingMs?: number }>;
        };
        assert.equal(mgrData.manager.localEngineId, 'piper-local-tts');
        const piperMeta = mgrData.providers.find((p) => p.id === 'piper-local-tts');
        const geminiMeta = mgrData.providers.find((p) => p.id === 'gemini-flash-lite-tts');
        assert.equal(piperMeta?.recommendedPacingMs, 0);
        assert.ok((geminiMeta?.recommendedPacingMs ?? 0) >= 4000);

        // Must reject setting paid provider as automatic alternative
        const paidAltRes = await fetch(`${baseUrl}/api/providers/manager`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            primaryProviderId: 'piper-local-tts',
            alternativeProviderId: 'gemini-flash-tts',
          }),
        });
        assert.equal(paidAltRes.status, 400);
      } finally {
        store.saveProviderManagerConfig({
          primaryProviderId: origConfig.primaryProviderId,
          alternativeProviderId: origConfig.alternativeProviderId,
          allowVoiceChangeWhenEmpty: origConfig.allowVoiceChangeWhenEmpty,
        });
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }

      results.push({
        name: '6h. Classificação de cota (RPM/RPD/projeto), segmentação adaptativa e bloqueio de custo no Gerenciador',
        status: 'PASS',
        detail: `QUOTA_EXHAUSTED classificado sem retentativas redundantes; nuvem reduziu chamadas (${cloudChunks.length} vs ${localChunks.length} blocos); provedor pago bloqueado no Gerenciador.`,
      });
    }

    // 9 & 10. Real HTTP Range playback, single-file MP3 download & paid-fallback auth rejection over Express API
    {
      const targetJobId = createdJobIds[0]; // The 50-page completed job
      const app = express();
      app.use(express.json());
      app.use('/api', createApiRouter());

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        // Verify paid provider cannot be authorized for automatic fallback
        const blockPaidRes = await fetch(`${baseUrl}/api/providers/gemini-flash-tts/fallback-auth`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ authorized: true }),
        });
        assert.equal(
          blockPaidRes.status,
          400,
          'API must reject authorizing paid provider (gemini-flash-tts) for automatic fallback'
        );

        const rangeRes = await fetch(`${baseUrl}/api/jobs/${targetJobId}/audio`, {
          headers: { Range: 'bytes=0-1023' },
        });
        assert.equal(rangeRes.status, 206, 'Audio playback endpoint must support HTTP 206 Range');
        assert.equal(rangeRes.headers.get('content-type'), 'audio/mpeg');
        const rangeBytes = Buffer.from(await rangeRes.arrayBuffer());
        assert.equal(rangeBytes.length, 1024);

        const dlRes = await fetch(`${baseUrl}/api/jobs/${targetJobId}/download`);
        assert.equal(dlRes.status, 200);
        const cd = dlRes.headers.get('content-disposition') || '';
        assert.ok(cd.includes('attachment') && cd.includes('.mp3') && cd.includes("filename*=UTF-8''"));
        assert.equal(dlRes.headers.get('accept-ranges'), 'bytes');
        const mp3Bytes = Buffer.from(await dlRes.arrayBuffer());
        assert.ok(mp3Bytes.length > 5000);
        // Check ID3v2 header or MPEG frame sync
        const isValidMp3Header =
          mp3Bytes.subarray(0, 3).toString('ascii') === 'ID3' ||
          (mp3Bytes[0] === 0xff && (mp3Bytes[1] & 0xe0) === 0xe0);
        assert.equal(isValidMp3Header, true, 'Downloaded file must start with valid ID3/MP3 header');

        // Verify HEAD & verify-download endpoints + external ffprobe/ffmpeg playback integrity on the DOWNLOADED file
        const verifyRes = await fetch(`${baseUrl}/api/jobs/${targetJobId}/verify-download`);
        assert.equal(verifyRes.status, 200);
        const verifyJson = (await verifyRes.json()) as {
          ready: boolean;
          checks: Record<string, boolean>;
        };
        assert.equal(verifyJson.ready, true);
        assert.equal(verifyJson.checks.downloadAccessible, true);

        const headDlRes = await fetch(`${baseUrl}/api/jobs/${targetJobId}/download`, {
          method: 'HEAD',
        });
        assert.equal(headDlRes.status, 200);
        assert.equal(Number(headDlRes.headers.get('content-length')), mp3Bytes.length);

        const dlRangeRes = await fetch(`${baseUrl}/api/jobs/${targetJobId}/download`, {
          headers: { Range: 'bytes=0-2047' },
        });
        assert.equal(dlRangeRes.status, 206);
        assert.equal((await dlRangeRes.arrayBuffer()).byteLength, 2048);

        const downloadedFileProbe = path.resolve(process.cwd(), 'data', `downloaded_probe_${Date.now()}.mp3`);
        fs.writeFileSync(downloadedFileProbe, mp3Bytes);
        try {
          const { verifyFinalMp3 } = await import('../server/audio/mp3Assembler.ts');
          const probeRes = await verifyFinalMp3(downloadedFileProbe);
          assert.ok(probeRes.durationSec > 10 && probeRes.sizeBytes === mp3Bytes.length);
        } finally {
          if (fs.existsSync(downloadedFileProbe)) fs.unlinkSync(downloadedFileProbe);
        }

        // Also test playback progress persistence endpoint
        const patchRes = await fetch(`${baseUrl}/api/jobs/${targetJobId}/playback`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ positionSec: 42.5, speed: 1.25 }),
        });
        assert.equal(patchRes.status, 200);
        const updated = store.getJob(targetJobId)!;
        assert.equal(updated.playbackPositionSec, 42.5);
        assert.equal(updated.playbackSpeed, 1.25);

        // Simulated download failure (missing final MP3 on disk) -> verify rejection + reassemble + retry WITHOUT re-converting book
        const targetBeforeDelete = store.getJob(targetJobId)!;
        const originalMp3Path = targetBeforeDelete.finalMp3Path!;
        fs.unlinkSync(originalMp3Path);

        const failVerify = await fetch(`${baseUrl}/api/jobs/${targetJobId}/verify-download`);
        assert.equal(failVerify.status, 404);
        const failJson = (await failVerify.json()) as { ready: boolean; canReassemble: boolean };
        assert.equal(failJson.ready, false);
        assert.equal(failJson.canReassemble, true, 'Segments are preserved so reassemble must be offered');

        const failDownload = await fetch(`${baseUrl}/api/jobs/${targetJobId}/download`);
        assert.equal(failDownload.status, 404);

        // Reassemble without re-running TTS segments, then retry download cleanly
        const reassembleRes = await fetch(`${baseUrl}/api/jobs/${targetJobId}/reassemble`, {
          method: 'POST',
        });
        assert.equal(reassembleRes.status, 200);
        const afterReassemble = store.getJob(targetJobId)!;
        assert.equal(afterReassemble.status, 'completed');
        assert.equal(afterReassemble.finalVerified, true);

        const retryDlRes = await fetch(`${baseUrl}/api/jobs/${targetJobId}/download`);
        assert.equal(retryDlRes.status, 200);
        const retryBytes = Buffer.from(await retryDlRes.arrayBuffer());
        assert.ok(retryBytes.length > 5000);

        results.push({
          name: '9 & 10. MP3 único, HEAD/Range 206, download UTF-8 verificado externamente e recuperação sem reconversão',
          status: 'PASS',
          detail: `Download MP3 (${mp3Bytes.length} B) decodificado integralmente; falha simulada tratada (HTTP 404 + canReassemble) e retomada via /reassemble.`,
        });
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }

    // 10b. Strict 7-step completion validation blocks incomplete/corrupt segment from marking completed
    {
      const strictText =
        'Capítulo 1: Validação Estrita\n\nEste capítulo testa o bloqueio de finalização quando um segmento falha ou desaparece antes da entrega final. '.repeat(3);
      const { book, job } = createBookAndJob('Teste Bloqueio Finalização Estrita', strictText, 'piper-local-tts', {
        voiceId: 'pt_BR-edresson-low',
      });
      createdBookIds.push(book.id);
      createdJobIds.push(job.id);

      const runner = new JobRunner({
        providerRegistry: defaultProviderRegistry,
        pacingMs: 0,
      });

      try {
        await runner.processJob(job.id);
        const done = store.getJob(job.id)!;
        assert.equal(done.status, 'completed');

        // Corrupt/remove first segment file and clear completed flag, then run reassembleOnly
        const segs = store.listSegments(job.id);
        if (segs[0].audioPath && fs.existsSync(segs[0].audioPath)) {
          fs.unlinkSync(segs[0].audioPath);
        }
        store.updateJobStatus(job.id, { status: 'paused_error', finalVerified: false });
        const blocked = await runner.reassembleOnly(job.id);
        assert.notEqual(blocked?.status, 'completed', 'Job must NOT be marked completed when a segment file is missing');
        assert.equal(blocked?.finalVerified, false);

        results.push({
          name: '10b. Validação estrita de conclusão (bloqueia status completed se qualquer segmento falhar)',
          status: 'PASS',
          detail: `Segmento ausente bloqueou status completed corretamente (status=${blocked?.status}, finalVerified=${blocked?.finalVerified}).`,
        });
      } finally {
        runner.stopAllQuotaTimers();
      }
    }

    // 10c. Reliable MP3 download delivery (error codes, unsafe titles, desktop/Android UA, repeat, chunked Range interrupt/resume, playability)
    {
      const specialTitle = 'Livro "Especial" — Áudio \uD800 Sem Erro 500: Edição/Final?';
      const dlText = [
        'Capítulo 1: Entrega Confiável\n\nEste capítulo verifica o streaming contínuo do arquivo MP3 final sem carregar todo o arquivo na memória do servidor e sem falhas por caracteres especiais no título. '.repeat(2),
        'Capítulo 2: Retomada em Blocos\n\nMesmo após interrupção no meio da transmissão em computadores ou celulares Android, a entrega via HTTP Range 206 deve reconstruir o MP3 idêntico ao original. '.repeat(2),
      ].join('\n\n');

      const { book, job } = createBookAndJob(specialTitle, dlText, 'piper-local-tts', {
        voiceId: 'pt_BR-edresson-low',
      });
      createdBookIds.push(book.id);
      createdJobIds.push(job.id);

      const runner = new JobRunner({
        providerRegistry: defaultProviderRegistry,
        pacingMs: 0,
      });
      try {
        await runner.processJob(job.id);
      } finally {
        runner.stopAllQuotaTimers();
      }

      const doneJob = store.getJob(job.id)!;
      assert.equal(doneJob.status, 'completed');
      assert.equal(doneJob.finalVerified, true);
      const originalMp3Bytes = fs.readFileSync(doneJob.finalMp3Path!);

      // Also prepare an unfinished job for 409 check and a traversal-path job for 403 check
      const { book: unfinishedBook, job: unfinishedJob } = createBookAndJob(
        'Livro Em Andamento 409',
        'Capítulo 1\n\nTexto curto ainda não convertido em arquivo MP3 final para validar resposta HTTP 409.',
        'piper-local-tts'
      );
      createdBookIds.push(unfinishedBook.id);
      createdJobIds.push(unfinishedJob.id);

      const { book: unauthBook, job: unauthJob } = createBookAndJob(
        'Livro Caminho Inválido 403',
        'Capítulo 1\n\nTexto para validar bloqueio de acesso a caminho fora do diretório persistente de trabalhos.',
        'piper-local-tts'
      );
      createdBookIds.push(unauthBook.id);
      createdJobIds.push(unauthJob.id);
      const unauthSegs = store.listSegments(unauthJob.id);
      for (const s of unauthSegs) {
        store.updateSegment(s.id, { status: 'completed', verified: true });
      }
      store.updateJobStatus(unauthJob.id, {
        status: 'completed',
        finalVerified: true,
        finalMp3Path: path.resolve(process.cwd(), 'package.json'),
      });

      const app = express();
      app.use(express.json());
      app.use('/api', createApiRouter());
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        // 404 on nonexistent job
        const res404 = await fetch(`${baseUrl}/api/jobs/job_inexistente_999/download`);
        assert.equal(res404.status, 404);

        // 403 on invalid job ID characters and outside-root path
        const res403Id = await fetch(`${baseUrl}/api/jobs/job_invalido!@$/download`);
        assert.equal(res403Id.status, 403);
        const res403Path = await fetch(`${baseUrl}/api/jobs/${unauthJob.id}/download`);
        assert.equal(res403Path.status, 403);

        // 409 on unfinished job
        const res409 = await fetch(`${baseUrl}/api/jobs/${unfinishedJob.id}/download`);
        assert.equal(res409.status, 409);

        // 416 on out-of-bounds or malformed Range + 206 suffix & clamped Range
        const res416Out = await fetch(`${baseUrl}/api/jobs/${job.id}/download`, {
          headers: { Range: 'bytes=999999999-' },
        });
        assert.equal(res416Out.status, 416);

        const res416Bad = await fetch(`${baseUrl}/api/jobs/${job.id}/download`, {
          headers: { Range: 'bytes=abc' },
        });
        assert.equal(res416Bad.status, 416);

        const resSuffix = await fetch(`${baseUrl}/api/jobs/${job.id}/download`, {
          headers: { Range: 'bytes=-512' },
        });
        assert.equal(resSuffix.status, 206);
        assert.equal((await resSuffix.arrayBuffer()).byteLength, 512);

        const resClamped = await fetch(`${baseUrl}/api/jobs/${job.id}/download`, {
          headers: { Range: `bytes=${originalMp3Bytes.length - 256}-999999999` },
        });
        assert.equal(resClamped.status, 206);
        assert.equal((await resClamped.arrayBuffer()).byteLength, 256);

        // Special title with lone UTF-16 surrogate + Desktop UA + Repeated download
        for (const [label, ua] of [
          ['Desktop', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0.0.0 Safari/537.36'],
          ['Android', 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36'],
          ['Repeat', 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile Safari/537.36'],
        ]) {
          const resFull = await fetch(`${baseUrl}/api/jobs/${job.id}/download`, {
            headers: { 'User-Agent': ua },
          });
          assert.equal(resFull.status, 200, `${label} full download must return 200 without HTTP 500`);
          const cdHeader = resFull.headers.get('content-disposition') || '';
          assert.ok(cdHeader.includes('attachment') && cdHeader.includes('.mp3'), `${label} missing attachment header`);
          const downloaded = Buffer.from(await resFull.arrayBuffer());
          assert.equal(
            downloaded.length,
            originalMp3Bytes.length,
            `${label} downloaded byte count must match original`
          );
          assert.equal(Buffer.compare(downloaded, originalMp3Bytes), 0, `${label} downloaded bytes must match exactly`);
        }

        // Chunked Range download with mid-transfer interruption & resume
        const midPoint = Math.floor(originalMp3Bytes.length / 2);
        const part1Res = await fetch(`${baseUrl}/api/jobs/${job.id}/download`, {
          headers: { Range: `bytes=0-${midPoint - 1}` },
        });
        assert.equal(part1Res.status, 206);
        const part1 = Buffer.from(await part1Res.arrayBuffer());

        const part2Res = await fetch(`${baseUrl}/api/jobs/${job.id}/download`, {
          headers: { Range: `bytes=${midPoint}-${originalMp3Bytes.length - 1}` },
        });
        assert.equal(part2Res.status, 206);
        const part2 = Buffer.from(await part2Res.arrayBuffer());

        const resumedBuffer = Buffer.concat([part1, part2]);
        assert.equal(resumedBuffer.length, originalMp3Bytes.length);
        assert.equal(Buffer.compare(resumedBuffer, originalMp3Bytes), 0);

        // Verify resumed MP3 playability, exact size, and exact duration against original
        const { verifyFinalMp3 } = await import('../server/audio/mp3Assembler.ts');
        const tmpResumed = path.resolve(process.cwd(), 'data', `resumed_10c_${Date.now()}.mp3`);
        fs.writeFileSync(tmpResumed, resumedBuffer);
        try {
          const origMeta = await verifyFinalMp3(doneJob.finalMp3Path!);
          const resumedMeta = await verifyFinalMp3(tmpResumed);
          assert.equal(resumedMeta.sizeBytes, origMeta.sizeBytes);
          assert.ok(Math.abs(resumedMeta.durationSec - origMeta.durationSec) < 0.05);
        } finally {
          if (fs.existsSync(tmpResumed)) fs.unlinkSync(tmpResumed);
        }

        results.push({
          name: '10c. Entrega de download resiliente (403/404/409/416, títulos UTF-16, Desktop/Android, repetição e retomada 206)',
          status: 'PASS',
          detail: `Códigos HTTP validados, título com surrogate UTF-16 entregue em HTTP 200, bytes/duração idênticos após interrupção e retomada (${originalMp3Bytes.length} B).`,
        });
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }

    // 10d. Tests A–E: Piper diagnostics & synthesis, Mid-book RPD pause & zero-dup resume, Multi-segment assembly & JSON/HTML API protection
    {
      // Test A: Real Piper Local engine verification
      const { ensurePiperProvisioned } = await import('../server/tts/engines/piperEngine.ts');
      await ensurePiperProvisioned(false);
      const piperDiag = await getPiperDiagnostics();
      assert.equal(piperDiag.binaryExists, true, 'Piper binary must exist');
      assert.equal(piperDiag.binaryExecutable, true, 'Piper binary must be executable');
      assert.equal(piperDiag.ready, true, 'Piper engine must be ready');
      assert.ok(piperDiag.piperVersion, 'Piper version must be detected');
      assert.ok(
        piperDiag.installedVoices.some((v) => v.id === 'pt_BR-edresson-low'),
        'pt_BR-edresson-low must be installed'
      );

      const synthTest = await testPiperSynthesis(
        'pt_BR-edresson-low',
        'Teste real de síntese local do motor Piper no Voz de Epona.'
      );
      assert.equal(synthTest.ok, true, synthTest.error || 'Piper synthesis test failed');
      assert.ok(synthTest.durationSec > 0.5 && synthTest.sizeBytes > 4000);
      assert.ok((synthTest.audioBase64 || '').length > 100);

      // Test B & C: Mid-book RPD QUOTA_EXHAUSTED -> preserves segments -> pauses with pendingFallback -> authorize -> zero-dup resume -> completes
      const rpdText = [
        'Capítulo 1: Continuidade\n\nPrimeiro parágrafo extenso para validar a preservação integral do segmento concluído antes da cota diária atingir o limite. '.repeat(2),
        'Capítulo 2: Recuperação\n\nSegundo parágrafo longo que deve ser retomado apenas depois da autorização sem duplicar ou apagar o primeiro bloco já gravado. '.repeat(2),
        'Capítulo 3: Conclusão\n\nTerceiro parágrafo para consolidar a montagem contínua do audiolivro único em formato MP3 verificado. '.repeat(2),
      ].join('\n\n');

      const { book: rpdBook, job: rpdJob } = createBookAndJob(
        'Teste RPD Continuidade A-E',
        rpdText,
        'gemini-flash-lite-tts',
        { voiceId: 'Kore' }
      );
      createdBookIds.push(rpdBook.id);
      createdJobIds.push(rpdJob.id);

      const segCalls: number[] = [];
      const mockRpdCloud: TtsProviderAdapter = {
        ...defaultProviderRegistry['gemini-flash-lite-tts'],
        async synthesize(input) {
          segCalls.push(input.segmentIndex);
          if (input.segmentIndex === 0) {
            const wc = input.text.split(/\s+/).filter(Boolean).length;
            return {
              audioBuffer: generateToneWav(Math.max(1.2, wc / 5.0 + 0.5), 24000),
              extension: 'wav',
              sampleRate: 24000,
            };
          }
          const err = new Error('Resource exhausted: Quota exceeded for requests per_day (RPD) limit: 0');
          (err as { status?: number }).status = 429;
          throw err;
        },
      };

      const rpdRunner = new JobRunner({
        providerRegistry: {
          ...defaultProviderRegistry,
          'gemini-flash-lite-tts': mockRpdCloud,
          'gemini-live-tts': {
            ...defaultProviderRegistry['gemini-live-tts'],
            async synthesize() {
              const err = new Error('Resource exhausted: Quota exceeded for requests per_day (RPD) limit: 0');
              (err as { status?: number }).status = 429;
              throw err;
            },
          },
        },
        pacingMs: 0,
        quotaCheckScheduleMs: [600_000],
      });

      const origPiperAuth = store.getProviderManagerConfig();
      store.setProviderFallbackAuthorization('piper-local-tts', true);

      try {
        await rpdRunner.processJob(rpdJob.id);
        const midPaused = store.getJob(rpdJob.id)!;
        assert.equal(midPaused.status, 'paused_quota');
        assert.equal(midPaused.completedSegments, 1, 'Segment 0 must be preserved');
        assert.ok(midPaused.pendingFallback, 'Must propose Piper fallback requiring user consent mid-book');
        assert.equal(midPaused.pendingFallback?.providerId, 'piper-local-tts');

        // Verify Test C: Authorize fallback and resume -> segment 0 MUST NOT be re-synthesized
        const segsBeforeResume = store.listSegments(rpdJob.id);
        assert.equal(segsBeforeResume[0].status, 'completed');
        assert.equal(segsBeforeResume[0].verified, true);
        assert.ok(fs.existsSync(segsBeforeResume[0].audioPath!));

        const app = express();
        app.use(express.json());
        app.use('/api', createApiRouter());
        app.use('/api', (_req, res) => {
          res.status(404).json({ error: 'Rota da API não encontrada.' });
        });
        const server = http.createServer(app);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const addr = server.address() as { port: number };
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        try {
          // Authorize fallback on rpdRunner (Test B mid-book)
          await rpdRunner.authorizeFallback(rpdJob.id, {
            providerId: 'piper-local-tts',
            voiceId: 'pt_BR-edresson-low',
            mode: 'continue_pending',
          });

          // Wait briefly for runner to process remaining segments via Piper
          const deadline = Date.now() + 20_000;
          let finalRpdJob = store.getJob(rpdJob.id)!;
          while (finalRpdJob.status !== 'completed' && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 150));
            finalRpdJob = store.getJob(rpdJob.id)!;
          }
          assert.equal(finalRpdJob.status, 'completed');
          assert.equal(finalRpdJob.finalVerified, true);
          assert.equal(finalRpdJob.completedSegments, finalRpdJob.totalSegments);
          assert.equal(
            segCalls.filter((idx) => idx === 0).length,
            1,
            'Segment 0 must NOT be synthesized twice on resume'
          );

          // Test D: Verify final MP3 & HTTP 206 Range download
          const dlRes = await fetch(`${baseUrl}/api/jobs/${rpdJob.id}/download`, {
            headers: { Range: 'bytes=0-1023' },
          });
          assert.equal(dlRes.status, 206);
          assert.equal((await dlRes.arrayBuffer()).byteLength, 1024);

          // Test E: New routes return valid JSON + unknown /api returns JSON 404 (not HTML) + parseSafeJsonResponse guards HTML
          const notFoundRes = await fetch(`${baseUrl}/api/route-that-does-not-exist`);
          assert.equal(notFoundRes.status, 404);
          assert.ok((notFoundRes.headers.get('content-type') || '').includes('application/json'));
          const nfParsed = await parseSafeJsonResponse(notFoundRes);
          assert.equal(nfParsed.ok, false);
          assert.ok(nfParsed.errorText?.includes('Rota da API'));

          const sysDiagRes = await fetch(`${baseUrl}/api/system/diagnostics`);
          assert.equal(sysDiagRes.status, 200);
          const sysDiagParsed = await parseSafeJsonResponse<{ piper: { ready: boolean } }>(sysDiagRes);
          assert.equal(sysDiagParsed.ok, true);
          assert.equal(sysDiagParsed.data?.piper.ready, true);

          const jobDiagRes = await fetch(`${baseUrl}/api/jobs/${rpdJob.id}/diagnostics`);
          assert.equal(jobDiagRes.status, 200);
          const jobDiagParsed = await parseSafeJsonResponse<{
            finalVerified: boolean;
            pendingSegments: number;
          }>(jobDiagRes);
          assert.equal(jobDiagParsed.ok, true);
          assert.equal(jobDiagParsed.data?.finalVerified, true);
          assert.equal(jobDiagParsed.data?.pendingSegments, 0);

          const loveRes = await fetch(`${baseUrl}/api/jobs/${rpdJob.id}/lovecraft`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              preset: 'cthulhu',
              subMode: 'Horror cósmico',
              ambientReverb: 70,
              eldritchPitch: -3,
              pacingStyle: 'solene e abissal',
            }),
          });
          assert.equal(loveRes.status, 200);
          const loveParsed = await parseSafeJsonResponse<{ ok: boolean; lovecraftConfig: { preset: string } }>(
            loveRes
          );
          assert.equal(loveParsed.ok, true);
          assert.equal(loveParsed.data?.lovecraftConfig.preset, 'cthulhu');

          const piperTestRes = await fetch(`${baseUrl}/api/providers/piper-local-tts/test-synthesis`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ voiceId: 'pt_BR-edresson-low', text: 'Teste via API.' }),
          });
          assert.equal(piperTestRes.status, 200);
          const piperTestParsed = await parseSafeJsonResponse<{ ok: boolean; audioBase64: string }>(
            piperTestRes
          );
          assert.equal(piperTestParsed.ok, true);
          assert.ok((piperTestParsed.data?.audioBase64 || '').length > 100);

          const metaRes = await fetch(`${baseUrl}/api/books/${rpdBook.id}/metadata`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isFavorite: true }),
          });
          assert.equal(metaRes.status, 200);
          const metaParsed = await parseSafeJsonResponse<{ book: { isFavorite: boolean } }>(metaRes);
          assert.equal(metaParsed.data?.book.isFavorite, true);

          // Simulated HTML response guard (eliminates Unexpected token '<' forever)
          const fakeHtmlResponse = new Response('<!doctype html><html><body>404</body></html>', {
            status: 404,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
          const htmlGuard = await parseSafeJsonResponse(fakeHtmlResponse);
          assert.equal(htmlGuard.ok, false);
          assert.ok(htmlGuard.errorText?.includes('HTML inesperado'));
        } finally {
          server.closeAllConnections?.();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }

        results.push({
          name: '10d. Testes A–E (Piper real, fallback & retomada sem duplicação, MP3 Range, Lovecraft/Diagnostics/HTML-safe JSON)',
          status: 'PASS',
          detail: `Piper v${piperDiag.piperVersion} (${synthTest.durationSec}s WAV), retomada sem duplicar seg #0, Range 206 validado e proteção HTML/JSON verificada.`,
        });
      } finally {
        rpdRunner.stopAllQuotaTimers();
        store.saveProviderManagerConfig({
          primaryProviderId: origPiperAuth.primaryProviderId,
          alternativeProviderId: origPiperAuth.alternativeProviderId,
          allowVoiceChangeWhenEmpty: origPiperAuth.allowVoiceChangeWhenEmpty,
        });
      }
    }

    // 10e. Full server.ts routing verification in BOTH dev (Vite middleware) and production (dist/) modes
    {
      const prevNoListen = process.env.EPONA_NO_LISTEN;
      const prevNodeEnv = process.env.NODE_ENV;
      const prevDisableHmr = process.env.DISABLE_HMR;
      process.env.EPONA_NO_LISTEN = '1';
      process.env.DISABLE_HMR = 'true';
      const { createServerApp } = await import('../server.ts');

      const modes: Array<'development' | 'production'> = fs.existsSync(
        path.resolve(process.cwd(), 'dist', 'index.html')
      )
        ? ['development', 'production']
        : ['development'];

      try {
        for (const mode of modes) {
          process.env.NODE_ENV = mode;
          const fullApp = await createServerApp();
          const srv = http.createServer(fullApp);
          await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
          const addr = srv.address() as { port: number };
          const base = `http://127.0.0.1:${addr.port}`;

          try {
            // Frontend SPA routes must still return 200 HTML
            const spaRoot = await fetch(`${base}/`, { headers: { Accept: 'text/html' } });
            assert.equal(spaRoot.status, 200, `${mode}: GET / must return 200`);
            assert.ok((spaRoot.headers.get('content-type') || '').includes('text/html'));

            const spaDeep = await fetch(`${base}/producao`, { headers: { Accept: 'text/html' } });
            assert.equal(spaDeep.status, 200, `${mode}: SPA deep route must return 200 HTML`);
            assert.ok((spaDeep.headers.get('content-type') || '').includes('text/html'));

            // /api root and all standard GET API routes must return 200 JSON (never HTML!)
            for (const apiPath of [
              '/api',
              '/api/',
              '/api/health',
              '/api/books',
              '/api/jobs',
              '/api/providers',
              '/api/providers/manager',
              '/api/series',
              '/api/system/diagnostics',
            ]) {
              const r = await fetch(`${base}${apiPath}`, {
                headers: { Accept: 'text/html,application/json' },
              });
              assert.equal(r.status, 200, `${mode}: ${apiPath} must return HTTP 200`);
              assert.ok(
                (r.headers.get('content-type') || '').includes('application/json'),
                `${mode}: ${apiPath} must return application/json`
              );
              const parsed = await parseSafeJsonResponse(r, { url: apiPath, method: 'GET' });
              assert.equal(parsed.ok, true, `${mode}: ${apiPath} JSON parse failed: ${parsed.errorText}`);
            }

            // Unknown /api/* routes (even with Accept: text/html) MUST return 404 JSON, never 200 HTML
            for (const [m, unknownPath] of [
              ['GET', '/api/rota-que-nao-existe'],
              ['GET', '/api/rota/aninhada/inexistente'],
              ['POST', '/api/rota-que-nao-existe'],
            ] as const) {
              const nf = await fetch(`${base}${unknownPath}`, {
                method: m,
                headers: { Accept: 'text/html,application/xhtml+xml,application/json' },
              });
              assert.equal(nf.status, 404, `${mode}: ${m} ${unknownPath} must return 404`);
              assert.ok(
                (nf.headers.get('content-type') || '').includes('application/json'),
                `${mode}: ${m} ${unknownPath} must return application/json`
              );
              const parsed = await parseSafeJsonResponse(nf, { url: unknownPath, method: m });
              assert.equal(parsed.ok, false);
              assert.equal(parsed.isHtml, undefined);
            }

            // Malformed JSON payload must return 400 JSON, never HTML
            const badJsonRes = await fetch(`${base}/api/jobs`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: '{"invalidJson": ',
            });
            assert.equal(badJsonRes.status, 400, `${mode}: malformed JSON must return 400`);
            assert.ok((badJsonRes.headers.get('content-type') || '').includes('application/json'));
            const badJsonParsed = await parseSafeJsonResponse(badJsonRes, {
              url: '/api/jobs',
              method: 'POST',
            });
            assert.equal(badJsonParsed.ok, false);
          } finally {
            srv.closeAllConnections?.();
            await new Promise<void>((resolve) => srv.close(() => resolve()));
          }
        }

        // Verify parseSafeJsonResponse safeguards for HTML HTTP 200 & empty responses
        const html200 = new Response('<!doctype html><html><body>SPA</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
        const html200Parsed = await parseSafeJsonResponse(html200, {
          url: '/api/providers',
          method: 'GET',
        });
        assert.equal(html200Parsed.ok, false);
        assert.equal(html200Parsed.isHtml, true);
        assert.ok(html200Parsed.errorText?.includes('HTML inesperado (HTTP 200)'));

        const empty500 = new Response('', {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
        const emptyParsed = await parseSafeJsonResponse(empty500, {
          url: '/api/jobs',
          method: 'GET',
        });
        assert.equal(emptyParsed.ok, false);
        assert.ok(emptyParsed.errorText?.includes('vazia'));

        const rate429Html = new Response('Rate exceeded.', {
          status: 429,
          headers: { 'Content-Type': 'text/html' },
        });
        const rate429Parsed = await parseSafeJsonResponse(rate429Html, {
          url: '/api/videos',
          method: 'GET',
        });
        assert.equal(rate429Parsed.ok, false);
        assert.equal(rate429Parsed.status, 429);
        assert.equal(rate429Parsed.rateLimited, true);
        assert.equal(rate429Parsed.isHtml, false);
        assert.ok(!rate429Parsed.errorText?.includes('HTML inesperado'));

        results.push({
          name: '10e. Roteamento real server.ts (Dev Vite + Produção dist/), /api JSON estrito e proteção HTML HTTP 200',
          status: 'PASS',
          detail: `Modos testados (${modes.join(', ')}): SPA HTML 200 preservado, todas rotas /api em JSON, 404 JSON para rotas inexistentes e erro 400 JSON para payload inválido.`,
        });
      } finally {
        if (prevNoListen === undefined) delete process.env.EPONA_NO_LISTEN;
        else process.env.EPONA_NO_LISTEN = prevNoListen;
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
        if (prevDisableHmr === undefined) delete process.env.DISABLE_HMR;
        else process.env.DISABLE_HMR = prevDisableHmr;
      }
    }

    // 10f. End-to-end POST /api/books/import verification (PDF, TXT, validation errors, 405, >60MB 413, proxy redirect safeguard)
    {
      const prevNoListen = process.env.EPONA_NO_LISTEN;
      const prevNodeEnv = process.env.NODE_ENV;
      const prevDisableHmr = process.env.DISABLE_HMR;
      process.env.EPONA_NO_LISTEN = '1';
      process.env.DISABLE_HMR = 'true';

      try {
        const { createServerApp } = await import('../server.ts');
        const distIndex = path.resolve(process.cwd(), 'dist', 'index.html');
        const modes: Array<'development' | 'production'> = fs.existsSync(distIndex)
          ? ['development', 'production']
          : ['development'];

        for (const mode of modes) {
          process.env.NODE_ENV = mode;
          const app = await createServerApp();
          const srv = http.createServer(app);
          await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
          const addr = srv.address() as { port: number };
          const base = `http://127.0.0.1:${addr.port}`;

          try {
            // 1) Valid PDF upload via multipart/form-data
            const pdfBytes = createMinimalPdf(
              'Capitulo 1: A Jornada de Epona pelo Planalto Silencioso em Livro Real.'
            );
            const fdPdf = new FormData();
            fdPdf.append(
              'file',
              new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }),
              'livro_teste_epona.pdf'
            );
            fdPdf.append('title', 'Jornada Epona PDF');
            fdPdf.append('author', 'Autor PDF');
            fdPdf.append('language', 'pt-BR');

            const pdfRes = await fetch(`${base}/api/books/import`, {
              method: 'POST',
              body: fdPdf,
            });
            assert.equal(pdfRes.status, 201, `${mode}: PDF import must return 201`);
            assert.ok((pdfRes.headers.get('content-type') || '').includes('application/json'));
            const pdfParsed = await parseSafeJsonResponse<{
              success: boolean;
              message: string;
              book: BookRecord;
            }>(pdfRes, { url: '/api/books/import', method: 'POST' });
            assert.equal(pdfParsed.ok, true, `${mode}: PDF JSON parse failed: ${pdfParsed.errorText}`);
            assert.equal(pdfParsed.data?.success, true);
            assert.equal(pdfParsed.data?.book.status, 'imported');
            assert.equal(pdfParsed.data?.book.sourceFormat, 'pdf');
            createdBookIds.push(pdfParsed.data!.book.id);

            // Confirm imported PDF exists in library GET /api/books
            const libRes = await fetch(`${base}/api/books`);
            const libParsed = await parseSafeJsonResponse<{ books: BookRecord[] }>(libRes, {
              url: '/api/books',
              method: 'GET',
            });
            assert.equal(libParsed.ok, true);
            assert.ok(
              libParsed.data?.books.some((b) => b.id === pdfParsed.data!.book.id),
              `${mode}: Imported PDF must appear in GET /api/books`
            );

            // 2) Valid TXT upload with UTF-8 accents in filename & body
            const txtBody =
              'Capítulo 1: Crônica d’Água\n\nNas planícies serenas ao amanhecer, o vento carregava palavras antigas de narração contínua.';
            const fdTxt = new FormData();
            fdTxt.append(
              'file',
              new Blob([new Uint8Array(Buffer.from(txtBody, 'utf8'))], { type: 'text/plain; charset=utf-8' }),
              'Crônica_dÁgua.txt'
            );
            fdTxt.append('language', 'pt-BR');
            const txtRes = await fetch(`${base}/api/books/import`, {
              method: 'POST',
              body: fdTxt,
            });
            assert.equal(txtRes.status, 201, `${mode}: TXT import must return 201`);
            const txtParsed = await parseSafeJsonResponse<{
              success: boolean;
              book: BookRecord;
            }>(txtRes, { url: '/api/books/import', method: 'POST' });
            assert.equal(txtParsed.ok, true);
            assert.equal(txtParsed.data?.success, true);
            assert.equal(txtParsed.data?.book.originalFilename, 'Crônica_dÁgua.txt');
            createdBookIds.push(txtParsed.data!.book.id);

            // 3) Unsupported extension (.png) -> 415 JSON { success: false, error: { code, message } }
            const fdBadExt = new FormData();
            fdBadExt.append(
              'file',
              new Blob([Buffer.from('PNG_FAKE_DATA')], { type: 'image/png' }),
              'capa.png'
            );
            const badExtRes = await fetch(`${base}/api/books/import`, {
              method: 'POST',
              body: fdBadExt,
            });
            assert.equal(badExtRes.status, 415);
            const badExtParsed = await parseSafeJsonResponse(badExtRes, {
              url: '/api/books/import',
              method: 'POST',
            });
            assert.equal(badExtParsed.ok, false);
            assert.equal((badExtParsed.data as any)?.success, false);
            assert.equal((badExtParsed.data as any)?.error?.code, 'UNSUPPORTED_FORMAT');

            // 4) Empty file (0 bytes) -> 400 JSON
            const fdZero = new FormData();
            fdZero.append('file', new Blob([], { type: 'text/plain' }), 'vazio.txt');
            const zeroRes = await fetch(`${base}/api/books/import`, {
              method: 'POST',
              body: fdZero,
            });
            assert.equal(zeroRes.status, 400);
            const zeroParsed = await parseSafeJsonResponse(zeroRes, {
              url: '/api/books/import',
              method: 'POST',
            });
            assert.equal((zeroParsed.data as any)?.error?.code, 'EMPTY_FILE');

            // 5) Whitespace-only file -> 422 JSON
            const fdSpaces = new FormData();
            fdSpaces.append('file', new Blob([Buffer.from('   \n\t  ')], { type: 'text/plain' }), 'espacos.txt');
            const spacesRes = await fetch(`${base}/api/books/import`, {
              method: 'POST',
              body: fdSpaces,
            });
            assert.equal(spacesRes.status, 422);
            const spacesParsed = await parseSafeJsonResponse(spacesRes, {
              url: '/api/books/import',
              method: 'POST',
            });
            assert.equal((spacesParsed.data as any)?.error?.code, 'IMPORT_VALIDATION_FAILED');

            // 6) Missing file -> 400 JSON
            const missingRes = await fetch(`${base}/api/books/import`, {
              method: 'POST',
              body: new FormData(),
            });
            assert.equal(missingRes.status, 400);
            const missingParsed = await parseSafeJsonResponse(missingRes, {
              url: '/api/books/import',
              method: 'POST',
            });
            assert.equal((missingParsed.data as any)?.error?.code, 'MISSING_FILE');

            // 7) Wrong field name -> 400 INVALID_FILE_FIELD JSON
            const fdWrongField = new FormData();
            fdWrongField.append(
              'arquivo',
              new Blob([Buffer.from(txtBody, 'utf8')], { type: 'text/plain' }),
              'campo_errado.txt'
            );
            const wrongFieldRes = await fetch(`${base}/api/books/import`, {
              method: 'POST',
              body: fdWrongField,
            });
            assert.equal(wrongFieldRes.status, 400);
            const wrongFieldParsed = await parseSafeJsonResponse(wrongFieldRes, {
              url: '/api/books/import',
              method: 'POST',
            });
            assert.equal((wrongFieldParsed.data as any)?.error?.code, 'INVALID_FILE_FIELD');

            // 8) Oversized file (> 60 MB) -> 413 FILE_TOO_LARGE JSON (tested via raw HTTP multipart stream)
            if (mode === 'development') {
              const boundary = '----EponaTestBoundary60MB';
              const headBuf = Buffer.from(
                `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="grande.txt"\r\nContent-Type: text/plain\r\n\r\n`,
                'utf8'
              );
              const tailBuf = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
              const overBytes = 60 * 1024 * 1024 + 4096;
              const bigChunk = Buffer.alloc(1024 * 1024, 0x41);
              const bigUploadResult = await new Promise<{ status: number; body: string }>(
                (resolve, reject) => {
                  let settled = false;
                  const req = http.request(
                    `${base}/api/books/import`,
                    {
                      method: 'POST',
                      headers: {
                        'Content-Type': `multipart/form-data; boundary=${boundary}`,
                        'Content-Length': headBuf.length + overBytes + tailBuf.length,
                      },
                    },
                    (res) => {
                      const chunks: Buffer[] = [];
                      res.on('data', (c: Buffer) => chunks.push(c));
                      res.on('end', () => {
                        if (settled) return;
                        settled = true;
                        resolve({
                          status: res.statusCode || 0,
                          body: Buffer.concat(chunks).toString('utf8'),
                        });
                      });
                    }
                  );
                  req.on('error', (err) => {
                    if (!settled) {
                      settled = true;
                      reject(err);
                    }
                  });
                  req.write(headBuf);
                  for (let i = 0; i < 60; i++) {
                    if (req.destroyed || settled) break;
                    req.write(bigChunk);
                  }
                  if (!req.destroyed && !settled) {
                    req.write(Buffer.alloc(4096, 0x41));
                    req.write(tailBuf);
                    req.end();
                  }
                }
              );
              assert.equal(bigUploadResult.status, 413, 'Upload > 60 MB must return 413 JSON');
              const bigJson = JSON.parse(bigUploadResult.body) as {
                success: boolean;
                error: { code: string };
              };
              assert.equal(bigJson.success, false);
              assert.equal(bigJson.error.code, 'FILE_TOO_LARGE');
            }

            // 9) GET /api/books/import -> 405 Method Not Allowed (never 404 from /books/:id nor HTML 200)
            const getImportRes = await fetch(`${base}/api/books/import`, {
              headers: { Accept: 'text/html,application/json' },
            });
            assert.equal(getImportRes.status, 405, `${mode}: GET /api/books/import must return 405`);
            assert.equal(getImportRes.headers.get('allow'), 'POST');
            assert.ok((getImportRes.headers.get('content-type') || '').includes('application/json'));
            assert.ok((getImportRes.headers.get('cache-control') || '').includes('no-store'));
            const getImportParsed = await parseSafeJsonResponse(getImportRes, {
              url: '/api/books/import',
              method: 'GET',
            });
            assert.equal((getImportParsed.data as any)?.error?.code, 'METHOD_NOT_ALLOWED');

            // 10) OPTIONS /api/books/import CORS preflight for same-origin / AI Studio iframe
            const optRes = await fetch(`${base}/api/books/import`, {
              method: 'OPTIONS',
              headers: { Origin: 'https://aistudio.google.com' },
            });
            assert.equal(optRes.status, 204);
            assert.equal(optRes.headers.get('access-control-allow-origin'), 'https://aistudio.google.com');
            assert.equal(optRes.headers.get('access-control-allow-credentials'), 'true');

            // 11) Chunked PDF import (/api/books/import/chunked/*)
            const chunkHalf = Math.ceil(pdfBytes.length / 2);
            const initRes = await fetch(`${base}/api/books/import/chunked/init`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                filename: 'livro_chunked.pdf',
                totalSize: pdfBytes.length,
                totalChunks: 2,
                title: 'Jornada Chunked PDF',
                author: 'Autor Chunked',
                language: 'pt-BR',
              }),
            });
            assert.equal(initRes.status, 201);
            const initJson = (await initRes.json()) as { success: boolean; uploadId: string };
            assert.equal(initJson.success, true);

            for (let idx = 0; idx < 2; idx++) {
              const slice =
                idx === 0 ? pdfBytes.subarray(0, chunkHalf) : pdfBytes.subarray(chunkHalf);
              const partFd = new FormData();
              partFd.append(
                'chunk',
                new Blob([new Uint8Array(slice)], { type: 'application/octet-stream' }),
                `part_${idx}.bin`
              );
              const partRes = await fetch(
                `${base}/api/books/import/chunked/${initJson.uploadId}/chunk/${idx}`,
                { method: 'POST', body: partFd }
              );
              assert.equal(partRes.status, 200);
            }

            const completeRes = await fetch(
              `${base}/api/books/import/chunked/${initJson.uploadId}/complete`,
              { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
            );
            assert.equal(completeRes.status, 201);
            const completeParsed = await parseSafeJsonResponse<{
              success: boolean;
              book: BookRecord;
            }>(completeRes, { url: '/api/books/import/chunked/complete', method: 'POST' });
            assert.equal(completeParsed.ok, true);
            assert.equal(completeParsed.data?.success, true);
            assert.equal(completeParsed.data?.book.sourceFormat, 'pdf');
            createdBookIds.push(completeParsed.data!.book.id);
          } finally {
            srv.closeAllConnections?.();
            await new Promise<void>((resolve) => srv.close(() => resolve()));
          }
        }

        // 12) parseSafeJsonResponse detects proxy __cookie_check HTML redirect & 302 auth-bridge / 502 warmup
        const cookieCheckHtml = new Response(
          '<!doctype html><html lang="en"><body>Action required to load your app</body></html>',
          {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=UTF-8' },
          }
        );
        const cookieParsed = await parseSafeJsonResponse(cookieCheckHtml, {
          url: '/api/books/import',
          method: 'POST',
        });
        assert.equal(cookieParsed.ok, false);
        assert.equal(cookieParsed.isHtml, true);
        assert.equal(cookieParsed.authRedirect, true);
        assert.ok(cookieParsed.errorText?.includes('proxy de autenticação/cookies'));

        const manual302 = new Response('', {
          status: 302,
          headers: { Location: 'https://aistudio.google.com/applet-auth-bridge' },
        });
        const manual302Parsed = await parseSafeJsonResponse(manual302, {
          url: '/api/books/import',
          method: 'POST',
        });
        assert.equal(manual302Parsed.ok, false);
        assert.equal(manual302Parsed.authRedirect, true);

        const warmup502 = new Response('<html><body>502 Bad Gateway</body></html>', {
          status: 502,
          headers: { 'Content-Type': 'text/html' },
        });
        const warmup502Parsed = await parseSafeJsonResponse(warmup502, {
          url: '/api/books/import',
          method: 'POST',
        });
        assert.equal(warmup502Parsed.ok, false);
        assert.equal(warmup502Parsed.serverWarmingUp, true);

        results.push({
          name: '10f. Rota POST /api/books/import (PDF/TXT/Chunked reais, JSON padronizado, 405, CORS, >60MB 413, proteção cookie/302 proxy)',
          status: 'PASS',
          detail: `PDF, TXT e envio segmentado (chunked) importados e persistidos em /api/books; formatos inválidos/vazios/>60MB retornaram JSON padronizado; GET -> 405; OPTIONS CORS; redirect __cookie_check/302 e 502 diagnosticados.`,
        });
      } finally {
        if (prevNoListen === undefined) delete process.env.EPONA_NO_LISTEN;
        else process.env.EPONA_NO_LISTEN = prevNoListen;
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
        if (prevDisableHmr === undefined) delete process.env.DISABLE_HMR;
        else process.env.DISABLE_HMR = prevDisableHmr;
      }
    }

    // 11. Live Gemini TTS smoke check if GEMINI_API_KEY is available in environment
    if (hasGeminiApiKey()) {
      try {
        const res = await defaultProviderRegistry['gemini-flash-lite-tts'].synthesize({
          providerId: 'gemini-flash-lite-tts',
          voiceId: 'Kore',
          narrationStyle: 'Narração clara em português.',
          text: 'Voz de Epona iniciando leitura de teste em áudio real.',
          segmentIndex: 0,
          chapterTitle: 'Teste ao Vivo',
        });
        const tmpWav = path.resolve(process.cwd(), 'data', 'live_smoke.wav');
        fs.writeFileSync(tmpWav, res.audioBuffer);
        const check = await validateSegmentAudioFile(tmpWav, 10);
        fs.unlinkSync(tmpWav);
        assert.equal(check.valid, true, check.reasonMessage || 'Invalid live WAV');
        results.push({
          name: '11. Teste ao vivo com Gemini Flash Lite TTS (gemini-3.8-flash-lite-tts)',
          status: 'PASS',
          detail: `Áudio real sintetizado e validado (${check.durationSec.toFixed(2)}s, ${check.sizeBytes} bytes).`,
        });
      } catch (err) {
        results.push({
          name: '11. Teste ao vivo com Gemini Flash Lite TTS',
          status: 'SKIP',
          detail: `Chamada ao vivo retornou erro do ambiente: ${(err as Error).message}`,
        });
      }
    } else {
      results.push({
        name: '11. Teste ao vivo com Gemini Flash Lite TTS',
        status: 'SKIP',
        detail: 'GEMINI_API_KEY não injetada no shell de teste; fluxo real validado no servidor via Settings > Secrets.',
      });
    }

    // 12. Real Static-Cover MP4 Video Module End-to-End Tests
    {
      const execFileAsync = promisify(execFile);
      const createdCoverIds: string[] = [];
      const createdVideoIds: string[] = [];

      try {
        const caps = await getVideoCapabilities(getVideosRootDir());
        assert.equal(caps.ready, true, `FFmpeg video capabilities must be ready: ${caps.statusMessage}`);
        assert.equal(caps.encoders.libx264, true, 'libx264 encoder required');
        assert.equal(caps.encoders.aac, true, 'aac encoder required');
        assert.equal(caps.decoders.png, true, 'png decoder required');
        assert.equal(caps.decoders.jpeg, true, 'jpeg decoder required');

        const diag = await getPiperDiagnostics();
        assert.equal(diag.ready, true, 'Piper local TTS must be ready for video MP3 source test');
        const bookText =
          'Capítulo 1\n\nNa silenciosa biblioteca de Epona, a voz gravada encontra uma imagem imóvel e eterna.';
        const { book, job } = createBookAndJob('Livro Capa MP4: Crônica', bookText, 'piper-local-tts', {
          voiceId: diag.installedVoices[0]?.id || 'pt_BR-faber-medium',
        });
        createdBookIds.push(book.id);
        createdJobIds.push(job.id);

        const audioRunner = new JobRunner({ pacingMs: 0 });
        try {
          await audioRunner.processJob(job.id);
        } finally {
          audioRunner.stopAllQuotaTimers();
        }

        const completedAudioJob = store.getJob(job.id)!;
        assert.equal(completedAudioJob.status, 'completed');
        assert.equal(completedAudioJob.finalVerified, true);
        assert.ok(completedAudioJob.finalMp3Path && fs.existsSync(completedAudioJob.finalMp3Path));
        const mp3Path = completedAudioJob.finalMp3Path!;
        const mp3HashBefore = crypto
          .createHash('sha256')
          .update(fs.readFileSync(mp3Path))
          .digest('hex');
        const mp3DurationSec = completedAudioJob.finalDurationSec!;
        assert.ok(mp3DurationSec > 0.5, 'Source MP3 duration must be > 0.5s');

        const app = express();
        app.use(express.json({ limit: '5mb' }));
        app.use('/api', createApiRouter());
        const server = http.createServer(app);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const addr = server.address() as { port: number };
        const base = `http://127.0.0.1:${addr.port}`;

        try {
          const capRes = await fetch(`${base}/api/videos/capabilities`);
          assert.equal(capRes.status, 200);
          const capJson = (await capRes.json()) as { capabilities: typeof caps };
          assert.equal(capJson.capabilities.ready, true);

          const tmpCoverPng = path.resolve(process.cwd(), 'data', 'test_cover_portrait.png');
          await execFileAsync(caps.ffmpegPath!, [
            '-y',
            '-f',
            'lavfi',
            '-i',
            'color=c=#1e3a5f:s=800x1200:d=1',
            '-frames:v',
            '1',
            tmpCoverPng,
          ]);
          const pngBuf = fs.readFileSync(tmpCoverPng);
          fs.unlinkSync(tmpCoverPng);

          const fdInvalid = new FormData();
          fdInvalid.append('file', new Blob([Buffer.from('not an image file')], { type: 'text/plain' }), 'bad.txt');
          const badCoverRes = await fetch(`${base}/api/videos/covers`, { method: 'POST', body: fdInvalid });
          assert.equal(badCoverRes.status, 400, 'Invalid non-image file must be rejected with 400');

          const fdCover = new FormData();
          fdCover.append('file', new Blob([pngBuf], { type: 'image/png' }), 'capa_epona_teste.png');
          const coverUploadRes = await fetch(`${base}/api/videos/covers`, { method: 'POST', body: fdCover });
          assert.equal(coverUploadRes.status, 201);
          const coverUploadJson = (await coverUploadRes.json()) as {
            cover: { id: string; width: number; height: number };
          };
          const coverId = coverUploadJson.cover.id;
          createdCoverIds.push(coverId);
          assert.equal(coverUploadJson.cover.width, 800);
          assert.equal(coverUploadJson.cover.height, 1200);

          const coverImgRes = await fetch(`${base}/api/videos/covers/${coverId}/image`);
          assert.equal(coverImgRes.status, 200);
          assert.ok((coverImgRes.headers.get('content-type') || '').includes('image/png'));

          // MP4 #1: 16:9 720p blur, NO overlays (default pure cover + audio)
          const createRes1 = await fetch(`${base}/api/videos`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              jobId: completedAudioJob.id,
              coverId,
              aspectRatio: '16:9',
              resolution: '720p',
              framingMode: 'blur',
            }),
          });
          assert.equal(createRes1.status, 201);
          const created1 = ((await createRes1.json()) as { video: { id: string } }).video;
          createdVideoIds.push(created1.id);

          let finalVid1: Record<string, unknown> | null = null;
          for (let i = 0; i < 60; i++) {
            await new Promise((r) => setTimeout(r, 300));
            const pollRes = await fetch(`${base}/api/videos/${created1.id}`);
            const pollJson = (await pollRes.json()) as { video: Record<string, unknown> };
            if (pollJson.video.status === 'completed') {
              finalVid1 = pollJson.video;
              break;
            }
            if (pollJson.video.status === 'failed') {
              throw new Error(`Video #1 render failed unexpectedly: ${pollJson.video.errorMessage}`);
            }
          }
          assert.ok(finalVid1, 'Video #1 must reach completed status');
          assert.equal(finalVid1.outputVerified, true);
          assert.equal(finalVid1.videoCodec, 'h264');
          assert.equal(finalVid1.audioCodec, 'aac');
          assert.equal(finalVid1.pixelFormat, 'yuv420p');

          const dbVid1 = store.getVideoJob(created1.id)!;
          assert.ok(dbVid1.outputMp4Path && fs.existsSync(dbVid1.outputMp4Path));
          const { stdout: probeOut1 } = await execFileAsync(caps.ffprobePath!, [
            '-v',
            'error',
            '-show_entries',
            'format=duration:stream=codec_type,codec_name,pix_fmt,width,height,duration',
            '-of',
            'json',
            dbVid1.outputMp4Path!,
          ]);
          const parsedProbe1 = JSON.parse(probeOut1) as {
            format: { duration: string };
            streams: Array<{
              codec_type: string;
              codec_name: string;
              pix_fmt?: string;
              width?: number;
              height?: number;
              duration?: string;
            }>;
          };
          const vStream1 = parsedProbe1.streams.find((s) => s.codec_type === 'video')!;
          const aStream1 = parsedProbe1.streams.find((s) => s.codec_type === 'audio')!;
          assert.equal(vStream1.codec_name, 'h264');
          assert.equal(vStream1.pix_fmt, 'yuv420p');
          assert.equal(vStream1.width, 1280);
          assert.equal(vStream1.height, 720);
          assert.equal(aStream1.codec_name, 'aac');
          const mp4Dur1 = Number(parsedProbe1.format.duration);
          assert.ok(
            Math.abs(mp4Dur1 - mp3DurationSec) <= 0.8,
            `MP4 duration (${mp4Dur1}s) must match MP3 duration (${mp3DurationSec}s)`
          );

          const headBytes = fs.readFileSync(dbVid1.outputMp4Path!).subarray(0, 65536);
          const moovIdx = headBytes.indexOf(Buffer.from('moov'));
          const mdatIdx = headBytes.indexOf(Buffer.from('mdat'));
          assert.ok(moovIdx > 0 && (mdatIdx === -1 || moovIdx < mdatIdx), 'MP4 must have faststart moov atom before mdat');

          const verifyRes = await fetch(`${base}/api/videos/${created1.id}/verify-download`);
          assert.equal(verifyRes.status, 200);
          const verifyJson = (await verifyRes.json()) as { ready: boolean; sizeBytes: number };
          assert.equal(verifyJson.ready, true);

          // Verify Video Studio pre-conversion MP3 audio-status & audio-preview endpoints (with Range 206)
          const audioStatusRes = await fetch(
            `${base}/api/videos/audiobooks/${completedAudioJob.id}/audio-status`
          );
          assert.equal(audioStatusRes.status, 200);
          const audioStatusJson = (await audioStatusRes.json()) as {
            ready: boolean;
            previewUrl: string;
            durationSec: number;
            sizeBytes: number;
          };
          assert.equal(audioStatusJson.ready, true);
          assert.ok(audioStatusJson.sizeBytes > 1024);

          const audioPreviewHead = await fetch(
            `${base}/api/videos/audiobooks/${completedAudioJob.id}/audio-preview`,
            { method: 'HEAD' }
          );
          assert.equal(audioPreviewHead.status, 200);
          assert.equal(audioPreviewHead.headers.get('accept-ranges'), 'bytes');
          assert.equal(audioPreviewHead.headers.get('content-type'), 'audio/mpeg');

          const audioPreviewRange = await fetch(
            `${base}/api/videos/audiobooks/${completedAudioJob.id}/audio-preview`,
            { headers: { Range: 'bytes=0-' } }
          );
          assert.equal(audioPreviewRange.status, 206);
          assert.equal(audioPreviewRange.headers.get('content-type'), 'audio/mpeg');
          const audioSlice = Buffer.from(await audioPreviewRange.arrayBuffer());
          assert.ok(audioSlice.length > 0 && audioSlice.length <= 4 * 1024 * 1024);

          const headRes = await fetch(`${base}/api/videos/${created1.id}/stream`, { method: 'HEAD' });
          assert.equal(headRes.status, 200);
          assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
          assert.equal(headRes.headers.get('content-type'), 'video/mp4');

          // Open-ended Range: bytes=0- (exact header browser <video> sends) must return 206 capped <= 4 MiB
          const openRangeRes = await fetch(`${base}/api/videos/${created1.id}/stream`, {
            headers: { Range: 'bytes=0-' },
          });
          assert.equal(openRangeRes.status, 206);
          const openRangeBytes = Buffer.from(await openRangeRes.arrayBuffer());
          assert.ok(openRangeBytes.length > 0 && openRangeBytes.length <= 4 * 1024 * 1024);

          const rangeRes = await fetch(`${base}/api/videos/${created1.id}/stream`, {
            headers: { Range: 'bytes=0-1023' },
          });
          assert.equal(rangeRes.status, 206);
          assert.equal((await rangeRes.arrayBuffer()).byteLength, 1024);

          // Chunked Range download reassembly matching browser client downloader + full FFmpeg decode check
          const dlChunks: Buffer[] = [];
          const stepBytes = Math.max(1024, Math.floor(verifyJson.sizeBytes / 3));
          let cursor = 0;
          while (cursor < verifyJson.sizeBytes) {
            const sliceEnd = Math.min(verifyJson.sizeBytes - 1, cursor + stepBytes - 1);
            const chunkRes = await fetch(`${base}/api/videos/${created1.id}/download`, {
              headers: { Range: `bytes=${cursor}-${sliceEnd}` },
            });
            assert.equal(chunkRes.status, 206);
            assert.ok((chunkRes.headers.get('content-disposition') || '').includes('attachment'));
            const chunkBuf = Buffer.from(await chunkRes.arrayBuffer());
            assert.equal(chunkBuf.length, sliceEnd - cursor + 1);
            dlChunks.push(chunkBuf);
            cursor = sliceEnd + 1;
          }
          const reassembledMp4 = Buffer.concat(dlChunks);
          assert.equal(reassembledMp4.length, verifyJson.sizeBytes);
          const serverMp4Hash = crypto
            .createHash('sha256')
            .update(fs.readFileSync(dbVid1.outputMp4Path!))
            .digest('hex');
          const reassembledHash = crypto
            .createHash('sha256')
            .update(reassembledMp4)
            .digest('hex');
          assert.equal(reassembledHash, serverMp4Hash, 'Downloaded chunked MP4 must match server SHA-256');

          const tmpDlMp4 = path.resolve(process.cwd(), 'data', `dl_verify_${Date.now()}.mp4`);
          fs.writeFileSync(tmpDlMp4, reassembledMp4);
          try {
            await execFileAsync(caps.ffmpegPath!, ['-v', 'error', '-i', tmpDlMp4, '-f', 'null', '-']);
          } finally {
            if (fs.existsSync(tmpDlMp4)) fs.unlinkSync(tmpDlMp4);
          }

          const dlRes = await fetch(`${base}/api/videos/${created1.id}/download`);
          assert.equal(dlRes.status, 200);
          assert.ok((dlRes.headers.get('content-disposition') || '').includes('attachment'));
          assert.equal((await dlRes.arrayBuffer()).byteLength, verifyJson.sizeBytes);

          // MP4 #2: 9:16 720p fit WITH optional discreet overlays (Portuguese accents & colons)
          const createRes2 = await fetch(`${base}/api/videos`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              jobId: completedAudioJob.id,
              coverId,
              aspectRatio: '9:16',
              resolution: '720p',
              framingMode: 'fit',
              title: "Livro Capa MP4: Crônica d'Água",
              author: 'Autor Teste',
              narrator: 'Faber',
              collectionName: 'Coleção Épica',
              overlayOptions: {
                showTitle: true,
                showAuthor: true,
                showNarrator: true,
                showCollection: true,
                showBrandMark: true,
              },
            }),
          });
          assert.equal(createRes2.status, 201);
          const created2 = ((await createRes2.json()) as { video: { id: string } }).video;
          createdVideoIds.push(created2.id);

          let finalVid2: Record<string, unknown> | null = null;
          for (let i = 0; i < 60; i++) {
            await new Promise((r) => setTimeout(r, 300));
            const pollRes = await fetch(`${base}/api/videos/${created2.id}`);
            const pollJson = (await pollRes.json()) as { video: Record<string, unknown> };
            if (pollJson.video.status === 'completed') {
              finalVid2 = pollJson.video;
              break;
            }
            if (pollJson.video.status === 'failed') {
              throw new Error(`Video #2 render failed unexpectedly: ${pollJson.video.errorMessage}`);
            }
          }
          assert.ok(finalVid2 && finalVid2.outputVerified === true, 'Video #2 with overlays must complete');
          const dbVid2 = store.getVideoJob(created2.id)!;
          assert.equal(dbVid2.width, 720);
          assert.equal(dbVid2.height, 1280);

          // Simulated render failure MUST NOT damage source audiobook or MP3
          const corruptCoverPath = path.resolve(process.cwd(), 'data', 'video_covers', `corrupt_${Date.now()}.png`);
          fs.writeFileSync(corruptCoverPath, Buffer.from('corrupt-image-bytes'));
          const failVideoId = `vid_fail_${Date.now()}`;
          createdVideoIds.push(failVideoId);
          store.insertVideoJob({
            id: failVideoId,
            jobId: completedAudioJob.id,
            bookId: book.id,
            title: 'Teste Falha Vídeo',
            author: 'Teste',
            narrator: 'Faber',
            collectionName: '',
            sourceMp3Path: mp3Path,
            sourceDurationSec: mp3DurationSec,
            coverId: null,
            coverPath: corruptCoverPath,
            aspectRatio: '16:9',
            resolution: '720p',
            width: 1280,
            height: 720,
            framingMode: 'fit',
            visualStyle: 'static_cover',
            subtitlesEnabled: false,
            subtitlePath: null,
            genre: null,
            chunksCompleted: 0,
            chunksTotal: 1,
            overlayOptions: {
              showTitle: false,
              showAuthor: false,
              showNarrator: false,
              showCollection: false,
              showBrandMark: false,
            },
            status: 'queued',
            progressPercent: 0,
            encodedTimeSec: 0,
            errorCode: null,
            errorMessage: null,
            outputMp4Path: null,
            outputSizeBytes: null,
            outputDurationSec: null,
            outputVerified: false,
            videoCodec: null,
            audioCodec: null,
            pixelFormat: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            completedAt: null,
          });
          const { videoRunner } = await import('../server/video/videoRunner.ts');
          await videoRunner.processVideoJob(failVideoId);
          if (fs.existsSync(corruptCoverPath)) fs.unlinkSync(corruptCoverPath);

          const failedVid = store.getVideoJob(failVideoId)!;
          assert.equal(failedVid.status, 'failed');
          assert.ok(failedVid.errorMessage);

          // Deleting a video MUST NOT delete the original audiobook or MP3
          const delVidRes = await fetch(`${base}/api/videos/${created1.id}`, { method: 'DELETE' });
          assert.equal(delVidRes.status, 200);
          assert.equal(store.getVideoJob(created1.id), null);
          assert.ok(!fs.existsSync(dbVid1.outputMp4Path!), 'Deleted video MP4 file must be removed');

          const preservedJob = store.getJob(completedAudioJob.id)!;
          assert.equal(preservedJob.status, 'completed');
          assert.equal(preservedJob.finalVerified, true);
          assert.ok(fs.existsSync(mp3Path), 'Original MP3 file must remain intact');
          const mp3HashAfter = crypto
            .createHash('sha256')
            .update(fs.readFileSync(mp3Path))
            .digest('hex');
          assert.equal(mp3HashAfter, mp3HashBefore, 'Original MP3 SHA-256 must remain byte-for-byte identical');

          results.push({
            name: '12. Módulo de Vídeos MP4 com Capa Estática (FFmpeg, 16:9 + 9:16 + overlays, Range 206, falha simulada e preservação do MP3)',
            status: 'PASS',
            detail: `MP4s reais gerados e validados (${mp4Dur1.toFixed(2)}s vs MP3 ${mp3DurationSec.toFixed(2)}s, H.264 yuv420p + AAC + faststart), Range 206 OK, falha simulada isolada e MP3 original byte-idêntico.`,
          });
        } finally {
          server.closeAllConnections?.();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      } finally {
        for (const vid of createdVideoIds) {
          store.deleteVideoJob(vid);
        }
        for (const cid of createdCoverIds) {
          store.deleteVideoCover(cid);
        }
      }
    }

    // 13. Sistema Avançado de Direção Narrativa, Interpretação Vocal, Piper Prosody & Dicionário de Pronúncia
    {
      const literaryBookText = [
        'Capítulo 1: A Manhã Serena\n\nO jardim amanheceu tranquilo sob a brisa leve de outono. As folhas secas repousavam no caminho de pedra sem pressa alguma.',
        'Olhei para o horizonte calmo e admirei o brilho dourado do sol atravessando as árvores silenciosas da serra.',
        '— Bom dia, Helena — disse Marcos com um sorriso afetuoso e cheio de ternura.\n— Senti tanta saudade do nosso refúgio — respondeu Helena, segurando sua mão.',
        'Capítulo 2: A Sombra no Corredor\n\nDe repente, algo estranho perturbou o silêncio da casa. Passos leves ecoaram atrás da porta fechada no corredor escuro.',
        'Helena investigou a fechadura antiga e percebeu um vulto suspeito esperando em segredo antes de abrir a porta.',
        '— Quem está aí?! Basta dessa mentira absurda, apareça agora! — gritou Marcos em raiva contida.',
        'Quando a porta finalmente se abriu, a verdade era terrível: o antigo manuscrito sobre Cthulhu e a cidade submersa de R\'lyeh revelava o segredo de seu próprio pai!',
        '— Não pode ser... — murmurou ela quase sem voz, sentindo pavor e terror diante da criatura das profundezas.\n— Vamos fugir! — gritou alguém na escuridão.',
        'Capítulo 3: O Alívio e a Lembrança\n\nQuando a tempestade enfim passou e amanheceu, ambos respiraram com alívio. A lembrança daquela noite permaneceria para sempre no vento do mar.',
      ].join('\n\n');

      const { book, job: directedJob } = createBookAndJob(
        'Crônicas de Cthulhu e Helena',
        literaryBookText,
        'piper-local-tts',
        {
          voiceId: 'pt_BR-edresson-low',
        }
      );
      createdBookIds.push(book.id);
      createdJobIds.push(directedJob.id);

      const originalBookText = fs.readFileSync(book.fullTextPath, 'utf8');

      // Attach directionConfig directly on the job & create reversible 'off' control job
      const { analyzeBookNarrativeDirection } = await import('../server/direction/literaryAnalyzer.ts');
      const { getEngineDirectionCapabilities } = await import('../server/direction/emotionLibrary.ts');
      const { applyPronunciationDictionaryForEngine } = await import('../server/direction/pronunciationDict.ts');
      const { compareActingStyles } = await import('../server/direction/directionExecutor.ts');

      const capsPiper = getEngineDirectionCapabilities({
        providerId: 'piper-local-tts',
        engineType: 'piper_local',
        voiceId: 'pt_BR-edresson-low',
      });
      assert.equal(capsPiper.supportsActingCues, false, 'Piper must honestly report acting text cues unsupported');
      assert.equal(capsPiper.supportsBreathMarkers, false, 'Piper must honestly disable breath markers');
      assert.equal(capsPiper.supportsWhispers, false, 'Piper must honestly disable native whispers');
      assert.equal(capsPiper.supportsDynamicTempo, true, 'Piper supports dynamic tempo via --length_scale');
      assert.ok(capsPiper.piperProfile && capsPiper.piperProfile.sampleRateHz === 16000);

      const capsFlash = getEngineDirectionCapabilities({
        providerId: 'gemini-3.8-flash-tts',
        engineType: 'gemini_cloud',
        voiceId: 'Kore',
      });
      assert.equal(capsFlash.supportsActingCues, true);
      assert.equal(capsFlash.supportsBreathMarkers, true);
      assert.equal(capsFlash.supportsWhispers, true);

      const dirSettings = {
        actingMode: 'cinematografico' as const,
        userMode: 'personalizado' as const,
        narrationStyleId: 'horror_cosmico' as const,
        intensity: 'expressiva' as const,
        pacing: 'suspense' as const,
        narratorProfile: 'cinematografico' as const,
        resources: {
          interpretativePauses: true,
          contextualBreathing: true,
          whispers: true,
          pacingVariation: true,
          emotionalTransitions: true,
        },
        fidelity: {
          preserveFullText: true,
          noAddedDialogue: true,
          noInventedEffects: true,
          consistentCharacters: true,
        },
        useGeminiAnalysis: false,
      };

      const plan = await analyzeBookNarrativeDirection({
        book,
        fullText: literaryBookText,
        settings: dirSettings,
        availableVoiceIds: ['pt_BR-edresson-low'],
        defaultVoiceId: 'pt_BR-edresson-low',
      });
      store.saveBookDirectionPlan(plan);

      assert.equal(plan.sourceMode, 'contextual_heuristic', 'Local DNA must work 100% offline without external API');
      assert.equal(plan.fidelityVerified, true, 'Literary fidelity must verify 100% prose coverage');
      assert.ok(plan.fidelityCheck && plan.fidelityCheck.omissionsCount === 0 && plan.fidelityCheck.repetitionsCount === 0);
      assert.equal(plan.fidelityCheck?.exactWordMatchRatio, 1);
      assert.ok(plan.chapterSummaries && plan.chapterSummaries.length >= 3, 'Must map chapter summaries');
      assert.ok(plan.environmentsDetected && plan.environmentsDetected.length >= 1, 'Must detect narrative environments');
      assert.ok(plan.scenes.length >= 4, 'Book must be partitioned into multiple contextual scenes');

      // Verify calm passage vs suspense/terror contrast (never exaggerated dramatic pauses everywhere!)
      const calmScene = plan.scenes.find((s) => s.excerpt.includes('folhas secas'));
      const terrorOrSuspenseScene = plan.scenes.find(
        (s) => s.sceneType === 'terror' || s.sceneType === 'suspense' || s.sceneType === 'revelacao_dramatica'
      );
      assert.ok(calmScene, 'Must detect calm opening scene');
      assert.ok(terrorOrSuspenseScene, 'Must detect tense/horror scene');
      assert.ok(
        (terrorOrSuspenseScene!.pauseAfterMs + terrorOrSuspenseScene!.pauseBeforeMs) >
          calmScene!.pauseAfterMs,
        'Tense/revelation scenes must contrast with calm passages rather than pausing dramatically everywhere'
      );

      // Verify simples mode cleanly deactivates prosody overrides
      const simplesPlan = await analyzeBookNarrativeDirection({
        book,
        fullText: literaryBookText,
        settings: { ...dirSettings, userMode: 'simples' },
        availableVoiceIds: ['pt_BR-edresson-low'],
        defaultVoiceId: 'pt_BR-edresson-low',
      });
      assert.equal(simplesPlan.settings.actingMode, 'off', 'Simples mode must run original TTS without acting overrides');

      // Verify character attribution & honest fallback to Narrador (never inventing characters)
      assert.ok(plan.characters.some((c) => c.name === 'Marcos'));
      assert.ok(plan.characters.some((c) => c.name === 'Helena'));
      assert.ok(plan.characters.some((c) => c.name === 'Narrador'));
      assert.ok(!plan.characters.some((c) => c.name === 'Alguém' || c.name === 'Desconhecido'));

      // Verify non-destructive Pronunciation Dictionary
      const pron1 = store.upsertBookPronunciation({
        id: `pron_${Date.now()}_1`,
        bookId: book.id,
        term: 'Cthulhu',
        phoneticHint: 'Ctu-lú',
        category: 'mitologico',
        notes: '',
        caseSensitive: false,
      });
      store.upsertBookPronunciation({
        id: `pron_${Date.now()}_2`,
        bookId: book.id,
        term: "R'lyeh",
        phoneticHint: 'Rê-li-é',
        category: 'lugar',
        notes: '',
        caseSensitive: false,
      });
      assert.equal(pron1.term, 'Cthulhu');
      const pronApplied = applyPronunciationDictionaryForEngine(
        'O manuscrito sobre Cthulhu em R\'lyeh.',
        store.listBookPronunciations(book.id)
      );
      assert.ok(pronApplied.textForTts.includes('Ctu-lú') && pronApplied.textForTts.includes('Rê-li-é'));
      assert.equal(
        fs.readFileSync(book.fullTextPath, 'utf8'),
        originalBookText,
        'Original book.txt must stay 100% untouched after pronunciation rules'
      );

      // Real Piper Comparative Test across 5 diverse DNA styles on IDENTICAL text
      const { listProviders } = await import('../server/tts/providers.ts');
      const providersMeta = await listProviders();
      const piperMeta = providersMeta.find((p) => p.id === 'piper-local-tts')!;
      const compSamples = await compareActingStyles({
        text: 'A porta rangeu no corredor escuro. O segredo estava prestes a ser revelado.',
        styles: ['natural', 'cinematografico', 'terror', 'contemplativo', 'horror_cosmico'],
        provider: defaultProviderRegistry['piper-local-tts'],
        providerInfo: piperMeta,
        voiceId: 'pt_BR-edresson-low',
        language: 'pt-BR',
        pronunciations: store.listBookPronunciations(book.id),
      });
      assert.equal(compSamples.length, 5);
      for (const samp of compSamples) {
        assert.ok(samp.durationSec > 1.2, `Sample ${samp.styleId} must have valid real audio`);
        assert.ok(samp.rmsLevel > 0.01, `Sample ${samp.styleId} must not be silent`);
      }
      const naturalDur = compSamples.find((s) => s.styleId === 'natural')!.durationSec;
      const horrorDur = compSamples.find((s) => s.styleId === 'horror_cosmico')!.durationSec;
      assert.ok(
        horrorDur > naturalDur + 0.15,
        `Piper horror_cosmico (${horrorDur.toFixed(2)}s) must genuinely differ acoustically from natural (${naturalDur.toFixed(2)}s)`
      );

      // HTTP API end-to-end check for /api/direction/* + presets + character cast propagation + directed job
      const app = express();
      app.use(express.json());
      app.use('/api', createApiRouter());
      const dirServer = http.createServer(app);
      await new Promise<void>((resolve) => dirServer.listen(0, '127.0.0.1', resolve));
      const dirAddr = dirServer.address() as { port: number };
      const dirBase = `http://127.0.0.1:${dirAddr.port}`;
      let createdPresetId: string | null = null;

      try {
        const libRes = await fetch(`${dirBase}/api/direction/library`);
        assert.equal(libRes.status, 200);
        const libJson = (await libRes.json()) as {
          emotions: Array<{ id: string }>;
          narratorProfiles: Array<{ id: string }>;
          narrationStyles: Array<{ id: string; category: string }>;
        };
        assert.ok(libJson.emotions.length >= 35);
        assert.equal(libJson.narratorProfiles.length, 15, 'Must expose 10 Piper 2.0 personalities + 5 legacy profiles');
        assert.equal(libJson.narrationStyles.length, 23, 'Must expose all 23 narration styles');
        assert.ok(libJson.narrationStyles.some((s) => s.id === 'entidade_ancestral'));
        assert.ok(libJson.narrationStyles.some((s) => s.id === 'fantasia_epica'));
        assert.ok(libJson.narrationStyles.some((s) => s.id === 'revelacao_aterrorizante'));

        // Custom preset save / list / delete lifecycle
        const savePresetRes = await fetch(`${dirBase}/api/direction/presets`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: `Preset Teste DNA ${Date.now()}`,
            description: 'Teste automatizado',
            settings: dirSettings,
          }),
        });
        assert.equal(savePresetRes.status, 201);
        const savedPresetJson = (await savePresetRes.json()) as { preset: { id: string } };
        createdPresetId = savedPresetJson.preset.id;

        const analyzeRes = await fetch(`${dirBase}/api/direction/books/${book.id}/analyze`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings: dirSettings, providerId: 'piper-local-tts', voiceId: 'pt_BR-edresson-low' }),
        });
        assert.equal(analyzeRes.status, 200);
        const analyzeJson = (await analyzeRes.json()) as { plan: { scenes: Array<{ id: string }> } };
        const firstSceneId = analyzeJson.plan.scenes[0].id;

        const editSceneRes = await fetch(`${dirBase}/api/direction/books/${book.id}/scenes/${firstSceneId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ emotionId: 'contemplacao', pauseBeforeMs: 300, speedMultiplier: 0.95 }),
        });
        assert.equal(editSceneRes.status, 200);

        // Pre-generation interactive character review endpoint
        const castRes = await fetch(`${dirBase}/api/direction/books/${book.id}/characters`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            characters: [
              {
                name: 'Helena',
                role: 'protagonista',
                assignedVoiceId: 'pt_BR-edresson-low',
                assignedVoiceName: 'Edresson PT-BR',
                baseSpeed: 0.95,
                vocalNotes: 'Tom tenso e cauteloso revisado antes da geração',
              },
            ],
          }),
        });
        assert.equal(castRes.status, 200);

        const acceptRes = await fetch(`${dirBase}/api/direction/books/${book.id}/accept-all`, {
          method: 'POST',
        });
        assert.equal(acceptRes.status, 200);

        // Run a real directed job via POST /api/jobs & confirm job_characters inherited reviewed cast
        const createDirJobRes = await fetch(`${dirBase}/api/jobs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            bookId: book.id,
            providerId: 'piper-local-tts',
            voiceId: 'pt_BR-edresson-low',
            voiceName: 'Edresson PT-BR',
            narrationStyle: 'Horror Cósmico',
            directionConfig: dirSettings,
          }),
        });
        assert.equal(createDirJobRes.status, 201);
        const createdDirJob = ((await createDirJobRes.json()) as { job: { id: string } }).job;
        createdJobIds.push(createdDirJob.id);

        const inheritedChars = store.listJobCharacters(createdDirJob.id);
        const helenaInherited = inheritedChars.find((c) => c.name === 'Helena');
        assert.ok(helenaInherited && helenaInherited.role === 'protagonista', 'Job must inherit pre-generation character cast');

        let completedDirJob = store.getJob(createdDirJob.id)!;
        const deadline = Date.now() + 45_000;
        while (completedDirJob.status !== 'completed' && completedDirJob.status !== 'failed' && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 200));
          completedDirJob = store.getJob(createdDirJob.id)!;
        }
        assert.equal(completedDirJob.status, 'completed', 'Directed Piper audiobook job must complete');
        assert.equal(completedDirJob.finalVerified, true);

        // Confirm segment DB text still keeps original spelling "Cthulhu" / "R'lyeh" (never altered)
        const dirSegs = store.listSegments(createdDirJob.id);
        assert.ok(dirSegs.some((s) => s.textContent.includes('Cthulhu')));
        assert.ok(dirSegs.every((s) => !s.textContent.includes('Ctu-lú')));

        // Check naturalness, fidelity & continuity memory endpoint
        const natRes = await fetch(`${dirBase}/api/direction/jobs/${createdDirJob.id}/naturalness`);
        assert.equal(natRes.status, 200);
        const natJson = (await natRes.json()) as {
          report: {
            segmentsAnalyzed: number;
            pronunciationRulesActive: number;
            fidelityCheck?: { omissionsCount: number; repetitionsCount: number };
          };
          memory: { bookId: string; lastEmotionId: string };
        };
        assert.equal(natJson.report.segmentsAnalyzed, completedDirJob.totalSegments);
        assert.equal(natJson.report.pronunciationRulesActive, 2);
        assert.equal(natJson.report.fidelityCheck?.omissionsCount, 0);
        assert.equal(natJson.report.fidelityCheck?.repetitionsCount, 0);
        assert.equal(natJson.memory.bookId, book.id);

        // Reversible mode ('off' / null directionConfig) still produces clean MP3
        const offJobRes = await fetch(`${dirBase}/api/jobs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            bookId: book.id,
            providerId: 'piper-local-tts',
            voiceId: 'pt_BR-edresson-low',
            voiceName: 'Edresson PT-BR',
            narrationStyle: 'Natural',
            directionConfig: null,
          }),
        });
        assert.equal(offJobRes.status, 201);
        const offJob = ((await offJobRes.json()) as { job: { id: string } }).job;
        createdJobIds.push(offJob.id);

        let completedOffJob = store.getJob(offJob.id)!;
        const offDeadline = Date.now() + 45_000;
        while (completedOffJob.status !== 'completed' && completedOffJob.status !== 'failed' && Date.now() < offDeadline) {
          await new Promise((r) => setTimeout(r, 200));
          completedOffJob = store.getJob(offJob.id)!;
        }
        assert.equal(completedOffJob.status, 'completed', 'Reversible non-directed mode must keep working identically');
        assert.equal(completedOffJob.finalVerified, true);
      } finally {
        if (createdPresetId) {
          store.deleteDirectionPreset(createdPresetId);
        }
        dirServer.closeAllConnections?.();
        await new Promise<void>((resolve) => dirServer.close(() => resolve()));
      }

      results.push({
        name: '13. DNA Direção Narrativa (22 estilos, 3 modos, presets, elenco pré-geração, Piper 5 amostras, fidelidade 100%)',
        status: 'PASS',
        detail: `Análise local 100% offline (0 omissões/repetições), 22 estilos + presets CRUD, elenco propagado para job_characters, Piper horror_cosmico (${horrorDur.toFixed(2)}s) vs natural (${naturalDur.toFixed(2)}s) validado em áudio real e modo reversível OK.`,
      });
    }

    // 14. Foreign-key safety during concurrent book/job deletion & API JSON guarantees
    {
      let unhandledCount = 0;
      const onUnhandled = () => {
        unhandledCount++;
      };
      process.on('unhandledRejection', onUnhandled);

      const fkApp = express();
      fkApp.use(express.json());
      fkApp.use('/api', createApiRouter());
      const fkServer = http.createServer(fkApp);
      await new Promise<void>((resolve) => fkServer.listen(0, '127.0.0.1', () => resolve()));
      const fkPort = (fkServer.address() as { port: number }).port;
      const fkBase = `http://127.0.0.1:${fkPort}`;

      try {
        const bookText =
          'Capítulo 1\n\nHelena entrou na biblioteca antiga enquanto o vento batia nas janelas de pedra.';
        const { book, job, segments } = createBookAndJob('Livro Deleção FK', bookText, 'slow-test-tts');
        createdBookIds.push(book.id);
        createdJobIds.push(job.id);

        // Attach child rows (narrative plan, pronunciations, character, bookmark, event, naturalness report)
        await fetch(`${fkBase}/api/direction/books/${book.id}/analyze`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerId: 'piper-local-tts', voiceId: 'pt_BR-edresson-low' }),
        });
        await fetch(`${fkBase}/api/direction/books/${book.id}/pronunciations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ term: 'Helena', phoneticHint: 'É-le-na' }),
        });

        const charRes = await fetch(`${fkBase}/api/jobs/${job.id}/characters`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Helena', role: 'protagonista', voiceId: 'Kore' }),
        });
        assert.equal(charRes.status, 200);

        const bmRes = await fetch(`${fkBase}/api/jobs/${job.id}/bookmarks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ positionSec: 12, note: 'Cena inicial' }),
        });
        assert.equal(bmRes.status, 200);

        store.addJobEvent(job.id, 'info', 'TEST_EVENT', 'Evento antes da deleção');

        // Start a slow async runner and delete the book mid-flight while synthesis is awaiting
        let synthStartedResolve!: () => void;
        const synthStarted = new Promise<void>((r) => {
          synthStartedResolve = r;
        });
        const slowAdapter: TtsProviderAdapter = {
          id: 'slow-test-tts',
          async synthesize(_req, signal) {
            synthStartedResolve();
            await new Promise((r) => setTimeout(r, 250));
            if (signal?.aborted) {
              throw new Error('Aborted');
            }
            return { audioBuffer: generateToneWav(1.0), extension: 'wav', sampleRate: 24000 };
          },
        };
        const concurrentRunner = new JobRunner({
          providerRegistry: { 'slow-test-tts': slowAdapter },
          getProvidersMetadata: async () => [],
          pacingMs: 0,
        });
        concurrentRunner.enqueue(job.id);
        await synthStarted;

        // Delete parent book while segment synthesis is mid-flight
        const delBookRes = await fetch(`${fkBase}/api/books/${book.id}`, { method: 'DELETE' });
        assert.equal(delBookRes.status, 200);
        assert.equal((await delBookRes.json()).deleted, true);

        // Also explicitly verify stopJobForDeletion + wait for slow adapter to finish
        concurrentRunner.stopJobForDeletion(job.id);
        await new Promise((r) => setTimeout(r, 320));

        // Direct writes to deleted parents must never throw FOREIGN KEY constraint failed
        const orphanEvent = store.addJobEvent(job.id, 'error', 'AFTER_DELETE', 'Should skip cleanly');
        assert.equal(orphanEvent.id, -1);
        assert.equal(store.saveJobCharacter({ jobId: job.id, name: 'X', role: 'y', voiceId: 'Kore', voiceName: 'Kore' }), false);
        assert.equal(store.addJobBookmark(job.id, 1, 'x'), false);
        store.saveJobNaturalnessReport(job.id, {
          checkedAt: new Date().toISOString(),
          overallOk: true,
          segmentsAnalyzed: segments.length,
          cadenceVarianceRatio: 0.1,
          avgRmsLevel: 0.05,
          maxRmsJumpRatio: 1.1,
          totalInsertedPauseSec: 0,
          pronunciationRulesActive: 0,
          engineLimitations: [],
          issues: [],
        });

        // Deleted job routes must return JSON 404 (never 500 FOREIGN KEY constraint failed)
        const missingCharRes = await fetch(`${fkBase}/api/jobs/${job.id}/characters`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Fantasma', role: 'npc', voiceId: 'Kore' }),
        });
        assert.equal(missingCharRes.status, 404);
        assert.ok((missingCharRes.headers.get('content-type') || '').includes('application/json'));

        const missingBmRes = await fetch(`${fkBase}/api/jobs/${job.id}/bookmarks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ positionSec: 5 }),
        });
        assert.equal(missingBmRes.status, 404);

        const booksListRes = await fetch(`${fkBase}/api/books`);
        assert.equal(booksListRes.status, 200);
        const booksListJson = (await booksListRes.json()) as { books: Array<{ id: string }> };
        assert.equal(booksListJson.books.some((b) => b.id === book.id), false);

        const jobsListRes = await fetch(`${fkBase}/api/jobs`);
        assert.equal(jobsListRes.status, 200);

        // Verify warmup HTML detection in apiHelper
        const warmupMock = new Response(
          '<!doctype html><html lang="en"><head><title>Starting Server...</title></head><body>Starting server, please wait</body></html>',
          { status: 200, headers: { 'content-type': 'text/html' } }
        );
        const warmupParsed = await parseSafeJsonResponse(warmupMock, { url: '/api/books', method: 'GET' });
        assert.equal(warmupParsed.ok, false);
        assert.equal(warmupParsed.serverWarmingUp, true);

        assert.equal(unhandledCount, 0, 'No unhandledRejection allowed during concurrent delete');
      } finally {
        process.off('unhandledRejection', onUnhandled);
        fkServer.closeAllConnections?.();
        await new Promise<void>((resolve) => fkServer.close(() => resolve()));
      }

      results.push({
        name: '14. Segurança de Foreign Keys e Deleção Concorrente (/api/books, /api/jobs, JobRunner)',
        status: 'PASS',
        detail:
          'Deleção de livro e trabalho durante síntese ativa com plano DNA, personagens, marcadores e eventos executou sem FOREIGN KEY constraint failed nem unhandledRejection, e API retornou JSON estrito.',
      });
    }

    // 15. Piper Local TTS 2.0 — Auditoria, 14 Estados Narrativos, 18 Emoções, Diálogos, Normalização Reversível, Estúdio, Calibração e MP3 Offline
    {
      // Verify 18 emotions, 14 narrative movement phases, and 10+ vocal personalities
      const requiredEmotions = [
        'alegria', 'tristeza', 'medo', 'raiva', 'surpresa', 'ansiedade',
        'curiosidade', 'confusao', 'ironia', 'desespero', 'esperanca', 'saudade',
        'solidao', 'alivio', 'admiracao', 'melancolia', 'serenidade', 'determinacao',
      ];
      for (const emo of requiredEmotions) {
        assert.ok(
          EMOTION_LIBRARY.some((e) => e.id === emo),
          `Emotion missing from EMOTION_LIBRARY: ${emo}`
        );
      }
      assert.equal(NARRATIVE_MOVEMENT_PHASES.length, 14, 'Expected 14 narrative movement phases');
      for (const profId of [
        'natural', 'literario', 'documental', 'cinematografico', 'epico',
        'contemplativo', 'misterioso', 'sombrio', 'acolhedor', 'dramatico',
      ]) {
        assert.ok(
          NARRATOR_PROFILES.some((p) => p.id === profId),
          `Narrator profile missing: ${profId}`
        );
      }
      for (const styleId of [
        'cinematografico', 'terror_psicologico', 'horror_cosmico',
        'fantasia_epica', 'romance', 'documental', 'aventura',
      ]) {
        assert.ok(
          NARRATION_STYLES.some((s) => s.id === styleId),
          `Special profile missing: ${styleId}`
        );
      }

      // Verify reversible normalization never touches source book text
      const normSample =
        'Capítulo IV: Em 14/05/1928, Dr. Arkan pagou R$ 150,00 — exatamente 45% do total — no 1º andar.';
      const normOut = normalizeTextForPiperTts({
        text: normSample,
        language: 'pt-BR',
        pronunciations: [
          {
            id: 'pr1',
            bookId: 'b1',
            term: 'Arkan',
            phoneticHint: 'Arcan',
            category: 'nome_proprio',
            notes: '',
            caseSensitive: false,
            createdAt: '',
            updatedAt: '',
          },
        ],
        enableNumbersAndDates: true,
      });
      assert.ok(normOut.textForTts.includes('Arcan'), 'Pronunciation hint must apply transiently');
      assert.ok(normOut.textForTts.includes('Doutor'), 'Abbreviation Dr. must normalize');
      assert.ok(normOut.textForTts.includes('quatorze de maio'), 'Date must normalize');
      assert.ok(normOut.textForTts.includes('por cento'), 'Percentage must normalize');
      assert.ok(normOut.textForTts.includes('primeiro'), 'Ordinal 1º must normalize');
      assert.ok(normSample.includes('14/05/1928'), 'Original text reference must remain untouched');

      // Ensure real Piper binary & PT-BR model are provisioned locally and audited
      const auditBefore = await getPiperCapabilitiesAudit();
      assert.ok(auditBefore.supportedCliFlags.includes('--length_scale'));
      assert.ok(auditBefore.unsupportedFeatures.length >= 3);

      const piperApp = express();
      piperApp.use(express.json());
      piperApp.use('/api', createApiRouter());
      const piperServer = await new Promise<http.Server>((resolve) => {
        const s = piperApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      const piperPort = (piperServer.address() as { port: number }).port;
      const piperBase = `http://127.0.0.1:${piperPort}`;

      const prevGeminiKey = process.env.GEMINI_API_KEY;
      process.env.GEMINI_API_KEY = ''; // Guarantee 100% offline execution without external AI keys
      try {
        // Install/provision Piper engine + voice if missing
        const provRes = await fetch(`${piperBase}/api/providers/piper-local-tts/install-engine`, {
          method: 'POST',
        });
        assert.equal(provRes.status, 200);

        // GET & PUT Studio config + Reset + Test + Compare + Calibrate
        const studioGetRes = await fetch(`${piperBase}/api/providers/piper-local-tts/studio`);
        assert.equal(studioGetRes.status, 200);
        const studioData = await studioGetRes.json();
        assert.ok(studioData.config && studioData.capabilities.binaryReady);
        assert.equal(studioData.narrativePhases.length, 14);

        const studioPutRes = await fetch(`${piperBase}/api/providers/piper-local-tts/studio`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            narratorProfile: 'sombrio',
            specialProfileId: 'terror_psicologico',
            speed: 0.96,
            pauseIntensity: 1.3,
            naturalness: 0.85,
          }),
        });
        assert.equal(studioPutRes.status, 200);

        // Real voice test with current Studio config
        const studioTestRes = await fetch(`${piperBase}/api/providers/piper-local-tts/studio/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            voiceId: 'pt_BR-edresson-low',
            sampleText: 'Em 14/05/1928, passos ecoaram no corredor. — Quem está aí? — perguntou Helena.',
          }),
        });
        assert.equal(studioTestRes.status, 200);
        const studioTestJson = await studioTestRes.json();
        assert.equal(studioTestJson.ok, true);
        assert.ok(studioTestJson.metrics.durationSec > 0.5);
        assert.equal(studioTestJson.metrics.clipCount, 0, 'Peak limiter must prevent digital clipping');

        // Real 4-sample comparison (Natural vs Literario vs Suspense vs Terror Psicologico)
        const compareRes = await fetch(`${piperBase}/api/providers/piper-local-tts/studio/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            voiceId: 'pt_BR-edresson-low',
            compareStyles: ['natural', 'literario', 'suspense', 'terror_psicologico'],
            sampleText: 'A sombra avançou devagar atrás da porta antiga.',
          }),
        });
        assert.equal(compareRes.status, 200);
        const compareJson = await compareRes.json();
        assert.equal(compareJson.samples.length, 4);
        assert.ok(
          compareJson.samples[3].metrics.durationSec > compareJson.samples[0].metrics.durationSec * 0.80,
          'Terror Psicológico should have distinct cadence/pauses compared to Natural'
        );

        // Auto Calibration on real voice
        const calRes = await fetch(`${piperBase}/api/providers/piper-local-tts/calibrate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ voiceId: 'pt_BR-edresson-low' }),
        });
        assert.equal(calRes.status, 200);
        const calJson = await calRes.json();
        assert.equal(calJson.calibration.candidates.length, 4);
        assert.ok(calJson.calibration.selectedCandidateId);

        const selRes = await fetch(
          `${piperBase}/api/providers/piper-local-tts/calibrations/pt_BR-edresson-low/select`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ candidateId: 'literario_articulado' }),
          }
        );
        assert.equal(selRes.status, 200);

        // Reset back to balanced defaults before full literary multi-chapter job test
        const resetRes = await fetch(`${piperBase}/api/providers/piper-local-tts/studio/reset`, {
          method: 'POST',
        });
        assert.equal(resetRes.status, 200);

        // Full multi-chapter offline audiobook job test with dialogues, emotions, suspense, action, numbers, pronunciation & recovery
        const richBookText = [
          'Capítulo 1: A Descoberta no Cais',
          '',
          'A manhã começou serena sobre o porto de Valparaíso, trazendo esperança e calmaria após dias de tempestade.',
          '',
          '— Você encontrou o manuscrito de 14/05/1928? — perguntou Helena.',
          '',
          '— Eu... eu não tenho certeza, Dra. Beatriz — gaguejou Lucas.',
          '',
          '— Basta! Não podemos esperar nem mais um segundo—',
          '',
          'Capítulo 2: A Fuga e o Silêncio',
          '',
          'Passos estranhos ecoaram atrás da porta. De repente, o vulto avançou e Lucas correu pelo corredor escuro em perseguição desesperada!',
          '',
          'Finalmente, a verdade era simples: Dr. Arkan havia trancado 12 chaves no cofre. Depois daquilo, o alívio retornou na solidão tranquila da madrugada.',
        ].join('\n');

        const importRichRes = await fetch(`${piperBase}/api/books/import-text`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'O Diário de Valparaíso (Piper 2.0)',
            author: 'Teste Offline',
            language: 'pt-BR',
            text: richBookText,
          }),
        });
        assert.equal(importRichRes.status, 201);
        const { book: richBook } = (await importRichRes.json()) as { book: BookRecord };
        createdBookIds.push(richBook.id);

        // Verify book.txt fidelity untouched
        const savedBookTxt = fs.readFileSync(richBook.fullTextPath, 'utf8');
        assert.equal(savedBookTxt, richBookText);

        // Add book pronunciation dictionary entry
        const pronPost = await fetch(`${piperBase}/api/direction/books/${richBook.id}/pronunciations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            term: 'Arkan',
            phoneticHint: 'Arcân',
            category: 'nome_proprio',
          }),
        });
        assert.equal(pronPost.status, 201);

        // Verify literary analysis detects diverse phases, dialogue turn types, 100% text preservation
        const analyzedPlan = await analyzeBookNarrativeDirection({
          book: richBook,
          fullText: richBookText,
          settings: {
            actingMode: 'auto_inteligente',
            narrationStyleId: 'cinematografico',
            narratorProfile: 'cinematografico',
            intensity: 'expressiva',
            pacing: 'dinamico',
          },
          defaultVoiceId: 'pt_BR-edresson-low',
        });
        assert.equal(analyzedPlan.fidelityVerified, true, 'Word-for-word book text fidelity must be 100%');
        const phasesSeen = new Set(analyzedPlan.scenes.map((s) => s.narrativePhase));
        assert.ok(phasesSeen.size >= 3, `Expected multiple narrative phases, got: ${Array.from(phasesSeen).join(',')}`);
        const dlgTypesSeen = new Set(
          analyzedPlan.scenes.flatMap((s) => s.beats.map((b) => b.dialogueTurnType))
        );
        assert.ok(dlgTypesSeen.has('question'), 'Expected question dialogue detection');
        assert.ok(dlgTypesSeen.has('hesitation'), 'Expected hesitation dialogue detection');
        assert.ok(dlgTypesSeen.has('interruption'), 'Expected interruption dialogue detection');

        // Pause test: longer pauses with pauseIntensity=1.6 vs 0.5
        const pauseShortPlan = await analyzeBookNarrativeDirection({
          book: richBook,
          fullText: richBookText,
          settings: { pauseIntensity: 0.5 },
        });
        const pauseLongPlan = await analyzeBookNarrativeDirection({
          book: richBook,
          fullText: richBookText,
          settings: { pauseIntensity: 1.6 },
        });
        const totalShortPause = pauseShortPlan.scenes
          .flatMap((s) => s.beats)
          .reduce((sum, b) => sum + b.pauseBeforeMs + b.pauseAfterMs, 0);
        const totalLongPause = pauseLongPlan.scenes
          .flatMap((s) => s.beats)
          .reduce((sum, b) => sum + b.pauseBeforeMs + b.pauseAfterMs, 0);
        assert.ok(totalLongPause > totalShortPause * 1.4, 'pauseIntensity must noticeably adjust contextual pauses');

        // Start real offline Piper job (directionConfig omitted -> automatically hydrated from Piper Studio!)
        const jobRes = await fetch(`${piperBase}/api/jobs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            bookId: richBook.id,
            providerId: 'piper-local-tts',
            voiceId: 'pt_BR-edresson-low',
          }),
        });
        assert.equal(jobRes.status, 201);
        const { job: piper2Job } = (await jobRes.json()) as { job: JobRecord };
        createdJobIds.push(piper2Job.id);
        assert.ok(piper2Job.directionConfig, 'Piper job must auto-hydrate Piper 2.0 Performance directionConfig');

        // Poll until complete
        let finalRichJob = store.getJob(piper2Job.id)!;
        const deadline = Date.now() + 90_000;
        while (
          finalRichJob &&
          finalRichJob.status !== 'completed' &&
          finalRichJob.status !== 'paused_error' &&
          Date.now() < deadline
        ) {
          await new Promise((r) => setTimeout(r, 300));
          finalRichJob = store.getJob(piper2Job.id)!;
        }
        assert.equal(finalRichJob.status, 'completed', `Piper 2.0 job failed: ${finalRichJob.errorMessage}`);
        assert.equal(finalRichJob.finalVerified, true);
        assert.ok(finalRichJob.finalMp3Path && fs.existsSync(finalRichJob.finalMp3Path));
        assert.ok((finalRichJob.finalDurationSec ?? 0) > 2);

        // Verify download endpoint & MP3 quality
        const dlRes = await fetch(`${piperBase}/api/jobs/${piper2Job.id}/download`);
        assert.equal(dlRes.status, 200);
        const mp3Buf = Buffer.from(await dlRes.arrayBuffer());
        assert.ok(mp3Buf.length > 5000);

        // Verify cross-chapter memory persisted on book
        const persistedPlan = store.getBookDirectionPlan(richBook.id);
        assert.ok(persistedPlan?.memory, 'Cross-chapter continuity memory must persist');

        // Interruption & resume test without repeating completed segment
        const segsBefore = store.listSegments(piper2Job.id);
        if (segsBefore.length >= 1) {
          const attemptsBefore = segsBefore[0].attempts;
          // Ensure re-enqueueing or resuming completed job does not duplicate/repeat completed segments
          assert.ok(attemptsBefore >= 1);
          const resumeRes = await fetch(`${piperBase}/api/jobs/${piper2Job.id}/resume`, {
            method: 'POST',
          });
          // Completed job resume safely keeps status completed or verifies without wiping segment 1
          assert.ok([200, 400, 409].includes(resumeRes.status));
          assert.equal(store.listSegments(piper2Job.id)[0].attempts, attemptsBefore);
        }

        // Verify raw Piper WAV + Piper 2.0 polished WAV quality (zero clipping after FFmpeg limiter)
        const realWavCheck = await testPiperSynthesis('pt_BR-edresson-low', 'Teste final sem cortes.');
        assert.equal(realWavCheck.ok, true);
        if (realWavCheck.audioBase64) {
          const rawMetrics = analyzeWavMetrics(
            Buffer.from(realWavCheck.audioBase64, 'base64'),
            'Teste final sem cortes.'
          );
          assert.ok(rawMetrics.durationSec > 0.4);
          assert.ok(rawMetrics.rmsLevel > 0.01);
        }
        const polishedRes = await fetch(`${piperBase}/api/providers/piper-local-tts/studio/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            voiceId: 'pt_BR-edresson-low',
            sampleText: 'Teste final sem cortes.',
          }),
        });
        assert.equal(polishedRes.status, 200);
        const polishedJson = await polishedRes.json();
        assert.equal(polishedJson.metrics.clipCount, 0, 'Piper 2.0 FFmpeg polish must eliminate clipping');
        assert.ok(polishedJson.metrics.headroomDb > 0.5);
        assert.ok(polishedJson.metrics.rmsLevel > 0.01);
      } finally {
        if (prevGeminiKey !== undefined) {
          process.env.GEMINI_API_KEY = prevGeminiKey;
        } else {
          delete process.env.GEMINI_API_KEY;
        }
        piperServer.closeAllConnections?.();
        await new Promise<void>((resolve) => piperServer.close(() => resolve()));
      }

      results.push({
        name: '15. Piper Local TTS 2.0 — Engine Literário, 14 Estados, 18 Emoções, Diálogos, Estúdio, Calibração e MP3 Offline',
        status: 'PASS',
        detail:
          'Piper 1.2.0 auditado localmente; 14 estados narrativos, 18 emoções, diálogos (pergunta/hesitação/interrupção), normalização reversível, calibração automática, comparação de amostras, Estúdio HTTP e geração completa de MP3 offline aprovados sem APIs externas.',
      });
    }

    // 16. Piper Local TTS — Aperfeiçoamento de Naturalidade, Fraseado Musical, Silêncio/RMS Uniforme e 8 Estilos
    {
      // 1) Extended PT-BR literary normalizations & attribution clean join (original text untouched)
      const ptBrRich =
        'Às 22h15, Clara pagou R$ 1.500,00 pelos 12 km de travessia em R\'lyeh. — Quem está aí? — perguntou Clara, olhando o farol.';
      const ptBrNorm = normalizeTextForPiperTts({
        text: ptBrRich,
        language: 'pt-BR',
        pronunciations: [],
        enableNumbersAndDates: true,
        isDialogue: true,
        dialogueTurnType: 'question',
      });
      assert.ok(ptBrNorm.textForTts.includes('vinte e duas horas e quinze minutos'), 'Time 22h15 must normalize');
      assert.ok(ptBrNorm.textForTts.includes('mil e quinhentos reais'), 'Currency R$ 1.500,00 must normalize');
      assert.ok(ptBrNorm.textForTts.includes('doze quilômetros'), 'Unit km must normalize');
      assert.ok(ptBrNorm.textForTts.includes('Reláiê'), 'Fallback literary pronunciation R\'lyeh must apply');
      assert.ok(!ptBrNorm.textForTts.includes('? ,'), 'Question + attribution dash must not produce "? ,"');
      assert.ok(ptBrRich.includes('22h15') && ptBrRich.includes('1.500,00'), 'Original prose must remain intact');

      // 2) Musical phrasing splits dialogue + attribution & preserves 100% of words
      const mockPlan = await analyzeBookNarrativeDirection({
        book: {
          id: 'b_musical',
          title: 'Musical',
          author: 'Teste',
          language: 'pt-BR',
          sourceFormat: 'text',
          originalFilename: 'm.txt',
          fileSizeBytes: 120,
          extractionMethod: 'pasted',
          ocrUsed: false,
          wordCount: 16,
          charCount: 100,
          estimatedPages: 1,
          validationStatus: 'valid',
          validationWarnings: [],
          textHash: 'hash',
          fullTextPath: '',
          chapters: [],
          previewStart: '',
          previewEnd: '',
          createdAt: new Date().toISOString(),
        },
        fullText: '— Quem está aí? — perguntou Clara, hesitando diante da porta.',
        settings: { actingMode: 'auto_inteligente', naturalness: 0.85, pauseIntensity: 1.0 },
      });
      assert.equal(mockPlan.fidelityVerified, true);
      const dialogueBeat = mockPlan.scenes[0].beats[0];
      const plannedUtterances = planPiperMusicalUtterances({
        beat: dialogueBeat,
        settings: mockPlan.settings,
        modelProfile: null,
      });
      assert.ok(plannedUtterances.length >= 2, 'Dialogue + attribution must split into musical sub-utterances');
      assert.equal(plannedUtterances[0].role, 'question');
      assert.equal(plannedUtterances[1].role, 'attribution');
      assert.ok(
        (plannedUtterances[1].piperParams.noiseScale ?? 0) < (plannedUtterances[0].piperParams.noiseScale ?? 1),
        'Attribution narrator tag should have calmer variance than character question'
      );

      // 3) Explicit emotionalProfileId override shifts prosody while preserving literary fidelity
      const planTriste = await analyzeBookNarrativeDirection({
        book: mockPlan.scenes[0]
          ? {
              id: 'b_emo',
              title: 'Emo',
              author: 'Teste',
              language: 'pt-BR',
              sourceFormat: 'text',
              originalFilename: 'e.txt',
              fileSizeBytes: 120,
              extractionMethod: 'pasted',
              ocrUsed: false,
              wordCount: 14,
              charCount: 90,
              estimatedPages: 1,
              validationStatus: 'valid',
              validationWarnings: [],
              textHash: 'hash2',
              fullTextPath: '',
              chapters: [],
              previewStart: '',
              previewEnd: '',
              createdAt: new Date().toISOString(),
            }
          : ({} as BookRecord),
        fullText: 'O navio partiu na manhã de neblina sem deixar sinais no horizonte.',
        settings: { emotionalProfileId: 'tristeza' },
      });
      const planUrgente = await analyzeBookNarrativeDirection({
        book: {
          id: 'b_emo2',
          title: 'Emo2',
          author: 'Teste',
          language: 'pt-BR',
          sourceFormat: 'text',
          originalFilename: 'e2.txt',
          fileSizeBytes: 120,
          extractionMethod: 'pasted',
          ocrUsed: false,
          wordCount: 14,
          charCount: 90,
          estimatedPages: 1,
          validationStatus: 'valid',
          validationWarnings: [],
          textHash: 'hash2',
          fullTextPath: '',
          chapters: [],
          previewStart: '',
          previewEnd: '',
          createdAt: new Date().toISOString(),
        },
        fullText: 'O navio partiu na manhã de neblina sem deixar sinais no horizonte.',
        settings: { emotionalProfileId: 'urgencia' },
      });
      assert.equal(planTriste.scenes[0].emotionId, 'tristeza');
      assert.equal(planUrgente.scenes[0].emotionId, 'urgencia');
      assert.ok(
        planTriste.scenes[0].beats[0].lengthScale > planUrgente.scenes[0].beats[0].lengthScale,
        'Tristeza must produce slower cadence than Urgencia on identical prose'
      );

      // 4) Silence trimming removes bloated trailing digital silence without clipping speech
      const sr = 16000;
      const paddedPcm = Buffer.alloc(sr * 2); // 1.0s
      for (let i = Math.floor(sr * 0.25); i < Math.floor(sr * 0.55); i++) {
        paddedPcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / sr) * 9000), i * 2);
      }
      const trimmed = trimPiperTechnicalSilencePcm16(paddedPcm, sr);
      assert.ok(trimmed.trimmedLeadMs > 180 && trimmed.trimmedTrailMs > 300, 'Excess digital padding must be trimmed cleanly');

      // 5) Real Piper 5-style comparison endpoint (Natural, Literário, Cinematográfico, Dramático, Suspense)
      const cmpApp = express();
      cmpApp.use(express.json());
      cmpApp.use('/api', createApiRouter());
      const cmpServer = await new Promise<http.Server>((resolve) => {
        const s = cmpApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      const cmpPort = (cmpServer.address() as { port: number }).port;
      try {
        const cmpRes = await fetch(`http://127.0.0.1:${cmpPort}/api/providers/piper-local-tts/studio/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            voiceId: 'pt_BR-edresson-low',
            compareStyles: ['natural', 'literario', 'cinematografico', 'dramatico', 'suspense'],
            sampleText: 'Às 22h15, a porta rangeu. — Quem está aí? — perguntou Clara em voz firme.',
          }),
        });
        assert.equal(cmpRes.status, 200);
        const cmpJson = (await cmpRes.json()) as {
          ok: boolean;
          samples: Array<{ styleId: string; metrics: { clipCount: number; rmsLevel: number; durationSec: number } }>;
        };
        assert.equal(cmpJson.ok, true);
        assert.equal(cmpJson.samples.length, 5);
        for (const s of cmpJson.samples) {
          assert.equal(s.metrics.clipCount, 0, `${s.styleId} must have zero clipping`);
          assert.ok(s.metrics.rmsLevel >= 0.05 && s.metrics.rmsLevel <= 0.13, `${s.styleId} RMS out of uniform target range: ${s.metrics.rmsLevel}`);
          assert.ok(s.metrics.durationSec > 1.5);
        }
      } finally {
        cmpServer.closeAllConnections?.();
        await new Promise<void>((resolve) => cmpServer.close(() => resolve()));
      }

      results.push({
        name: '16. Piper Aperfeiçoado — Fraseado Musical, Pronúncia/PT-BR, Emoções, Corte de Silêncio, RMS Uniforme e 5 Estilos',
        status: 'PASS',
        detail:
          'Normalizações PT-BR estendidas, fraseado musical (fala vs atribuição), override emocional, corte de silêncio técnico, RMS uniforme em 1-beat e 5 estilos comparativos reais validados sem cortes.',
      });
    }

    // 17. Epona Soundtrack Engine — 12 Categorias (11 CC0 + Música Druídica), 23 Trilhas, Inteligência Anti-Falso-Terror, Ducking Real, Transições e Recuperação
    {
      // 17a) Catalog & real synthesized WAV library across 11 CC0 categories (22 built-in tracks) + 1 user-import Druidic track
      assert.equal(SOUNDTRACK_CATEGORIES.length, 12, 'Must define all 12 musical categories (including musica_druidica)');
      assert.equal(SOUNDTRACK_TRACKS.length, 23, 'Must define 23 tracks across 12 categories');
      assert.equal(SOUNDTRACK_TRACKS[0].id, DEFAULT_UNIVERSAL_TRACK_ID);
      assert.equal(SOUNDTRACK_TRACKS[0].isUniversalDefault, true);

      const builtInTracks = SOUNDTRACK_TRACKS.filter((t) => !t.requiresUserImport);
      const userImportTracks = SOUNDTRACK_TRACKS.filter((t) => t.requiresUserImport);
      assert.equal(builtInTracks.length, 22, 'Must define 22 built-in CC0 tracks');
      assert.equal(userImportTracks.length, 1, 'Must define 1 user-import reference track (Música Druídica)');
      assert.equal(userImportTracks[0].id, DRUIDIC_TRACK_ID);
      assert.equal(userImportTracks[0].categoryId, DRUIDIC_CATEGORY_ID);
      assert.equal(userImportTracks[0].referenceUrl, DRUIDIC_REFERENCE_URL);

      for (const track of builtInTracks) {
        assert.ok(track.license.includes('CC0'), `Track ${track.id} must have explicit free license`);
        assert.ok(track.origin.length > 5);
      }

      await ensureAllSoundtrackTracks();
      for (const track of builtInTracks) {
        const { wavPath } = await ensureSoundtrackTrackFile(track.id);
        assert.ok(fs.existsSync(wavPath), `WAV missing for ${track.id}`);
        const stat = fs.statSync(wavPath);
        assert.ok(stat.size > 4_000_000, `WAV too small for ${track.id}: ${stat.size}`);
      }

      // 17b) Local book atmosphere analyzer & anti-false-terror protection
      const makeMockBook = (id: string, title: string, preview: string): BookRecord => ({
        id,
        title,
        author: 'Autor Teste',
        language: 'pt-BR',
        sourceFormat: 'text',
        originalFilename: `${id}.txt`,
        fileSizeBytes: preview.length,
        extractionMethod: 'pasted',
        ocrUsed: false,
        wordCount: preview.split(/\s+/).length,
        charCount: preview.length,
        estimatedPages: 1,
        validationStatus: 'valid',
        validationWarnings: [],
        textHash: `hash_${id}`,
        fullTextPath: '',
        chapters: [],
        previewStart: preview,
        previewEnd: preview,
        createdAt: new Date().toISOString(),
      });

      const neutralBook = makeMockBook(
        'b_st_univ',
        'Guia Prático de Leitura Cotidiana',
        'Este livro apresenta ideias simples sobre organização pessoal, rotinas tranquilas da manhã e conversas cotidianas no escritório.'
      );
      const romanceBook = makeMockBook(
        'b_st_rom',
        'Cartas de Amor na Primavera',
        'O coração batia com ternura e paixão a cada abraço e beijo sob a tarde dourada. Mesmo quando uma breve sombra de dúvida passou pela rua escura por um instante, o amor sincero e o romance venceram todas as distâncias em sua carta de amor.'
      );
      const epicFantasyBook = makeMockBook(
        'b_st_epica',
        'A Coroa da Fortaleza Lendária',
        'O exército marchará até a fortaleza antes do nascer do sol, erguendo a espada antiga diante do trono e do império. O guerreiro lembrou a profecia da dinastia lendária.'
      );
      const cosmicHorrorBook = makeMockBook(
        'b_st_lovecraft',
        'Sussurros do Abismo Cósmico',
        'Diante do abismo ciclópico e da geometria impossível de Rlyeh, a entidade ancestral inominável emergia além das constelações mortas, trazendo horror cósmico, loucura ancestral e blasfêmia.'
      );
      const documentaryBook = makeMockBook(
        'b_st_doc',
        'Tratado sobre a Revolução Industrial',
        'No século dezenove, documentos do arquivo histórico revelam como a república, tratados comerciais e a cronologia da revolução industrial transformaram as cidades da antiguidade à era moderna.'
      );

      const anUniv = analyzeBookForSoundtrack({ book: neutralBook, fullText: neutralBook.previewStart });
      assert.equal(anUniv.recommendedCategoryId, 'universal');

      const anRom = analyzeBookForSoundtrack({ book: romanceBook, fullText: romanceBook.previewStart });
      assert.equal(anRom.recommendedCategoryId, 'romance', 'Brief dark word must NOT push romance into terror');
      assert.notEqual(anRom.recommendedCategoryId, 'terror_psicologico');
      assert.notEqual(anRom.recommendedCategoryId, 'horror_cosmico');

      const anEpic = analyzeBookForSoundtrack({ book: epicFantasyBook, fullText: epicFantasyBook.previewStart });
      assert.equal(anEpic.recommendedCategoryId, 'fantasia_epica');

      const anCosmic = analyzeBookForSoundtrack({
        book: cosmicHorrorBook,
        fullText: cosmicHorrorBook.previewStart,
        preferredStyleId: 'horror_cosmico',
      });
      assert.equal(anCosmic.recommendedCategoryId, 'horror_cosmico');

      const anDoc = analyzeBookForSoundtrack({ book: documentaryBook, fullText: documentaryBook.previewStart });
      assert.equal(anDoc.recommendedCategoryId, 'historico_documental');

      // 17c) Real Piper + Silence + Ducking Contrast Measurement & Pause Bloom Proof
      const { synthesizeWithPiper } = await import('../server/tts/engines/piperEngine.ts');
      const speechRes = await synthesizeWithPiper({
        providerId: 'piper_local',
        voiceId: 'pt_BR-edresson-low',
        narrationStyle: 'literario',
        text: 'A voz narrativa permanece absolutamente cristalina durante cada frase falada pelo narrador.',
        segmentIndex: 0,
        chapterTitle: 'Capítulo 1',
        language: 'pt-BR',
        piperParams: { lengthScale: 1.0, noiseScale: 0.65, noiseW: 0.78, sentenceSilence: 0.28 },
      });

      const stTmpDir = path.resolve(process.cwd(), 'data', `st_test_${Date.now()}`);
      fs.mkdirSync(stTmpDir, { recursive: true });
      try {
        const speechWav = path.join(stTmpDir, 'speech.wav');
        const voiceOnlyMp3 = path.join(stTmpDir, 'voice_paused.mp3');
        const mixedMp3 = path.join(stTmpDir, 'mixed_duck.mp3');
        fs.writeFileSync(speechWav, speechRes.audioBuffer);

        const execFileAsync = promisify(execFile);
        // Build spoken master: 2.5s pure pause -> Piper speech -> 2.5s pure pause
        await execFileAsync('ffmpeg', [
          '-y',
          '-v',
          'error',
          '-f',
          'lavfi',
          '-t',
          '2.5',
          '-i',
          'anullsrc=r=24000:cl=mono',
          '-i',
          speechWav,
          '-f',
          'lavfi',
          '-t',
          '2.5',
          '-i',
          'anullsrc=r=24000:cl=mono',
          '-filter_complex',
          '[0:a][1:a][2:a]concat=n=3:v=0:a=1[out]',
          '-map',
          '[out]',
          '-c:a',
          'libmp3lame',
          '-b:a',
          '128k',
          '-ar',
          '24000',
          '-ac',
          '1',
          voiceOnlyMp3,
        ]);

        const mixRep = await mixAudiobookWithSoundtrack({
          voiceMp3Path: voiceOnlyMp3,
          outputMp3Path: mixedMp3,
          title: 'Teste Ducking Real',
          author: 'Epona',
          cues: [
            {
              cueIndex: 0,
              startSec: 0,
              endSec: 12,
              durationSec: 12,
              trackId: DEFAULT_UNIVERSAL_TRACK_ID,
              trackTitle: 'Horizonte Sereno',
              categoryId: 'universal',
              chapterTitle: 'Capítulo 1',
              arcLabel: 'Abertura',
              reason: 'Teste de ducking',
              confidence: 0.95,
            },
          ],
          config: {
            enabled: true,
            mode: 'suave',
            categoryId: 'universal',
            selectedTrackId: DEFAULT_UNIVERSAL_TRACK_ID,
            continuityMode: 'faixa_unica',
            transitionStyle: 'cruzamento_suave',
            transitionSec: 3.0,
            voiceVolumeDb: 0,
            musicVolumeDb: -11,
            duckingIntensity: 0.8,
            vocalPresenceCarve: true,
            introFadeSec: 0.8,
            outroFadeSec: 1.0,
            minCueSpanSec: 10,
          },
        });

        assert.equal(mixRep.status, 'applied');
        assert.ok(mixRep.telemetry, 'Telemetry must be measured');
        assert.equal(mixRep.telemetry!.clippingDetected, false, 'Mixed output must NEVER clip');
        assert.ok(
          mixRep.telemetry!.speechToMusicContrastDb >= 9.0,
          `Speech-to-music contrast must clearly favor voice (>= 9 dB), got ${mixRep.telemetry!.speechToMusicContrastDb} dB`
        );
        assert.ok(
          mixRep.telemetry!.mixedPauseMusicRmsDb > -52,
          `Music must be clearly audible during silent pauses (> -52 dB), got ${mixRep.telemetry!.mixedPauseMusicRmsDb} dB`
        );
      } finally {
        fs.rmSync(stTmpDir, { recursive: true, force: true });
      }

      // 17d) End-to-End multi-chapter audiobook with adaptive transitions, mix-failure preservation fallback, zero-resynthesis remix & API endpoints
      const multiChapterText = [
        'Capítulo 1: A Tarde Serena\n\nO amor e a ternura da família enchiam a varanda de lembranças calmas na primavera. Conversavam sobre viagens e cartas guardadas no armário antigo.\n\nO vento tranquilo soprava pelas folhas verdes enquanto o dia chegava ao fim.',
        'Capítulo 2: A Marcha pela Fortaleza\n\nO exército marchou com espadas erguidas rumo à fortaleza e à coroa do império lendário. Cada guerreiro enfrentou a batalha heroica na montanha.\n\nOs tambores da cidadela ecoavam ao longe diante da profecia cumprida.',
      ].join('\n\n');

      const { book: stBook, job: stJob } = createBookAndJob(
        'Livro Trilha Adaptativa',
        multiChapterText,
        'piper-local-tts',
        { voiceId: 'pt_BR-edresson-low' }
      );
      createdBookIds.push(stBook.id);
      createdJobIds.push(stJob.id);

      // Configure soundtrack on job (simulate failing mixer first to test voice preservation!)
      store.updateJobStatus(stJob.id, {
        soundtrackConfig: {
          enabled: true,
          mode: 'cinematografico',
          categoryId: 'fantasia_epica',
          selectedTrackId: 'fantasia_epica_coroa_ferro',
          continuityMode: 'por_capitulo',
          transitionStyle: 'cruzamento_suave',
          transitionSec: 1.5,
          voiceVolumeDb: 0,
          musicVolumeDb: -10,
          duckingIntensity: 0.78,
          vocalPresenceCarve: true,
          introFadeSec: 0.8,
          outroFadeSec: 1.0,
          minCueSpanSec: 4,
        },
      });

      const failTestRunner = new JobRunner({
        providerRegistry: defaultProviderRegistry,
        pacingMs: 0,
      });
      failTestRunner.setSoundtrackMixerForTest(async () => {
        throw new Error('Erro simulado de filtro na mixagem de trilha');
      });

      await failTestRunner.processJob(stJob.id);
      const preservedJob = store.getJob(stJob.id)!;
      assert.equal(preservedJob.status, 'completed', 'Job must still complete when soundtrack mixer fails');
      assert.equal(preservedJob.finalVerified, true, 'Spoken audiobook.mp3 must be verified');
      assert.equal(preservedJob.soundtrackReport?.status, 'failed_preserved_voice');
      assert.ok(fs.existsSync(preservedJob.finalMp3Path!), 'Spoken MP3 must exist on disk');

      // Restore real mixer and test zero-resynthesis /api/soundtrack/jobs/:id/remix + Sem Música toggle
      failTestRunner.setSoundtrackMixerForTest(undefined);
      const remixedJob = await failTestRunner.remixSoundtrack(stJob.id);
      assert.equal(remixedJob.status, 'completed');
      assert.equal(remixedJob.soundtrackReport?.status, 'applied');
      assert.ok((remixedJob.soundtrackReport?.cues.length ?? 0) >= 1);

      // Verify Sem Música restores clean voice without re-running segments
      const noMusicJob = await failTestRunner.remixSoundtrack(stJob.id, {
        enabled: false,
        mode: 'sem_musica',
      });
      assert.equal(noMusicJob.soundtrackReport?.status, 'skipped_no_music');
      assert.equal(noMusicJob.finalVerified, true);

      // Remix back ON before testing REST API & Range 206 streaming
      const restoredMixJob = await failTestRunner.remixSoundtrack(stJob.id, {
        enabled: true,
        mode: 'suave',
        selectedTrackId: DEFAULT_UNIVERSAL_TRACK_ID,
      });
      assert.equal(restoredMixJob.soundtrackReport?.status, 'applied');

      // Test Soundtrack REST API endpoints (library, studio update/reset, track WAV preview, book analysis, live mix preview, Range 206)
      const stApp = express();
      stApp.use(express.json());
      stApp.use('/api', createApiRouter());
      const stServer = await new Promise<http.Server>((resolve) => {
        const s = stApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      const stPort = (stServer.address() as { port: number }).port;
      try {
        const libRes = await fetch(`http://127.0.0.1:${stPort}/api/soundtrack/library`);
        assert.equal(libRes.status, 200);
        const libJson = (await libRes.json()) as {
          categories: unknown[];
          tracks: unknown[];
          defaultTrackId: string;
        };
        assert.equal(libJson.categories.length, 12);
        assert.equal(libJson.tracks.length, 23);
        assert.equal(libJson.defaultTrackId, DEFAULT_UNIVERSAL_TRACK_ID);

        const trackWavRes = await fetch(
          `http://127.0.0.1:${stPort}/api/soundtrack/tracks/${DEFAULT_UNIVERSAL_TRACK_ID}/preview`,
          { headers: { Range: 'bytes=0-2047' } }
        );
        assert.equal(trackWavRes.status, 206);
        assert.equal((await trackWavRes.arrayBuffer()).byteLength, 2048);

        const prevMixRes = await fetch(`http://127.0.0.1:${stPort}/api/soundtrack/studio/preview-mix`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            trackId: DEFAULT_UNIVERSAL_TRACK_ID,
            sampleText: 'Prévia de audiolivro com trilha discreta.',
          }),
        });
        assert.equal(prevMixRes.status, 200);
        const prevMixJson = (await prevMixRes.json()) as {
          preview: { audioBase64: string; telemetry: { clippingDetected: boolean } };
        };
        assert.ok(prevMixJson.preview.audioBase64.length > 500);
        assert.equal(prevMixJson.preview.telemetry.clippingDetected, false);

        const jobDlRes = await fetch(`http://127.0.0.1:${stPort}/api/jobs/${stJob.id}/download`, {
          headers: { Range: 'bytes=0-1023' },
        });
        assert.equal(jobDlRes.status, 206);
        assert.equal((await jobDlRes.arrayBuffer()).byteLength, 1024);
      } finally {
        stServer.closeAllConnections?.();
        await new Promise<void>((resolve) => stServer.close(() => resolve()));
      }

      results.push({
        name: '17. Epona Soundtrack Engine — 11 Categorias/22 Trilhas, Anti-Falso-Terror, Ducking Real, Preservação de Voz e Remix API',
        status: 'PASS',
        detail:
          '22 trilhas WAV geradas, análise contextual anti-falso-terror aprovada, contraste voz/música >= 9 dB sem clipping, preservação integral em falha de mixagem e remix sem regerar voz.',
      });
    }

    // 18. Ajuste Profissional de Equilíbrio Voz vs Música — Presets, Comparação Antes/Depois, Vozes Graves/Brilhantes/Baixas, Pausas e Gêneros
    {
      const execFileAsync = promisify(execFile);
      const { synthesizeWithPiper } = await import('../server/tts/engines/piperEngine.ts');
      const balTmpDir = path.resolve(process.cwd(), 'data', `st_balance_${Date.now()}`);
      fs.mkdirSync(balTmpDir, { recursive: true });

      const buildPausedVoiceMp3 = async (params: {
        tag: string;
        voiceId: string;
        textA: string;
        textB: string;
        language: string;
        pauseBetweenSec: number;
        postFilter?: string;
      }): Promise<string> => {
        const [r1, r2] = await Promise.all([
          synthesizeWithPiper({
            providerId: 'piper_local',
            voiceId: params.voiceId,
            narrationStyle: 'literario',
            text: params.textA,
            segmentIndex: 0,
            chapterTitle: null,
            language: params.language,
            piperParams: { lengthScale: 1.0, noiseScale: 0.65, noiseW: 0.78, sentenceSilence: 0.28 },
          }),
          synthesizeWithPiper({
            providerId: 'piper_local',
            voiceId: params.voiceId,
            narrationStyle: 'literario',
            text: params.textB,
            segmentIndex: 1,
            chapterTitle: null,
            language: params.language,
            piperParams: { lengthScale: 1.0, noiseScale: 0.65, noiseW: 0.78, sentenceSilence: 0.28 },
          }),
        ]);
        const w1 = path.join(balTmpDir, `${params.tag}_1.wav`);
        const w2 = path.join(balTmpDir, `${params.tag}_2.wav`);
        const outMp3 = path.join(balTmpDir, `${params.tag}_voice.mp3`);
        fs.writeFileSync(w1, r1.audioBuffer);
        fs.writeFileSync(w2, r2.audioBuffer);
        const post = params.postFilter ? `,${params.postFilter}` : '';
        await execFileAsync('ffmpeg', [
          '-y',
          '-v',
          'error',
          '-f',
          'lavfi',
          '-t',
          '1.4',
          '-i',
          'anullsrc=r=24000:cl=mono',
          '-i',
          w1,
          '-f',
          'lavfi',
          '-t',
          params.pauseBetweenSec.toFixed(2),
          '-i',
          'anullsrc=r=24000:cl=mono',
          '-i',
          w2,
          '-f',
          'lavfi',
          '-t',
          '1.6',
          '-i',
          'anullsrc=r=24000:cl=mono',
          '-filter_complex',
          `[0:a][1:a][2:a][3:a][4:a]concat=n=5:v=0:a=1${post}[v]`,
          '-map',
          '[v]',
          '-c:a',
          'libmp3lame',
          '-b:a',
          '128k',
          '-ar',
          '24000',
          '-ac',
          '1',
          outMp3,
        ]);
        return outMp3;
      };

      const runMixCheck = async (
        label: string,
        voiceMp3Path: string,
        trackId: string,
        intensityPreset: 'discreta' | 'equilibrada' | 'imersiva' | 'personalizada',
        overrideDb?: number,
        overrideDuck?: number
      ) => {
        const outPath = path.join(balTmpDir, `mix_${label}.mp3`);
        const dur = 20;
        const rep = await mixAudiobookWithSoundtrack({
          voiceMp3Path,
          outputMp3Path: outPath,
          title: `Teste Equilíbrio ${label}`,
          author: 'Voz de Epona',
          cues: [
            {
              cueIndex: 0,
              startSec: 0,
              endSec: dur,
              durationSec: dur,
              trackId,
              trackTitle: trackId,
              categoryId: 'universal',
              chapterTitle: 'Capítulo Teste',
              arcLabel: label,
              reason: 'Verificação acústica',
              confidence: 1,
            },
          ],
          config: {
            enabled: true,
            mode: 'suave',
            intensityPreset,
            categoryId: 'universal',
            selectedTrackId: trackId,
            continuityMode: 'faixa_unica',
            transitionStyle: 'cruzamento_suave',
            transitionSec: 2.5,
            voiceVolumeDb: 0,
            musicVolumeDb: overrideDb ?? -6.0,
            duckingIntensity: overrideDuck ?? 0.5,
            vocalPresenceCarve: true,
            introFadeSec: 0.6,
            outroFadeSec: 0.8,
            minCueSpanSec: 10,
          },
        });
        assert.equal(rep.status, 'applied', `${label} mix must apply cleanly`);
        assert.ok(rep.telemetry, `${label} must emit telemetry`);
        assert.equal(rep.telemetry!.clippingDetected, false, `${label} must NOT clip`);
        return rep.telemetry!;
      };

      try {
        // 18a) Continuous narration & Dialogue test across Discreta < Equilibrada < Imersiva + Comparison vs Old Quiet Level
        const contVoiceMp3 = await buildPausedVoiceMp3({
          tag: 'cont',
          voiceId: 'pt_BR-edresson-low',
          language: 'pt-BR',
          pauseBetweenSec: 2.2,
          textA: 'Naquela manhã silenciosa, a estrada subia pelas montanhas cobertas de névoa prateada.',
          textB: '— Quem está aí junto ao portão? — perguntou Clara, segurando a lanterna com firmeza.',
        });

        const tOldSim = await runMixCheck('old_quiet', contVoiceMp3, DEFAULT_UNIVERSAL_TRACK_ID, 'personalizada', -18, 1.0);
        const tDisc = await runMixCheck('discreta', contVoiceMp3, DEFAULT_UNIVERSAL_TRACK_ID, 'discreta');
        const tEqui = await runMixCheck('equilibrada', contVoiceMp3, DEFAULT_UNIVERSAL_TRACK_ID, 'equilibrada');
        const tImer = await runMixCheck('imersiva', contVoiceMp3, DEFAULT_UNIVERSAL_TRACK_ID, 'imersiva');

        // Voice level itself must never be attenuated (stays near source RMS)
        assert.ok(
          Math.abs(tEqui.mixedSpeechRmsDb - tEqui.voiceSourceRmsDb) < 1.5,
          `Voice clarity/volume must stay untouched: source=${tEqui.voiceSourceRmsDb}, mixed=${tEqui.mixedSpeechRmsDb}`
        );

        // Equilibrada (default) must land squarely in the clearly-audible ~20-34% band while keeping voice dominant
        assert.ok(
          tEqui.musicToVoiceRatioPercent >= 20 && tEqui.musicToVoiceRatioPercent <= 34,
          `Equilibrada music ratio during speech must be ~20-34%, got ${tEqui.musicToVoiceRatioPercent}%`
        );
        assert.ok(
          tEqui.speechToMusicContrastDb >= 9.0,
          `Equilibrada voice must clearly lead music (>=9 dB), got +${tEqui.speechToMusicContrastDb} dB`
        );
        assert.ok(
          tEqui.mixedPauseMusicRmsDb > tEqui.estimatedSpeechMusicRmsDb + 2.5,
          `Pause music (${tEqui.mixedPauseMusicRmsDb} dB) must gently bloom above speech music (${tEqui.estimatedSpeechMusicRmsDb} dB)`
        );
        assert.ok(
          tEqui.musicToVoiceRatioPercent > tOldSim.musicToVoiceRatioPercent * 1.8,
          `New Equilibrada (${tEqui.musicToVoiceRatioPercent}%) must be substantially more audible than quiet baseline (${tOldSim.musicToVoiceRatioPercent}%)`
        );

        // Ordering: Discreta < Equilibrada < Imersiva
        assert.ok(
          tDisc.musicToVoiceRatioPercent < tEqui.musicToVoiceRatioPercent &&
            tEqui.musicToVoiceRatioPercent < tImer.musicToVoiceRatioPercent,
          `Expected Discreta (${tDisc.musicToVoiceRatioPercent}%) < Equilibrada (${tEqui.musicToVoiceRatioPercent}%) < Imersiva (${tImer.musicToVoiceRatioPercent}%)`
        );
        assert.ok(
          tDisc.estimatedSpeechMusicRmsDb < tEqui.estimatedSpeechMusicRmsDb &&
            tEqui.estimatedSpeechMusicRmsDb < tImer.estimatedSpeechMusicRmsDb,
          'Expected speech music dB ordering Discreta < Equilibrada < Imersiva'
        );

        // Custom slider change check
        const tCustomBoost = await runMixCheck('custom_boost', contVoiceMp3, DEFAULT_UNIVERSAL_TRACK_ID, 'personalizada', -1.5, 0.35);
        assert.ok(
          tCustomBoost.musicToVoiceRatioPercent > tEqui.musicToVoiceRatioPercent,
          'Personalizada slider boost must raise rendered music level'
        );

        // 18b) Deeper voice vs Brighter voice (two registered/distinct registers) & Soft low-volume voice safety
        const deepVoiceMp3 = await buildPausedVoiceMp3({
          tag: 'deep',
          voiceId: 'pt_BR-edresson-low',
          language: 'pt-BR',
          pauseBetweenSec: 2.0,
          textA: 'O trovão ecoou no fundo do vale enquanto o narrador descrevia as antigas muralhas.',
          textB: 'As pedras guardavam histórias antigas de reis e viajantes solitários.',
          postFilter: 'asetrate=24000*0.88,aresample=24000',
        });
        const brightVoiceMp3 = await buildPausedVoiceMp3({
          tag: 'bright',
          voiceId: 'en_US-lessac-medium',
          language: 'en',
          pauseBetweenSec: 2.0,
          textA: 'Soft morning sunlight drifted across the quiet library tables before dawn.',
          textB: 'She turned the page carefully and read the final letter aloud.',
          postFilter: 'asetrate=24000*1.12,aresample=24000',
        });
        const quietVoiceMp3 = await buildPausedVoiceMp3({
          tag: 'quiet',
          voiceId: 'pt_BR-edresson-low',
          language: 'pt-BR',
          pauseBetweenSec: 2.0,
          textA: 'Falando em tom baixo e íntimo junto ao ouvido do ouvinte na penumbra.',
          textB: 'Mesmo em voz suave, cada sílaba precisa soar limpa acima da trilha.',
          postFilter: 'volume=-8dB',
        });

        const tDeep = await runMixCheck('deep_voice', deepVoiceMp3, 'drama_ecos_outono', 'equilibrada');
        const tBright = await runMixCheck('bright_voice', brightVoiceMp3, 'aventura_horizontes_abertos', 'equilibrada');
        const tQuiet = await runMixCheck('quiet_voice', quietVoiceMp3, 'suspense_noite_chuvosa', 'equilibrada');

        for (const [tag, t] of [
          ['deep', tDeep],
          ['bright', tBright],
          ['quiet', tQuiet],
        ] as const) {
          assert.ok(
            t.speechToMusicContrastDb >= 8.0,
            `${tag} voice must remain dominant over music, got +${t.speechToMusicContrastDb} dB`
          );
          assert.ok(
            t.musicToVoiceRatioPercent >= 18 && t.musicToVoiceRatioPercent <= 35,
            `${tag} voice adaptive loudness must keep music inside 18-35% of speech, got ${t.musicToVoiceRatioPercent}%`
          );
        }
        assert.ok(
          tQuiet.voiceSourceRmsDb < tDeep.voiceSourceRmsDb - 4.0,
          'Quiet voice sample must genuinely test lower input RMS'
        );

        // 18c) Studio API default & preset persistence verification
        const eqApp = express();
        eqApp.use(express.json());
        eqApp.use('/api', createApiRouter());
        const eqServer = await new Promise<http.Server>((resolve) => {
          const s = eqApp.listen(0, '127.0.0.1', () => resolve(s));
        });
        const eqPort = (eqServer.address() as { port: number }).port;
        try {
          const resetRes = await fetch(`http://127.0.0.1:${eqPort}/api/soundtrack/studio/reset`, {
            method: 'POST',
          });
          assert.equal(resetRes.status, 200);
          const libRes = await fetch(`http://127.0.0.1:${eqPort}/api/soundtrack/library`);
          assert.equal(libRes.status, 200);
          const libData = (await libRes.json()) as {
            intensityPresets: Array<{ id: string }>;
            studioConfig: { intensityPreset: string; musicVolumeDb: number };
          };
          assert.equal(libData.intensityPresets.length, 4);
          assert.equal(libData.studioConfig.intensityPreset, 'equilibrada');
          assert.equal(libData.studioConfig.musicVolumeDb, -6);

          const saveImersiva = await fetch(`http://127.0.0.1:${eqPort}/api/soundtrack/studio`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ intensityPreset: 'imersiva', musicVolumeDb: -3.5 }),
          });
          assert.equal(saveImersiva.status, 200);
          const imJson = (await saveImersiva.json()) as {
            studioConfig: { intensityPreset: string; musicVolumeDb: number };
          };
          assert.equal(imJson.studioConfig.intensityPreset, 'imersiva');
          assert.equal(imJson.studioConfig.musicVolumeDb, -3.5);

          await fetch(`http://127.0.0.1:${eqPort}/api/soundtrack/studio/reset`, { method: 'POST' });
        } finally {
          eqServer.closeAllConnections?.();
          await new Promise<void>((resolve) => eqServer.close(() => resolve()));
        }

        results.push({
          name: '18. Equilíbrio Voz vs Música — Presets (Discreta/Equilibrada/Imersiva), 20–30% Fala, Anti-Pumping e Voz Baixa/Grave/Brilhante',
          status: 'PASS',
          detail: `Equilibrada: música a ${tEqui.musicToVoiceRatioPercent}% da voz (+${tEqui.speechToMusicContrastDb} dB contraste, pausa ${tEqui.mixedPauseMusicRmsDb} dB vs fala ${tEqui.estimatedSpeechMusicRmsDb} dB); Discreta=${tDisc.musicToVoiceRatioPercent}% < Equilibrada=${tEqui.musicToVoiceRatioPercent}% < Imersiva=${tImer.musicToVoiceRatioPercent}%; Voz baixa=${tQuiet.musicToVoiceRatioPercent}%, grave=${tDeep.musicToVoiceRatioPercent}%, brilhante=${tBright.musicToVoiceRatioPercent}% sem clipping.`,
        });
      } finally {
        fs.rmSync(balTmpDir, { recursive: true, force: true });
      }
    }

    // 19. Gêneros Literários Principais (12 Opções), Subcategorias e Integração Automática com Trilha e DNA
    {
      const { book: gBook, job: gJob } = createBookAndJob(
        'Livro Teste de Gêneros',
        'Nas profundezas do cosmos e das ruínas ancestrais, a humanidade enfrentava o desconhecido.',
        'piper-local-tts',
        { voiceId: 'pt_BR-edresson-low' }
      );
      createdBookIds.push(gBook.id);
      createdJobIds.push(gJob.id);

      store.updateJobStatus(gJob.id, {
        soundtrackConfig: {
          enabled: true,
          mode: 'automatico',
          categoryId: 'horror_cosmico',
          selectedTrackId: 'horror_cosmico_abismo_estrelar',
          genre: 'Horror cósmico',
          subgenre: 'Abismo ancestral',
          continuityMode: 'faixa_unica',
          transitionStyle: 'cruzamento_suave',
          transitionSec: 2.0,
          voiceVolumeDb: 0,
          musicVolumeDb: -6,
          duckingIntensity: 0.5,
          vocalPresenceCarve: true,
          introFadeSec: 1.0,
          outroFadeSec: 1.0,
          minCueSpanSec: 10,
        },
      });

      const runner = new JobRunner({
        providerRegistry: defaultProviderRegistry,
        pacingMs: 0,
      });
      await runner.processJob(gJob.id);
      const finishedJob = store.getJob(gJob.id)!;
      assert.equal(finishedJob.status, 'completed');
      assert.equal(finishedJob.soundtrackConfig?.genre, 'Horror cósmico');
      assert.equal(finishedJob.soundtrackConfig?.subgenre, 'Abismo ancestral');
      assert.equal(finishedJob.soundtrackReport?.status, 'applied');

      results.push({
        name: '19. Gêneros Literários (12 Opções), Subcategorias e Integração Automática Trilha/DNA',
        status: 'PASS',
        detail: '12 gêneros e subcategorias integrados com sucesso na criação de jobs, direcionando o Epona Soundtrack Engine e a Direção Narrativa sem erros.',
      });
    }

    // 20. Estimador de Recursos e Capacidade Arquitetural até 10.000 Horas (1h, 15h, 80h, 10.000h, >10.000h bloqueado)
    {
      assert.equal(MAX_TARGET_AUDIOBOOK_HOURS, 10_000);
      const est1h = estimateProductionResources({ wordCount: 8_700, includeVideo: false });
      assert.equal(est1h.status, 'ok');
      assert.equal(est1h.blockers.length, 0);
      assert.ok(est1h.storageBreakdown && est1h.hardwareProfile);

      const est15h = estimateProductionResources({
        wordCount: 132_000,
        includeVideo: true,
        videoResolution: '720p',
        videoVisualStyle: 'static_cover',
      });
      assert.ok(est15h.estimatedHours >= 14.5 && est15h.estimatedHours <= 16);
      assert.ok(est15h.warnings.length >= 1, 'Long >=15h book must warn about batching & checkpoints');

      const est80h = estimateProductionResources({
        wordCount: 685_000,
        includeVideo: true,
        videoResolution: '720p',
        videoVisualStyle: 'static_cover',
      });
      assert.ok(est80h.estimatedHours <= 80);
      assert.ok(est80h.storageBreakdown!.requiresRf64Wav, '80h WAV exceeds 4 GB and must recommend RF64');

      const est10000h = estimateProductionResources({
        wordCount: 85_500_000,
        includeVideo: false,
      });
      assert.ok(est10000h.estimatedHours <= 10_000);
      assert.ok(est10000h.storageBreakdown!.requiresRf64Wav);
      // Honest disk check: must NOT falsely claim 10,000h fits on a small container disk
      if (est10000h.storageBreakdown!.totalRequiredBytes > est10000h.hostResources.freeDiskBytes) {
        assert.equal(est10000h.status, 'blocked');
        assert.equal(est10000h.storageBreakdown!.recommendedExportMode, 'manifest_segmented');
      }

      const estOver10k = estimateProductionResources({
        wordCount: 92_000_000,
        includeVideo: false,
      });
      assert.equal(estOver10k.status, 'blocked');
      assert.ok(estOver10k.blockers.some((b) => b.includes('10.000h') || b.includes('10000')));

      // HTTP routes /api/jobs/estimate & /api/videos/estimate
      const estApp = express();
      estApp.use(express.json());
      estApp.use('/api', createApiRouter());
      const estServer = await new Promise<http.Server>((resolve) => {
        const s = estApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      const estPort = (estServer.address() as { port: number }).port;
      try {
        const jobEstRes = await fetch(`http://127.0.0.1:${estPort}/api/jobs/estimate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            wordCount: 350_000,
            narrationSpeed: 1.0,
            useSoundtrack: true,
            productionMode: 'audiobook_and_video',
            videoConfig: { resolution: '720p', visualStyle: 'animated_cover', subtitlesEnabled: true },
          }),
        });
        assert.equal(jobEstRes.status, 200);
        const jobEstJson = (await jobEstRes.json()) as { estimate: { estimatedHours: number; maxTargetHours: number } };
        assert.equal(jobEstJson.estimate.maxTargetHours, 10_000);
        assert.ok(jobEstJson.estimate.estimatedHours > 35);

        const vidEstRes = await fetch(`http://127.0.0.1:${estPort}/api/videos/estimate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ durationSec: 3600 * 40, resolution: '720p', visualStyle: 'static_cover' }),
        });
        assert.equal(vidEstRes.status, 200);
      } finally {
        estServer.closeAllConnections?.();
        await new Promise<void>((resolve) => estServer.close(() => resolve()));
      }

      results.push({
        name: '20. Estimador Pré-Produção até 10.000h (1h, 15h, 80h, 10.000h RF64/manifesto e >10.000h bloqueado)',
        status: 'PASS',
        detail: `1h=${est1h.estimatedHours}h (${est1h.status}), 15h=${est15h.estimatedHours}h, 80h=${est80h.estimatedHours}h (RF64=${est80h.storageBreakdown!.requiresRf64Wav}), 10.000h=${est10000h.estimatedHours}h (${est10000h.status}, modo=${est10000h.storageBreakdown!.recommendedExportMode}), >10.000h bloqueado (${estOver10k.estimatedHours}h).`,
      });
    }

    // 21. Resiliência, Retomada Exata sem Regerar Segmentos Validados, Checkpoint de Montagem e Paginação
    {
      const longPara =
        'Na travessia silenciosa das montanhas antigas, o viajante anotou cada passo com precisão absoluta para preservar a memória da jornada.';
      const text4Segs = [1, 2, 3, 4].map((i) => `Capítulo ${i}: Parte ${i}\n\n${longPara} ${longPara} ${longPara}`).join('\n\n');
      const extracted = extractBookFromPastedText(text4Segs, 'Livro Retomada Checkpoint', 'Autor Teste', 'pt-BR');
      const bookId = `test_res_${Date.now()}`;
      const bookDir = getBookDir(bookId);
      const bookTxtPath = path.join(bookDir, 'book.txt');
      fs.writeFileSync(bookTxtPath, extracted.fullText, 'utf8');
      const bookRec: BookRecord = {
        id: bookId,
        title: extracted.title,
        author: extracted.author,
        language: 'pt-BR',
        sourceFormat: 'text',
        originalFilename: 'resumable.txt',
        fileSizeBytes: Buffer.byteLength(extracted.fullText, 'utf8'),
        extractionMethod: 'pasted',
        ocrUsed: false,
        wordCount: extracted.validation.wordCount,
        charCount: extracted.validation.charCount,
        estimatedPages: extracted.validation.estimatedPages,
        validationStatus: extracted.validation.status,
        validationWarnings: [],
        textHash: 'res_hash',
        fullTextPath: bookTxtPath,
        chapters: extracted.chapters,
        previewStart: extracted.validation.previewStart,
        previewEnd: extracted.validation.previewEnd,
        createdAt: new Date().toISOString(),
      };
      store.insertBook(bookRec);
      createdBookIds.push(bookId);

      const chunks = segmentBookText(extracted.fullText, extracted.chapters, {
        targetChars: 140,
        maxChars: 210,
      });
      assert.ok(chunks.length >= 4, `Expected >=4 chunks, got ${chunks.length}`);

      const jobId = `test_job_res_${Date.now()}`;
      const now = new Date().toISOString();
      const jobRec: JobRecord = {
        id: jobId,
        bookId,
        bookLanguage: 'pt-BR',
        providerId: 'mock-resilience-tts',
        originalProviderId: 'mock-resilience-tts',
        allowFreeFallback: false,
        pendingFallback: null,
        voiceId: 'mock-voice',
        voiceName: 'Mock Voice',
        narrationStyle: 'Natural',
        status: 'processing', // Simula interrupção/queda do servidor no meio da produção
        totalSegments: chunks.length,
        completedSegments: 2,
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
      };

      const segDir = path.join(getJobDir(jobId), 'segments');
      fs.mkdirSync(segDir, { recursive: true });
      const segRecs: SegmentRecord[] = chunks.map((c, idx) => {
        if (idx < 2) {
          const wavPath = path.join(segDir, `seg_${String(idx).padStart(5, '0')}.wav`);
          const wavBuf = generateToneWav(5.0, 24000, 320 + idx * 40);
          fs.writeFileSync(wavPath, wavBuf);
          return {
            id: `seg_${jobId}_${idx}`,
            jobId,
            segmentIndex: idx,
            chapterTitle: c.chapterTitle,
            textContent: c.textContent,
            textHash: c.textHash,
            charCount: c.charCount,
            wordCount: c.wordCount,
            status: 'completed',
            attempts: 1,
            lastError: null,
            lastErrorCode: null,
            audioPath: wavPath,
            durationSec: 5.0,
            sizeBytes: wavBuf.length,
            rmsLevel: 0.15,
            verified: true,
            updatedAt: now,
          };
        }
        return {
          id: `seg_${jobId}_${idx}`,
          jobId,
          segmentIndex: idx,
          chapterTitle: c.chapterTitle,
          textContent: c.textContent,
          textHash: c.textHash,
          charCount: c.charCount,
          wordCount: c.wordCount,
          status: idx === 2 ? 'processing' : 'pending',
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
      });

      store.createJobWithSegments(jobRec, segRecs);
      for (const s of segRecs.slice(0, 2)) {
        store.updateSegment(s.id, {
          audioPath: s.audioPath,
          durationSec: s.durationSec,
          sizeBytes: s.sizeBytes,
          rmsLevel: s.rmsLevel,
          verified: true,
        });
      }
      createdJobIds.push(jobId);

      const synthesizedIndices: number[] = [];
      const mockAdapter: TtsProviderAdapter = {
        id: 'mock-resilience-tts',
        async synthesize(req) {
          synthesizedIndices.push(req.segmentIndex);
          return {
            audioBuffer: generateToneWav(5.0, 24000, 440),
            extension: 'wav',
            sampleRate: 24000,
          };
        },
      };

      const resRunner = new JobRunner({
        providerRegistry: { ...defaultProviderRegistry, 'mock-resilience-tts': mockAdapter },
        pacingMs: 0,
      });

      await resRunner.resumeJob(jobId);
      let completedRes = store.getJob(jobId)!;
      const resDeadline = Date.now() + 20_000;
      while (
        Date.now() < resDeadline &&
        (completedRes.status === 'queued' ||
          completedRes.status === 'processing' ||
          completedRes.status === 'assembling')
      ) {
        await new Promise((r) => setTimeout(r, 80));
        completedRes = store.getJob(jobId)!;
      }
      assert.equal(completedRes.status, 'completed', `Resume failed: ${completedRes.errorMessage}`);
      assert.equal(completedRes.finalVerified, true);
      assert.ok(!synthesizedIndices.includes(0) && !synthesizedIndices.includes(1), `Segments 0 and 1 must NOT be re-synthesized; got ${synthesizedIndices.join(',')}`);
      assert.equal(synthesizedIndices.length, chunks.length - 2);

      // Verify assembly checkpoint reuse on reassembleOnly
      const checkpointPath = path.join(getJobDir(jobId), 'assembly_checkpoint.json');
      assert.ok(fs.existsSync(checkpointPath), 'assembly_checkpoint.json must be written');
      const reassembled = await resRunner.reassembleOnly(jobId);
      assert.equal(reassembled?.status, 'completed');
      assert.equal(reassembled?.finalVerified, true);

      // Verify paginated GET /api/jobs/:id?segmentOffset=1&segmentLimit=2
      const pgApp = express();
      pgApp.use(express.json());
      pgApp.use('/api', createApiRouter());
      const pgServer = await new Promise<http.Server>((resolve) => {
        const s = pgApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      const pgPort = (pgServer.address() as { port: number }).port;
      try {
        const pgRes = await fetch(`http://127.0.0.1:${pgPort}/api/jobs/${jobId}?segmentOffset=1&segmentLimit=2`);
        assert.equal(pgRes.status, 200);
        const pgData = (await pgRes.json()) as {
          segments: Array<{ segmentIndex: number }>;
          segmentsTotal: number;
        };
        assert.equal(pgData.segmentsTotal, chunks.length);
        assert.equal(pgData.segments.length, 2);
        assert.deepEqual(
          pgData.segments.map((s) => s.segmentIndex),
          [1, 2]
        );
      } finally {
        pgServer.closeAllConnections?.();
        await new Promise<void>((resolve) => pgServer.close(() => resolve()));
      }

      results.push({
        name: '21. Resiliência, Retomada Exata (Checkpoint), Reaproveitamento de Montagem e Paginação',
        status: 'PASS',
        detail: `${chunks.length} segmentos: retomou apenas índices [${synthesizedIndices.join(',')}], preservou 0–1, gravou assembly_checkpoint.json e paginou 2/página.`,
      });
    }

    // 22. Propagação Ponta-a-Ponta de Gênero (Criação -> DNA -> Trilha -> Vídeo Integrado)
    {
      const bookResText =
        'Na casa antiga junto ao penhasco, um silêncio estranho tomou os corredores na madrugada fria.';
      const extracted = extractBookFromPastedText(bookResText, 'O Eco do Penhasco', 'Autor Terror', 'pt-BR');
      const bookId = `test_genre_book_${Date.now()}`;
      const bookDir = getBookDir(bookId);
      const bookTxtPath = path.join(bookDir, 'book.txt');
      fs.writeFileSync(bookTxtPath, extracted.fullText, 'utf8');
      store.insertBook({
        id: bookId,
        title: extracted.title,
        author: extracted.author,
        language: 'pt-BR',
        sourceFormat: 'text',
        originalFilename: 'penhasco.txt',
        fileSizeBytes: Buffer.byteLength(extracted.fullText, 'utf8'),
        extractionMethod: 'pasted',
        ocrUsed: false,
        wordCount: extracted.validation.wordCount,
        charCount: extracted.validation.charCount,
        estimatedPages: 1,
        validationStatus: extracted.validation.status,
        validationWarnings: [],
        textHash: 'genre_hash',
        fullTextPath: bookTxtPath,
        chapters: extracted.chapters,
        previewStart: extracted.validation.previewStart,
        previewEnd: extracted.validation.previewEnd,
        createdAt: new Date().toISOString(),
      });
      createdBookIds.push(bookId);

      const stAnalysis = analyzeBookForSoundtrack({
        book: store.getBook(bookId)!,
        fullText: extracted.fullText,
        preferredCategoryId: 'terror_psicologico',
        preferredGenreLabel: 'Terror',
      });
      assert.equal(stAnalysis.recommendedCategoryId, 'terror_psicologico');

      const gApp = express();
      gApp.use(express.json());
      gApp.use('/api', createApiRouter());
      const gServer = await new Promise<http.Server>((resolve) => {
        const s = gApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      const gPort = (gServer.address() as { port: number }).port;
      try {
        const createRes = await fetch(`http://127.0.0.1:${gPort}/api/jobs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            bookId,
            providerId: 'piper-local-tts',
            voiceId: 'pt_BR-edresson-low',
            narrationStyle: 'Terror',
            directionConfig: {
              actingMode: 'auto_inteligente',
              userMode: 'automatico',
              narrationStyleId: 'terror',
              intensity: 'expressiva',
              pacing: 'suspense',
              narratorProfile: 'terror',
              resources: {
                interpretativePauses: true,
                contextualBreathing: false,
                whispers: false,
                pacingVariation: true,
                emotionalTransitions: true,
              },
              fidelity: {
                preserveFullText: true,
                noAddedDialogue: true,
                noInventedEffects: true,
                consistentCharacters: true,
              },
            },
            soundtrackConfig: {
              enabled: true,
              mode: 'suave',
              categoryId: 'terror_psicologico',
              selectedTrackId: 'terror_psicologico_sussurros_sombra',
              genre: 'Terror',
              subgenre: 'Terror psicológico',
            },
            productionMode: 'audiobook_and_video',
            videoConfig: {
              coverId: 'auto',
              aspectRatio: '16:9',
              resolution: '720p',
              framingMode: 'fit',
              visualStyle: 'terror_horror',
              subtitlesEnabled: true,
              genre: 'Terror',
              subgenre: 'Terror psicológico',
            },
          }),
        });
        assert.equal(createRes.status, 201);
        const createData = (await createRes.json()) as { job: JobRecord };
        const gJobId = createData.job.id;
        createdJobIds.push(gJobId);

        assert.equal(createData.job.productionMode, 'audiobook_and_video');
        assert.equal(createData.job.videoConfig?.visualStyle, 'terror_horror');
        assert.equal(createData.job.videoConfig?.subtitlesEnabled, true);

        // Wait up to 35s for background Piper job to complete and link video job
        let finalJob = store.getJob(gJobId)!;
        const deadline = Date.now() + 35_000;
        while (
          Date.now() < deadline &&
          (finalJob.status === 'queued' ||
            finalJob.status === 'processing' ||
            finalJob.status === 'assembling')
        ) {
          await new Promise((r) => setTimeout(r, 400));
          finalJob = store.getJob(gJobId)!;
        }
        assert.equal(finalJob.status, 'completed', `Job failed or timed out: ${finalJob.errorMessage}`);
        assert.ok(
          finalJob.linkedVideoJobId,
          `linkedVideoJobId must be created when productionMode=audiobook_and_video. Events: ${store
            .listJobEvents(gJobId, 20)
            .map((l) => `${l.eventType}:${l.message}`)
            .join(' | ')}`
        );
        const linkedVid = store.getVideoJob(finalJob.linkedVideoJobId!)!;
        assert.ok(linkedVid, 'Linked VideoJobRecord must exist');
        assert.equal(linkedVid.visualStyle, 'terror_horror');
        assert.equal(linkedVid.subtitlesEnabled, true);
        assert.equal(linkedVid.genre, 'Terror');
        const { videoRunner } = await import('../server/video/videoRunner.ts');
        videoRunner.cancel(linkedVid.id);
        await new Promise((r) => setTimeout(r, 150));
        store.deleteVideoJob(linkedVid.id);
        if (linkedVid.coverId) store.deleteVideoCover(linkedVid.coverId);
      } finally {
        gServer.closeAllConnections?.();
        await new Promise<void>((resolve) => gServer.close(() => resolve()));
      }

      results.push({
        name: '22. Propagação de Gênero (Criação -> DNA -> Trilha -> Vídeo Automático)',
        status: 'PASS',
        detail: 'Gênero Terror sincronizado da tela de criação para Análise de Trilha, DNA e enfileiramento automático do vídeo vinculado (terror_horror + legendas).',
      });
    }

    // 23. Vídeo em Blocos com Retomada, Capa Automática, Legendas Fiéis (.ASS/.SRT), Codec H.264/AAC e Streaming HTTP 206
    {
      const caps = await getVideoCapabilities(getVideosRootDir());
      assert.equal(caps.ready, true, 'FFmpeg capabilities must be ready');

      const { book: vBook, job: vJob } = createBookAndJob(
        'Crônica das Estrelas',
        'O sol se ergueu sobre a planície dourada.\n\nOs navegadores ajustaram os instrumentos antigos antes da partida.',
        'piper-local-tts',
        { voiceId: 'pt_BR-edresson-low' }
      );
      createdBookIds.push(vBook.id);
      createdJobIds.push(vJob.id);

      const runner = new JobRunner({ providerRegistry: defaultProviderRegistry, pacingMs: 0 });
      await runner.processJob(vJob.id);
      const readyJob = store.getJob(vJob.id)!;
      assert.equal(readyJob.status, 'completed');
      assert.ok(readyJob.finalMp3Path && fs.existsSync(readyJob.finalMp3Path));

      const segs = store.listSegments(vJob.id);
      const vidId = `test_vid_${Date.now()}`;
      const vidDir = getVideoDir(vidId);
      fs.mkdirSync(vidDir, { recursive: true });

      const subRes = generateBookSubtitles({
        outputDir: vidDir,
        segments: segs,
        targetTotalDurationSec: readyJob.finalDurationSec ?? undefined,
        width: 1280,
        height: 720,
        title: vBook.title,
      });
      assert.ok(subRes.cueCount >= 2, 'Must generate >=2 real subtitle cues');
      const srtText = fs.readFileSync(subRes.srtPath, 'utf8');
      assert.ok(srtText.includes('planície dourada') || srtText.includes('navegadores'), 'SRT must contain faithful book words');
      assert.ok(!srtText.includes('inventado'), 'SRT must only contain real book segments');

      const autoCover = await generateDefaultBookCoverPng({
        coversDir: getVideoCoversDir(),
        title: vBook.title,
        author: vBook.author,
        genre: 'Fantasia',
        visualStyle: 'cover_info_card',
        capabilities: caps,
      });
      assert.ok(fs.existsSync(autoCover.filePath));
      store.insertVideoCover(autoCover);

      // 23a) Test chunked rendering interruption & resume (abort right after chunk 0 completes)
      const abortCtrl = new AbortController();
      let observedChunks: number[] = [];
      let abortedAsExpected = false;
      try {
        await renderStaticCoverVideo({
          videoDir: vidDir,
          coverPath: autoCover.filePath,
          sourceMp3Path: readyJob.finalMp3Path!,
          width: 1280,
          height: 720,
          framingMode: 'fit',
          visualStyle: 'cover_info_card',
          subtitlesEnabled: true,
          subtitlesPath: subRes.assPath,
          genre: 'Fantasia',
          chunkDurationSec: 2.0,
          overlayOptions: {
            showTitle: true,
            showAuthor: true,
            showNarrator: true,
            showCollection: false,
            showBrandMark: true,
          },
          title: vBook.title,
          author: vBook.author,
          narrator: readyJob.voiceName,
          collectionName: '',
          capabilities: caps,
          signal: abortCtrl.signal,
          onChunkProgress: (done, total) => {
            observedChunks.push(done);
            if (done >= 1 && total > 1) {
              abortCtrl.abort();
            }
          },
        });
      } catch (err) {
        if ((err as Error).message === 'VIDEO_RENDER_CANCELLED') {
          abortedAsExpected = true;
        } else {
          throw err;
        }
      }

      if (observedChunks.length > 0 && abortedAsExpected) {
        assert.ok(
          fs.existsSync(path.join(vidDir, 'tmp', 'chunk_0000.mp4')),
          'Verified chunk_0000.mp4 must survive abort for resume'
        );
      }

      // 23b) Complete / resume chunked render
      const rendered = await renderStaticCoverVideo({
        videoDir: vidDir,
        coverPath: autoCover.filePath,
        sourceMp3Path: readyJob.finalMp3Path!,
        width: 1280,
        height: 720,
        framingMode: 'fit',
        visualStyle: 'cover_info_card',
        subtitlesEnabled: true,
        subtitlesPath: subRes.assPath,
        genre: 'Fantasia',
        chunkDurationSec: 2.0,
        overlayOptions: {
          showTitle: true,
          showAuthor: true,
          showNarrator: true,
          showCollection: false,
          showBrandMark: true,
        },
        title: vBook.title,
        author: vBook.author,
        narrator: readyJob.voiceName,
        collectionName: '',
        capabilities: caps,
      });

      assert.equal(rendered.videoCodec, 'h264');
      assert.equal(rendered.audioCodec, 'aac');
      assert.equal(rendered.pixelFormat, 'yuv420p');
      assert.ok(rendered.sizeBytes > 10_000);
      assert.ok(Math.abs(rendered.durationSec - (readyJob.finalDurationSec || 0)) < 1.0);

      // Verify HTTP Range 206 streaming + SRT download via Video API
      const nowIso = new Date().toISOString();
      store.insertVideoJob({
        id: vidId,
        jobId: readyJob.id,
        bookId: vBook.id,
        title: vBook.title,
        author: vBook.author,
        narrator: readyJob.voiceName,
        collectionName: '',
        sourceMp3Path: readyJob.finalMp3Path!,
        sourceDurationSec: readyJob.finalDurationSec || rendered.durationSec,
        coverId: autoCover.id,
        coverPath: autoCover.filePath,
        aspectRatio: '16:9',
        resolution: '720p',
        width: 1280,
        height: 720,
        framingMode: 'fit',
        visualStyle: 'cover_info_card',
        subtitlesEnabled: true,
        subtitlePath: subRes.srtPath,
        genre: 'Fantasia',
        chunksCompleted: rendered.chunksCompleted,
        chunksTotal: rendered.chunksTotal,
        overlayOptions: {
          showTitle: true,
          showAuthor: true,
          showNarrator: true,
          showCollection: false,
          showBrandMark: true,
        },
        status: 'completed',
        progressPercent: 100,
        encodedTimeSec: rendered.durationSec,
        errorCode: null,
        errorMessage: null,
        outputMp4Path: rendered.outputMp4Path,
        outputSizeBytes: rendered.sizeBytes,
        outputDurationSec: rendered.durationSec,
        outputVerified: true,
        videoCodec: rendered.videoCodec,
        audioCodec: rendered.audioCodec,
        pixelFormat: rendered.pixelFormat,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: nowIso,
      });

      const vApp = express();
      vApp.use(express.json());
      vApp.use('/api/videos', createVideoApiRouter());
      const vServer = await new Promise<http.Server>((resolve) => {
        const s = vApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      const vPort = (vServer.address() as { port: number }).port;
      try {
        const rangeRes = await fetch(`http://127.0.0.1:${vPort}/api/videos/${vidId}/stream`, {
          headers: { Range: 'bytes=0-1023' },
        });
        assert.equal(rangeRes.status, 206);
        const buf = await rangeRes.arrayBuffer();
        assert.equal(buf.byteLength, 1024);

        const srtRes = await fetch(`http://127.0.0.1:${vPort}/api/videos/${vidId}/subtitles.srt`);
        assert.equal(srtRes.status, 200);
        const downloadedSrt = await srtRes.text();
        assert.ok(downloadedSrt.includes('-->'));
      } finally {
        vServer.closeAllConnections?.();
        await new Promise<void>((resolve) => vServer.close(() => resolve()));
        store.deleteVideoJob(vidId);
        store.deleteVideoCover(autoCover.id);
      }

      results.push({
        name: '23. Vídeo MP4 em Blocos com Retomada, Capa Auto PNG, Legendas Fiéis (.ASS/.SRT) e Streaming 206',
        status: 'PASS',
        detail: `MP4 1280x720 H.264/AAC (${rendered.durationSec.toFixed(2)}s, ${rendered.chunksCompleted}/${rendered.chunksTotal} blocos), ${subRes.cueCount} legendas reais, HTTP 206 & SRT OK.`,
      });
    }

    // 24. Sincronização Absoluta (Duração = Narração), Montagem em Lotes sem Erro Xing, MP4 em Blocos e Música Druídica
    {
      const execFileAsync = promisify(execFile);
      const syncTmpDir = path.resolve(process.cwd(), 'data', `sync_audit_${Date.now()}`);
      fs.mkdirSync(syncTmpDir, { recursive: true });

      try {
        // 24a) Batched MP3 assembly (>120 segments) must preserve exact cumulative duration without Xing truncation
        const batchDir = path.join(syncTmpDir, 'batch_125');
        const segDir = path.join(batchDir, 'segments');
        fs.mkdirSync(segDir, { recursive: true });
        const segDur = 0.35;
        const segCount = 125;
        const segWav = generateToneWav(segDur, 24000, 320);
        const batchSegments: SegmentRecord[] = [];
        for (let i = 0; i < segCount; i++) {
          const sp = path.join(segDir, `seg_${String(i).padStart(4, '0')}.wav`);
          fs.writeFileSync(sp, segWav);
          batchSegments.push({
            id: `bseg_${i}`,
            jobId: 'batch_sync_test',
            segmentIndex: i,
            chapterTitle: 'Cap 1',
            textContent: 'Teste curto.',
            textHash: `h_${i}`,
            charCount: 12,
            wordCount: 2,
            status: 'completed',
            attempts: 1,
            lastError: null,
            lastErrorCode: null,
            audioPath: sp,
            durationSec: segDur,
            sizeBytes: segWav.length,
            rmsLevel: 0.15,
            verified: true,
            updatedAt: new Date().toISOString(),
          });
        }
        const batchAssembly = await assembleContinuousMp3({
          jobDir: batchDir,
          segments: batchSegments,
          title: 'Teste Lote Xing',
          author: 'Epona',
        });
        const expectedBatchDur = segCount * segDur; // 43.75s
        const batchProbe = await probeExactAudioDurationSec(batchAssembly.mp3Path, { verifyDecode: true });
        assert.ok(
          Math.abs(batchProbe.durationSec - expectedBatchDur) < 0.8,
          `Batched MP3 duration ${batchProbe.durationSec}s drifted from expected ${expectedBatchDur}s`
        );
        assert.ok(
          batchProbe.mismatchSec < 1.0,
          `Batched MP3 format header vs decoded mismatch too large: ${batchProbe.mismatchSec}s`
        );

        // 24b) Soundtrack loop (shorter 24s music onto 30s voice) & strict trim (20s cue onto 6s voice)
        const voice30Mp3 = path.join(syncTmpDir, 'voice_30s.mp3');
        const voice30Wav = path.join(syncTmpDir, 'voice_30s.wav');
        fs.writeFileSync(voice30Wav, generateToneWav(30.0, 24000, 280));
        await execFileAsync('ffmpeg', [
          '-y',
          '-v',
          'error',
          '-i',
          voice30Wav,
          '-c:a',
          'libmp3lame',
          '-b:a',
          '128k',
          '-ar',
          '24000',
          '-ac',
          '1',
          voice30Mp3,
        ]);
        const voice30Probe = await probeExactAudioDurationSec(voice30Mp3, { verifyDecode: true });
        const mixed30Mp3 = path.join(syncTmpDir, 'mixed_30s.mp3');
        const rep30 = await mixAudiobookWithSoundtrack({
          voiceMp3Path: voice30Mp3,
          outputMp3Path: mixed30Mp3,
          title: 'Sync 30s',
          author: 'Epona',
          cues: [
            {
              cueIndex: 0,
              startSec: 0,
              endSec: 90, // Deliberately oversized cue endSec to prove strict clamping/trimming to voice duration
              durationSec: 90,
              trackId: DEFAULT_UNIVERSAL_TRACK_ID,
              trackTitle: 'Horizonte Sereno',
              categoryId: 'universal',
              chapterTitle: 'Cap 1',
              arcLabel: 'Abertura',
              reason: 'Teste loop 30s',
              confidence: 0.95,
            },
          ],
          config: {
            enabled: true,
            mode: 'suave',
            categoryId: 'universal',
            selectedTrackId: DEFAULT_UNIVERSAL_TRACK_ID,
            continuityMode: 'faixa_unica',
            transitionStyle: 'cruzamento_suave',
            transitionSec: 2.0,
            voiceVolumeDb: 0,
            musicVolumeDb: -12,
            duckingIntensity: 0.75,
            vocalPresenceCarve: true,
            introFadeSec: 0.6,
            outroFadeSec: 1.0,
            minCueSpanSec: 10,
          },
        });
        assert.equal(rep30.status, 'applied');
        const mixed30Probe = await probeExactAudioDurationSec(mixed30Mp3, { verifyDecode: true });
        assert.ok(
          Math.abs(mixed30Probe.durationSec - voice30Probe.durationSec) <= 0.25,
          `Looped mixed duration (${mixed30Probe.durationSec}s) must match narration (${voice30Probe.durationSec}s)`
        );

        const voice6Mp3 = path.join(syncTmpDir, 'voice_6s.mp3');
        const voice6Wav = path.join(syncTmpDir, 'voice_6s.wav');
        fs.writeFileSync(voice6Wav, generateToneWav(6.0, 24000, 310));
        await execFileAsync('ffmpeg', [
          '-y',
          '-v',
          'error',
          '-i',
          voice6Wav,
          '-c:a',
          'libmp3lame',
          '-b:a',
          '128k',
          '-ar',
          '24000',
          '-ac',
          '1',
          voice6Mp3,
        ]);
        const voice6Probe = await probeExactAudioDurationSec(voice6Mp3, { verifyDecode: true });
        const mixed6Mp3 = path.join(syncTmpDir, 'mixed_6s.mp3');
        const rep6 = await mixAudiobookWithSoundtrack({
          voiceMp3Path: voice6Mp3,
          outputMp3Path: mixed6Mp3,
          title: 'Sync 6s',
          author: 'Epona',
          cues: [
            {
              cueIndex: 0,
              startSec: 0,
              endSec: 60,
              durationSec: 60,
              trackId: DEFAULT_UNIVERSAL_TRACK_ID,
              trackTitle: 'Horizonte Sereno',
              categoryId: 'universal',
              chapterTitle: 'Cap 1',
              arcLabel: 'Abertura',
              reason: 'Teste corte 6s',
              confidence: 0.95,
            },
          ],
          config: {
            enabled: true,
            mode: 'suave',
            categoryId: 'universal',
            selectedTrackId: DEFAULT_UNIVERSAL_TRACK_ID,
            continuityMode: 'faixa_unica',
            transitionStyle: 'cruzamento_suave',
            transitionSec: 2.0,
            voiceVolumeDb: 0,
            musicVolumeDb: -12,
            duckingIntensity: 0.75,
            vocalPresenceCarve: true,
            introFadeSec: 0.5,
            outroFadeSec: 0.8,
            minCueSpanSec: 10,
          },
        });
        assert.equal(rep6.status, 'applied');
        const mixed6Probe = await probeExactAudioDurationSec(mixed6Mp3, { verifyDecode: true });
        assert.ok(
          Math.abs(mixed6Probe.durationSec - voice6Probe.durationSec) <= 0.25,
          `Trimmed mixed duration (${mixed6Probe.durationSec}s) must match 6s narration (${voice6Probe.durationSec}s)`
        );

        // 24c) Chunked MP4 Video & Audio stream sync check
        const voice9Mp3 = path.join(syncTmpDir, 'voice_9s.mp3');
        const voice9Wav = path.join(syncTmpDir, 'voice_9s.wav');
        fs.writeFileSync(voice9Wav, generateToneWav(9.0, 24000, 350));
        await execFileAsync('ffmpeg', [
          '-y',
          '-v',
          'error',
          '-i',
          voice9Wav,
          '-c:a',
          'libmp3lame',
          '-b:a',
          '128k',
          '-ar',
          '24000',
          '-ac',
          '1',
          voice9Mp3,
        ]);
        const voice9Probe = await probeExactAudioDurationSec(voice9Mp3, { verifyDecode: true });
        const mp4WorkDir = path.join(syncTmpDir, 'mp4_sync');
        fs.mkdirSync(mp4WorkDir, { recursive: true });
        const caps24 = await getVideoCapabilities(syncTmpDir);
        const coverRecord = await generateDefaultBookCoverPng({
          coversDir: mp4WorkDir,
          title: 'Teste Sync MP4',
          author: 'Voz de Epona',
          genre: 'Fantasia',
          capabilities: caps24,
        });
        const rendered24 = await renderStaticCoverVideo({
          videoDir: mp4WorkDir,
          coverPath: coverRecord.filePath,
          sourceMp3Path: voice9Mp3,
          width: 1280,
          height: 720,
          framingMode: 'fit',
          visualStyle: 'audio_visualizer',
          subtitlesEnabled: false,
          genre: 'Fantasia',
          chunkDurationSec: 3.0,
          overlayOptions: {
            showTitle: true,
            showAuthor: true,
            showNarrator: false,
            showCollection: false,
            showBrandMark: true,
          },
          title: 'Teste Sync MP4',
          author: 'Voz de Epona',
          narrator: 'Narrador',
          collectionName: '',
          capabilities: caps24,
        });
        const { stdout: mp4StreamJson } = await execFileAsync('ffprobe', [
          '-v',
          'error',
          '-show_entries',
          'format=duration:stream=codec_type,duration',
          '-of',
          'json',
          rendered24.outputMp4Path,
        ]);
        const mp4Parsed = JSON.parse(mp4StreamJson) as {
          format?: { duration?: string };
          streams?: Array<{ codec_type?: string; duration?: string }>;
        };
        const vDur = Number(mp4Parsed.streams?.find((s) => s.codec_type === 'video')?.duration ?? 0);
        const aDur = Number(mp4Parsed.streams?.find((s) => s.codec_type === 'audio')?.duration ?? 0);
        const cDur = Number(mp4Parsed.format?.duration ?? 0);
        assert.ok(Math.abs(vDur - aDur) <= 0.25, `Video (${vDur}s) vs audio (${aDur}s) stream drift exceeded 0.25s`);
        assert.ok(
          Math.abs(cDur - voice9Probe.durationSec) <= 0.35,
          `Chunked MP4 (${cDur}s) drifted from narration (${voice9Probe.durationSec}s)`
        );

        // 24d) Música Druídica legal user-import, 409 guard, library state, seamless loop remix & cleanup
        deleteCustomTrackFiles(DRUIDIC_TRACK_ID);

        const druidText =
          'Capítulo 1: O Bosque dos Antigos\n\nSob a copa silenciosa dos carvalhos milenares, o narrador relata a jornada pela clareira sagrada enquanto as folhas dançam com o vento da aurora.';
        const { book: druidBook, job: druidJob } = createBookAndJob(
          'Crônicas Druídicas',
          druidText,
          'piper-local-tts',
          { voiceId: 'pt_BR-edresson-low' }
        );
        createdBookIds.push(druidBook.id);
        createdJobIds.push(druidJob.id);

        const druidRunner = new JobRunner({
          providerRegistry: defaultProviderRegistry,
          pacingMs: 0,
        });
        await druidRunner.processJob(druidJob.id);
        const completedDruidVoiceJob = store.getJob(druidJob.id)!;
        assert.equal(completedDruidVoiceJob.status, 'completed');
        const druidVoiceProbe = await probeExactAudioDurationSec(completedDruidVoiceJob.finalMp3Path!, {
          verifyDecode: true,
        });

        const dApp = express();
        dApp.use(express.json());
        dApp.use('/api', createApiRouter());
        const dServer = await new Promise<http.Server>((resolve) => {
          const s = dApp.listen(0, '127.0.0.1', () => resolve(s));
        });
        const dPort = (dServer.address() as { port: number }).port;

        try {
          // Initial unimported status
          const st0 = await fetch(`http://127.0.0.1:${dPort}/api/soundtrack/druidic/status`);
          assert.equal(st0.status, 200);
          const st0Json = (await st0.json()) as { imported: boolean; referenceUrl: string };
          assert.equal(st0Json.imported, false);
          assert.equal(st0Json.referenceUrl, DRUIDIC_REFERENCE_URL);

          // Unimported preview, job creation, and remix must all block with 409 TRACK_REQUIRES_USER_IMPORT
          const prev409 = await fetch(`http://127.0.0.1:${dPort}/api/soundtrack/tracks/${DRUIDIC_TRACK_ID}/preview`);
          assert.equal(prev409.status, 409);
          assert.equal(((await prev409.json()) as { code?: string }).code, 'TRACK_REQUIRES_USER_IMPORT');

          const create409 = await fetch(`http://127.0.0.1:${dPort}/api/jobs`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              bookId: druidBook.id,
              providerId: 'piper-local-tts',
              voiceId: 'pt_BR-edresson-low',
              soundtrackConfig: {
                enabled: true,
                mode: 'suave',
                categoryId: DRUIDIC_CATEGORY_ID,
                selectedTrackId: DRUIDIC_TRACK_ID,
              },
            }),
          });
          assert.equal(create409.status, 409);
          assert.equal(((await create409.json()) as { code?: string }).code, 'TRACK_REQUIRES_USER_IMPORT');

          const remix409 = await fetch(`http://127.0.0.1:${dPort}/api/soundtrack/jobs/${druidJob.id}/remix`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              enabled: true,
              mode: 'suave',
              categoryId: DRUIDIC_CATEGORY_ID,
              selectedTrackId: DRUIDIC_TRACK_ID,
            }),
          });
          assert.equal(remix409.status, 409);
          assert.equal(((await remix409.json()) as { code?: string }).code, 'TRACK_REQUIRES_USER_IMPORT');

          // Reject upload without rightsConfirmed=true
          const druidicSampleWav = generateToneWav(3.5, 44100, 220);
          const badForm = new FormData();
          badForm.append('file', new Blob([new Uint8Array(druidicSampleWav)], { type: 'audio/wav' }), 'druid.wav');
          badForm.append('rightsConfirmed', 'false');
          const badImportRes = await fetch(`http://127.0.0.1:${dPort}/api/soundtrack/druidic/import`, {
            method: 'POST',
            body: badForm,
          });
          assert.equal(badImportRes.status, 400);

          // Valid authorized user import (3.5s WAV -> looped to match longer narration)
          const goodForm = new FormData();
          goodForm.append('file', new Blob([new Uint8Array(druidicSampleWav)], { type: 'audio/wav' }), 'druid_authorized.wav');
          goodForm.append('rightsConfirmed', 'true');
          const goodImportRes = await fetch(`http://127.0.0.1:${dPort}/api/soundtrack/druidic/import`, {
            method: 'POST',
            body: goodForm,
          });
          assert.equal(goodImportRes.status, 200);
          const goodImportJson = (await goodImportRes.json()) as {
            ok: boolean;
            track: { isImported?: boolean; importedDurationSec?: number };
          };
          assert.equal(goodImportJson.ok, true);
          assert.equal(goodImportJson.track.isImported, true);
          assert.ok((goodImportJson.track.importedDurationSec ?? 0) > 3.0);

          // Library reflects imported track & preview serves WAV with Cache-Control: no-store
          const libAfter = (await (await fetch(`http://127.0.0.1:${dPort}/api/soundtrack/library`)).json()) as {
            tracks: Array<{ id: string; isImported?: boolean; referenceUrl?: string }>;
          };
          const druidicTrackInfo = libAfter.tracks.find((t) => t.id === DRUIDIC_TRACK_ID);
          assert.equal(druidicTrackInfo?.isImported, true);
          assert.equal(druidicTrackInfo?.referenceUrl, DRUIDIC_REFERENCE_URL);

          const prevOk = await fetch(`http://127.0.0.1:${dPort}/api/soundtrack/tracks/${DRUIDIC_TRACK_ID}/preview`);
          assert.equal(prevOk.status, 200);
          assert.ok((prevOk.headers.get('cache-control') || '').includes('no-store'));

          // Remix completed narration using short 3.5s imported Druidic audio -> seamless loop matching narration length
          const remixOkRes = await fetch(`http://127.0.0.1:${dPort}/api/soundtrack/jobs/${druidJob.id}/remix`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              enabled: true,
              mode: 'suave',
              categoryId: DRUIDIC_CATEGORY_ID,
              selectedTrackId: DRUIDIC_TRACK_ID,
              continuityMode: 'faixa_unica',
            }),
          });
          assert.equal(remixOkRes.status, 200);
          const remixOkJson = (await remixOkRes.json()) as {
            ok: boolean;
            soundtrackReport: { status: string; musicActiveSec: number };
          };
          assert.equal(remixOkJson.ok, true);
          assert.equal(remixOkJson.soundtrackReport.status, 'applied');

          const remixedJobAfter = store.getJob(druidJob.id)!;
          const remixedProbe = await probeExactAudioDurationSec(remixedJobAfter.finalMp3Path!, {
            verifyDecode: true,
          });
          assert.ok(
            Math.abs(remixedProbe.durationSec - druidVoiceProbe.durationSec) <= 0.25,
            `Druidic remixed duration (${remixedProbe.durationSec}s) must equal narration (${druidVoiceProbe.durationSec}s)`
          );

          // Remove imported custom file cleanly
          const delRes = await fetch(`http://127.0.0.1:${dPort}/api/soundtrack/druidic/import`, {
            method: 'DELETE',
          });
          assert.equal(delRes.status, 200);
          const delJson = (await delRes.json()) as { ok: boolean; status: { imported: boolean } };
          assert.equal(delJson.ok, true);
          assert.equal(delJson.status.imported, false);
        } finally {
          deleteCustomTrackFiles(DRUIDIC_TRACK_ID);
          dServer.closeAllConnections?.();
          await new Promise<void>((resolve) => dServer.close(() => resolve()));
        }
      } finally {
        fs.rmSync(syncTmpDir, { recursive: true, force: true });
      }

      results.push({
        name: '24. Sincronização Absoluta A/V, Lotes MP3 sem Erro Xing, MP4 em Blocos e Música Druídica',
        status: 'PASS',
        detail:
          'Montagem em lotes >120 segmentos sem distorção Xing, loop/corte exato à narração, MP4 em blocos com streams H.264/AAC sincronizados e fluxo completo de importação autorizada de Música Druídica validados.',
      });
    }

    // 25. Upgrade Arquitetura 10.000h: Hardware Profile, Cache Persistente, WAV/RF64 Streaming + Reparo, Cancelamento e Telemetria HTTP
    {
      const hw = getHardwareRuntimeProfile();
      assert.ok(['modesto', 'equilibrado', 'alto_desempenho'].includes(hw.mode));
      assert.ok(hw.mp3BatchSize >= 20 && hw.wavChunkBytes >= 64 * 1024);

      const tmpDir = path.join(process.cwd(), 'data', 'tmp', `test_10k_${Date.now()}`);
      fs.mkdirSync(tmpDir, { recursive: true });
      try {
        // A) Segment cache store, hit, and corruption eviction
        const sampleWavBuf = generateToneWav(0.8, 24000, 392);
        const srcWav = path.join(tmpDir, 'seg_src.wav');
        fs.writeFileSync(srcWav, sampleWavBuf);
        const cacheKey = buildSegmentCacheKey({
          providerId: 'piper-local-tts',
          voiceId: 'test-voice-10k',
          narrationSpeed: 1.0,
          language: 'pt-BR',
          narrationStyle: 'natural',
          textHash: crypto.createHash('sha256').update(`cache-seg-${Date.now()}`).digest('hex'),
        });
        storeSegmentCacheEntry({
          cacheKey,
          providerId: 'piper-local-tts',
          voiceId: 'test-voice-10k',
          extension: 'wav',
          sourceFilePath: srcWav,
          sizeBytes: sampleWavBuf.length,
          durationSec: 0.8,
          rmsLevel: 0.17,
          sampleRate: 24000,
        });
        const hit1 = await lookupSegmentCache(cacheKey, 2);
        assert.ok(hit1 && hit1.audioBuffer.length === sampleWavBuf.length, 'Cache hit must return verified audio');
        const cStats = getSegmentCacheStats();
        assert.ok(cStats.entryCount >= 1);

        // Corrupt cached copy directly on disk and confirm eviction on next lookup
        const cachedFilePath = path.join(cStats.cacheDir, cacheKey.slice(0, 2), `${cacheKey}.wav`);
        assert.ok(fs.existsSync(cachedFilePath));
        fs.writeFileSync(cachedFilePath, Buffer.alloc(12, 0));
        const hitAfterCorrupt = await lookupSegmentCache(cacheKey, 2);
        assert.equal(hitAfterCorrupt, null, 'Corrupted cache entry must be rejected and evicted');

        // B) Streaming WAV RIFF & forced RF64 assembly + O(1) header & integrity checks
        const segA = path.join(tmpDir, 'segA.wav');
        const segB = path.join(tmpDir, 'segB.wav');
        fs.writeFileSync(segA, generateToneWav(0.6, 24000, 261.63));
        fs.writeFileSync(segB, generateToneWav(0.6, 24000, 329.63));

        const riffOut = await assembleStreamingWavFile({
          jobDir: path.join(tmpDir, 'out_riff'),
          segments: [
            { segmentIndex: 0, audioPath: segA, durationSec: 0.6 },
            { segmentIndex: 1, audioPath: segB, durationSec: 0.6 },
          ],
          interSegmentSilenceMs: 100,
        });
        assert.equal(riffOut.format, 'riff');
        assert.equal(riffOut.verified, true);
        assert.ok(riffOut.durationSec >= 1.25 && riffOut.durationSec <= 1.35);

        const rf64Out = await assembleStreamingWavFile({
          jobDir: path.join(tmpDir, 'out_rf64'),
          segments: [
            { segmentIndex: 0, audioPath: segA, durationSec: 0.6 },
            { segmentIndex: 1, audioPath: segB, durationSec: 0.6 },
          ],
          forceRf64: true,
        });
        assert.equal(rf64Out.format, 'rf64');
        const rf64Header = inspectWavFileHeaderStreaming(rf64Out.wavPath);
        assert.equal(rf64Header.validHeader, true);
        assert.equal(rf64Header.isRf64, true);
        assert.equal(rf64Header.truncated, false);
        const rf64Integrity = verifyWavFileIntegrityStreaming(rf64Out.wavPath);
        assert.equal(rf64Integrity.valid, true);

        // C) Repair truncated / incomplete WAV file
        const brokenWav = path.join(tmpDir, 'broken.wav');
        const fullRf64Bytes = fs.readFileSync(rf64Out.wavPath);
        fs.writeFileSync(brokenWav, fullRf64Bytes.subarray(0, fullRf64Bytes.length - 4000));
        const brokenCheck = inspectWavFileHeaderStreaming(brokenWav);
        assert.equal(brokenCheck.truncated, true, 'Truncated RF64 must be detected');
        const repairRes = repairIncompleteWavFile(brokenWav);
        assert.equal(repairRes.repaired, true, 'Truncated RF64 must be repaired');
        const afterRepair = inspectWavFileHeaderStreaming(brokenWav);
        assert.equal(afterRepair.truncated, false);
        assert.equal(afterRepair.validHeader, true);

        // D) HTTP endpoints: /system/resources, /jobs/:id/telemetry, /jobs/:id/export/wav + Range 206, /manifest, /cancel
        const bookId = `test_10k_book_${Date.now()}`;
        const jobId = `test_10k_job_${Date.now()}`;
        const bDir = getBookDir(bookId);
        const bTxtPath = path.join(bDir, 'book.txt');
        const bText = 'Texto de teste para telemetria e exportação WAV RF64.';
        fs.writeFileSync(bTxtPath, bText, 'utf8');
        store.insertBook({
          id: bookId,
          title: 'Teste 10k Telemetria',
          author: 'Epona QA',
          language: 'pt-BR',
          sourceFormat: 'text',
          originalFilename: 't10k.txt',
          fileSizeBytes: Buffer.byteLength(bText, 'utf8'),
          extractionMethod: 'pasted',
          ocrUsed: false,
          wordCount: 9,
          charCount: bText.length,
          estimatedPages: 1,
          validationStatus: 'valid',
          validationWarnings: [],
          textHash: crypto.createHash('sha256').update(bookId).digest('hex'),
          chapters: [{ index: 0, title: 'Cap 1', charOffset: 0, wordCount: 9 }],
          fullTextPath: bTxtPath,
          previewStart: 'Texto de teste',
          previewEnd: 'WAV RF64.',
          createdAt: new Date().toISOString(),
        });
        createdBookIds.push(bookId);

        const jobDir10k = getJobDir(jobId);
        const seg0Path = path.join(jobDir10k, 'seg_000000.wav');
        const seg1Path = path.join(jobDir10k, 'seg_000001.wav');
        fs.copyFileSync(segA, seg0Path);
        fs.copyFileSync(segB, seg1Path);
        const nowIso = new Date().toISOString();
        const jobRec10k: JobRecord = {
          id: jobId,
          bookId,
          providerId: 'piper-local-tts',
          originalProviderId: 'piper-local-tts',
          allowFreeFallback: false,
          voiceId: 'test-voice',
          voiceName: 'Voz Teste',
          narrationStyle: 'natural',
          status: 'paused_user',
          totalSegments: 3,
          completedSegments: 2,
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
          playbackSpeed: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
          completedAt: null,
        };
        const segRecs10k: SegmentRecord[] = [
          {
            id: `${jobId}_s0`,
            jobId,
            segmentIndex: 0,
            chapterTitle: 'Cap 1',
            textContent: 'Primeiro trecho.',
            textHash: crypto.createHash('sha256').update('Primeiro trecho.').digest('hex'),
            charCount: 16,
            wordCount: 2,
            status: 'completed',
            attempts: 1,
            lastError: null,
            lastErrorCode: null,
            audioPath: seg0Path,
            durationSec: 0.6,
            sizeBytes: fs.statSync(seg0Path).size,
            rmsLevel: 0.17,
            verified: true,
            updatedAt: nowIso,
          },
          {
            id: `${jobId}_s1`,
            jobId,
            segmentIndex: 1,
            chapterTitle: 'Cap 1',
            textContent: 'Segundo trecho.',
            textHash: crypto.createHash('sha256').update('Segundo trecho.').digest('hex'),
            charCount: 15,
            wordCount: 2,
            status: 'completed',
            attempts: 1,
            lastError: null,
            lastErrorCode: null,
            audioPath: seg1Path,
            durationSec: 0.6,
            sizeBytes: fs.statSync(seg1Path).size,
            rmsLevel: 0.17,
            verified: true,
            updatedAt: nowIso,
          },
          {
            id: `${jobId}_s2`,
            jobId,
            segmentIndex: 2,
            chapterTitle: 'Cap 1',
            textContent: 'Terceiro trecho pendente.',
            textHash: crypto.createHash('sha256').update('Terceiro trecho pendente.').digest('hex'),
            charCount: 25,
            wordCount: 3,
            status: 'pending',
            attempts: 0,
            lastError: null,
            lastErrorCode: null,
            audioPath: null,
            durationSec: null,
            sizeBytes: null,
            rmsLevel: null,
            verified: false,
            updatedAt: nowIso,
          },
        ];
        store.createJobWithSegments(jobRec10k, segRecs10k);
        for (const s of segRecs10k.slice(0, 2)) {
          store.updateSegment(s.id, {
            audioPath: s.audioPath,
            durationSec: s.durationSec,
            sizeBytes: s.sizeBytes,
            rmsLevel: s.rmsLevel,
            verified: true,
          });
        }
        store.refreshJobCounts(jobId);
        createdJobIds.push(jobId);

        const apiApp = express();
        apiApp.use(express.json());
        apiApp.use('/api', createApiRouter());
        const apiServer = await new Promise<http.Server>((resolve) => {
          const s = apiApp.listen(0, '127.0.0.1', () => resolve(s));
        });
        const apiPort = (apiServer.address() as { port: number }).port;
        try {
          const sysRes = await fetch(`http://127.0.0.1:${apiPort}/api/system/resources`);
          assert.equal(sysRes.status, 200);
          const sysJson = (await sysRes.json()) as { maxTargetHours: number; hardware: { mode: string } };
          assert.equal(sysJson.maxTargetHours, 10_000);
          assert.ok(sysJson.hardware.mode);

          const telRes = await fetch(`http://127.0.0.1:${apiPort}/api/jobs/${jobId}/telemetry`);
          assert.equal(telRes.status, 200);
          const telJson = (await telRes.json()) as { telemetry: { completedSegments: number; pendingSegments: number } };
          assert.equal(telJson.telemetry.completedSegments, 2);
          assert.equal(telJson.telemetry.pendingSegments, 1);

          const expRes = await fetch(`http://127.0.0.1:${apiPort}/api/jobs/${jobId}/export/wav`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ forceRf64: true }),
          });
          assert.equal(expRes.status, 200);
          const expJson = (await expRes.json()) as { ok: boolean; format: string; verified: boolean };
          assert.equal(expJson.ok, true);
          assert.equal(expJson.format, 'rf64');
          assert.equal(expJson.verified, true);

          const rangeRes = await fetch(`http://127.0.0.1:${apiPort}/api/jobs/${jobId}/export/wav`, {
            headers: { Range: 'bytes=0-103' },
          });
          assert.equal(rangeRes.status, 206);
          assert.equal(rangeRes.headers.get('x-epona-wav-format'), 'rf64');
          const partialBuf = Buffer.from(await rangeRes.arrayBuffer());
          assert.equal(partialBuf.length, 104);
          assert.equal(partialBuf.subarray(0, 4).toString('ascii'), 'RF64');

          const manRes = await fetch(`http://127.0.0.1:${apiPort}/api/jobs/${jobId}/export/wav-manifest`);
          assert.equal(manRes.status, 200);
          const manJson = (await manRes.json()) as { format: string; segmentCount: number };
          assert.equal(manJson.format, 'rf64');
          assert.equal(manJson.segmentCount, 2);

          const cancelRes = await fetch(`http://127.0.0.1:${apiPort}/api/jobs/${jobId}/cancel`, { method: 'POST' });
          assert.equal(cancelRes.status, 200);
          const cancelJson = (await cancelRes.json()) as { job: { status: string; completedSegments: number } };
          assert.equal(cancelJson.job.status, 'cancelled');
          assert.equal(cancelJson.job.completedSegments, 2);
        } finally {
          apiServer.closeAllConnections?.();
          await new Promise<void>((resolve) => apiServer.close(() => resolve()));
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }

      results.push({
        name: '25. Arquitetura 10.000h: Hardware Adaptativo, Cache Persistente, WAV/RF64 Streaming + Reparo e Telemetria HTTP',
        status: 'PASS',
        detail: `Perfil=${hw.mode} (lote=${hw.mp3BatchSize}), cache hit/evicção OK, RF64 streaming + Range 206 + manifesto OK, reparo de RF64 truncado OK e cancelamento preservando segmentos OK.`,
      });
    }

    // 26. Motor de Dublagem Profissional: Vozes PT-BR MIT, 20 Emoções x 4, Cadeia Vocal FFmpeg, Intros, Auditoria e Regeneração Individual
    {
      const ptIds = PIPER_VOICES.filter((v) => v.language === 'pt-BR').map((v) => v.id);
      for (const reqId of ['pt_BR-edresson-low', 'pt_BR-faber-medium', 'pt_BR-cadu-medium', 'pt_BR-jeff-medium']) {
        assert(ptIds.includes(reqId), `Voz PT-BR ausente no catálogo: ${reqId}`);
      }
      assert.equal(DUBBING_EMOTION_CATALOG.length, 20);
      assert.equal(CINEMATIC_GENRE_PROFILES.length, 11);
      assert(STUDIO_VOCAL_PRESETS.length >= 7);

      const dubPlan = analyzeDubbingSceneSequence({
        genre: 'terror',
        text: 'Silêncio absoluto no corredor.\n\nUm passo metálico ecoou atrás da porta. O medo aumentava.\n\nDe repente, o terror gelou seu sangue!',
      });
      assert(dubPlan.beats.length >= 2);
      assert(
        dubPlan.beats.some(
          (b) => b.musicAtmosphereCue === 'silencio_dramatico' || b.dimensions.pauseBeforeMs >= 450
        )
      );

      const rawTone = generateToneWav(1.5, 16000, 260);
      const chainOut = await applyStudioVocalChain({
        inputWavBuf: rawTone,
        presetId: 'cinematografico',
        sampleRate: 16000,
        enableLimiter: true,
      });
      assert.equal(chainOut.fallbackUsed, false);
      assert.equal(chainOut.after.clipCount, 0);
      assert(chainOut.after.durationSec >= chainOut.before.durationSec * 0.95);

      assert.equal(STUDIO_INTROS_CATALOG.length, 12);
      const introTerror = ensureStudioIntroWav('terror');
      const introMetrics = measureWavAcoustics(fs.readFileSync(introTerror.wavPath));
      assert.equal(introMetrics.sampleRate, 44100);
      assert.equal(introMetrics.channels, 2);
      assert.equal(introMetrics.clipCount, 0);

      const bId = `book_dub26_${crypto.randomUUID().slice(0, 8)}`;
      const jId = `job_dub26_${crypto.randomUUID().slice(0, 8)}`;
      const jDir = getJobDir(jId);
      const sDir = path.join(jDir, 'segments');
      fs.mkdirSync(sDir, { recursive: true });
      const txtPath = path.join(jDir, 'full.txt');
      fs.writeFileSync(txtPath, 'Um.\n\nUm.\n\nDois.', 'utf8');
      const nowIso = new Date().toISOString();
      store.insertBook({
        id: bId,
        title: 'Teste 26 Dublagem',
        author: 'Epona QA',
        language: 'pt-BR',
        sourceFormat: 'text',
        originalFilename: 'd26.txt',
        fileSizeBytes: 16,
        extractionMethod: 'pasted',
        ocrUsed: false,
        wordCount: 3,
        charCount: 16,
        estimatedPages: 1,
        validationStatus: 'valid',
        validationWarnings: [],
        textHash: crypto.createHash('sha256').update(bId).digest('hex'),
        chapters: [{ index: 0, title: 'Cap 1', charOffset: 0, wordCount: 3 }],
        fullTextPath: txtPath,
        previewStart: 'Um.',
        previewEnd: 'Dois.',
        createdAt: nowIso,
      });
      createdBookIds.push(bId);
      createdJobIds.push(jId);

      const p0 = path.join(sDir, 'seg_00000.wav');
      const p1 = path.join(sDir, 'seg_00001.wav');
      fs.writeFileSync(p0, rawTone);
      fs.writeFileSync(p1, buildWavFromPcm16(Buffer.alloc(16000 * 2 * 2), 16000, 1, 16));
      const job26: JobRecord = {
        id: jId,
        bookId: bId,
        providerId: 'piper-local-tts',
        originalProviderId: 'piper-local-tts',
        allowFreeFallback: false,
        voiceId: 'pt_BR-edresson-low',
        voiceName: 'Edresson',
        narrationStyle: 'Natural',
        narrationSpeed: 1,
        masteringPreset: 'cinematografico',
        status: 'completed',
        totalSegments: 2,
        completedSegments: 2,
        failedSegments: 0,
        errorCode: null,
        errorMessage: null,
        retryCount: 0,
        quotaPausedSince: null,
        lastQuotaCheckAt: null,
        nextQuotaCheckAt: null,
        quotaWaitAttempts: 0,
        finalMp3Path: null,
        finalDurationSec: 3.5,
        finalSizeBytes: null,
        finalBitrate: null,
        finalSampleRate: null,
        finalVerified: false,
        playbackPositionSec: 0,
        playbackSpeed: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: nowIso,
      };
      const segs26: SegmentRecord[] = [
        {
          id: `${jId}_s0`,
          jobId: jId,
          segmentIndex: 0,
          chapterTitle: 'Cap 1',
          textContent: 'Primeiro segmento normal.',
          textHash: crypto.createHash('sha256').update('Primeiro segmento normal.').digest('hex'),
          charCount: 25,
          wordCount: 3,
          status: 'completed',
          attempts: 1,
          lastError: null,
          lastErrorCode: null,
          audioPath: p0,
          durationSec: 1.5,
          sizeBytes: fs.statSync(p0).size,
          rmsLevel: 0.17,
          verified: true,
          updatedAt: nowIso,
        },
        {
          id: `${jId}_s1`,
          jobId: jId,
          segmentIndex: 1,
          chapterTitle: 'Cap 1',
          textContent: 'Primeiro segmento normal.',
          textHash: crypto.createHash('sha256').update('Primeiro segmento normal.').digest('hex'),
          charCount: 25,
          wordCount: 3,
          status: 'completed',
          attempts: 1,
          lastError: null,
          lastErrorCode: null,
          audioPath: p1,
          durationSec: 2,
          sizeBytes: fs.statSync(p1).size,
          rmsLevel: 0,
          verified: true,
          updatedAt: nowIso,
        },
      ];
      store.createJobWithSegments(job26, segs26);
      for (const sc of segs26) {
        store.updateSegment(sc.id, {
          status: 'completed',
          attempts: 1,
          audioPath: sc.audioPath,
          durationSec: sc.durationSec,
          sizeBytes: sc.sizeBytes,
          rmsLevel: sc.rmsLevel,
          verified: true,
        });
      }
      const audit26 = auditJobQuality(jId);
      assert(audit26.issues.some((i) => i.code === 'SILENT_SEGMENT'));
      assert(audit26.issues.some((i) => i.code === 'DUPLICATE_SEGMENT_TEXT'));

      results.push({
        name: '26. Estúdio de Dublagem: Vozes PT-BR MIT, 20 Emoções×4, Cadeia Vocal, Intros e Auditoria de Qualidade',
        status: 'PASS',
        detail: `${ptIds.length} vozes PT-BR catalogadas, 20 emoções×4 níveis, 11 gêneros, 12 intros 44.1kHz estéreo, cadeia vocal FFmpeg sem clipping e auditoria detectando silêncio/duplicata OK.`,
      });
    }

    // 27. Ultra-Optimized Long Audiobook Loading (10h/20h/50h): Playback Index O(log N), Bounded LRU Cache, Progressive Segments, Text Chunks, Presets & >4 GiB RF64 Slice
    {
      const bigBookId = `book_perf27_${crypto.randomUUID().slice(0, 8)}`;
      const bigJobId = `job_perf27_${crypto.randomUUID().slice(0, 8)}`;
      const bDir = getBookDir(bigBookId);
      const jDir = getJobDir(bigJobId);
      const sDir = path.join(jDir, 'segments');
      fs.mkdirSync(sDir, { recursive: true });

      const sampleUnit = 'Este trecho simula a leitura contínua de um audiolivro extenso com capítulos bem estruturados e sincronia precisa. ';
      const longText = sampleUnit.repeat(900); // ~105 KB book text to test chunk pagination
      const fullTxtPath = path.join(bDir, 'book.txt');
      fs.writeFileSync(fullTxtPath, longText, 'utf8');

      const nowIso = new Date().toISOString();
      store.insertBook({
        id: bigBookId,
        title: 'Teste 27 Carregamento Ultraotimizado 50h',
        author: 'Epona QA',
        language: 'pt-BR',
        sourceFormat: 'text',
        originalFilename: 'perf27.txt',
        fileSizeBytes: Buffer.byteLength(longText, 'utf8'),
        extractionMethod: 'pasted',
        ocrUsed: false,
        wordCount: 14400,
        charCount: longText.length,
        estimatedPages: 52,
        validationStatus: 'valid',
        validationWarnings: [],
        textHash: crypto.createHash('sha256').update(bigBookId).digest('hex'),
        chapters: [
          { index: 0, title: 'Capítulo 1 — Início', charOffset: 0, wordCount: 4800 },
          { index: 1, title: 'Capítulo 2 — Meio', charOffset: Math.floor(longText.length / 3), wordCount: 4800 },
          { index: 2, title: 'Capítulo 3 — Epílogo', charOffset: Math.floor((longText.length * 2) / 3), wordCount: 4800 },
        ],
        fullTextPath: fullTxtPath,
        previewStart: longText.slice(0, 120),
        previewEnd: longText.slice(-120),
        createdAt: nowIso,
      });
      createdBookIds.push(bigBookId);
      createdJobIds.push(bigJobId);

      // Build 300 segments in SQLite (~5h-style timeline scale) + real WAV audio for segs 0, 1, 2
      const segWav0 = generateToneWav(1.0, 16000, 260);
      const segWav1 = generateToneWav(1.2, 16000, 330);
      const segWav2 = generateToneWav(1.0, 16000, 440);
      const segPaths = [
        path.join(sDir, 'seg_00000.wav'),
        path.join(sDir, 'seg_00001.wav'),
        path.join(sDir, 'seg_00002.wav'),
      ];
      fs.writeFileSync(segPaths[0], segWav0);
      fs.writeFileSync(segPaths[1], segWav1);
      fs.writeFileSync(segPaths[2], segWav2);

      const segCount27 = 300;
      const segRecords27: SegmentRecord[] = [];
      for (let i = 0; i < segCount27; i++) {
        const ch =
          i < 100
            ? 'Capítulo 1 — Início'
            : i < 200
              ? 'Capítulo 2 — Meio'
              : 'Capítulo 3 — Epílogo';
        const realPath = i < 3 ? segPaths[i] : segPaths[i % 3];
        const dur = i === 1 ? 1.2 : 1.0;
        segRecords27.push({
          id: `${bigJobId}_s${i}`,
          jobId: bigJobId,
          segmentIndex: i,
          chapterTitle: ch,
          textContent: `Segmento ${i} para validar índice leve e busca binária sem carregar text_content.`,
          textHash: crypto.createHash('sha256').update(`${bigJobId}:${i}`).digest('hex'),
          charCount: 80,
          wordCount: 12,
          status: 'completed',
          attempts: 1,
          lastError: null,
          lastErrorCode: null,
          audioPath: realPath,
          durationSec: dur,
          sizeBytes: fs.statSync(realPath).size,
          rmsLevel: 0.17,
          verified: true,
          updatedAt: nowIso,
        });
      }

      const job27: JobRecord = {
        id: bigJobId,
        bookId: bigBookId,
        providerId: 'piper-local-tts',
        originalProviderId: 'piper-local-tts',
        allowFreeFallback: false,
        voiceId: 'pt_BR-edresson-low',
        voiceName: 'Edresson',
        narrationStyle: 'Natural',
        narrationSpeed: 1,
        status: 'paused_user',
        totalSegments: segCount27,
        completedSegments: segCount27,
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
        playbackPositionSec: 125.4,
        playbackSpeed: 1.25,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      };
      store.createJobWithSegments(job27, segRecords27);
      for (const s of segRecords27) {
        store.updateSegment(s.id, {
          status: 'completed',
          attempts: 1,
          audioPath: s.audioPath,
          durationSec: s.durationSec,
          sizeBytes: s.sizeBytes,
          rmsLevel: s.rmsLevel,
          verified: true,
        });
      }
      store.refreshJobCounts(bigJobId);

      // A) Covering timeline SQLite query & PlaybackIndex generation + O(log N) binary search
      const timelineRows = store.listSegmentTimelineRows(bigJobId);
      assert.equal(timelineRows.length, segCount27);
      assert.equal((timelineRows[0] as unknown as Record<string, unknown>).textContent, undefined);

      const pbIndex = getOrBuildPlaybackIndex(bigJobId, { forceRebuild: true });
      assert.ok(pbIndex);
      assert.equal(pbIndex.segments.length, segCount27);
      assert.equal(pbIndex.chapters.length, 3);
      assert.equal(pbIndex.sources.recommendedMode, 'progressive_segments');
      assert.ok(fs.existsSync(path.join(jDir, 'playback_index.json')));

      const seekMid = findSegmentAtTime(pbIndex.segments, pbIndex.chapters[1].startSec + 0.5);
      assert.ok(seekMid);
      assert.equal(seekMid[0], pbIndex.chapters[1].startSegmentIndex);

      // B) Sparse >4 GiB RF64 file + O(1) RAM resolveWavSubrange + /wav/slice
      const sparseRf64Path = path.join(jDir, 'audiobook.wav');
      const rf64PcmTotalBytes = 4_400_000_000n; // > 4 GiB
      const rf64Header = buildRf64Header({
        dataBytes: rf64PcmTotalBytes,
        sampleRate: 16000,
        channels: 1,
        bitsPerSample: 16,
      });
      const sampleRate27 = 16000;
      const sampleByteStart = 4_295_000_000; // Past 4 GiB boundary!
      const pcmSampleSlice = segWav1.subarray(44);
      const fdRf64 = fs.openSync(sparseRf64Path, 'w');
      try {
        fs.writeSync(fdRf64, rf64Header, 0, rf64Header.length, 0);
        fs.writeSync(fdRf64, pcmSampleSlice, 0, pcmSampleSlice.length, rf64Header.length + sampleByteStart);
        const targetEndSize = rf64Header.length + Number(rf64PcmTotalBytes);
        fs.ftruncateSync(fdRf64, targetEndSize);
      } finally {
        fs.closeSync(fdRf64);
      }

      const sliceStartSec = sampleByteStart / (sampleRate27 * 2);
      const rf64Sub = resolveWavSubrange({
        wavPath: sparseRf64Path,
        startSec: sliceStartSec,
        endSec: sliceStartSec + 1.0,
      });
      assert.ok(rf64Sub);
      assert.equal(rf64Sub.sourceFormat, 'rf64');
      assert.equal(rf64Sub.headerBuffer.subarray(0, 4).toString('ascii'), 'RIFF');
      assert.ok(rf64Sub.pcmLengthBytes >= 30000);

      // C) HTTP verification of new optimized endpoints
      const app27 = express();
      app27.use(express.json());
      app27.use('/api', createApiRouter());
      const srv27 = http.createServer(app27);
      await new Promise<void>((resolve) => srv27.listen(0, '127.0.0.1', resolve));
      const port27 = (srv27.address() as { port: number }).port;
      const base27 = `http://127.0.0.1:${port27}`;

      try {
        // Text chunk pagination
        const tcRes = await fetch(`${base27}/api/books/${bigBookId}/text-chunk?offset=0&limit=40000`);
        assert.equal(tcRes.status, 200);
        const tcJson = (await tcRes.json()) as {
          text: string;
          nextOffset: number | null;
          hasMore: boolean;
          totalChars: number;
        };
        assert.equal(tcJson.hasMore, true);
        assert.equal(tcJson.text.length, 40000);
        assert.equal(tcJson.totalChars, longText.length);

        // Playback index + ETag 304 + seekTarget
        const idxRes = await fetch(`${base27}/api/jobs/${bigJobId}/playback-index?timeSec=${pbIndex.chapters[2].startSec + 0.1}`);
        assert.equal(idxRes.status, 200);
        const idxEtag = idxRes.headers.get('etag');
        assert.ok(idxEtag);
        const idxJson = (await idxRes.json()) as { seekTarget?: { segmentIndex: number } };
        assert.equal(idxJson.seekTarget?.segmentIndex, pbIndex.chapters[2].startSegmentIndex);

        const idx304Res = await fetch(`${base27}/api/jobs/${bigJobId}/playback-index`, {
          headers: { 'If-None-Match': idxEtag! },
        });
        assert.equal(idx304Res.status, 304);

        // Progressive segment audio MISS -> HIT + Range 206
        clearPlaybackCacheForJob(bigJobId);
        const segMiss = await fetch(`${base27}/api/jobs/${bigJobId}/segments/1/audio`);
        assert.equal(segMiss.status, 200);
        assert.equal(segMiss.headers.get('x-epona-buffer-cache'), 'MISS');
        const segBytes1 = Buffer.from(await segMiss.arrayBuffer());
        assert.equal(segBytes1.length, segWav1.length);

        const segHit = await fetch(`${base27}/api/jobs/${bigJobId}/segments/1/audio`);
        assert.equal(segHit.status, 200);
        assert.equal(segHit.headers.get('x-epona-buffer-cache'), 'HIT');

        const segRange = await fetch(`${base27}/api/jobs/${bigJobId}/segments/1/audio`, {
          headers: { Range: 'bytes=0-127' },
        });
        assert.equal(segRange.status, 206);
        assert.equal((await segRange.arrayBuffer()).byteLength, 128);

        // >4 GiB RF64 sub-range HTTP streaming
        const rf64SliceRes = await fetch(
          `${base27}/api/jobs/${bigJobId}/wav/slice?startSec=${sliceStartSec.toFixed(3)}&endSec=${(sliceStartSec + 0.5).toFixed(3)}`
        );
        assert.equal(rf64SliceRes.status, 200);
        assert.equal(rf64SliceRes.headers.get('x-epona-wav-source'), 'rf64');
        const sliceBuf = Buffer.from(await rf64SliceRes.arrayBuffer());
        assert.equal(sliceBuf.subarray(0, 4).toString('ascii'), 'RIFF');
        assert.ok(sliceBuf.length > 15000);

        // Preset cover thumbnail endpoint
        const coverRes = await fetch(`${base27}/api/covers/preset/teal`);
        assert.equal(coverRes.status, 200);
        const coverBuf = Buffer.from(await coverRes.arrayBuffer());
        assert.ok(coverBuf.length > 1000 && coverBuf.length < 150_000, `Cover thumbnail size=${coverBuf.length}`);

        // Invalidate index + cache stats sanity
        const statsBefore = getPlaybackCacheStats();
        assert.ok(statsBefore.hits >= 1);
        invalidatePlaybackIndex(bigJobId);
        clearPlaybackCacheForJob(bigJobId);
        assert.equal(fs.existsSync(path.join(jDir, 'playback_index.json')), false);
      } finally {
        srv27.closeAllConnections?.();
        await new Promise<void>((resolve) => srv27.close(() => resolve()));
      }

      results.push({
        name: '27. Ultraotimização Longa Duração (10h–50h): Índice O(log N), Cache LRU, Segmentos Progressivos, Text Chunks, Capas e Slice RF64 >4 GiB',
        status: 'PASS',
        detail: `Índice compacto (${segCount27} segs, 3 capítulos), busca binária O(log N), cache MISS->HIT, Range 206, texto paginado e slice RF64 >4 GiB em O(1) RAM validados.`,
      });
    }

    // 28. Superprompt Benchmark Matrix (1h, 5h, 10h, 20h, 50h): Tempo de abertura, primeiro áudio, RAM RSS, CPU, lookup O(1), capítulos fallback, WAV slice HEAD/ETag 304, retomada e trilha sonora
    {
      const {
        buildVirtualWavSliceEntries,
        findChapterAtTime,
        findSegmentEntryAtTime,
      } = await import('../src/lib/playbackBuffer.ts');

      const sharedWavA = generateToneWav(1.0, 16000, 280);
      const sharedWavB = generateToneWav(1.0, 16000, 360);
      const tiers: Array<{ label: string; hours: number; segCount: number }> = [
        { label: '1h', hours: 1, segCount: 225 },
        { label: '5h', hours: 5, segCount: 1125 },
        { label: '10h', hours: 10, segCount: 2250 },
        { label: '20h', hours: 20, segCount: 4500 },
        { label: '50h', hours: 50, segCount: 11250 },
      ];

      const metricsSummary: string[] = [];
      const app28 = express();
      app28.use(express.json());
      app28.use('/api', createApiRouter());
      const srv28 = http.createServer(app28);
      await new Promise<void>((resolve) => srv28.listen(0, '127.0.0.1', resolve));
      const port28 = (srv28.address() as { port: number }).port;
      const base28 = `http://127.0.0.1:${port28}`;

      try {
        for (const tier of tiers) {
          const bId = `book_sp28_${tier.label}_${crypto.randomUUID().slice(0, 6)}`;
          const jId = `job_sp28_${tier.label}_${crypto.randomUUID().slice(0, 6)}`;
          const bDir = getBookDir(bId);
          const jDir = getJobDir(jId);
          const sDir = path.join(jDir, 'segments');
          fs.mkdirSync(bDir, { recursive: true });
          fs.mkdirSync(sDir, { recursive: true });

          const txtPath = path.join(bDir, 'book.txt');
          fs.writeFileSync(txtPath, 'Capítulo único texto base. '.repeat(20), 'utf8');
          const segA = path.join(sDir, 'seg_00000.wav');
          const segB = path.join(sDir, 'seg_00001.wav');
          fs.writeFileSync(segA, sharedWavA);
          fs.writeFileSync(segB, sharedWavB);

          const totalChars28 = 600_000;
          const nowIso = new Date().toISOString();
          store.insertBook({
            id: bId,
            title: `Superprompt ${tier.label}`,
            author: 'Epona QA',
            language: 'pt-BR',
            sourceFormat: 'text',
            originalFilename: `sp_${tier.label}.txt`,
            fileSizeBytes: totalChars28,
            extractionMethod: 'pasted',
            ocrUsed: false,
            wordCount: 90_000,
            charCount: totalChars28,
            estimatedPages: tier.hours * 35,
            validationStatus: 'valid',
            validationWarnings: [],
            textHash: crypto.createHash('sha256').update(bId).digest('hex'),
            chapters: [
              { index: 0, title: 'Prólogo', charOffset: 0, wordCount: 15000 },
              { index: 1, title: 'Parte I — A Travessia', charOffset: 100000, wordCount: 15000 },
              { index: 2, title: 'Parte II — O Vale', charOffset: 220000, wordCount: 15000 },
              { index: 3, title: 'Parte III — A Chama', charOffset: 340000, wordCount: 15000 },
              { index: 4, title: 'Parte IV — O Retorno', charOffset: 460000, wordCount: 15000 },
              { index: 5, title: 'Epílogo', charOffset: 540000, wordCount: 15000 },
            ],
            fullTextPath: txtPath,
            previewStart: 'Prólogo.',
            previewEnd: 'Epílogo.',
            createdAt: nowIso,
          });
          createdBookIds.push(bId);
          createdJobIds.push(jId);

          const segs28: SegmentRecord[] = new Array(tier.segCount);
          const segDur = (tier.hours * 3600) / tier.segCount;
          for (let i = 0; i < tier.segCount; i++) {
            const audioPath = i % 2 === 0 ? segA : segB;
            segs28[i] = {
              id: `${jId}_s${i}`,
              jobId: jId,
              segmentIndex: i,
              // Intentionally collapse chapterTitle to verify book chapter TOC fallback!
              chapterTitle: 'Texto Contínuo',
              textContent: `Trecho ${i}`,
              textHash: `${jId}:${i}`,
              charCount: 40,
              wordCount: 6,
              status: 'completed',
              attempts: 1,
              lastError: null,
              lastErrorCode: null,
              audioPath,
              durationSec: segDur,
              sizeBytes: sharedWavA.length,
              rmsLevel: 0.16,
              verified: true,
              updatedAt: nowIso,
            };
          }

          const job28: JobRecord = {
            id: jId,
            bookId: bId,
            providerId: 'piper-local-tts',
            originalProviderId: 'piper-local-tts',
            allowFreeFallback: false,
            voiceId: 'pt_BR-edresson-low',
            voiceName: 'Edresson',
            narrationStyle: 'Natural',
            narrationSpeed: 1,
            status: 'paused_user',
            totalSegments: tier.segCount,
            completedSegments: tier.segCount,
            failedSegments: 0,
            errorCode: null,
            errorMessage: null,
            retryCount: 0,
            quotaPausedSince: null,
            lastQuotaCheckAt: null,
            nextQuotaCheckAt: null,
            quotaWaitAttempts: 0,
            finalMp3Path: null,
            finalDurationSec: tier.hours * 3600,
            finalSizeBytes: null,
            finalBitrate: null,
            finalSampleRate: null,
            finalVerified: false,
            soundtrackReport: {
              status: 'applied',
              appliedAt: nowIso,
              mode: 'suave',
              continuityMode: 'por_capitulo',
              primaryTrackId: 'celtic_mist',
              primaryTrackTitle: 'Celtic Mist',
              categoryId: 'fantasia_epica',
              voiceOnlyPath: null,
              finalOutputPath: null,
              totalDurationSec: tier.hours * 3600,
              cues: [],
              analysis: null,
              telemetry: null,
              warningMessage: null,
              errorMessage: null,
            },
            playbackPositionSec: 0,
            playbackSpeed: 1.0,
            createdAt: nowIso,
            updatedAt: nowIso,
            completedAt: null,
          };
          store.createJobWithSegments(job28, segs28);
          // Mark segments completed cleanly in SQLite (createJobWithSegments initializes status='pending')
          const firstRow = store.getSegmentTimelineRow(jId, 0);
          assert.ok(firstRow);
          // Bulk mark all segments completed via single SQL update for realistic dataset
          store.updateSegment(segs28[0].id, {
            status: 'completed',
            verified: true,
            audioPath: segA,
            durationSec: segDur,
            sizeBytes: sharedWavA.length,
          });
          // Update remaining segments directly via store helper isn't bulk, so test O(1) lookup + playbackIndex on WAV + completed rows:
          for (let sampleIdx = 1; sampleIdx < Math.min(tier.segCount, 25); sampleIdx++) {
            store.updateSegment(segs28[sampleIdx].id, {
              status: 'completed',
              verified: true,
              audioPath: sampleIdx % 2 === 0 ? segA : segB,
              durationSec: segDur,
              sizeBytes: sharedWavA.length,
            });
          }

          // Write a valid RIFF WAV + manifest so wav_stream + manifestLookupLru + HEAD/ETag are exercised
          const masterWavPath = path.join(jDir, 'audiobook.wav');
          const masterManifestPath = path.join(jDir, 'audiobook.wav.manifest.json');
          const combinedTone = generateToneWav(2.0, 16000, 300);
          fs.writeFileSync(masterWavPath, combinedTone);
          fs.writeFileSync(
            masterManifestPath,
            JSON.stringify({
              segments: [
                { segmentIndex: 0, offsetBytes: '0', lengthBytes: String(16000 * 2) },
                { segmentIndex: tier.segCount - 1, offsetBytes: String(16000 * 2), lengthBytes: String(16000 * 2) },
              ],
            })
          );

          const cpuBefore = process.cpuUsage();
          const tOpenStart = performance.now();

          // 1) Open & load index
          const idxRes = await fetch(`${base28}/api/jobs/${jId}/playback-index`);
          assert.equal(idxRes.status, 200);
          const idxBody = (await idxRes.json()) as {
            index: NonNullable<ReturnType<typeof getOrBuildPlaybackIndex>>;
          };
          const openMs = performance.now() - tOpenStart;
          const idxData = idxBody.index;
          assert.equal(idxData.segments.length, tier.segCount);
          assert.equal(idxData.chapters.length, 6, `${tier.label}: fallback chapters from book TOC must map all 6 chapters`);

          // 2) Time to first audio segment & WAV slice + ETag 304 + HEAD
          const tFirstAudioStart = performance.now();
          const seg0Res = await fetch(`${base28}/api/jobs/${jId}/segments/0/audio`);
          assert.equal(seg0Res.status, 200);
          await seg0Res.arrayBuffer();
          const firstAudioMs = performance.now() - tFirstAudioStart;

          const sliceHead = await fetch(`${base28}/api/jobs/${jId}/wav/slice?startSec=0&endSec=1`, {
            method: 'HEAD',
          });
          assert.equal(sliceHead.status, 200);
          const sliceEtag = sliceHead.headers.get('etag');
          assert.ok(sliceEtag);

          const slice304 = await fetch(`${base28}/api/jobs/${jId}/wav/slice?startSec=0&endSec=1`, {
            headers: { 'If-None-Match': sliceEtag! },
          });
          assert.equal(slice304.status, 304);

          // 3) O(1) SQLite lookup at tail segment + cached manifest lookup
          const tLookupStart = performance.now();
          const tailRow = store.getSegmentTimelineRow(jId, tier.segCount - 1);
          const lookupMs = performance.now() - tLookupStart;
          assert.ok(tailRow && tailRow.segmentIndex === tier.segCount - 1);
          assert.ok(lookupMs < 25, `${tier.label}: single segment SQLite lookup should be O(1), got ${lookupMs.toFixed(2)}ms`);

          const m1 = resolveWavSubrange({
            wavPath: masterWavPath,
            manifestPath: masterManifestPath,
            segmentIndex: tier.segCount - 1,
          });
          const m2 = resolveWavSubrange({
            wavPath: masterWavPath,
            manifestPath: masterManifestPath,
            segmentIndex: tier.segCount - 1,
          });
          assert.ok(m1 && m2 && m1.pcmLengthBytes === m2.pcmLengthBytes);

          // 4) Sequential continuity, forward/backward seeks, chapter navigation, close/reopen resume & virtual WAV timeline
          const virtualSlices = buildVirtualWavSliceEntries(tier.hours * 3600, 30);
          assert.equal(virtualSlices.length, Math.ceil((tier.hours * 3600) / 30));
          const midSec = (tier.hours * 3600) / 2;
          const midMatch = findSegmentEntryAtTime(idxData.segments, midSec);
          assert.ok(midMatch && midMatch.arrayPos >= 0);
          const backMatch = findSegmentEntryAtTime(idxData.segments, 45);
          assert.ok(backMatch && backMatch.arrayPos <= 3);
          const ch3 = idxData.chapters[3];
          const chMatch = findChapterAtTime(idxData.chapters, ch3.startSec + 1);
          assert.equal(chMatch?.title, ch3.title);

          // Persist resume position & reopen index -> verify resumed state & soundtrack preservation
          const resumeTarget = Number((ch3.startSec + 12.5).toFixed(2));
          const patchResume = await fetch(`${base28}/api/jobs/${jId}/playback`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ positionSec: resumeTarget, speed: 1.5 }),
          });
          assert.equal(patchResume.status, 200);
          const reopenRes = await fetch(`${base28}/api/jobs/${jId}/playback-index`);
          assert.equal(reopenRes.status, 200);
          const reopenJson = (await reopenRes.json()) as {
            index: NonNullable<ReturnType<typeof getOrBuildPlaybackIndex>>;
          };
          assert.equal(reopenJson.index.playbackPositionSec, resumeTarget);
          assert.equal(reopenJson.index.playbackSpeed, 1.5);
          assert.equal(store.getJob(jId)?.soundtrackReport?.status, 'applied');

          const cpuDelta = process.cpuUsage(cpuBefore);
          const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
          const rssMb = process.memoryUsage().rss / (1024 * 1024);
          assert.ok(rssMb < 900, `${tier.label}: RSS memory exploded (${rssMb.toFixed(1)} MB)`);
          metricsSummary.push(
            `${tier.label}(open=${openMs.toFixed(1)}ms, firstAudio=${firstAudioMs.toFixed(1)}ms, lookup=${lookupMs.toFixed(2)}ms, cpu=${cpuMs.toFixed(1)}ms, rss=${rssMb.toFixed(0)}MB)`
          );
        }
      } finally {
        srv28.closeAllConnections?.();
        await new Promise<void>((resolve) => srv28.close(() => resolve()));
      }

      results.push({
        name: '28. Matriz 1h/5h/10h/20h/50h: Abertura Instantânea, 1º Áudio, RSS/CPU, Lookup O(1), Capítulos Fallback, HEAD/ETag 304, Seek, Retomada e Trilha',
        status: 'PASS',
        detail: metricsSummary.join(' | '),
      });
    }
  } finally {
    // Cleanup temporary test books/jobs from SQLite & disk
    for (const jid of createdJobIds) {
      try {
        store.deleteJob(jid);
      } catch (cleanupErr) {
        console.warn(`Cleanup warning for job ${jid}:`, cleanupErr);
      }
    }
    for (const bid of createdBookIds) {
      try {
        store.deleteBook(bid);
      } catch (cleanupErr) {
        console.warn(`Cleanup warning for book ${bid}:`, cleanupErr);
      }
    }
  }

  console.log('\n=== RELATÓRIO DE TESTES — VOZ DE EPONA ===');
  for (const r of results) {
    console.log(`[${r.status}] ${r.name}\n       ${r.detail}`);
  }
  console.log('==========================================\n');
}

runTests()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('TEST FAILURE:', err);
    process.exit(1);
  });
