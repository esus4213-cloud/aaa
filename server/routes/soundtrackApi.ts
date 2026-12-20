import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { probeExactAudioDurationSec } from '../audio/mp3Assembler.ts';
import { store } from '../db.ts';
import { isFfmpegEnoentError, runFfmpeg } from '../media/ffmpegResolver.ts';
import { analyzeBookForSoundtrack, planAdaptiveSoundtrackCues } from '../soundtrack/analyzer.ts';
import {
  DEFAULT_UNIVERSAL_TRACK_ID,
  deleteCustomTrackFiles,
  DRUIDIC_CATEGORY_ID,
  DRUIDIC_REFERENCE_URL,
  DRUIDIC_TRACK_ID,
  getCustomTrackImportStatus,
  getCustomTrackPaths,
  getLibraryTracksWithStatus,
  getSoundtrackCacheStatus,
  getSoundtrackCategory,
  getSoundtrackTrack,
  saveCustomTrackMetadata,
  SOUNDTRACK_CATEGORIES,
} from '../soundtrack/library.ts';
import {
  SOUNDTRACK_INTENSITY_PRESETS,
  synthesizeSoundtrackMixPreview,
} from '../soundtrack/mixer.ts';
import {
  ensureAllSoundtrackTracks,
  ensureSoundtrackTrackFile,
} from '../soundtrack/musicSynth.ts';
import {
  ensureStudioIntroWav,
  STUDIO_INTROS_CATALOG,
} from '../soundtrack/introComposer.ts';
import type {
  SoundtrackJobConfig,
  SoundtrackStudioConfig,
} from '../types.ts';
import { jobRunner } from '../worker/jobRunner.ts';

const MAX_DRUIDIC_UPLOAD_BYTES = 100 * 1024 * 1024;
const ALLOWED_AUDIO_EXTENSIONS = new Set([
  '.mp3',
  '.wav',
  '.flac',
  '.m4a',
  '.aac',
  '.ogg',
  '.webm',
  '.opus',
]);

const druidicUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      const tmpDir = path.join(os.tmpdir(), 'voz-de-epona-soundtrack-uploads');
      fs.mkdirSync(tmpDir, { recursive: true });
      cb(null, tmpDir);
    },
    filename: (_req, _file, cb) => {
      cb(null, `druidic_${crypto.randomUUID()}.upload`);
    },
  }),
  limits: {
    fileSize: MAX_DRUIDIC_UPLOAD_BYTES,
  },
});

function decodeUploadedFilename(rawName: string): string {
  if (!rawName) return 'musica_druidica.mp3';
  if (/[\u0080-\u00ff]/.test(rawName) && !/[^\u0000-\u00ff]/.test(rawName)) {
    try {
      const recovered = Buffer.from(rawName, 'latin1').toString('utf8');
      if (recovered && !recovered.includes('\uFFFD') && recovered !== rawName) {
        return recovered;
      }
    } catch {
      // ignore
    }
  }
  return rawName;
}

function isTrackRequiresImportError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return msg.includes('TRACK_REQUIRES_USER_IMPORT');
}

export function createSoundtrackApiRouter(): express.Router {
  const router = express.Router();

  router.get('/library', (_req: Request, res: Response) => {
    const studioConfig = store.getSoundtrackStudioConfig();
    const cacheStatus = getSoundtrackCacheStatus();
    const tracks = getLibraryTracksWithStatus();
    res.json({
      categories: SOUNDTRACK_CATEGORIES,
      tracks,
      intensityPresets: Object.values(SOUNDTRACK_INTENSITY_PRESETS),
      defaultTrackId: DEFAULT_UNIVERSAL_TRACK_ID,
      studioConfig,
      cacheStatus,
      druidicReferenceUrl: DRUIDIC_REFERENCE_URL,
    });
  });

  router.get('/druidic/status', (_req: Request, res: Response) => {
    const category = getSoundtrackCategory(DRUIDIC_CATEGORY_ID);
    const track = getSoundtrackTrack(DRUIDIC_TRACK_ID);
    const customStatus = getCustomTrackImportStatus(DRUIDIC_TRACK_ID);
    res.json({
      category,
      track,
      referenceUrl: DRUIDIC_REFERENCE_URL,
      imported: customStatus.imported,
      metadata: customStatus.metadata,
      cacheStatus: getSoundtrackCacheStatus(),
    });
  });

  router.post(
    '/druidic/import',
    (req: Request, res: Response, next: NextFunction) => {
      druidicUpload.single('file')(req, res, (uploadErr: unknown) => {
        if (!uploadErr) {
          next();
          return;
        }
        const errObj = uploadErr as { code?: string; message?: string };
        if (errObj?.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({
            error: 'O arquivo de áudio excede o limite máximo de 100 MB.',
            code: 'FILE_TOO_LARGE',
          });
          return;
        }
        res.status(400).json({
          error: `Falha no envio do arquivo de áudio: ${errObj?.message || 'requisição inválida.'}`,
          code: errObj?.code || 'UPLOAD_ERROR',
        });
      });
    },
    async (req: Request, res: Response) => {
      const uploadedFile = req.file;
      const { wavPath, loopWavPath } = getCustomTrackPaths(DRUIDIC_TRACK_ID);
      const tmpWavPath = `${wavPath}.tmp-${process.pid}-${Date.now()}.wav`;

      try {
        if (!uploadedFile) {
          res.status(400).json({
            error: 'Nenhum arquivo de áudio foi enviado. Selecione um arquivo MP3, WAV, FLAC, M4A, AAC ou OGG.',
            code: 'MISSING_FILE',
          });
          return;
        }

        const rawRights = req.body?.rightsConfirmed;
        const rightsConfirmed =
          rawRights === true || rawRights === 'true' || rawRights === '1' || rawRights === 'on';
        if (!rightsConfirmed) {
          res.status(400).json({
            error:
              'É obrigatório confirmar que você possui os direitos ou autorização legal de uso deste arquivo de áudio antes de importá-lo.',
            code: 'RIGHTS_CONFIRMATION_REQUIRED',
          });
          return;
        }

        if (uploadedFile.size < 512) {
          res.status(400).json({
            error: 'O arquivo de áudio enviado está vazio ou pequeno demais.',
            code: 'EMPTY_OR_INVALID_FILE',
          });
          return;
        }

        const originalFilename = decodeUploadedFilename(uploadedFile.originalname || 'musica_druidica.mp3');
        const ext = path.extname(originalFilename).toLowerCase();
        if (ext && !ALLOWED_AUDIO_EXTENSIONS.has(ext)) {
          res.status(415).json({
            error: `Formato não suportado (${ext}). Use MP3, WAV, FLAC, M4A, AAC, OGG, WEBM ou OPUS.`,
            code: 'UNSUPPORTED_AUDIO_FORMAT',
          });
          return;
        }

        // Normalize user-supplied audio safely into stereo 44.1kHz PCM16 WAV (no shell interpolation)
        try {
          await runFfmpeg(
            [
              '-y',
              '-i',
              uploadedFile.path,
              '-vn',
              '-sn',
              '-dn',
              '-ac',
              '2',
              '-ar',
              '44100',
              '-c:a',
              'pcm_s16le',
              '-f',
              'wav',
              tmpWavPath,
            ],
            { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }
          );
        } catch (ffmpegErr) {
          if (isFfmpegEnoentError(ffmpegErr)) {
            res.status(503).json({
              error: `FFmpeg não localizado para converter a trilha enviada: ${(ffmpegErr as Error).message}`,
              code: 'FFMPEG_ENOENT',
            });
            return;
          }
          res.status(422).json({
            error: `Não foi possível decodificar um fluxo de áudio válido a partir do arquivo enviado: ${(ffmpegErr as Error).message}`,
            code: 'INVALID_AUDIO_STREAM',
          });
          return;
        }

        const probed = await probeExactAudioDurationSec(tmpWavPath, { verifyDecode: true }).catch(() => ({
          durationSec: 0,
          channels: 2,
          sampleRate: 44100,
          bitrate: 0,
          fromHeaderSec: 0,
          decodedVerified: false,
        }));

        if (!Number.isFinite(probed.durationSec) || probed.durationSec < 0.5) {
          res.status(422).json({
            error: 'O arquivo de áudio importado possui duração inválida ou inferior a 0,5 segundo.',
            code: 'AUDIO_TOO_SHORT',
          });
          return;
        }

        if (fs.existsSync(loopWavPath)) {
          try {
            fs.unlinkSync(loopWavPath);
          } catch {
            // ignore stale loop cache cleanup
          }
        }
        fs.renameSync(tmpWavPath, wavPath);
        const stat = fs.statSync(wavPath);

        saveCustomTrackMetadata({
          trackId: DRUIDIC_TRACK_ID,
          originalFilename,
          durationSec: Number(probed.durationSec.toFixed(3)),
          sizeBytes: stat.size,
          importedAt: new Date().toISOString(),
          rightsConfirmed: true,
          referenceUrl: DRUIDIC_REFERENCE_URL,
        });

        res.json({
          ok: true,
          track: getSoundtrackTrack(DRUIDIC_TRACK_ID),
          cacheStatus: getSoundtrackCacheStatus(),
          referenceUrl: DRUIDIC_REFERENCE_URL,
        });
      } catch (err) {
        res.status(500).json({ error: (err as Error).message });
      } finally {
        if (uploadedFile?.path && fs.existsSync(uploadedFile.path)) {
          try {
            fs.unlinkSync(uploadedFile.path);
          } catch {
            // ignore temp cleanup failure
          }
        }
        if (fs.existsSync(tmpWavPath)) {
          try {
            fs.unlinkSync(tmpWavPath);
          } catch {
            // ignore temp cleanup failure
          }
        }
      }
    }
  );

  router.delete('/druidic/import', (_req: Request, res: Response) => {
    deleteCustomTrackFiles(DRUIDIC_TRACK_ID);
    res.json({
      ok: true,
      track: getSoundtrackTrack(DRUIDIC_TRACK_ID),
      status: getCustomTrackImportStatus(DRUIDIC_TRACK_ID),
      cacheStatus: getSoundtrackCacheStatus(),
    });
  });

  router.post('/library/prewarm', async (_req: Request, res: Response) => {
    try {
      const generatedNow = await ensureAllSoundtrackTracks();
      res.json({
        ok: true,
        generatedNow,
        cacheStatus: getSoundtrackCacheStatus(),
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.put('/studio', (req: Request, res: Response) => {
    try {
      const patch = req.body as Partial<SoundtrackStudioConfig>;
      const studioConfig = store.saveSoundtrackStudioConfig(patch);
      res.json({ studioConfig });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  router.post('/studio/reset', (_req: Request, res: Response) => {
    const studioConfig = store.resetSoundtrackStudioConfig();
    res.json({ studioConfig });
  });

  router.get('/tracks/:trackId/preview', async (req: Request, res: Response) => {
    try {
      const trackId = String(req.params.trackId);
      const { track, wavPath } = await ensureSoundtrackTrackFile(trackId);
      const stat = fs.statSync(wavPath);
      const range = req.headers.range;

      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader(
        'Cache-Control',
        track.requiresUserImport ? 'no-store' : 'public, max-age=86400'
      );

      if (range) {
        const match = range.match(/bytes=(\d+)-(\d*)/);
        if (match) {
          const start = Number(match[1]);
          const end = match[2] ? Math.min(stat.size - 1, Number(match[2])) : stat.size - 1;
          if (start < stat.size && start <= end) {
            res.status(206);
            res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
            res.setHeader('Content-Length', String(end - start + 1));
            fs.createReadStream(wavPath, { start, end }).pipe(res);
            return;
          }
        }
      }

      res.setHeader('Content-Length', String(stat.size));
      fs.createReadStream(wavPath).pipe(res);
    } catch (err) {
      if (isTrackRequiresImportError(err)) {
        res.status(409).json({
          error: (err as Error).message,
          code: 'TRACK_REQUIRES_USER_IMPORT',
          referenceUrl: DRUIDIC_REFERENCE_URL,
        });
        return;
      }
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post('/analyze-book/:bookId', (req: Request, res: Response) => {
    try {
      const bookId = String(req.params.bookId);
      const book = store.getBook(bookId);
      if (!book) {
        res.status(404).json({ error: 'Livro não encontrado.' });
        return;
      }

      const body = (req.body || {}) as {
        preferredStyleId?: string | null;
        preferredCategoryId?: SoundtrackJobConfig['categoryId'] | null;
        preferredGenreLabel?: string | null;
        config?: Partial<SoundtrackJobConfig>;
      };

      const fullText = fs.existsSync(book.fullTextPath)
        ? fs.readFileSync(book.fullTextPath, 'utf8')
        : `${book.title}\n${book.previewStart}\n${book.previewEnd}`;
      const directionPlan = store.getBookDirectionPlan(book.id);

      const analysis = analyzeBookForSoundtrack({
        book,
        fullText,
        directionPlan,
        preferredStyleId: body.preferredStyleId ?? null,
        preferredCategoryId: body.preferredCategoryId ?? body.config?.categoryId ?? null,
        preferredGenreLabel: body.preferredGenreLabel ?? body.config?.genre ?? null,
      });

      const track = getSoundtrackTrack(analysis.recommendedTrackId);
      res.json({ analysis, recommendedTrack: track });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post('/studio/preview-mix', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as {
        trackId?: string;
        voiceId?: string;
        sampleText?: string;
        config?: Partial<SoundtrackJobConfig>;
      };
      const studio = store.getSoundtrackStudioConfig();
      const config: SoundtrackJobConfig = {
        enabled: true,
        mode: body.config?.mode ?? studio.mode,
        intensityPreset: body.config?.intensityPreset ?? studio.intensityPreset,
        categoryId: body.config?.categoryId ?? studio.categoryId,
        selectedTrackId: body.trackId ?? body.config?.selectedTrackId ?? studio.selectedTrackId,
        continuityMode: body.config?.continuityMode ?? studio.continuityMode,
        transitionStyle: body.config?.transitionStyle ?? studio.transitionStyle,
        transitionSec: body.config?.transitionSec ?? studio.transitionSec,
        voiceVolumeDb: body.config?.voiceVolumeDb ?? studio.voiceVolumeDb,
        musicVolumeDb: body.config?.musicVolumeDb ?? studio.musicVolumeDb,
        duckingIntensity: body.config?.duckingIntensity ?? studio.duckingIntensity,
        vocalPresenceCarve: body.config?.vocalPresenceCarve ?? studio.vocalPresenceCarve,
        introFadeSec: body.config?.introFadeSec ?? studio.introFadeSec,
        outroFadeSec: body.config?.outroFadeSec ?? studio.outroFadeSec,
        minCueSpanSec: body.config?.minCueSpanSec ?? studio.minCueSpanSec,
      };

      const piperStudio = store.getPiperStudioConfig();
      const preview = await synthesizeSoundtrackMixPreview({
        trackId: config.selectedTrackId,
        voiceId: body.voiceId || piperStudio.defaultVoiceId || 'pt_BR-edresson-low',
        sampleText: body.sampleText,
        config,
      });

      res.json({ preview });
    } catch (err) {
      if (isTrackRequiresImportError(err)) {
        res.status(409).json({
          error: (err as Error).message,
          code: 'TRACK_REQUIRES_USER_IMPORT',
          referenceUrl: DRUIDIC_REFERENCE_URL,
        });
        return;
      }
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post('/jobs/:jobId/plan-preview', (req: Request, res: Response) => {
    try {
      const jobId = String(req.params.jobId);
      const job = store.getJob(jobId);
      if (!job) {
        res.status(404).json({ error: 'Trabalho não encontrado.' });
        return;
      }
      const book = store.getBook(job.bookId);
      if (!book) {
        res.status(404).json({ error: 'Livro associado não encontrado.' });
        return;
      }
      const segments = store.listSegments(jobId);
      const fullText = fs.existsSync(book.fullTextPath)
        ? fs.readFileSync(book.fullTextPath, 'utf8')
        : segments.map((s) => s.textContent).join('\n\n');

      const studio = store.getSoundtrackStudioConfig();
      const override = (req.body || {}) as Partial<SoundtrackJobConfig>;
      const config: SoundtrackJobConfig = {
        ...(job.soundtrackConfig ?? {
          enabled: studio.enabled,
          mode: studio.mode,
          intensityPreset: studio.intensityPreset,
          categoryId: studio.categoryId,
          selectedTrackId: studio.selectedTrackId,
          continuityMode: studio.continuityMode,
          transitionStyle: studio.transitionStyle,
          transitionSec: studio.transitionSec,
          voiceVolumeDb: studio.voiceVolumeDb,
          musicVolumeDb: studio.musicVolumeDb,
          duckingIntensity: studio.duckingIntensity,
          vocalPresenceCarve: studio.vocalPresenceCarve,
          introFadeSec: studio.introFadeSec,
          outroFadeSec: studio.outroFadeSec,
          minCueSpanSec: studio.minCueSpanSec,
        }),
        ...override,
      };

      const estDuration =
        job.finalDurationSec ||
        segments.reduce(
          (acc, s) => acc + (s.durationSec ?? Math.max(1, s.wordCount / 2.4)),
          0
        );

      const planned = planAdaptiveSoundtrackCues({
        book,
        fullText,
        segments,
        config,
        totalDurationSec: Math.max(1, estDuration),
      });
      res.json(planned);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post('/jobs/:jobId/remix', async (req: Request, res: Response) => {
    try {
      const jobId = String(req.params.jobId);
      const override = (req.body || {}) as Partial<SoundtrackJobConfig>;
      const job = await jobRunner.remixSoundtrack(jobId, override);
      res.json({ ok: true, job, soundtrackReport: job.soundtrackReport ?? null });
    } catch (err) {
      if (isTrackRequiresImportError(err)) {
        res.status(409).json({
          error: (err as Error).message,
          code: 'TRACK_REQUIRES_USER_IMPORT',
          referenceUrl: DRUIDIC_REFERENCE_URL,
        });
        return;
      }
      res.status(400).json({ error: (err as Error).message });
    }
  });

  router.get('/intros', (_req: Request, res: Response) => {
    res.json({
      intros: STUDIO_INTROS_CATALOG.map((spec) => ({
        id: spec.id,
        label: spec.label,
        description: spec.description,
        instruments: spec.instruments,
        durationSec: spec.durationSec,
        bpm: spec.bpm,
        recommendedUnderOpeningDb: spec.recommendedUnderOpeningDb,
      })),
      defaultMode: 'under_opening',
      durationRule: 'A introdução toca sob o início da narração e nunca prolonga a duração final do audiolivro.',
    });
  });

  router.get('/intros/:genreId/preview', (req: Request, res: Response) => {
    try {
      const genreId = String(req.params.genreId);
      const { spec, wavPath, sizeBytes } = ensureStudioIntroWav(genreId);
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Length', String(sizeBytes));
      res.setHeader('X-Intro-Id', spec.id);
      fs.createReadStream(wavPath).pipe(res);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  return router;
}
