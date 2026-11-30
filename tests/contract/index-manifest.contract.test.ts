import { describe, expect, it } from 'vitest';
import { runActor, type AtsBillingEvent } from '../../src/adapters/apify-actor.js';
import { IndexUnavailableError, KEYS, readManifest, writeSlugIndex } from '../../src/adapters/index-layout.js';
import { refreshJobIndex } from '../../src/adapters/index-refresh.js';
import { KvJobIndex, searchHiringCompanies, searchJobIndex } from '../../src/adapters/index-search.js';
import { parseCompanyCriteria } from '../../src/domain/company-signals.js';
import { MemoryIndexStore } from '../../src/adapters/memory-index-store.js';
import { INDEX_SCHEMA_VERSION, parseSearchCriteria } from '../../src/domain/job-index.js';
import type { NormalizedJob } from '../../src/domain/job-schema.js';
import { SlugIndexAccumulator } from '../../src/domain/slug-discovery.js';
import type { JobSource } from '../../src/ports/job-source.js';

/**
 * Contract between the refresh (writer) and every reader of the `ats-index` store: user runs,
 * the Standby MCP server, and deployed builds older than the writer. Additive changes bump the
 * minor of `schemaVersion`; anything a 1.x reader cannot read must bump the major.
 */

/** MANIFEST exactly as written by build 0.1.11 (schema 1, no schemaVersion): must stay readable. */
const LEGACY_MANIFEST = {
  schema: 1,
  version: '20261130T060000Z',
  createdAt: '2026-11-30T06:00:00.000Z',
  durationMs: 3_600_000,
  slugIndexVersion: '20261129T000000Z',
  shardCount: 2,
  shards: [
    { key: 'jobs.20261130T060000Z.00', jobs: 0, bytes: 20 },
    { key: 'jobs.20261130T060000Z.01', jobs: 0, bytes: 20 },
  ],
  domainsKey: 'domains.20261130T060000Z',
  domainsCount: 0,
  boardsTotal: 0,
  jobsTotal: 0,
  byProvider: {},
  failedBoards: [],
  failedBoardsTotal: 0,
  carriedBoards: 0,
  carriedJobs: 0,
  rateLimitedProviders: [],
  sample: null,
};

/** Fields a 0.1.11 reader requires (its zod schema): a new writer must keep writing them. */
const LEGACY_REQUIRED_FIELDS = [
  'schema',
  'version',
  'createdAt',
  'durationMs',
  'slugIndexVersion',
  'shardCount',
  'shards',
  'domainsKey',
  'domainsCount',
  'boardsTotal',
  'jobsTotal',
  'byProvider',
  'failedBoards',
  'failedBoardsTotal',
  'sample',
];

const source: JobSource = {
  async fetchBoardJobs(target) {
    const job: NormalizedJob = {
      jobId: `${target.provider}:${target.companySlug}:1`,
      provider: target.provider,
      companySlug: target.companySlug,
      companyName: 'Acme',
      title: 'Engineer',
      department: null,
      location: 'Remote',
      workplaceType: 'remote',
      isRemote: true,
      employmentType: null,
      seniority: 'unknown',
      salaryMin: null,
      salaryMax: null,
      salaryCurrency: null,
      postedAt: null,
      jobUrl: 'https://acme.com/jobs/1',
      applyUrl: null,
      description: null,
    };
    return [job];
  },
};

async function publishedStore(): Promise<MemoryIndexStore> {
  const store = new MemoryIndexStore();
  const acc = new SlugIndexAccumulator();
  acc.addBoard({ provider: 'greenhouse', companySlug: 'acme' });
  await writeSlugIndex(store, acc.toIndex({ createdAt: '2026-11-30T00:00:00.000Z', collections: [], failedPages: [] }));
  await refreshJobIndex(store, source, { shardCount: 2, now: () => new Date('2026-12-01T06:00:00Z') });
  return store;
}

describe('MANIFEST contract', () => {
  it('the writer stamps schemaVersion major 1 and keeps every field a 0.1.11 reader requires', async () => {
    expect(INDEX_SCHEMA_VERSION).toMatch(/^1\.\d+$/);
    const raw = await (await publishedStore()).getJson<Record<string, unknown>>(KEYS.manifest);
    expect(raw?.schemaVersion).toBe(INDEX_SCHEMA_VERSION);
    expect(raw?.schema).toBe(1);
    for (const field of LEGACY_REQUIRED_FIELDS) expect(raw).toHaveProperty(field);
  });

  it('reads a legacy manifest without schemaVersion as 1.0', async () => {
    const store = new MemoryIndexStore();
    await store.setJson(KEYS.manifest, LEGACY_MANIFEST);
    const manifest = await readManifest(store);
    expect(manifest?.version).toBe('20261130T060000Z');
    expect(manifest?.schemaVersion).toBe('1.0');
  });

  it('accepts a newer minor (additive fields) of the same major', async () => {
    const store = new MemoryIndexStore();
    await store.setJson(KEYS.manifest, { ...LEGACY_MANIFEST, schemaVersion: '1.99', futureField: [1, 2] });
    expect((await readManifest(store))?.version).toBe('20261130T060000Z');
  });

  it('rejects an unknown major with a clear IndexUnavailableError instead of returning null', async () => {
    const store = new MemoryIndexStore();
    await store.setJson(KEYS.manifest, { ...LEGACY_MANIFEST, schema: 2, schemaVersion: '2.0' });
    await expect(readManifest(store)).rejects.toThrow(IndexUnavailableError);
    await expect(readManifest(store)).rejects.toThrow(/schemaVersion 2\.0/);

    await store.setJson(KEYS.manifest, { hello: 'world' });
    await expect(readManifest(store)).rejects.toThrow(IndexUnavailableError);

    // A missing manifest is still "not built yet", not an error.
    expect(await readManifest(new MemoryIndexStore())).toBeNull();
  });

  it('search reports "unavailable", returns nothing and charges nothing on an unknown major', async () => {
    const store = await publishedStore();
    const live = await store.getJson<Record<string, unknown>>(KEYS.manifest);
    await store.setJson(KEYS.manifest, { ...live, schemaVersion: '2.0' });

    const result = await searchJobIndex(new KvJobIndex(store), parseSearchCriteria({}), new Date('2026-12-01T07:00:00Z'));
    expect(result.status).toBe('unavailable');
    expect(result.jobs).toEqual([]);
    expect(result.warning).toMatch(/unavailable/i);
    expect(result.warning).toMatch(/nothing was charged/);

    const charges: AtsBillingEvent[] = [];
    let summary: Record<string, unknown> | undefined;
    const pushed: unknown[] = [];
    await runActor(
      { mode: 'search' },
      {
        source,
        billing: { charge: async (e) => void charges.push(e) },
        index: new KvJobIndex(store),
        pushData: async (items) => void pushed.push(...items),
        setSummary: async (s) => {
          summary = s as unknown as Record<string, unknown>;
        },
        log: () => undefined,
      },
    );
    expect(pushed).toEqual([]);
    expect(charges).toEqual([]);
    expect(summary).toMatchObject({ indexStatus: 'unavailable', totalJobs: 0 });
  });
});

describe('dataset schema contract', () => {
  it('accepts job items and company records, and rejects a record that is neither', async () => {
    const { readFileSync } = await import('node:fs');
    const { Ajv } = await import('ajv');
    const { KvJobIndex: Kv, searchHiringCompanies } = await import('../../src/adapters/index-search.js');
    const { parseCompanyCriteria } = await import('../../src/domain/company-signals.js');
    const schema = JSON.parse(readFileSync(new URL('../../.actor/dataset_schema.json', import.meta.url), 'utf8')) as {
      fields: Record<string, unknown>;
    };
    const { $schema, ...fields } = schema.fields;
    void $schema;
    const validate = new Ajv({ strict: false }).compile(fields);

    const store = await publishedStore();
    const { companies } = await searchHiringCompanies(new Kv(store), parseCompanyCriteria({}), new Date('2026-12-01T07:00:00Z'));
    expect(companies).toHaveLength(1);
    expect(validate(companies[0]), JSON.stringify(validate.errors)).toBe(true);

    const job = { ...(await source.fetchBoardJobs({ provider: 'greenhouse', companySlug: 'acme' }, { includeDescription: false, maxItems: 1 }))[0] };
    expect(validate(job), JSON.stringify(validate.errors)).toBe(true);
    expect(validate({ companyName: 'x' })).toBe(false);
  });
});

describe('refresh over the store written by build 0.1.11', () => {
  it('treats the legacy MANIFEST as v1: carries the generation, dates old jobs, publishes 1.1 with a rollup', async () => {
    const { gunzipSync, gzipSync } = await import('node:zlib');
    const store = await publishedStore();
    // Downgrade the live generation to the 0.1.11 shape: no schemaVersion/rollupKey, no firstSeenAt.
    const live = (await store.getJson<Record<string, unknown>>(KEYS.manifest)) as Record<string, unknown>;
    const { schemaVersion, rollupKey, ...legacy } = live;
    void schemaVersion;
    void rollupKey;
    await store.setJson(KEYS.manifest, legacy);
    for (const shard of legacy.shards as Array<{ key: string }>) {
      const lines = gunzipSync((await store.getBinary(shard.key)) as Uint8Array)
        .toString('utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          const { firstSeenAt, ...rest } = JSON.parse(l) as Record<string, unknown>;
          void firstSeenAt;
          return `${JSON.stringify(rest)}\n`;
        });
      await store.setBinary(shard.key, gzipSync(lines.join('')), 'application/gzip');
    }
    for (const key of await store.listKeys('rollup')) await store.delete(key);

    const report = await refreshJobIndex(store, source, { shardCount: 2, now: () => new Date('2026-12-03T05:17:00Z') });
    expect(report.status).toBe('published');
    const next = await readManifest(store);
    expect(next?.schemaVersion).toBe(INDEX_SCHEMA_VERSION);
    expect(next?.rollupKey).toBe('rollup.20261203');
    expect((await store.getJson<{ version: string }>(KEYS.manifestPrevious))?.version).toBe(legacy.version);
    const { companies } = await searchHiringCompanies(new KvJobIndex(store), parseCompanyCriteria({}), new Date('2026-12-03T06:00:00Z'));
    // The job already in the legacy generation keeps the date that generation fetched it.
    expect(companies[0]).toMatchObject({ openJobs: 1, jobsFirstSeenLast7Days: 1 });
    const rows = gunzipSync((await store.getBinary('rollup.20261203')) as Uint8Array).toString('utf8').trim().split('\n');
    expect(JSON.parse(rows[0] ?? '{}')).toMatchObject({ slug: 'acme', openJobs: 1, newJobs: 0, previousOpenJobs: 1 });
  });
});
