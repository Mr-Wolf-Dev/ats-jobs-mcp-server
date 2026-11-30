import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CdxClient, buildSlugIndex } from '../../src/adapters/cdx-client.js';

const server = setupServer();
beforeAll(() => server.listen());
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const BASE = 'https://index.commoncrawl.org';

function client(waits: number[] = []): CdxClient {
  return new CdxClient({
    baseDelayMs: 100,
    politeDelayMs: 0,
    maxRetries: 4,
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
}

describe('CdxClient', () => {
  it('reads the latest collection id from collinfo.json', async () => {
    server.use(
      http.get(`${BASE}/collinfo.json`, () =>
        HttpResponse.json([{ id: 'CC-MAIN-2026-47' }, { id: 'CC-MAIN-2026-43' }]),
      ),
    );
    expect(await client().latestCollection()).toBe('CC-MAIN-2026-47');
  });

  it('asks for the number of pages and fetches a page with fl=url', async () => {
    const seen: string[] = [];
    server.use(
      http.get(`${BASE}/CC-MAIN-2026-47-index`, ({ request }) => {
        const url = new URL(request.url);
        seen.push(url.search);
        if (url.searchParams.get('showNumPages') === 'true') {
          return HttpResponse.json({ pages: 3, pageSize: 1, blocks: 3 });
        }
        expect(url.searchParams.get('url')).toBe('jobs.lever.co/*');
        expect(url.searchParams.get('output')).toBe('json');
        expect(url.searchParams.get('fl')).toBe('url');
        return new HttpResponse('{"url": "https://jobs.lever.co/acme/1"}\n', {
          headers: { 'Content-Type': 'text/x-ndjson' },
        });
      }),
    );
    const c = client();
    expect(await c.numPages('CC-MAIN-2026-47', 'jobs.lever.co/*')).toBe(3);
    expect(await c.fetchPage('CC-MAIN-2026-47', 'jobs.lever.co/*', 2)).toEqual([
      'https://jobs.lever.co/acme/1',
    ]);
    expect(seen[1]).toContain('page=2');
  });

  it('retries 502/504 with exponential backoff and honours Retry-After on 429/503', async () => {
    let calls = 0;
    server.use(
      http.get(`${BASE}/CC-MAIN-2026-47-index`, () => {
        calls += 1;
        if (calls === 1) return new HttpResponse('<html>504</html>', { status: 504 });
        if (calls === 2) return new HttpResponse('slow down', { status: 503, headers: { 'Retry-After': '7' } });
        if (calls === 3) return new HttpResponse('<html>502</html>', { status: 502 });
        return HttpResponse.json({ pages: 1 });
      }),
    );
    const waits: number[] = [];
    expect(await client(waits).numPages('CC-MAIN-2026-47', 'x/*')).toBe(1);
    expect(calls).toBe(4);
    expect(waits).toEqual([100, 7000, 400]);
  });

  it('retries the sporadic HTTP 400 the CDX server returns under load', async () => {
    let calls = 0;
    server.use(
      http.get(`${BASE}/CC-MAIN-2026-47-index`, () => {
        calls += 1;
        return calls === 1 ? new HttpResponse('bad', { status: 400 }) : HttpResponse.json({ pages: 8 });
      }),
    );
    expect(await client().numPages('CC-MAIN-2026-47', 'apply.workable.com/*')).toBe(8);
    expect(calls).toBe(2);
  });

  it('gives up after maxRetries and does not retry a 404', async () => {
    let calls = 0;
    server.use(
      http.get(`${BASE}/CC-MAIN-2026-47-index`, () => {
        calls += 1;
        return new HttpResponse('nope', { status: 404 });
      }),
    );
    await expect(client().numPages('CC-MAIN-2026-47', 'x/*')).rejects.toThrow(/HTTP 404/);
    expect(calls).toBe(1);
  });
});

describe('buildSlugIndex', () => {
  it('walks every query and page sequentially, dedupes slugs and records failed pages', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    server.use(
      http.get(`${BASE}/CC-MAIN-2026-47-index`, async ({ request }) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 2));
        inFlight -= 1;
        const url = new URL(request.url);
        const pattern = url.searchParams.get('url');
        if (url.searchParams.get('showNumPages') === 'true') {
          return HttpResponse.json({ pages: pattern === 'jobs.ashbyhq.com/*' ? 2 : 1 });
        }
        const page = url.searchParams.get('page');
        if (pattern === 'jobs.ashbyhq.com/*' && page === '1') {
          return new HttpResponse('<html>504</html>', { status: 504 });
        }
        if (pattern === 'jobs.ashbyhq.com/*') {
          return new HttpResponse(
            '{"url":"https://jobs.ashbyhq.com/openai/1"}\n{"url":"https://jobs.ashbyhq.com/OpenAI/2"}\n{"url":"https://jobs.ashbyhq.com/api/x"}\n',
          );
        }
        return new HttpResponse('{"url":"https://bunq.recruitee.com/o/x"}\n');
      }),
    );

    const index = await buildSlugIndex(client(), {
      collections: ['CC-MAIN-2026-47'],
      queries: [
        { provider: 'ashby', pattern: 'jobs.ashbyhq.com/*' },
        { provider: 'recruitee', pattern: '*.recruitee.com' },
      ],
      seeds: ['lever:spotify'],
      now: () => new Date('2026-11-30T10:00:00Z'),
    });

    expect(maxInFlight).toBe(1);
    expect(index.boards.map((b) => `${b.provider}:${b.slug}`)).toEqual([
      'ashby:openai',
      'lever:spotify',
      'recruitee:bunq',
    ]);
    expect(index.failedPages).toEqual(['CC-MAIN-2026-47 jobs.ashbyhq.com/* page 1']);
    expect(index.collections).toEqual(['CC-MAIN-2026-47']);
    expect(index.version).toBe('20261130T100000Z');
  });

  it('restricts a collection to some providers with the "ID:provider,provider" syntax', async () => {
    const asked: string[] = [];
    server.use(
      http.get(`${BASE}/:index`, ({ request, params }) => {
        const url = new URL(request.url);
        asked.push(`${String(params.index)} ${url.searchParams.get('url')}`);
        if (url.searchParams.get('showNumPages') === 'true') return HttpResponse.json({ pages: 1 });
        return new HttpResponse('{"url":"https://jobs.lever.co/acme/1"}\n');
      }),
    );
    const index = await buildSlugIndex(client(), {
      collections: ['CC-MAIN-2026-47:ashby', 'CC-MAIN-2025-05:lever'],
      queries: [
        { provider: 'ashby', pattern: 'jobs.ashbyhq.com/*' },
        { provider: 'lever', pattern: 'jobs.lever.co/*' },
      ],
    });
    expect([...new Set(asked)]).toEqual([
      'CC-MAIN-2026-47-index jobs.ashbyhq.com/*',
      'CC-MAIN-2025-05-index jobs.lever.co/*',
    ]);
    expect(index.collections).toEqual(['CC-MAIN-2026-47:ashby', 'CC-MAIN-2025-05:lever']);
    expect(index.boards.map((b) => `${b.provider}:${b.slug}`)).toEqual(['lever:acme']);
  });
});
