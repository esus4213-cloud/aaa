import { useCallback, useRef, useState } from 'react';
import { parseSafeJsonResponse } from './apiHelper';
import { getOrCreateDeviceId } from './deviceIdentity';

export interface DownloadProgress {
  loadedBytes: number;
  totalBytes: number;
  percent: number | null;
}

export class AudiobookDownloadError extends Error {
  canReassemble: boolean;
  statusCode?: number;

  constructor(message: string, canReassemble = false, statusCode?: number) {
    super(message);
    this.name = 'AudiobookDownloadError';
    this.canReassemble = canReassemble;
    this.statusCode = statusCode;
  }
}

const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MiB per Range slice (safe under proxy limits & mobile memory)
const MAX_CHUNK_RETRIES = 3;

interface ResumableDownloadSession {
  sizeBytes: number;
  fileName: string;
  loadedBytes: number;
  chunks: Uint8Array[];
}

const resumableSessions = new Map<string, ResumableDownloadSession>();

function sanitizeClientFilename(title: string): string {
  const cleaned = (title || 'audiolivro')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return `${cleaned || 'audiolivro'}.mp3`;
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

async function parseErrorResponse(
  res: Response,
  fallbackMessage: string,
  url?: string
): Promise<{ message: string; canReassemble: boolean }> {
  const parsed = await parseSafeJsonResponse<{ error?: string; canReassemble?: boolean }>(res, {
    url,
    method: 'GET',
  });
  return {
    message: parsed.errorText || parsed.data?.error || fallbackMessage,
    canReassemble: Boolean(parsed.data?.canReassemble),
  };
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

function triggerBrowserFileDownload(blob: Blob, fileName: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();

  // Delayed cleanup preserves download handoff on Android Chrome & mobile WebViews
  setTimeout(() => {
    if (anchor.parentNode) {
      anchor.parentNode.removeChild(anchor);
    }
  }, 1500);

  setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 60_000);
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
        headers: {
          Range: `bytes=${start}-${end}`,
          'X-Epona-Device-Id': getOrCreateDeviceId(),
        },
        cache: 'no-store',
        signal,
      });

      if (!res.ok) {
        const parsed = await parseErrorResponse(
          res,
          `Falha HTTP ${res.status} ao transferir parte do audiolivro.`,
          url
        );
        const nonRetryable = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
        const err = new AudiobookDownloadError(parsed.message, parsed.canReassemble, res.status);
        if (nonRetryable || attempt === MAX_CHUNK_RETRIES) {
          throw err;
        }
        lastError = err;
        await sleepAbortable(500 * attempt, signal);
        continue;
      }

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (contentType && !contentType.includes('audio') && !contentType.includes('octet-stream')) {
        const isHtml = contentType.includes('text/html');
        console.error('[VozDeEpona][Download]', {
          url,
          status: res.status,
          contentType,
          isHtml,
        });
        throw new AudiobookDownloadError(
          isHtml
            ? `Servidor retornou HTML inesperado (HTTP ${res.status}) em vez do fluxo MP3 ao baixar.`
            : 'O servidor não retornou um fluxo de áudio MP3 válido.',
          true,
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
        const err = new AudiobookDownloadError(
          `Bloco de áudio incompleto (${buf.byteLength} de ${expectedSliceLen} bytes).`,
          false,
          res.status
        );
        if (attempt === MAX_CHUNK_RETRIES) throw err;
        lastError = err;
        await sleepAbortable(500 * attempt, signal);
        continue;
      }

      return { data: buf, fileNameFromHeader, fullResponse: false };
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        throw err;
      }
      if (err instanceof AudiobookDownloadError && err.statusCode && err.statusCode < 500) {
        throw err;
      }
      lastError = err;
      if (attempt < MAX_CHUNK_RETRIES) {
        await sleepAbortable(500 * attempt, signal);
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new AudiobookDownloadError('Falha de rede durante o download do audiolivro.', false);
}

export async function downloadAudiobookMp3(params: {
  jobId: string;
  bookTitle?: string;
  onProgress?: (progress: DownloadProgress) => void;
  signal?: AbortSignal;
}): Promise<{ fileName: string; sizeBytes: number }> {
  const { jobId, bookTitle, onProgress, signal } = params;

  // 1. Pre-flight verification so HTML/JSON errors never silently download as broken MP3 files
  const verifyUrl = `/api/jobs/${jobId}/verify-download`;
  let verifyRes: Response;
  try {
    verifyRes = await fetch(verifyUrl, {
      method: 'GET',
      headers: { 'X-Epona-Device-Id': getOrCreateDeviceId() },
      cache: 'no-store',
      signal,
    });
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') throw err;
    throw new AudiobookDownloadError(
      `Falha de conexão ao verificar download (${verifyUrl}): ${(err as Error)?.message || 'servidor indisponível'}.`,
      false,
      0
    );
  }

  const verifyParsed = await parseSafeJsonResponse<{
    ready?: boolean;
    fileName?: string;
    sizeBytes?: number;
    error?: string;
    canReassemble?: boolean;
  }>(verifyRes, { url: verifyUrl, method: 'GET' });
  const verifyBody = verifyParsed.data ?? null;

  if (!verifyRes.ok || !verifyBody?.ready) {
    throw new AudiobookDownloadError(
      verifyParsed.errorText ||
        verifyBody?.error ||
        'O arquivo MP3 final não passou na verificação de integridade para download.',
      Boolean(verifyBody?.canReassemble),
      verifyRes.status
    );
  }

  const expectedTotalBytes = Number(verifyBody.sizeBytes || 0);
  let fileName = verifyBody.fileName || sanitizeClientFilename(bookTitle || 'audiolivro');
  const downloadUrl = `/api/jobs/${jobId}/download`;

  // 2A. Small MP3 (<= 4 MiB): stream single GET cleanly
  if (expectedTotalBytes <= CHUNK_SIZE_BYTES) {
    resumableSessions.delete(jobId);

    const res = await fetch(downloadUrl, {
      method: 'GET',
      headers: { 'X-Epona-Device-Id': getOrCreateDeviceId() },
      cache: 'no-store',
      signal,
    });

    if (!res.ok) {
      const parsed = await parseErrorResponse(
        res,
        `Falha HTTP ${res.status} ao baixar o audiolivro.`,
        downloadUrl
      );
      throw new AudiobookDownloadError(parsed.message, parsed.canReassemble, res.status);
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (contentType && !contentType.includes('audio') && !contentType.includes('octet-stream')) {
      const isHtml = contentType.includes('text/html');
      console.error('[VozDeEpona][Download]', {
        url: downloadUrl,
        status: res.status,
        contentType,
        isHtml,
      });
      throw new AudiobookDownloadError(
        isHtml
          ? `Servidor retornou HTML inesperado (HTTP ${res.status}) em vez do fluxo MP3 ao baixar.`
          : 'O servidor não retornou um fluxo de áudio MP3 válido.',
        true,
        res.status
      );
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
        throw new AudiobookDownloadError(
          `Transferência incompleta (${loadedBytes} de ${expectedLength} bytes recebidos). Tente baixar novamente.`,
          false
        );
      }

      if (loadedBytes < 512) {
        throw new AudiobookDownloadError(
          'O arquivo recebido está vazio ou corrompido. Tente novamente.',
          true
        );
      }

      blob = new Blob(chunks as BlobPart[], { type: 'audio/mpeg' });
    } else {
      const buf = await res.arrayBuffer();
      if (buf.byteLength < 512) {
        throw new AudiobookDownloadError(
          'O arquivo recebido está vazio ou corrompido. Tente novamente.',
          true
        );
      }
      onProgress?.({
        loadedBytes: buf.byteLength,
        totalBytes: buf.byteLength,
        percent: 100,
      });
      blob = new Blob([buf], { type: 'audio/mpeg' });
    }

    triggerBrowserFileDownload(blob, fileName);
    return { fileName, sizeBytes: blob.size };
  }

  // 2B. Large MP3 (> 4 MiB): resumable HTTP 206 Range chunked transfer (bypasses proxy size limits & survives drops)
  let session = resumableSessions.get(jobId);
  if (!session || session.sizeBytes !== expectedTotalBytes) {
    session = {
      sizeBytes: expectedTotalBytes,
      fileName,
      loadedBytes: 0,
      chunks: [],
    };
    resumableSessions.set(jobId, session);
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
      // Server returned 200 full body instead of 206 slice
      session.chunks = [chunkRes.data];
      session.loadedBytes = chunkRes.data.byteLength;
      onProgress?.({
        loadedBytes: session.loadedBytes,
        totalBytes: expectedTotalBytes,
        percent: 100,
      });
      break;
    }

    session.chunks.push(chunkRes.data);
    session.loadedBytes += chunkRes.data.byteLength;

    onProgress?.({
      loadedBytes: session.loadedBytes,
      totalBytes: expectedTotalBytes,
      percent: Math.min(100, Math.round((session.loadedBytes / expectedTotalBytes) * 100)),
    });
  }

  if (session.loadedBytes !== expectedTotalBytes) {
    throw new AudiobookDownloadError(
      `Transferência incompleta (${session.loadedBytes} de ${expectedTotalBytes} bytes recebidos). Clique novamente para retomar.`,
      false
    );
  }

  const blob = new Blob(session.chunks as BlobPart[], { type: 'audio/mpeg' });
  resumableSessions.delete(jobId);

  triggerBrowserFileDownload(blob, fileName);
  return { fileName, sizeBytes: blob.size };
}

export interface JobDownloadState {
  downloadingJobId: string | null;
  progress: DownloadProgress | null;
  error: { jobId: string; message: string; canReassemble: boolean } | null;
  completedFileName: string | null;
  startDownload: (jobId: string, bookTitle?: string) => Promise<void>;
  cancelDownload: () => void;
  clearError: () => void;
}

export function useAudiobookDownload(): JobDownloadState {
  const [downloadingJobId, setDownloadingJobId] = useState<string | null>(null);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [error, setError] = useState<{
    jobId: string;
    message: string;
    canReassemble: boolean;
  } | null>(null);
  const [completedFileName, setCompletedFileName] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const startDownload = useCallback(async (jobId: string, bookTitle?: string) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setError(null);
    setCompletedFileName(null);
    setDownloadingJobId(jobId);
    setProgress({ loadedBytes: 0, totalBytes: 0, percent: 0 });

    try {
      const result = await downloadAudiobookMp3({
        jobId,
        bookTitle,
        signal: controller.signal,
        onProgress: (p) => setProgress(p),
      });
      setCompletedFileName(result.fileName);
    } catch (err) {
      const isAbort = (err as Error)?.name === 'AbortError';
      const msg = isAbort
        ? 'Download interrompido. Clique em baixar novamente para retomar de onde parou sem reconverter o audiolivro.'
        : err instanceof Error
          ? err.message
          : 'Não foi possível concluir o download do audiolivro.';
      const canReassemble =
        !isAbort && err instanceof AudiobookDownloadError ? err.canReassemble : false;
      setError({ jobId, message: msg, canReassemble });
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setDownloadingJobId(null);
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
    downloadingJobId,
    progress,
    error,
    completedFileName,
    startDownload,
    cancelDownload,
    clearError,
  };
}
