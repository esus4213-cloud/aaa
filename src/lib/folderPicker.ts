/**
 * Centralized Universal Folder Selection & Embedded-Context Storage Helper
 * for Voz de Epona.
 *
 * ALL calls to `window.showDirectoryPicker` across the entire application MUST
 * live strictly in this module so cross-origin iframes (such as Google AI
 * Studio previews) never throw:
 *   "Failed to execute 'showDirectoryPicker' on 'Window': Cross origin sub frames aren't allowed to show a file picker."
 *
 * - Top-level secure Chromium contexts use the native File System Access API.
 * - Cross-origin iframes, insecure contexts, or browsers without FSA fall back
 *   SYNCHRONOUSLY inside the user click gesture to `<input type="file" multiple webkitdirectory />`,
 *   preserving `webkitRelativePath` directory structure.
 */

export interface SelectedFolderEntry {
  file: File;
  relativePath: string;
}

export interface DirectoryHandleLike {
  name: string;
  queryPermission?: (desc?: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (desc?: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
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
  getDirectoryHandle?: (
    name: string,
    options?: { create?: boolean }
  ) => Promise<DirectoryHandleLike>;
  values?: () => AsyncIterable<{
    kind: 'file' | 'directory';
    name: string;
    getFile?: () => Promise<File>;
    values?: () => AsyncIterable<unknown>;
  }>;
}

export interface SelectedFolderResult {
  mode: 'native_fsa' | 'fallback_input';
  folderName: string;
  entries: SelectedFolderEntry[];
  directoryHandle: DirectoryHandleLike | null;
}

export interface FolderPickerEnvironment {
  isTopLevel: boolean;
  inIframe: boolean;
  isSecureContext: boolean;
  hasNativeApi: boolean;
  nativePickerAvailable: boolean;
  reason: 'ready' | 'iframe' | 'insecure_context' | 'unsupported_browser';
  message: string;
}

export class FolderPickerRestrictedError extends Error {
  readonly code: 'IFRAME_RESTRICTED' | 'INSECURE_CONTEXT' | 'UNSUPPORTED' | 'SECURITY_ERROR';

  constructor(
    code: FolderPickerRestrictedError['code'],
    message: string
  ) {
    super(message);
    this.name = 'FolderPickerRestrictedError';
    this.code = code;
  }
}

/**
 * Exact top-level window check. Returns `false` if inside a cross-origin
 * iframe where accessing `window.top` throws SecurityError.
 */
export function isTopLevelWindow(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self === window.top;
  } catch {
    return false;
  }
}

export function isRunningInIframe(): boolean {
  if (typeof window === 'undefined') return false;
  return !isTopLevelWindow();
}

export function hasNativeDirectoryPickerApi(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker ===
      'function'
  );
}

export function isSecureContextAvailable(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(window.isSecureContext);
}

export function getFolderPickerEnvironment(): FolderPickerEnvironment {
  const isTopLevel = isTopLevelWindow();
  const inIframe = !isTopLevel;
  const isSecureContext = isSecureContextAvailable();
  const hasNativeApi = hasNativeDirectoryPickerApi();

  if (inIframe) {
    return {
      isTopLevel,
      inIframe,
      isSecureContext,
      hasNativeApi,
      nativePickerAvailable: false,
      reason: 'iframe',
      message:
        'Aplicativo em janela incorporada (iframe): o seletor alternativo de pasta será usado automaticamente sem bloquear a recuperação.',
    };
  }
  if (!isSecureContext) {
    return {
      isTopLevel,
      inIframe,
      isSecureContext,
      hasNativeApi,
      nativePickerAvailable: false,
      reason: 'insecure_context',
      message:
        'Contexto sem HTTPS seguro: utilizando importação alternativa de pasta/arquivos.',
    };
  }
  if (!hasNativeApi) {
    return {
      isTopLevel,
      inIframe,
      isSecureContext,
      hasNativeApi,
      nativePickerAvailable: false,
      reason: 'unsupported_browser',
      message:
        'Este navegador não possui File System Access API nativa: utilizando importação alternativa compatível.',
    };
  }

  return {
    isTopLevel,
    inIframe,
    isSecureContext,
    hasNativeApi,
    nativePickerAvailable: true,
    reason: 'ready',
    message: 'Acesso direto a pastas disponível (Chrome / Edge em janela independente HTTPS).',
  };
}

export function isNativeDirectoryPickerAvailable(): boolean {
  return getFolderPickerEnvironment().nativePickerAvailable;
}

/**
 * Resolves the real published/configured app URL for "ABRIR VOZ DE EPONA EM NOVA ABA".
 * Never invents an internal iframe URL or accepts non-http(s) schemes.
 */
export function getStandaloneAppUrl(serverAppUrl?: string | null): string {
  const isValidHttpUrl = (raw?: string | null): string | null => {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === 'MY_APP_URL') return null;
    try {
      const u = new URL(trimmed);
      if (u.protocol === 'https:' || u.protocol === 'http:') {
        return u.toString();
      }
    } catch {
      return null;
    }
    return null;
  };

  const fromServer = isValidHttpUrl(serverAppUrl);
  if (fromServer) return fromServer;

  if (typeof window !== 'undefined') {
    const fromLocation = isValidHttpUrl(window.location.href);
    if (fromLocation) return fromLocation;
  }
  return '/';
}

/**
 * Sanitizes a browser-supplied relative path (e.g. `webkitRelativePath`) so
 * subdirectories are preserved safely with zero path traversal or control chars.
 */
export function sanitizeClientRelativePath(rawPath: string, fallbackName: string): string {
  const normalized = String(rawPath || fallbackName || 'arquivo.bin')
    .replace(/\\/g, '/')
    .replace(/\0/g, '');
  const parts = normalized
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
    .map((seg) =>
      seg
        .replace(/^[a-zA-Z]:/, '')
        .replace(/[<>:"|?*\x00-\x1f]/g, '_')
        .slice(0, 120)
    )
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');

  if (parts.length === 0) {
    return String(fallbackName || 'arquivo.bin')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .slice(0, 120);
  }
  return parts.join('/');
}

/**
 * Recursively traverses a native `FileSystemDirectoryHandle` preserving
 * relative paths without loading full audio file bytes into RAM.
 */
export async function importFromDirectoryHandle(
  directoryHandle: DirectoryHandleLike,
  prefix = ''
): Promise<SelectedFolderResult> {
  const entries: SelectedFolderEntry[] = [];

  const walk = async (handle: DirectoryHandleLike, relPrefix: string) => {
    if (typeof handle.values !== 'function') return;
    for await (const item of handle.values()) {
      const nextRel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      if (item.kind === 'file' && typeof item.getFile === 'function') {
        const file = await item.getFile();
        entries.push({
          file,
          relativePath: sanitizeClientRelativePath(nextRel, file.name),
        });
      } else if (item.kind === 'directory') {
        await walk(item as unknown as DirectoryHandleLike, nextRel);
      }
    }
  };

  await walk(directoryHandle, prefix || directoryHandle.name);

  return {
    mode: 'native_fsa',
    folderName: directoryHandle.name || 'Pasta selecionada',
    entries,
    directoryHandle,
  };
}

function filesToFolderResult(files: FileList | File[]): SelectedFolderResult | null {
  const list = Array.from(files || []);
  if (list.length === 0) return null;

  const entries: SelectedFolderEntry[] = list.map((file) => {
    const rawRel =
      (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    return {
      file,
      relativePath: sanitizeClientRelativePath(rawRel, file.name),
    };
  });

  const firstRel = entries[0]?.relativePath || '';
  const folderName = firstRel.includes('/') ? firstRel.split('/')[0] : 'Arquivos importados';

  return {
    mode: 'fallback_input',
    folderName,
    entries,
    directoryHandle: null,
  };
}

export interface FallbackFolderInputOptions {
  /** Existing `<input type="file" multiple webkitdirectory />` element if mounted in React. */
  inputElement?: HTMLInputElement | null;
  /** Optional callback triggered if the user opens the fallback picker. */
  onFallbackUsed?: (reason: string) => void;
}

/**
 * Opens a standard `<input type="file" multiple webkitdirectory />` picker
 * SYNCHRONOUSLY inside the current user gesture so browsers never drop user
 * activation inside iframes or non-FSA browsers.
 */
export function openFallbackFolderInput(
  options?: FallbackFolderInputOptions
): Promise<SelectedFolderResult | null> {
  return new Promise((resolve) => {
    if (typeof document === 'undefined') {
      resolve(null);
      return;
    }

    const useExisting = Boolean(options?.inputElement);
    const input = options?.inputElement ?? document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.setAttribute('webkitdirectory', '');
    input.setAttribute('directory', '');
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    input.style.width = '1px';
    input.style.height = '1px';
    input.style.opacity = '0';
    input.value = '';

    let settled = false;
    const cleanup = () => {
      input.removeEventListener('change', onChange);
      input.removeEventListener('cancel', onCancel);
      if (!useExisting && input.parentNode) {
        input.parentNode.removeChild(input);
      }
    };

    const finish = (result: SelectedFolderResult | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onChange = () => {
      finish(input.files ? filesToFolderResult(input.files) : null);
    };

    const onCancel = () => {
      finish(null);
    };

    input.addEventListener('change', onChange, { once: true });
    input.addEventListener('cancel', onCancel, { once: true });

    if (!useExisting) {
      document.body.appendChild(input);
    }

    // Triggered synchronously inside user click — zero preceding awaits!
    try {
      input.click();
    } catch {
      finish(null);
    }
  });
}

/**
 * Fallback helper invoked after a `SecurityError` from `showDirectoryPicker`
 * (never retries `showDirectoryPicker`).
 */
export function showFolderImportFallback(
  options?: FallbackFolderInputOptions
): Promise<SelectedFolderResult | null> {
  options?.onFallbackUsed?.(
    'O navegador restringiu o seletor nativo de pastas (SecurityError). Usando importação alternativa compatível.'
  );
  return openFallbackFolderInput(options);
}

/**
 * Universal folder selector for RECUPERAR PRODUÇÃO.
 *
 * CRITICAL: Environment detection and fallback triggering happen SYNCHRONOUSLY
 * before any `await`, preserving user click activation in iframes (including
 * Google AI Studio) and never triggering `showDirectoryPicker` in cross-origin
 * sub-frames.
 */
export async function selectRecoveryFolder(
  options?: FallbackFolderInputOptions & { id?: string }
): Promise<SelectedFolderResult | null> {
  const env = getFolderPickerEnvironment();

  if (!env.nativePickerAvailable) {
    options?.onFallbackUsed?.(env.message);
    return openFallbackFolderInput(options);
  }

  try {
    const picker = (
      window as unknown as {
        showDirectoryPicker: (opts?: {
          id?: string;
          mode?: 'read' | 'readwrite';
        }) => Promise<DirectoryHandleLike>;
      }
    ).showDirectoryPicker;

    const directoryHandle = await picker({
      id: options?.id || 'voz-de-epona-recovery',
      mode: 'read',
    });

    return await importFromDirectoryHandle(directoryHandle);
  } catch (err) {
    const errObj = err as { name?: string };
    if (errObj?.name === 'AbortError') {
      return null;
    }
    if (errObj?.name === 'SecurityError') {
      return showFolderImportFallback(options);
    }
    throw err;
  }
}

/**
 * Centralized writable folder selector for Settings / Production / DeviceStorage.
 * Never invokes `showDirectoryPicker` inside a cross-origin iframe.
 */
export async function selectWritableDirectory(options?: {
  id?: string;
  mode?: 'read' | 'readwrite';
}): Promise<DirectoryHandleLike> {
  const env = getFolderPickerEnvironment();

  if (!env.nativePickerAvailable) {
    if (env.reason === 'iframe') {
      throw new FolderPickerRestrictedError(
        'IFRAME_RESTRICTED',
        'A seleção de pasta com permissão de gravação direta não é permitida pelo navegador dentro de uma visualização incorporada (iframe). Use "Abrir Voz de Epona em nova aba" para acesso direto à pasta local, ou continue usando OPFS/IndexedDB e download.'
      );
    }
    if (env.reason === 'insecure_context') {
      throw new FolderPickerRestrictedError(
        'INSECURE_CONTEXT',
        'A gravação direta em pastas locais requer contexto HTTPS seguro. O app continuará salvando internamente via OPFS/IndexedDB.'
      );
    }
    throw new FolderPickerRestrictedError(
      'UNSUPPORTED',
      'Este navegador não oferece suporte à seleção direta de pastas locais (File System Access API). Use Chrome ou Edge desktop no Windows ou baixe o arquivo normalmente.'
    );
  }

  try {
    const picker = (
      window as unknown as {
        showDirectoryPicker: (opts?: {
          id?: string;
          mode?: 'read' | 'readwrite';
        }) => Promise<DirectoryHandleLike>;
      }
    ).showDirectoryPicker;

    return await picker({
      id: options?.id || 'voz-de-epona-audiobooks',
      mode: options?.mode || 'readwrite',
    });
  } catch (err) {
    const errObj = err as { name?: string };
    if (errObj?.name === 'SecurityError') {
      throw new FolderPickerRestrictedError(
        'SECURITY_ERROR',
        'O navegador bloqueou o seletor nativo de pastas neste contexto (SecurityError). Abra o Voz de Epona em uma nova aba independente ou use o armazenamento interno (OPFS/IndexedDB).'
      );
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// OPFS + IndexedDB backup helpers for embedded/iframe recovery sessions
// ---------------------------------------------------------------------------

const RECOVERY_IDB_NAME = 'epona_recovery_manifests_v1';
const RECOVERY_IDB_STORE = 'projects';

function openRecoveryIdb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !window.indexedDB) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(RECOVERY_IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const idb = req.result;
        if (!idb.objectStoreNames.contains(RECOVERY_IDB_STORE)) {
          idb.createObjectStore(RECOVERY_IDB_STORE, { keyPath: 'projectId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export interface EmbeddedRecoveryManifest {
  projectId: string;
  title: string;
  folderName: string;
  savedAt: string;
  fileCount: number;
  totalBytes: number;
  opfsStoredCount: number;
  relativePathsSample: string[];
  hasProjectJson: boolean;
  hasCheckpoints: boolean;
  sourceMode: 'native_fsa' | 'fallback_input';
}

export async function saveRecoveryManifestToIndexedDb(
  manifest: EmbeddedRecoveryManifest
): Promise<boolean> {
  const idb = await openRecoveryIdb();
  if (!idb) return false;
  return new Promise((resolve) => {
    try {
      const tx = idb.transaction(RECOVERY_IDB_STORE, 'readwrite');
      tx.objectStore(RECOVERY_IDB_STORE).put(manifest);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export async function loadRecoveryManifestsFromIndexedDb(): Promise<
  EmbeddedRecoveryManifest[]
> {
  const idb = await openRecoveryIdb();
  if (!idb) return [];
  return new Promise((resolve) => {
    try {
      const tx = idb.transaction(RECOVERY_IDB_STORE, 'readonly');
      const req = tx.objectStore(RECOVERY_IDB_STORE).getAll();
      req.onsuccess = () => resolve((req.result as EmbeddedRecoveryManifest[]) || []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

/**
 * Saves a batch of imported recovery files inside the browser's private OPFS
 * preserving their relative directory structure (used automatically when
 * embedded or when direct disk write access is unavailable).
 */
export async function storeRecoveryBatchInOpfs(
  projectId: string,
  entries: SelectedFolderEntry[],
  maxBytesLimit = 128 * 1024 * 1024
): Promise<{ supported: boolean; storedCount: number; storedBytes: number }> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.storage ||
    typeof navigator.storage.getDirectory !== 'function'
  ) {
    return { supported: false, storedCount: 0, storedBytes: 0 };
  }

  let storedCount = 0;
  let storedBytes = 0;

  try {
    const root = (await navigator.storage.getDirectory()) as unknown as DirectoryHandleLike;
    if (typeof root.getDirectoryHandle !== 'function') {
      return { supported: false, storedCount: 0, storedBytes: 0 };
    }
    const baseDir = await root.getDirectoryHandle('voz-de-epona-recovery', { create: true });
    const safeProjectId = projectId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
    const projectDir = await baseDir.getDirectoryHandle!(safeProjectId, { create: true });

    for (const entry of entries) {
      if (storedBytes + entry.file.size > maxBytesLimit) break;
      const safeRel = sanitizeClientRelativePath(entry.relativePath, entry.file.name);
      const segments = safeRel.split('/');
      const fileName = segments.pop()!;
      let curDir = projectDir;
      for (const seg of segments) {
        if (typeof curDir.getDirectoryHandle !== 'function') break;
        curDir = await curDir.getDirectoryHandle(seg, { create: true });
      }
      const fh = await curDir.getFileHandle(fileName, { create: true });
      const writable = await fh.createWritable();
      await writable.write(entry.file);
      await writable.close();
      storedCount++;
      storedBytes += entry.file.size;
    }

    return { supported: true, storedCount, storedBytes };
  } catch {
    return { supported: true, storedCount, storedBytes };
  }
}
