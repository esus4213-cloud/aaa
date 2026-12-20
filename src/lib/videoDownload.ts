import { useCallback, useRef, useState } from 'react';
import { parseSafeJsonResponse } from './apiHelper';
import type { DownloadProgress } from './download';

export class VideoDownloadError extends Error {
  statusCode?: number;

  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = 'VideoDownloadError';
    this.statusCode = statusCode;
  }
}

const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MiB per Range slice (safe under Cloud Run 32 MiB & proxy limits)
const SUB_BLOB_CHUNK_BATCH = 8; // 32 MiB per sub-Blob so typed arrays are freed promptly
const MAX_BLOB_DOWNLOAD_BYTES = 1536 * 1024 * 1024; // 1.5 GiB
const MAX_CHUNK_RETRIES = 5;

interface ResumableVideoSession {
  sizeBytes: number;
  fileName: string;
  loadedBytes: number;
  subBlobs: Blob[];
  pendingChunks: Uint8Array[];
}

const resumableVideoSessions = new Map<string, ResumableVideoSession>();

function sanitizeClientMp4Filename(title: string): string {
  const cleaned = (title || 'audiolivro_video')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return `${cleaned || 'audiolivro_video'}.mp4`;
}

function parseFilenameFromContentDisposition(header: string | null): string | null {
  if (!header) return null;
  const utf8Match = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match && utf8Match[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      // fallback
    }
  }
  const quotedMatch = header.match(/filename="([^"]+)"/i) || header.match(/filename=([^;]+)/i);
  if (quotedMatch && quotedMatch[1]) {
    return quotedMatch[1].trim();
  }
  return null;
}

function triggerBrowserFileDownload(href: string, fileName: string, revokeAfter: boolean): void {
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();

  setTimeout(() => {
    if (anchor.parentNode) {
      anchor.parentNode.removeChild(anchor);
    }
  }, 2000);

  if (revokeAfter) {
    setTimeout(() => {
      URL.revokeObjectURL(href);
    }, 90_000);
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Download interrompido', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Download interrompido', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchRangeChunkWithRetry(params: {
  url: string;
  start: number;
  end: number;
  signal?: AbortSignal;
}): Promise<{ data: Uint8Array; fileNameFromHeader: string | null; fullResponse: boolean }> {
  const { url, start, end, signal } = params;
  const expectedSliceLen = end - start + 1;
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_CHUNK_RETRIES; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('Download interrompido', 'AbortError');
    }

    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { Range: `bytes=${start}-${end}` },
        cache: 'no-store',
        signal,
      });

      if (!res.ok) {
        const parsed = await parseSafeJsonResponse<{ error?: string }>(res, {
          url,
          method: 'GET',
        });
        const msg =
          parsed.errorText ||
          parsed.data?.error ||
          `Falha HTTP ${res.status} ao transferir parte do vídeo MP4.`;
        const nonRetryable =
          res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
        const err = new VideoDownloadError(msg, res.status);
        if (nonRetryable || attempt === MAX_CHUNK_RETRIES) {
          throw err;
        }
        lastError = err;
        const waitMs =
          res.status === 429
            ? Math.min(12_000, (parsed.retryAfterMs || 2500) * attempt)
            : 600 * attempt;
        await sleepAbortable(waitMs, signal);
        continue;
      }

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (contentType && !contentType.includes('video') && !contentType.includes('octet-stream')) {
        const isHtml = contentType.includes('text/html');
        throw new VideoDownloadError(
          isHtml
            ? `Servidor retornou HTML inesperado (HTTP ${res.status}) em vez do fluxo MP4.`
            : 'O servidor não retornou um arquivo MP4 válido.',
          res.status
        );
      }

      const buf = new Uint8Array(await res.arrayBuffer());
      const fileNameFromHeader = parseFilenameFromContentDisposition(
        res.headers.get('content-disposition')
      );

      if (res.status === 200) {
        return { data: buf, fileNameFromHeader, fullResponse: true };
      }

      if (buf.byteLength !== expectedSliceLen) {
        const err = new VideoDownloadError(
          `Bloco de vídeo incompleto (${buf.byteLength} de ${expectedSliceLen} bytes).`,
          res.status
        );
        if (attempt === MAX_CHUNK_RETRIES) throw err;
        lastError = err;
        await sleepAbortable(600 * attempt, signal);
        continue;
      }

      return { data: buf, fileNameFromHeader, fullResponse: false };
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      if (
        err instanceof VideoDownloadError &&
        err.statusCode &&
        err.statusCode < 500 &&
        err.statusCode !== 429 &&
        err.statusCode !== 408
      ) {
        throw err;
      }
      lastError = err;
      if (attempt < MAX_CHUNK_RETRIES) {
        await sleepAbortable(700 * attempt, signal);
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new VideoDownloadError('Falha de rede durante o download do vídeo MP4.');
}

async function tryDirectFilePickerStream(params: {
  downloadUrl: string;
  fileName: string;
  expectedTotalBytes: number;
  onProgress?: (progress: DownloadProgress) => void;
  signal?: AbortSignal;
}): Promise<{ usedPicker: boolean; fileName: string; sizeBytes: number }> {
  const { downloadUrl, fileName, expectedTotalBytes, onProgress, signal } = params;
  const win = window as unknown as {
    showSaveFilePicker?: (opts: unknown) => Promise<{
      createWritable: () => Promise<{
        write: (data: BufferSource) => Promise<void>;
        close: () => Promise<void>;
        abort: () => Promise<void>;
      }>;
    }>;
  };

  let isTopWindow = false;
  try {
    isTopWindow = window.self === window.top;
  } catch {
    isTopWindow = false;
  }

  if (!isTopWindow || typeof win.showSaveFilePicker !== 'function') {
    return { usedPicker: false, fileName, sizeBytes: 0 };
  }

  let handle: Awaited<ReturnType<NonNullable<typeof win.showSaveFilePicker>>>;
  try {
    handle = await win.showSaveFilePicker({
      suggestedName: fileName,
      types: [{ description: 'Vídeo MP4', accept: { 'video/mp4': ['.mp4'] } }],
    });
  } catch (err) {
    const name = (err as Error)?.name;
    if (name === 'AbortError') {
      throw new DOMException('Download interrompido', 'AbortError');
    }
    return { usedPicker: false, fileName, sizeBytes: 0 };
  }

  const writable = await handle.createWritable();
  let writtenBytes = 0;
  let resolvedName = fileName;

  try {
    onProgress?.({
      loadedBytes: 0,
      totalBytes: expectedTotalBytes,
      percent: 0,
    });

    while (writtenBytes < expectedTotalBytes) {
      const start = writtenBytes;
      const end = Math.min(expectedTotalBytes - 1, start + CHUNK_SIZE_BYTES - 1);
      const chunkRes = await fetchRangeChunkWithRetry({
        url: downloadUrl,
        start,
        end,
        signal,
      });

      if (chunkRes.fileNameFromHeader) {
        resolvedName = chunkRes.fileNameFromHeader;
      }

      await writable.write(chunkRes.data as unknown as BufferSource);
      writtenBytes += chunkRes.data.byteLength;

      onProgress?.({
        loadedBytes: writtenBytes,
        totalBytes: expectedTotalBytes,
        percent: Math.min(100, Math.round((writtenBytes / expectedTotalBytes) * 100)),
      });

      if (chunkRes.fullResponse) break;
    }

    if (writtenBytes !== expectedTotalBytes) {
      throw new VideoDownloadError(
        `Transferência incompleta (${writtenBytes} de ${expectedTotalBytes} bytes gravados).`
      );
    }

    await writable.close();
    return { usedPicker: true, fileName: resolvedName, sizeBytes: writtenBytes };
  } catch (err) {
    try {
      await writable.abort();
    } catch {
      // ignore
    }
    throw err;
  }
}

export async function downloadVideoMp4(params: {
  videoId: string;
  title?: string;
  onProgress?: (progress: DownloadProgress) => void;
  signal?: AbortSignal;
}): Promise<{ fileName: string; sizeBytes: number }> {
  const { videoId, title, onProgress, signal } = params;

  const verifyUrl = `/api/videos/${videoId}/verify-download`;
  let verifyRes: Response | null = null;
  let verifyParsed: Awaited<
    ReturnType<
      typeof parseSafeJsonResponse<{
        ready?: boolean;
        fileName?: string;
        sizeBytes?: number;
        error?: string;
      }>
    >
  > | null = null;

  for (let attempt = 1; attempt <= 3; attempt++) {
    verifyRes = await fetch(verifyUrl, {
      method: 'GET',
      cache: 'no-store',
      signal,
    });
    verifyParsed = await parseSafeJsonResponse<{
      ready?: boolean;
      fileName?: string;
      sizeBytes?: number;
      error?: string;
    }>(verifyRes, { url: verifyUrl, method: 'GET' });
    if (verifyRes.status === 429 && attempt < 3) {
      await sleepAbortable(2500 * attempt, signal);
      continue;
    }
    break;
  }

  const verifyBody = verifyParsed?.data ?? null;

  if (!verifyRes?.ok || !verifyBody?.ready) {
    throw new VideoDownloadError(
      verifyParsed?.errorText ||
        verifyBody?.error ||
        'O vídeo MP4 não passou na verificação de integridade para download.',
      verifyRes?.status
    );
  }

  const expectedTotalBytes = Number(verifyBody.sizeBytes || 0);
  if (!Number.isFinite(expectedTotalBytes) || expectedTotalBytes < 1024) {
    throw new VideoDownloadError('Arquivo MP4 final inválido ou vazio para download.');
  }

  let fileName = verifyBody.fileName || sanitizeClientMp4Filename(title || 'audiolivro_video');
  const downloadUrl = `/api/videos/${videoId}/download`;

  // For large MP4s (> 128 MB) in top-level Desktop Chromium, try direct disk streaming first
  if (expectedTotalBytes > 128 * 1024 * 1024) {
    const pickerRes = await tryDirectFilePickerStream({
      downloadUrl,
      fileName,
      expectedTotalBytes,
      onProgress,
      signal,
    });
    if (pickerRes.usedPicker) {
      return { fileName: pickerRes.fileName, sizeBytes: pickerRes.sizeBytes };
    }
  }

  // Small MP4 (<= 4 MiB): single verified GET
  if (expectedTotalBytes <= CHUNK_SIZE_BYTES) {
    resumableVideoSessions.delete(videoId);
    const res = await fetch(downloadUrl, { method: 'GET', cache: 'no-store', signal });
    if (!res.ok) {
      const parsed = await parseSafeJsonResponse<{ error?: string }>(res, {
        url: downloadUrl,
        method: 'GET',
      });
      throw new VideoDownloadError(
        parsed.errorText || parsed.data?.error || `Falha HTTP ${res.status} ao baixar o MP4.`,
        res.status
      );
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (contentType && !contentType.includes('video') && !contentType.includes('octet-stream')) {
      throw new VideoDownloadError('O servidor não retornou um fluxo MP4 válido.', res.status);
    }

    fileName =
      parseFilenameFromContentDisposition(res.headers.get('content-disposition')) || fileName;
    const expectedLength = Number(res.headers.get('content-length') || expectedTotalBytes || 0);

    let blob: Blob;
    if (res.body) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let loadedBytes = 0;

      onProgress?.({
        loadedBytes: 0,
        totalBytes: expectedLength,
        percent: expectedLength > 0 ? 0 : null,
      });

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          loadedBytes += value.byteLength;
          onProgress?.({
            loadedBytes,
            totalBytes: expectedLength,
            percent:
              expectedLength > 0
                ? Math.min(100, Math.round((loadedBytes / expectedLength) * 100))
                : null,
          });
        }
      }

      if (expectedLength > 0 && loadedBytes !== expectedLength) {
        throw new VideoDownloadError(
          `Transferência incompleta (${loadedBytes} de ${expectedLength} bytes recebidos).`
        );
      }

      blob = new Blob(chunks as BlobPart[], { type: 'video/mp4' });
    } else {
      const buf = await res.arrayBuffer();
      onProgress?.({
        loadedBytes: buf.byteLength,
        totalBytes: buf.byteLength,
        percent: 100,
      });
      blob = new Blob([buf], { type: 'video/mp4' });
    }

    const objectUrl = URL.createObjectURL(blob);
    triggerBrowserFileDownload(objectUrl, fileName, true);
    return { fileName, sizeBytes: blob.size };
  }

  if (expectedTotalBytes > MAX_BLOB_DOWNLOAD_BYTES) {
    throw new VideoDownloadError(
      'Este vídeo MP4 excede 1.5 GiB para montagem em memória no navegador. Use um navegador desktop fora do modo embutido para salvar direto em disco.'
    );
  }

  // Resumable 4 MiB HTTP 206 Range chunk transfer (works reliably under Cloud Run 32 MiB cap, Android, & iframes)
  let session = resumableVideoSessions.get(videoId);
  if (!session || session.sizeBytes !== expectedTotalBytes) {
    session = {
      sizeBytes: expectedTotalBytes,
      fileName,
      loadedBytes: 0,
      subBlobs: [],
      pendingChunks: [],
    };
    resumableVideoSessions.set(videoId, session);
  }

  onProgress?.({
    loadedBytes: session.loadedBytes,
    totalBytes: expectedTotalBytes,
    percent: Math.min(100, Math.round((session.loadedBytes / expectedTotalBytes) * 100)),
  });

  while (session.loadedBytes < expectedTotalBytes) {
    const start = session.loadedBytes;
    const end = Math.min(expectedTotalBytes - 1, start + CHUNK_SIZE_BYTES - 1);

    const chunkRes = await fetchRangeChunkWithRetry({
      url: downloadUrl,
      start,
      end,
      signal,
    });

    if (chunkRes.fileNameFromHeader) {
      session.fileName = chunkRes.fileNameFromHeader;
      fileName = chunkRes.fileNameFromHeader;
    }

    if (chunkRes.fullResponse) {
      session.subBlobs = [new Blob([chunkRes.data as BlobPart], { type: 'video/mp4' })];
      session.pendingChunks = [];
      session.loadedBytes = chunkRes.data.byteLength;
      onProgress?.({
        loadedBytes: session.loadedBytes,
        totalBytes: expectedTotalBytes,
        percent: 100,
      });
      break;
    }

    session.pendingChunks.push(chunkRes.data);
    session.loadedBytes += chunkRes.data.byteLength;

    if (session.pendingChunks.length >= SUB_BLOB_CHUNK_BATCH) {
      session.subBlobs.push(new Blob(session.pendingChunks as BlobPart[], { type: 'video/mp4' }));
      session.pendingChunks = [];
    }

    onProgress?.({
      loadedBytes: session.loadedBytes,
      totalBytes: expectedTotalBytes,
      percent: Math.min(100, Math.round((session.loadedBytes / expectedTotalBytes) * 100)),
    });
  }

  if (session.loadedBytes !== expectedTotalBytes) {
    throw new VideoDownloadError(
      `Transferência incompleta (${session.loadedBytes} de ${expectedTotalBytes} bytes recebidos). Clique novamente para retomar.`
    );
  }

  const finalParts: BlobPart[] = [...session.subBlobs];
  if (session.pendingChunks.length > 0) {
    finalParts.push(new Blob(session.pendingChunks as BlobPart[], { type: 'video/mp4' }));
  }

  const blob = new Blob(finalParts, { type: 'video/mp4' });
  session.subBlobs = [];
  session.pendingChunks = [];
  resumableVideoSessions.delete(videoId);

  if (blob.size !== expectedTotalBytes) {
    throw new VideoDownloadError(
      `Tamanho final montado (${blob.size} bytes) diverge do arquivo MP4 no servidor (${expectedTotalBytes} bytes).`
    );
  }

  const objectUrl = URL.createObjectURL(blob);
  triggerBrowserFileDownload(objectUrl, fileName, true);
  return { fileName, sizeBytes: blob.size };
}

export interface VideoDownloadState {
  downloadingVideoId: string | null;
  progress: DownloadProgress | null;
  error: { videoId: string; message: string } | null;
  completedFileName: string | null;
  startDownload: (videoId: string, title?: string) => Promise<string | null>;
  cancelDownload: () => void;
  clearError: () => void;
}

export function useVideoDownload(): VideoDownloadState {
  const [downloadingVideoId, setDownloadingVideoId] = useState<string | null>(null);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [error, setError] = useState<{ videoId: string; message: string } | null>(null);
  const [completedFileName, setCompletedFileName] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const startDownload = useCallback(async (videoId: string, title?: string): Promise<string | null> => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setError(null);
    setCompletedFileName(null);
    setDownloadingVideoId(videoId);
    setProgress({ loadedBytes: 0, totalBytes: 0, percent: 0 });

    try {
      const result = await downloadVideoMp4({
        videoId,
        title,
        signal: controller.signal,
        onProgress: (p) => setProgress(p),
      });
      setCompletedFileName(result.fileName);
      return result.fileName;
    } catch (err) {
      const isAbort = (err as Error)?.name === 'AbortError';
      const msg = isAbort
        ? 'Download do vídeo interrompido. Clique em baixar novamente para retomar.'
        : err instanceof Error
          ? err.message
          : 'Não foi possível concluir o download do vídeo MP4.';
      setError({ videoId, message: msg });
      return null;
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setDownloadingVideoId(null);
    }
  }, []);

  const cancelDownload = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const clearError = useCallback(() => {
    setError(null);
    setCompletedFileName(null);
  }, []);

  return {
    downloadingVideoId,
    progress,
    error,
    completedFileName,
    startDownload,
    cancelDownload,
    clearError,
  };
}
