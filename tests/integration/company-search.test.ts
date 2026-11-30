import { describe, expect, it } from 'vitest';
import { runActor, type AtsBillingEvent } from '../../src/adapters/apify-actor.js';
import { KEYS, writeSlugIndex } from '../../src/adapters/index-layout.js';
import { refreshJobIndex } from '../../src/adapters/index-refresh.js';
import { KvJobIndex, searchHiringCompanies } from '../../src/adapters/index-search.js';
import { MemoryIndexStore } from '../../src/adapters/memory-index-store.js';
import { parseCompanyCriteria } from '../../src/domain/company-signals.js';
import type { BoardTarget, NormalizedJob } from '../../src/domain/job-schema.js';
import { SlugIndexAccumulator } from '../../src/domain/slug-discovery.js';
import type { JobSource } from '../../src/ports/job-source.js';
import { HttpStatusError } from '../../src/shared/http-client.js';

type Spec = Partial<NormalizedJob> & { id: number };

/** Board catalog; mutated between refreshes to create history. */
function catalog(): Record<string, Spec[]> {
  return {
    'greenhouse:stripe': [
      { id: 1, title: 'Senior Rust Engineer', department: 'Engineering', location: 'Dublin, Ireland', seniority: 'senior' },
      { id: 2, title: 'Account Executive', department: 'Sales', location: 'London, UK' },
      { id: 3, title: 'Engineering Manager', department: 'Engineering', location: 'Remote', isRemote: true, seniority: 'lead' },
    ],
    'recruitee:bunq': [
      { id: 1, title: 'Backend Engineer', department: 'Engineering', location: 'Amsterdam, Netherlands' },
      { id: 2, title: 'Data Engineer', department: 'Data', location: 'Remote', isRemote: true },
    ],
    'lever:tiny': [{ id: 1, title: 'Office Manager', department: 'Operations', location: 'Berlin, Germany' }],
  };
}

function sourceOf(boards: Record<string, Spec[]>): JobSource {
  return {
    async fetchBoardJobs(target: BoardTarget) {
      const key = `${target.provider}:${target.companySlug}`;
      const specs = boards[key];
      if (!specs) throw new HttpStatusError(404, `https://ats/${key}`);
      return specs.map(({ id, ...partial }) => ({
        jobId: `${key}:${id}`,
        provider: target.provider,
        companySlug: target.companySlug,
        companyName: target.companySlug[0]?.toUpperCase() + target.companySlug.slice(1),
        title: 'x',
        department: null,
        location: 'x',
        workplaceType: 'unknown' as const,
        isRemote: false,
        employmentType: null,
        seniority: 'unknown' as const,
        salaryMin: null,
        salaryMax: null,
        salaryCurrency: null,
        postedAt: null,
        jobUrl: `https://${target.companySlug}.com/jobs/${id}`,
        applyUrl: null,
        description: null,
        ...partial,
      }));
    },
  };
}

/** Two refreshes 20 days apart: stripe:3 and bunq:2 are first seen in the second one. */
async function historyIndex(): Promise<MemoryIndexStore> {
  const store = new MemoryIndexStore();
  const acc = new SlugIndexAccumulator();
  for (const key of Object.keys(catalog())) {
    const [provider, slug] = key.split(':') as [BoardTarget['provider'], string];
    acc.addBoard({ provider, companySlug: slug });
  }
  await writeSlugIndex(store, acc.toIndex({ createdAt: '2026-11-01T00:00:00.000Z', collections: [], failedPages: [] }));
  const boards = catalog();
  const early = { ...boards, 'greenhouse:stripe': boards['greenhouse:stripe']?.slice(0, 2) ?? [], 'recruitee:bunq': boards['recruitee:bunq']?.slice(0, 1) ?? [] };
  await refreshJobIndex(store, sourceOf(early), { shardCount: 4, providerIntervalMs: {}, now: () => new Date('2026-11-20T06:00:00Z') });
  await refreshJobIndex(store, sourceOf(boards), { shardCount: 4, providerIntervalMs: {}, now: () => new Date('2026-12-09T06:00:00Z') });
  return store;
}

const NOW = new Date('2026-12-10T06:00:00Z');

function harness(index: KvJobIndex) {
  const charges: Array<{ eventName: AtsBillingEvent; count: number }> = [];
  const pushed: Array<Record<string, unknown>> = [];
  const logs: string[] = [];
  let summary: Record<string, unknown> | undefined;
  const deps = {
    source: sourceOf(catalog()),
    billing: { charge: async (eventName: AtsBillingEvent, count = 1) => void charges.push({ eventName, count }) },
    index,
    now: () => NOW,
    log: (m: string) => void logs.push(m),
    pushData: async (items: unknown[]) => void pushed.push(...(items as Array<Record<string, unknown>>)),
    setSummary: async (s: unknown) => {
      summary = s as Record<string, unknown>;
    },
  };
  return { deps, charges, pushed, logs, summary: () => summary };
}

describe('searchHiringCompanies', () => {
  it('returns one record per board, sorted by open jobs, with history and the learned domain', async () => {
    const result = await searchHiringCompanies(new KvJobIndex(await historyIndex()), parseCompanyCriteria({}), NOW);
    expect(result.status).toBe('ok');
    expect(result.matched).toBe(3);
    expect(result.companies.map((c) => c.board)).toEqual(['greenhouse:stripe', 'recruitee:bunq', 'lever:tiny']);
    expect(result.companies[0]).toMatchObject({
      recordType: 'company',
      companyName: 'Stripe',
      careersUrl: 'https://job-boards.greenhouse.io/stripe',
      companyDomain: 'stripe.com',
      openJobs: 3,
      totalOpenJobs: 3,
      jobsByDepartment: { Engineering: 2, Sales: 1 },
      jobsBySeniority: { entry: 0, mid: 0, senior: 1, leadership: 1, unknown: 1 },
      jobsFirstSeenLast7Days: 1,
      jobsFirstSeenLast30Days: 3,
      remoteJobs: 1,
      remoteShare: 0.33,
      indexUpdatedAt: '2026-12-09T06:00:00.000Z',
    });
  });

  it('counts only jobs matching keywords/locations/remoteOnly and applies minOpenJobs, providers and maxItems', async () => {
    const index = new KvJobIndex(await historyIndex());
    const engineers = await searchHiringCompanies(index, parseCompanyCriteria({ keywords: ['engineer'] }), NOW);
    expect(engineers.companies.map((c) => [c.board, c.openJobs, c.totalOpenJobs])).toEqual([
      ['greenhouse:stripe', 2, 3],
      ['recruitee:bunq', 2, 2],
    ]);

    const remote = await searchHiringCompanies(index, parseCompanyCriteria({ remoteOnly: true, locations: ['remote'] }), NOW);
    expect(remote.companies.map((c) => c.board)).toEqual(['greenhouse:stripe', 'recruitee:bunq']);

    const big = await searchHiringCompanies(index, parseCompanyCriteria({ minOpenJobs: 3 }), NOW);
    expect(big.companies.map((c) => c.board)).toEqual(['greenhouse:stripe']);

    const lever = await searchHiringCompanies(index, parseCompanyCriteria({ providers: ['lever'] }), NOW);
    expect(lever.companies.map((c) => c.board)).toEqual(['lever:tiny']);

    const one = await searchHiringCompanies(index, parseCompanyCriteria({ maxItems: 1 }), NOW);
    expect(one.companies).toHaveLength(1);
    expect(one.matched).toBe(3);
  });

  it('sorts by recent openings (jobs first seen in the last 7, then 30 days)', async () => {
    const result = await searchHiringCompanies(
      new KvJobIndex(await historyIndex()),
      parseCompanyCriteria({ sortBy: 'recentOpenings' }),
      new Date('2026-12-12T06:00:00Z'),
    );
    // stripe and bunq each have 1 job first seen on 12-09; stripe has more in 30 days.
    expect(result.companies.map((c) => c.board)).toEqual(['greenhouse:stripe', 'recruitee:bunq', 'lever:tiny']);
    expect(result.companies.map((c) => c.jobsFirstSeenLast7Days)).toEqual([1, 1, 0]);
  });

  it('reports a missing or unreadable index without results', async () => {
    const missing = await searchHiringCompanies(new KvJobIndex(new MemoryIndexStore()), parseCompanyCriteria({}), NOW);
    expect(missing).toMatchObject({ status: 'missing', companies: [] });
    const store = new MemoryIndexStore();
    await store.setJson(KEYS.manifest, { schema: 2, schemaVersion: '2.0' });
    const unavailable = await searchHiringCompanies(new KvJobIndex(store), parseCompanyCriteria({}), NOW);
    expect(unavailable).toMatchObject({ status: 'unavailable', companies: [] });
  });
});

describe('runActor mode "companies"', () => {
  it('pushes company records and charges one company-record per record', async () => {
    const h = harness(new KvJobIndex(await historyIndex()));
    const items = await runActor({ mode: 'companies', keywords: ['engineer'], maxItems: 10 }, h.deps);
    expect(items).toHaveLength(2);
    expect(h.pushed.map((p) => p.board)).toEqual(['greenhouse:stripe', 'recruitee:bunq']);
    expect(h.charges).toEqual([{ eventName: 'company-record', count: 2 }]);
    expect(h.summary()).toMatchObject({
      mode: 'companies',
      indexStatus: 'ok',
      totalCompanies: 2,
      matchedCompanies: 2,
      filters: { keywords: ['engineer'], maxItems: 10, minOpenJobs: 1, sortBy: 'openJobs' },
    });
  });

  it('charges nothing for an empty result, a missing index or an unavailable index', async () => {
    const empty = harness(new KvJobIndex(await historyIndex()));
    await runActor({ mode: 'companies', keywords: ['astronaut'] }, empty.deps);
    expect(empty.pushed).toEqual([]);
    expect(empty.charges).toEqual([]);
    expect(empty.summary()).toMatchObject({ indexStatus: 'ok', totalCompanies: 0 });

    const missing = harness(new KvJobIndex(new MemoryIndexStore()));
    await runActor({ mode: 'companies' }, missing.deps);
    expect(missing.charges).toEqual([]);
    expect(missing.summary()).toMatchObject({ indexStatus: 'missing', totalCompanies: 0 });
    expect(missing.logs.some((l) => /not been built/.test(l))).toBe(true);
  });
});
