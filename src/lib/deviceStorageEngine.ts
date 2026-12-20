import { getOrCreateDeviceId } from './deviceIdentity';
import { safeApiFetch } from './apiHelper';
import {
  getFolderPickerEnvironment,
  isNativeDirectoryPickerAvailable,
  selectWritableDirectory,
} from './folderPicker';
import type { WavWorkerResponse } from '../workers/wavStreamWorker';

export type DeviceOsType =
  | 'windows'
  | 'linux'
  | 'macos'
  | 'android'
  | 'ios'
  | 'ipados'
  | 'unknown';

export type DeviceFormFactor = 'desktop' | 'mobile' | 'tablet';

export type DeviceBrowserName =
  | 'chrome'
  | 'edge'
  | 'firefox'
  | 'safari'
  | 'opera'
  | 'other';

export type DeviceStorageBackend =
  | 'file_system_access'
  | 'opfs'
  | 'indexeddb'
  | 'download_only';

export type DeviceAudioFormatId = 'mp3_128' | 'wav_24k' | 'wav_44k';

export interface DeviceEnvironmentInfo {
  os: DeviceOsType;
  osLabel: string;
  formFactor: DeviceFormFactor;
  browser: DeviceBrowserName;
  browserLabel: string;
  fileSystemAccessSupported: boolean;
  opfsSupported: boolean;
  indexedDbSupported: boolean;
  persistentStorageSupported: boolean;
  webWorkerSupported: boolean;
  isStandalonePwa: boolean;
  deviceMemoryGb: number | null;
  hardwareConcurrency: number | null;
  activeBackend: DeviceStorageBackend;
  recommendedBackend: DeviceStorageBackend;
  canPickFolder: boolean;
  canProgressiveWrite: boolean;
  platformNote: string;
}

export interface DeviceCapacityTier {
  hours: number;
  estimatedBytes: number;
  tempBufferBytes: number;
  requiredWithReserveBytes: number;
  fitsEstimatedStorage: boolean;
  shortfallBytes: number;
}

export interface DeviceStoredSegmentMeta {
  segmentIndex: number;
  filename: string;
  extension: string;
  sizeBytes: number;
  durationSec: number;
  sha256: string;
  backend: DeviceStorageBackend;
  savedAt: string;
}

export interface DeviceStoredJobRecord {
  jobId: string;
  deviceId: string;
  title: string;
  author: string;
  voiceName: string;
  totalSegments: number;
  savedSegmentsCount: number;
  totalDurationSec: number;
  totalBytes: number;
  backend: DeviceStorageBackend;
  folderName: string | null;
  checkpointStatus: 'syncing' | 'partial' | 'complete' | 'verified';
  lastCheckpointAt: string;
  lastSavedSegmentIndex: number | null;
  segments: Record<number, DeviceStoredSegmentMeta>;
}

export interface DeviceStorageReport {
  environment: DeviceEnvironmentInfo;
  locationLabel: string;
  selectedFolderName: string | null;
  selectedFolderPermission: 'granted' | 'prompt' | 'denied' | 'none';
  isPersisted: boolean | null;
  estimatedQuotaIsNotGuaranteed: boolean;
  estimateSupported: boolean;
  quotaBytes: number;
  browserUsageBytes: number;
  estimatedAvailableBytes: number;
  appUsedBytes: number;
  reservedMarginBytes: number;
  storedBooksCount: number;
  storedSegmentsCount: number;
  storedTotalDurationSec: number;
  storedJobs: DeviceStoredJobRecord[];
  lastWriteProbeOk: boolean | null;
  lastWriteProbeMessage: string | null;
  generationLocationLabel: string;
  capacityTiers: DeviceCapacityTier[];
  checkedAt: string;
}

export interface SyncSegmentManifestEntry {
  segmentIndex: number;
  chapterTitle: string | null;
  extension: string;
  sizeBytes: number;
  durationSec: number;
  sha256: string | null;
  audioUrl: string;
  offloadedToDevice: boolean;
}

export interface ClientSyncManifestResponse {
  jobId: string;
  title: string;
  author: string;
  voiceName: string;
  status: string;
  totalSegments: number;
  completedSegments: number;
  segments: SyncSegmentManifestEntry[];
}

export interface SyncProgressUpdate {
  totalCompletedOnServer: number;
  syncedOnDevice: number;
  downloadedNow: number;
  skippedAlreadySaved: number;
  bytesWrittenNow: number;
  offloadedServerCount: number;
  currentSegmentIndex: number | null;
}

interface DirPermissionDesc {
  mode?: 'read' | 'readwrite';
}

export interface DirectoryHandleLike {
  name: string;
  kind?: string;
  queryPermission?: (d?: DirPermissionDesc) => Promise<PermissionState>;
  requestPermission?: (d?: DirPermissionDesc) => Promise<PermissionState>;
  getDirectoryHandle: (
    name: string,
    opts?: { create?: boolean }
  ) => Promise<DirectoryHandleLike>;
  getFileHandle: (
    name: string,
    opts?: { create?: boolean }
  ) => Promise<FileHandleLike>;
  removeEntry?: (name: string, opts?: { recursive?: boolean }) => Promise<void>;
}

export interface FileHandleLike {
  name: string;
  getFile: () => Promise<File>;
  createWritable: () => Promise<{
    write: (data: BufferSource | Blob | string) => Promise<void>;
    close: () => Promise<void>;
    abort?: () => Promise<void>;
  }>;
}

const DB_NAME = 'voz_de_epona_device_store';
const DB_VERSION = 1;
const STORE_JOBS = 'device_jobs';
const STORE_SEGMENTS = 'device_segments';
const STORE_HANDLES = 'device_handles';
const STORE_PREFS = 'device_prefs';
const RESERVE_KEY = 'reserved_margin_bytes';
const DEFAULT_RESERVE_BYTES = 256 * 1024 * 1024;

let cachedFolderHandle: DirectoryHandleLike | null = null;
let workerInstance: Worker | null = null;
let workerReqSeq = 1;

function getBytesPerHourForFormat(format: DeviceAudioFormatId): number {
  if (format === 'mp3_128') return 128_000 / 8 * 3600; // ~57.6 MB/h
  if (format === 'wav_24k') return 24_000 * 2 * 3600; // ~172.8 MB/h
  return 44_100 * 4 * 3600; // ~635.0 MB/h (stereo 16-bit)
}

export function detectDeviceEnvironment(overrides?: {
  userAgent?: string;
  maxTouchPoints?: number;
  hasFsa?: boolean;
  hasOpfs?: boolean;
  hasIndexedDb?: boolean;
  hasPersist?: boolean;
  hasWorker?: boolean;
  selectedFolderActive?: boolean;
}): DeviceEnvironmentInfo {
  const ua = (
    overrides?.userAgent ??
    (typeof navigator !== 'undefined' ? navigator.userAgent : '')
  ).toLowerCase();
  const maxTouchPoints =
    overrides?.maxTouchPoints ??
    (typeof navigator !== 'undefined' ? navigator.maxTouchPoints || 0 : 0);

  // Detect OS accurately (including iPadOS desktop UA)
  let os: DeviceOsType = 'unknown';
  let formFactor: DeviceFormFactor = 'desktop';
  if (/iphone|ipod/.test(ua)) {
    os = 'ios';
    formFactor = 'mobile';
  } else if (/ipad/.test(ua) || (/macintosh/.test(ua) && maxTouchPoints > 1)) {
    os = 'ipados';
    formFactor = 'tablet';
  } else if (/android/.test(ua)) {
    os = 'android';
    formFactor = /mobile/.test(ua) ? 'mobile' : 'tablet';
  } else if (/windows/.test(ua)) {
    os = 'windows';
    formFactor = 'desktop';
  } else if (/mac os x|macintosh/.test(ua)) {
    os = 'macos';
    formFactor = 'desktop';
  } else if (/linux|x11/.test(ua)) {
    os = 'linux';
    formFactor = 'desktop';
  }

  const osLabels: Record<DeviceOsType, string> = {
    windows: 'Windows (Computador)',
    linux: 'Linux (Computador)',
    macos: 'macOS (Mac)',
    android: formFactor === 'tablet' ? 'Android (Tablet)' : 'Android (Celular)',
    ios: 'iOS (iPhone)',
    ipados: 'iPadOS (iPad)',
    unknown: 'Dispositivo não identificado',
  };

  // Detect Browser accurately
  let browser: DeviceBrowserName = 'other';
  if (/edg\/|edga\/|edgios\//.test(ua)) {
    browser = 'edge';
  } else if (/opr\/|opera/.test(ua)) {
    browser = 'opera';
  } else if (/firefox\/|fxios\//.test(ua)) {
    browser = 'firefox';
  } else if (/chrome\/|crios\//.test(ua) && !/edg/.test(ua)) {
    browser = 'chrome';
  } else if (/safari\//.test(ua) && !/chrome|crios|android/.test(ua)) {
    browser = 'safari';
  }

  const browserLabels: Record<DeviceBrowserName, string> = {
    chrome: 'Google Chrome',
    edge: 'Microsoft Edge',
    firefox: 'Mozilla Firefox',
    safari: 'Apple Safari',
    opera: 'Opera',
    other: 'Navegador padrão',
  };

  const pickerEnv = getFolderPickerEnvironment();
  const fileSystemAccessSupported =
    overrides?.hasFsa ?? isNativeDirectoryPickerAvailable();
  const opfsSupported =
    overrides?.hasOpfs ??
    (typeof navigator !== 'undefined' &&
      Boolean(navigator.storage) &&
      typeof navigator.storage.getDirectory === 'function');
  const indexedDbSupported =
    overrides?.hasIndexedDb ??
    (typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined');
  const persistentStorageSupported =
    overrides?.hasPersist ??
    (typeof navigator !== 'undefined' &&
      Boolean(navigator.storage) &&
      typeof navigator.storage.persist === 'function');
  const webWorkerSupported =
    overrides?.hasWorker ?? typeof Worker !== 'undefined';

  const isStandalonePwa =
    typeof window !== 'undefined' &&
    Boolean(
      window.matchMedia?.('(display-mode: standalone)')?.matches ||
        (window.navigator as unknown as { standalone?: boolean } | undefined)?.standalone === true
    );

  const deviceMemoryGb =
    typeof navigator !== 'undefined' &&
    typeof (navigator as unknown as { deviceMemory?: number }).deviceMemory === 'number'
      ? Number((navigator as unknown as { deviceMemory?: number }).deviceMemory)
      : null;
  const hardwareConcurrency =
    typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
      ? navigator.hardwareConcurrency
      : null;

  const hasFolderSelected =
    overrides?.selectedFolderActive ?? Boolean(cachedFolderHandle);

  // Strict priority resolution:
  // 1. File System Access API (folder selected by user)
  // 2. OPFS (Origin Private File System)
  // 3. IndexedDB
  // 4. Conventional Download fallback
  let recommendedBackend: DeviceStorageBackend = 'download_only';
  if (fileSystemAccessSupported && (formFactor === 'desktop' || os === 'android')) {
    recommendedBackend = 'file_system_access';
  } else if (opfsSupported) {
    recommendedBackend = 'opfs';
  } else if (indexedDbSupported) {
    recommendedBackend = 'indexeddb';
  }

  let activeBackend: DeviceStorageBackend = 'download_only';
  if (fileSystemAccessSupported && hasFolderSelected) {
    activeBackend = 'file_system_access';
  } else if (opfsSupported) {
    activeBackend = 'opfs';
  } else if (indexedDbSupported) {
    activeBackend = 'indexeddb';
  }

  let platformNote = '';
  if (pickerEnv.inIframe && overrides?.hasFsa === undefined) {
    platformNote =
      'Aplicativo em janela incorporada (iframe): o seletor direto de pastas é bloqueado pelo navegador neste modo. O armazenamento interno usa OPFS / IndexedDB com download padrão, ou abra em uma nova aba independente para acesso direto ao disco.';
  } else if (os === 'ios' || os === 'ipados') {
    platformNote = opfsSupported
      ? 'No iPhone/iPad, o Safari oferece OPFS privado e IndexedDB com exportação via download padrão (a escolha direta de pastas do sistema não está disponível no WebKit).'
      : 'No iPhone/iPad, os projetos e checkpoints ficam salvos em IndexedDB com exportação por download padrão.';
  } else if (browser === 'firefox') {
    platformNote =
      'O Firefox utiliza OPFS privado e IndexedDB no próprio dispositivo (sem API de pasta direta do sistema operacional); exportações finais usam download padrão.';
  } else if (os === 'android') {
    platformNote = fileSystemAccessSupported
      ? 'No Android compatível, o app prioriza pasta selecionada (quando liberada pelo sistema) ou OPFS privado + IndexedDB.'
      : 'No Android, os fragmentos ficam armazenados de forma privada no OPFS / IndexedDB do navegador, com exportação por download.';
  } else if (fileSystemAccessSupported) {
    platformNote =
      'Computador compatível com gravação direta em pasta escolhida no HD/SSD via File System Access API, além de OPFS e IndexedDB integrados.';
  } else {
    platformNote =
      'Armazenamento local ativo via OPFS / IndexedDB com exportação por download padrão.';
  }

  return {
    os,
    osLabel: osLabels[os],
    formFactor,
    browser,
    browserLabel: browserLabels[browser],
    fileSystemAccessSupported,
    opfsSupported,
    indexedDbSupported,
    persistentStorageSupported,
    webWorkerSupported,
    isStandalonePwa,
    deviceMemoryGb,
    hardwareConcurrency,
    activeBackend,
    recommendedBackend,
    canPickFolder: fileSystemAccessSupported,
    canProgressiveWrite:
      fileSystemAccessSupported || opfsSupported || indexedDbSupported,
    platformNote,
  };
}

function openDeviceDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      reject(new Error('IndexedDB indisponível neste navegador.'));
      return;
    }
    const req = window.indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const database = req.result;
      if (!database.objectStoreNames.contains(STORE_JOBS)) {
        database.createObjectStore(STORE_JOBS, { keyPath: 'jobId' });
      }
      if (!database.objectStoreNames.contains(STORE_SEGMENTS)) {
        const segStore = database.createObjectStore(STORE_SEGMENTS, { keyPath: 'key' });
        segStore.createIndex('by_job', 'jobId', { unique: false });
      }
      if (!database.objectStoreNames.contains(STORE_HANDLES)) {
        database.createObjectStore(STORE_HANDLES, { keyPath: 'id' });
      }
      if (!database.objectStoreNames.contains(STORE_PREFS)) {
        database.createObjectStore(STORE_PREFS, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Falha ao abrir banco IndexedDB.'));
  });
}

async function idbGet<T>(storeName: string, key: string): Promise<T | null> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDeviceDb();
    return await new Promise<T | null>((resolve, reject) => {
      const tx = db!.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

async function idbPut(storeName: string, value: unknown): Promise<void> {
  const db = await openDeviceDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Erro ao gravar no IndexedDB'));
    });
  } finally {
    db.close();
  }
}

async function idbGetAll<T>(storeName: string): Promise<T[]> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDeviceDb();
    return await new Promise<T[]>((resolve, reject) => {
      const tx = db!.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve((req.result || []) as T[]);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

async function idbDeleteJobData(jobId: string): Promise<void> {
  const db = await openDeviceDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_JOBS, STORE_SEGMENTS], 'readwrite');
      tx.objectStore(STORE_JOBS).delete(jobId);
      const segStore = tx.objectStore(STORE_SEGMENTS);
      const idx = segStore.index('by_job');
      const keyReq = idx.getAllKeys(IDBKeyRange.only(jobId));
      keyReq.onsuccess = () => {
        for (const k of keyReq.result) {
          segStore.delete(k);
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Falha ao limpar IndexedDB local.'));
    });
  } finally {
    db.close();
  }
}

export async function getDeviceReservedMarginBytes(): Promise<number> {
  const row = await idbGet<{ id: string; value: number }>(STORE_PREFS, RESERVE_KEY);
  if (row && typeof row.value === 'number' && Number.isFinite(row.value)) {
    return Math.max(64 * 1024 * 1024, Math.round(row.value));
  }
  return DEFAULT_RESERVE_BYTES;
}

export async function setDeviceReservedMarginBytes(bytes: number): Promise<number> {
  const clamped = Math.max(64 * 1024 * 1024, Math.min(16 * 1024 ** 3, Math.round(bytes)));
  await idbPut(STORE_PREFS, { id: RESERVE_KEY, value: clamped });
  return clamped;
}

export async function restoreSavedFolderHandle(): Promise<DirectoryHandleLike | null> {
  if (cachedFolderHandle) return cachedFolderHandle;
  const saved = await idbGet<{ id: string; handle: DirectoryHandleLike }>(
    STORE_HANDLES,
    'primary_folder'
  );
  if (saved?.handle && typeof saved.handle.getDirectoryHandle === 'function') {
    cachedFolderHandle = saved.handle;
    return saved.handle;
  }
  return null;
}

export async function clearSavedFolderHandle(): Promise<void> {
  cachedFolderHandle = null;
  let db: IDBDatabase | null = null;
  try {
    db = await openDeviceDb();
    await new Promise<void>((resolve) => {
      const tx = db!.transaction(STORE_HANDLES, 'readwrite');
      tx.objectStore(STORE_HANDLES).delete('primary_folder');
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // ignore
  } finally {
    db?.close();
  }
}

async function queryFolderPermissionState(
  handle: DirectoryHandleLike | null,
  requestIfNeeded = false
): Promise<'granted' | 'prompt' | 'denied' | 'none'> {
  if (!handle) return 'none';
  try {
    if (typeof handle.queryPermission === 'function') {
      const cur = await handle.queryPermission({ mode: 'readwrite' });
      if (cur === 'granted') return 'granted';
      if (cur === 'denied' && !requestIfNeeded) return 'denied';
    }
    if (requestIfNeeded && typeof handle.requestPermission === 'function') {
      const next = await handle.requestPermission({ mode: 'readwrite' });
      return next === 'granted' ? 'granted' : next === 'denied' ? 'denied' : 'prompt';
    }
    return 'prompt';
  } catch {
    return 'prompt';
  }
}

export async function pickDeviceStorageFolder(): Promise<{
  name: string;
  handle: DirectoryHandleLike;
}> {
  const handle = (await selectWritableDirectory({
    mode: 'readwrite',
    id: 'voz-de-epona-device-vault',
  })) as unknown as DirectoryHandleLike;
  const perm = await queryFolderPermissionState(handle, true);
  if (perm !== 'granted') {
    throw new Error('Permissão de leitura e gravação não concedida para a pasta escolhida.');
  }
  cachedFolderHandle = handle;
  await idbPut(STORE_HANDLES, { id: 'primary_folder', handle });
  return { name: handle.name, handle };
}

export async function requestDevicePersistentStorage(): Promise<{
  supported: boolean;
  persisted: boolean;
}> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.storage ||
    typeof navigator.storage.persist !== 'function'
  ) {
    return { supported: false, persisted: false };
  }
  try {
    const persisted = await navigator.storage.persist();
    return { supported: true, persisted };
  } catch {
    return { supported: true, persisted: false };
  }
}

async function getOpfsRoot(): Promise<DirectoryHandleLike | null> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.storage ||
    typeof navigator.storage.getDirectory !== 'function'
  ) {
    return null;
  }
  try {
    return (await navigator.storage.getDirectory()) as unknown as DirectoryHandleLike;
  } catch {
    return null;
  }
}

async function ensureSubdir(
  root: DirectoryHandleLike,
  segments: string[]
): Promise<DirectoryHandleLike> {
  let cur = root;
  for (const part of segments) {
    cur = await cur.getDirectoryHandle(part, { create: true });
  }
  return cur;
}

async function writeBytesToDir(
  dir: DirectoryHandleLike,
  filename: string,
  bytes: Uint8Array | string
): Promise<void> {
  const fh = await dir.getFileHandle(filename, { create: true });
  const writable = await fh.createWritable();
  try {
    if (typeof bytes === 'string') {
      await writable.write(bytes);
    } else {
      await writable.write(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    }
    await writable.close();
  } catch (err) {
    try {
      await writable.abort?.();
    } catch {
      // ignore
    }
    throw err;
  }
}

async function readBytesFromDir(
  dir: DirectoryHandleLike,
  filename: string
): Promise<Uint8Array | null> {
  try {
    const fh = await dir.getFileHandle(filename, { create: false });
    const file = await fh.getFile();
    const buf = await file.arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

function getWavWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (!workerInstance) {
    try {
      workerInstance = new Worker(
        new URL('../workers/wavStreamWorker.ts', import.meta.url),
        { type: 'module' }
      );
    } catch {
      return null;
    }
  }
  return workerInstance;
}

async function computeSha256Hex(buffer: ArrayBuffer): Promise<string> {
  const worker = getWavWorker();
  if (worker) {
    try {
      const id = workerReqSeq++;
      const res = await new Promise<WavWorkerResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          worker.removeEventListener('message', onMsg);
          reject(new Error('Worker timeout'));
        }, 8000);
        const onMsg = (ev: MessageEvent<WavWorkerResponse>) => {
          if (ev.data?.id !== id) return;
          clearTimeout(timer);
          worker.removeEventListener('message', onMsg);
          resolve(ev.data);
        };
        worker.addEventListener('message', onMsg);
        worker.postMessage({ id, type: 'hash_and_inspect_wav', buffer });
      });
      if (res.ok && res.type === 'hash_and_inspect_wav') {
        return res.sha256;
      }
    } catch {
      // Fall back to main-thread SubtleCrypto
    }
  }

  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  throw new Error('Crypto Subtle API indisponível para verificar checksum.');
}

async function buildRiffOrRf64Header(params: {
  totalDataBytes: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
}): Promise<{ format: 'riff' | 'rf64'; header: Uint8Array }> {
  const worker = getWavWorker();
  if (worker) {
    try {
      const id = workerReqSeq++;
      const res = await new Promise<WavWorkerResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          worker.removeEventListener('message', onMsg);
          reject(new Error('Worker timeout'));
        }, 5000);
        const onMsg = (ev: MessageEvent<WavWorkerResponse>) => {
          if (ev.data?.id !== id) return;
          clearTimeout(timer);
          worker.removeEventListener('message', onMsg);
          resolve(ev.data);
        };
        worker.addEventListener('message', onMsg);
        worker.postMessage({ id, type: 'build_wav_header', ...params });
      });
      if (res.ok && res.type === 'build_wav_header') {
        return { format: res.format, header: new Uint8Array(res.header) };
      }
    } catch {
      // Fall back inline
    }
  }

  const { totalDataBytes, sampleRate, channels, bitsPerSample } = params;
  const blockAlign = (channels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const buf = new ArrayBuffer(44);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, 36 + Math.min(totalDataBytes, 0xffffffff - 36), true);
  bytes.set([0x57, 0x41, 0x56, 0x45], 8);
  bytes.set([0x66, 0x6d, 0x74, 0x20], 12);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  bytes.set([0x64, 0x61, 0x74, 0x61], 36);
  view.setUint32(40, Math.min(totalDataBytes, 0xffffffff - 36), true);
  return { format: 'riff', header: bytes };
}

export function computeDeviceCapacityTiers(params: {
  estimatedAvailableBytes: number;
  reservedMarginBytes: number;
  format?: DeviceAudioFormatId;
  segmentCountEstimate?: number;
}): DeviceCapacityTier[] {
  const format = params.format ?? 'mp3_128';
  const bytesPerHour = getBytesPerHourForFormat(format);
  const usableFree = Math.max(0, params.estimatedAvailableBytes - params.reservedMarginBytes);

  return [10, 50, 100, 250, 500, 1000].map((hours) => {
    const estimatedBytes = Math.round(bytesPerHour * hours);
    // Rolling temporary buffer (one active segment + small batch staging ~16 MB, never full audiobook!)
    const tempBufferBytes = 16 * 1024 * 1024;
    const requiredWithReserveBytes = estimatedBytes + tempBufferBytes + params.reservedMarginBytes;
    const fitsEstimatedStorage =
      params.estimatedAvailableBytes > 0 && estimatedBytes + tempBufferBytes <= usableFree;
    const shortfallBytes = fitsEstimatedStorage
      ? 0
      : Math.max(0, estimatedBytes + tempBufferBytes - usableFree);

    return {
      hours,
      estimatedBytes,
      tempBufferBytes,
      requiredWithReserveBytes,
      fitsEstimatedStorage,
      shortfallBytes,
    };
  });
}

async function runRealStorageWriteProbe(
  folderHandle: DirectoryHandleLike | null,
  opfsRoot: DirectoryHandleLike | null
): Promise<{ ok: boolean; message: string }> {
  const probePayload = new Uint8Array(4096);
  for (let i = 0; i < probePayload.length; i++) probePayload[i] = i & 0xff;
  const testName = `.epona_probe_${Date.now()}.tmp`;

  if (folderHandle) {
    try {
      const eponaDir = await ensureSubdir(folderHandle, ['voz-de-epona']);
      await writeBytesToDir(eponaDir, testName, probePayload);
      const readBack = await readBytesFromDir(eponaDir, testName);
      if (eponaDir.removeEntry) await eponaDir.removeEntry(testName).catch(() => {});
      if (!readBack || readBack.length !== probePayload.length) {
        return { ok: false, message: 'Pasta selecionada não confirmou leitura de teste.' };
      }
      return { ok: true, message: `Gravação e leitura reais confirmadas na pasta "${folderHandle.name}".` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao gravar na pasta local.';
      return { ok: false, message: msg };
    }
  }

  if (opfsRoot) {
    try {
      const eponaDir = await ensureSubdir(opfsRoot, ['voz-de-epona']);
      await writeBytesToDir(eponaDir, testName, probePayload);
      const readBack = await readBytesFromDir(eponaDir, testName);
      if (eponaDir.removeEntry) await eponaDir.removeEntry(testName).catch(() => {});
      if (!readBack || readBack.length !== probePayload.length) {
        return { ok: false, message: 'OPFS não confirmou leitura do arquivo de teste.' };
      }
      return { ok: true, message: 'Gravação progressiva real confirmada no OPFS privado do navegador.' };
    } catch (err) {
      const name = (err as { name?: string })?.name;
      if (name === 'QuotaExceededError') {
        return { ok: false, message: 'Espaço esgotado no navegador (QuotaExceededError).' };
      }
      return { ok: false, message: err instanceof Error ? err.message : 'Falha no teste de gravação OPFS.' };
    }
  }

  // IndexedDB fallback write probe
  try {
    await idbPut(STORE_PREFS, { id: 'write_probe', ts: Date.now(), size: 64 });
    return { ok: true, message: 'Armazenamento em IndexedDB ativo e gravável neste navegador.' };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Armazenamento local bloqueado; usando modo download convencional.',
    };
  }
}

export async function inspectDeviceStorageReport(opts?: {
  runWriteProbe?: boolean;
  audioFormat?: DeviceAudioFormatId;
}): Promise<DeviceStorageReport> {
  const folder = await restoreSavedFolderHandle();
  const folderPerm = await queryFolderPermissionState(folder, false);
  const folderReady = Boolean(folder && folderPerm === 'granted');
  const env = detectDeviceEnvironment({ selectedFolderActive: folderReady });
  const reservedMarginBytes = await getDeviceReservedMarginBytes();

  let quotaBytes = 0;
  let browserUsageBytes = 0;
  let estimateSupported = false;
  let isPersisted: boolean | null = null;

  if (typeof navigator !== 'undefined' && navigator.storage) {
    if (typeof navigator.storage.estimate === 'function') {
      try {
        const est = await navigator.storage.estimate();
        estimateSupported = true;
        quotaBytes = Math.max(0, Number(est.quota ?? 0));
        browserUsageBytes = Math.max(0, Number(est.usage ?? 0));
      } catch {
        estimateSupported = false;
      }
    }
    if (typeof navigator.storage.persisted === 'function') {
      try {
        isPersisted = await navigator.storage.persisted();
      } catch {
        isPersisted = null;
      }
    }
  }

  const allJobs = await idbGetAll<DeviceStoredJobRecord>(STORE_JOBS);
  const deviceId = getOrCreateDeviceId();
  const myJobs = allJobs
    .filter((j) => !j.deviceId || j.deviceId === deviceId)
    .sort((a, b) => (b.lastCheckpointAt || '').localeCompare(a.lastCheckpointAt || ''));

  let appUsedBytes = 0;
  let storedSegmentsCount = 0;
  let storedTotalDurationSec = 0;
  for (const job of myJobs) {
    appUsedBytes += job.totalBytes || 0;
    storedSegmentsCount += job.savedSegmentsCount || 0;
    storedTotalDurationSec += job.totalDurationSec || 0;
  }

  const estimatedAvailableBytes = Math.max(0, quotaBytes - browserUsageBytes);
  const opfsRoot = env.opfsSupported ? await getOpfsRoot() : null;

  let lastWriteProbeOk: boolean | null = null;
  let lastWriteProbeMessage: string | null = null;
  if (opts?.runWriteProbe) {
    const probe = await runRealStorageWriteProbe(folderReady ? folder : null, opfsRoot);
    lastWriteProbeOk = probe.ok;
    lastWriteProbeMessage = probe.message;
  }

  const locationLabel =
    env.activeBackend === 'file_system_access' && folder
      ? `Pasta selecionada no dispositivo: "${folder.name}"`
      : env.activeBackend === 'opfs'
        ? 'No navegador (OPFS — armazenamento privado deste dispositivo)'
        : env.activeBackend === 'indexeddb'
          ? 'No navegador (IndexedDB privado deste dispositivo)'
          : 'Download convencional (sem gravação persistente local)';

  return {
    environment: env,
    locationLabel,
    selectedFolderName: folder?.name ?? null,
    selectedFolderPermission: folderPerm,
    isPersisted,
    estimatedQuotaIsNotGuaranteed: true,
    estimateSupported,
    quotaBytes,
    browserUsageBytes,
    estimatedAvailableBytes,
    appUsedBytes,
    reservedMarginBytes,
    storedBooksCount: myJobs.length,
    storedSegmentsCount,
    storedTotalDurationSec,
    storedJobs: myJobs,
    lastWriteProbeOk,
    lastWriteProbeMessage,
    generationLocationLabel:
      'Síntese de voz executada no servidor configurado e transferida progressivamente por segmentos para o armazenamento deste dispositivo.',
    capacityTiers: computeDeviceCapacityTiers({
      estimatedAvailableBytes,
      reservedMarginBytes,
      format: opts?.audioFormat ?? 'mp3_128',
    }),
    checkedAt: new Date().toISOString(),
  };
}

async function saveJobCheckpointToFolderOrOpfs(
  backend: DeviceStorageBackend,
  jobDir: DirectoryHandleLike | null,
  record: DeviceStoredJobRecord
): Promise<void> {
  if (jobDir && (backend === 'file_system_access' || backend === 'opfs')) {
    // Rotate existing primary checkpoint to .bak before writing primary
    const existingPrimary = await readBytesFromDir(jobDir, 'checkpoint.json');
    if (existingPrimary && existingPrimary.byteLength > 2) {
      try {
        await writeBytesToDir(jobDir, 'checkpoint.bak.json', existingPrimary);
      } catch {
        // Non-blocking
      }
    }
    await writeBytesToDir(jobDir, 'checkpoint.json', JSON.stringify(record, null, 2));
  }
  await idbPut(STORE_JOBS, record);
}

/**
 * Progressively transfers completed audio segments from the server to this user's
 * own device storage (FSA folder -> OPFS -> IndexedDB), validates SHA-256 checksum,
 * writes local checkpoint + backup, frees temporary buffers, and optionally notifies
 * the server to free its temporary segment copy.
 */
export async function syncJobSegmentsToDevice(params: {
  jobId: string;
  offloadAndFreeServer?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: SyncProgressUpdate) => void;
}): Promise<DeviceStoredJobRecord> {
  const manifestRes = await safeApiFetch<ClientSyncManifestResponse>(
    `/api/jobs/${params.jobId}/client-sync-manifest`,
    { signal: params.signal }
  );
  if (!manifestRes.ok || !manifestRes.data) {
    throw new Error(
      manifestRes.errorText || 'Não foi possível obter o manifesto de segmentos para sincronização.'
    );
  }
  const manifest = manifestRes.data;
  const deviceId = getOrCreateDeviceId();

  const folder = await restoreSavedFolderHandle();
  const folderPerm = folder ? await queryFolderPermissionState(folder, true) : 'none';
  const useFolder = Boolean(folder && folderPerm === 'granted');
  const opfsRoot = !useFolder ? await getOpfsRoot() : null;

  const backend: DeviceStorageBackend = useFolder
    ? 'file_system_access'
    : opfsRoot
      ? 'opfs'
      : 'indexeddb';

  let jobDir: DirectoryHandleLike | null = null;
  let segDir: DirectoryHandleLike | null = null;
  if (useFolder && folder) {
    jobDir = await ensureSubdir(folder, ['voz-de-epona', 'jobs', manifest.jobId]);
    segDir = await ensureSubdir(jobDir, ['segments']);
  } else if (opfsRoot) {
    jobDir = await ensureSubdir(opfsRoot, ['voz-de-epona', 'jobs', manifest.jobId]);
    segDir = await ensureSubdir(jobDir, ['segments']);
  }

  const existingRecord = await idbGet<DeviceStoredJobRecord>(STORE_JOBS, manifest.jobId);
  const record: DeviceStoredJobRecord = existingRecord
    ? { ...existingRecord, title: manifest.title, author: manifest.author, totalSegments: manifest.totalSegments }
    : {
        jobId: manifest.jobId,
        deviceId,
        title: manifest.title,
        author: manifest.author,
        voiceName: manifest.voiceName,
        totalSegments: manifest.totalSegments,
        savedSegmentsCount: 0,
        totalDurationSec: 0,
        totalBytes: 0,
        backend,
        folderName: useFolder && folder ? folder.name : null,
        checkpointStatus: 'syncing',
        lastCheckpointAt: new Date().toISOString(),
        lastSavedSegmentIndex: null,
        segments: {},
      };

  record.backend = backend;
  record.folderName = useFolder && folder ? folder.name : null;

  let downloadedNow = 0;
  let skippedAlreadySaved = 0;
  let bytesWrittenNow = 0;
  let offloadedServerCount = 0;
  const reservedMarginBytes = await getDeviceReservedMarginBytes();

  for (const seg of manifest.segments) {
    if (params.signal?.aborted) {
      throw new DOMException('Sincronização interrompida.', 'AbortError');
    }

    const already = record.segments[seg.segmentIndex];
    if (already && already.sizeBytes > 44 && (!seg.sha256 || already.sha256 === seg.sha256)) {
      skippedAlreadySaved++;
      continue;
    }

    // Check browser storage quota headroom when NOT writing to an unlimited external disk folder
    if (!useFolder && navigator.storage?.estimate) {
      try {
        const est = await navigator.storage.estimate();
        const quota = Number(est.quota ?? 0);
        const usage = Number(est.usage ?? 0);
        const remaining = Math.max(0, quota - usage);
        if (quota > 0 && remaining < seg.sizeBytes + Math.min(reservedMarginBytes, 32 * 1024 * 1024)) {
          throw new Error(
            `Espaço insuficiente neste navegador para gravar o fragmento ${seg.segmentIndex + 1} (faltam ~${Math.ceil(
              (seg.sizeBytes + 32 * 1024 * 1024 - remaining) / (1024 * 1024)
            )} MB). Escolha uma pasta local no computador ou libere espaço no dispositivo.`
          );
        }
      } catch (qErr) {
        if (qErr instanceof Error && qErr.message.includes('Espaço insuficiente')) throw qErr;
      }
    }

    const audioRes = await fetch(seg.audioUrl, {
      headers: { 'X-Epona-Device-Id': deviceId },
      credentials: 'same-origin',
      signal: params.signal,
    });
    if (!audioRes.ok) {
      throw new Error(
        `Falha ao baixar fragmento ${seg.segmentIndex + 1} (HTTP ${audioRes.status}). Progresso anterior preservado neste dispositivo.`
      );
    }

    const rawBuf = await audioRes.arrayBuffer();
    if (rawBuf.byteLength <= 44) {
      throw new Error(`Fragmento ${seg.segmentIndex + 1} recebido vazio ou truncado.`);
    }

    const sha256 = await computeSha256Hex(rawBuf);
    if (seg.sha256 && sha256 !== seg.sha256) {
      throw new Error(
        `Checksum divergente no fragmento ${seg.segmentIndex + 1}. Transferência interrompida para proteger a integridade.`
      );
    }

    const filename = `seg_${String(seg.segmentIndex).padStart(5, '0')}.${seg.extension || 'wav'}`;
    try {
      if (segDir && (backend === 'file_system_access' || backend === 'opfs')) {
        await writeBytesToDir(segDir, filename, new Uint8Array(rawBuf));
      } else {
        await idbPut(STORE_SEGMENTS, {
          key: `${manifest.jobId}:${seg.segmentIndex}`,
          jobId: manifest.jobId,
          segmentIndex: seg.segmentIndex,
          extension: seg.extension || 'wav',
          sizeBytes: rawBuf.byteLength,
          sha256,
          blob: new Blob([rawBuf], { type: seg.extension === 'mp3' ? 'audio/mpeg' : 'audio/wav' }),
          savedAt: new Date().toISOString(),
        });
      }
    } catch (writeErr) {
      const name = (writeErr as { name?: string })?.name;
      if (name === 'QuotaExceededError') {
        throw new Error(
          `Espaço de armazenamento do navegador esgotado ao salvar o fragmento ${seg.segmentIndex + 1}. Todos os ${Object.keys(record.segments).length} fragmentos anteriores permanecem salvos.`
        );
      }
      throw writeErr;
    }

    const nowIso = new Date().toISOString();
    record.segments[seg.segmentIndex] = {
      segmentIndex: seg.segmentIndex,
      filename,
      extension: seg.extension || 'wav',
      sizeBytes: rawBuf.byteLength,
      durationSec: seg.durationSec,
      sha256,
      backend,
      savedAt: nowIso,
    };

    const values = Object.values(record.segments);
    record.savedSegmentsCount = values.length;
    record.totalBytes = values.reduce((acc, s) => acc + s.sizeBytes, 0);
    record.totalDurationSec = values.reduce((acc, s) => acc + s.durationSec, 0);
    record.lastCheckpointAt = nowIso;
    record.lastSavedSegmentIndex = Math.max(
      record.lastSavedSegmentIndex ?? -1,
      seg.segmentIndex
    );
    record.checkpointStatus =
      values.length >= manifest.totalSegments ? 'complete' : 'partial';

    await saveJobCheckpointToFolderOrOpfs(backend, jobDir, record);

    downloadedNow++;
    bytesWrittenNow += rawBuf.byteLength;

    if (params.offloadAndFreeServer) {
      const ackRes = await safeApiFetch(
        `/api/jobs/${manifest.jobId}/segments/${seg.segmentIndex}/offloaded`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sha256,
            bytesSaved: rawBuf.byteLength,
            deviceBackend: backend,
            purgeServerCopy: true,
          }),
        }
      );
      if (ackRes.ok) offloadedServerCount++;
    }

    params.onProgress?.({
      totalCompletedOnServer: manifest.segments.length,
      syncedOnDevice: record.savedSegmentsCount,
      downloadedNow,
      skippedAlreadySaved,
      bytesWrittenNow,
      offloadedServerCount,
      currentSegmentIndex: seg.segmentIndex,
    });
  }

  return record;
}

/**
 * Resolves a locally stored segment (FSA folder -> OPFS -> IndexedDB) as an ObjectURL
 * so the player can reproduce it straight from device storage (even offline).
 */
export async function loadDeviceSegmentObjectUrl(
  jobId: string,
  segmentIndex: number
): Promise<{ objectUrl: string; sizeBytes: number; backend: DeviceStorageBackend } | null> {
  const job = await idbGet<DeviceStoredJobRecord>(STORE_JOBS, jobId);
  const segMeta = job?.segments[segmentIndex];
  if (!job || !segMeta) return null;

  if (segMeta.backend === 'file_system_access') {
    const folder = await restoreSavedFolderHandle();
    const perm = folder ? await queryFolderPermissionState(folder, false) : 'none';
    if (folder && perm === 'granted') {
      try {
        const segDir = await ensureSubdir(folder, ['voz-de-epona', 'jobs', jobId, 'segments']);
        const fh = await segDir.getFileHandle(segMeta.filename, { create: false });
        const file = await fh.getFile();
        return {
          objectUrl: URL.createObjectURL(file),
          sizeBytes: file.size,
          backend: 'file_system_access',
        };
      } catch {
        // Fall through
      }
    }
  }

  if (segMeta.backend === 'opfs') {
    const opfs = await getOpfsRoot();
    if (opfs) {
      try {
        const segDir = await ensureSubdir(opfs, ['voz-de-epona', 'jobs', jobId, 'segments']);
        const fh = await segDir.getFileHandle(segMeta.filename, { create: false });
        const file = await fh.getFile();
        return {
          objectUrl: URL.createObjectURL(file),
          sizeBytes: file.size,
          backend: 'opfs',
        };
      } catch {
        // Fall through
      }
    }
  }

  const segEntry = await idbGet<{
    key: string;
    blob: Blob;
    sizeBytes: number;
  }>(STORE_SEGMENTS, `${jobId}:${segmentIndex}`);
  if (segEntry?.blob) {
    return {
      objectUrl: URL.createObjectURL(segEntry.blob),
      sizeBytes: segEntry.sizeBytes || segEntry.blob.size,
      backend: 'indexeddb',
    };
  }
  return null;
}

/**
 * Streams locally stored WAV segments into a single continuous RIFF / RF64 WAV file
 * directly to a user-selected folder or SaveFilePicker without loading all audio into RAM.
 * Falls back to segmented blob download on Safari/Firefox/mobile when direct streaming picker is unavailable.
 */
export async function exportDeviceStoredWav(params: {
  jobId: string;
  allowOverwrite?: boolean;
  onProgress?: (pct: number) => void;
}): Promise<{
  filename: string;
  format: 'riff' | 'rf64';
  writtenBytes: number;
  destination: string;
}> {
  const job = await idbGet<DeviceStoredJobRecord>(STORE_JOBS, params.jobId);
  if (!job || job.savedSegmentsCount === 0) {
    throw new Error('Nenhum fragmento sincronizado neste dispositivo para exportar.');
  }

  const ordered = Object.values(job.segments).sort((a, b) => a.segmentIndex - b.segmentIndex);
  if (ordered.some((s) => s.extension !== 'wav')) {
    throw new Error(
      'Exportação WAV por streaming exige fragmentos WAV locais. Use o download convencional para MP3.'
    );
  }

  // Pass 1: inspect WAV data chunk bounds sequentially (O(1) RAM: 1 segment metadata at a time)
  const opfsRoot = await getOpfsRoot();
  const folder = await restoreSavedFolderHandle();
  const folderGranted =
    folder && (await queryFolderPermissionState(folder, true)) === 'granted';

  async function readSegmentFile(seg: DeviceStoredSegmentMeta): Promise<Blob> {
    if (seg.backend === 'file_system_access' && folder && folderGranted) {
      const segDir = await ensureSubdir(folder, ['voz-de-epona', 'jobs', job!.jobId, 'segments']);
      const fh = await segDir.getFileHandle(seg.filename, { create: false });
      return fh.getFile();
    }
    if (seg.backend === 'opfs' && opfsRoot) {
      const segDir = await ensureSubdir(opfsRoot, ['voz-de-epona', 'jobs', job!.jobId, 'segments']);
      const fh = await segDir.getFileHandle(seg.filename, { create: false });
      return fh.getFile();
    }
    const idbSeg = await idbGet<{ blob: Blob }>(
      STORE_SEGMENTS,
      `${job!.jobId}:${seg.segmentIndex}`
    );
    if (!idbSeg?.blob) {
      throw new Error(`Fragmento ${seg.segmentIndex + 1} não encontrado no armazenamento local.`);
    }
    return idbSeg.blob;
  }

  let sampleRate = 24000;
  let channels = 1;
  let bitsPerSample = 16;
  let totalDataBytes = 0;
  const slices: Array<{ seg: DeviceStoredSegmentMeta; dataOffset: number; dataLen: number }> = [];

  for (const seg of ordered) {
    const blob = await readSegmentFile(seg);
    const headBuf = await blob.slice(0, Math.min(blob.size, 256)).arrayBuffer();
    const view = new DataView(headBuf);
    const bytes = new Uint8Array(headBuf);
    let off = 12;
    let dOff = 44;
    let dLen = Math.max(0, blob.size - 44);
    while (off + 8 <= bytes.length) {
      const id = String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
      const sz = view.getUint32(off + 4, true);
      if (id === 'fmt ' && off + 24 <= bytes.length) {
        channels = view.getUint16(off + 10, true);
        sampleRate = view.getUint32(off + 12, true);
        bitsPerSample = view.getUint16(off + 22, true);
      } else if (id === 'data') {
        dOff = off + 8;
        dLen = Math.min(sz, Math.max(0, blob.size - dOff));
        break;
      }
      off = off + 8 + sz + (sz % 2);
    }
    totalDataBytes += dLen;
    slices.push({ seg, dataOffset: dOff, dataLen: dLen });
  }

  const { format, header } = await buildRiffOrRf64Header({
    totalDataBytes,
    sampleRate,
    channels,
    bitsPerSample,
  });
  const safeBase =
    (job.title || job.jobId).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || job.jobId;
  const outFilename = `${safeBase}.wav`;

  // Stream into chosen FSA folder if available (O(1) RAM)
  if (folder && folderGranted) {
    const exportDir = await ensureSubdir(folder, ['voz-de-epona', 'exports']);
    if (!params.allowOverwrite) {
      let exists = false;
      try {
        await exportDir.getFileHandle(outFilename, { create: false });
        exists = true;
      } catch {
        exists = false;
      }
      if (exists) {
        throw new Error(
          `Arquivo "${outFilename}" já existe em "${folder.name}/voz-de-epona/exports". Autorize a substituição ou renomeie antes de exportar.`
        );
      }
    }

    const fh = await exportDir.getFileHandle(outFilename, { create: true });
    const writable = await fh.createWritable();
    let writtenBytes = 0;
    try {
      await writable.write(header.buffer.slice(header.byteOffset, header.byteOffset + header.byteLength) as ArrayBuffer);
      writtenBytes += header.byteLength;
      for (let i = 0; i < slices.length; i++) {
        const s = slices[i];
        const blob = await readSegmentFile(s.seg);
        const pcmChunk = await blob.slice(s.dataOffset, s.dataOffset + s.dataLen).arrayBuffer();
        await writable.write(pcmChunk);
        writtenBytes += pcmChunk.byteLength;
        params.onProgress?.(Math.round(((i + 1) / slices.length) * 100));
      }
      await writable.close();
      return {
        filename: outFilename,
        format,
        writtenBytes,
        destination: `Pasta "${folder.name}/voz-de-epona/exports"`,
      };
    } catch (err) {
      await writable.abort?.().catch(() => {});
      throw err;
    }
  }

  // Fallback for Safari / iOS / Firefox / browsers without writable folder picker:
  // assemble Blob parts lazily (Blob references file/slice handles cleanly without duplicating PCM arrays when OPFS-backed!)
  const parts: BlobPart[] = [header as unknown as BlobPart];
  let writtenBytes = header.byteLength;
  for (let i = 0; i < slices.length; i++) {
    const s = slices[i];
    const blob = await readSegmentFile(s.seg);
    const slice = blob.slice(s.dataOffset, s.dataOffset + s.dataLen);
    parts.push(slice);
    writtenBytes += s.dataLen;
    params.onProgress?.(Math.round(((i + 1) / slices.length) * 100));
  }
  const combined = new Blob(parts, { type: 'audio/wav' });
  const url = URL.createObjectURL(combined);
  const a = document.createElement('a');
  a.href = url;
  a.download = outFilename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);

  return {
    filename: outFilename,
    format,
    writtenBytes,
    destination: 'Download convencional do navegador',
  };
}

/**
 * Deletes only the locally stored segments/checkpoints for the specified job
 * after explicit user confirmation. Never touches other users' or jobs' files.
 */
export async function deleteDeviceStoredJob(jobId: string): Promise<void> {
  const folder = await restoreSavedFolderHandle();
  if (folder && (await queryFolderPermissionState(folder, false)) === 'granted') {
    try {
      const jobsDir = await ensureSubdir(folder, ['voz-de-epona', 'jobs']);
      if (jobsDir.removeEntry) {
        await jobsDir.removeEntry(jobId, { recursive: true }).catch(() => {});
      }
    } catch {
      // ignore missing dir
    }
  }
  const opfsRoot = await getOpfsRoot();
  if (opfsRoot) {
    try {
      const jobsDir = await ensureSubdir(opfsRoot, ['voz-de-epona', 'jobs']);
      if (jobsDir.removeEntry) {
        await jobsDir.removeEntry(jobId, { recursive: true }).catch(() => {});
      }
    } catch {
      // ignore missing dir
    }
  }
  await idbDeleteJobData(jobId);
}

export async function getDeviceStoredJobRecord(
  jobId: string
): Promise<DeviceStoredJobRecord | null> {
  const rec = await idbGet<DeviceStoredJobRecord>(STORE_JOBS, jobId);
  if (!rec) return null;
  const deviceId = getOrCreateDeviceId();
  if (rec.deviceId && rec.deviceId !== deviceId) return null;
  return rec;
}

