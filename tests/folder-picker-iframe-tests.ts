import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import {
  FolderPickerRestrictedError,
  getFolderPickerEnvironment,
  getStandaloneAppUrl,
  importFromDirectoryHandle,
  isTopLevelWindow,
  loadRecoveryManifestsFromIndexedDb,
  sanitizeClientRelativePath,
  saveRecoveryManifestToIndexedDb,
  selectRecoveryFolder,
  selectWritableDirectory,
  storeRecoveryBatchInOpfs,
  type DirectoryHandleLike,
} from '../src/lib/folderPicker.ts';
import { createRecoveryApiRouter } from '../server/routes/recoveryApi.ts';
import { deleteRecoveredProjectRecord, getRecoveryUploadsDir } from '../server/recovery/recoveryEngine.ts';

function buildTinyValidWav(durationSec = 0.2, sampleRate = 8000): Buffer {
  const numSamples = Math.max(8, Math.floor(durationSec * sampleRate));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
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
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 6000);
    buf.writeInt16LE(val, 44 + i * 2);
  }
  return buf;
}

class FakeInputElement {
  type = '';
  multiple = false;
  value = '';
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  files: File[] = [];
  parentNode: { removeChild: (el: unknown) => void } | null = null;
  listeners = new Map<string, Array<() => void>>();
  clickCount = 0;
  onClickHook?: () => void;

  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
  addEventListener(ev: string, fn: () => void) {
    const arr = this.listeners.get(ev) || [];
    arr.push(fn);
    this.listeners.set(ev, arr);
  }
  removeEventListener(ev: string, fn: () => void) {
    const arr = (this.listeners.get(ev) || []).filter((x) => x !== fn);
    this.listeners.set(ev, arr);
  }
  emit(ev: string) {
    const arr = [...(this.listeners.get(ev) || [])];
    this.listeners.delete(ev);
    for (const fn of arr) fn();
  }
  click() {
    this.clickCount++;
    this.onClickHook?.();
  }
}

async function withMockGlobals(
  windowObj: Record<string, unknown>,
  documentObj: Record<string, unknown> | undefined,
  navigatorObj: Record<string, unknown> | undefined,
  fn: () => Promise<void> | void
) {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevNavigator = (globalThis as { navigator?: unknown }).navigator;
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  Object.defineProperty(globalThis, 'window', { value: windowObj, configurable: true, writable: true });
  if (documentObj !== undefined) {
    Object.defineProperty(globalThis, 'document', { value: documentObj, configurable: true, writable: true });
  }
  if (navigatorObj !== undefined) {
    Object.defineProperty(globalThis, 'navigator', { value: navigatorObj, configurable: true, writable: true });
  }

  try {
    await fn();
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true, writable: true });
    }
    if (prevDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true, writable: true });
    }
    if (navDesc) {
      Object.defineProperty(globalThis, 'navigator', navDesc);
    } else if (prevNavigator === undefined) {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
  }
}

function makeFileWithRel(name: string, relPath: string, bytes: Buffer): File {
  const f = new File([new Uint8Array(bytes)], name, { type: 'audio/wav' });
  Object.defineProperty(f, 'webkitRelativePath', { value: relPath, configurable: true });
  return f;
}

async function runTests() {
  let passed = 0;
  const test = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passed++;
    console.log(`PASS [${passed}]: ${name}`);
  };

  // 1. Top-level standalone Chrome
  await test('Top-level HTTPS Chrome detects nativePickerAvailable = true', async () => {
    const fakeSelf: Record<string, unknown> = {};
    fakeSelf.self = fakeSelf;
    fakeSelf.top = fakeSelf;
    fakeSelf.isSecureContext = true;
    fakeSelf.showDirectoryPicker = async () => {
      throw new Error('should not run');
    };
    await withMockGlobals(fakeSelf, undefined, undefined, () => {
      assert.equal(isTopLevelWindow(), true);
      const env = getFolderPickerEnvironment();
      assert.equal(env.inIframe, false);
      assert.equal(env.nativePickerAvailable, true);
      assert.equal(env.reason, 'ready');
    });
  });

  // 2. Same-origin iframe
  await test('Same-origin iframe (window.self !== window.top) disables native picker', async () => {
    const win = {
      self: {},
      top: {},
      isSecureContext: true,
      showDirectoryPicker: async () => {
        throw new Error('must never be called');
      },
    };
    await withMockGlobals(win, undefined, undefined, () => {
      assert.equal(isTopLevelWindow(), false);
      const env = getFolderPickerEnvironment();
      assert.equal(env.inIframe, true);
      assert.equal(env.nativePickerAvailable, false);
      assert.equal(env.reason, 'iframe');
    });
  });

  // 3. Cross-origin iframe (window.top throws SecurityError)
  await test('Cross-origin iframe (window.top getter throws) never calls showDirectoryPicker and triggers fallback synchronously', async () => {
    let nativePickerCalls = 0;
    const fakeInput = new FakeInputElement();
    fakeInput.onClickHook = () => {
      fakeInput.files = [
        makeFileWithRel('fragmento_000001.wav', 'Projeto_A/fragmentos/fragmento_000001.wav', buildTinyValidWav()),
        makeFileWithRel('projeto.json', 'Projeto_A/projeto.json', Buffer.from('{}')),
      ];
      // Simulate user selecting files in the picker
      queueMicrotask(() => fakeInput.emit('change'));
    };

    const win: Record<string, unknown> = {
      isSecureContext: true,
      showDirectoryPicker: async () => {
        nativePickerCalls++;
        throw new Error("Cross origin sub frames aren't allowed to show a file picker.");
      },
    };
    Object.defineProperty(win, 'self', { get: () => win });
    Object.defineProperty(win, 'top', {
      get: () => {
        const err = new Error('Blocked a frame with origin from accessing a cross-origin frame.');
        err.name = 'SecurityError';
        throw err;
      },
    });

    let fallbackReason = '';
    await withMockGlobals(win, {}, undefined, async () => {
      const promise = selectRecoveryFolder({
        inputElement: fakeInput as unknown as HTMLInputElement,
        onFallbackUsed: (r) => {
          fallbackReason = r;
        },
      });
      // MUST have triggered click synchronously before any await!
      assert.equal(fakeInput.clickCount, 1);
      assert.equal(nativePickerCalls, 0);
      assert.ok(fakeInput.attrs.has('webkitdirectory'));

      const result = await promise;
      assert.ok(result);
      assert.equal(result.mode, 'fallback_input');
      assert.equal(result.folderName, 'Projeto_A');
      assert.equal(result.entries.length, 2);
      assert.equal(result.entries[0].relativePath, 'Projeto_A/fragmentos/fragmento_000001.wav');
      assert.equal(result.entries[1].relativePath, 'Projeto_A/projeto.json');
      assert.ok(fallbackReason.length > 0);
      assert.equal(nativePickerCalls, 0);
    });
  });

  // 4. Insecure context
  await test('Insecure HTTP context falls back cleanly without native picker', async () => {
    const win: Record<string, unknown> = {
      isSecureContext: false,
      showDirectoryPicker: async () => {
        throw new Error('must not run');
      },
    };
    win.self = win;
    win.top = win;
    await withMockGlobals(win, undefined, undefined, () => {
      const env = getFolderPickerEnvironment();
      assert.equal(env.nativePickerAvailable, false);
      assert.equal(env.reason, 'insecure_context');
    });
  });

  // 5. Native picker in top-level Chrome + nested subdirectory traversal
  await test('Native picker in top-level Chrome traverses subdirectories via importFromDirectoryHandle', async () => {
    const wavBytes = buildTinyValidWav();
    const mockSubDir: DirectoryHandleLike = {
      name: 'fragmentos',
      getFileHandle: async () => {
        throw new Error('not needed');
      },
      values: async function* () {
        yield {
          kind: 'file',
          name: 'fragmento_000002.wav',
          getFile: async () => new File([new Uint8Array(wavBytes)], 'fragmento_000002.wav', { type: 'audio/wav' }),
        };
      },
    };
    const mockRootDir: DirectoryHandleLike = {
      name: 'MeuLivro',
      getFileHandle: async () => {
        throw new Error('not needed');
      },
      values: async function* () {
        yield {
          kind: 'file',
          name: 'projeto.json',
          getFile: async () => new File([Buffer.from('{"title":"X"}')], 'projeto.json', { type: 'application/json' }),
        };
        yield {
          kind: 'directory',
          name: 'fragmentos',
          values: mockSubDir.values,
        };
      },
    };

    const directRes = await importFromDirectoryHandle(mockRootDir);
    assert.equal(directRes.entries.length, 2);
    assert.equal(directRes.entries[0].relativePath, 'MeuLivro/projeto.json');
    assert.equal(directRes.entries[1].relativePath, 'MeuLivro/fragmentos/fragmento_000002.wav');

    const win: Record<string, unknown> = {
      isSecureContext: true,
      showDirectoryPicker: async () => mockRootDir,
    };
    win.self = win;
    win.top = win;
    await withMockGlobals(win, undefined, undefined, async () => {
      const res = await selectRecoveryFolder();
      assert.ok(res);
      assert.equal(res.mode, 'native_fsa');
      assert.equal(res.folderName, 'MeuLivro');
      assert.equal(res.entries.length, 2);
      assert.equal(res.directoryHandle, mockRootDir);
    });
  });

  // 6. SecurityError triggers fallback once without retrying showDirectoryPicker
  await test('SecurityError from showDirectoryPicker falls back via showFolderImportFallback without retrying', async () => {
    let calls = 0;
    const fakeInput = new FakeInputElement();
    fakeInput.onClickHook = () => {
      fakeInput.files = [makeFileWithRel('a.wav', 'Pasta/a.wav', buildTinyValidWav())];
      queueMicrotask(() => fakeInput.emit('change'));
    };
    const win: Record<string, unknown> = {
      isSecureContext: true,
      showDirectoryPicker: async () => {
        calls++;
        const err = new Error('Cross origin sub frames are blocked');
        err.name = 'SecurityError';
        throw err;
      },
    };
    win.self = win;
    win.top = win;
    await withMockGlobals(win, {}, undefined, async () => {
      const res = await selectRecoveryFolder({
        inputElement: fakeInput as unknown as HTMLInputElement,
      });
      assert.equal(calls, 1);
      assert.equal(fakeInput.clickCount, 1);
      assert.ok(res);
      assert.equal(res.mode, 'fallback_input');
      assert.equal(res.entries[0].relativePath, 'Pasta/a.wav');
    });
  });

  // 7. AbortError returns null quietly
  await test('AbortError from showDirectoryPicker returns null without fallback', async () => {
    const fakeInput = new FakeInputElement();
    const win: Record<string, unknown> = {
      isSecureContext: true,
      showDirectoryPicker: async () => {
        const err = new Error('User aborted');
        err.name = 'AbortError';
        throw err;
      },
    };
    win.self = win;
    win.top = win;
    await withMockGlobals(win, {}, undefined, async () => {
      const res = await selectRecoveryFolder({
        inputElement: fakeInput as unknown as HTMLInputElement,
      });
      assert.equal(res, null);
      assert.equal(fakeInput.clickCount, 0);
    });
  });

  // 8. selectWritableDirectory blocked cleanly in iframe
  await test('selectWritableDirectory throws IFRAME_RESTRICTED without calling showDirectoryPicker', async () => {
    let calls = 0;
    const win: Record<string, unknown> = {
      self: {},
      top: {},
      isSecureContext: true,
      showDirectoryPicker: async () => {
        calls++;
        throw new Error('must not be called');
      },
    };
    await withMockGlobals(win, undefined, undefined, async () => {
      await assert.rejects(
        () => selectWritableDirectory(),
        (err: unknown) =>
          err instanceof FolderPickerRestrictedError && err.code === 'IFRAME_RESTRICTED'
      );
      assert.equal(calls, 0);
    });
  });

  // 9. Path sanitization & URL validation
  await test('sanitizeClientRelativePath blocks traversal and getStandaloneAppUrl rejects invalid URLs', () => {
    assert.equal(
      sanitizeClientRelativePath('../../etc/passwd', 'fallback.wav'),
      'etc/passwd'
    );
    assert.equal(
      sanitizeClientRelativePath('C:\\Projeto\\fragmentos\\wav\\fragmento_000001.wav', 'f.wav'),
      'Projeto/fragmentos/wav/fragmento_000001.wav'
    );
    assert.equal(
      sanitizeClientRelativePath('..\\..\\evil\0name?.wav', 'f.wav'),
      'evilname_.wav'
    );
    assert.equal(
      getStandaloneAppUrl('https://ais-pre-example.run.app'),
      'https://ais-pre-example.run.app/'
    );
    assert.equal(getStandaloneAppUrl('javascript:alert(1)'), '/');
    assert.equal(getStandaloneAppUrl('MY_APP_URL'), '/');
  });

  // 10. OPFS storage helper
  await test('storeRecoveryBatchInOpfs persists nested subdirectories cleanly inside OPFS', async () => {
    const writtenPaths: string[] = [];
    const makeDir = (prefix: string): DirectoryHandleLike => ({
      name: prefix,
      getDirectoryHandle: async (name: string) => makeDir(`${prefix}/${name}`),
      getFileHandle: async (name: string) => ({
        createWritable: async () => ({
          write: async () => {},
          close: async () => {
            writtenPaths.push(`${prefix}/${name}`);
          },
        }),
      }),
    });
    const nav = {
      storage: {
        getDirectory: async () => makeDir('root'),
      },
    };
    await withMockGlobals({}, undefined, nav, async () => {
      const res = await storeRecoveryBatchInOpfs('proj_test_1', [
        {
          file: makeFileWithRel('fragmento_000001.wav', 'Livro/fragmentos/fragmento_000001.wav', buildTinyValidWav()),
          relativePath: 'Livro/fragmentos/fragmento_000001.wav',
        },
        {
          file: makeFileWithRel('projeto.json', 'Livro/projeto.json', Buffer.from('{}')),
          relativePath: 'Livro/projeto.json',
        },
      ]);
      assert.equal(res.supported, true);
      assert.equal(res.storedCount, 2);
      assert.deepEqual(writtenPaths, [
        'root/voz-de-epona-recovery/proj_test_1/Livro/fragmentos/fragmento_000001.wav',
        'root/voz-de-epona-recovery/proj_test_1/Livro/projeto.json',
      ]);
    });
  });

  // 11. IndexedDB manifest save & reload
  await test('saveRecoveryManifestToIndexedDb and loadRecoveryManifestsFromIndexedDb roundtrip cleanly', async () => {
    const memStore = new Map<string, unknown>();
    const fakeIdb = {
      open: () => {
        const req: Record<string, unknown> = {
          result: {
            objectStoreNames: { contains: () => true },
            transaction: () => {
              const tx: Record<string, unknown> = {
                objectStore: () => ({
                  put: (val: { projectId: string }) => {
                    memStore.set(val.projectId, val);
                    queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
                  },
                  getAll: () => {
                    const getReq: Record<string, unknown> = {};
                    queueMicrotask(() => {
                      getReq.result = Array.from(memStore.values());
                      (getReq.onsuccess as (() => void) | undefined)?.();
                    });
                    return getReq;
                  },
                }),
              };
              return tx;
            },
          },
        };
        queueMicrotask(() => (req.onsuccess as (() => void) | undefined)?.());
        return req;
      },
    };
    await withMockGlobals({ indexedDB: fakeIdb }, undefined, undefined, async () => {
      const ok = await saveRecoveryManifestToIndexedDb({
        projectId: 'rec_idb_1',
        title: 'Teste IDB',
        folderName: 'Pasta_Teste',
        savedAt: new Date().toISOString(),
        fileCount: 12,
        totalBytes: 4096,
        opfsStoredCount: 12,
        relativePathsSample: ['Pasta_Teste/fragmentos/fragmento_000001.wav'],
        hasProjectJson: false,
        hasCheckpoints: true,
        sourceMode: 'fallback_input',
      });
      assert.equal(ok, true);
      const list = await loadRecoveryManifestsFromIndexedDb();
      assert.equal(list.length, 1);
      assert.equal(list[0].projectId, 'rec_idb_1');
      assert.equal(list[0].fileCount, 12);
    });
  });

  // 12. Real HTTP backend test: /runtime-info + 300-fragment batched upload preserving subdirs & no-manifest legacy recovery
  await test('Backend /api/recovery/runtime-info and 300-fragment batched upload preserve subdirectories without manifest', async () => {
    const prevAppUrl = process.env.APP_URL;
    process.env.APP_URL = 'https://ais-pre-ec3fwxmjygjxanrpuhhder-370145115712.us-east5.run.app';
    const app = express();
    app.use(express.json());
    app.use('/api/recovery', createRecoveryApiRouter());

    const server = await new Promise<ReturnType<express.Express['listen']>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const testProjectId = `rec_test300_${Date.now()}`;
    const deviceId = 'dev_test_folder_picker_1234';

    try {
      // Check runtime-info returns real APP_URL
      const rtResp = await fetch(`${baseUrl}/api/recovery/runtime-info`);
      const rtJson = (await rtResp.json()) as { appUrl: string | null; isPublicUrl: boolean };
      assert.equal(rtJson.isPublicUrl, true);
      assert.equal(
        rtJson.appUrl,
        'https://ais-pre-ec3fwxmjygjxanrpuhhder-370145115712.us-east5.run.app/'
      );

      // Upload 300 fragments in batches of 40 with nested subdirectories (NO projeto.json manifest!)
      const batchSize = 40;
      const totalFragments = 300;
      const totalBatches = Math.ceil(totalFragments / batchSize);
      const baseWav = buildTinyValidWav(0.15, 8000);
      let finalPayload: { project?: { id: string }; audit?: { validCount: number; manifestFound: boolean; fragments: Array<{ relativePath: string }> } } = {};

      for (let b = 0; b < totalBatches; b++) {
        const start = b * batchSize + 1;
        const end = Math.min(totalFragments, (b + 1) * batchSize);
        const isLast = b === totalBatches - 1;
        const rels: string[] = [];
        const fd = new FormData();
        fd.append('projectId', testProjectId);
        fd.append('finalize', isLast ? 'true' : 'false');
        fd.append('title', 'Lote 300 Subpastas');

        for (let i = start; i <= end; i++) {
          const num = String(i).padStart(6, '0');
          const sub = i <= 150 ? 'parte_1/fragmentos' : 'parte_2/fragmentos';
          rels.push(`Audiolivro_Legado/${sub}/audio_${num}.wav`);
        }
        // Append relativePaths BEFORE files!
        fd.append('relativePaths', JSON.stringify(rels));

        for (let i = start; i <= end; i++) {
          const num = String(i).padStart(6, '0');
          // Slightly tweak first PCM sample so each fragment has unique SHA-256
          const copy = Buffer.from(baseWav);
          copy.writeInt16LE(i % 1000, 44);
          fd.append('files', new File([new Uint8Array(copy)], `audio_${num}.wav`, { type: 'audio/wav' }));
        }

        const upResp = await fetch(`${baseUrl}/api/recovery/upload-fragments`, {
          method: 'POST',
          headers: { 'X-Epona-Device-Id': deviceId },
          body: fd,
        });
        assert.equal(upResp.status, 200);
        if (isLast) {
          finalPayload = (await upResp.json()) as typeof finalPayload;
        }
      }

      assert.ok(finalPayload.audit);
      assert.equal(finalPayload.audit.manifestFound, false);
      assert.equal(finalPayload.audit.validCount, 300);

      // Verify actual directory structure preserved on disk inside staging dir!
      const stagingDir = getRecoveryUploadsDir(testProjectId);
      assert.ok(fs.existsSync(path.join(stagingDir, 'Audiolivro_Legado', 'parte_1', 'fragmentos', 'audio_000001.wav')));
      assert.ok(fs.existsSync(path.join(stagingDir, 'Audiolivro_Legado', 'parte_2', 'fragmentos', 'audio_000300.wav')));
    } finally {
      server.close();
      deleteRecoveredProjectRecord(testProjectId);
      const stagingDir = getRecoveryUploadsDir(testProjectId);
      if (fs.existsSync(stagingDir)) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
      // Clean accidental empty temp check
      const _tmpCheck = os.tmpdir();
      void _tmpCheck;
      if (prevAppUrl === undefined) {
        delete process.env.APP_URL;
      } else {
        process.env.APP_URL = prevAppUrl;
      }
    }
  });

  console.log(`\nALL ${passed}/${passed} FOLDER PICKER & IFRAME TESTS PASSED`);
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
