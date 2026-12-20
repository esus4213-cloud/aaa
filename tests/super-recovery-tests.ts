import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { buildWavFromPcm16 } from '../server/audio/audioValidator.ts';
import { store } from '../server/db.ts';
import { collectStructuredDiagnostics } from '../server/diagnostics/problemCatalog.ts';
import {
  getFfmpegDiagnostics,
  runFfmpeg,
  setFfmpegTestOverrideForTest,
} from '../server/media/ffmpegResolver.ts';
import { getMemoryTelemetrySnapshot } from '../server/memory/memoryMonitor.ts';
import {
  buildContiguousRanges,
  compareNaturalStrings,
  detectAudioFormatFromMagicBytes,
  formatStandardFragmentFilename,
  inspectWavHeaderFromChunk,
  parseFragmentFilename,
} from '../server/recovery/fragmentParser.ts';
import {
  assembleRecoveredFragments,
  attachBookToRecoveredProject,
  deleteRecoveredProjectRecord,
  organizeRecoveredProject,
  reconstructJobFromRecovery,
  repairWavHeaderToCopy,
  scanFolderForRecovery,
} from '../server/recovery/recoveryEngine.ts';
import type { BookRecord } from '../server/types.ts';

function makeTinyWavBuffer(durationSec = 0.2, freqHz = 440, sampleRate = 8000): Buffer {
  const numSamples = Math.max(800, Math.round(sampleRate * durationSec));
  const pcm = Buffer.alloc(numSamples * 2);
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 10000
    );
    pcm.writeInt16LE(sample, i * 2);
  }
  return buildWavFromPcm16(pcm, sampleRate, 1);
}

function makeTruncatedWavBuffer(): Buffer {
  const full = makeTinyWavBuffer(0.3, 330, 8000);
  // Claim full size in header, keep only half the bytes on disk
  return full.subarray(0, Math.floor(full.length * 0.45));
}

function makePlaceholderSizeWavBuffer(): Buffer {
  const full = Buffer.from(makeTinyWavBuffer(0.25, 520, 8000));
  full.writeUInt32LE(0, 40); // data chunk size left 0 by interrupted writer
  return full;
}

describe('Superatualização Integral — Parser, Memória, Diagnóstico e Testes A–L', () => {
  let tmpRoot = '';
  const createdProjectIds: string[] = [];
  const createdBookIds: string[] = [];
  const createdJobIds: string[] = [];
  let sampleMp3Path = '';
  let sampleWavBuf: Buffer;
  let ffmpegOk = false;

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'epona-super-rec-'));
    sampleWavBuf = makeTinyWavBuffer(0.2, 440, 8000);
    const diag = await getFfmpegDiagnostics(false);
    ffmpegOk = Boolean(diag.found && diag.compatible);

    if (ffmpegOk) {
      const seedWav = path.join(tmpRoot, '_seed.wav');
      sampleMp3Path = path.join(tmpRoot, '_seed.mp3');
      fs.writeFileSync(seedWav, makeTinyWavBuffer(0.25, 550, 16000));
      await runFfmpeg([
        '-y',
        '-i',
        seedWav,
        '-ar',
        '16000',
        '-ac',
        '1',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '64k',
        sampleMp3Path,
      ]);
      fs.unlinkSync(seedWav);
    }
  });

  after(() => {
    setFfmpegTestOverrideForTest(null);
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
    for (const pid of createdProjectIds) {
      try {
        deleteRecoveredProjectRecord(pid);
      } catch {
        // ignore
      }
      const ws = path.resolve(process.cwd(), 'data', 'recovery', pid);
      if (fs.existsSync(ws)) {
        fs.rmSync(ws, { recursive: true, force: true });
      }
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  function trackProject(id: string) {
    createdProjectIds.push(id);
  }

  function writeNumberedWavs(dir: string, count: number, skip?: Set<number>) {
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 1; i <= count; i++) {
      if (skip?.has(i)) continue;
      const name = formatStandardFragmentFilename(i, '.wav');
      fs.writeFileSync(path.join(dir, name), sampleWavBuf);
    }
  }

  it('Pure parser: magic bytes, natural sorting, range builder, WAV header check', () => {
    assert.equal(detectAudioFormatFromMagicBytes(sampleWavBuf), 'wav');
    assert.equal(detectAudioFormatFromMagicBytes(Buffer.from('fLaC\x00\x00\x00\x22')), 'flac');
    assert.equal(detectAudioFormatFromMagicBytes(Buffer.from('OggS\x00\x02\x00\x00')), 'ogg');
    assert.equal(detectAudioFormatFromMagicBytes(Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00')), 'mp3');
    assert.equal(detectAudioFormatFromMagicBytes(Buffer.from('NOT_AUDIO_DATA')), 'unknown');

    const sorted = ['10.wav', '2.wav', '1.wav', '100.wav', '20.wav'].sort(compareNaturalStrings);
    assert.deepEqual(sorted, ['1.wav', '2.wav', '10.wav', '20.wav', '100.wav']);

    assert.equal(parseFragmentFilename('1.wav').fragmentNumber, 1);
    assert.equal(parseFragmentFilename('10.wav').fragmentNumber, 10);
    assert.equal(parseFragmentFilename('fragmento_001.wav').fragmentNumber, 1);
    assert.equal(parseFragmentFilename('audio_100.wav').fragmentNumber, 100);
    assert.equal(parseFragmentFilename('parte_200.mp3').fragmentNumber, 200);
    assert.equal(parseFragmentFilename('segmento_300.wav').fragmentNumber, 300);

    const ranges = buildContiguousRanges([
      { number: 1, status: 'completo' },
      { number: 2, status: 'completo' },
      { number: 3, status: 'ausente' },
      { number: 4, status: 'corrompido' },
      { number: 5, status: 'completo' },
    ]);
    assert.equal(ranges[0].label, '1–2: completos');
    assert.equal(ranges[1].label, '3: ausente');
    assert.equal(ranges[2].label, '4: corrompido');
    assert.equal(ranges[3].label, '5: completo');

    const okWav = inspectWavHeaderFromChunk(sampleWavBuf, sampleWavBuf.length);
    assert.equal(okWav.valid, true);
    assert.equal(okWav.sampleRate, 8000);
    assert.equal(okWav.channels, 1);

    const trunc = makeTruncatedWavBuffer();
    const truncCheck = inspectWavHeaderFromChunk(trunc, trunc.length);
    assert.equal(truncCheck.valid, false);
    assert.equal(truncCheck.integrityState, 'truncated');
  });

  it('Test A: 100 valid fragments', async () => {
    const dir = path.join(tmpRoot, 'testA_100');
    writeNumberedWavs(dir, 100);
    const { audit, project } = await scanFolderForRecovery({ folderPath: dir, title: 'Teste A 100' });
    trackProject(project!.id);
    assert.equal(audit.foundCount, 100);
    assert.equal(audit.validCount, 100);
    assert.equal(audit.missingCount, 0);
    assert.equal(audit.corruptCount, 0);
    assert.equal(audit.ranges[0].label, '1–100: completos');
  });

  it('Test B: 200 valid fragments', async () => {
    const dir = path.join(tmpRoot, 'testB_200');
    writeNumberedWavs(dir, 200);
    const { audit, project } = await scanFolderForRecovery({ folderPath: dir, title: 'Teste B 200' });
    trackProject(project!.id);
    assert.equal(audit.foundCount, 200);
    assert.equal(audit.validCount, 200);
    assert.equal(audit.missingCount, 0);
    assert.equal(audit.ranges[0].label, '1–200: completos');
  });

  it('Test C: 300 valid fragments', async () => {
    const dir = path.join(tmpRoot, 'testC_300');
    writeNumberedWavs(dir, 300);
    const { audit, project } = await scanFolderForRecovery({ folderPath: dir, title: 'Teste C 300' });
    trackProject(project!.id);
    assert.equal(audit.foundCount, 300);
    assert.equal(audit.validCount, 300);
    assert.equal(audit.missingCount, 0);
    assert.equal(audit.ranges[0].label, '1–300: completos');
  });

  it('Test D: 300 with missing numbers reports exact gaps and ranges', async () => {
    const dir = path.join(tmpRoot, 'testD_300_missing');
    const skip = new Set([151, 152, 240]);
    writeNumberedWavs(dir, 300, skip);
    const { audit, project } = await scanFolderForRecovery({ folderPath: dir, title: 'Teste D Lacunas' });
    trackProject(project!.id);
    assert.equal(audit.validCount, 297);
    assert.equal(audit.missingCount, 3);
    assert.deepEqual(audit.missingNumbers, [151, 152, 240]);
    assert.ok(audit.ranges.some((r) => r.label === '1–150: completos'));
    assert.ok(audit.ranges.some((r) => r.label === '151–152: ausentes'));
    assert.ok(audit.ranges.some((r) => r.label === '240: ausente'));
    assert.ok(audit.ranges.some((r) => r.label === '241–300: completos'));
  });

  it('Test E: 300 with duplicates detects exact hashes without deleting originals', async () => {
    const dir = path.join(tmpRoot, 'testE_300_dups');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 1; i <= 300; i++) {
      // Vary pitch/freq slightly so each slot has a unique SHA-256 except intentional duplicates
      const buf = makeTinyWavBuffer(0.15, 220 + (i % 120) * 3, 8000);
      // Inject 1-byte marker in data tail? No, vary freq with full index via PCM byte tweak
      const uniqueBuf = Buffer.from(buf);
      uniqueBuf.writeInt16LE((i * 13) % 30000, uniqueBuf.length - 4);
      fs.writeFileSync(path.join(dir, formatStandardFragmentFilename(i, '.wav')), uniqueBuf);
    }
    const orig10 = fs.readFileSync(path.join(dir, formatStandardFragmentFilename(10, '.wav')));
    const dupPath = path.join(dir, 'copia_fragmento_000010.wav');
    fs.writeFileSync(dupPath, orig10);

    const { audit, project } = await scanFolderForRecovery({ folderPath: dir, title: 'Teste E Duplicados' });
    trackProject(project!.id);
    assert.equal(audit.foundCount, 301);
    assert.equal(audit.validCount, 300);
    assert.equal(audit.duplicateCount, 1);
    assert.ok(audit.duplicateGroups.length >= 1);
    // Original & duplicate copy MUST remain on disk!
    assert.equal(fs.existsSync(dupPath), true);
  });

  it('Test F: 300 with corrupt/empty/truncated WAVs isolates logically & repairs copy', async () => {
    const dir = path.join(tmpRoot, 'testF_300_corrupt');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 1; i <= 300; i++) {
      const name = formatStandardFragmentFilename(i, '.wav');
      if (i === 50) {
        fs.writeFileSync(path.join(dir, name), Buffer.alloc(0)); // empty
      } else if (i === 120) {
        fs.writeFileSync(path.join(dir, name), makeTruncatedWavBuffer()); // truncated
      } else if (i === 201) {
        fs.writeFileSync(path.join(dir, name), makePlaceholderSizeWavBuffer()); // bad header length
      } else {
        fs.writeFileSync(path.join(dir, name), sampleWavBuf);
      }
    }
    const { audit, project } = await scanFolderForRecovery({ folderPath: dir, title: 'Teste F Corrompidos' });
    trackProject(project!.id);
    assert.equal(audit.validCount, 297);
    assert.equal(audit.corruptCount + audit.incompleteCount, 3);
    assert.equal(audit.corruptDetails.length, 3);

    // Non-destructive repair creates a separate copy without touching original
    const repairDst = path.join(tmpRoot, 'repaired_201.wav');
    const rep = repairWavHeaderToCopy(
      path.join(dir, formatStandardFragmentFilename(201, '.wav')),
      repairDst
    );
    assert.equal(rep.ok, true);
    const repairedCheck = inspectWavHeaderFromChunk(
      fs.readFileSync(repairDst),
      fs.statSync(repairDst).size
    );
    assert.equal(repairedCheck.valid, true);
    // Original 201 still untouched
    assert.equal(fs.existsSync(path.join(dir, formatStandardFragmentFilename(201, '.wav'))), true);
  });

  it('Test G: recovery without manifest generates projeto.json & checkpoint safely', async () => {
    const dir = path.join(tmpRoot, 'testG_no_manifest');
    writeNumberedWavs(dir, 12);
    const { audit, project } = await scanFolderForRecovery({ folderPath: dir, title: 'Teste G Sem Manifesto' });
    trackProject(project!.id);
    assert.equal(audit.manifestFound, false);

    const org = organizeRecoveredProject(project!.id, { preferCopy: true });
    assert.equal(org.result.mode, 'copied_standard');
    assert.equal(org.result.copiedCount, 12);
    assert.equal(fs.existsSync(org.result.manifestPath), true);
    assert.equal(fs.existsSync(org.result.checkpointPath), true);
    const parsed = JSON.parse(fs.readFileSync(org.result.manifestPath, 'utf8'));
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.validFragmentsCount, 12);
  });

  it('Test H: legacy filenames & mixed formats (WAV + MP3) assemble progressively', async () => {
    const dir = path.join(tmpRoot, 'testH_legacy_mixed');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '1.wav'), makeTinyWavBuffer(0.2, 300, 8000));
    fs.writeFileSync(path.join(dir, '2.wav'), makeTinyWavBuffer(0.2, 350, 16000));
    fs.writeFileSync(path.join(dir, 'fragmento_003.wav'), makeTinyWavBuffer(0.2, 400, 8000));
    if (sampleMp3Path && fs.existsSync(sampleMp3Path)) {
      fs.copyFileSync(sampleMp3Path, path.join(dir, 'parte_4.mp3'));
    } else {
      fs.writeFileSync(path.join(dir, 'parte_4.wav'), makeTinyWavBuffer(0.2, 450, 8000));
    }
    fs.writeFileSync(path.join(dir, 'audio_10.wav'), makeTinyWavBuffer(0.2, 500, 8000));
    // Also place temp & non-audio files that must be ignored without deletion
    fs.writeFileSync(path.join(dir, 'temp_writing.wav.tmp'), Buffer.from('partial'));
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'anotações');

    const { audit, project } = await scanFolderForRecovery({ folderPath: dir, title: 'Teste H Legado Misto' });
    trackProject(project!.id);
    assert.equal(audit.validCount, 5);
    assert.equal(audit.ignoredTempCount, 1);
    assert.equal(audit.ignoredNonAudioCount, 1);
    // Natural numeric ordering: 1, 2, 3, 4, 10 (NOT 1, 10, 2, 3, 4)
    assert.deepEqual(
      audit.fragments.map((f) => f.fragmentNumber),
      [1, 2, 3, 4, 10]
    );
    assert.equal(fs.existsSync(path.join(dir, 'notes.txt')), true);

    if (ffmpegOk) {
      assert.equal(audit.mixedFormats, true);
      const assembled = await assembleRecoveredFragments(project!.id, { targetFormat: 'mp3' });
      assert.equal(assembled.result.status, 'assembled');
      assert.equal(assembled.result.normalizedMixedFormats, true);
      assert.ok(assembled.result.outputPath && fs.existsSync(assembled.result.outputPath));
      assert.ok(assembled.result.fileSizeBytes > 500);
    }
  });

  it('Test I: complete audio pauses cleanly when FFmpeg is missing and resumes to assemble', async () => {
    const dir = path.join(tmpRoot, 'testI_ffmpeg_missing');
    writeNumberedWavs(dir, 5);

    setFfmpegTestOverrideForTest({ mode: 'force_missing', reason: 'Simulação teste I' });
    const scanPaused = await scanFolderForRecovery({ folderPath: dir, title: 'Teste I FFmpeg' });
    trackProject(scanPaused.project!.id);
    assert.equal(scanPaused.audit.ffmpegAvailable, false);
    assert.equal(scanPaused.audit.recommendedAction, 'wait_ffmpeg');
    assert.equal(scanPaused.project!.status, 'waiting_assembly');

    const waitAsm = await assembleRecoveredFragments(scanPaused.project!.id);
    assert.equal(waitAsm.result.status, 'waiting_assembly');
    assert.equal(waitAsm.result.errorCode, 'FFMPEG_ENOENT');

    // Restore FFmpeg -> finishes assembly immediately without losing any fragment
    setFfmpegTestOverrideForTest(null);
    if (ffmpegOk) {
      const doneAsm = await assembleRecoveredFragments(scanPaused.project!.id, {
        targetFormat: 'mp3',
      });
      assert.equal(doneAsm.result.status, 'assembled');
      assert.equal(doneAsm.result.fragmentCountAssembled, 5);
      assert.equal(doneAsm.result.verified, true);
    }
  });

  it('Tests J & K: original document reconstruction preserves valid fragments BEFORE and AFTER gaps', async () => {
    const dir = path.join(tmpRoot, 'testJK_gaps_with_doc');
    // 1..15 valid, 16..20 MISSING, 21..30 VALID
    const skip = new Set([16, 17, 18, 19, 20]);
    writeNumberedWavs(dir, 30, skip);

    // Create a real BookRecord in SQLite + text file
    const bookId = `book_test_${Date.now()}`;
    const textPath = path.join(tmpRoot, `${bookId}.txt`);
    const lines = Array.from({ length: 30 }, (_, i) => `Parágrafo literário número ${i + 1} do audiolivro recuperado.`);
    const fullText = lines.join('\n\n');
    fs.writeFileSync(textPath, fullText, 'utf8');
    const book: BookRecord = {
      id: bookId,
      deviceId: null,
      title: 'Livro Teste JK',
      author: 'Autor Teste',
      language: 'pt-BR',
      sourceFormat: 'txt',
      originalFilename: 'livro_teste_jk.txt',
      fileSizeBytes: Buffer.byteLength(fullText),
      extractionMethod: 'native',
      ocrUsed: false,
      wordCount: fullText.split(/\s+/).length,
      charCount: fullText.length,
      estimatedPages: 1,
      validationStatus: 'valid',
      validationWarnings: [],
      textHash: crypto.createHash('sha256').update(fullText).digest('hex'),
      fullTextPath: textPath,
      chapters: [],
      previewStart: fullText.slice(0, 120),
      previewEnd: fullText.slice(-120),
      createdAt: new Date().toISOString(),
    };
    store.insertBook(book);
    createdBookIds.push(bookId);

    const { project } = await scanFolderForRecovery({ folderPath: dir, title: 'Teste JK' });
    trackProject(project!.id);

    const attached = attachBookToRecoveredProject(project!.id, bookId);
    assert.equal(attached.audit.canContinueWithOriginalDoc, true);
    assert.equal(attached.audit.recommendedAction, 'continue_gaps');

    const rebuilt = reconstructJobFromRecovery({ projectId: project!.id, bookId });
    createdJobIds.push(rebuilt.job.id);
    assert.equal(rebuilt.mappedValidCount, 25);
    assert.equal(rebuilt.pendingGapCount, 5);

    const segs = store.listSegments(rebuilt.job.id);
    assert.equal(segs.length, 30);
    // Segments 0..14 (fragments 1..15) must be completed
    for (let i = 0; i < 15; i++) {
      assert.equal(segs[i].status, 'completed');
    }
    // Segments 15..19 (fragments 16..20) must be pending
    for (let i = 15; i < 20; i++) {
      assert.equal(segs[i].status, 'pending');
    }
    // Trailing segments 20..29 (fragments 21..30) must STILL be completed & preserved!
    for (let i = 20; i < 30; i++) {
      assert.equal(segs[i].status, 'completed');
    }
  });

  it('Test L: low RAM & low disk adaptive profile + reference organization + structured diagnostics', async () => {
    const lowMem = getMemoryTelemetrySnapshot({
      simulatedFreeRamBytes: 180 * 1024 * 1024,
      simulatedTotalRamBytes: 4 * 1024 * 1024 * 1024,
    });
    assert.equal(lowMem.pressure, 'critical');
    assert.equal(lowMem.lowRamMode, true);
    assert.equal(lowMem.recommendedBatchSize, 4);
    assert.equal(lowMem.recommendedConcurrency, 1);

    const dir = path.join(tmpRoot, 'testL_low_disk');
    writeNumberedWavs(dir, 10);
    const { audit, project } = await scanFolderForRecovery({
      folderPath: dir,
      title: 'Teste L Baixo Espaço',
      simulatedFreeRamBytes: 180 * 1024 * 1024,
      simulatedFreeDiskBytes: 500 * 1024, // smaller than needed copy + buffer
    });
    trackProject(project!.id);
    assert.equal(audit.validCount, 10);

    const org = organizeRecoveredProject(project!.id, {
      preferCopy: true,
      simulatedFreeDiskBytes: 1024, // force low-disk fallback
    });
    assert.equal(org.result.mode, 'in_place_reference');
    assert.equal(org.result.copiedCount, 0);
    assert.equal(org.result.referencedCount, 10);

    const diag = await getFfmpegDiagnostics(false);
    const issues = collectStructuredDiagnostics({
      memory: lowMem,
      freeDiskBytes: 100 * 1024 * 1024,
      ffmpeg: { ...diag, found: false, lastError: 'FFmpeg ausente' },
      piperAvailable: false,
      audit,
    });
    assert.ok(issues.some((i) => i.category === 'ram_shortage'));
    assert.ok(issues.some((i) => i.category === 'disk_shortage'));
    assert.ok(issues.some((i) => i.category === 'ffmpeg_missing'));
    assert.ok(issues.some((i) => i.category === 'piper_unavailable'));
  });
});
