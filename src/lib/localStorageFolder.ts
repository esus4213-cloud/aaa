/**
 * Real Browser File System Access API helper for saving finalized audiobooks
 * and checkpoint manifests directly to a user-selected local Windows folder
 * (Chrome / Edge desktop). Zero fake access: fails honestly with a clear
 * Portuguese message when the browser lacks support or denies permission.
 */
import { getOrCreateDeviceId } from './deviceIdentity';
import {
  isNativeDirectoryPickerAvailable,
  isRunningInIframe as checkRunningInIframe,
  selectWritableDirectory,
} from './folderPicker';

export interface BrowserStorageEstimate {
  usageBytes: number;
  quotaBytes: number;
  freeBytes: number;
  supported: boolean;
}

export interface StreamToFolderProgress {
  writtenBytes: number;
  totalBytes: number | null;
  percent: number | null;
}

interface DirHandlePermissionDescriptor {
  mode?: 'read' | 'readwrite';
}

export interface LocalFolderHandleLike {
  name: string;
  queryPermission?: (desc?: DirHandlePermissionDescriptor) => Promise<PermissionState>;
  requestPermission?: (desc?: DirHandlePermissionDescriptor) => Promise<PermissionState>;
  getFileHandle: (
    name: string,
    options?: { create?: boolean }
  ) => Promise<{
    createWritable: () => Promise<{
      write: (data: BufferSource | Blob | string) => Promise<void>;
      close: () => Promise<void>;
      abort?: () => Promise<void>;
    }>;
  }>;
}

let cachedFolderHandle: LocalFolderHandleLike | null = null;

export function isFileSystemAccessSupported(): boolean {
  return isNativeDirectoryPickerAvailable();
}

export function isRunningInIframe(): boolean {
  return checkRunningInIframe();
}

export function canUseDirectoryPicker(): boolean {
  return isNativeDirectoryPickerAvailable();
}

export function getCachedLocalFolderName(): string | null {
  return cachedFolderHandle ? cachedFolderHandle.name : null;
}

export function clearCachedLocalFolder(): void {
  cachedFolderHandle = null;
}

export async function getBrowserStorageEstimate(): Promise<BrowserStorageEstimate> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.storage ||
    typeof navigator.storage.estimate !== 'function'
  ) {
    return { usageBytes: 0, quotaBytes: 0, freeBytes: 0, supported: false };
  }
  try {
    const est = await navigator.storage.estimate();
    const usageBytes = Math.max(0, Number(est.usage ?? 0));
    const quotaBytes = Math.max(0, Number(est.quota ?? 0));
    const freeBytes = Math.max(0, quotaBytes - usageBytes);
    return { usageBytes, quotaBytes, freeBytes, supported: true };
  } catch {
    return { usageBytes: 0, quotaBytes: 0, freeBytes: 0, supported: false };
  }
}

export async function ensureFolderReadWritePermission(
  handle: LocalFolderHandleLike
): Promise<boolean> {
  try {
    if (typeof handle.queryPermission === 'function') {
      const current = await handle.queryPermission({ mode: 'readwrite' });
      if (current === 'granted') return true;
    }
    if (typeof handle.requestPermission === 'function') {
      const next = await handle.requestPermission({ mode: 'readwrite' });
      return next === 'granted';
    }
    return true;
  } catch {
    return false;
  }
}

export async function pickLocalWindowsFolder(): Promise<LocalFolderHandleLike> {
  const handle = (await selectWritableDirectory({
    mode: 'readwrite',
    id: 'voz-de-epona-audiobooks',
  })) as unknown as LocalFolderHandleLike;
  const granted = await ensureFolderReadWritePermission(handle);
  if (!granted) {
    throw new Error('Permissão de leitura e gravação negada para a pasta selecionada.');
  }

  cachedFolderHandle = handle;
  return handle;
}

function sanitizeLocalFilename(raw: string): string {
  const cleaned = String(raw || 'audiolivro.mp3')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'audiolivro.mp3';
  }
  return cleaned.slice(0, 180);
}

/**
 * Streams an HTTP audio endpoint directly into a file inside the user-selected
 * Windows folder without loading the whole audiobook into RAM.
 * Refuses to silently overwrite existing files unless allowOverwrite is true.
 */
export async function streamUrlToLocalFolder(params: {
  url: string;
  filename: string;
  dirHandle?: LocalFolderHandleLike | null;
  allowOverwrite?: boolean;
  manifestData?: Record<string, unknown> | null;
  onProgress?: (progress: StreamToFolderProgress) => void;
}): Promise<{
  folderName: string;
  filename: string;
  writtenBytes: number;
  manifestWritten: boolean;
}> {
  const dirHandle =
    params.dirHandle || cachedFolderHandle || (await pickLocalWindowsFolder());

  const granted = await ensureFolderReadWritePermission(dirHandle);
  if (!granted) {
    throw new Error('Permissão de gravação na pasta do Windows foi revogada.');
  }

  const safeFilename = sanitizeLocalFilename(params.filename);

  // Protect against silent overwrite of an existing audiobook file
  if (!params.allowOverwrite) {
    let exists = false;
    try {
      await dirHandle.getFileHandle(safeFilename, { create: false });
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      throw new Error(
        `Já existe um arquivo chamado "${safeFilename}" na pasta "${dirHandle.name}". Renomeie ou autorize a substituição antes de salvar.`
      );
    }
  }

  const response = await fetch(params.url, {
    headers: { 'X-Epona-Device-Id': getOrCreateDeviceId() },
  });
  if (!response.ok) {
    throw new Error(`Falha ao obter áudio do servidor (HTTP ${response.status}).`);
  }
  if (!response.body) {
    throw new Error('O navegador não expôs o fluxo de streaming para gravação direta.');
  }

  const contentLengthHeader = response.headers.get('content-length');
  const totalBytes =
    contentLengthHeader && Number.isFinite(Number(contentLengthHeader))
      ? Number(contentLengthHeader)
      : null;

  const fileHandle = await dirHandle.getFileHandle(safeFilename, { create: true });
  const writable = await fileHandle.createWritable();
  const reader = response.body.getReader();
  let writtenBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        await writable.write(value as BufferSource);
        writtenBytes += value.byteLength;
        params.onProgress?.({
          writtenBytes,
          totalBytes,
          percent:
            totalBytes && totalBytes > 0
              ? Math.min(100, Math.round((writtenBytes / totalBytes) * 100))
              : null,
        });
      }
    }
    await writable.close();
  } catch (err) {
    try {
      await writable.abort?.();
    } catch {
      // ignore abort cleanup
    }
    throw err;
  }

  let manifestWritten = false;
  if (params.manifestData) {
    try {
      const manifestName = `${safeFilename}.checkpoint.json`;
      const manifestHandle = await dirHandle.getFileHandle(manifestName, { create: true });
      const manifestWritable = await manifestHandle.createWritable();
      await manifestWritable.write(
        JSON.stringify(
          {
            ...params.manifestData,
            savedAt: new Date().toISOString(),
            savedFilename: safeFilename,
            savedBytes: writtenBytes,
            folderName: dirHandle.name,
          },
          null,
          2
        )
      );
      await manifestWritable.close();
      manifestWritten = true;
    } catch {
      manifestWritten = false;
    }
  }

  return {
    folderName: dirHandle.name,
    filename: safeFilename,
    writtenBytes,
    manifestWritten,
  };
}
