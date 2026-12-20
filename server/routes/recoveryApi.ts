import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { probeDiskSpace } from '../capacity/hardwareProfile.ts';
import { store } from '../db.ts';
import { collectStructuredDiagnostics } from '../diagnostics/problemCatalog.ts';
import { getFfmpegDiagnostics } from '../media/ffmpegResolver.ts';
import { getMemoryTelemetrySnapshot } from '../memory/memoryMonitor.ts';
import {
  assembleRecoveredFragments,
  attachBookToRecoveredProject,
  deleteRecoveredProjectRecord,
  getRecoveredProject,
  getRecoveryUploadsDir,
  listRecoveredProjects,
  organizeRecoveredProject,
  reconstructJobFromRecovery,
  scanFolderForRecovery,
} from '../recovery/recoveryEngine.ts';
import { getPiperDiagnostics } from '../tts/engines/piperEngine.ts';
import { jobRunner } from '../worker/jobRunner.ts';

const DEVICE_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;

function extractDeviceId(req: Request): string | null {
  const headerVal = req.header('x-epona-device-id');
  const raw =
    typeof headerVal === 'string' && headerVal.trim()
      ? headerVal.trim()
      : typeof req.query.deviceId === 'string'
        ? req.query.deviceId.trim()
        : '';
  return raw && DEVICE_ID_RE.test(raw) ? raw : null;
}

function isAllowedOwner(ownerId: string | null | undefined, reqId: string | null | undefined): boolean {
  if (!ownerId) return true;
  if (!reqId) return false;
  return ownerId === reqId;
}

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void> | void
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function sanitizeUploadFilename(raw: string): string {
  // Keep only the basename — never allow path traversal via originalname/relativePaths
  const base = path.basename(String(raw || 'fragmento.wav').replace(/\\/g, '/'));
  const cleaned = base
    .replace(/[\x00-\x1f<>:"/\\|?*]/g, '_')
    .replace(/^\.+/, '_')
    .trim();
  if (!cleaned) return `fragmento_${Date.now()}.bin`;
  return cleaned.slice(0, 180);
}

function sanitizeRelativeSubpath(raw: string): string {
  const normalized = String(raw || '')
    .replace(/\\/g, '/')
    .replace(/\0/g, '');
  const parts = normalized
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
    .map((seg) =>
      seg
        .replace(/^[a-zA-Z]:/, '')
        .replace(/[\x00-\x1f<>:"|?*]/g, '_')
        .replace(/^\.+/, '_')
        .slice(0, 120)
    )
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
  return parts.join('/');
}

function getSafeStagingFilePath(baseDir: string, relativeRaw: string, fallbackName: string): {
  dir: string;
  filename: string;
} {
  const safeRel = sanitizeRelativeSubpath(relativeRaw);
  const parts = safeRel ? safeRel.split('/') : [];
  const rawFilename = parts.pop() || sanitizeUploadFilename(fallbackName);
  const filename = sanitizeUploadFilename(rawFilename);
  // Prevent absurd nesting while preserving real layouts (e.g. projeto/fragmentos/wav/file.wav)
  const safeDirs = parts.slice(0, 6);
  const targetDir = path.resolve(baseDir, ...safeDirs);
  const resolvedBase = path.resolve(baseDir);
  if (targetDir !== resolvedBase && !targetDir.startsWith(`${resolvedBase}${path.sep}`)) {
    return { dir: resolvedBase, filename };
  }
  fs.mkdirSync(targetDir, { recursive: true });
  return { dir: targetDir, filename };
}

function parseRelativePathsField(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map((x) => String(x || ''));
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.map((x) => String(x || ''));
      } catch {
        return [];
      }
    }
    return [trimmed];
  }
  return [];
}

const uploadStorage = multer.diskStorage({
  destination: (req, _file, cb) => {
    try {
      const reqWithMeta = req as Request & {
        _eponaUploadProjectId?: string;
        _eponaUploadIndex?: number;
        _eponaRelativePaths?: string[];
      };
      const reqProjectId = String(req.body?.projectId || req.query?.projectId || '');
      const projectId = /^[a-zA-Z0-9_-]{4,80}$/.test(reqProjectId)
        ? reqProjectId
        : `rec_up_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      reqWithMeta._eponaUploadProjectId = reqWithMeta._eponaUploadProjectId || projectId;
      const baseDir = getRecoveryUploadsDir(reqWithMeta._eponaUploadProjectId);

      // Preserve relative directory tree when client sends relativePaths JSON array
      const relList =
        reqWithMeta._eponaRelativePaths ?? parseRelativePathsField(req.body?.relativePaths);
      reqWithMeta._eponaRelativePaths = relList;
      const idx = reqWithMeta._eponaUploadIndex ?? 0;
      const rawRel = relList[idx] || '';
      const resolved = getSafeStagingFilePath(baseDir, rawRel, _file.originalname);
      cb(null, resolved.dir);
    } catch (err) {
      cb(err as Error, '');
    }
  },
  filename: (req, file, cb) => {
    const reqWithMeta = req as Request & {
      _eponaUploadIndex?: number;
      _eponaRelativePaths?: string[];
    };
    const idx = reqWithMeta._eponaUploadIndex ?? 0;
    reqWithMeta._eponaUploadIndex = idx + 1;
    const rawRel = (reqWithMeta._eponaRelativePaths ?? [])[idx] || '';
    const relBase = rawRel ? path.basename(rawRel.replace(/\\/g, '/')) : '';
    const safeName = sanitizeUploadFilename(relBase || file.originalname);
    cb(null, safeName);
  },
});

const uploadFragmentsMiddleware = multer({
  storage: uploadStorage,
  limits: {
    files: 200,
    fileSize: 256 * 1024 * 1024, // 256 MB per individual fragment max
  },
});

export function createRecoveryApiRouter(): express.Router {
  const router = express.Router();

  // Live Node.js + OS RAM telemetry & adaptive batching parameters
  router.get('/memory', (_req: Request, res: Response) => {
    res.json(getMemoryTelemetrySnapshot());
  });

  // Real published/configured application URL for opening outside iframes
  router.get('/runtime-info', (_req: Request, res: Response) => {
    const raw = (process.env.APP_URL || '').trim();
    let appUrl: string | null = null;
    if (raw && raw !== 'MY_APP_URL') {
      try {
        const u = new URL(raw);
        if (u.protocol === 'https:' || u.protocol === 'http:') {
          appUrl = u.toString();
        }
      } catch {
        appUrl = null;
      }
    }
    res.json({
      appUrl,
      isPublicUrl: Boolean(appUrl),
    });
  });

  // Unified structured Problem Diagnostics catalog
  router.get(
    '/diagnostics',
    asyncHandler(async (req: Request, res: Response) => {
      const deviceId = extractDeviceId(req);
      const [ffmpeg, piper] = await Promise.all([
        getFfmpegDiagnostics(false),
        getPiperDiagnostics().catch(() => null),
      ]);
      const memory = getMemoryTelemetrySnapshot();
      const { freeDiskBytes } = probeDiskSpace(path.resolve(process.cwd(), 'data'));
      const jobs = store.listJobs(deviceId);
      const recoveredProjects = listRecoveredProjects(deviceId);
      const piperAvailable = Boolean(
        piper &&
          piper.binaryExists &&
          piper.binaryExecutable &&
          Array.isArray(piper.installedVoices) &&
          piper.installedVoices.length > 0
      );

      const issues = collectStructuredDiagnostics({
        memory,
        freeDiskBytes,
        ffmpeg,
        piperAvailable,
        piperReason: !piperAvailable
          ? 'Executável ou modelo de voz Piper não encontrado.'
          : null,
        jobs,
        recoveredProjects,
        audit:
          typeof req.query.projectId === 'string'
            ? getRecoveredProject(req.query.projectId)?.audit ?? null
            : null,
      });

      res.json({
        capturedAt: new Date().toISOString(),
        memory,
        freeDiskBytes,
        ffmpegAvailable: Boolean(ffmpeg.found && ffmpeg.compatible),
        piperAvailable,
        issues,
      });
    })
  );

  // List saved recovered projects
  router.get('/projects', (req: Request, res: Response) => {
    const deviceId = extractDeviceId(req);
    const projects = listRecoveredProjects(deviceId);
    res.json({ projects });
  });

  // Get single recovered project with full audit
  router.get('/projects/:id', (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!/^[a-zA-Z0-9_-]{4,80}$/.test(id)) {
      res.status(400).json({ error: 'Identificador de projeto inválido.' });
      return;
    }
    const project = getRecoveredProject(id);
    if (!project) {
      res.status(404).json({ error: 'Projeto recuperado não encontrado.' });
      return;
    }
    if (!isAllowedOwner(project.deviceId, extractDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este projeto.' });
      return;
    }
    res.json({ project });
  });

  // Delete catalog entry ONLY (never touches user's original source folder)
  router.delete('/projects/:id', (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!/^[a-zA-Z0-9_-]{4,80}$/.test(id)) {
      res.status(400).json({ error: 'Identificador de projeto inválido.' });
      return;
    }
    const project = getRecoveredProject(id);
    if (!project) {
      res.status(404).json({ error: 'Projeto recuperado não encontrado.' });
      return;
    }
    if (!isAllowedOwner(project.deviceId, extractDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este projeto.' });
      return;
    }
    deleteRecoveredProjectRecord(id);
    res.json({ ok: true, note: 'Registro removido do catálogo. Nenhum arquivo original foi apagado.' });
  });

  // Scan a local/server folder recursively and build audit + manifest entry
  router.post(
    '/scan-folder',
    asyncHandler(async (req: Request, res: Response) => {
      const body = (req.body ?? {}) as {
        folderPath?: string;
        projectId?: string;
        title?: string;
        selectedGroupKey?: string | null;
        deepFfprobeAll?: boolean;
      };
      if (!body.folderPath || typeof body.folderPath !== 'string') {
        res.status(400).json({ error: 'Informe o caminho absoluto da pasta a analisar.' });
        return;
      }
      try {
        const result = await scanFolderForRecovery({
          folderPath: body.folderPath,
          projectId: body.projectId,
          title: body.title,
          selectedGroupKey: body.selectedGroupKey ?? null,
          deviceId: extractDeviceId(req),
          persistProject: true,
          deepFfprobeAll: Boolean(body.deepFfprobeAll),
        });
        res.json(result);
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
      }
    })
  );

  // Batch multipart upload for browser/public-web users (supports incremental batches!)
  router.post(
    '/upload-fragments',
    uploadFragmentsMiddleware.array('files', 200),
    asyncHandler(async (req: Request, res: Response) => {
      const files = (req.files as Express.Multer.File[] | undefined) ?? [];
      const projectId =
        (req as Request & { _eponaUploadProjectId?: string })._eponaUploadProjectId ||
        String(req.body?.projectId || '');
      if (!projectId || !/^[a-zA-Z0-9_-]{4,80}$/.test(projectId)) {
        res.status(400).json({ error: 'Nenhum arquivo ou identificador de lote válido recebido.' });
        return;
      }

      const stagingDir = getRecoveryUploadsDir(projectId);
      const finalize = req.body?.finalize !== 'false' && req.body?.finalize !== false;

      if (!finalize) {
        res.json({
          projectId,
          uploadedCount: files.length,
          stagingReady: true,
        });
        return;
      }

      const result = await scanFolderForRecovery({
        folderPath: stagingDir,
        projectId,
        title: typeof req.body?.title === 'string' ? req.body.title : undefined,
        selectedGroupKey:
          typeof req.body?.selectedGroupKey === 'string' && req.body.selectedGroupKey.trim()
            ? req.body.selectedGroupKey.trim()
            : null,
        deviceId: extractDeviceId(req),
        persistProject: true,
        allowInternalStagingPath: true,
      });
      res.json({
        ...result,
        uploadedCount: files.length,
      });
    })
  );

  // Re-analyze an existing recovered project (e.g. after selecting a project group)
  router.post(
    '/projects/:id/rescan',
    asyncHandler(async (req: Request, res: Response) => {
      const id = String(req.params.id);
      const existing = getRecoveredProject(id);
      if (!existing) {
        res.status(404).json({ error: 'Projeto recuperado não encontrado.' });
        return;
      }
      if (!isAllowedOwner(existing.deviceId, extractDeviceId(req))) {
        res.status(403).json({ error: 'Acesso não autorizado a este projeto.' });
        return;
      }
      const body = (req.body ?? {}) as { selectedGroupKey?: string | null; title?: string };
      const uploadsRoot = path.resolve(process.cwd(), 'data', 'recovery_uploads');
      const isInternalUpload = path
        .resolve(existing.sourceRootPath)
        .startsWith(`${uploadsRoot}${path.sep}`);

      const result = await scanFolderForRecovery({
        folderPath: existing.sourceRootPath,
        projectId: existing.id,
        title: body.title ?? existing.title,
        selectedGroupKey: body.selectedGroupKey ?? null,
        deviceId: existing.deviceId,
        persistProject: true,
        allowInternalStagingPath: isInternalUpload,
      });
      res.json(result);
    })
  );

  // Attach original document (BookRecord) to enable gap-only continuation
  router.post('/projects/:id/attach-document', (req: Request, res: Response) => {
    const id = String(req.params.id);
    const existing = getRecoveredProject(id);
    if (!existing) {
      res.status(404).json({ error: 'Projeto recuperado não encontrado.' });
      return;
    }
    if (!isAllowedOwner(existing.deviceId, extractDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este projeto.' });
      return;
    }
    const bookId = String((req.body ?? {}).bookId || '').trim();
    if (!bookId) {
      res.status(400).json({ error: 'Selecione um livro/documento da biblioteca.' });
      return;
    }
    try {
      const project = attachBookToRecoveredProject(id, bookId);
      res.json({ project });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Organize project into standardized directory layout (copy when space permits, else reference)
  router.post('/projects/:id/organize', (req: Request, res: Response) => {
    const id = String(req.params.id);
    const existing = getRecoveredProject(id);
    if (!existing) {
      res.status(404).json({ error: 'Projeto recuperado não encontrado.' });
      return;
    }
    if (!isAllowedOwner(existing.deviceId, extractDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este projeto.' });
      return;
    }
    const body = (req.body ?? {}) as {
      targetRootDir?: string;
      preferCopy?: boolean;
      attemptWavRepair?: boolean;
    };
    try {
      const out = organizeRecoveredProject(id, {
        targetRootDir: body.targetRootDir,
        preferCopy: body.preferCopy,
        attemptWavRepair: Boolean(body.attemptWavRepair),
      });
      res.json(out);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Reconstruct Voz de Epona job and optionally resume ONLY missing gaps
  router.post(
    '/projects/:id/continue',
    asyncHandler(async (req: Request, res: Response) => {
      const id = String(req.params.id);
      const existing = getRecoveredProject(id);
      if (!existing) {
        res.status(404).json({ error: 'Projeto recuperado não encontrado.' });
        return;
      }
      if (!isAllowedOwner(existing.deviceId, extractDeviceId(req))) {
        res.status(403).json({ error: 'Acesso não autorizado a este projeto.' });
        return;
      }
      const body = (req.body ?? {}) as {
        bookId?: string;
        providerId?: string;
        voiceId?: string;
        voiceName?: string;
        startWorker?: boolean;
      };
      try {
        const out = reconstructJobFromRecovery({
          projectId: id,
          bookId: body.bookId,
          providerId: body.providerId,
          voiceId: body.voiceId,
          voiceName: body.voiceName,
        });
        if (body.startWorker && out.job.status !== 'paused_ffmpeg') {
          await jobRunner.resumeJob(out.job.id);
        }
        res.json({
          ...out,
          job: store.getJob(out.job.id) ?? out.job,
        });
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
      }
    })
  );

  // Memory-safe progressive assembly of available valid fragments
  router.post(
    '/projects/:id/assemble',
    asyncHandler(async (req: Request, res: Response) => {
      const id = String(req.params.id);
      const existing = getRecoveredProject(id);
      if (!existing) {
        res.status(404).json({ error: 'Projeto recuperado não encontrado.' });
        return;
      }
      if (!isAllowedOwner(existing.deviceId, extractDeviceId(req))) {
        res.status(403).json({ error: 'Acesso não autorizado a este projeto.' });
        return;
      }
      const body = (req.body ?? {}) as { targetFormat?: 'mp3' | 'wav' };
      try {
        const out = await assembleRecoveredFragments(id, {
          targetFormat: body.targetFormat === 'wav' ? 'wav' : 'mp3',
        });
        res.json(out);
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
      }
    })
  );

  // Stream / Range download of assembled recovered audiobook
  router.get('/projects/:id/download', (req: Request, res: Response) => {
    const id = String(req.params.id);
    const project = getRecoveredProject(id);
    if (!project || !project.assembledOutputPath) {
      res.status(404).json({ error: 'Audiolivro recuperado ainda não foi montado.' });
      return;
    }
    if (!isAllowedOwner(project.deviceId, extractDeviceId(req))) {
      res.status(403).json({ error: 'Acesso não autorizado a este projeto.' });
      return;
    }
    if (!fs.existsSync(project.assembledOutputPath)) {
      res.status(404).json({ error: 'Arquivo final não encontrado no disco.' });
      return;
    }

    const filePath = project.assembledOutputPath;
    const stat = fs.statSync(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const contentType = ext === '.wav' ? 'audio/wav' : 'audio/mpeg';
    const downloadName = path.basename(filePath).replace(/[^a-zA-Z0-9._-]/g, '_');

    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const m = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
      if (m) {
        const start = Number.parseInt(m[1], 10);
        const end = m[2] ? Math.min(stat.size - 1, Number.parseInt(m[2], 10)) : stat.size - 1;
        if (start >= 0 && start <= end && start < stat.size) {
          res.status(206);
          res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
          res.setHeader('Content-Length', String(end - start + 1));
          fs.createReadStream(filePath, { start, end }).pipe(res);
          return;
        }
      }
    }

    res.setHeader('Content-Length', String(stat.size));
    fs.createReadStream(filePath).pipe(res);
  });

  return router;
}
