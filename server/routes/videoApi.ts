import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { verifyDownloadReadyMp3 } from '../audio/mp3Assembler.ts';
import { estimateProductionResources } from '../capacity/resourceEstimator.ts';
import { getJobDir, getVideoCoversDir, getVideoDir, getVideosRootDir, store } from '../db.ts';
import type {
  VideoAspectRatio,
  VideoCoverRecord,
  VideoFramingMode,
  VideoJobRecord,
  VideoOverlayOptions,
  VideoResolution,
  VideoVisualStyle,
} from '../types.ts';
import {
  estimateVideoOutputSizeBytes,
  generateDefaultBookCoverPng,
  getVideoCapabilities,
  probeAudioDurationSec,
  resolveVideoDimensions,
  validateAndSaveCover,
  verifyDownloadReadyMp4,
} from '../video/ffmpegEngine.ts';
import { videoRunner } from '../video/videoRunner.ts';

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void> | void
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

const coverUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024,
  },
});

function sanitizeFilename(name: string): string {
  return (
    name
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 80) || 'audiolivro_video'
  );
}

function stripUnsafeHeaderChars(input: string): string {
  let cleaned = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cleaned += input[i] + input[i + 1];
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      cleaned += ' ';
      continue;
    }
    cleaned += input[i];
  }
  return cleaned
    .replace(/[<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildMp4DownloadFilenames(rawTitle: string): {
  asciiFilename: string;
  utf8Filename: string;
  contentDisposition: string;
} {
  const safeInput = stripUnsafeHeaderChars(rawTitle || 'audiolivro_video');
  const asciiBase = sanitizeFilename(safeInput);
  const utf8Base = (safeInput || 'audiolivro_video').slice(0, 120) || 'audiolivro_video';

  const asciiFilename = `${asciiBase}.mp4`;
  const utf8Filename = `${utf8Base}.mp4`;

  let encodedUtf8 = asciiFilename;
  try {
    encodedUtf8 = encodeURIComponent(utf8Filename).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
    );
  } catch {
    encodedUtf8 = encodeURIComponent(asciiFilename);
  }

  return {
    asciiFilename,
    utf8Filename,
    contentDisposition: `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodedUtf8}`,
  };
}

function isPathConfinedWithin(candidatePath: string, rootDir: string): boolean {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(candidatePath);
  return resolved === root || resolved.startsWith(root + path.sep);
}

const MAX_OPEN_ENDED_RANGE_BYTES = 4 * 1024 * 1024; // 4 MiB keeps <video>/<audio> streaming safely under Cloud Run 32 MiB cap
const MAX_BOUNDED_RANGE_BYTES = 16 * 1024 * 1024; // 16 MiB cap on explicit multi-megabyte Range fetches

function parseByteRange(
  rangeHeader: string,
  sizeBytes: number
): { ok: true; start: number; end: number } | { ok: false } {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return { ok: false };

  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { ok: false };

  let start = 0;
  let end = sizeBytes - 1;

  if (rawStart === '') {
    const suffixLen = Number(rawEnd);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) return { ok: false };
    start = Math.max(0, sizeBytes - suffixLen);
  } else {
    start = Number(rawStart);
    if (!Number.isInteger(start) || start < 0) return { ok: false };
    if (rawEnd !== '') {
      end = Number(rawEnd);
      if (!Number.isInteger(end)) return { ok: false };
      end = Math.min(end, start + MAX_BOUNDED_RANGE_BYTES - 1);
    } else {
      end = Math.min(sizeBytes - 1, start + MAX_OPEN_ENDED_RANGE_BYTES - 1);
    }
  }

  end = Math.min(end, sizeBytes - 1);
  if (start > end || start >= sizeBytes) return { ok: false };

  return { ok: true, start, end };
}

function decodeMulterFilename(rawName: string): string {
  if (!rawName) return 'capa.png';
  try {
    if (/[\x80-\xff]/.test(rawName)) {
      const decoded = Buffer.from(rawName, 'latin1').toString('utf8');
      if (decoded && !decoded.includes('\ufffd')) {
        return decoded;
      }
    }
  } catch {
    // keep rawName
  }
  return rawName;
}

function toPublicCover(cover: VideoCoverRecord) {
  return {
    id: cover.id,
    originalFilename: cover.originalFilename,
    mimeType: cover.mimeType,
    sizeBytes: cover.sizeBytes,
    width: cover.width,
    height: cover.height,
    createdAt: cover.createdAt,
  };
}

const VALID_VISUAL_STYLES = new Set<VideoVisualStyle>([
  'static_cover',
  'animated_cover',
  'audio_visualizer',
  'cover_info_card',
  'atmospheric',
  'fantasy_adventure',
  'terror_horror',
  'romance_drama',
  'documental',
  'cinematic',
]);

function normalizeVisualStyle(raw?: string | null): VideoVisualStyle {
  if (raw && VALID_VISUAL_STYLES.has(raw as VideoVisualStyle)) {
    return raw as VideoVisualStyle;
  }
  return 'static_cover';
}

function toPublicVideoJob(v: VideoJobRecord) {
  return {
    id: v.id,
    jobId: v.jobId,
    bookId: v.bookId,
    title: v.title,
    author: v.author,
    narrator: v.narrator,
    collectionName: v.collectionName,
    sourceDurationSec: v.sourceDurationSec,
    coverId: v.coverId,
    aspectRatio: v.aspectRatio,
    resolution: v.resolution,
    width: v.width,
    height: v.height,
    framingMode: v.framingMode,
    visualStyle: v.visualStyle ?? 'static_cover',
    subtitlesEnabled: Boolean(v.subtitlesEnabled),
    subtitlePath: v.subtitlePath ?? null,
    genre: v.genre ?? null,
    chunksCompleted: v.chunksCompleted ?? 0,
    chunksTotal: v.chunksTotal ?? 0,
    overlayOptions: v.overlayOptions,
    status: v.status,
    progressPercent: v.progressPercent,
    encodedTimeSec: v.encodedTimeSec,
    errorCode: v.errorCode,
    errorMessage: v.errorMessage,
    outputSizeBytes: v.outputSizeBytes,
    outputDurationSec: v.outputDurationSec,
    outputVerified: v.outputVerified,
    videoCodec: v.videoCodec,
    audioCodec: v.audioCodec,
    pixelFormat: v.pixelFormat,
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
    completedAt: v.completedAt,
  };
}

function validateVideoMp4ForDelivery(videoId: string):
  | {
      ok: true;
      video: VideoJobRecord;
      filePath: string;
      sizeBytes: number;
      asciiFilename: string;
      utf8Filename: string;
      contentDisposition: string;
    }
  | {
      ok: false;
      statusCode: number;
      code: string;
      error: string;
    } {
  const video = store.getVideoJob(videoId);
  if (!video) {
    return {
      ok: false,
      statusCode: 404,
      code: 'VIDEO_NOT_FOUND',
      error: 'Vídeo não encontrado.',
    };
  }

  if (video.status !== 'completed' || !video.outputVerified || !video.outputMp4Path) {
    return {
      ok: false,
      statusCode: 409,
      code: 'VIDEO_NOT_READY',
      error: 'O vídeo MP4 ainda não concluiu a geração e verificação de integridade.',
    };
  }

  const resolvedPath = path.resolve(video.outputMp4Path);
  if (!isPathConfinedWithin(resolvedPath, getVideosRootDir())) {
    return {
      ok: false,
      statusCode: 403,
      code: 'VIDEO_PATH_OUTSIDE_ROOT',
      error: 'Caminho do vídeo fora do diretório permitido.',
    };
  }

  const check = verifyDownloadReadyMp4(resolvedPath);
  if (!check.ok) {
    return {
      ok: false,
      statusCode: check.code === 'FORBIDDEN' ? 403 : check.code === 'NOT_FOUND' ? 404 : 422,
      code: `VIDEO_${check.code}`,
      error: check.reason,
    };
  }

  const names = buildMp4DownloadFilenames(`${video.title} (${video.aspectRatio} ${video.resolution})`);
  return {
    ok: true,
    video,
    filePath: resolvedPath,
    sizeBytes: check.sizeBytes,
    ...names,
  };
}

function validateSourceAudioForVideoPreview(jobId: string):
  | {
      ok: true;
      jobId: string;
      filePath: string;
      sizeBytes: number;
      durationSec: number;
    }
  | {
      ok: false;
      statusCode: number;
      error: string;
    } {
  const sourceJob = store.getJob(jobId);
  if (!sourceJob) {
    return { ok: false, statusCode: 404, error: 'Audiolivro não encontrado.' };
  }
  if (sourceJob.status !== 'completed' || !sourceJob.finalVerified || !sourceJob.finalMp3Path) {
    return {
      ok: false,
      statusCode: 409,
      error: 'O audiolivro selecionado ainda não concluiu a geração do MP3 único.',
    };
  }
  const resolved = path.resolve(sourceJob.finalMp3Path);
  if (!isPathConfinedWithin(resolved, getJobDir(sourceJob.id))) {
    return {
      ok: false,
      statusCode: 403,
      error: 'Caminho do áudio MP3 fora do diretório permitido.',
    };
  }
  const mp3Check = verifyDownloadReadyMp3(resolved);
  if (!mp3Check.ok) {
    return {
      ok: false,
      statusCode: mp3Check.code === 'NOT_FOUND' ? 404 : mp3Check.code === 'FORBIDDEN' ? 403 : 422,
      error: mp3Check.reason,
    };
  }
  return {
    ok: true,
    jobId: sourceJob.id,
    filePath: resolved,
    sizeBytes: mp3Check.sizeBytes,
    durationSec: sourceJob.finalDurationSec ?? 0,
  };
}

function streamMp4Response(params: {
  req: Request;
  res: Response;
  videoId: string;
  filePath: string;
  sizeBytes: number;
  isHead: boolean;
  asAttachment: boolean;
  contentType?: string;
  contentDisposition?: string;
}): void {
  const {
    req,
    res,
    videoId,
    filePath,
    sizeBytes,
    isHead,
    asAttachment,
    contentType = 'video/mp4',
    contentDisposition,
  } = params;

  try {
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Disposition, Content-Length, Content-Range, Accept-Ranges'
    );
    if (asAttachment && contentDisposition) {
      res.setHeader('Content-Disposition', contentDisposition);
    }

    const rangeHeader = req.headers.range;
    let start = 0;
    let end = sizeBytes - 1;
    let statusCode = 200;

    if (rangeHeader) {
      const parsed = parseByteRange(rangeHeader, sizeBytes);
      if (!parsed.ok) {
        res.status(416).setHeader('Content-Range', `bytes */${sizeBytes}`).end();
        return;
      }
      start = parsed.start;
      end = parsed.end;
      statusCode = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${sizeBytes}`);
    }

    const contentLength = end - start + 1;
    res.status(statusCode);
    res.setHeader('Content-Length', String(contentLength));

    if (isHead) {
      res.end();
      return;
    }

    const stream = fs.createReadStream(filePath, {
      start,
      end,
      highWaterMark: 256 * 1024,
    });

    const cleanup = () => {
      if (!stream.destroyed) stream.destroy();
    };

    stream.on('error', (err) => {
      console.error('[VozDeEpona][VideoStream] Read error', {
        videoId,
        code: (err as NodeJS.ErrnoException)?.code,
        message: err.message,
      });
      if (!res.headersSent) {
        res.status(500).json({ error: 'Erro ao transmitir o arquivo MP4.' });
      } else if (!res.destroyed) {
        res.destroy();
      }
      cleanup();
    });

    res.on('error', cleanup);
    req.on('close', cleanup);
    res.on('close', cleanup);

    stream.pipe(res);
  } catch (err) {
    console.error('[VozDeEpona][VideoStream] Unexpected delivery error', {
      videoId,
      error: (err as Error)?.message,
    });
    if (!res.headersSent) {
      res.status(500).json({ error: 'Erro interno ao entregar o arquivo MP4.' });
    } else if (!res.destroyed) {
      res.destroy();
    }
  }
}

export function createVideoApiRouter(): express.Router {
  const router = express.Router();

  router.get(
    '/capabilities',
    asyncHandler(async (_req: Request, res: Response) => {
      const capabilities = await getVideoCapabilities(getVideosRootDir());
      res.json({
        capabilities,
        queue: videoRunner.getQueueSnapshot(),
      });
    })
  );

  router.get('/covers', (_req: Request, res: Response) => {
    const covers = store
      .listVideoCovers()
      .filter((c) => fs.existsSync(c.filePath))
      .map(toPublicCover);
    res.json({ covers });
  });

  router.post(
    '/covers',
    coverUpload.single('file'),
    asyncHandler(async (req: Request, res: Response) => {
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'Nenhum arquivo de imagem foi enviado.' });
        return;
      }

      const capabilities = await getVideoCapabilities(getVideosRootDir());
      try {
        const cover = await validateAndSaveCover({
          buffer: file.buffer,
          originalFilename: decodeMulterFilename(file.originalname),
          coversDir: getVideoCoversDir(),
          capabilities,
        });
        store.insertVideoCover(cover);
        res.status(201).json({ cover: toPublicCover(cover) });
      } catch (err) {
        res.status(400).json({
          error: (err as Error).message || 'Não foi possível validar a imagem de capa.',
        });
      }
    })
  );

  router.get('/covers/:id/image', (req: Request, res: Response) => {
    const cover = store.getVideoCover(String(req.params.id));
    if (!cover || !cover.filePath) {
      res.status(404).json({ error: 'Imagem de capa não encontrada.' });
      return;
    }

    const resolved = path.resolve(cover.filePath);
    if (!isPathConfinedWithin(resolved, getVideoCoversDir()) || !fs.existsSync(resolved)) {
      res.status(404).json({ error: 'Arquivo da imagem de capa não encontrado.' });
      return;
    }

    res.setHeader('Content-Type', cover.mimeType);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(resolved);
  });

  router.delete('/covers/:id', (req: Request, res: Response) => {
    const coverId = String(req.params.id);
    const existing = store.getVideoCover(coverId);
    if (!existing) {
      res.status(404).json({ error: 'Imagem de capa não encontrada.' });
      return;
    }
    store.deleteVideoCover(coverId);
    res.json({ ok: true });
  });

  router.get('/audiobooks/:jobId/audio-status', (req: Request, res: Response) => {
    const jobId = String(req.params.jobId);
    const check = validateSourceAudioForVideoPreview(jobId);
    if (!check.ok) {
      res.status(check.statusCode).json({ ready: false, error: check.error });
      return;
    }
    res.json({
      ready: true,
      jobId: check.jobId,
      sizeBytes: check.sizeBytes,
      durationSec: check.durationSec,
      previewUrl: `/api/videos/audiobooks/${encodeURIComponent(check.jobId)}/audio-preview`,
    });
  });

  router.head('/audiobooks/:jobId/audio-preview', (req: Request, res: Response) => {
    const check = validateSourceAudioForVideoPreview(String(req.params.jobId));
    if (!check.ok) {
      res.status(check.statusCode).json({ error: check.error });
      return;
    }
    streamMp4Response({
      req,
      res,
      videoId: check.jobId,
      filePath: check.filePath,
      sizeBytes: check.sizeBytes,
      isHead: true,
      asAttachment: false,
      contentType: 'audio/mpeg',
    });
  });

  router.get('/audiobooks/:jobId/audio-preview', (req: Request, res: Response) => {
    const check = validateSourceAudioForVideoPreview(String(req.params.jobId));
    if (!check.ok) {
      res.status(check.statusCode).json({ error: check.error });
      return;
    }
    streamMp4Response({
      req,
      res,
      videoId: check.jobId,
      filePath: check.filePath,
      sizeBytes: check.sizeBytes,
      isHead: false,
      asAttachment: false,
      contentType: 'audio/mpeg',
    });
  });

  router.post('/estimate', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      jobId?: string;
      resolution?: VideoResolution;
      visualStyle?: VideoVisualStyle;
      subtitlesEnabled?: boolean;
      durationSec?: number;
    };
    const job = body.jobId ? store.getJob(String(body.jobId)) : null;
    const book = job ? store.getBook(job.bookId) : null;
    const estimate = estimateProductionResources({
      book,
      wordCount: job?.bookWordCount ?? book?.wordCount ?? 1500,
      durationSecOverride: job?.finalDurationSec ?? body.durationSec,
      includeVideo: true,
      videoResolution: body.resolution === '1080p' ? '1080p' : '720p',
      videoVisualStyle: normalizeVisualStyle(body.visualStyle),
      subtitlesEnabled: Boolean(body.subtitlesEnabled),
      providerId: job?.providerId,
    });
    res.json({ estimate });
  });

  router.get('/', (_req: Request, res: Response) => {
    const videos = store.listVideoJobs().map(toPublicVideoJob);
    res.json({ videos, queue: videoRunner.getQueueSnapshot() });
  });

  router.post(
    '/',
    asyncHandler(async (req: Request, res: Response) => {
      const body = (req.body ?? {}) as {
        jobId?: string;
        coverId?: string;
        aspectRatio?: string;
        resolution?: string;
        framingMode?: string;
        visualStyle?: string;
        subtitlesEnabled?: boolean;
        genre?: string;
        title?: string;
        author?: string;
        narrator?: string;
        collectionName?: string;
        overlayOptions?: Partial<VideoOverlayOptions>;
      };

      const jobId = String(body.jobId || '').trim();
      const rawCoverId = String(body.coverId || '').trim();

      if (!jobId) {
        res.status(400).json({ error: 'Selecione um audiolivro concluído.' });
        return;
      }

      const sourceJob = store.getJob(jobId);
      if (!sourceJob) {
        res.status(404).json({ error: 'Audiolivro selecionado não encontrado.' });
        return;
      }

      if (sourceJob.status !== 'completed' || !sourceJob.finalVerified || !sourceJob.finalMp3Path) {
        res.status(409).json({
          error:
            'Apenas audiolivros já concluídos e verificados (MP3 único pronto) podem ser convertidos em vídeo.',
        });
        return;
      }

      const mp3Check = verifyDownloadReadyMp3(sourceJob.finalMp3Path);
      if (!mp3Check.ok) {
        res.status(409).json({
          error: `O MP3 do audiolivro não está acessível para conversão em vídeo: ${mp3Check.reason}`,
        });
        return;
      }

      const aspectRatio: VideoAspectRatio =
        body.aspectRatio === '9:16' || body.aspectRatio === '1:1' ? body.aspectRatio : '16:9';
      const resolution: VideoResolution = body.resolution === '1080p' ? '1080p' : '720p';
      const framingMode: VideoFramingMode =
        body.framingMode === 'fill' || body.framingMode === 'blur' ? body.framingMode : 'fit';
      const visualStyle = normalizeVisualStyle(body.visualStyle);
      const subtitlesEnabled = Boolean(body.subtitlesEnabled);

      const capabilities = await getVideoCapabilities(getVideosRootDir());
      if (!capabilities.ready) {
        res.status(503).json({
          error: capabilities.statusMessage || 'Motor de vídeo FFmpeg indisponível no momento.',
        });
        return;
      }

      const resOption = capabilities.supportedResolutions.find((r) => r.id === resolution);
      if (!resOption || !resOption.available) {
        res.status(400).json({
          error:
            resOption?.reason ||
            `A resolução ${resolution} não está habilitada neste ambiente de servidor.`,
        });
        return;
      }

      const book = store.getBook(sourceJob.bookId);
      const inferredGenre =
        body.genre?.trim() ||
        sourceJob.soundtrackConfig?.genre ||
        sourceJob.soundtrackConfig?.categoryId ||
        sourceJob.directionConfig?.narrationStyleId ||
        null;

      let cover: VideoCoverRecord | null = null;
      if (!rawCoverId || rawCoverId === 'auto') {
        cover = await generateDefaultBookCoverPng({
          coversDir: getVideoCoversDir(),
          title: body.title?.trim() || sourceJob.bookTitle || book?.title || 'Audiolivro',
          author: body.author?.trim() || sourceJob.bookAuthor || book?.author || '',
          genre: inferredGenre,
          visualStyle,
          capabilities,
        });
        store.insertVideoCover(cover);
      } else {
        cover = store.getVideoCover(rawCoverId);
        if (!cover || !fs.existsSync(cover.filePath)) {
          res.status(404).json({ error: 'Imagem de capa não encontrada no armazenamento.' });
          return;
        }
        if (!isPathConfinedWithin(cover.filePath, getVideoCoversDir())) {
          res.status(403).json({ error: 'Caminho da capa fora do diretório permitido.' });
          return;
        }
      }

      const sourceDurationSec =
        sourceJob.finalDurationSec && sourceJob.finalDurationSec > 0.1
          ? sourceJob.finalDurationSec
          : await probeAudioDurationSec(
              sourceJob.finalMp3Path,
              capabilities.ffprobePath || 'ffprobe'
            );

      const estimatedOutput = estimateVideoOutputSizeBytes(sourceDurationSec, resolution);
      const neededWithSafety = estimatedOutput * 1.5 + 80 * 1024 * 1024;
      if (capabilities.storage.freeBytes < neededWithSafety) {
        res.status(507).json({
          error: `Espaço em disco insuficiente para renderizar o vídeo (estimativa necessária: ${(neededWithSafety / (1024 ** 2)).toFixed(0)} MB).`,
        });
        return;
      }

      const seriesList = book?.seriesId ? store.listSeries() : [];
      const seriesName = book?.seriesId
        ? seriesList.find((s) => s.id === book.seriesId)?.name || ''
        : '';

      const { width, height } = resolveVideoDimensions(aspectRatio, resolution);

      const overlayOptions: VideoOverlayOptions = {
        showTitle: Boolean(body.overlayOptions?.showTitle),
        showAuthor: Boolean(body.overlayOptions?.showAuthor),
        showNarrator: Boolean(body.overlayOptions?.showNarrator),
        showCollection: Boolean(body.overlayOptions?.showCollection),
        showBrandMark: Boolean(body.overlayOptions?.showBrandMark),
      };

      const now = new Date().toISOString();
      const videoId = `vid_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;

      const record: VideoJobRecord = {
        id: videoId,
        jobId: sourceJob.id,
        bookId: sourceJob.bookId,
        title: (body.title?.trim() || sourceJob.bookTitle || book?.title || 'Audiolivro').slice(0, 160),
        author: (body.author?.trim() || sourceJob.bookAuthor || book?.author || '').slice(0, 120),
        narrator: (body.narrator?.trim() || sourceJob.voiceName || '').slice(0, 100),
        collectionName: (body.collectionName?.trim() || seriesName || '').slice(0, 100),
        sourceMp3Path: sourceJob.finalMp3Path,
        sourceDurationSec,
        coverId: cover.id,
        coverPath: cover.filePath,
        aspectRatio,
        resolution,
        width,
        height,
        framingMode,
        visualStyle,
        subtitlesEnabled,
        subtitlePath: null,
        genre: inferredGenre,
        chunksCompleted: 0,
        chunksTotal: sourceDurationSec > 300 ? Math.max(1, Math.ceil(sourceDurationSec / 300)) : 1,
        overlayOptions,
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
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      };

      store.insertVideoJob(record);
      videoRunner.enqueue(record.id);

      res.status(201).json({ video: toPublicVideoJob(record) });
    })
  );

  router.get('/:id/subtitles.srt', (req: Request, res: Response) => {
    const videoId = String(req.params.id);
    const video = store.getVideoJob(videoId);
    if (!video) {
      res.status(404).json({ error: 'Vídeo não encontrado.' });
      return;
    }
    const srtPath = path.join(getVideoDir(videoId), 'subtitles.srt');
    if (!fs.existsSync(srtPath)) {
      res.status(404).json({ error: 'Arquivo de legendas não disponível para este vídeo.' });
      return;
    }
    res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${sanitizeFilename(video.title)}.srt"`);
    res.sendFile(path.resolve(srtPath));
  });

  router.get('/:id', (req: Request, res: Response) => {
    const video = store.getVideoJob(String(req.params.id));
    if (!video) {
      res.status(404).json({ error: 'Vídeo não encontrado.' });
      return;
    }
    res.json({ video: toPublicVideoJob(video) });
  });

  router.post('/:id/cancel', (req: Request, res: Response) => {
    const videoId = String(req.params.id);
    const existing = store.getVideoJob(videoId);
    if (!existing) {
      res.status(404).json({ error: 'Vídeo não encontrado.' });
      return;
    }
    videoRunner.cancel(videoId);
    res.json({ video: toPublicVideoJob(store.getVideoJob(videoId)!) });
  });

  router.post('/:id/retry', (req: Request, res: Response) => {
    const videoId = String(req.params.id);
    const existing = store.getVideoJob(videoId);
    if (!existing) {
      res.status(404).json({ error: 'Vídeo não encontrado.' });
      return;
    }
    if (!fs.existsSync(existing.sourceMp3Path)) {
      res.status(409).json({ error: 'Arquivo MP3 de origem não encontrado para reprocessar o vídeo.' });
      return;
    }
    if (!fs.existsSync(existing.coverPath)) {
      res.status(409).json({ error: 'Imagem de capa não encontrada para reprocessar o vídeo.' });
      return;
    }
    const updated = store.updateVideoJob(videoId, {
      status: 'queued',
      progressPercent: 0,
      encodedTimeSec: 0,
      errorCode: null,
      errorMessage: null,
      outputVerified: false,
    });
    videoRunner.enqueue(videoId);
    res.json({ video: updated ? toPublicVideoJob(updated) : null });
  });

  router.get('/:id/verify-download', (req: Request, res: Response) => {
    const check = validateVideoMp4ForDelivery(String(req.params.id));
    if (!check.ok) {
      res.status(check.statusCode).json({
        ready: false,
        code: check.code,
        error: check.error,
      });
      return;
    }

    res.json({
      ready: true,
      fileName: check.utf8Filename,
      asciiFilename: check.asciiFilename,
      sizeBytes: check.sizeBytes,
      durationSec: check.video.outputDurationSec ?? check.video.sourceDurationSec,
      checks: {
        fileExists: true,
        validHeader: true,
        verifiedEncoding: check.video.outputVerified,
        downloadAccessible: true,
      },
    });
  });

  router.head('/:id/stream', (req: Request, res: Response) => {
    const check = validateVideoMp4ForDelivery(String(req.params.id));
    if (!check.ok) {
      res.status(check.statusCode).json({ error: check.error, code: check.code });
      return;
    }
    streamMp4Response({
      req,
      res,
      videoId: check.video.id,
      filePath: check.filePath,
      sizeBytes: check.sizeBytes,
      isHead: true,
      asAttachment: false,
    });
  });

  router.get('/:id/stream', (req: Request, res: Response) => {
    const check = validateVideoMp4ForDelivery(String(req.params.id));
    if (!check.ok) {
      res.status(check.statusCode).json({ error: check.error, code: check.code });
      return;
    }
    streamMp4Response({
      req,
      res,
      videoId: check.video.id,
      filePath: check.filePath,
      sizeBytes: check.sizeBytes,
      isHead: false,
      asAttachment: false,
    });
  });

  router.head('/:id/download', (req: Request, res: Response) => {
    const check = validateVideoMp4ForDelivery(String(req.params.id));
    if (!check.ok) {
      res.status(check.statusCode).json({ error: check.error, code: check.code });
      return;
    }
    streamMp4Response({
      req,
      res,
      videoId: check.video.id,
      filePath: check.filePath,
      sizeBytes: check.sizeBytes,
      isHead: true,
      asAttachment: true,
      contentDisposition: check.contentDisposition,
    });
  });

  router.get('/:id/download', (req: Request, res: Response) => {
    const check = validateVideoMp4ForDelivery(String(req.params.id));
    if (!check.ok) {
      res.status(check.statusCode).json({ error: check.error, code: check.code });
      return;
    }
    streamMp4Response({
      req,
      res,
      videoId: check.video.id,
      filePath: check.filePath,
      sizeBytes: check.sizeBytes,
      isHead: false,
      asAttachment: true,
      contentDisposition: check.contentDisposition,
    });
  });

  router.delete('/:id', (req: Request, res: Response) => {
    const videoId = String(req.params.id);
    const existing = store.getVideoJob(videoId);
    if (!existing) {
      res.status(404).json({ error: 'Vídeo não encontrado.' });
      return;
    }
    videoRunner.cancel(videoId);
    store.deleteVideoJob(videoId);
    res.json({ ok: true });
  });

  return router;
}
