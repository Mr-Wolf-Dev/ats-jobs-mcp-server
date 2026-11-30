import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { delay, http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import {
  HttpStatusError,
  fetchJsonWithRetry,
  fetchTextWithRetry,
  parseRetryAfterMs,
} from '../../src/shared/http-client.js';

const TEST_URL = 'https://api.example.com/items';
const server = setupServer();

beforeAll(() => server.listen());
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe('fetchJsonWithRetry', () => {
  it('returns parsed JSON on 200 OK', async () => {
    server.use(
      http.get(TEST_URL, () => HttpResponse.json({ ok: true, items: ['a', 'b'] })),
    );

    const data = await fetchJsonWithRetry<{ ok: boolean; items: string[] }>(TEST_URL, {
      retryDelayMs: 0,
    });

    expect(data).toEqual({ ok: true, items: ['a', 'b'] });
  });

  it('retries on 429 and 503 before succeeding', async () => {
    let attempts = 0;

    server.use(
      http.get(TEST_URL, () => {
        attempts += 1;
        if (attempts === 1) {
          return new HttpResponse(null, { status: 429 });
        }
        if (attempts === 2) {
          return new HttpResponse(null, { status: 503 });
        }
        return HttpResponse.json({ recovered: true });
      }),
    );

    const data = await fetchJsonWithRetry<{ recovered: boolean }>(TEST_URL, {
      maxRetries: 3,
      retryDelayMs: 0,
    });

    expect(attempts).toBe(3);
    expect(data).toEqual({ recovered: true });
  });

  it('does not retry on 400 Bad Request', async () => {
    let attempts = 0;

    server.use(
      http.get(TEST_URL, () => {
        attempts += 1;
        return new HttpResponse(null, { status: 400 });
      }),
    );

    await expect(
      fetchJsonWithRetry(TEST_URL, { maxRetries: 3, retryDelayMs: 0 }),
    ).rejects.toThrow('HTTP 400');

    expect(attempts).toBe(1);
  });
});

describe('fetchJsonWithRetry hardening', () => {
  it('throws an HttpStatusError carrying the status code', async () => {
    server.use(http.get(TEST_URL, () => new HttpResponse(null, { status: 404 })));

    const err = await fetchJsonWithRetry(TEST_URL, { maxRetries: 2, retryDelayMs: 0 }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HttpStatusError);
    expect((err as HttpStatusError).statusCode).toBe(404);
  });

  it('aborts slow requests after timeoutMs', async () => {
    server.use(
      http.get(TEST_URL, async () => {
        await delay(1000);
        return HttpResponse.json({ late: true });
      }),
    );

    const started = Date.now();
    await expect(
      fetchJsonWithRetry(TEST_URL, { maxRetries: 1, retryDelayMs: 0, timeoutMs: 100 }),
    ).rejects.toThrow(/timeout/i);
    expect(Date.now() - started).toBeLessThan(900);
  });

  it('honours Retry-After on 429 before retrying', async () => {
    let attempts = 0;
    server.use(
      http.get(TEST_URL, () => {
        attempts += 1;
        if (attempts === 1) {
          return new HttpResponse(null, { status: 429, headers: { 'Retry-After': '1' } });
        }
        return HttpResponse.json({ ok: true });
      }),
    );

    const started = Date.now();
    await fetchJsonWithRetry(TEST_URL, { maxRetries: 2, retryDelayMs: 0 });
    expect(attempts).toBe(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  it('caps Retry-After with maxRetryAfterMs', async () => {
    let attempts = 0;
    server.use(
      http.get(TEST_URL, () => {
        attempts += 1;
        if (attempts === 1) {
          return new HttpResponse(null, { status: 503, headers: { 'Retry-After': '120' } });
        }
        return HttpResponse.json({ ok: true });
      }),
    );

    const started = Date.now();
    await fetchJsonWithRetry(TEST_URL, { maxRetries: 2, retryDelayMs: 0, maxRetryAfterMs: 50 });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('fetchTextWithRetry', () => {
  it('returns the raw body for XML/RSS endpoints', async () => {
    server.use(
      http.get(TEST_URL, () =>
        HttpResponse.text('<rss><channel></channel></rss>', {
          headers: { 'Content-Type': 'application/rss+xml' },
        }),
      ),
    );

    await expect(fetchTextWithRetry(TEST_URL, { retryDelayMs: 0 })).resolves.toBe(
      '<rss><channel></channel></rss>',
    );
  });
});

describe('parseRetryAfterMs', () => {
  it('parses delta-seconds and HTTP dates', () => {
    const now = Date.UTC(2026, 10, 30, 10, 0, 0);
    expect(parseRetryAfterMs('3', now)).toBe(3000);
    expect(parseRetryAfterMs('Mon, 30 Nov 2026 10:00:05 GMT', now)).toBe(5000);
    expect(parseRetryAfterMs(undefined, now)).toBeNull();
    expect(parseRetryAfterMs('soon', now)).toBeNull();
  });
});
