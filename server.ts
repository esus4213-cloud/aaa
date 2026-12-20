import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createApiRouter } from './server/routes/api.ts';
import { initializeFfmpegResolver } from './server/media/ffmpegResolver.ts';
import { ensurePiperProvisioned } from './server/tts/providers.ts';
import { videoRunner } from './server/video/videoRunner.ts';
import { jobRunner } from './server/worker/jobRunner.ts';

function sendApiJsonError(
  res: express.Response,
  status: number,
  code: string,
  message: string
): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.status(status).type('application/json').json({
    success: false,
    error: message,
    errorDetail: {
      code,
      message,
    },
  });
}

function isApiPath(req: express.Request): boolean {
  const pathOnly = (req.originalUrl || req.url || req.path || '').split('?')[0];
  return pathOnly === '/api' || pathOnly.startsWith('/api/');
}

function isAllowedCorsOrigin(origin: string, req: express.Request): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;

    const forwardedHost = (req.get('x-forwarded-host') || '').split(',')[0].trim();
    const requestHost = forwardedHost || req.get('host') || '';
    if (requestHost && parsed.host.toLowerCase() === requestHost.toLowerCase()) {
      return true;
    }

    if (process.env.APP_URL) {
      try {
        const appOrigin = new URL(process.env.APP_URL).origin;
        if (parsed.origin === appOrigin) return true;
      } catch {
        // ignore invalid APP_URL
      }
    }

    const hostLower = parsed.hostname.toLowerCase();
    if (hostLower === 'localhost' || hostLower === '127.0.0.1' || hostLower === '[::1]') {
      return true;
    }

    if (
      parsed.protocol === 'https:' &&
      (hostLower === 'aistudio.google.com' || hostLower === 'makersuite.google.com')
    ) {
      return true;
    }

    return false;
  } catch {
    return false;
  }
}

export async function createServerApp(): Promise<express.Express> {
  const app = express();
  app.set('trust proxy', true);

  app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const origin = req.headers.origin;
    if (typeof origin === 'string' && isAllowedCorsOrigin(origin, req)) {
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader(
        'Access-Control-Allow-Methods',
        'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD'
      );
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-Requested-With, Range, X-Epona-Device-Id'
      );
      res.setHeader(
        'Access-Control-Expose-Headers',
        'Content-Disposition, Content-Length, Content-Range, Accept-Ranges'
      );
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '15mb' }));
  app.use(express.urlencoded({ extended: true, limit: '15mb' }));

  app.use('/api', createApiRouter());

  // Guarantee any error inside /api/* (including JSON SyntaxError or MulterError) returns JSON, never HTML
  app.use(
    '/api',
    (
      err: unknown,
      req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      const errObj = err as {
        name?: string;
        status?: number;
        statusCode?: number;
        code?: string;
        type?: string;
        message?: string;
      };
      console.error('[VozDeEpona][API Error]', {
        method: req.method,
        path: req.originalUrl,
        code: errObj?.code || errObj?.type,
        error: err instanceof Error ? err.message : String(err),
      });

      if (err instanceof SyntaxError && 'body' in errObj) {
        sendApiJsonError(
          res,
          400,
          'INVALID_JSON_BODY',
          'Corpo JSON inválido enviado para a API.'
        );
        return;
      }

      if (errObj?.code === 'LIMIT_FILE_SIZE') {
        sendApiJsonError(
          res,
          413,
          'FILE_TOO_LARGE',
          'O arquivo enviado excede o limite máximo permitido de 60 MB.'
        );
        return;
      }

      if (errObj?.name === 'MulterError') {
        sendApiJsonError(
          res,
          400,
          errObj.code || 'UPLOAD_ERROR',
          `Falha ao processar o envio do arquivo: ${errObj.message || 'formato multipart inválido.'}`
        );
        return;
      }

      const status =
        typeof errObj?.status === 'number' && errObj.status >= 400 && errObj.status < 600
          ? errObj.status
          : typeof errObj?.statusCode === 'number' &&
              errObj.statusCode >= 400 &&
              errObj.statusCode < 600
            ? errObj.statusCode
            : 500;

      sendApiJsonError(
        res,
        status,
        errObj?.code || (status === 500 ? 'INTERNAL_SERVER_ERROR' : 'API_REQUEST_ERROR'),
        status === 500
          ? 'Erro interno no servidor ao processar a solicitação.'
          : errObj?.message || 'Erro ao processar a solicitação na API.'
      );
    }
  );

  // Catch-all for unmatched /api and /api/* routes (Express 4 app.use('/api') matches both /api and /api/...)
  app.use('/api', (req, res) => {
    sendApiJsonError(
      res,
      404,
      'API_ROUTE_NOT_FOUND',
      `Endpoint de API não encontrado (${req.method} ${req.originalUrl.split('?')[0]}).`
    );
  });

  // Defense-in-depth guard so no /api request can ever leak into static/Vite SPA HTML fallback
  app.use((req, res, next) => {
    if (isApiPath(req)) {
      sendApiJsonError(
        res,
        404,
        'API_ROUTE_NOT_FOUND',
        `Endpoint de API não encontrado (${req.method} ${req.originalUrl.split('?')[0]}).`
      );
      return;
    }
    next();
  });

  const distDir = path.resolve(process.cwd(), 'dist');
  const distIndexFile = path.join(distDir, 'index.html');
  const isProduction =
    process.env.NODE_ENV === 'production' ||
    (process.env.npm_lifecycle_event === 'start' && fs.existsSync(distIndexFile));

  if (isProduction) {
    app.use(express.static(distDir));
    app.get('*', (req, res) => {
      if (isApiPath(req)) {
        sendApiJsonError(res, 404, 'API_ROUTE_NOT_FOUND', 'Endpoint de API não encontrado.');
        return;
      }
      if (fs.existsSync(distIndexFile)) {
        res.sendFile(distIndexFile);
      } else {
        res.status(404).send('Build not found.');
      }
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  return app;
}

async function startServer() {
  const app = await createServerApp();
  const port = Number(process.env.PORT) || 3000;

  app.listen(port, '0.0.0.0', () => {
    console.log(`Voz de Epona server listening on http://0.0.0.0:${port}`);
    void (async () => {
      try {
        const ffDiag = await initializeFfmpegResolver();
        if (ffDiag.found) {
          console.log(
            `[VozDeEpona][FFmpeg] Localizado (${ffDiag.sourcePriority}): ${ffDiag.executablePath} (${ffDiag.version ?? 'ok'})`
          );
        } else {
          console.warn(`[VozDeEpona][FFmpeg] Indisponível na inicialização: ${ffDiag.lastError}`);
        }
      } catch (err) {
        console.warn('[VozDeEpona][FFmpegStartup]', (err as Error).message);
      }

      if (process.env.EPONA_AUTO_PROVISION_PIPER === '1') {
        void ensurePiperProvisioned(false).catch((err) => {
          console.warn('[VozDeEpona][PiperStartup]', (err as Error).message);
        });
      }
      void jobRunner.recoverInterruptedJobs();
      void videoRunner.recoverInterruptedVideoJobs();
    })();
  });
}

if (process.env.EPONA_NO_LISTEN !== '1') {
  process.on('unhandledRejection', (reason) => {
    console.error('[VozDeEpona][UnhandledRejection]', reason);
  });
  process.on('uncaughtExceptionMonitor', (err) => {
    console.error('[VozDeEpona][UncaughtException]', err);
  });

  startServer().catch((err) => {
    console.error('Failed to start Voz de Epona server:', err);
    process.exit(1);
  });
}
