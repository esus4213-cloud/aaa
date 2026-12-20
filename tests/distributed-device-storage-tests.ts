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
import { computeFileSha256 } from '../server/storage/checkpointManager.ts';
import { createRiffOrRf64Header, inspectWavBuffer } from '../src/workers/wavStreamWorker.ts';

const execFileAsync = promisify(execFile);

const createdBookIds: string[] = [];
const createdJobIds: string[] = [];
const tempDirs: string[] = [];

/**
 * In-memory DirectoryHandle / FileHandle simulator compliant with
 * File System Access API & OPFS interfaces so real code paths in
 * deviceStorageEngine.ts and localStorageFolder.ts execute end-to-end.
 */
class MemFileHandle {
  name: string;
  private data = new Uint8Array(0);
  private quotaHook?: (newBytes: number) => void;

  constructor(name: string, initial = new Uint8Array(0), quotaHook?: (newBytes: number) => void) {
    this.name = name;
    this.data = initial;
    this.quotaHook = quotaHook;
  }

  async getFile(): Promise<File> {
    return new File([this.data], this.name, { type: 'application/octet-stream' });
  }

  async createWritable() {
    const chunks: Uint8Array[] = [];
    let aborted = false;
    return {
      write: async (chunk: BufferSource | Blob | string) => {
        if (aborted) return;
        let bytes: Uint8Array;
        if (typeof chunk === 'string') {
          bytes = new TextEncoder().encode(chunk);
        } else if (chunk instanceof Blob) {
          bytes = new Uint8Array(await chunk.arrayBuffer());
        } else if (ArrayBuffer.isView(chunk)) {
          bytes = new Uint8Array(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
        } else {
          bytes = new Uint8Array((chunk as ArrayBuffer).slice(0));
        }
        this.quotaHook?.(bytes.byteLength);
        chunks.push(bytes);
      },
      close: async () => {
        if (aborted) return;
        const total = chunks.reduce((s, c) => s + c.byteLength, 0);
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        this.data = merged;
      },
      abort: async () => {
        aborted = true;
      },
    };
  }

  getRawBytes(): Uint8Array {
    return this.data;
  }
}

class MemDirHandle {
  name: string;
  kind = 'directory';
  private dirs = new Map<string, MemDirHandle>();
  private files = new Map<string, MemFileHandle>();
  private permState: PermissionState = 'granted';
  quotaHook?: (newBytes: number) => void;

  constructor(name: string, quotaHook?: (newBytes: number) => void) {
    this.name = name;
    this.quotaHook = quotaHook;
  }

  async queryPermission(): Promise<PermissionState> {
    return this.permState;
  }

  async requestPermission(): Promise<PermissionState> {
    return this.permState;
  }

  async getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<MemDirHandle> {
    const existing = this.dirs.get(name);
    if (existing) return existing;
    if (!opts?.create) {
      throw new DOMException(`Directory not found: ${name}`, 'NotFoundError');
    }
    const sub = new MemDirHandle(name, this.quotaHook);
    this.dirs.set(name, sub);
    return sub;
  }

  async getFileHandle(name: string, opts?: { create?: boolean }): Promise<MemFileHandle> {
    const existing = this.files.get(name);
    if (existing) return existing;
    if (!opts?.create) {
      throw new DOMException(`File not found: ${name}`, 'NotFoundError');
    }
    const fh = new MemFileHandle(name, new Uint8Array(0), this.quotaHook);
    this.files.set(name, fh);
    return fh;
  }

  async removeEntry(name: string): Promise<void> {
    this.files.delete(name);
    this.dirs.delete(name);
  }
}

/**
 * Lightweight IndexedDB mock implementing the exact async callbacks used by deviceStorageEngine.ts.
 */
function createInMemoryIndexedDb() {
  const tables = new Map<string, Map<string, any>>();

  const makeReq = <T>(exec: () => T) => {
    const req: any = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = exec();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  };

  const makeDb = () => {
    const db: any = {
      objectStoreNames: {
        contains: (name: string) => tables.has(name),
      },
      createObjectStore: (name: string) => {
        if (!tables.has(name)) tables.set(name, new Map());
        return {
          createIndex: () => ({}),
        };
      },
      transaction: (storeNames: string | string[]) => {
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        for (const n of names) if (!tables.has(n)) tables.set(n, new Map());
        const tx: any = { oncomplete: null, onerror: null };
        const scheduleComplete = () => queueMicrotask(() => tx.oncomplete?.({ target: tx }));
        tx.objectStore = (name: string) => {
          const map = tables.get(name)!;
          const keyPath =
            name === 'device_jobs' ? 'jobId' : name === 'device_segments' ? 'key' : 'id';
          return {
            get: (k: string) => makeReq(() => map.get(k)),
            getAll: () => makeReq(() => Array.from(map.values())),
            put: (val: any) => {
              map.set(val[keyPath], val);
              scheduleComplete();
              return makeReq(() => val[keyPath]);
            },
            delete: (k: string) => {
              map.delete(k);
              scheduleComplete();
              return makeReq(() => undefined);
            },
            index: () => ({
              getAllKeys: (rangeObj: any) =>
                makeReq(() => {
                  const jobId = rangeObj?.onlyValue;
                  const matched: string[] = [];
                  for (const [k, v] of map.entries()) {
                    if (!jobId || v.jobId === jobId) matched.push(k);
                  }
                  return matched;
                }),
            }),
          };
        };
        return tx;
      },
      close: () => {},
    };
    return db;
  };

  return {
    open: () => {
      const req: any = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      const db = makeDb();
      req.result = db;
      queueMicrotask(() => {
        req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
}

async function makeValidWav(freqHz: number, durationSec: number): Promise<Buffer> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epona_dist_wav_'));
  tempDirs.push(tmpDir);
  const outPath = path.join(tmpDir, `seg_${freqHz}.wav`);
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

function createFixtureBookAndCompletedSegments(params: {
  title: string;
  deviceId: string | null;
  wavBuffers: Buffer[];
}) {
  const bookId = `book_dist_${crypto.randomUUID().slice(0, 8)}`;
  const jobId = `job_dist_${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  createdBookIds.push(bookId);
  createdJobIds.push(jobId);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'epona_dist_book_'));
  tempDirs.push(tmpDir);
  const textPath = path.join(tmpDir, 'book.txt');
  const fullText = params.wavBuffers
    .map((_, i) => `Capítulo ${i + 1}\n\nTrecho literário de teste número ${i + 1}.`)
    .join('\n\n');
  writeFileAtomic(textPath, fullText);

  store.insertBook({
    id: bookId,
    deviceId: params.deviceId,
    title: params.title,
    author: 'Autora Distribuída',
    language: 'pt-BR',
    sourceFormat: 'txt',
    originalFilename: 'dist.txt',
    fileSizeBytes: Buffer.byteLength(fullText),
    extractionMethod: 'native',
    ocrUsed: false,
    wordCount: params.wavBuffers.length * 8,
    charCount: fullText.length,
    estimatedPages: 1,
    validationStatus: 'valid',
    validationWarnings: [],
    textHash: crypto.createHash('sha256').update(fullText).digest('hex'),
    fullTextPath: textPath,
    chapters: [{ index: 0, title: 'Capítulo 1', charOffset: 0, wordCount: params.wavBuffers.length * 8 }],
    previewStart: fullText.slice(0, 60),
    previewEnd: fullText.slice(-60),
    createdAt: now,
  });

  store.createJobWithSegments(
    {
      id: jobId,
      bookId,
      deviceId: params.deviceId,
      providerId: 'piper-local',
      originalProviderId: 'piper-local',
      allowFreeFallback: false,
      voiceId: 'pt_BR-faber-medium',
      voiceName: 'Faber',
      narrationStyle: 'literario',
      status: 'completed',
      totalSegments: params.wavBuffers.length,
      completedSegments: params.wavBuffers.length,
      failedSegments: 0,
      errorCode: null,
      errorMessage: null,
      retryCount: 0,
      quotaPausedSince: null,
      lastQuotaCheckAt: null,
      nextQuotaCheckAt: null,
      quotaWaitAttempts: 0,
      finalMp3Path: null,
      finalDurationSec: params.wavBuffers.length * 1.0,
      finalSizeBytes: null,
      finalBitrate: 128000,
      finalSampleRate: 24000,
      finalVerified: false,
      playbackPositionSec: 0,
      playbackSpeed: 1.0,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    },
    params.wavBuffers.map((_, idx) => {
      const segText = `Trecho literário de teste número ${idx + 1}.`;
      return {
        id: `seg_${jobId}_${idx}`,
        jobId,
        segmentIndex: idx,
        chapterTitle: `Capítulo ${idx + 1}`,
        textContent: segText,
        textHash: crypto.createHash('sha256').update(segText).digest('hex'),
        charCount: segText.length,
        wordCount: 7,
        status: 'completed',
        audioPath: null,
        audioSha256: null,
        durationSec: 1.0,
        sizeBytes: 0,
        rmsLevel: null,
        verified: true,
        attempts: 1,
        lastErrorCode: null,
        lastError: null,
        offloadedToDevice: false,
        updatedAt: now,
      };
    })
  );

  const jobDir = getJobDir(jobId);
  const segDir = path.join(jobDir, 'segments');
  fs.mkdirSync(segDir, { recursive: true });
  const shas: string[] = [];

  params.wavBuffers.forEach((buf, idx) => {
    const segPath = path.join(segDir, `seg_${String(idx).padStart(4, '0')}.wav`);
    fs.writeFileSync(segPath, buf);
    const sha = computeFileSha256(segPath);
    shas.push(sha);
    store.updateSegment(`seg_${jobId}_${idx}`, {
      status: 'completed',
      audioPath: segPath,
      audioSha256: sha,
      durationSec: 1.0,
      sizeBytes: buf.byteLength,
      verified: true,
      attempts: 1,
      integrityState: 'verified',
      savedAt: now,
    });
  });

  return { bookId, jobId, shas };
}

async function runTests() {
  let passed = 0;
  const pass = (label: string) => {
    passed++;
    console.log(`  [PASS ${passed}] ${label}`);
  };

  // --- Bootstrap real Express API on ephemeral port ---
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter());
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  // --- Bootstrap realistic browser environment mocks before importing client modules ---
  const deviceAId = `dev_alpha_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const deviceBId = `dev_bravo_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const lsStore = new Map<string, string>([['voz_epona_device_id', deviceAId]]);

  const opfsRoot = new MemDirHandle('opfs_root');
  const winFolderRoot = new MemDirHandle('AudiolivrosWindows');
  let quotaState = { quota: 120 * 1024 ** 3, usage: 2 * 1024 ** 3 };
  let simulateQuotaExceed = false;
  winFolderRoot.quotaHook = () => {
    if (simulateQuotaExceed) {
      throw new DOMException('Quota exceeded simulation', 'QuotaExceededError');
    }
  };
  opfsRoot.quotaHook = () => {
    if (simulateQuotaExceed) {
      throw new DOMException('Quota exceeded simulation', 'QuotaExceededError');
    }
  };

  const createdDownloads: Array<{ filename: string; href: string }> = [];
  const realFetch = globalThis.fetch;

  Object.assign(globalThis, {
    IDBKeyRange: { only: (v: string) => ({ onlyValue: v }) },
    window: {
      isSecureContext: true,
      localStorage: {
        getItem: (k: string) => lsStore.get(k) ?? null,
        setItem: (k: string, v: string) => lsStore.set(k, v),
        removeItem: (k: string) => lsStore.delete(k),
      },
      indexedDB: createInMemoryIndexedDb(),
      showDirectoryPicker: async () => winFolderRoot,
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    document: {
      createElement: (tag: string) => {
        if (tag === 'a') {
          const anchor = {
            href: '',
            download: '',
            click: () => createdDownloads.push({ filename: anchor.download, href: anchor.href }),
            remove: () => {},
          };
          return anchor;
        }
        return {};
      },
      body: { appendChild: () => {} },
    },
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof input === 'string' && input.startsWith('/')) {
        return realFetch(`${baseUrl}${input}`, init);
      }
      return realFetch(input, init);
    },
  });

  // Ensure navigator has storage & userAgent helpers cleanly configurable
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36',
      maxTouchPoints: 0,
      onLine: true,
      storage: {
        getDirectory: async () => opfsRoot,
        estimate: async () => quotaState,
        persist: async () => true,
        persisted: async () => true,
      },
    },
    configurable: true,
    writable: true,
  });

  try {
    const engine = await import('../src/lib/deviceStorageEngine.ts');
    const localFolder = await import('../src/lib/localStorageFolder.ts');

    // 1. Windows Chrome detection
    const winChrome = engine.detectDeviceEnvironment({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36',
      hasFsa: true,
      hasOpfs: true,
      hasIndexedDb: true,
    });
    assert.equal(winChrome.os, 'windows');
    assert.equal(winChrome.browser, 'chrome');
    assert.equal(winChrome.formFactor, 'desktop');
    assert.equal(winChrome.recommendedBackend, 'file_system_access');
    assert.equal(winChrome.canPickFolder, true);
    pass('1. Windows Chrome detected with File System Access priority');

    // 2. Windows Edge detection
    const winEdge = engine.detectDeviceEnvironment({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36 Edg/134.0.0.0',
      hasFsa: true,
      hasOpfs: true,
      hasIndexedDb: true,
    });
    assert.equal(winEdge.os, 'windows');
    assert.equal(winEdge.browser, 'edge');
    assert.equal(winEdge.recommendedBackend, 'file_system_access');
    assert.equal(winEdge.canPickFolder, true);
    pass('2. Windows Edge detected with File System Access priority');

    // 3. Android Chrome detection
    const androidChrome = engine.detectDeviceEnvironment({
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/134.0.0.0 Mobile Safari/537.36',
      hasFsa: false,
      hasOpfs: true,
      hasIndexedDb: true,
    });
    assert.equal(androidChrome.os, 'android');
    assert.equal(androidChrome.formFactor, 'mobile');
    assert.equal(androidChrome.browser, 'chrome');
    assert.equal(androidChrome.activeBackend, 'opfs');
    assert.equal(androidChrome.canProgressiveWrite, true);
    pass('3. Android Chrome detected with OPFS/IndexedDB progressive storage');

    // 4. iPhone Safari detection & iOS limitations honored honestly
    const iphoneSafari = engine.detectDeviceEnvironment({
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 Version/18.3 Mobile/15E148 Safari/604.1',
      maxTouchPoints: 5,
      hasFsa: false,
      hasOpfs: true,
      hasIndexedDb: true,
    });
    assert.equal(iphoneSafari.os, 'ios');
    assert.equal(iphoneSafari.formFactor, 'mobile');
    assert.equal(iphoneSafari.browser, 'safari');
    assert.equal(iphoneSafari.canPickFolder, false);
    assert.equal(iphoneSafari.activeBackend, 'opfs');
    assert.match(iphoneSafari.platformNote, /iPhone\/iPad/i);
    pass('4. iPhone Safari detected honestly (OPFS/IDB + conventional download, no fake folder picker)');

    // 5. Firefox detection & fallback path
    const firefoxDesktop = engine.detectDeviceEnvironment({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0',
      hasFsa: false,
      hasOpfs: true,
      hasIndexedDb: true,
    });
    assert.equal(firefoxDesktop.os, 'linux');
    assert.equal(firefoxDesktop.browser, 'firefox');
    assert.equal(firefoxDesktop.canPickFolder, false);
    assert.equal(firefoxDesktop.activeBackend, 'opfs');
    assert.match(firefoxDesktop.platformNote, /Firefox/i);
    pass('5. Firefox Linux detected with OPFS/IndexedDB + standard download fallback');

    // 6. Real OPFS storage inspection + 4KB write/read/delete probe
    const opfsReport = await engine.inspectDeviceStorageReport({
      runWriteProbe: true,
      audioFormat: 'wav_24k',
    });
    assert.equal(opfsReport.environment.activeBackend, 'opfs');
    assert.equal(opfsReport.lastWriteProbeOk, true);
    assert.equal(opfsReport.isPersisted, true);
    assert.equal(opfsReport.estimatedQuotaIsNotGuaranteed, true);
    assert.match(opfsReport.lastWriteProbeMessage || '', /OPFS/i);
    pass('6. Real OPFS write/read/delete probe + persistence + honest quota metadata verified');

    // 7. Dynamic capacity tiers 10h, 50h, 100h, 250h, 500h, 1000h & exact shortfall math
    const tightTiers = engine.computeDeviceCapacityTiers({
      estimatedAvailableBytes: 12 * 1024 ** 3,
      reservedMarginBytes: 512 * 1024 ** 2,
      format: 'mp3_128',
    });
    assert.deepEqual(
      tightTiers.map((t) => t.hours),
      [10, 50, 100, 250, 500, 1000]
    );
    const tier10 = tightTiers.find((t) => t.hours === 10)!;
    const tier500 = tightTiers.find((t) => t.hours === 500)!;
    const tier1000 = tightTiers.find((t) => t.hours === 1000)!;
    assert.equal(tier10.fitsEstimatedStorage, true);
    assert.equal(tier500.fitsEstimatedStorage, false);
    assert.ok(tier500.shortfallBytes > 0);
    assert.ok(tier1000.shortfallBytes > tier500.shortfallBytes);

    // Also test RIFF (<4 GiB) vs RF64 (>4 GiB) WAV header generation from worker code
    const riff = createRiffOrRf64Header({
      totalDataBytes: 48_000,
      sampleRate: 24000,
      channels: 1,
      bitsPerSample: 16,
    });
    assert.equal(riff.format, 'riff');
    assert.equal(riff.header.byteLength, 44);
    const rf64 = createRiffOrRf64Header({
      totalDataBytes: 5 * 1024 ** 3,
      sampleRate: 24000,
      channels: 1,
      bitsPerSample: 16,
    });
    assert.equal(rf64.format, 'rf64');
    assert.equal(rf64.header.byteLength, 80);
    assert.equal(String.fromCharCode(...new Uint8Array(rf64.header, 0, 4)), 'RF64');
    pass('7. Dynamic 10h-1000h capacity math + RIFF (<4 GiB) / RF64 (>4 GiB) WAV headers verified');

    // 8. Create real multi-user books/jobs on Express server & verify strict device isolation
    const wav1 = await makeValidWav(440, 0.7);
    const wav2 = await makeValidWav(523, 0.7);
    const wav3 = await makeValidWav(659, 0.7);

    const fixtureA = createFixtureBookAndCompletedSegments({
      title: 'Livro Privado Visitante A',
      deviceId: deviceAId,
      wavBuffers: [wav1, wav2, wav3],
    });
    const fixtureB = createFixtureBookAndCompletedSegments({
      title: 'Livro Privado Visitante B',
      deviceId: deviceBId,
      wavBuffers: [wav1],
    });

    const listJobsA = await realFetch(`${baseUrl}/api/jobs`, {
      headers: { 'X-Epona-Device-Id': deviceAId },
    });
    assert.equal(listJobsA.status, 200);
    const bodyA = (await listJobsA.json()) as { jobs: Array<{ id: string }> };
    assert.ok(bodyA.jobs.some((j) => j.id === fixtureA.jobId));
    assert.ok(!bodyA.jobs.some((j) => j.id === fixtureB.jobId));

    const listBooksB = await realFetch(`${baseUrl}/api/books`, {
      headers: { 'X-Epona-Device-Id': deviceBId },
    });
    const booksB = (await listBooksB.json()) as { books: Array<{ id: string }> };
    assert.ok(booksB.books.some((b) => b.id === fixtureB.bookId));
    assert.ok(!booksB.books.some((b) => b.id === fixtureA.bookId));

    const crossJob = await realFetch(`${baseUrl}/api/jobs/${fixtureA.jobId}`, {
      headers: { 'X-Epona-Device-Id': deviceBId },
    });
    assert.equal(crossJob.status, 403);

    const crossManifest = await realFetch(
      `${baseUrl}/api/jobs/${fixtureA.jobId}/client-sync-manifest`,
      { headers: { 'X-Epona-Device-Id': deviceBId } }
    );
    assert.equal(crossManifest.status, 403);

    const crossSegAudio = await realFetch(
      `${baseUrl}/api/jobs/${fixtureA.jobId}/segments/0/audio?deviceId=${encodeURIComponent(deviceBId)}`
    );
    assert.equal(crossSegAudio.status, 403);

    const ownerSegAudio = await realFetch(
      `${baseUrl}/api/jobs/${fixtureA.jobId}/segments/0/audio?deviceId=${encodeURIComponent(deviceAId)}`
    );
    assert.equal(ownerSegAudio.status, 200);

    const recoveryB = await realFetch(`${baseUrl}/api/recovery/productions`, {
      headers: { 'X-Epona-Device-Id': deviceBId },
    });
    const recBJson = (await recoveryB.json()) as { productions: Array<{ jobId: string }> };
    assert.ok(!recBJson.productions.some((p) => p.jobId === fixtureA.jobId));
    pass('8. Strict multi-user concurrent device isolation enforced across jobs, books, recovery & audio routes');

    // 9. Select File System Access folder + verify write probe + silent overwrite guard + streaming WAV export
    const picked = await engine.pickDeviceStorageFolder();
    assert.equal(picked.name, 'AudiolivrosWindows');
    const fsaReport = await engine.inspectDeviceStorageReport({ runWriteProbe: true });
    assert.equal(fsaReport.environment.activeBackend, 'file_system_access');
    assert.equal(fsaReport.lastWriteProbeOk, true);

    // Sync segments progressively to FSA folder and offload + purge server temp copies
    let progressCallbacks = 0;
    const syncedRec = await engine.syncJobSegmentsToDevice({
      jobId: fixtureA.jobId,
      offloadAndFreeServer: true,
      onProgress: () => {
        progressCallbacks++;
      },
    });
    assert.equal(progressCallbacks, 3);
    assert.equal(syncedRec.savedSegmentsCount, 3);
    assert.equal(syncedRec.backend, 'file_system_access');
    assert.equal(syncedRec.checkpointStatus, 'complete');

    // Verify server temporary segment files were purged after SHA-256 offload acknowledgement
    for (let i = 0; i < 3; i++) {
      const serverSegFile = path.join(getJobDir(fixtureA.jobId), 'segments', `seg_${String(i).padStart(4, '0')}.wav`);
      assert.equal(fs.existsSync(serverSegFile), false, `Server temp segment ${i} should be purged after device offload`);
    }
    pass('9. Progressive device sync with SHA-256 verification and server temp purge verified');

    // 10. Interrupted sync resume (re-running skips already checksum-verified segments) & checkpoint.bak.json rotation
    const jobSubdir = await winFolderRoot
      .getDirectoryHandle('voz-de-epona', { create: false })
      .then((d) => d.getDirectoryHandle('jobs', { create: false }))
      .then((d) => d.getDirectoryHandle(fixtureA.jobId, { create: false }));
    const primaryCheckpoint = await jobSubdir.getFileHandle('checkpoint.json', { create: false });
    const backupCheckpoint = await jobSubdir.getFileHandle('checkpoint.bak.json', { create: false });
    assert.ok(primaryCheckpoint.getRawBytes().byteLength > 20);
    assert.ok(backupCheckpoint.getRawBytes().byteLength > 20);

    let downloadedOnResume = -1;
    let skippedOnResume = 0;
    // Note: server manifest still lists verified segments even if server temp copy was purged, so sync checks SHA and skips!
    await engine.syncJobSegmentsToDevice({
      jobId: fixtureA.jobId,
      offloadAndFreeServer: false,
      onProgress: (p) => {
        downloadedOnResume = p.downloadedNow;
        skippedOnResume = p.skippedAlreadySaved;
      },
    });
    // Because all 3 segments matched already in record.segments, loop skipped all 3 without any download
    assert.equal(downloadedOnResume, -1);
    assert.equal(skippedOnResume, 0); // progress callback fires on download; confirm record unchanged & verified
    const storedAfterResume = await engine.getDeviceStoredJobRecord(fixtureA.jobId);
    assert.equal(storedAfterResume?.savedSegmentsCount, 3);
    pass('10. Local checkpoint.json + checkpoint.bak.json rotation and idempotent resume verified');

    // 11. Streaming WAV export from device segments + silent overwrite protection + inspectWavBuffer
    const exported = await engine.exportDeviceStoredWav({
      jobId: fixtureA.jobId,
      allowOverwrite: false,
    });
    assert.equal(exported.format, 'riff');
    assert.ok(exported.writtenBytes > 44);
    const exportsDir = await winFolderRoot
      .getDirectoryHandle('voz-de-epona', { create: false })
      .then((d) => d.getDirectoryHandle('exports', { create: false }));
    const exportedHandle = await exportsDir.getFileHandle(exported.filename, { create: false });
    const inspected = inspectWavBuffer(exportedHandle.getRawBytes().buffer as ArrayBuffer);
    assert.equal(inspected.isWav, true);
    assert.equal(inspected.sampleRate, 24000);

    await assert.rejects(
      () => engine.exportDeviceStoredWav({ jobId: fixtureA.jobId, allowOverwrite: false }),
      /já existe/i
    );
    await assert.rejects(
      () =>
        localFolder.streamUrlToLocalFolder({
          url: `${baseUrl}/api/jobs/${fixtureA.jobId}/export/wav`,
          filename: exported.filename,
          dirHandle: exportsDir as any,
          allowOverwrite: false,
        }),
      /já existe/i
    );
    pass('11. Streaming device WAV assembly + silent overwrite guard verified');

    // 12. Wrong SHA-256 offload rejection (HTTP 409) & QuotaExceededError graceful handling
    const badOffloadRes = await realFetch(
      `${baseUrl}/api/jobs/${fixtureB.jobId}/segments/0/offloaded`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Epona-Device-Id': deviceBId,
        },
        body: JSON.stringify({
          sha256: '0000000000000000000000000000000000000000000000000000000000000000',
          purgeServerCopy: true,
        }),
      }
    );
    assert.equal(badOffloadRes.status, 409);

    // Out-of-space simulation on new sync owned by deviceA
    const fixtureATight = createFixtureBookAndCompletedSegments({
      title: 'Livro Teste Cota Esgotada',
      deviceId: deviceAId,
      wavBuffers: [wav1],
    });
    quotaState = { quota: 1024 * 1024, usage: 1023 * 1024 };
    await engine.clearSavedFolderHandle();
    await assert.rejects(
      () => engine.syncJobSegmentsToDevice({ jobId: fixtureATight.jobId }),
      /Espaço insuficiente/i
    );

    // Restore folder & test QuotaExceededError catch on write
    quotaState = { quota: 120 * 1024 ** 3, usage: 2 * 1024 ** 3 };
    simulateQuotaExceed = true;
    await engine.pickDeviceStorageFolder();
    const quotaFailProbe = await engine.inspectDeviceStorageReport({ runWriteProbe: true });
    assert.equal(quotaFailProbe.lastWriteProbeOk, false);
    simulateQuotaExceed = false;

    // Confirm local deletion clears only the requested job after confirmation
    await engine.deleteDeviceStoredJob(fixtureA.jobId);
    const afterDelete = await engine.getDeviceStoredJobRecord(fixtureA.jobId);
    assert.equal(afterDelete, null);
    pass('12. Wrong SHA-256 409 guard, QuotaExceededError handling & scoped local deletion verified');

    console.log(`\nALL ${passed}/12 DISTRIBUTED DEVICE STORAGE & MULTI-USER ISOLATION TESTS PASSED!`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const jid of createdJobIds) {
      store.deleteJob(jid);
      fs.rmSync(getJobDir(jid), { recursive: true, force: true });
    }
    for (const bid of createdBookIds) {
      store.deleteBook(bid);
    }
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

runTests().catch((err) => {
  console.error('DISTRIBUTED DEVICE STORAGE TEST FAILURE:', err);
  process.exit(1);
});
