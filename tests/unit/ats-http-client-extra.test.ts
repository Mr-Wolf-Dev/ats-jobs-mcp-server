import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { AtsHttpClient } from '../../src/adapters/ats-http-client.js';
import { RobotsDisallowedError } from '../../src/ports/job-source.js';
import { HttpStatusError } from '../../src/shared/http-client.js';

const fixture = (name: string): string =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');

const server = setupServer();
beforeAll(() => server.listen());
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const OPTS = { includeDescription: false, maxItems: 50 };
const allowAll = () => HttpResponse.text('User-agent: *\nDisallow:\n');

describe('AtsHttpClient new providers', () => {
  it('fetches Workable widget jobs (details only when descriptions are requested)', async () => {
    const seen: string[] = [];
    server.use(
      http.get('https://apply.workable.com/robots.txt', allowAll),
      http.get('https://apply.workable.com/api/v1/widget/accounts/huggingface', ({ request }) => {
        seen.push(new URL(request.url).search);
        return HttpResponse.json(JSON.parse(fixture('workable-widget.json')));
      }),
    );

    const client = new AtsHttpClient({ retryDelayMs: 0 });
    const jobs = await client.fetchBoardJobs(
      { provider: 'workable', companySlug: 'huggingface' },
      OPTS,
    );
    await client.fetchBoardJobs(
      { provider: 'workable', companySlug: 'huggingface' },
      { includeDescription: true, maxItems: 50 },
    );

    expect(jobs.map((j) => j.jobId)).toEqual([
      'workable:huggingface:81B46579FE',
      'workable:huggingface:19A136F8E2',
    ]);
    expect(seen).toEqual(['', '?details=true']);
  });

  it('fetches Recruitee offers and Personio XML from tenant subdomains', async () => {
    // Personio: the small English feed drops untranslated descriptions, so `language=en`
    // is only used when descriptions are not requested.
    const languages: Array<string | null> = [];
    server.use(
      http.get('https://bunq.recruitee.com/robots.txt', allowAll),
      http.get('https://bunq.recruitee.com/api/offers/', () =>
        HttpResponse.json(JSON.parse(fixture('recruitee-offers.json'))),
      ),
      http.get('https://1komma5grad.jobs.personio.de/robots.txt', () =>
        HttpResponse.text('User-agent: *\nAllow: /\n'),
      ),
      http.get('https://1komma5grad.jobs.personio.de/xml', ({ request }) => {
        languages.push(new URL(request.url).searchParams.get('language'));
        return HttpResponse.text(fixture('personio.xml'), {
          headers: { 'Content-Type': 'text/xml' },
        });
      }),
    );

    const client = new AtsHttpClient({ retryDelayMs: 0 });
    const rc = await client.fetchBoardJobs({ provider: 'recruitee', companySlug: 'bunq' }, OPTS);
    const pe = await client.fetchBoardJobs(
      { provider: 'personio', companySlug: '1komma5grad' },
      OPTS,
    );
    await client.fetchBoardJobs(
      { provider: 'personio', companySlug: '1komma5grad' },
      { includeDescription: true, maxItems: 50 },
    );
    expect(languages).toEqual(['en', null]);

    expect(rc).toHaveLength(2);
    expect(pe.map((j) => j.jobId)).toEqual([
      'personio:1komma5grad:2712319',
      'personio:1komma5grad:2800938',
    ]);
  });

  it('paginates the Teamtailor RSS feed with per_page/offset until a short page', async () => {
    const rss = fixture('teamtailor.rss');
    const offsets: string[] = [];
    server.use(
      http.get('https://oatly.teamtailor.com/robots.txt', allowAll),
      http.get('https://oatly.teamtailor.com/jobs.rss', ({ request }) => {
        const params = new URL(request.url).searchParams;
        offsets.push(`${params.get('offset')}/${params.get('per_page')}`);
        if (params.get('offset') === '0') {
          return HttpResponse.text(rss);
        }
        // second page: same two items with different guids, then a short page
        if (params.get('offset') === '2') {
          return HttpResponse.text(
            rss
              .replaceAll('<guid>', '<guid>p2-')
              .replace(/<item>[\s\S]*?<\/item>\s*(?=<item>)/, ''),
          );
        }
        return HttpResponse.text('<rss><channel><title>Oatly AB</title></channel></rss>');
      }),
    );

    const client = new AtsHttpClient({ retryDelayMs: 0, teamtailorPageSize: 2 });
    const jobs = await client.fetchBoardJobs(
      { provider: 'teamtailor', companySlug: 'oatly' },
      OPTS,
    );

    expect(offsets).toEqual(['0/2', '2/2']);
    expect(jobs).toHaveLength(3);
  });

  it('refuses tenants whose robots.txt disallows the feed and caches robots per host', async () => {
    let robotsHits = 0;
    let feedHits = 0;
    server.use(
      http.get('https://polestar.teamtailor.com/robots.txt', () => {
        robotsHits += 1;
        return HttpResponse.text('User-Agent: *\nDisallow: /\n');
      }),
      http.get('https://polestar.teamtailor.com/jobs.rss', () => {
        feedHits += 1;
        return HttpResponse.text(fixture('teamtailor.rss'));
      }),
    );

    const client = new AtsHttpClient({ retryDelayMs: 0 });
    const target = { provider: 'teamtailor' as const, companySlug: 'polestar' };
    await expect(client.fetchBoardJobs(target, OPTS)).rejects.toBeInstanceOf(RobotsDisallowedError);
    await expect(client.fetchBoardJobs(target, OPTS)).rejects.toBeInstanceOf(RobotsDisallowedError);

    expect(robotsHits).toBe(1);
    expect(feedHits).toBe(0);
  });

  it('treats a missing robots.txt (404) as allow-all and surfaces feed 404 as HttpStatusError', async () => {
    server.use(
      http.get(
        'https://ghost.teamtailor.com/robots.txt',
        () => new HttpResponse('nope', { status: 404 }),
      ),
      http.get(
        'https://ghost.teamtailor.com/jobs.rss',
        () => new HttpResponse('nope', { status: 404 }),
      ),
    );

    const client = new AtsHttpClient({ retryDelayMs: 0 });
    const err = await client
      .fetchBoardJobs({ provider: 'teamtailor', companySlug: 'ghost' }, OPTS)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpStatusError);
    expect((err as HttpStatusError).statusCode).toBe(404);
  });

  it('rejects subdomain slugs that are not valid hostname labels without any request', async () => {
    const client = new AtsHttpClient({ retryDelayMs: 0 });
    await expect(
      client.fetchBoardJobs({ provider: 'recruitee', companySlug: 'evil.com/x' }, OPTS),
    ).rejects.toThrow(/invalid/i);
  });
});
