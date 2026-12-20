import { getOrCreateDeviceId } from './deviceIdentity';

export interface SafeApiResponse<T = any> {
  ok: boolean;
  status: number;
  data?: T;
  errorText?: string;
  isHtml?: boolean;
  authRedirect?: boolean;
  serverWarmingUp?: boolean;
  backendReachable?: boolean;
  rateLimited?: boolean;
  retryAfterMs?: number;
  contentType?: string;
}

export interface ApiRequestMeta {
  url?: string;
  method?: string;
}

export interface SafeApiFetchOptions extends RequestInit {
  retryOn429?: boolean;
  skipCooldownWait?: boolean;
}

const DEFAULT_RATE_LIMIT_BACKOFF_MS = 3500;
const MAX_RATE_LIMIT_BACKOFF_MS = 30_000;
let globalRateLimitUntilMs = 0;
const inflightGetRequests = new Map<string, Promise<SafeApiResponse<any>>>();

export function getRateLimitRemainingMs(): number {
  return Math.max(0, globalRateLimitUntilMs - Date.now());
}

export function isRateLimitCoolingDown(): boolean {
  return Date.now() < globalRateLimitUntilMs;
}

function noteRateLimit(retryAfterMs?: number): number {
  const duration = Math.min(
    MAX_RATE_LIMIT_BACKOFF_MS,
    Math.max(1500, retryAfterMs || DEFAULT_RATE_LIMIT_BACKOFF_MS)
  );
  const until = Date.now() + duration;
  if (until > globalRateLimitUntilMs) {
    globalRateLimitUntilMs = until;
  }
  return duration;
}

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(MAX_RATE_LIMIT_BACKOFF_MS, Math.max(1000, Math.round(seconds * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) {
      return Math.min(MAX_RATE_LIMIT_BACKOFF_MS, Math.max(1000, delta));
    }
  }
  return undefined;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function extractApiErrorMessage(data: unknown, fallback: string): string {
  if (!data || typeof data !== 'object') return fallback;
  const obj = data as Record<string, unknown>;
  if (typeof obj.error === 'string' && obj.error.trim()) return obj.error;
  if (obj.error && typeof obj.error === 'object') {
    const nested = obj.error as Record<string, unknown>;
    if (typeof nested.message === 'string' && nested.message.trim()) return nested.message;
  }
  if (obj.errorDetail && typeof obj.errorDetail === 'object') {
    const nested = obj.errorDetail as Record<string, unknown>;
    if (typeof nested.message === 'string' && nested.message.trim()) return nested.message;
  }
  if (typeof obj.message === 'string' && obj.message.trim()) return obj.message;
  return fallback;
}

function looksLikeHtml(text: string, contentType: string): boolean {
  if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) {
    return true;
  }
  const trimmed = text.trim().toLowerCase();
  return (
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<html') ||
    trimmed.startsWith('<head') ||
    trimmed.startsWith('<body')
  );
}

function isProxyAuthCookieRedirect(res: Response, rawText: string): boolean {
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    return true;
  }
  const finalUrl = (res.url || '').toLowerCase();
  const locationHeader = (res.headers.get('location') || '').toLowerCase();
  const body = rawText.toLowerCase();
  if (
    finalUrl.includes('__cookie_check') ||
    finalUrl.includes('applet-auth-bridge') ||
    finalUrl.includes('accounts.google.com') ||
    finalUrl.includes('/_ah/') ||
    locationHeader.includes('__cookie_check') ||
    locationHeader.includes('applet-auth-bridge') ||
    locationHeader.includes('accounts.google.com')
  ) {
    return true;
  }
  return (
    body.includes('__cookie_check') ||
    body.includes('authflowtestcookieisset') ||
    body.includes('action required to load your app') ||
    body.includes('applet-auth-bridge')
  );
}

function isProxyWarmupHtml(res: Response, rawText: string): boolean {
  if (res.status === 502 || res.status === 504) {
    return true;
  }
  const body = rawText.toLowerCase();
  return (
    body.includes('<title>starting server...</title>') ||
    (body.includes('starting server') && body.includes('please wait'))
  );
}

function sanitizeUrlForLog(rawUrl: string): string {
  if (!rawUrl) return 'desconhecida';
  // Strip query parameters/fragments so accidental tokens in URLs are never logged
  return rawUrl.split('?')[0].split('#')[0];
}

function logApiDiagnostic(
  details: {
    url: string;
    method: string;
    status: number;
    contentType: string;
    redirected: boolean;
    reason: string;
    preview?: string;
  },
  level: 'error' | 'warn' = 'error'
): void {
  const payload = {
    url: sanitizeUrlForLog(details.url),
    method: details.method,
    status: details.status,
    redirected: details.redirected,
    contentType: details.contentType || '(ausente)',
    reason: details.reason,
    preview: details.preview ? details.preview.slice(0, 140) : undefined,
  };
  if (level === 'warn') {
    console.warn('[VozDeEpona][API HTTP]', payload);
  } else {
    console.error('[VozDeEpona][API HTTP]', payload);
  }
}

export async function parseSafeJsonResponse<T = any>(
  res: Response,
  meta?: ApiRequestMeta
): Promise<SafeApiResponse<T>> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const requestUrl = meta?.url || res.url || '';
  const method = (meta?.method || 'GET').toUpperCase();
  const displayRoute = sanitizeUrlForLog(requestUrl);
  const isJsonContentType =
    contentType.includes('application/json') || contentType.includes('+json');
  const retryAfterMs =
    res.status === 429 ? parseRetryAfterMs(res.headers.get('retry-after')) : undefined;

  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    const locationHeader = res.headers.get('location') || '';
    const routeHint =
      displayRoute && displayRoute !== 'desconhecida' ? ` (${method} ${displayRoute})` : '';
    logApiDiagnostic({
      url: locationHeader || requestUrl,
      method,
      status: res.status || 302,
      contentType,
      redirected: true,
      reason: 'OPAQUE_PROXY_AUTH_REDIRECT',
    });
    return {
      ok: false,
      status: res.status || 302,
      isHtml: true,
      authRedirect: true,
      contentType,
      errorText: `A requisição${routeHint} foi interceptada pelo proxy de autenticação/cookies do ambiente (redirecionamento HTTP ${res.status || 302}) antes de alcançar o servidor da aplicação. Atualize a sessão da página ou abra o app em uma nova aba fora do iframe para renovar os cookies e tente novamente.`,
    };
  }

  const rawText = await res.text().catch(() => '');
  const trimmed = rawText.trim();

  if (res.status === 429 && !isJsonContentType) {
    const backoffMs = noteRateLimit(retryAfterMs);
    logApiDiagnostic(
      {
        url: requestUrl,
        method,
        status: res.status,
        contentType,
        redirected: Boolean(res.redirected),
        reason: 'RATE_LIMIT_429',
        preview: trimmed || 'Rate exceeded.',
      },
      'warn'
    );
    return {
      ok: false,
      status: 429,
      isHtml: false,
      rateLimited: true,
      retryAfterMs: backoffMs,
      contentType,
      errorText:
        'Limite temporário de requisições no servidor atingido (HTTP 429). Aguardando alguns segundos para continuar.',
    };
  }

  if (!isJsonContentType) {
    const isHtml = looksLikeHtml(rawText, contentType);
    const authRedirect = isProxyAuthCookieRedirect(res, rawText);
    const warmupHtml = !authRedirect && isProxyWarmupHtml(res, rawText);
    logApiDiagnostic(
      {
        url: res.redirected && res.url ? res.url : requestUrl,
        method,
        status: res.status,
        contentType,
        redirected: Boolean(res.redirected),
        reason: authRedirect
          ? 'AUTH_COOKIE_REDIRECT'
          : warmupHtml
            ? 'SERVER_WARMING_UP'
            : isHtml
              ? 'UNEXPECTED_HTML_RESPONSE'
              : 'NON_JSON_CONTENT_TYPE',
        preview: trimmed,
      },
      warmupHtml ? 'warn' : 'error'
    );

    if (authRedirect) {
      const routeHint =
        displayRoute && displayRoute !== 'desconhecida' ? ` (${method} ${displayRoute})` : '';
      return {
        ok: false,
        status: res.status,
        isHtml: true,
        authRedirect: true,
        contentType,
        errorText: `A requisição${routeHint} foi interceptada pelo proxy de autenticação/cookies do ambiente (HTTP ${res.status} após redirecionamento) antes de alcançar o servidor da aplicação. Recarregue a página ou abra o app fora do iframe para renovar os cookies de sessão e tente novamente.`,
      };
    }

    if (warmupHtml) {
      const routeHint = displayRoute && displayRoute !== 'desconhecida' ? ` (${method} ${displayRoute})` : '';
      return {
        ok: false,
        status: res.status,
        isHtml: true,
        serverWarmingUp: true,
        contentType,
        errorText: `O servidor da aplicação está reiniciando ou aquecendo no momento${routeHint} (HTTP ${res.status}). Aguarde alguns segundos e tente novamente.`,
      };
    }

    if (isHtml) {
      const routeHint = displayRoute && displayRoute !== 'desconhecida' ? ` (${method} ${displayRoute})` : '';
      return {
        ok: false,
        status: res.status,
        isHtml: true,
        contentType,
        errorText: `Servidor retornou HTML inesperado (HTTP ${res.status}) em vez de JSON${routeHint}. Verifique a rota da API.`,
      };
    }

    if (!trimmed) {
      return {
        ok: false,
        status: res.status,
        contentType,
        errorText: `Servidor retornou resposta vazia (HTTP ${res.status})${displayRoute ? ` em ${method} ${displayRoute}` : ''}.`,
      };
    }

    return {
      ok: false,
      status: res.status,
      contentType,
      errorText: trimmed.slice(0, 280) || `Resposta inesperada do servidor (HTTP ${res.status}).`,
    };
  }

  if (!trimmed) {
    if (res.ok) {
      return {
        ok: true,
        status: res.status,
        contentType,
        data: {} as T,
      };
    }
    logApiDiagnostic({
      url: requestUrl,
      method,
      status: res.status,
      contentType,
      redirected: Boolean(res.redirected),
      reason: 'EMPTY_JSON_ERROR_BODY',
    });
    return {
      ok: false,
      status: res.status,
      contentType,
      errorText: `Resposta JSON vazia do servidor (HTTP ${res.status})${displayRoute ? ` em ${method} ${displayRoute}` : ''}.`,
    };
  }

  try {
    const data = JSON.parse(rawText) as T;
    if (!res.ok) {
      const msg = extractApiErrorMessage(data, `Erro HTTP ${res.status}`);
      const is429 = res.status === 429;
      const backoffMs = is429 ? noteRateLimit(retryAfterMs) : undefined;
      logApiDiagnostic(
        {
          url: requestUrl,
          method,
          status: res.status,
          contentType,
          redirected: Boolean(res.redirected),
          reason: is429 ? 'RATE_LIMIT_429' : 'HTTP_ERROR_JSON',
          preview: msg,
        },
        is429 ? 'warn' : 'error'
      );
      return {
        ok: false,
        status: res.status,
        contentType,
        data,
        rateLimited: is429 || undefined,
        retryAfterMs: backoffMs,
        errorText: msg,
      };
    }
    return {
      ok: true,
      status: res.status,
      contentType,
      data,
    };
  } catch (err) {
    const isHtml = looksLikeHtml(rawText, contentType);
    logApiDiagnostic({
      url: requestUrl,
      method,
      status: res.status,
      contentType,
      redirected: Boolean(res.redirected),
      reason: isHtml ? 'HTML_WITH_JSON_HEADER' : 'INVALID_JSON_SYNTAX',
      preview: trimmed,
    });
    return {
      ok: false,
      status: res.status || 500,
      isHtml,
      contentType,
      errorText: isHtml
        ? `Servidor retornou HTML inesperado (HTTP ${res.status}) em vez de JSON. Verifique a rota da API.`
        : `Falha ao interpretar JSON da API: ${(err as Error).message}`,
    };
  }
}

async function probeBackendHealth(): Promise<{
  reachable: boolean;
  authRedirect?: boolean;
  serverWarmingUp?: boolean;
  status?: number;
}> {
  try {
    const probeRes = await fetch('/api/health', {
      method: 'GET',
      credentials: 'same-origin',
      redirect: 'manual',
      cache: 'no-store',
    });
    const parsed = await parseSafeJsonResponse<{ ok?: boolean }>(probeRes, {
      url: '/api/health',
      method: 'GET',
    });
    if (parsed.ok) {
      return { reachable: true, status: probeRes.status };
    }
    return {
      reachable: false,
      authRedirect: parsed.authRedirect,
      serverWarmingUp: parsed.serverWarmingUp,
      status: parsed.status,
    };
  } catch {
    return { reachable: false };
  }
}

async function executeSafeApiFetch<T = any>(
  input: RequestInfo | URL,
  url: string,
  method: string,
  options?: SafeApiFetchOptions
): Promise<SafeApiResponse<T>> {
  const { retryOn429 = true, skipCooldownWait = false, ...fetchInit } = options || {};
  const isIdempotent = method === 'GET' || method === 'HEAD';
  const maxAttempts = isIdempotent && retryOn429 ? 3 : 1;
  const isApiPath =
    url.startsWith('/api') ||
    (() => {
      try {
        return new URL(url).pathname.startsWith('/api');
      } catch {
        return false;
      }
    })();

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (isIdempotent && !skipCooldownWait) {
      const remaining = getRateLimitRemainingMs();
      if (remaining > 0) {
        await sleepMs(Math.min(remaining, 4500));
      }
    }

    try {
      const mergedHeaders = new Headers(fetchInit.headers || {});
      if (isApiPath && !mergedHeaders.has('X-Epona-Device-Id')) {
        mergedHeaders.set('X-Epona-Device-Id', getOrCreateDeviceId());
      }
      const res = await fetch(input, {
        ...fetchInit,
        headers: mergedHeaders,
        credentials: fetchInit.credentials ?? 'same-origin',
        redirect: fetchInit.redirect ?? (isApiPath ? 'manual' : 'follow'),
        cache: fetchInit.cache ?? (isApiPath ? 'no-store' : undefined),
      });
      const parsed = await parseSafeJsonResponse<T>(res, { url, method });
      if (parsed.serverWarmingUp && isIdempotent && attempt < maxAttempts) {
        await sleepMs(1200 * attempt);
        continue;
      }
      if (parsed.status === 429 && attempt < maxAttempts) {
        const waitMs = Math.min(
          8000,
          (parsed.retryAfterMs || DEFAULT_RATE_LIMIT_BACKOFF_MS) * attempt +
            Math.floor(Math.random() * 450)
        );
        await sleepMs(waitMs);
        continue;
      }
      return parsed;
    } catch (err) {
      const isAborted =
        Boolean(fetchInit.signal?.aborted) ||
        (err instanceof Error && err.name === 'AbortError');
      if (isAborted) {
        return {
          ok: false,
          status: 0,
          errorText: 'Requisição cancelada.',
        };
      }
      const message = (err as Error)?.message || 'Erro de conexão com o servidor.';
      if (isIdempotent && attempt < maxAttempts) {
        await sleepMs(600 * attempt + Math.floor(Math.random() * 250));
        continue;
      }
      console.error('[VozDeEpona][API Network]', {
        url: sanitizeUrlForLog(url),
        method,
        error: message,
      });

      if (isApiPath && sanitizeUrlForLog(url) !== '/api/health') {
        const health = await probeBackendHealth();
        if (health.authRedirect) {
          return {
            ok: false,
            status: health.status || 302,
            isHtml: true,
            authRedirect: true,
            backendReachable: false,
            errorText: `A requisição (${method} ${sanitizeUrlForLog(url)}) foi bloqueada ou redirecionada pelo proxy de autenticação/cookies do ambiente antes de alcançar o servidor da aplicação. Atualize a sessão da página ou abra o app em uma nova aba fora do iframe e tente novamente.`,
          };
        }
        if (health.serverWarmingUp) {
          return {
            ok: false,
            status: health.status || 502,
            isHtml: true,
            serverWarmingUp: true,
            backendReachable: false,
            errorText: `O servidor da aplicação está reiniciando ou aquecendo no momento (${method} ${sanitizeUrlForLog(url)}). Aguarde alguns segundos e tente novamente.`,
          };
        }
        if (health.reachable) {
          return {
            ok: false,
            status: 0,
            backendReachable: true,
            errorText: `Falha de conexão ao acessar ${sanitizeUrlForLog(url)}: ${message} (servidor ativo, mas a transferência da requisição foi interrompida pelo proxy ou pela rede).`,
          };
        }
      }

      return {
        ok: false,
        status: 0,
        backendReachable: false,
        errorText: `Falha de conexão ao acessar ${sanitizeUrlForLog(url)}: ${message}`,
      };
    }
  }

  return {
    ok: false,
    status: 429,
    rateLimited: true,
    errorText:
      'Limite temporário de requisições no servidor atingido (HTTP 429). Aguardando alguns segundos para continuar.',
  };
}

export async function safeApiFetch<T = any>(
  input: RequestInfo | URL,
  init?: SafeApiFetchOptions
): Promise<SafeApiResponse<T>> {
  const url =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  const method = (init?.method || 'GET').toUpperCase();

  // Coalesce identical concurrent GET requests (without custom AbortSignal) to avoid proxy bursts
  const canDeduplicate = method === 'GET' && !init?.signal && typeof input === 'string';
  if (canDeduplicate) {
    const existing = inflightGetRequests.get(url);
    if (existing) {
      return existing as Promise<SafeApiResponse<T>>;
    }
    const promise = executeSafeApiFetch<T>(input, url, method, init).finally(() => {
      inflightGetRequests.delete(url);
    });
    inflightGetRequests.set(url, promise);
    return promise;
  }

  return executeSafeApiFetch<T>(input, url, method, init);
}
