import { gotScraping } from 'got-scraping';

const DEFAULT_RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRY_AFTER_MS = 30_000;

/** Process-wide traffic counters (response bodies), reported by refresh runs. */
export const httpTraffic = { requests: 0, bytes: 0 };

export interface FetchJsonOptions {
  method?: 'GET' | 'POST';
  json?: Record<string, unknown>;
  headers?: Record<string, string>;
  maxRetries?: number;
  retryDelayMs?: number;
  /** Per-attempt timeout for the whole request (default 15 s). */
  timeoutMs?: number;
  /** Upper bound for a server-provided Retry-After wait (default 30 s). */
  maxRetryAfterMs?: number;
}

/**
 * Non-2xx HTTP response. The message keeps the historical `HTTP <code> from <url>` format.
 */
export class HttpStatusError extends Error {
  constructor(
    readonly statusCode: number,
    readonly url: string,
    readonly retryAfterMs: number | null = null,
  ) {
    super(`HTTP ${statusCode} from ${url}`);
    this.name = 'HttpStatusError';
  }
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parses a Retry-After header (delta-seconds or HTTP-date) into milliseconds.
 */
export function parseRetryAfterMs(header: string | undefined, now = Date.now()): number | null {
  if (header === undefined) {
    return null;
  }
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) {
    return null;
  }
  return Math.max(0, date - now);
}

async function requestWithRetry(
  url: string,
  options: FetchJsonOptions,
  accept: string,
): Promise<string> {
  const method = options.method ?? 'GET';
  const maxRetries = options.maxRetries ?? 3;
  const retryDelayMs = options.retryDelayMs ?? 500;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;

  let lastError: unknown;

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    let waitMs = retryDelayMs * attempt;
    try {
      const response = await gotScraping({
        url,
        method,
        ...(options.json !== undefined ? { json: options.json } : {}),
        headers: {
          Accept: accept,
          ...options.headers,
        },
        http2: false,
        retry: { limit: 0 },
        timeout: { request: timeoutMs },
        throwHttpErrors: false,
      });

      httpTraffic.requests += 1;
      httpTraffic.bytes += Buffer.byteLength(response.body ?? '');
      if (response.statusCode >= 200 && response.statusCode < 300) {
        return response.body;
      }

      const retryAfterHeader = response.headers['retry-after'];
      const retryAfterMs = parseRetryAfterMs(
        Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader,
      );
      const error = new HttpStatusError(response.statusCode, url, retryAfterMs);
      if (!DEFAULT_RETRYABLE_STATUS_CODES.has(response.statusCode) || attempt === maxRetries) {
        throw error;
      }
      if (retryAfterMs !== null) {
        waitMs = Math.max(waitMs, Math.min(retryAfterMs, maxRetryAfterMs));
      }
      lastError = error;
    } catch (err) {
      lastError = err;
      if (
        attempt === maxRetries ||
        (err instanceof HttpStatusError && !DEFAULT_RETRYABLE_STATUS_CODES.has(err.statusCode))
      ) {
        throw err;
      }
      if (err instanceof HttpStatusError && err.retryAfterMs !== null) {
        waitMs = Math.max(waitMs, Math.min(err.retryAfterMs, maxRetryAfterMs));
      }
    }

    await sleep(waitMs);
  }

  throw lastError instanceof Error ? lastError : new Error(`HTTP request failed for ${url}`);
}

/**
 * Fetches a JSON endpoint via HTTP-only got-scraping with per-attempt timeouts and
 * linear-backoff retries on 429/5xx and network errors, honouring Retry-After.
 */
export async function fetchJsonWithRetry<T = unknown>(
  url: string,
  options: FetchJsonOptions = {},
): Promise<T> {
  const body = await requestWithRetry(url, options, 'application/json');
  return JSON.parse(body) as T;
}

/**
 * Same retry/timeout policy as fetchJsonWithRetry, returning the raw body (XML, RSS, robots.txt).
 */
export async function fetchTextWithRetry(
  url: string,
  options: FetchJsonOptions = {},
): Promise<string> {
  return requestWithRetry(
    url,
    options,
    'application/xml, application/rss+xml, text/xml, text/plain;q=0.9, */*;q=0.5',
  );
}
