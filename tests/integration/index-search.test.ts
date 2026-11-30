import { describe, expect, it } from 'vitest';
import { refreshStatusMessage, runActor, type AtsBillingEvent } from '../../src/adapters/apify-actor.js';
import { KEYS, writeSlugIndex } from '../../src/adapters/index-layout.js';
import { refreshJobIndex } from '../../src/adapters/index-refresh.js';
import { KvJobIndex, materializeIndexedJobs, searchJobIndex } from '../../src/adapters/index-search.js';
import { MemoryIndexStore } from '../../src/adapters/memory-index-store.js';
import { parseSearchCriteria } from '../../src/domain/job-index.js';
import type { BoardTarget, NormalizedJob } from '../../src/domain/job-schema.js';
import { SlugIndexAccumulator } from '../../src/domain/slug-discovery.js';
import type { JobSource } from '../../src/ports/job-source.js';
import { HttpStatusError } from '../../src/shared/http-client.js';

const CATALOG: Record<string, Array<Partial<NormalizedJob>>> = {
  'greenhouse:stripe': [
    { title: 'Senior Rust Engineer', location: 'Dublin, Ireland', postedAt: '2026-11-28', workplaceType: 'hybrid' },
    { title: 'Account Executive', location: 'London, UK', postedAt: '2026-11-29', workplaceType: 'onsite' },
  ],
  'ashby:openai': [
    { title: 'Rust Infrastructure Engineer', location: 'Remote - US', postedAt: '2026-11-20', isRemote: true, workplaceType: 'remote' },
    { title: 'Recruiter', location: 'San Francisco', postedAt: '2026-11-27', workplaceType: 'onsite' },
  ],
  'recruitee:bunq': [
    { title: 'Backend Engineer (Rust)', location: 'Amsterdam, Netherlands', postedAt: '2026-10-01', workplaceType: 'hybrid' },
  ],
};

function jobsFor(target: BoardTarget, withDescription: boolean): NormalizedJob[] {
  const key = `${target.provider}:${target.companySlug}`;
  return (CATALOG[key] ?? []).map((partial, i) => ({
    jobId: `${key}:${i}`,
    provider: target.provider,
    companySlug: target.companySlug,
    companyName: target.companySlug[0]?.toUpperCase() + target.companySlug.slice(1),
    title: 'x',
    department: 'Engineering',
    location: 'x',
    workplaceType: 'unknown',
    isRemote: false,
    employmentType: null,
    seniority: 'unknown',
    salaryMin: null,
    salaryMax: null,
    salaryCurrency: null,
    postedAt: null,
    jobUrl: `https://${target.companySlug}.com/jobs/${i}`,
    applyUrl: null,
    description: withDescription ? `Description of ${key}:${i}` : null,
    ...partial,
  }));
}

function catalogSource(): JobSource & { calls: Array<{ board: string; desc: boolean }> } {
  const calls: Array<{ board: string; desc: boolean }> = [];
  return {
    calls,
    async fetchBoardJobs(target, options) {
      const key = `${target.provider}:${target.companySlug}`;
      calls.push({ board: key, desc: options.includeDescription });
      if (!CATALOG[key]) throw new HttpStatusError(404, `https://ats/${key}`);
      return jobsFor(target, options.includeDescription);
    },
  };
}

async function builtIndex(now = '2026-11-30T06:00:00Z'): Promise<MemoryIndexStore> {
  const store = new MemoryIndexStore();
  const acc = new SlugIndexAccumulator();
  for (const key of Object.keys(CATALOG)) {
    const [provider, slug] = key.split(':') as [BoardTarget['provider'], string];
    acc.addBoard({ provider, companySlug: slug });
  }
  await writeSlugIndex(store, acc.toIndex({ createdAt: now, collections: [], failedPages: [] }));
  await refreshJobIndex(store, catalogSource(), { shardCount: 4, now: () => new Date(now) });
  return store;
}

function billingSpy() {
  const charges: Array<{ eventName: AtsBillingEvent; count: number }> = [];
  return {
    charges,
    billing: {
      async charge(eventName: AtsBillingEvent, count = 1) {
        charges.push({ eventName, count });
      },
    },
  };
}

describe('searchJobIndex', () => {
  it('streams all shards and keeps the top maxItems by relevance then recency', async () => {
    const index = new KvJobIndex(await builtIndex());
    const result = await searchJobIndex(
      index,
      parseSearchCriteria({ keywords: ['rust'], maxItems: 2 }),
      new Date('2026-11-30T12:00:00Z'),
    );
    expect(result.status).toBe('ok');
    expect(result.jobs.map((j) => j.jobId)).toEqual(['greenhouse:stripe:0', 'ashby:openai:0']);
    expect(result.shardsScanned).toBe(4);
    expect(result.jobsScanned).toBe(5);
    expect(result.matched).toBe(3);
    expect(result.indexUpdatedAt).toBe('2026-11-30T06:00:00.000Z');
    expect(result.indexAgeHours).toBe(6);
    expect(result.stale).toBe(false);
  });

  it('applies location, workplace and date filters', async () => {
    const index = new KvJobIndex(await builtIndex());
    const now = new Date('2026-11-30T12:00:00Z');
    const remote = await searchJobIndex(index, parseSearchCriteria({ workplaceTypes: ['remote'] }), now);
    expect(remote.jobs.map((j) => j.jobId)).toEqual(['ashby:openai:0']);
    const nl = await searchJobIndex(index, parseSearchCriteria({ locations: ['netherlands'] }), now);
    expect(nl.jobs.map((j) => j.jobId)).toEqual(['recruitee:bunq:0']);
    const recent = await searchJobIndex(index, parseSearchCriteria({ postedWithinDays: 2 }), now);
    expect(recent.jobs.map((j) => j.jobId)).toEqual(['greenhouse:stripe:1', 'greenhouse:stripe:0']);
  });

  it('flags an index older than 72 h as stale and reports a missing index', async () => {
    const index = new KvJobIndex(await builtIndex('2026-11-26T00:00:00Z'));
    const stale = await searchJobIndex(index, parseSearchCriteria({}), new Date('2026-11-30T12:00:00Z'));
    expect(stale.stale).toBe(true);
    expect(stale.warning).toMatch(/older than 72 h/);

    const missing = await searchJobIndex(
      new KvJobIndex(new MemoryIndexStore()),
      parseSearchCriteria({}),
      new Date(),
    );
    expect(missing.status).toBe('missing');
    expect(missing.jobs).toEqual([]);
    expect(missing.warning).toMatch(/not been built/);
  });

  it('looks up company domains learned during the refresh', async () => {
    const index = new KvJobIndex(await builtIndex());
    expect(await index.lookupDomain('stripe.com')).toEqual({ provider: 'greenhouse', companySlug: 'stripe' });
    expect(await index.lookupDomain('unknown.com')).toBeNull();
  });
});

describe('runActor mode "search"', () => {
  it('pushes ranked jobs with indexUpdatedAt and charges job-extracted per returned job', async () => {
    const store = await builtIndex();
    const pushed: Array<Record<string, unknown>> = [];
    const { charges, billing } = billingSpy();
    let summary: Record<string, unknown> | undefined;
    const source = catalogSource();

    await runActor(
      { mode: 'search', keywords: ['rust'], maxItems: 10 },
      {
        source,
        billing,
        index: new KvJobIndex(store),
        now: () => new Date('2026-11-30T12:00:00Z'),
        pushData: async (items) => {
          pushed.push(...(items as unknown as Array<Record<string, unknown>>));
        },
        setSummary: async (s) => {
          summary = s as unknown as Record<string, unknown>;
        },
      },
    );

    expect(pushed).toHaveLength(3);
    expect(pushed[0]).toMatchObject({
      jobId: 'greenhouse:stripe:0',
      indexUpdatedAt: '2026-11-30T06:00:00.000Z',
      description: null,
    });
    expect(charges).toEqual([{ eventName: 'job-extracted', count: 3 }]);
    expect(source.calls).toEqual([]);
    expect(summary).toMatchObject({
      mode: 'search',
      indexStatus: 'ok',
      indexVersion: '20261130T060000Z',
      indexUpdatedAt: '2026-11-30T06:00:00.000Z',
      stale: false,
      totalJobs: 3,
      filters: { keywords: ['rust'], maxItems: 10 },
    });
  });

  it('fetches descriptions live only for the boards of returned jobs', async () => {
    const store = await builtIndex();
    const pushed: NormalizedJob[] = [];
    const source = catalogSource();
    await runActor(
      { mode: 'search', keywords: ['account executive'], includeDescription: true },
      {
        source,
        billing: billingSpy().billing,
        index: new KvJobIndex(store),
        now: () => new Date('2026-11-30T12:00:00Z'),
        pushData: async (items) => {
          pushed.push(...items);
        },
      },
    );
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.description).toBe('Description of greenhouse:stripe:1');
    expect(source.calls).toEqual([{ board: 'greenhouse:stripe', desc: true }]);
  });

  it('charges nothing on empty results or when the index is missing, and says so', async () => {
    const { charges, billing } = billingSpy();
    const logs: string[] = [];
    let summary: Record<string, unknown> | undefined;
    const deps = {
      source: catalogSource(),
      billing,
      now: () => new Date('2026-11-30T12:00:00Z'),
      pushData: async () => undefined,
      log: (m: string) => logs.push(m),
      setSummary: async (s: unknown) => {
        summary = s as Record<string, unknown>;
      },
    };
    await runActor({ mode: 'search', keywords: ['astronaut'] }, { ...deps, index: new KvJobIndex(await builtIndex()) });
    expect(summary).toMatchObject({ indexStatus: 'ok', totalJobs: 0 });

    await runActor({ mode: 'search' }, { ...deps, index: new KvJobIndex(new MemoryIndexStore()) });
    expect(summary).toMatchObject({ indexStatus: 'missing', totalJobs: 0 });
    expect(logs.some((l) => /not been built/.test(l))).toBe(true);
    expect(charges).toEqual([]);
  });
});

describe('runActor mode "refresh-index"', () => {
  it('refuses without the owner token and never charges', async () => {
    const { charges, billing } = billingSpy();
    await expect(
      runActor(
        { mode: 'refresh-index', refreshToken: 'guess' },
        {
          source: catalogSource(),
          billing,
          pushData: async () => undefined,
          indexStore: new MemoryIndexStore(),
          env: { INDEX_REFRESH_TOKEN: 'owner-secret' },
        },
      ),
    ).rejects.toThrow(/reserved for the Actor owner/);
    expect(charges).toEqual([]);
  });

  it('refreshes the index for the owner without charging', async () => {
    const store = new MemoryIndexStore();
    const acc = new SlugIndexAccumulator();
    acc.addBoard({ provider: 'greenhouse', companySlug: 'stripe' });
    await writeSlugIndex(store, acc.toIndex({ createdAt: '2026-11-30T00:00:00.000Z', collections: [], failedPages: [] }));
    const { charges, billing } = billingSpy();
    let summary: Record<string, unknown> | undefined;
    await runActor(
      { mode: 'refresh-index', refreshToken: 'owner-secret' },
      {
        source: catalogSource(),
        billing,
        pushData: async () => undefined,
        setSummary: async (s) => {
          summary = s as unknown as Record<string, unknown>;
        },
        indexStore: store,
        env: { INDEX_REFRESH_TOKEN: 'owner-secret' },
      },
    );
    expect(charges).toEqual([]);
    expect(summary).toMatchObject({ mode: 'refresh-index', status: 'published' });
    expect(await store.getJson(KEYS.manifest)).not.toBeNull();
  });

  async function ownerRefresh(store: MemoryIndexStore, source: JobSource) {
    let summary: Record<string, unknown> | undefined;
    const messages: string[] = [];
    await runActor(
      { mode: 'refresh-index', refreshToken: 'owner-secret' },
      {
        source,
        billing: billingSpy().billing,
        pushData: async () => undefined,
        setSummary: async (s) => {
          summary = s as unknown as Record<string, unknown>;
        },
        setStatusMessage: async (m) => {
          messages.push(m);
        },
        log: () => undefined,
        indexStore: store,
        env: { INDEX_REFRESH_TOKEN: 'owner-secret' },
      },
    );
    return { summary, messages };
  }

  it('ends normally (no throw) when the refresh deliberately refuses to publish, and says why', async () => {
    const store = new MemoryIndexStore();
    const acc = new SlugIndexAccumulator();
    for (const slug of ['a', 'b', 'c']) acc.addBoard({ provider: 'greenhouse', companySlug: slug });
    await writeSlugIndex(store, acc.toIndex({ createdAt: '2026-11-30T00:00:00.000Z', collections: [], failedPages: [] }));
    const down: JobSource = {
      async fetchBoardJobs(target) {
        throw new HttpStatusError(503, `https://ats/${target.companySlug}`);
      },
    };
    const { summary, messages } = await ownerRefresh(store, down);
    expect(summary).toMatchObject({ mode: 'refresh-index', status: 'aborted' });
    expect(String(summary?.reason)).toMatch(/success ratio/);
    expect(messages.at(-1)).toMatch(/not published/i);
    expect(await store.getJson(KEYS.manifest)).toBeNull();
  });

  it('ends normally when the board directory is empty (nothing to refresh)', async () => {
    const store = new MemoryIndexStore();
    await writeSlugIndex(
      store,
      new SlugIndexAccumulator().toIndex({ createdAt: '2026-11-30T00:00:00.000Z', collections: [], failedPages: [] }),
    );
    const { summary, messages } = await ownerRefresh(store, catalogSource());
    expect(summary).toMatchObject({ status: 'aborted' });
    expect(String(summary?.reason)).toMatch(/no boards/i);
    expect(messages.at(-1)).toMatch(/not published/i);
  });

  it('reports a published refresh (jobs, boards, suspended providers) in the status message', async () => {
    const store = new MemoryIndexStore();
    const acc = new SlugIndexAccumulator();
    acc.addBoard({ provider: 'greenhouse', companySlug: 'stripe' });
    await writeSlugIndex(store, acc.toIndex({ createdAt: '2026-11-30T00:00:00.000Z', collections: [], failedPages: [] }));
    const { summary, messages } = await ownerRefresh(store, catalogSource());
    expect(summary).toMatchObject({ status: 'published' });
    expect(messages.at(-1)).toMatch(/published/i);
    expect(messages.at(-1)).toMatch(/2 jobs/);
  });

  it('names the providers suspended after repeated HTTP 429 in the status message', () => {
    const message = refreshStatusMessage({
      mode: 'refresh-index',
      status: 'published',
      index: { version: 'v1', jobsTotal: 10, boardsTotal: 4, rateLimitedProviders: ['workable'] },
      http: { requests: 0, bytes: 0 },
    });
    expect(message).toBe('Index v1 published: 10 jobs from 4 boards; suspended after HTTP 429: workable.');
  });

  it('still fails on a genuine crash (store write error)', async () => {
    const store = new MemoryIndexStore();
    const acc = new SlugIndexAccumulator();
    acc.addBoard({ provider: 'greenhouse', companySlug: 'stripe' });
    await writeSlugIndex(store, acc.toIndex({ createdAt: '2026-11-30T00:00:00.000Z', collections: [], failedPages: [] }));
    store.setBinary = async () => {
      throw new Error('kv write failed');
    };
    await expect(ownerRefresh(store, catalogSource())).rejects.toThrow(/kv write failed/);
  });
});

describe('companyDomains with the index', () => {
  it('uses the indexed domain -> board map before guessing slugs', async () => {
    const store = await builtIndex();
    const source = catalogSource();
    const pushed: NormalizedJob[] = [];
    let summary: Record<string, unknown> | undefined;
    await runActor(
      { companyDomains: ['stripe.com'] },
      {
        source,
        billing: billingSpy().billing,
        index: new KvJobIndex(store),
        pushData: async (items) => {
          pushed.push(...items);
        },
        setSummary: async (s) => {
          summary = s as unknown as Record<string, unknown>;
        },
      },
    );
    // Straight to greenhouse:stripe, no probing of other ATS.
    expect(source.calls.map((c) => c.board)).toEqual(['greenhouse:stripe']);
    expect(pushed).toHaveLength(2);
    expect(pushed[0]).toMatchObject({ resolvedBoard: 'greenhouse:stripe', companyDomain: 'stripe.com' });
    expect(summary).toMatchObject({
      resolved: [expect.objectContaining({ domain: 'stripe.com', domainMatch: true, matchedBy: 'index' })],
    });
  });

  it('falls back to slug guessing when the domain is not in the index', async () => {
    const store = await builtIndex();
    const source = catalogSource();
    await runActor(
      { companyDomains: ['openai.com'] },
      {
        source,
        billing: billingSpy().billing,
        index: {
          readManifest: () => new KvJobIndex(store).readManifest(),
          readShard: (key: string) => new KvJobIndex(store).readShard(key),
          lookupDomain: async () => null,
        },
        pushData: async () => undefined,
      },
    );
    expect(source.calls.map((c) => c.board)).toEqual([
      'greenhouse:openai',
      'lever:openai',
      'ashby:openai',
    ]);
  });
});

describe('materializeIndexedJobs', () => {
  it('reports when each record was really fetched (carried records keep their older fetchedAt)', async () => {
    const base = jobsFor({ provider: 'greenhouse', companySlug: 'stripe' }, false)[0] as NormalizedJob;
    const { description, ...rest } = base;
    void description;
    const { items } = await materializeIndexedJobs(
      [
        { ...rest, jobId: 'fresh', fetchedAt: '2026-11-30T06:00:00.000Z', firstSeenAt: '2026-11-28T06:00:00.000Z' },
        { ...rest, jobId: 'carried', fetchedAt: '2026-11-29T06:00:00.000Z' },
        { ...rest, jobId: 'legacy' },
      ],
      { includeDescription: false, indexUpdatedAt: '2026-11-30T06:00:00.000Z', source: catalogSource() },
    );
    expect(items.map((i) => [i.jobId, i.indexUpdatedAt])).toEqual([
      ['fresh', '2026-11-30T06:00:00.000Z'],
      ['carried', '2026-11-29T06:00:00.000Z'],
      ['legacy', '2026-11-30T06:00:00.000Z'],
    ]);
    expect(items[0]).not.toHaveProperty('fetchedAt');
    // History is internal to the index (companies mode); job items keep their documented schema.
    expect(items[0]).not.toHaveProperty('firstSeenAt');
  });
});
