import type { QuotaLimitScope, TtsErrorCategory } from '../types.ts';

export class TtsPipelineError extends Error {
  category: TtsErrorCategory;
  httpStatus?: number;
  retryable: boolean;
  retryAfterMs?: number;
  limitScope?: QuotaLimitScope;

  constructor(params: {
    category: TtsErrorCategory;
    message: string;
    httpStatus?: number;
    retryable: boolean;
    retryAfterMs?: number;
    limitScope?: QuotaLimitScope;
  }) {
    super(params.message);
    this.name = 'TtsPipelineError';
    this.category = params.category;
    this.httpStatus = params.httpStatus;
    this.retryable = params.retryable;
    this.retryAfterMs = params.retryAfterMs;
    this.limitScope = params.limitScope;
  }
}

export function detectQuotaLimitScope(lowerMsg: string): QuotaLimitScope {
  if (
    lowerMsg.includes('per_day') ||
    lowerMsg.includes('per day') ||
    lowerMsg.includes('daily') ||
    lowerMsg.includes('rpd') ||
    lowerMsg.includes('requestsperday') ||
    lowerMsg.includes('limite diário')
  ) {
    return 'day';
  }
  if (
    lowerMsg.includes('per_minute') ||
    lowerMsg.includes('per minute') ||
    lowerMsg.includes('rpm') ||
    lowerMsg.includes('tpm') ||
    lowerMsg.includes('requestsperminute') ||
    lowerMsg.includes('tokensperminute')
  ) {
    return 'minute';
  }
  if (
    lowerMsg.includes('project') ||
    lowerMsg.includes('free_tier') ||
    lowerMsg.includes('free tier') ||
    lowerMsg.includes('limit: 0') ||
    lowerMsg.includes('limit:0') ||
    lowerMsg.includes('billing') ||
    lowerMsg.includes('current quota') ||
    lowerMsg.includes('plan and billing') ||
    lowerMsg.includes('insufficient_quota')
  ) {
    return 'project';
  }
  return 'unknown';
}

function extractRetryAfterMs(msg: string, headers?: Record<string, string>): number | undefined {
  const headerVal =
    headers?.['retry-after'] ?? headers?.['Retry-After'] ?? headers?.['RETRY-AFTER'];
  if (headerVal) {
    const secs = Number(String(headerVal).trim());
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(3_600_000, Math.max(1000, Math.round(secs * 1000)));
    }
    const parsedDate = Date.parse(String(headerVal).trim());
    if (Number.isFinite(parsedDate)) {
      const delta = parsedDate - Date.now();
      if (delta > 0) {
        return Math.min(3_600_000, Math.max(1000, delta));
      }
    }
  }

  const delayMatch = msg.match(/(?:retry[_ -]?delay|retry\s+in)["']?\s*[:=]?\s*["']?(\d+(?:\.\d+)?)\s*s/i);
  if (delayMatch) {
    const secs = Number(delayMatch[1]);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(3_600_000, Math.max(1000, Math.round(secs * 1000)));
    }
  }

  const retryMatch = msg.match(/retry[- ]after[:\s]+(\d+(?:\.\d+)?)/i);
  if (retryMatch) {
    const secs = Number(retryMatch[1]);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(3_600_000, Math.max(1000, Math.round(secs * 1000)));
    }
  }

  return undefined;
}

export function classifyTtsError(err: unknown): TtsPipelineError {
  if (err instanceof TtsPipelineError) {
    return err;
  }

  const anyErr = err as {
    status?: number;
    statusCode?: number;
    code?: string;
    message?: string;
    headers?: Record<string, string>;
    cause?: { code?: string; message?: string };
  };

  const msg = String(anyErr?.message ?? err ?? 'Erro desconhecido no motor de voz');
  const lower = msg.toLowerCase();
  const status = anyErr?.status ?? anyErr?.statusCode;
  const sysCode = anyErr?.code ?? anyErr?.cause?.code ?? '';

  // Storage / low disk space failures
  if (
    sysCode === 'ENOSPC' ||
    sysCode === 'EDQUOT' ||
    sysCode === 'DISK_SPACE_LOW' ||
    lower.includes('enospc') ||
    lower.includes('no space left') ||
    lower.includes('espaço insuficiente') ||
    lower.includes('espaço em disco baixo')
  ) {
    return new TtsPipelineError({
      category: 'STORAGE_ERROR',
      message: `Espaço em disco insuficiente para continuar a gravação. Todos os segmentos já concluídos e checkpoints foram preservados. Libere espaço no servidor ou configure um armazenamento externo em Configurações.`,
      retryable: false,
    });
  }

  if (
    sysCode === 'EACCES' ||
    sysCode === 'EROFS' ||
    sysCode === 'EIO'
  ) {
    return new TtsPipelineError({
      category: 'STORAGE_ERROR',
      message: `Falha de armazenamento no servidor (${sysCode || 'IO'}): ${msg}`,
      retryable: false,
    });
  }

  // Auth / API Key configuration errors
  if (
    status === 401 ||
    status === 403 ||
    lower.includes('api_key_invalid') ||
    lower.includes('permission_denied') ||
    lower.includes('gemini_api_key não configurada') ||
    lower.includes('api key not valid')
  ) {
    return new TtsPipelineError({
      category: 'AUTH_OR_CONFIG',
      httpStatus: status ?? 403,
      message:
        'Chave de API ausente ou sem permissão. Verifique a configuração em Settings > Secrets no painel do ambiente.',
      retryable: false,
    });
  }

  // Stream ended without turn.end / turnComplete
  if (
    lower.includes('turn.end') ||
    lower.includes('turncomplete') ||
    lower.includes('stream_no_turn_end') ||
    lower.includes('premature')
  ) {
    return new TtsPipelineError({
      category: 'STREAM_NO_TURN_END',
      message: msg,
      retryable: true,
    });
  }

  // Audio truncation
  if (lower.includes('audio_truncated') || lower.includes('truncad')) {
    return new TtsPipelineError({
      category: 'AUDIO_TRUNCATED',
      message: msg,
      retryable: true,
    });
  }

  // Quota exhausted (daily / project / free tier / Gemini RESOURCE_EXHAUSTED with quota metric)
  const isQuotaMessage =
    lower.includes('insufficient_quota') ||
    lower.includes('quota_exhausted') ||
    lower.includes('quota exceeded') ||
    lower.includes('exceeded your current quota') ||
    lower.includes('check your plan') ||
    lower.includes('check quota') ||
    lower.includes('cota esgotada') ||
    lower.includes('cota de síntese esgotada') ||
    lower.includes('billing') ||
    lower.includes('daily limit') ||
    lower.includes('limite diário') ||
    lower.includes('rpd') ||
    lower.includes('per_day') ||
    lower.includes('requestsperday') ||
    lower.includes('free tier') ||
    lower.includes('free_tier') ||
    lower.includes('limit: 0') ||
    lower.includes('limit:0') ||
    (lower.includes('resource_exhausted') &&
      (lower.includes('quota') || lower.includes('tpm') || !lower.includes('retry-after')));

  if (isQuotaMessage) {
    const scope = detectQuotaLimitScope(lower);
    const retryAfterMs = extractRetryAfterMs(msg, anyErr?.headers);
    const scopeLabel =
      scope === 'day'
        ? 'limite diário (RPD)'
        : scope === 'minute'
          ? 'limite por minuto (RPM/TPM)'
          : scope === 'project'
            ? 'cota do projeto/nível gratuito'
            : 'cota do provedor';
    return new TtsPipelineError({
      category: 'QUOTA_EXHAUSTED',
      httpStatus: status ?? 429,
      limitScope: scope,
      retryAfterMs,
      message: `Cota de síntese esgotada (${scopeLabel}). Todos os segmentos concluídos foram preservados.`,
      retryable: false,
    });
  }

  // HTTP 429 / Transient rate limit (short retry-after or temporary throttling)
  if (
    status === 429 ||
    lower.includes('429') ||
    lower.includes('resource_exhausted') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests')
  ) {
    const retryAfterMs = extractRetryAfterMs(msg, anyErr?.headers);
    return new TtsPipelineError({
      category: 'RATE_LIMIT_429',
      httpStatus: 429,
      limitScope: 'minute',
      message: `Limite temporário de requisições (HTTP 429): ${msg}`,
      retryable: true,
      retryAfterMs,
    });
  }

  // Network / socket interruption
  if (
    sysCode === 'ECONNRESET' ||
    sysCode === 'ETIMEDOUT' ||
    sysCode === 'ENOTFOUND' ||
    sysCode === 'EPIPE' ||
    sysCode === 'UND_ERR_SOCKET' ||
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('socket') ||
    lower.includes('fetch failed') ||
    lower.includes('network') ||
    lower.includes('aborted') ||
    status === 502 ||
    status === 503 ||
    status === 504
  ) {
    return new TtsPipelineError({
      category: 'NETWORK_INTERRUPTED',
      httpStatus: status,
      message: `Interrupção de conexão com o serviço de voz: ${msg}`,
      retryable: true,
    });
  }

  return new TtsPipelineError({
    category: 'PROVIDER_ERROR',
    httpStatus: status,
    message: msg,
    retryable: status !== undefined && status >= 500,
  });
}
